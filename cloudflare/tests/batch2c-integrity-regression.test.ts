import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getPlatformProxy, unstable_splitSqlQuery, type PlatformProxy } from 'wrangler';
import worker from '../src/index';
import { createColumn, createSource } from '../src/collection-config';
import { enqueueDueDynamicColumns } from '../src/collection-schedule';
import type { Env } from '../src/domain';
import { CloudflareCollectorClient, type LeasedCollectorTask } from '../../collector/src/control-plane/client.js';
import { Collector } from '../../collector/src/collector.js';
import type { DownloadedImage } from '../../collector/src/images/image-downloader.js';
import { UrlPolicy as ClientUrlPolicy } from '../../collector/src/security/url-policy.js';
import { UrlPolicy as CollectorUrlPolicy } from '../../collector/src/security/url-policy.js';

const collectorToken = 'batch2c-test-token';
const beijingToday = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
const settledBeijingDay = new Date(Date.now() - 86_400_000).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
const clock = new Date(`${beijingToday}T08:00:00+08:00`);
const sharedBytes = Buffer.from('batch2c-shared-image-bytes');
const normalBytes = Buffer.from('batch2c-normal-image-bytes');
const forumBytes = Buffer.from('batch2c-forum-image-bytes');

type SiteMode = 'images' | 'switch' | 'resume';
interface SiteState { currentIssue: number; currentIssueReads: number; listRequests: string[]; }
interface SiteFixture { baseUrl: string; server: Server; state: SiteState; }

function send(response: ServerResponse, status: number, body: Buffer | string, contentType: string): void {
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body);
  response.statusCode = status; response.setHeader('content-type', contentType); response.setHeader('content-length', bytes.byteLength); response.end(bytes);
}
function html(body: string): string { return `<html><body>${body}</body></html>`; }

