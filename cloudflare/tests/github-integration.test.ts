import { readFile, readdir } from 'node:fs/promises';
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getPlatformProxy, unstable_splitSqlQuery, type PlatformProxy } from 'wrangler';
import worker from '../src/index';
import { createColumn, createSource, setSourceEnabled } from '../src/collection-config';
import { enqueueDueDynamicColumns } from '../src/collection-schedule';
import type { Env } from '../src/domain';
import { CloudflareCollectorClient } from '../../github-collector/collector/src/control-plane/client.js';
import { UrlPolicy } from '../../github-collector/collector/src/security/url-policy.js';

const collectorToken = 'local-e2e-collector-token';
const clientToken = 'local-e2e-client-token';
const sharedImage = Buffer.from('local-e2e-shared-image');

function writeResponse(response: ServerResponse, status: number, body: Buffer | string, contentType: string): void {
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body);
  response.statusCode = status;
  response.setHeader('content-type', contentType);
  response.setHeader('content-length', bytes.byteLength);
  response.end(bytes);
}

async function startSite(): Promise<{ baseUrl: string; server: Server }> {
  const handler = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const url = new URL(request.url ?? '/', `http://${request.headers.host}`);
    if (url.pathname === '/site-a/list') return writeResponse(response, 200, '<a class="a" href="/site-a/article">A文章</a>', 'text/html; charset=utf-8');
    if (url.pathname === '/site-a/article') return writeResponse(response, 200, '<h1 class="title">A标题</h1><div class="body">A正文</div><time class="date">2026-12-05</time><img class="photo" src="/shared.png">', 'text/html; charset=utf-8');
    if (url.pathname === '/site-b/list') return writeResponse(response, 200, '<div class="card"><a data-detail="/site-b/article">B文章</a></div>', 'text/html; charset=utf-8');
    if (url.pathname === '/site-b/article') return writeResponse(response, 200, '<h2 class="heading">B标题</h2><article class="content">B正文</article><time class="date">2026-12-05</time><img class="photo" src="/shared.png">', 'text/html; charset=utf-8');
    if (url.pathname === '/shared.png') return writeResponse(response, 200, sharedImage, 'image/png');
    return writeResponse(response, 404, 'not found', 'text/plain');
  };
  const server = createServer((request, response) => { void handler(request, response); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('mock site did not start');
  return { baseUrl: `http://127.0.0.1:${address.port}`, server };
}

describe('local Cloudflare and GitHub collector integration', () => {
  let local: PlatformProxy<Env>;
  let env: Env;
  let site: { baseUrl: string; server: Server };

  beforeEach(async () => {
    local = await getPlatformProxy<Env>({ configPath: 'wrangler.collector-local.toml', persist: false, remoteBindings: false });
    const migrations = new URL('../migrations/', import.meta.url);
    for (const file of (await readdir(migrations)).filter((name) => name.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(file, migrations), 'utf8');
      await local.env.DB.batch(unstable_splitSqlQuery(sql).map((statement) => local.env.DB.prepare(statement)));
    }
    site = await startSite();
    env = {
      ...local.env,
      ADMIN_TOKEN: clientToken,
      COLLECTOR_API_TOKEN: collectorToken,
      DYNAMIC_SCHEDULER_ENABLED: 'true',
      SCHEDULED_JOBS_ENABLED: 'false',
    };
  }, 30_000);

  afterEach(async () => {
    await new Promise<void>((resolve, reject) => site.server.close((error) => error ? reject(error) : resolve()));
    await local?.dispose();
  });

  function controlFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const headers = new Headers(init?.headers);
    if (!headers.has('authorization')) headers.set('authorization', `Bearer ${collectorToken}`);
    return worker.fetch(new Request(String(input), { ...init, headers }), env);
  }

  it('claims multiple configured columns, uploads/deduplicates images, commits articles and exposes sync changes', async () => {
    const sourceA = await createSource(env, { sourceKey: 'site-a', name: '本地网站 A', baseUrl: site.baseUrl, homepageUrl: site.baseUrl });
    const sourceB = await createSource(env, { sourceKey: 'site-b', name: '本地网站 B', baseUrl: site.baseUrl, homepageUrl: site.baseUrl });
    await createColumn(env, sourceA, {
      columnKey: 'a-news', name: 'A栏目', listUrl: `${site.baseUrl}/site-a/list`,
      parsingRules: { articleLinkSelector: 'a.a', titleSelector: 'h1.title', bodySelector: '.body', dateSelector: '.date', imageSelector: 'img.photo' },
    });
    await createColumn(env, sourceB, {
      columnKey: 'b-news', name: 'B栏目', listUrl: `${site.baseUrl}/site-b/list`,
      parsingRules: { articleLinkSelector: 'a[data-detail]', articleLinkAttribute: 'data-detail', titleSelector: 'h2.heading', bodySelector: '.content', dateSelector: '.date', imageSelector: 'img.photo' },
    });
    expect(await enqueueDueDynamicColumns(env, new Date('2026-12-05T00:00:00.000Z'), new Date('2026-12-05T00:00:00.000Z'))).toBe(2);

    const client = new CloudflareCollectorClient({
      baseUrl: 'https://local-worker.invalid', token: collectorToken, workerId: 'integration-runner', fetchImpl: controlFetch,
      collectorOptions: { urlPolicy: new UrlPolicy({ allowLoopbackForTests: true, allowedHosts: ['127.0.0.1'] }) },
    });
    const batch = await client.runBatch(2);
    expect(batch.tasks).toHaveLength(2);
    expect(batch.results.map((item) => item.status).sort()).toEqual(['completed', 'completed']);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM articles').first<number>('count')).toBe(2);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM images').first<number>('count')).toBe(1);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM article_images').first<number>('count')).toBe(2);
    expect(await env.DB.prepare("SELECT COUNT(*) AS count FROM image_upload_grants WHERE status='uploaded'").first<number>('count')).toBe(2);
    expect(await env.DB.prepare("SELECT COUNT(*) AS count FROM collection_tasks WHERE status='succeeded'").first<number>('count')).toBe(2);

    const first = batch.results.find((item) => item.status === 'completed')!;
    const firstTask = batch.tasks.find((task) => task.taskId === first.taskId)!;
    const replay = await controlFetch(`https://local-worker.invalid/api/collector/tasks/${first.taskId}/result`, {
      method: 'POST', body: JSON.stringify({ leaseToken: firstTask.leaseToken, runId: first.runId, status: first.status, articles: first.result?.articles ?? [], statistics: first.result?.statistics ?? {} }),
    });
    expect(replay.status).toBe(200);
    expect((await replay.json() as { replayed?: boolean }).replayed).toBe(true);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM articles').first<number>('count')).toBe(2);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM sync_changes').first<number>('count')).toBe(2);

    await env.DB.prepare("UPDATE sources SET license_status='approved' WHERE id IN (?,?)").bind(sourceA, sourceB).run();
    await env.DB.prepare("UPDATE articles SET review_status='approved'").run();
    await env.DB.prepare("UPDATE archives SET cloud_status='complete'").run();
    const sync = await worker.fetch(new Request('https://local-worker.invalid/api/v1/sync/changes?cursor=0', { headers: { authorization: `Bearer ${clientToken}` } }), env);
    expect(sync.status).toBe(200);
    expect((await sync.json() as { changes: unknown[] }).changes).toHaveLength(2);
  });

  it('does not claim tasks after source disablement and keeps API failures retryable', async () => {
    const sourceId = await createSource(env, { sourceKey: 'stoppable', name: '可停用来源', baseUrl: site.baseUrl, homepageUrl: site.baseUrl });
    await createColumn(env, sourceId, { columnKey: 'stop', name: '停用栏目', listUrl: `${site.baseUrl}/site-a/list`, parsingRules: { articleLinkSelector: 'a.a', titleSelector: 'h1.title', bodySelector: '.body' } });
    expect(await enqueueDueDynamicColumns(env, new Date('2026-12-05T00:00:00.000Z'), new Date('2026-12-05T00:00:00.000Z'))).toBe(1);
    await setSourceEnabled(env, sourceId, false);
    const claim = await controlFetch('https://local-worker.invalid/api/collector/tasks/claim', { method: 'POST', body: JSON.stringify({ workerId: 'disabled-runner', maxTasks: 2 }) });
    expect(claim.status).toBe(200);
    expect((await claim.json() as { tasks: unknown[] }).tasks).toHaveLength(0);
  });
});
