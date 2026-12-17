import { readFile, readdir } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getPlatformProxy, unstable_splitSqlQuery, type PlatformProxy } from 'wrangler';
import worker from '../src/index';
import { createColumn, createSource } from '../src/collection-config';
import { enqueueTask } from '../src/collection-tasks';
import { persistCurrentIssueState } from '../src/current-issue';
import { sha256Hex, type Env } from '../src/domain';

const collectorToken = 'batch2g2-attempt-recovery-test-token';
const sourceOrigin = 'https://batch2g2-attempt-recovery.example.test';
const currentIssue = 346;
const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
const settledDay = new Date(Date.now() - 86_400_000).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });

type IssueMode = 'stable' | 'unavailable';

describe('Batch2-G2 residual collector attempt recovery', () => {
  let local: PlatformProxy<Env>;
  let env: Env;
  let sourceId: number;
  let columnId: number;
  let issueMode: IssueMode = 'stable';
  const originalFetch = globalThis.fetch;

  beforeEach(async () => {
    issueMode = 'stable';
    local = await getPlatformProxy<Env>({ configPath: 'wrangler.collector-local.toml', persist: false, remoteBindings: false });
    const migrationDir = new URL('../migrations/', import.meta.url);
    for (const file of (await readdir(migrationDir)).filter((name) => name.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(file, migrationDir), 'utf8');
      await local.env.DB.batch(unstable_splitSqlQuery(sql).map((statement) => local.env.DB.prepare(statement)));
    }
    env = {
      ...local.env,
      COLLECTOR_API_TOKEN: collectorToken,
      WORKER_ENVIRONMENT: 'preview',
      CURRENT_ISSUE_API_URL: 'https://batch2g2-issue.example.test/current',
      // Shorten only the isolated test's stale-Run observation window so the
      // bounded recovery path can be exercised without waiting 15 minutes.
      COLLECTOR_RUN_STALE_SECONDS: '1',
    };
    sourceId = await createSource(env, {
      sourceKey: 'batch2g2-source', name: 'Batch2-G2 source', baseUrl: sourceOrigin,
      homepageUrl: sourceOrigin, lotteryId: 'new_macau_mark_six',
    });
    columnId = await createColumn(env, sourceId, {
      columnKey: 'batch2g2-column', name: 'Batch2-G2 column', listUrl: `${sourceOrigin}/list`,
      parsingRules: { articleLinkSelector: 'a.article', titleSelector: 'h1', bodySelector: '.body' },
    });
    vi.stubGlobal('fetch', async () => {
      if (issueMode === 'unavailable') return new Response('{}', { status: 503 });
      return new Response(JSON.stringify({ expect: String(currentIssue - 1), openTime: `${settledDay} 12:00:00` }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
  }, 60_000);

  afterEach(async () => {
    vi.stubGlobal('fetch', originalFetch);
    await local?.dispose();
  });

  async function request(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set('authorization', `Bearer ${collectorToken}`);
    headers.set('content-type', 'application/json');
    return worker.fetch(new Request(`https://batch2g2-worker.example.test${path}`, { ...init, headers }), env);
  }

  async function addTask(key: string): Promise<void> {
    const issueState = await persistCurrentIssueState(env, {
      latestDrawIssue: currentIssue, targetIssue: currentIssue, openTime: '', latestDrawDate: '',
      resolvedAt: new Date().toISOString(), basis: 'latest-draw-today', source: 'batch2g2-test',
    });
    await enqueueTask(env, {
      key, type: 'listing', date: today, sourceId, columnId, rulesVersion: 1, issueEpoch: issueState.issueEpoch,
      category: 'batch2g2-column', payload: {
        listUrl: `${sourceOrigin}/list`, articleLimitMode: 'auto', imageLimitMode: 'auto',
        maxPages: 20, maxRequests: 120, timeBudgetSeconds: 60, maxArticles: 10, maxImages: 10,
        maxRetries: 5, currentIssue, issueEpoch: issueState.issueEpoch, requireCurrentIssue: true,
      },
    }, '2000-01-01T00:00:00.000Z').run();
  }

  async function claim(workerId: string): Promise<Record<string, string> | null> {
    const response = await request('/api/collector/tasks/claim', {
      method: 'POST', body: JSON.stringify({ workerId, maxTasks: 1 }),
    });
    expect(response.status).toBe(200);
    const tasks = (await response.json() as { tasks: Array<Record<string, string>> }).tasks;
    return tasks[0] ?? null;
  }

  async function article(key: string): Promise<Record<string, unknown>> {
    const title = `${key} title`;
    const body = `<p>${key}</p>`;
    const contentHash = await sha256Hex(JSON.stringify({ title, body, publishedAt: null, imageHashes: [] }));
    const sourceUrl = `${sourceOrigin}/article/${key}`;
    const ingestIdempotencyKey = await sha256Hex(`article-v1\0batch2g2-source\0batch2g2-column\0${sourceUrl}\0${contentHash}`);
    return { articleKey: key, sourceUrl, title, body, contentHash, ingestIdempotencyKey, issueNo: currentIssue, images: [] };
  }

  async function submit(task: Record<string, string>, runId: string, payload: Record<string, unknown>): Promise<Response> {
    return request(`/api/collector/tasks/${task.taskId}/result`, {
      method: 'POST',
      body: JSON.stringify({ leaseToken: task.leaseToken, runId, status: 'completed', articles: [payload] }),
    });
  }

  async function residualAttempt(task: Record<string, string>, runId: string, payload: Record<string, unknown>): Promise<void> {
    await env.DB.prepare(`CREATE TRIGGER g2g2_block_attempt_delete BEFORE DELETE ON collector_run_attempts
      BEGIN SELECT RAISE(ABORT, 'g2g2 injected cleanup failure'); END`).run();
    issueMode = 'unavailable';
    const response = await submit(task, runId, payload);
    expect(response.status).toBe(503);
    await env.DB.prepare('DROP TRIGGER g2g2_block_attempt_delete').run();
    expect(await env.DB.prepare('SELECT status FROM collector_runs WHERE run_id=?').bind(runId).first()).toEqual({ status: 'running' });
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM collector_run_attempts WHERE run_id=?').bind(runId).first<number>('count')).toBe(1);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM articles').first<number>('count')).toBe(0);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM collector_ingest_ledger').first<number>('count')).toBe(0);
    issueMode = 'stable';
  }

  async function expireAndRecover(taskId: number): Promise<Record<string, string>> {
    await env.DB.prepare("UPDATE collection_tasks SET lease_expires_at='2000-01-01T00:00:00.000Z' WHERE id=?").bind(taskId).run();
    const firstClaim = await claim('g2g2-restarted-runner');
    expect(firstClaim).toBeNull();
    const queued = await env.DB.prepare('SELECT status,active_run_id AS activeRunId,lease_token AS leaseToken,next_run_at AS nextRunAt FROM collection_tasks WHERE id=?').bind(taskId).first();
    expect(queued).toMatchObject({ status: 'queued', activeRunId: null, leaseToken: null });
    expect(queued?.nextRunAt).toBeTruthy();
    // The scheduler's backoff is intentionally bypassed only after observing
    // the real recovery transition, so the test can exercise a fresh claim.
    await env.DB.prepare("UPDATE collection_tasks SET next_run_at='2000-01-01T00:00:00.000Z' WHERE id=?").bind(taskId).run();
    const replacement = await claim('g2g2-restarted-runner');
    expect(replacement).not.toBeNull();
    return replacement!;
  }

  it('recovers a residual attempt after lease expiry and isolates old/new Runs', async () => {
    await addTask('residual-lease-recovery');
    const original = await claim('g2g2-initial-runner');
    expect(original).not.toBeNull();
    const oldRunId = 'g2g2-old-run';
    const oldArticle = await article('g2g2-old-article');
    await residualAttempt(original!, oldRunId, oldArticle);

    const replacement = await expireAndRecover(Number(original!.taskId));
    expect(replacement!.leaseToken).not.toBe(original!.leaseToken);
    expect(replacement!.taskId).toBe(original!.taskId);

    const replayOnOldRun = await submit(original!, oldRunId, oldArticle);
    // A byte-identical replay of a terminal old Run is a safe idempotent 200;
    // it must not regain write authority or create a second article.
    expect(replayOnOldRun.status).toBe(200);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM articles').first<number>('count')).toBe(0);

    await new Promise<void>((resolve) => setTimeout(resolve, 1_100));
    const newArticle = await article('g2g2-new-article');
    const newResponse = await submit(replacement!, 'g2g2-new-run', newArticle);
    expect(newResponse.status, await newResponse.clone().text()).toBe(200);
    expect(await env.DB.prepare('SELECT status FROM collector_runs WHERE run_id=?').bind(oldRunId).first()).toEqual({ status: 'failed' });
    expect(await env.DB.prepare('SELECT status FROM collector_runs WHERE run_id=?').bind('g2g2-new-run').first()).toEqual({ status: 'completed' });
    expect(await env.DB.prepare('SELECT status,progress,active_run_id AS activeRunId FROM collection_tasks WHERE id=?').bind(Number(original!.taskId)).first()).toEqual({ status: 'succeeded', progress: 'result_committed', activeRunId: null });
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM articles').first<number>('count')).toBe(1);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM collector_ingest_ledger WHERE status=\'committed\'').first<number>('count')).toBe(1);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM collector_run_attempts WHERE run_id=?').bind(oldRunId).first<number>('count')).toBe(0);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM collector_run_attempts WHERE run_id=?').bind('g2g2-new-run').first<number>('count')).toBe(0);
  }, 120_000);

  it('does not let cancellation plus a residual attempt block safety or permit old writes', async () => {
    await addTask('residual-cancelled-task');
    const original = await claim('g2g2-cancelled-initial-runner');
    expect(original).not.toBeNull();
    const oldRunId = 'g2g2-cancelled-old-run';
    const oldArticle = await article('g2g2-cancelled-old-article');
    await residualAttempt(original!, oldRunId, oldArticle);

    await env.DB.prepare(`UPDATE collection_tasks SET cancel_requested=1,status='cancelled',progress='cancelled',
      lease_token=NULL,lease_expires_at=NULL,active_run_id=NULL,next_run_at=NULL,updated_at=? WHERE id=?`)
      .bind(new Date().toISOString(), Number(original!.taskId)).run();
    const replayAfterCancel = await submit(original!, oldRunId, oldArticle);
    expect(replayAfterCancel.status).toBe(409);
    expect(await claim('g2g2-cancelled-restarted-runner')).toBeNull();
    expect(await env.DB.prepare('SELECT status,progress,cancel_requested AS cancelRequested,active_run_id AS activeRunId FROM collection_tasks WHERE id=?').bind(Number(original!.taskId)).first()).toEqual({ status: 'cancelled', progress: 'cancelled', cancelRequested: 1, activeRunId: null });
    expect(await env.DB.prepare('SELECT status FROM collector_runs WHERE run_id=?').bind(oldRunId).first()).toEqual({ status: 'running' });
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM articles').first<number>('count')).toBe(0);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM collector_ingest_ledger').first<number>('count')).toBe(0);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM collector_run_attempts WHERE run_id=?').bind(oldRunId).first<number>('count')).toBe(1);
  }, 120_000);
});