async function startSite(mode: SiteMode): Promise<SiteFixture> {
  const state: SiteState = { currentIssue: 346, currentIssueReads: 0, listRequests: [] };
  const handler = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const url = new URL(request.url ?? '/', `http://${request.headers.host}`);
    if (url.pathname === '/current.json') {
      state.currentIssueReads += 1;
      send(response, 200, JSON.stringify({ expect: String(state.currentIssue - 1).padStart(4, '0'), openTime: `${settledBeijingDay} 12:00:00` }), 'application/json');
      return;
    }
    if (mode === 'images') {
      if (url.pathname === '/normal/list') return send(response, 200, html('<a class="normal" href="/normal/article">346期普通图文</a>'), 'text/html');
      if (url.pathname === '/forum/list') return send(response, 200, html('<a class="forum-post" href="/forum/post">346期论坛精帖</a>'), 'text/html');
      if (url.pathname === '/normal/article') return send(response, 200, html('<h1 class="title">346期普通图文</h1><div class="body">346期正文</div><img class="photo" src="/shared.png"><img class="photo2" src="/normal.png">'), 'text/html');
      if (url.pathname === '/forum/post') return send(response, 200, html('<h1 class="forum-title">346期论坛精帖</h1><div class="forum-body">346期论坛正文</div><img class="photo" src="/shared.png"><img class="photo2" src="/forum.png">'), 'text/html');
      if (url.pathname === '/shared.png') return send(response, 200, sharedBytes, 'image/png');
      if (url.pathname === '/normal.png') return send(response, 200, normalBytes, 'image/png');
      if (url.pathname === '/forum.png') return send(response, 200, forumBytes, 'image/png');
    }
    if (mode === 'switch') {
      if (url.pathname === '/switch/list') {
        state.listRequests.push(url.search || '?page=1');
        return send(response, 200, url.searchParams.get('page') === '2' ? html('<a class="switch" href="/switch/article-2">347期新期文章</a>') : html('<a class="switch" href="/switch/article-1">346期旧期文章</a><a class="next" href="/switch/list?page=2">下一页</a>'), 'text/html');
      }
      if (url.pathname === '/switch/article-1') { state.currentIssue = 347; return send(response, 200, html('<h1 class="title">346期旧期文章</h1><div class="body">346期正文</div>'), 'text/html'); }
      if (url.pathname === '/switch/article-2') return send(response, 200, html('<h1 class="title">347期新期文章</h1><div class="body">347期正文</div>'), 'text/html');
    }
    if (mode === 'resume') {
      if (url.pathname === '/resume/list') {
        const page = Number(url.searchParams.get('page') ?? '1'); state.listRequests.push(`page=${page}`);
        const next = page < 3 ? `<a class="next" href="/resume/list?page=${page + 1}">下一页</a>` : '';
        return send(response, 200, html(`<a class="resume" href="/resume/article-${page}">346期续采文章${page}</a>${next}`), 'text/html');
      }
      const match = url.pathname.match(/^\/resume\/article-(\d+)$/);
      if (match) return send(response, 200, html(`<h1 class="title">346期续采文章${match[1]}</h1><div class="body">346期续采正文${match[1]}</div>`), 'text/html');
    }
    send(response, 404, 'not found', 'text/plain');
  };
  const server = createServer((request, response) => { void handler(request, response); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('fixture site did not start');
  return { baseUrl: `http://127.0.0.1:${address.port}`, server, state };
}

async function migrate(local: PlatformProxy<Env>): Promise<void> {
  const migrationDir = new URL('../migrations/', import.meta.url);
  for (const file of (await readdir(migrationDir)).filter((name) => name.endsWith('.sql')).sort()) {
    const sql = await readFile(new URL(file, migrationDir), 'utf8');
    await local.env.DB.batch(unstable_splitSqlQuery(sql).map((statement) => local.env.DB.prepare(statement)));
  }
}
function schedule(maxPages = 2): Record<string, unknown> {
  return { intervalMinutes: 30, startTime: '08:00', endTime: '20:30', timezone: 'Asia/Shanghai', articleLimit: 1, imageLimit: 1, maxPages, maxRequests: 40, timeBudgetSeconds: 60, maxArticles: 20, maxImages: 20, autoScheduleEnabled: true };
}
function controlFetch(env: Env, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const headers = new Headers(init?.headers); if (!headers.has('authorization')) headers.set('authorization', `Bearer ${collectorToken}`);
  return worker.fetch(new Request(String(input), { ...init, headers }), env);
}
function hash(bytes: Uint8Array): string { return createHash('sha256').update(bytes).digest('hex'); }
function image(bytes: Buffer): DownloadedImage { return { sourceUrl: 'https://fixture.invalid/image.png', finalUrl: 'https://fixture.invalid/image.png', contentType: 'image/png', byteLength: bytes.byteLength, sha256: hash(bytes), bytes }; }
function uploader(client: CloudflareCollectorClient): (task: LeasedCollectorTask, value: DownloadedImage, runId: string) => Promise<unknown> {
  return (client as unknown as { uploadImage: (task: LeasedCollectorTask, value: DownloadedImage, runId: string) => Promise<unknown> }).uploadImage.bind(client);
}
async function rejected(promise: Promise<unknown>): Promise<unknown> { try { await promise; throw new Error('expected rejection'); } catch (error) { return error; } }
async function createEnv(site: SiteFixture, local: PlatformProxy<Env>): Promise<{ env: Env; sourceId: number }> {
  const env = { ...local.env, WORKER_ENVIRONMENT: 'local', DYNAMIC_SCHEDULER_ENABLED: 'true', SCHEDULED_JOBS_ENABLED: 'false', COLLECTOR_API_TOKEN: collectorToken, CURRENT_ISSUE_API_URL: `${site.baseUrl}/current.json` } as Env;
  const sourceId = await createSource(env, { sourceKey: 'batch2c-source', name: 'Batch2-C fixture source', baseUrl: site.baseUrl, homepageUrl: site.baseUrl });
  return { env, sourceId };
}

describe('Batch2-C regression suite after Batch2-D fixes', () => {
  let local: PlatformProxy<Env>; let site: SiteFixture | undefined;
  beforeEach(async () => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(clock); local = await getPlatformProxy<Env>({ configPath: 'wrangler.collector-local.toml', persist: false, remoteBindings: false }); await migrate(local); }, 30_000);
  afterEach(async () => { const activeSite = site; site = undefined; if (activeSite) await new Promise<void>((resolve, reject) => activeSite.server.close((error) => error ? reject(error) : resolve())); vi.useRealTimers(); await local?.dispose(); });

  it('uploads real bytes for ordinary and forum columns, hashes/deduplicates them, and replays Result idempotently', async () => {
    site = await startSite('images'); const { env, sourceId } = await createEnv(site, local);
    await createColumn(env, sourceId, { columnKey: 'ordinary-images', name: '普通图文', listUrl: `${site.baseUrl}/normal/list`, articleLimitMode: 'auto', imageLimitMode: 'auto', parsingRules: { articleLinkSelector: 'a.normal', titleSelector: 'h1.title', bodySelector: '.body', imageSelectors: ['img.photo', 'img.photo2'] }, schedule: schedule() });
    await createColumn(env, sourceId, { columnKey: 'forum-images', name: '论坛精帖', listUrl: `${site.baseUrl}/forum/list`, articleLimitMode: 'auto', imageLimitMode: 'auto', parsingRules: { articleLinkSelector: 'a.forum-post', titleSelector: '.forum-title', bodySelector: '.forum-body', imageSelectors: ['img.photo', 'img.photo2'], parserMode: 'forum', forumPageMode: 'linked' }, schedule: schedule() });
    expect(await enqueueDueDynamicColumns(env, clock, clock)).toBe(2);
    const client = new CloudflareCollectorClient({ baseUrl: 'https://local-worker.invalid', token: collectorToken, workerId: 'batch2c-image-runner', fetchImpl: controlFetch.bind(null, env), collectorOptions: { urlPolicy: new ClientUrlPolicy({ allowLoopbackForTests: true, allowedHosts: ['127.0.0.1'] }) } });
    const batch = await client.runBatch(2);
    expect(batch.results.map((result) => result.status).sort()).toEqual(['completed', 'completed']);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM articles').first<number>('count')).toBe(2);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM images').first<number>('count')).toBe(3);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM article_images').first<number>('count')).toBe(4);
    for (const [bytes] of [[sharedBytes], [normalBytes], [forumBytes]] as const) { const object = await env.IMAGES_BUCKET.get(`images/${hash(bytes).slice(0, 2)}/${hash(bytes)}`); expect(object).toBeTruthy(); expect(Buffer.from(await object!.arrayBuffer())).toEqual(bytes); }
    const completed = batch.results.find((result) => result.status === 'completed')!; const task = batch.tasks.find((candidate) => candidate.taskId === completed.taskId)!;
    const replay = await controlFetch(env, `https://local-worker.invalid/api/collector/tasks/${task.taskId}/result`, { method: 'POST', body: JSON.stringify({ leaseToken: task.leaseToken, runId: completed.runId, status: completed.status, articles: completed.result?.articles ?? [], statistics: completed.result?.statistics ?? {} }) });
    expect(replay.status).toBe(200); expect((await replay.json() as { replayed?: boolean }).replayed).toBe(true); expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM articles').first<number>('count')).toBe(2);
  }, 90_000);

  it('requeues after a real control-plane image PUT failure and succeeds on the next Claim', async () => {
    site = await startSite('images'); const { env, sourceId } = await createEnv(site, local);
    await createColumn(env, sourceId, { columnKey: 'retry-images', name: '失败重试图文', listUrl: `${site.baseUrl}/normal/list`, articleLimitMode: 'auto', imageLimitMode: 'auto', parsingRules: { articleLinkSelector: 'a.normal', titleSelector: 'h1.title', bodySelector: '.body', imageSelector: 'img.photo' }, schedule: schedule() });
    expect(await enqueueDueDynamicColumns(env, clock, clock)).toBe(1); let failPut = true;
    const flaky = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => { if (failPut && init?.method === 'PUT' && String(input).includes('/api/collector/images/')) { failPut = false; return new Response(JSON.stringify({ error: 'simulated image transport failure' }), { status: 502 }); } return controlFetch(env, input, init); };
    const first = await new CloudflareCollectorClient({ baseUrl: 'https://local-worker.invalid', token: collectorToken, workerId: 'batch2c-retry-1', fetchImpl: flaky, collectorOptions: { urlPolicy: new ClientUrlPolicy({ allowLoopbackForTests: true, allowedHosts: ['127.0.0.1'] }) } }).runBatch(1);
    expect(first.results[0].status).toBe('partial'); const taskId = Number(first.tasks[0].taskId); expect(await env.DB.prepare('SELECT status,progress FROM collection_tasks WHERE id=?').bind(taskId).first()).toMatchObject({ status: 'queued', progress: 'partial' });
    await env.DB.prepare("UPDATE collection_tasks SET next_run_at='2000-01-01T00:00:00.000Z',retry_after='2000-01-01T00:00:00.000Z' WHERE id=?").bind(taskId).run();
    const second = await new CloudflareCollectorClient({ baseUrl: 'https://local-worker.invalid', token: collectorToken, workerId: 'batch2c-retry-2', fetchImpl: controlFetch.bind(null, env), collectorOptions: { urlPolicy: new ClientUrlPolicy({ allowLoopbackForTests: true, allowedHosts: ['127.0.0.1'] }) } }).runBatch(1);
    expect(second.results[0].status).toBe('completed'); expect(await env.DB.prepare('SELECT status FROM collection_tasks WHERE id=?').bind(taskId).first<string>('status')).toBe('succeeded'); expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM articles').first<number>('count')).toBe(1);
  }, 90_000);

  it('stops the old task when the current issue changes at a pagination boundary', async () => {
    site = await startSite('switch'); const { env, sourceId } = await createEnv(site, local);
    await createColumn(env, sourceId, { columnKey: 'switch-column', name: '期号切换', listUrl: `${site.baseUrl}/switch/list`, articleLimitMode: 'auto', imageLimitMode: 'auto', parsingRules: { articleLinkSelector: 'a.switch', titleSelector: 'h1.title', bodySelector: '.body', nextPageSelector: 'a.next' }, schedule: schedule() });
    expect(await enqueueDueDynamicColumns(env, clock, clock)).toBe(1);
    const batch = await new CloudflareCollectorClient({ baseUrl: 'https://local-worker.invalid', token: collectorToken, workerId: 'batch2c-switch-runner', fetchImpl: controlFetch.bind(null, env), collectorOptions: { urlPolicy: new ClientUrlPolicy({ allowLoopbackForTests: true, allowedHosts: ['127.0.0.1'] }) } }).runBatch(1);
    expect(batch.results[0].status).toBe('failed'); expect(site.state.currentIssue).toBe(347); expect(site.state.currentIssueReads).toBeGreaterThanOrEqual(2); expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM articles').first<number>('count')).toBe(0); expect((await env.DB.prepare('SELECT status,progress FROM collection_tasks').first())).toEqual({ status: 'cancelled', progress: 'stale_issue' });
  }, 90_000);

  it('closes a two-Claim three-page resume cycle with partial article persistence and no duplicates', async () => {
    site = await startSite('resume'); const { env, sourceId } = await createEnv(site, local);
    await createColumn(env, sourceId, { columnKey: 'resume-column', name: '三页续采', listUrl: `${site.baseUrl}/resume/list`, articleLimitMode: 'auto', imageLimitMode: 'auto', parsingRules: { articleLinkSelector: 'a.resume', titleSelector: 'h1.title', bodySelector: '.body', nextPageSelector: 'a.next' }, schedule: schedule(2) });
    expect(await enqueueDueDynamicColumns(env, clock, clock)).toBe(1);
    const first = await new CloudflareCollectorClient({ baseUrl: 'https://local-worker.invalid', token: collectorToken, workerId: 'batch2c-resume-1', fetchImpl: controlFetch.bind(null, env), collectorOptions: { urlPolicy: new ClientUrlPolicy({ allowLoopbackForTests: true, allowedHosts: ['127.0.0.1'] }), defaultTaskConcurrency: 1 } }).runBatch(1);
    expect(first.results[0].status).toBe('partial'); const taskId = Number(first.tasks[0].taskId); const saved = await env.DB.prepare('SELECT status,progress,resume_state_json AS resume FROM collection_tasks WHERE id=?').bind(taskId).first<{ status: string; progress: string; resume: string }>(); expect(saved).toMatchObject({ status: 'queued', progress: 'partial' }); expect(saved?.resume).toContain('page=3'); expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM articles').first<number>('count')).toBe(2);
    await env.DB.prepare("UPDATE collection_tasks SET next_run_at='2000-01-01T00:00:00.000Z',retry_after='2000-01-01T00:00:00.000Z' WHERE id=?").bind(taskId).run(); site.state.listRequests.length = 0;
    const second = await new CloudflareCollectorClient({ baseUrl: 'https://local-worker.invalid', token: collectorToken, workerId: 'batch2c-resume-2', fetchImpl: controlFetch.bind(null, env), collectorOptions: { urlPolicy: new ClientUrlPolicy({ allowLoopbackForTests: true, allowedHosts: ['127.0.0.1'] }), defaultTaskConcurrency: 1 } }).runBatch(1);
    expect(second.results[0].status).toBe('completed'); expect(site.state.listRequests).toEqual(['page=3']); expect(await env.DB.prepare('SELECT status,progress FROM collection_tasks WHERE id=?').bind(taskId).first()).toMatchObject({ status: 'succeeded', progress: 'result_committed' }); expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM articles').first<number>('count')).toBe(3); expect(await env.DB.prepare('SELECT COUNT(DISTINCT source_article_id) AS count FROM articles').first<number>('count')).toBe(3);
  }, 90_000);

  it('classifies upload-confirm failure and partial image success/failure without claiming uploaded', async () => {
    const task = { taskId: 'upload-diagnostic', sourceId: '1', columnId: '1', leaseToken: 'lease', leaseExpiresAt: '2026-12-14T00:00:00.000Z', leaseGeneration: 1, rulesVersion: 1 } as unknown as LeasedCollectorTask;
    const client = new CloudflareCollectorClient({ baseUrl: 'https://local-worker.invalid', token: 'diagnostic-token', maxRequestRetries: 0, fetchImpl: async (input, init) => { if (String(input).endsWith('/image-grants')) return new Response(JSON.stringify({ grants: [{ grantId: 'grant', uploadToken: 'grant-token', uploadUrl: 'https://local-worker.invalid/upload', completeUrl: 'https://local-worker.invalid/complete', objectKey: 'images/diagnostic' }] })); if (init?.method === 'PUT') return new Response(null, { status: 200 }); if (init?.method === 'POST') return new Response(JSON.stringify({ error: 'confirmation unavailable' }), { status: 502 }); throw new Error('unexpected request'); } });
    const error = await rejected(uploader(client)(task, image(Buffer.from('confirm-failure')), 'run-confirm')); expect(String(error)).toContain('image-confirm');
    const uploaded: Array<{ storageStatus: 'uploaded'; r2ObjectKey: string }> = [];
    const collector = new Collector({ urlPolicy: new CollectorUrlPolicy({ allowLoopbackForTests: true, allowedHosts: ['127.0.0.1'] }), defaultMaxRetries: 0, fetchImpl: async (input) => { const url = String(input); if (url.endsWith('/list')) return new Response('<a href="/article">346期文章</a>'); if (url.endsWith('/article')) return new Response('<h1>346期文章</h1><div class="body">346期正文</div><img class="photo" src="/good.png"><img class="photo2" src="/bad.png">'); if (url.endsWith('/good.png')) return new Response(Buffer.from('good-image'), { headers: { 'content-type': 'image/png' } }); return new Response('bad', { status: 503 }); }, onImage: async (value) => { const result = { storageStatus: 'uploaded' as const, r2ObjectKey: `mock/${value.sha256}` }; uploaded.push(result); return result; } });
    const result = await collector.run({ tasks: [{ taskId: 'partial-images', sourceId: '1', columnId: '1', listUrl: 'http://127.0.0.1/list', parsingRules: { articleLinkSelector: 'a', titleSelector: 'h1', bodySelector: '.body', imageSelectors: ['img.photo', 'img.photo2'] }, currentIssue: 346, requireCurrentIssue: true, articleLimitMode: 'auto', imageLimitMode: 'auto', maxPages: 1, maxRequests: 10, maxArticles: 10, maxImages: 10 }] });
    expect(result.results[0].status).toBe('partial'); expect(uploaded).toHaveLength(1); expect(result.results[0].failures[0]?.stage).toBe('image');
  }, 90_000);
});
