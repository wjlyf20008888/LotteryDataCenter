import { readFile, readdir } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getPlatformProxy, unstable_splitSqlQuery, type PlatformProxy } from 'wrangler';
import worker from '../src/index';
import { createColumn, createSource } from '../src/collection-config';
import { enqueueTask } from '../src/collection-tasks';
import { sha256Hex, type Env } from '../src/domain';
import { persistCurrentIssueState } from '../src/current-issue';

const token = 'batch2d-collector-test-token';
const sourceOrigin = 'https://batch2d.example.test';
const settledDay = new Date(Date.now() - 86_400_000).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });

describe('Batch2-D partial ingest and live issue revalidation', () => {
  let local: PlatformProxy<Env>;
  let env: Env;
  let sourceId: number;
  let columnId: number;
  let currentIssue = 346;
  let issueAvailable = true;
  const originalFetch = globalThis.fetch;

  beforeEach(async () => {
    local = await getPlatformProxy<Env>({ configPath: 'wrangler.collector-local.toml', persist: false, remoteBindings: false });
    const migrationDir = new URL('../migrations/', import.meta.url);
    for (const file of (await readdir(migrationDir)).filter((name) => name.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(file, migrationDir), 'utf8');
      await local.env.DB.batch(unstable_splitSqlQuery(sql).map((statement) => local.env.DB.prepare(statement)));
    }
    env = { ...local.env, COLLECTOR_API_TOKEN: token, WORKER_ENVIRONMENT: 'preview', CURRENT_ISSUE_API_URL: 'https://issue.example.test/current' };
    sourceId = await createSource(env, { sourceKey: 'batch2d-source', name: 'Batch2-D source', baseUrl: sourceOrigin, homepageUrl: sourceOrigin, lotteryId: 'new_macau_mark_six' });
    columnId = await createColumn(env, sourceId, {
      columnKey: 'batch2d-column', name: 'Batch2-D column', listUrl: `${sourceOrigin}/list`,
      parsingRules: { articleLinkSelector: 'a.article', titleSelector: 'h1', bodySelector: '.body' },
    });
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());
    vi.stubGlobal('fetch', async () => issueAvailable
      ? new Response(JSON.stringify({ expect: String(currentIssue - 1), openTime: `${settledDay} 12:00:00` }), { status: 200, headers: { 'content-type': 'application/json' } })
      : new Response('temporary issue feed failure', { status: 503 }));
  }, 30_000);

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

  async function addTask(key: string, payload: Record<string, unknown> = {}, date = '2026-12-13'): Promise<void> {
    const mergedPayload: Record<string, unknown> = {
      listUrl: `${sourceOrigin}/list`, articleLimitMode: 'auto', imageLimitMode: 'auto',
      maxPages: 20, maxRequests: 120, timeBudgetSeconds: 60, maxArticles: 10, maxImages: 10,
      ...payload,
    };
    const issue = mergedPayload.requireCurrentIssue === true && Number.isSafeInteger(mergedPayload.currentIssue) ? Number(mergedPayload.currentIssue) : undefined;
    let issueEpoch: number | undefined;
    if (issue !== undefined) {
      const state = await env.DB.prepare('SELECT issue_no AS issueNo,issue_epoch AS issueEpoch FROM collection_issue_state WHERE lottery_id=?').bind('new_macau_mark_six').first<{ issueNo: number; issueEpoch: number }>();
      if (state?.issueNo === issue) issueEpoch = state.issueEpoch;
      else issueEpoch = (await persistCurrentIssueState(env, {
        latestDrawIssue: issue, targetIssue: issue, openTime: '', latestDrawDate: '', resolvedAt: new Date().toISOString(),
        basis: 'latest-draw-today', source: 'test-seed',
      })).issueEpoch;
    }
    await enqueueTask(env, {
      key, type: 'listing', date, sourceId, columnId, rulesVersion: 1, issueEpoch,
      category: 'batch2d-column', payload: mergedPayload,
    }, '2026-12-13T00:00:00.000Z').run();
  }

  async function claim(workerId: string): Promise<Record<string, string>> {
    const response = await request('/api/collector/tasks/claim', { method: 'POST', body: JSON.stringify({ workerId, maxTasks: 1 }) });
    expect(response.status).toBe(200);
    return (await response.json() as { tasks: Array<Record<string, string>> }).tasks[0];
  }

  async function article(key: string, issueNo?: number, body = `<p>${key}</p>`): Promise<Record<string, unknown>> {
    const title = `${key} title`;
    const contentHash = await sha256Hex(JSON.stringify({ title, body, publishedAt: null, imageHashes: [] }));
    const sourceUrl = `${sourceOrigin}/article/${key}`;
    const ingestIdempotencyKey = await sha256Hex(`article-v1\0batch2d-source\0batch2d-column\0${sourceUrl}\0${contentHash}`);
    return { articleKey: key, sourceUrl, title, body, contentHash, ingestIdempotencyKey, ...(issueNo === undefined ? {} : { issueNo }), images: [] };
  }

  it('commits articles from a partial result, resumes the cursor, and finishes without duplicates', async () => {
    await addTask('partial-three-pages');
    const first = await claim('partial-runner-a');
    const firstArticles = [await article('page-1'), await article('page-2')];
    const partialBody = {
      leaseToken: first.leaseToken, runId: 'partial-run-1', status: 'partial', articles: firstArticles,
      resumeState: { schemaVersion: 1, taskId: first.taskId, sourceId: 'batch2d-source', columnId: 'batch2d-column', pageUrl: `${sourceOrigin}/page-3`, articleIndex: 0, attempt: 0, reason: 'page-limit', updatedAt: new Date().toISOString() },
      statistics: { articleCount: 2 },
    };
    expect((await request(`/api/collector/tasks/${first.taskId}/result`, { method: 'POST', body: JSON.stringify(partialBody) })).status).toBe(200);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM articles').first<number>('count')).toBe(2);
    const replay = await request(`/api/collector/tasks/${first.taskId}/result`, { method: 'POST', body: JSON.stringify(partialBody) });
    expect(replay.status).toBe(200);
    expect((await replay.json() as { replayed?: boolean }).replayed).toBe(true);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM articles').first<number>('count')).toBe(2);

    await env.DB.prepare("UPDATE collection_tasks SET next_run_at='2000-01-01T00:00:00.000Z',retry_after=NULL WHERE id=?").bind(Number(first.taskId)).run();
    const second = await claim('partial-runner-b');
    const third = await article('page-3');
    expect((await request(`/api/collector/tasks/${second.taskId}/result`, { method: 'POST', body: JSON.stringify({
      leaseToken: second.leaseToken, runId: 'partial-run-2', status: 'completed', articles: [third], statistics: { articleCount: 1 },
    }) })).status).toBe(200);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM articles').first<number>('count')).toBe(3);
    expect((await env.DB.prepare('SELECT status,progress FROM collection_tasks WHERE id=?').bind(Number(first.taskId)).first())).toEqual({ status: 'succeeded', progress: 'result_committed' });
  });

  it('archives undated explicit 2027-001 results without inventing publication time', async () => {
    await addTask('historical-001', { currentIssue: 1, requireCurrentIssue: false, historicalTarget: { issueYear: 2027, issueNo: 1 } }, '2027-01-01');
    const task = await claim('historical-001-runner');
    expect(task.archiveDate).toBe('2027-01-01');
    const item = await article('historic001', 1);
    item.articleKey = `${item.sourceUrl}#issue-2027-1`;
    item.ingestIdempotencyKey = await sha256Hex(`article-v1\0batch2d-source\0batch2d-column\0${item.articleKey}\0${item.contentHash}`);
    const response = await request(`/api/collector/tasks/${task.taskId}/result`, { method: 'POST', body: JSON.stringify({
      leaseToken: task.leaseToken, runId: 'historic-001-run', status: 'completed', articles: [item], statistics: { articleCount: 1 },
    }) });
    expect(response.status, await response.clone().text()).toBe(200);
    const stored = await env.DB.prepare('SELECT archive_date AS archiveDate,published_at AS publishedAt,collected_at AS collectedAt,is_prediction AS prediction,issue_no AS issueNo FROM articles').first();
    expect(stored).toMatchObject({ archiveDate: '2027-01-01', publishedAt: null, prediction: 0, issueNo: 1 });
    expect(stored?.collectedAt).toBeTruthy();
  });
  it('records storage outcomes separately from parsed article count', async () => {
    await addTask('storage-counts-first');
    const first = await claim('storage-counts-runner-a');
    const firstArticle = await article('storage-counts-article');
    expect((await request(`/api/collector/tasks/${first.taskId}/result`, { method: 'POST', body: JSON.stringify({
      leaseToken: first.leaseToken, runId: 'storage-counts-run-1', status: 'completed', articles: [firstArticle], statistics: { articleCount: 1 },
    }) })).status).toBe(200);
    const firstStats = await env.DB.prepare('SELECT statistics_json AS statistics FROM collector_runs WHERE run_id=?').bind('storage-counts-run-1').first<{ statistics: string }>();
    expect(JSON.parse(firstStats!.statistics)).toMatchObject({ articleCount: 1, insertedArticleCount: 1, updatedArticleCount: 0, deduplicatedArticleCount: 0 });

    await addTask('storage-counts-second');
    const second = await claim('storage-counts-runner-b');
    expect((await request(`/api/collector/tasks/${second.taskId}/result`, { method: 'POST', body: JSON.stringify({
      leaseToken: second.leaseToken, runId: 'storage-counts-run-2', status: 'completed', articles: [firstArticle], statistics: { articleCount: 1 },
    }) })).status).toBe(200);
    const secondStats = await env.DB.prepare('SELECT statistics_json AS statistics FROM collector_runs WHERE run_id=?').bind('storage-counts-run-2').first<{ statistics: string }>();
    expect(JSON.parse(secondStats!.statistics)).toMatchObject({ articleCount: 1, insertedArticleCount: 0, updatedArticleCount: 0, deduplicatedArticleCount: 1 });
  });

  it('rejects an illegal mixed result and unconfirmed partial images before linking data', async () => {
    await addTask('invalid-partial');
    const task = await claim('invalid-runner');
    const valid = await article('valid');
    const mixed = await request(`/api/collector/tasks/${task.taskId}/result`, { method: 'POST', body: JSON.stringify({
      leaseToken: task.leaseToken, status: 'partial', articles: [valid, { articleKey: 'malformed' }],
    }) });
    expect(mixed.status).toBe(400);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM articles').first<number>('count')).toBe(0);

    const imageArticle = await article('pending-image');
    const image = { sourceUrl: `${sourceOrigin}/image.png`, finalUrl: `${sourceOrigin}/image.png`, sha256: 'a'.repeat(64), contentType: 'image/png', byteLength: 4, storageStatus: 'upload-pending' };
    imageArticle.images = [image];
    const pending = await request(`/api/collector/tasks/${task.taskId}/result`, { method: 'POST', body: JSON.stringify({
      leaseToken: task.leaseToken, status: 'partial', articles: [imageArticle],
    }) });
    expect(pending.status).toBe(422);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM articles').first<number>('count')).toBe(0);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM article_images').first<number>('count')).toBe(0);
  });

  it('rolls back the whole Result when a later article fails and retries it idempotently', async () => {
    await addTask('retry-after-submit-error');
    const task = await claim('retry-runner');
    const first = await article('prefix');
    const bad = await article('bad', undefined, '<p>body that will not match the supplied hash</p>');
    bad.contentHash = 'b'.repeat(64);
    const failed = await request(`/api/collector/tasks/${task.taskId}/result`, { method: 'POST', body: JSON.stringify({
      leaseToken: task.leaseToken, runId: 'retry-run-1', status: 'completed', articles: [first, bad],
    }) });
    expect(failed.status).toBe(422);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM articles').first<number>('count')).toBe(0);
    const retry = await article('bad', undefined, '<p>body that will not match the supplied hash</p>');
    expect((await request(`/api/collector/tasks/${task.taskId}/result`, { method: 'POST', body: JSON.stringify({
      leaseToken: task.leaseToken, runId: 'retry-run-2', status: 'completed', articles: [retry],
    }) })).status).toBe(200);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM articles').first<number>('count')).toBe(1);
    expect(await env.DB.prepare("SELECT status FROM collection_tasks WHERE id=?").bind(Number(task.taskId)).first<string>('status')).toBe('succeeded');
  });

  it('does not commit after lease expiry or cancellation', async () => {
    await addTask('expired-lease');
    const expired = await claim('expired-runner');
    await env.DB.prepare("UPDATE collection_tasks SET lease_expires_at='2000-01-01T00:00:00.000Z' WHERE id=?").bind(Number(expired.taskId)).run();
    const rejectedExpired = await request(`/api/collector/tasks/${expired.taskId}/result`, { method: 'POST', body: JSON.stringify({ leaseToken: expired.leaseToken, status: 'partial', articles: [await article('expired')] }) });
    expect(rejectedExpired.status).toBe(409);

    await addTask('cancelled-lease');
    const cancelled = await claim('cancelled-runner');
    await env.DB.prepare('UPDATE collection_tasks SET cancel_requested=1 WHERE id=?').bind(Number(cancelled.taskId)).run();
    const rejectedCancelled = await request(`/api/collector/tasks/${cancelled.taskId}/result`, { method: 'POST', body: JSON.stringify({ leaseToken: cancelled.leaseToken, status: 'partial', articles: [await article('cancelled')] }) });
    expect(rejectedCancelled.status).toBe(409);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM articles').first<number>('count')).toBe(0);
  });

  it('cancels a stale task when the control-plane issue changes and prevents old-result writes', async () => {
    await addTask('issue-switch', { currentIssue: 346, requireCurrentIssue: true });
    const task = await claim('issue-runner');
    expect((await request(`/api/collector/tasks/${task.taskId}/progress`, { method: 'POST', body: JSON.stringify({ leaseToken: task.leaseToken, runId: 'issue-run-1', progress: 'running' }) })).status).toBe(200);
    expect((await request(`/api/collector/tasks/${task.taskId}/current-issue`, { method: 'POST', body: JSON.stringify({ leaseToken: task.leaseToken, runId: 'issue-run-1', expectedIssue: 346 }) })).status).toBe(200);
    currentIssue = 347;
    const switched = await request(`/api/collector/tasks/${task.taskId}/current-issue`, { method: 'POST', body: JSON.stringify({ leaseToken: task.leaseToken, runId: 'issue-run-1', expectedIssue: 346 }) });
    expect(switched.status).toBe(409);
    expect(await env.DB.prepare('SELECT status,progress,cancel_requested FROM collection_tasks WHERE id=?').bind(Number(task.taskId)).first()).toEqual({ status: 'cancelled', progress: 'stale_issue', cancel_requested: 1 });
    expect((await request(`/api/collector/tasks/${task.taskId}/current-issue`, { method: 'POST', body: JSON.stringify({ leaseToken: task.leaseToken, runId: 'issue-run-1', expectedIssue: 346 }) })).status).toBe(409);
    const oldResult = await request(`/api/collector/tasks/${task.taskId}/result`, { method: 'POST', body: JSON.stringify({ leaseToken: task.leaseToken, runId: 'issue-run-1', status: 'completed', articles: [await article('old', 346)] }) });
    expect(oldResult.status).toBe(200);
    expect((await oldResult.json() as { replayed?: boolean }).replayed).toBe(true);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM articles').first<number>('count')).toBe(0);
  });

  it('blocks result commit when the issue changes immediately before submission', async () => {
    await addTask('issue-switch-before-result', { currentIssue: 346, requireCurrentIssue: true });
    const task = await claim('issue-before-result');
    currentIssue = 347;
    const response = await request(`/api/collector/tasks/${task.taskId}/result`, { method: 'POST', body: JSON.stringify({
      leaseToken: task.leaseToken, runId: 'issue-run-before-result', status: 'completed', articles: [await article('old-before-result', 346)],
    }) });
    expect(response.status).toBe(409);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM articles').first<number>('count')).toBe(0);
    expect((await env.DB.prepare('SELECT status,progress FROM collection_tasks WHERE id=?').bind(Number(task.taskId)).first())).toEqual({ status: 'cancelled', progress: 'stale_issue' });
  });

  it('fails closed when the current issue is unavailable, and accepts only the new issue', async () => {
    await addTask('issue-unavailable', { currentIssue: 346, requireCurrentIssue: true });
    const unavailable = await claim('issue-unavailable-runner');
    issueAvailable = false;
    const check = await request(`/api/collector/tasks/${unavailable.taskId}/current-issue`, { method: 'POST', body: JSON.stringify({ leaseToken: unavailable.leaseToken, expectedIssue: 346 }) });
    expect(check.status).toBe(503);
    const blocked = await request(`/api/collector/tasks/${unavailable.taskId}/result`, { method: 'POST', body: JSON.stringify({ leaseToken: unavailable.leaseToken, status: 'partial', articles: [await article('blocked', 346)] }) });
    expect(blocked.status).toBe(503);
    expect(await env.DB.prepare('SELECT status FROM collection_tasks WHERE id=?').bind(Number(unavailable.taskId)).first<string>('status')).toBe('running');

    issueAvailable = true;
    currentIssue = 347;
    await addTask('new-issue-task', { currentIssue: 347, requireCurrentIssue: true });
    const newTask = await claim('new-issue-runner');
    const accepted = await request(`/api/collector/tasks/${newTask.taskId}/result`, {
      method: 'POST',
      body: JSON.stringify({
        leaseToken: newTask.leaseToken, runId: 'new-issue-run', status: 'completed', articles: [await article('new', 347)],
      }),
    });
    expect(accepted.status).toBe(200);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM articles').first<number>('count')).toBe(1);
    expect((await env.DB.prepare('SELECT issue_no AS issueNo FROM articles').first())).toEqual({ issueNo: 347 });
  });
});
