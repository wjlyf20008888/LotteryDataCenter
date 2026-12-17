import { readFile, readdir } from 'node:fs/promises';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { getPlatformProxy, unstable_splitSqlQuery, type PlatformProxy } from 'wrangler';
import worker from '../src/index';
import { createColumn, createSource } from '../src/collection-config';
import { enqueueTask } from '../src/collection-tasks';
import { persistCurrentIssueState } from '../src/current-issue';
import { sha256Hex, type Env } from '../src/domain';

const token = 'batch2i4-atomic-consistency-test-token';
const origin = 'https://batch2i4-atomic-consistency.example.test';

function sameDayOpenTime(): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  const settled = new Date(Date.UTC(Number(values.year), Number(values.month) - 1, Number(values.day) - 1));
  const settledParts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(settled);
  const settledValues = Object.fromEntries(settledParts.map((part) => [part.type, part.value]));
  return `${settledValues.year}-${settledValues.month}-${settledValues.day} 21:36:00`;
}

function sameDayIssuePayload(): string {
  return JSON.stringify({ expect: '345', openTime: sameDayOpenTime() });
}

describe('Batch2-I4 atomic Result writes and finalization', () => {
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
    env = { ...local.env, COLLECTOR_API_TOKEN: token, WORKER_ENVIRONMENT: 'preview', CURRENT_ISSUE_API_URL: `${origin}/issue` };
    vi.stubGlobal('fetch', async () => new Response(sameDayIssuePayload(), { status: 200, headers: { 'content-type': 'application/json' } }));
    sourceId = await createSource(env, { sourceKey: 'batch2i4-source', name: 'Batch2-I4 source', baseUrl: origin, homepageUrl: origin, lotteryId: 'new_macau_mark_six' });
    columnId = await createColumn(env, sourceId, {
      columnKey: 'batch2i4-column', name: 'Batch2-I4 column', listUrl: `${origin}/list`,
      parsingRules: { articleLinkSelector: 'a.article', titleSelector: 'h1', bodySelector: '.body' },
    });
    const binding = await persistCurrentIssueState(env, {
      latestDrawIssue: 345, targetIssue: 346, openTime: sameDayOpenTime(), latestDrawDate: '',
      resolvedAt: new Date().toISOString(), basis: 'latest-draw-today', source: 'batch2i4-test',
    });
    issueEpoch = binding.issueEpoch;
  }, 120_000);

  afterAll(async () => {
    vi.useRealTimers();
    vi.stubGlobal('fetch', originalFetch);
    await local?.dispose();
  });

  afterEach(async () => {
    // The trigger-rejection case intentionally advances the mocked control
    // plane clock. Restore both the fetch response and the D1 binding before
    // the next test; restoring only global Date/fetch leaves the same issue
    // with a new epoch and makes the following valid Result look stale.
    vi.useRealTimers();
    vi.stubGlobal('fetch', async () => new Response(sameDayIssuePayload(), { status: 200, headers: { 'content-type': 'application/json' } }));
    const binding = await persistCurrentIssueState(env, {
      latestDrawIssue: 345, targetIssue: 346, openTime: sameDayOpenTime(), latestDrawDate: '',
      resolvedAt: new Date().toISOString(), basis: 'latest-draw-today', source: 'batch2i4-test',
    });
    issueEpoch = binding.issueEpoch;
  });

  async function request(path: string, init: RequestInit = {}, requestEnv: Env = env): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set('authorization', `Bearer ${token}`);
    headers.set('content-type', 'application/json');
    return worker.fetch(new Request(`https://worker.batch2i4-atomic-consistency.test${path}`, { ...init, headers }), requestEnv);
  }

  async function createTask(label: string): Promise<Record<string, string>> {
    const now = new Date().toISOString();
    await enqueueTask(env, {
      key: `batch2i4-${label}-${crypto.randomUUID()}`, type: 'listing', date: now.slice(0, 10), sourceId, columnId, rulesVersion: 1, issueEpoch,
      category: 'batch2i4-column', payload: {
        listUrl: `${origin}/list`, articleLimitMode: 'auto', imageLimitMode: 'auto', maxPages: 2, maxRequests: 5,
        timeBudgetSeconds: 60, maxArticles: 4, maxImages: 4, currentIssue: 346, issueEpoch, requireCurrentIssue: true,
      },
    }, now).run();
    const claimed = await request('/api/collector/tasks/claim', { method: 'POST', body: JSON.stringify({ workerId: `batch2i4-${label}`, maxTasks: 1 }) });
    expect(claimed.status).toBe(200);
    const tasks = (await claimed.json() as { tasks: Array<Record<string, string>> }).tasks;
    expect(tasks).toHaveLength(1);
    return tasks[0];
  }

  async function article(articleKey: string, now: string): Promise<Record<string, unknown>> {
    const imageHash = await sha256Hex(`batch2i4-image-${articleKey}`);
    await env.DB.prepare(`INSERT INTO images(sha256,object_key,content_type,byte_size,source_url,created_at,is_deleted) VALUES(?,?,?,?,?,?,0)`)
      .bind(imageHash, `images/${imageHash.slice(0, 2)}/${imageHash}`, 'image/png', 4, `${origin}/image/${articleKey}`, now).run();
    const title = `Batch2-I4 ${articleKey}`;
    const body = `<p>${articleKey}</p>`;
    const contentHash = await sha256Hex(JSON.stringify({ title, body, publishedAt: null, imageHashes: [imageHash] }));
    const sourceUrl = `${origin}/article/${articleKey}`;
    const ingestIdempotencyKey = await sha256Hex(`article-v1\0batch2i4-source\0batch2i4-column\0${sourceUrl}\0${contentHash}`);
    return {
      articleKey, sourceUrl, title, body, issueNo: 346, contentHash, ingestIdempotencyKey,
      images: [{ sourceUrl: `${origin}/image/${articleKey}`, finalUrl: `${origin}/image/${articleKey}`, sha256: imageHash, contentType: 'image/png', byteLength: 4, storageStatus: 'uploaded', r2ObjectKey: `images/${imageHash.slice(0, 2)}/${imageHash}` }],
    };
  }

  async function state(taskId: string, runId: string, articleKey: string): Promise<Record<string, unknown>> {
    const articleCount = await env.DB.prepare('SELECT COUNT(*) AS count FROM articles WHERE source_article_id=?').bind(articleKey).first<{ count: number }>();
    const ledgerCount = await env.DB.prepare('SELECT COUNT(*) AS count FROM collector_ingest_ledger WHERE source_article_id=?').bind(articleKey).first<{ count: number }>();
    const linkCount = await env.DB.prepare('SELECT COUNT(*) AS count FROM article_images ai JOIN articles a ON a.id=ai.article_id WHERE a.source_article_id=?').bind(articleKey).first<{ count: number }>();
    const taskRow = await env.DB.prepare('SELECT status,progress,active_run_id AS activeRunId FROM collection_tasks WHERE id=?').bind(Number(taskId)).first();
    const runRow = await env.DB.prepare('SELECT status FROM collector_runs WHERE run_id=?').bind(runId).first();
    return { articles: Number(articleCount?.count ?? 0), ledger: Number(ledgerCount?.count ?? 0), imageLinks: Number(linkCount?.count ?? 0), task: taskRow, run: runRow };
  }

  it('rolls back article, ledger and image-link writes when the finalization guard rejects', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-14T04:30:00.000Z'));
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ expect: '345', openTime: '2026-12-13 21:36:00' }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const task = await createTask('trigger-reject');
    const runId = 'batch2i4-trigger-reject-run';
    const payload = await article('batch2i4-trigger-reject-article', new Date().toISOString());
    const response = await request(`/api/collector/tasks/${task.taskId}/result`, {
      method: 'POST',
      body: JSON.stringify({ leaseToken: task.leaseToken, runId, status: 'completed', articles: [payload] }),
    });
    const body = await response.text();
    const final = await state(task.taskId, runId, 'batch2i4-trigger-reject-article');
    expect(response.status).toBe(422);
    expect(body).toContain('task_run_finalization_guard');
    expect(final).toMatchObject({ articles: 0, ledger: 0, imageLinks: 0, task: { status: 'running', progress: 'running', activeRunId: null }, run: null });
  }, 120_000);

  it('submits article writes and Run finalization in one D1 batch', async () => {
    const task = await createTask('atomic-success');
    const runId = 'batch2i4-atomic-success-run';
    const payload = await article('batch2i4-atomic-success-article', new Date().toISOString());
    const batches: string[][] = [];
    const base = env.DB;
    const observedDb = new Proxy(base as object, {
      get(target, property, receiver) {
        if (property === 'batch') {
          return async (statements: D1PreparedStatement[]) => {
            batches.push(statements.map((statement) => String((statement as unknown as { statement?: string }).statement ?? '')));
            return base.batch(statements);
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === 'function' ? value.bind(base) : value;
      },
    }) as D1Database;
    const response = await request(`/api/collector/tasks/${task.taskId}/result`, {
      method: 'POST',
      body: JSON.stringify({ leaseToken: task.leaseToken, runId, status: 'completed', articles: [payload] }),
    }, { ...env, DB: observedDb });
    const final = await state(task.taskId, runId, 'batch2i4-atomic-success-article');
    expect(response.status).toBe(200);
    expect(batches.some((batch) => batch.some((sql) => sql.includes('INSERT INTO collector_ingest_ledger'))
      && batch.some((sql) => sql.includes('UPDATE collector_runs SET result_fingerprint')))).toBe(true);
    expect(final).toMatchObject({ articles: 1, ledger: 1, imageLinks: 1, task: { status: 'succeeded', progress: 'result_committed', activeRunId: null }, run: { status: 'completed' } });
  }, 120_000);
});
