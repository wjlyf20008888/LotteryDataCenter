import { readFile, readdir } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getPlatformProxy, unstable_splitSqlQuery, type PlatformProxy } from 'wrangler';
import worker from '../src/index';
import { createColumn, createSource } from '../src/collection-config';
import { enqueueTask } from '../src/collection-tasks';
import { sha256Hex, type Env } from '../src/domain';

const normalToken = 'normal-fixture-isolation-token';
const fixtureToken = 'fixture-only-isolation-token';

describe('strict fixture collector isolation', () => {
  let local: PlatformProxy<Env>;
  let env: Env;
  let sourceId: number;
  let columnId: number;

  beforeEach(async () => {
    local = await getPlatformProxy<Env>({ configPath: 'wrangler.collector-local.toml', persist: false, remoteBindings: false });
    const migrationDir = new URL('../migrations/', import.meta.url);
    for (const file of (await readdir(migrationDir)).filter((name) => name.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(file, migrationDir), 'utf8');
      await local.env.DB.batch(unstable_splitSqlQuery(sql).map((statement) => local.env.DB.prepare(statement)));
    }
    env = { ...local.env, COLLECTOR_API_TOKEN: normalToken, COLLECTOR_FIXTURE_TOKEN: fixtureToken, FIXTURE_API_ENABLED: 'true', WORKER_ENVIRONMENT: 'preview' };
    sourceId = await createSource(env, { sourceKey: 'fixture-source', name: 'Fixture source', baseUrl: 'https://fixture.invalid', homepageUrl: 'https://fixture.invalid' });
    columnId = await createColumn(env, sourceId, {
      columnKey: 'fixture-column', name: 'Fixture column', listUrl: 'https://fixture.invalid/fixtures/sample-page-v1/sample-page.html',
      parsingRules: { articleLinkSelector: 'a.article', titleSelector: 'h1', bodySelector: '.body' }, schedule: { intervalMinutes: 30, startTime: '00:00', endTime: '23:59', timezone: 'Asia/Shanghai' },
    });
  }, 30_000);

  afterEach(async () => { await local?.dispose(); });

  async function request(path: string, token: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set('authorization', `Bearer ${token}`);
    return worker.fetch(new Request(`https://worker.example.test${path}`, { ...init, headers }), env);
  }

  async function addTask(key: string, fixtureId = 'sample-page-v1'): Promise<void> {
    await enqueueTask(env, {
      key, type: 'listing', date: '2026-12-05', sourceId, columnId, rulesVersion: 1,
      executionMode: 'fixture', fixtureId, payload: { timeBudgetSeconds: 10 },
    }, '2026-12-05T00:00:00.000Z').run();
  }

  it('keeps normal and fixture claims, tokens, leases, and recovery in separate modes', async () => {
    for (let index = 0; index < 9; index += 1) await addTask(`fixture-${index}`);
    await addTask('fixture-unknown', 'not-allowlisted');

    const normalClaim = await request('/api/collector/tasks/claim', normalToken, { method: 'POST', body: JSON.stringify({ workerId: 'normal', maxTasks: 8 }) });
    expect(normalClaim.status).toBe(200);
    expect((await normalClaim.json() as { tasks: unknown[] }).tasks).toHaveLength(0);

    expect((await request('/api/collector/fixture/tasks/claim', normalToken, { method: 'POST', body: JSON.stringify({ workerId: 'wrong-token' }) })).status).toBe(401);
    const fixtureClaim = await request('/api/collector/fixture/tasks/claim', fixtureToken, { method: 'POST', body: JSON.stringify({ workerId: 'fixture', maxTasks: 8 }) });
    expect(fixtureClaim.status).toBe(200);
    const tasks = (await fixtureClaim.json() as { tasks: Array<Record<string, unknown>> }).tasks;
    expect(tasks).toHaveLength(8);
    expect(tasks.every((task) => task.executionMode === 'fixture' && task.fixtureId === 'sample-page-v1' && !('listUrl' in task))).toBe(true);

    expect((await request('/api/collector/tasks/claim', fixtureToken, { method: 'POST', body: JSON.stringify({ workerId: 'wrong-route' }) })).status).toBe(401);
    const first = tasks[0];
    expect((await request(`/api/collector/tasks/${first.taskId}/progress`, normalToken, { method: 'POST', body: JSON.stringify({ leaseToken: first.leaseToken, progress: 'wrong-mode' }) })).status).toBe(409);
    expect((await request(`/api/collector/fixture/tasks/${first.taskId}/progress`, fixtureToken, { method: 'POST', body: JSON.stringify({ leaseToken: first.leaseToken, progress: 'fixture-running' }) })).status).toBe(200);
    const remaining = await env.DB.prepare("SELECT COUNT(*) AS count FROM collection_tasks WHERE execution_mode='fixture' AND fixture_id='sample-page-v1' AND status='queued'").first<number>('count');
    expect(remaining).toBe(1);
  });

  it('fails closed when fixture API is disabled and never lets a normal task masquerade as fixture', async () => {
    const disabled = { ...env, FIXTURE_API_ENABLED: 'false' } as Env;
    expect((await worker.fetch(new Request('https://worker.example.test/api/collector/fixture/tasks/claim', { method: 'POST', headers: { authorization: `Bearer ${fixtureToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ workerId: 'fixture' }) }), disabled)).status).toBe(404);
    const production = { ...env, WORKER_ENVIRONMENT: 'production', FIXTURE_API_ENABLED: 'true' } as Env;
    expect((await worker.fetch(new Request('https://worker.example.test/api/collector/fixture/tasks/claim', { method: 'POST', headers: { authorization: `Bearer ${fixtureToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ workerId: 'fixture' }) }), production)).status).toBe(404);
    const normalTask = await enqueueTask(env, { key: 'normal-task', type: 'listing', date: '2026-12-05', sourceId, columnId, payload: {} }, '2026-12-05T00:00:00.000Z').run();
    expect(normalTask.meta.changes).toBe(1);
    const claim = await request('/api/collector/fixture/tasks/claim', fixtureToken, { method: 'POST', body: JSON.stringify({ workerId: 'fixture', maxTasks: 8 }) });
    expect((await claim.json() as { tasks: unknown[] }).tasks).toHaveLength(0);
  });

  it('uses the existing lease and ingest idempotency rules for fixture results', async () => {
    await addTask('fixture-idempotent-1');
    const firstClaim = await request('/api/collector/fixture/tasks/claim', fixtureToken, { method: 'POST', body: JSON.stringify({ workerId: 'fixture-a', maxTasks: 1 }) });
    const first = (await firstClaim.json() as { tasks: Array<Record<string, string>> }).tasks[0];
    await request(`/api/collector/fixture/tasks/${first.taskId}/progress`, fixtureToken, { method: 'POST', body: JSON.stringify({ leaseToken: first.leaseToken, runId: 'fixture-idempotency-run-1', progress: 'fixture_running' }) });
    const title = 'Fixture 幂等文章';
    const body = '<p>固定 Fixture 正文</p>';
    const sourceUrl = 'https://fixture.invalid/fixtures/sample-page-v1/article/sample-1';
    const contentHash = await sha256Hex(JSON.stringify({ title, body, publishedAt: null, imageHashes: [] }));
    const ingestIdempotencyKey = await sha256Hex(`article-v1\0fixture-source\0fixture-column\0${sourceUrl}\0${contentHash}`);
    const article = { articleKey: 'fixture-article-1', sourceUrl, title, body, contentHash, ingestIdempotencyKey, images: [] };
    const firstResult = await request(`/api/collector/fixture/tasks/${first.taskId}/result`, fixtureToken, { method: 'POST', body: JSON.stringify({ leaseToken: first.leaseToken, runId: 'fixture-idempotency-run-1', status: 'completed', articles: [article] }) });
    expect(firstResult.status).toBe(200);

    await addTask('fixture-idempotent-2');
    const secondClaim = await request('/api/collector/fixture/tasks/claim', fixtureToken, { method: 'POST', body: JSON.stringify({ workerId: 'fixture-b', maxTasks: 1 }) });
    const second = (await secondClaim.json() as { tasks: Array<Record<string, string>> }).tasks[0];
    await request(`/api/collector/fixture/tasks/${second.taskId}/progress`, fixtureToken, { method: 'POST', body: JSON.stringify({ leaseToken: second.leaseToken, runId: 'fixture-idempotency-run-2', progress: 'fixture_running' }) });
    const secondResult = await request(`/api/collector/fixture/tasks/${second.taskId}/result`, fixtureToken, { method: 'POST', body: JSON.stringify({ leaseToken: second.leaseToken, runId: 'fixture-idempotency-run-2', status: 'completed', articles: [article] }) });
    expect(secondResult.status).toBe(200);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM articles').first<number>('count')).toBe(1);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM sync_changes').first<number>('count')).toBe(1);
  });

  it('keeps one active Run per task, replays duplicates, and permits the next retry cycle', async () => {
    await addTask('fixture-run-idempotent');
    const claim = await request('/api/collector/fixture/tasks/claim', fixtureToken, { method: 'POST', body: JSON.stringify({ workerId: 'fixture-runner-a', maxTasks: 1 }) });
    const task = (await claim.json() as { tasks: Array<Record<string, string>> }).tasks[0];
    await env.DB.prepare("INSERT INTO collector_runs(run_id,task_id,status,created_at,updated_at) VALUES(?,?,?,?,?)").bind('fixture-stale-run', task.taskId, 'running', '2000-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z').run();
    const progressBody = { leaseToken: task.leaseToken, runId: 'fixture-run-cycle-1', progress: 'fixture_running', statistics: { requestCount: 1 } };
    expect((await request(`/api/collector/fixture/tasks/${task.taskId}/progress`, fixtureToken, { method: 'POST', body: JSON.stringify(progressBody) })).status).toBe(200);
    expect((await request(`/api/collector/fixture/tasks/${task.taskId}/progress`, fixtureToken, { method: 'POST', body: JSON.stringify(progressBody) })).status).toBe(200);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM collector_runs WHERE task_id=?').bind(task.taskId).first<number>('count')).toBe(2);
    expect(await env.DB.prepare("SELECT COUNT(*) AS count FROM collector_runs WHERE task_id=? AND status='running' AND updated_at>'2001-01-01T00:00:00.000Z'").bind(task.taskId).first<number>('count')).toBe(1);

    const competing = await request(`/api/collector/fixture/tasks/${task.taskId}/progress`, fixtureToken, {
      method: 'POST', body: JSON.stringify({ ...progressBody, runId: 'fixture-run-cycle-competing' }),
    });
    expect(competing.status).toBe(409);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM collector_runs WHERE task_id=?').bind(task.taskId).first<number>('count')).toBe(2);

    const competingResult = await request(`/api/collector/fixture/tasks/${task.taskId}/result`, fixtureToken, {
      method: 'POST', body: JSON.stringify({ leaseToken: task.leaseToken, runId: 'fixture-run-cycle-competing', status: 'partial', articles: [], error: 'competing run' }),
    });
    expect(competingResult.status).toBe(409);
    expect((await env.DB.prepare('SELECT status FROM collection_tasks WHERE id=?').bind(task.taskId).first<{ status: string }>())?.status).toBe('running');

    const partial = await request(`/api/collector/fixture/tasks/${task.taskId}/result`, fixtureToken, {
      method: 'POST', body: JSON.stringify({ leaseToken: task.leaseToken, runId: 'fixture-run-cycle-1', status: 'partial', articles: [], error: 'fixture image upload failed' }),
    });
    expect(partial.status).toBe(200);
    expect(await env.DB.prepare('SELECT status,progress,last_error AS lastError FROM collection_tasks WHERE id=?').bind(task.taskId).first()).toMatchObject({ status: 'queued', progress: 'partial', lastError: 'fixture image upload failed' });

    const replay = await request(`/api/collector/fixture/tasks/${task.taskId}/result`, fixtureToken, {
      method: 'POST', body: JSON.stringify({ leaseToken: task.leaseToken, runId: 'fixture-run-cycle-1', status: 'partial', articles: [], error: 'fixture image upload failed' }),
    });
    expect(replay.status).toBe(200);
    expect((await replay.json() as { replayed?: boolean }).replayed).toBe(true);

    await env.DB.prepare("UPDATE collection_tasks SET next_run_at='2000-01-01T00:00:00.000Z',retry_after=NULL WHERE id=?").bind(task.taskId).run();
    const retryClaim = await request('/api/collector/fixture/tasks/claim', fixtureToken, { method: 'POST', body: JSON.stringify({ workerId: 'fixture-runner-b', maxTasks: 1 }) });
    const retryTask = (await retryClaim.json() as { tasks: Array<Record<string, string>> }).tasks[0];
    expect(retryTask.taskId).toBe(task.taskId);
    expect((await request(`/api/collector/fixture/tasks/${task.taskId}/progress`, fixtureToken, {
      method: 'POST', body: JSON.stringify({ leaseToken: retryTask.leaseToken, runId: 'fixture-run-cycle-2', progress: 'fixture_retry' }),
    })).status).toBe(200);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM collector_runs WHERE task_id=?').bind(task.taskId).first<number>('count')).toBe(3);
  });
});
