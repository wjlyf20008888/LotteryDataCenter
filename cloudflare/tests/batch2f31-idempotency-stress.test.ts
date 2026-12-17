import { readFile, readdir } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getPlatformProxy, unstable_splitSqlQuery, type PlatformProxy } from 'wrangler';
import worker from '../src/index';
import { createColumn, createSource } from '../src/collection-config';
import { enqueueTask } from '../src/collection-tasks';
import { persistCurrentIssueState } from '../src/current-issue';
import { sha256Hex, type Env } from '../src/domain';

const token = 'batch2f31-idempotency-test-token';
const origin = 'https://batch2f31-idempotency.example.test';
const rounds = 100;
const fixtureDate = new Date(Date.now() - 86_400_000).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });

describe('Batch2-F3.1 Result idempotency stress', () => {
  let local: PlatformProxy<Env>;
  let env: Env;
  let sourceId: number;
  let columnId: number;
  let issueEpoch: number;
  const originalFetch = globalThis.fetch;

  beforeAll(async () => {
    local = await getPlatformProxy<Env>({ configPath: 'wrangler.collector-local.toml', persist: false, remoteBindings: false });
    const migrationDir = new URL('../migrations/', import.meta.url);
    for (const file of (await readdir(migrationDir)).filter((name) => name.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(file, migrationDir), 'utf8');
      await local.env.DB.batch(unstable_splitSqlQuery(sql).map((statement) => local.env.DB.prepare(statement)));
    }
    env = { ...local.env, COLLECTOR_API_TOKEN: token, WORKER_ENVIRONMENT: 'preview', CURRENT_ISSUE_API_URL: 'https://batch2f31-idempotency.example.test/issue' };
    sourceId = await createSource(env, { sourceKey: 'batch2f31-source', name: 'Batch2-F3.1 source', baseUrl: origin, homepageUrl: origin, lotteryId: 'new_macau_mark_six' });
    columnId = await createColumn(env, sourceId, {
      columnKey: 'batch2f31-column', name: 'Batch2-F3.1 column', listUrl: `${origin}/list`,
      parsingRules: { articleLinkSelector: 'a.article', titleSelector: 'h1', bodySelector: '.body' },
    });
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ expect: '345', openTime: `${fixtureDate} 12:00:00` }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const binding = await persistCurrentIssueState(env, {
      latestDrawIssue: 346, targetIssue: 346, openTime: '', latestDrawDate: '',
      resolvedAt: new Date().toISOString(), basis: 'latest-draw-today', source: 'batch2f31-test',
    });
    issueEpoch = binding.issueEpoch;
  }, 120_000);

  afterAll(async () => {
    vi.stubGlobal('fetch', originalFetch);
    await local?.dispose();
  });

  async function request(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set('authorization', `Bearer ${token}`);
    headers.set('content-type', 'application/json');
    return worker.fetch(new Request(`https://worker.batch2f31-idempotency.test${path}`, { ...init, headers }), env);
  }

  async function task(label: string): Promise<Record<string, string>> {
    const key = `batch2f31-${label}-${crypto.randomUUID()}`;
    await enqueueTask(env, {
      key, type: 'listing', date: fixtureDate, sourceId, columnId, rulesVersion: 1, issueEpoch,
      category: 'batch2f31-column', payload: {
        listUrl: `${origin}/list`, articleLimitMode: 'auto', imageLimitMode: 'auto',
        maxPages: 10, maxRequests: 50, timeBudgetSeconds: 60, maxArticles: 10, maxImages: 10,
        currentIssue: 346, issueEpoch, requireCurrentIssue: true,
      },
    }, new Date().toISOString()).run();
    const claimed = await request('/api/collector/tasks/claim', { method: 'POST', body: JSON.stringify({ workerId: `batch2f31-${label}`, maxTasks: 1 }) });
    expect(claimed.status).toBe(200);
    const tasks = (await claimed.json() as { tasks: Array<Record<string, string>> }).tasks;
    expect(tasks).toHaveLength(1);
    return tasks[0];
  }

  async function article(key: string, suffix = ''): Promise<Record<string, unknown>> {
    const title = `${key} title${suffix}`;
    const body = `<p>${key}${suffix}</p>`;
    const contentHash = await sha256Hex(JSON.stringify({ title, body, publishedAt: null, imageHashes: [] }));
    const sourceUrl = `${origin}/article/${key}`;
    const ingestIdempotencyKey = await sha256Hex(`article-v1\0batch2f31-source\0batch2f31-column\0${sourceUrl}\0${contentHash}`);
    return { articleKey: key, sourceUrl, title, body, issueNo: 346, contentHash, ingestIdempotencyKey, images: [] };
  }

  async function submit(taskRow: Record<string, string>, runId: string, articles: Array<Record<string, unknown>>, status = 'completed'): Promise<Response> {
    return request(`/api/collector/tasks/${taskRow.taskId}/result`, {
      method: 'POST', body: JSON.stringify({ leaseToken: taskRow.leaseToken, runId, status, articles }),
    });
  }

  async function state(taskId: string, articleKey: string, runId: string): Promise<Record<string, unknown>> {
    const articleRow = await env.DB.prepare('SELECT COUNT(*) AS count FROM articles WHERE source_article_id=?').bind(articleKey).first<number>('count');
    const ledgerRow = await env.DB.prepare('SELECT COUNT(*) AS count FROM collector_ingest_ledger WHERE task_id=?').bind(Number(taskId)).first<number>('count');
    const taskRow = await env.DB.prepare('SELECT status,progress,resume_state_json AS resumeState,cancel_requested AS cancelRequested FROM collection_tasks WHERE id=?').bind(Number(taskId)).first();
    const runRow = await env.DB.prepare('SELECT status,resume_state_json AS resumeState FROM collector_runs WHERE run_id=?').bind(runId).first();
    return { articles: Number(articleRow ?? 0), ledger: Number(ledgerRow ?? 0), task: taskRow, run: runRow };
  }

  it('returns 200 for both requests across 100 identical two-request races', async () => {
    const failures: Array<Record<string, unknown>> = [];
    for (let index = 0; index < rounds; index += 1) {
      const row = await task(`two-${index}`);
      const runId = `batch2f31-two-run-${index}`;
      const payload = [await article(`two-${index}`)];
      const responses = await Promise.all([submit(row, runId, payload), submit(row, runId, payload)]);
      const statuses = responses.map((response) => response.status).sort((a, b) => a - b);
      const final = await state(row.taskId, `two-${index}`, runId);
      if (statuses.join(',') !== '200,200' || final.articles !== 1 || final.ledger !== 1 || (final.task as { status?: string })?.status !== 'succeeded' || (final.run as { status?: string })?.status !== 'completed') {
        failures.push({ index, statuses, final });
      }
    }
    expect(failures).toEqual([]);
  }, 240_000);

  it('returns 200 for all requests across 100 identical three-request races', async () => {
    const failures: Array<Record<string, unknown>> = [];
    for (let index = 0; index < rounds; index += 1) {
      const row = await task(`three-${index}`);
      const runId = `batch2f31-three-run-${index}`;
      const payload = [await article(`three-${index}`)];
      const responses = await Promise.all([submit(row, runId, payload), submit(row, runId, payload), submit(row, runId, payload)]);
      const statuses = responses.map((response) => response.status).sort((a, b) => a - b);
      const final = await state(row.taskId, `three-${index}`, runId);
      if (statuses.join(',') !== '200,200,200' || final.articles !== 1 || final.ledger !== 1 || (final.task as { status?: string })?.status !== 'succeeded' || (final.run as { status?: string })?.status !== 'completed') {
        failures.push({ index, statuses, final });
      }
    }
    expect(failures).toEqual([]);
  }, 300_000);

  it('returns replay 200 after success across 100 sequential retries', async () => {
    const failures: Array<Record<string, unknown>> = [];
    for (let index = 0; index < rounds; index += 1) {
      const row = await task(`replay-${index}`);
      const runId = `batch2f31-replay-run-${index}`;
      const payload = [await article(`replay-${index}`)];
      const first = await submit(row, runId, payload);
      const retries = [(await submit(row, runId, payload)).status];
      const final = await state(row.taskId, `replay-${index}`, runId);
      if (first.status !== 200 || retries.some((status) => status !== 200) || final.articles !== 1 || final.ledger !== 1) failures.push({ index, first: first.status, retries, final });
    }
    expect(failures).toEqual([]);
  }, 600_000);

  it('rejects expired leases across 100 legal-result races without writing data', async () => {
    const failures: Array<Record<string, unknown>> = [];
    for (let index = 0; index < rounds; index += 1) {
      const row = await task(`expired-${index}`);
      const key = `expired-${index}`;
      await env.DB.prepare("UPDATE collection_tasks SET lease_expires_at='2000-01-01T00:00:00.000Z' WHERE id=?").bind(Number(row.taskId)).run();
      const response = await submit(row, `batch2f31-expired-run-${index}`, [await article(key)]);
      const final = await state(row.taskId, key, `batch2f31-expired-run-${index}`);
      if (response.status !== 409 || final.articles !== 0 || final.ledger !== 0) failures.push({ index, status: response.status, final });
    }
    expect(failures).toEqual([]);
  }, 240_000);

  it('rejects cancelled Result finalization across 100 races', async () => {
    const failures: Array<Record<string, unknown>> = [];
    for (let index = 0; index < rounds; index += 1) {
      const row = await task(`cancel-${index}`);
      const runId = `batch2f31-cancel-run-${index}`;
      const progress = await request(`/api/collector/tasks/${row.taskId}/progress`, { method: 'POST', body: JSON.stringify({ leaseToken: row.leaseToken, runId, progress: 'running' }) });
      await env.DB.prepare('UPDATE collection_tasks SET cancel_requested=1 WHERE id=?').bind(Number(row.taskId)).run();
      const key = `cancel-${index}`;
      const response = await submit(row, runId, [await article(key)]);
      const final = await state(row.taskId, key, runId);
      if (progress.status !== 200 || response.status !== 409 || final.articles !== 0 || (final.task as { status?: string; cancelRequested?: number })?.status !== 'running' || (final.task as { cancelRequested?: number })?.cancelRequested !== 1 || (final.run as { status?: string })?.status !== 'running') failures.push({ index, progress: progress.status, status: response.status, final });
    }
    expect(failures).toEqual([]);
  }, 300_000);

  it('rejects a different Run while the first Run is active, then completes the owner Run', async () => {
    const failures: Array<Record<string, unknown>> = [];
    for (let index = 0; index < rounds; index += 1) {
      const row = await task(`run-conflict-${index}`);
      const ownerRun = `batch2f31-owner-run-${index}`;
      const otherRun = `batch2f31-other-run-${index}`;
      const progress = await request(`/api/collector/tasks/${row.taskId}/progress`, { method: 'POST', body: JSON.stringify({ leaseToken: row.leaseToken, runId: ownerRun, progress: 'running' }) });
      const key = `run-conflict-${index}`;
      const rejected = await submit(row, otherRun, [await article(key)]);
      const accepted = await submit(row, ownerRun, [await article(key)]);
      const final = await state(row.taskId, key, ownerRun);
      if (progress.status !== 200 || rejected.status !== 409 || accepted.status !== 200 || final.articles !== 1 || final.ledger !== 1 || (final.task as { status?: string })?.status !== 'succeeded' || (final.run as { status?: string })?.status !== 'completed') failures.push({ index, progress: progress.status, rejected: rejected.status, accepted: accepted.status, final });
    }
    expect(failures).toEqual([]);
  }, 360_000);

  it('rejects a different payload that reuses a terminal Run id', async () => {
    const row = await task('payload-conflict');
    const runId = 'batch2f31-payload-conflict-run';
    const first = await article('payload-conflict');
    expect((await submit(row, runId, [first])).status).toBe(200);
    const changed = await article('payload-conflict', '-changed');
    const conflict = await submit(row, runId, [changed]);
    expect(conflict.status).toBe(409);
    expect(await state(row.taskId, 'payload-conflict', runId)).toMatchObject({ articles: 1, ledger: 1, task: { status: 'succeeded' }, run: { status: 'completed' } });
  });
});
