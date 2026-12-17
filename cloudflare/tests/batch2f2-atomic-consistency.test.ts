import { readFile, readdir } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getPlatformProxy, unstable_splitSqlQuery, type PlatformProxy } from 'wrangler';
import worker from '../src/index';
import { createColumn, createSource } from '../src/collection-config';
import { enqueueTask } from '../src/collection-tasks';
import { persistCurrentIssueState } from '../src/current-issue';
import { sha256Hex, type Env } from '../src/domain';

const token = 'batch2f2-atomic-test-token';
const origin = 'https://batch2f2.example.test';
const settledDay = new Date(Date.now() - 86_400_000).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });

describe('Batch2-F2 D1 atomic issue and Run consistency', () => {
  let local: PlatformProxy<Env>;
  let env: Env;
  let sourceId: number;
  let columnId: number;
  let currentIssue = 346;
  const originalFetch = globalThis.fetch;

  beforeEach(async () => {
    currentIssue = 346;
    local = await getPlatformProxy<Env>({ configPath: 'wrangler.collector-local.toml', persist: false, remoteBindings: false });
    const migrationDir = new URL('../migrations/', import.meta.url);
    for (const file of (await readdir(migrationDir)).filter((name) => name.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(file, migrationDir), 'utf8');
      await local.env.DB.batch(unstable_splitSqlQuery(sql).map((statement) => local.env.DB.prepare(statement)));
    }
    env = { ...local.env, COLLECTOR_API_TOKEN: token, WORKER_ENVIRONMENT: 'preview', CURRENT_ISSUE_API_URL: 'https://batch2f2.example.test/issue' };
    sourceId = await createSource(env, { sourceKey: 'batch2f2-source', name: 'Batch2-F2 source', baseUrl: origin, homepageUrl: origin, lotteryId: 'new_macau_mark_six' });
    columnId = await createColumn(env, sourceId, {
      columnKey: 'batch2f2-column', name: 'Batch2-F2 column', listUrl: `${origin}/list`,
      parsingRules: { articleLinkSelector: 'a.article', titleSelector: 'h1', bodySelector: '.body' },
    });
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ expect: String(currentIssue - 1), openTime: `${settledDay} 12:00:00` }), { status: 200 }));
  });

  afterEach(async () => {
    vi.stubGlobal('fetch', originalFetch);
    await local?.dispose();
  });

  async function request(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set('authorization', `Bearer ${token}`);
    headers.set('content-type', 'application/json');
    return worker.fetch(new Request(`https://worker.example.test${path}`, { ...init, headers }), env);
  }

  async function seedIssue(issue: number) {
    return persistCurrentIssueState(env, {
      latestDrawIssue: issue,
      targetIssue: issue,
      openTime: '',
      latestDrawDate: '',
      resolvedAt: new Date().toISOString(),
      basis: 'latest-draw-today',
      source: 'batch2f2-test',
    });
  }

  async function addTask(key: string, issue = currentIssue, issueEpoch?: number) {
    const binding = issueEpoch === undefined ? await seedIssue(issue) : { issueEpoch };
    await enqueueTask(env, {
      key, type: 'listing', date: '2026-12-14', sourceId, columnId, rulesVersion: 1, issueEpoch: binding.issueEpoch,
      category: 'batch2f2-column', payload: {
        listUrl: `${origin}/list`, articleLimitMode: 'auto', imageLimitMode: 'auto',
        maxPages: 20, maxRequests: 120, timeBudgetSeconds: 60, maxArticles: 10, maxImages: 10,
        currentIssue: issue, issueEpoch: binding.issueEpoch, requireCurrentIssue: true,
      },
    }, new Date().toISOString()).run();
  }

  async function claim(workerId = 'batch2f2-worker'): Promise<Record<string, string>> {
    const response = await request('/api/collector/tasks/claim', { method: 'POST', body: JSON.stringify({ workerId, maxTasks: 1 }) });
    expect(response.status).toBe(200);
    return (await response.json() as { tasks: Array<Record<string, string>> }).tasks[0];
  }

  async function article(key: string, issue: number, suffix = '') {
    const title = `${key} title`;
    const body = `<p>${key}-${issue}${suffix}</p>`;
    const contentHash = await sha256Hex(JSON.stringify({ title, body, publishedAt: null, imageHashes: [] }));
    const sourceUrl = `${origin}/article/${key}`;
    const ingestIdempotencyKey = await sha256Hex(`article-v1\0batch2f2-source\0batch2f2-column\0${sourceUrl}\0${contentHash}`);
    return { articleKey: key, sourceUrl, title, body, issueNo: issue, contentHash, ingestIdempotencyKey, images: [] };
  }

  it('rejects a stale issue before an article UPSERT can overwrite a prior issue', async () => {
    await addTask('first-issue', 346);
    const first = await claim('first-worker');
    currentIssue = 346;
    expect((await request(`/api/collector/tasks/${first.taskId}/result`, { method: 'POST', body: JSON.stringify({ leaseToken: first.leaseToken, runId: 'first-run', status: 'completed', articles: [await article('same-source', 346)] }) })).status).toBe(200);

    currentIssue = 347;
    const newer = await seedIssue(347);
    await addTask('second-issue', 347, newer.issueEpoch);
    const second = await claim('second-worker');
    const rejected = await request(`/api/collector/tasks/${second.taskId}/result`, { method: 'POST', body: JSON.stringify({ leaseToken: second.leaseToken, runId: 'second-run', status: 'completed', articles: [await article('same-source', 347, '-changed')] }) });
    expect(rejected.status).toBe(422);
    expect(await env.DB.prepare('SELECT issue_no AS issueNo FROM articles WHERE source_article_id=?').bind('same-source').first()).toEqual({ issueNo: 346 });
    expect(await env.DB.prepare('SELECT status FROM collection_tasks WHERE id=?').bind(Number(second.taskId)).first()).toEqual({ status: 'running' });
  });

  it('keeps issue epochs monotonic when observations arrive out of order', async () => {
    const first = await seedIssue(346);
    const second = await seedIssue(347);
    const stale = await seedIssue(346);
    expect(second.issueEpoch).toBe(first.issueEpoch + 1);
    expect(stale.targetIssue).toBe(347);
    expect(stale.issueEpoch).toBe(second.issueEpoch);
    expect(await env.DB.prepare('SELECT issue_no AS issueNo,issue_epoch AS issueEpoch FROM collection_issue_state').first()).toEqual({ issueNo: 347, issueEpoch: second.issueEpoch });
  });

  it('commits a duplicate Result concurrently once and projects Run to Task atomically', async () => {
    await addTask('duplicate-result');
    const task = await claim();
    const body = JSON.stringify({ leaseToken: task.leaseToken, runId: 'duplicate-run', status: 'completed', articles: [await article('duplicate', currentIssue)] });
    const responses = await Promise.all([
      request(`/api/collector/tasks/${task.taskId}/result`, { method: 'POST', body }),
      request(`/api/collector/tasks/${task.taskId}/result`, { method: 'POST', body }),
    ]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 200]);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM articles').first<number>('count')).toBe(1);
    expect(await env.DB.prepare('SELECT status FROM collection_tasks WHERE id=?').bind(Number(task.taskId)).first()).toEqual({ status: 'succeeded' });
    expect(await env.DB.prepare('SELECT status FROM collector_runs WHERE run_id=?').bind('duplicate-run').first()).toEqual({ status: 'completed' });
  });

  it('fails closed for a legacy current-issue task without an epoch', async () => {
    await seedIssue(346);
    await enqueueTask(env, {
      key: 'legacy-no-epoch', type: 'listing', date: '2026-12-14', sourceId, columnId, rulesVersion: 1,
      category: 'batch2f2-column', payload: { listUrl: `${origin}/list`, currentIssue: 346, requireCurrentIssue: true },
    }, new Date().toISOString()).run();
    const task = await claim('legacy-worker');
    const response = await request(`/api/collector/tasks/${task.taskId}/result`, { method: 'POST', body: JSON.stringify({ leaseToken: task.leaseToken, status: 'completed', articles: [await article('legacy', 346)] }) });
    expect(response.status).toBe(409);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM articles').first<number>('count')).toBe(0);
  });

  it('rolls back article, links and ledger together when an image link fails', async () => {
    const binding = await seedIssue(346);
    await addTask('image-atomic', 346, binding.issueEpoch);
    const task = await claim('image-worker');
    const sha = 'b'.repeat(64);
    await env.DB.prepare(`INSERT INTO images(sha256,object_key,content_type,byte_size,source_url,created_at,is_deleted) VALUES(?,?,?,?,?,?,0)`).bind(sha, `images/bb/${sha}`, 'image/png', 4, `${origin}/image.png`, new Date().toISOString()).run();
    const base = await article('image-atomic', 346);
    const image = { sourceUrl: `${origin}/image.png`, finalUrl: `${origin}/image.png`, sha256: sha, contentType: 'image/png', byteLength: 4, storageStatus: 'uploaded' as const, r2ObjectKey: `images/bb/${sha}` };
    const response = await request(`/api/collector/tasks/${task.taskId}/result`, { method: 'POST', body: JSON.stringify({ leaseToken: task.leaseToken, runId: 'image-atomic-run', status: 'completed', articles: [{ ...base, images: [image, image] }] }) });
    expect(response.status).toBe(422);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM articles').first<number>('count')).toBe(0);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM collector_ingest_ledger').first<number>('count')).toBe(0);
  });

  it('rejects terminal Run projection after cancellation and leaves the Run non-terminal', async () => {
    await addTask('trigger-rejection');
    const task = await claim('trigger-worker');
    expect((await request(`/api/collector/tasks/${task.taskId}/progress`, { method: 'POST', body: JSON.stringify({ leaseToken: task.leaseToken, runId: 'trigger-run', progress: 'running' }) })).status).toBe(200);
    await env.DB.prepare("UPDATE collection_tasks SET status='cancelled',cancel_requested=1 WHERE id=?").bind(Number(task.taskId)).run();
    await expect(env.DB.prepare("UPDATE collector_runs SET status='completed' WHERE run_id='trigger-run'").run()).rejects.toThrow(/task_run_finalization_guard/);
    expect(await env.DB.prepare('SELECT status FROM collector_runs WHERE run_id=?').bind('trigger-run').first()).toEqual({ status: 'running' });
  });

  it('returns a conflict for zero-row lease writes and preserves a safe retry path', async () => {
    await addTask('lease-zero-row');
    const task = await claim('lease-worker');
    await env.DB.prepare("UPDATE collection_tasks SET lease_expires_at='2000-01-01T00:00:00.000Z' WHERE id=?").bind(Number(task.taskId)).run();
    const response = await request(`/api/collector/tasks/${task.taskId}/result`, { method: 'POST', body: JSON.stringify({ leaseToken: task.leaseToken, status: 'partial', articles: [await article('expired', currentIssue)] }) });
    expect(response.status).toBe(409);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM articles').first<number>('count')).toBe(0);
  });

  it('preserves partial resume state when a second attempt is queued', async () => {
    await addTask('partial-resume');
    const task = await claim('partial-worker');
    const resume = { schemaVersion: 1, page: 2, articleIndex: 0 };
    const response = await request(`/api/collector/tasks/${task.taskId}/result`, { method: 'POST', body: JSON.stringify({ leaseToken: task.leaseToken, runId: 'partial-resume-run', status: 'partial', resumeState: resume, articles: [await article('partial', currentIssue)] }) });
    expect(response.status).toBe(200);
    expect(await env.DB.prepare('SELECT status,progress,resume_state_json AS resume FROM collection_tasks WHERE id=?').bind(Number(task.taskId)).first()).toMatchObject({ status: 'queued', progress: 'partial', resume: JSON.stringify(resume) });
    expect(await env.DB.prepare('SELECT status FROM collector_runs WHERE run_id=?').bind('partial-resume-run').first()).toEqual({ status: 'partial' });
  });

  it('proves the assertion table turns a zero-change guarded write into a D1 rollback', async () => {
    await expect(env.DB.batch([
      env.DB.prepare('UPDATE collection_tasks SET updated_at=? WHERE id=999999').bind(new Date().toISOString()),
      env.DB.prepare('INSERT INTO collection_write_assertions(assertion_id,ok) VALUES(1,changes()=1)'),
    ])).rejects.toThrow();
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM collection_write_assertions').first<number>('count')).toBe(0);
  });
});
