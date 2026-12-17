import { readdir, readFile } from 'node:fs/promises';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { getPlatformProxy, unstable_splitSqlQuery, type PlatformProxy } from 'wrangler';
import worker from '../src/index';
import { createColumn, createSource } from '../src/collection-config';
import { enqueueTask } from '../src/collection-tasks';
import { persistCurrentIssueState } from '../src/current-issue';
import { sha256Hex, type Env } from '../src/domain';

const collectorToken = 'batch2d-final-gate-test-token';
const sourceOrigin = 'https://batch2d-final-gate.example.test';
const beijingToday = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
const settledBeijingDay = new Date(Date.now() - 86_400_000).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });

describe('Batch2-D final gate concurrency and fault injection', () => {
  let local: PlatformProxy<Env>;
  let env: Env;
  let sourceId: number;
  let columnId: number;
  let currentIssue = 346;
  let issueMode: 'stable' | 'timeout' | 'unknown' = 'stable';
  const originalFetch = globalThis.fetch;

  beforeEach(async () => {
    currentIssue = 346;
    issueMode = 'stable';
    local = await getPlatformProxy<Env>({ configPath: 'wrangler.collector-local.toml', persist: false, remoteBindings: false });
    const migrationDir = new URL('../migrations/', import.meta.url);
    for (const file of (await readdir(migrationDir)).filter((name) => name.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(file, migrationDir), 'utf8');
      await local.env.DB.batch(unstable_splitSqlQuery(sql).map((statement) => local.env.DB.prepare(statement)));
    }
    env = { ...local.env, COLLECTOR_API_TOKEN: collectorToken, WORKER_ENVIRONMENT: 'preview', CURRENT_ISSUE_API_URL: 'https://issue.batch2d-final-gate.test/current' };
    sourceId = await createSource(env, { sourceKey: 'batch2d-final-gate-source', name: 'Batch2-D final gate source', baseUrl: sourceOrigin, homepageUrl: sourceOrigin, lotteryId: 'new_macau_mark_six' });
    columnId = await createColumn(env, sourceId, {
      columnKey: 'batch2d-final-gate-column', name: 'Batch2-D final gate column', listUrl: `${sourceOrigin}/list`,
      parsingRules: { articleLinkSelector: 'a.article', titleSelector: 'h1', bodySelector: '.body' },
    });
    vi.stubGlobal('fetch', async () => {
      if (issueMode === 'timeout') throw new Error('injected issue API timeout');
      if (issueMode === 'unknown') return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } });
      return new Response(JSON.stringify({ expect: String(currentIssue - 1), openTime: `${settledBeijingDay} 12:00:00` }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
  }, 30_000);

  afterEach(async () => {
    vi.stubGlobal('fetch', originalFetch);
    await local?.dispose();
  });

  async function request(path: string, init: RequestInit = {}, requestEnv: Env = env): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set('authorization', `Bearer ${collectorToken}`);
    headers.set('content-type', 'application/json');
    return worker.fetch(new Request(`https://worker.batch2d-final-gate.test${path}`, { ...init, headers }), requestEnv);
  }

  async function addTask(key: string): Promise<void> {
    const issueState = await persistCurrentIssueState(env, {
      latestDrawIssue: currentIssue,
      targetIssue: currentIssue,
      openTime: '',
      latestDrawDate: '',
      resolvedAt: new Date().toISOString(),
      basis: 'latest-draw-today',
      source: 'batch2d-final-gate-test',
    });
    await enqueueTask(env, {
      key, type: 'listing', date: beijingToday, sourceId, columnId, rulesVersion: 1, issueEpoch: issueState.issueEpoch,
      category: 'batch2d-final-gate-column', payload: {
        listUrl: `${sourceOrigin}/list`, articleLimitMode: 'auto', imageLimitMode: 'auto',
        maxPages: 20, maxRequests: 120, timeBudgetSeconds: 60, maxArticles: 10, maxImages: 10,
        currentIssue, issueEpoch: issueState.issueEpoch, requireCurrentIssue: true,
      },
    }, '2026-12-13T00:00:00.000Z').run();
  }

  async function advanceIssue(issue: number): Promise<void> {
    currentIssue = issue;
    await persistCurrentIssueState(env, {
      latestDrawIssue: issue,
      targetIssue: issue,
      openTime: '',
      latestDrawDate: '',
      resolvedAt: new Date().toISOString(),
      basis: 'latest-draw-today',
      source: 'batch2d-final-gate-test',
    });
  }

  async function claim(workerId: string): Promise<Record<string, string>> {
    const response = await request('/api/collector/tasks/claim', { method: 'POST', body: JSON.stringify({ workerId, maxTasks: 1 }) });
    expect(response.status).toBe(200);
    const tasks = (await response.json() as { tasks: Array<Record<string, string>> }).tasks;
    expect(tasks).toHaveLength(1);
    return tasks[0];
  }

  async function article(key: string, issueNo = 346): Promise<Record<string, unknown>> {
    const title = `${key} title`;
    const body = `<p>${key}</p>`;
    const contentHash = await sha256Hex(JSON.stringify({ title, body, publishedAt: null, imageHashes: [] }));
    const sourceUrl = `${sourceOrigin}/article/${key}`;
    const ingestIdempotencyKey = await sha256Hex(`article-v1\0batch2d-final-gate-source\0batch2d-final-gate-column\0${sourceUrl}\0${contentHash}`);
    return { articleKey: key, sourceUrl, title, body, contentHash, ingestIdempotencyKey, issueNo, images: [] };
  }

  async function articleCount(): Promise<number> {
    return (await env.DB.prepare('SELECT COUNT(*) AS count FROM articles').first<number>('count')) ?? 0;
  }

  function envBeforeAtomicBatch(callback: () => Promise<void>): Env {
    const base = env.DB;
    let articleBatches = 0;
    const injected = new Proxy(base as object, {
      get(target, property, receiver) {
        if (property === 'batch') {
          return async (statements: D1PreparedStatement[]) => {
            const sql = statements.map((statement) => String((statement as unknown as { statement?: string }).statement ?? '')).join('\n');
            if (sql.includes('INSERT INTO collector_ingest_ledger')) {
              articleBatches += 1;
              if (articleBatches === 1) await callback();
            }
            return base.batch(statements);
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === 'function' ? value.bind(base) : value;
      },
    }) as D1Database;
    return { ...env, DB: injected };
  }

  it('reproduces the race when the issue changes after the Worker check and before the first article write', async () => {
    await addTask('race-before-first-article');
    const task = await claim('race-before-first-article-runner');
    expect((await request(`/api/collector/tasks/${task.taskId}/current-issue`, { method: 'POST', body: JSON.stringify({ leaseToken: task.leaseToken, expectedIssue: 346 }) })).status).toBe(200);
    await advanceIssue(347);
    const response = await request(`/api/collector/tasks/${task.taskId}/result`, {
      method: 'POST',
      body: JSON.stringify({ leaseToken: task.leaseToken, runId: 'race-before-first-article-run', status: 'completed', articles: [await article('race-first')] }),
    });
    // Desired invariant: the Worker must reject the old issue. Current code returns 200 and writes it.
    expect(response.status).toBe(409);
    expect(await articleCount()).toBe(0);
  });

  it('rejects the whole atomic Result when the issue changes before its write batch', async () => {
    await addTask('race-before-second-article');
    const task = await claim('race-before-second-article-runner');
    const response = await request(`/api/collector/tasks/${task.taskId}/result`, {
      method: 'POST',
      body: JSON.stringify({ leaseToken: task.leaseToken, runId: 'race-before-second-article-run', status: 'completed', articles: [await article('race-one'), await article('race-two')] }),
    }, envBeforeAtomicBatch(async () => { await advanceIssue(347); }));
    // Article writes and Run finalization share one D1 batch, so no prefix may survive.
    expect(response.status).toBe(409);
    expect(await articleCount()).toBe(0);
    expect(await env.DB.prepare('SELECT source_article_id FROM articles ORDER BY id').all<{ source_article_id: string }>()).toMatchObject({
      results: [],
    });
  });

  it('rejects a Result when Collector validation passed but Worker receives it after the issue changed', async () => {
    await addTask('collector-pass-worker-change');
    const task = await claim('collector-pass-worker-change-runner');
    expect((await request(`/api/collector/tasks/${task.taskId}/progress`, { method: 'POST', body: JSON.stringify({ leaseToken: task.leaseToken, runId: 'collector-pass-worker-change-run', progress: 'running' }) })).status).toBe(200);
    const checked = await request(`/api/collector/tasks/${task.taskId}/current-issue`, { method: 'POST', body: JSON.stringify({ leaseToken: task.leaseToken, runId: 'collector-pass-worker-change-run', expectedIssue: 346 }) });
    expect(checked.status).toBe(200);
    currentIssue = 347;
    const response = await request(`/api/collector/tasks/${task.taskId}/result`, {
      method: 'POST',
      body: JSON.stringify({ leaseToken: task.leaseToken, runId: 'collector-pass-worker-change-run', status: 'completed', articles: [await article('worker-rejects-old')] }),
    });
    expect(response.status).toBe(409);
    expect(await articleCount()).toBe(0);
    expect((await env.DB.prepare('SELECT status,progress FROM collection_tasks WHERE id=?').bind(Number(task.taskId)).first())).toEqual({ status: 'cancelled', progress: 'stale_issue' });
  });

  it('fails closed when the current-issue endpoint times out or returns an unknown payload', async () => {
    await addTask('issue-failure');
    const task = await claim('issue-failure-runner');
    issueMode = 'timeout';
    const timeout = await request(`/api/collector/tasks/${task.taskId}/result`, { method: 'POST', body: JSON.stringify({ leaseToken: task.leaseToken, status: 'completed', articles: [await article('timeout-old')] }) });
    expect(timeout.status).toBe(503);
    expect(await articleCount()).toBe(0);
    issueMode = 'unknown';
    const unknown = await request(`/api/collector/tasks/${task.taskId}/result`, { method: 'POST', body: JSON.stringify({ leaseToken: task.leaseToken, status: 'partial', articles: [await article('unknown-old')] }) });
    expect(unknown.status).toBe(503);
    expect(await articleCount()).toBe(0);
  });

  it('rolls back article writes when the collection_tasks update fails', async () => {
    await addTask('task-update-failure');
    const task = await claim('task-update-failure-runner');
    const value = { leaseToken: task.leaseToken, runId: 'task-update-failure-run', status: 'completed', articles: [await article('task-update-retry')] };
    await env.DB.prepare(`CREATE TRIGGER fail_task_update BEFORE UPDATE ON collection_tasks WHEN OLD.id=${Number(task.taskId)} AND NEW.status='succeeded' BEGIN SELECT RAISE(ABORT, 'injected task update failure'); END`).run();
    const failed = await request(`/api/collector/tasks/${task.taskId}/result`, { method: 'POST', body: JSON.stringify(value) });
    expect(failed.status).toBe(422);
    expect(await articleCount()).toBe(0);
    await env.DB.prepare('DROP TRIGGER fail_task_update').run();
    const retried = await request(`/api/collector/tasks/${task.taskId}/result`, { method: 'POST', body: JSON.stringify(value) });
    expect(retried.status).toBe(200);
    expect(await articleCount()).toBe(1);
    expect(await env.DB.prepare('SELECT status FROM collection_tasks WHERE id=?').bind(Number(task.taskId)).first<string>('status')).toBe('succeeded');
  });

  it('rolls back article writes when the collector_runs finalization fails', async () => {
    await addTask('run-update-failure');
    const task = await claim('run-update-failure-runner');
    const runId = 'run-update-failure-run';
    expect((await request(`/api/collector/tasks/${task.taskId}/progress`, { method: 'POST', body: JSON.stringify({ leaseToken: task.leaseToken, runId, progress: 'running' }) })).status).toBe(200);
    await env.DB.prepare(`CREATE TRIGGER fail_run_update BEFORE UPDATE ON collector_runs WHEN OLD.run_id='${runId}' BEGIN SELECT RAISE(ABORT, 'injected collector run update failure'); END`).run();
    const failed = await request(`/api/collector/tasks/${task.taskId}/result`, { method: 'POST', body: JSON.stringify({ leaseToken: task.leaseToken, runId, status: 'completed', articles: [await article('run-update-retry')] }) });
    expect(failed.status).toBe(422);
    await env.DB.prepare('DROP TRIGGER fail_run_update').run();
    const taskState = await env.DB.prepare('SELECT status,progress FROM collection_tasks WHERE id=?').bind(Number(task.taskId)).first();
    const runState = await env.DB.prepare('SELECT status FROM collector_runs WHERE run_id=?').bind(runId).first<string>('status');
    expect(taskState).toEqual({ status: 'running', progress: 'running' });
    expect(runState).toBe('running');
    const retried = await request(`/api/collector/tasks/${task.taskId}/result`, { method: 'POST', body: JSON.stringify({ leaseToken: task.leaseToken, runId, status: 'completed', articles: [await article('run-update-retry')] }) });
    expect(retried.status).toBe(200);
    expect(await env.DB.prepare('SELECT status,progress FROM collection_tasks WHERE id=?').bind(Number(task.taskId)).first()).toEqual({ status: 'succeeded', progress: 'result_committed' });
    expect(await env.DB.prepare('SELECT status FROM collector_runs WHERE run_id=?').bind(runId).first<string>('status')).toBe('completed');
  });

  it('keeps a concurrent duplicate Result idempotent', async () => {
    await addTask('concurrent-duplicate-result');
    const task = await claim('concurrent-duplicate-runner');
    const body = JSON.stringify({ leaseToken: task.leaseToken, runId: 'concurrent-duplicate-run', status: 'completed', articles: [await article('concurrent-one')] });
    const responses = await Promise.all([
      request(`/api/collector/tasks/${task.taskId}/result`, { method: 'POST', body }),
      request(`/api/collector/tasks/${task.taskId}/result`, { method: 'POST', body }),
    ]);
    expect(responses.some((response) => response.status === 200)).toBe(true);
    expect(responses.every((response) => [200, 409, 422].includes(response.status))).toBe(true);
    expect(await articleCount()).toBe(1);
    expect(await env.DB.prepare('SELECT status FROM collection_tasks WHERE id=?').bind(Number(task.taskId)).first<string>('status')).toBe('succeeded');
  });

  it('recovers a lease that expires during article submission without duplicating the article', async () => {
    await addTask('lease-expiry-during-submit');
    const task = await claim('lease-expiry-runner');
    const response = await request(`/api/collector/tasks/${task.taskId}/result`, {
      method: 'POST',
      body: JSON.stringify({ leaseToken: task.leaseToken, status: 'completed', articles: [await article('lease-expiry-one')] }),
    }, envBeforeAtomicBatch(async () => { await env.DB.prepare("UPDATE collection_tasks SET lease_expires_at='2000-01-01T00:00:00.000Z' WHERE id=?").bind(Number(task.taskId)).run(); }));
    expect(response.status).toBe(409);
    expect(await articleCount()).toBe(0);
    const noImmediateClaim = await request('/api/collector/tasks/claim', { method: 'POST', body: JSON.stringify({ workerId: 'lease-recovery-first', maxTasks: 1 }) });
    expect((await noImmediateClaim.json() as { tasks: unknown[] }).tasks).toHaveLength(0);
    await env.DB.prepare("UPDATE collection_tasks SET next_run_at='2000-01-01T00:00:00.000Z' WHERE id=?").bind(Number(task.taskId)).run();
    const recovered = await claim('lease-recovery-second');
    const retry = await request(`/api/collector/tasks/${recovered.taskId}/result`, { method: 'POST', body: JSON.stringify({ leaseToken: recovered.leaseToken, status: 'completed', articles: [await article('lease-expiry-one')] }) });
    expect(retry.status).toBe(200);
    expect(await articleCount()).toBe(1);
  });

  it('does not allow an old lease to continue after cancellation during article submission', async () => {
    await addTask('cancel-during-submit');
    const task = await claim('cancel-during-submit-runner');
    const requestEnv = envBeforeAtomicBatch(async () => { await env.DB.prepare('UPDATE collection_tasks SET cancel_requested=1 WHERE id=?').bind(Number(task.taskId)).run(); });
    const response = await request(`/api/collector/tasks/${task.taskId}/result`, { method: 'POST', body: JSON.stringify({ leaseToken: task.leaseToken, status: 'completed', articles: [await article('cancelled-one')] }) }, requestEnv);
    expect(response.status).toBe(409);
    expect(await articleCount()).toBe(0);
    const retry = await request(`/api/collector/tasks/${task.taskId}/result`, { method: 'POST', body: JSON.stringify({ leaseToken: task.leaseToken, status: 'completed', articles: [await article('cancelled-two')] }) });
    expect(retry.status).toBe(409);
    expect(await articleCount()).toBe(0);
  });

  it('retries a partial Result safely when resumeState persistence fails', async () => {
    await addTask('partial-resume-write-failure');
    const task = await claim('partial-resume-runner');
    const value = {
      leaseToken: task.leaseToken, runId: 'partial-resume-failure-run', status: 'partial', articles: [await article('partial-prefix')],
      resumeState: { schemaVersion: 1, taskId: task.taskId, sourceId: 'batch2d-final-gate-source', columnId: 'batch2d-final-gate-column', pageUrl: `${sourceOrigin}/page-2`, articleIndex: 0, attempt: 0, reason: 'page-limit', updatedAt: new Date().toISOString() },
    };
    await env.DB.prepare(`CREATE TRIGGER fail_resume_update BEFORE UPDATE ON collection_tasks WHEN OLD.id=${Number(task.taskId)} AND NEW.status='queued' AND NEW.progress='partial' BEGIN SELECT RAISE(ABORT, 'injected resume state failure'); END`).run();
    const failed = await request(`/api/collector/tasks/${task.taskId}/result`, { method: 'POST', body: JSON.stringify(value) });
    expect(failed.status).toBe(422);
    expect(await articleCount()).toBe(0);
    await env.DB.prepare('DROP TRIGGER fail_resume_update').run();
    const retried = await request(`/api/collector/tasks/${task.taskId}/result`, { method: 'POST', body: JSON.stringify(value) });
    expect(retried.status).toBe(200);
    const state = await env.DB.prepare('SELECT status,progress,resume_state_json AS resumeState FROM collection_tasks WHERE id=?').bind(Number(task.taskId)).first<{ status: string; progress: string; resumeState: string }>();
    expect(state?.status).toBe('queued');
    expect(state?.progress).toBe('partial');
    expect(state?.resumeState).toContain('page-2');
    await env.DB.prepare("UPDATE collection_tasks SET next_run_at='2000-01-01T00:00:00.000Z',retry_after=NULL WHERE id=?").bind(Number(task.taskId)).run();
    const next = await claim('partial-resume-second-runner');
    const completed = await request(`/api/collector/tasks/${next.taskId}/result`, { method: 'POST', body: JSON.stringify({ leaseToken: next.leaseToken, status: 'completed', articles: [await article('partial-tail')] }) });
    expect(completed.status).toBe(200);
    expect(await articleCount()).toBe(2);
  });
});
