import { readFile, readdir } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getPlatformProxy, unstable_splitSqlQuery, type PlatformProxy } from 'wrangler';
import { runCollectionQueue } from '../src/collector';
import { withCollectionBudget } from '../src/collection-db';
import { claimTask, enqueueTask, finishTask, type TaskSeed } from '../src/collection-tasks';
import type { Env } from '../src/domain';
import worker from '../src/index';
import { runScheduled } from '../src/scheduler';

const day = '2026-12-04';
const origin = 'https://source.invalid';
const imageUrl = origin + '/sample.png';
const fixturePng = Uint8Array.from(Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jBFsAAAAASUVORK5CYII=', 'base64',
));
const supportedDetail = (heading = '新澳门第338期') =>
  `<div class="big-tit"><h1>${heading}</h1></div><div class="big-con">
    2026年12月04日。<img src="${imageUrl}"></div><div class="next-prev">`;

describe('local collection queue and publication', () => {
  let local: PlatformProxy<Env>;
  let env: Env;
  let clock: Date;
  let sent: number[];
  let fixtureFetch: ReturnType<typeof vi.fn>;
  let metrics: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    local = await getPlatformProxy<Env>({ configPath: 'wrangler.collector-local.toml', persist: false, remoteBindings: false });
    const migrations = new URL('../migrations/', import.meta.url);
    for (const file of (await readdir(migrations)).filter((name) => name.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(file, migrations), 'utf8');
      await local.env.DB.batch(unstable_splitSqlQuery(sql).map((statement) => local.env.DB.prepare(statement)));
    }
    clock = new Date(day + 'T08:00:00+08:00');
    sent = [];
    fixtureFetch = vi.fn(async (url: string) => {
      if (url === origin + '/list.aspx?id=1') return new Response(`
        <a href="/article.aspx?id=100">新澳门第338期</a>
        <a href="/article.aspx?id=100">重复</a>
        <a href="/list.aspx?id=1&page=2">下一页</a>`);
      if (url === origin + '/list.aspx?id=1&page=2') return new Response('<a href="/article.aspx?id=101">另一篇第338期</a>');
      if (url === origin + '/article.aspx?id=100') return new Response(supportedDetail());
      if (url === imageUrl) return new Response(fixturePng, { headers: { 'content-type': 'image/png' } });
      throw new Error('Unexpected source request: ' + url);
    });
    vi.stubGlobal('fetch', fixtureFetch);
    metrics = vi.spyOn(console, 'info').mockImplementation(() => {});
    env = {
      ...local.env, SOURCE_BASE_URL: origin, SOURCE_KEY: 'fixture', SCHEDULED_JOBS_ENABLED: 'true', ADMIN_TOKEN: 'test-bearer',
      COLLECTION_QUEUE: {
        sendBatch: async (messages: Array<{ body: { taskId: number } }>) => { sent.push(...messages.map(({ body }) => body.taskId)); },
      } as unknown as Queue<{ taskId: number }>,
    };
  }, 30_000);

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await local?.dispose();
  });

  function advance(seconds: number) {
    clock = new Date(clock.getTime() + seconds * 1000);
  }

  async function task(key: string) {
    const row = await env.DB.prepare(`SELECT id, task_type AS type, status, progress, retry_count AS retries, next_run_at AS next,
      last_error AS error FROM collection_tasks WHERE task_key=?`)
      .bind(key).first<{ id: number; type: string; status: string; progress: string; retries: number; next: string; error: string }>();
    if (!row) {
      const keys = await env.DB.prepare('SELECT task_key AS key FROM collection_tasks ORDER BY id').all<{ key: string }>();
      throw new Error(`Missing task ${key}. Found: ${keys.results.map((item) => item.key).join(', ')}`);
    }
    return row!;
  }

  function delivery(...ids: number[]) {
    const messages = ids.map((taskId) => ({ body: { taskId }, ack: vi.fn(), retry: vi.fn() }));
    return { messages, batch: { messages } as unknown as MessageBatch<{ taskId: number }> };
  }

  async function deliver(id: number) {
    const { batch, messages } = delivery(id);
    await runCollectionQueue(batch, env, () => clock);
    expect(messages[0].ack).toHaveBeenCalledOnce();
  }

  async function enqueue(seed: Omit<TaskSeed, 'date'>) {
    await enqueueTask(env, { ...seed, date: day }, clock.toISOString()).run();
    return (await task(seed.key)).id;
  }

  async function queryApi<T>(path: string): Promise<T> {
    const response = await worker.fetch(new Request('https://service.invalid/api/v1/' + path, {
      headers: { authorization: 'Bearer test-bearer' },
    }), env);
    expect(response.status).toBe(200);
    return response.json<T>();
  }

  async function approvedSource(): Promise<number> {
    const id = await env.DB.prepare(`INSERT INTO sources(source_key,name,base_url,license_status,created_at,updated_at)
      VALUES('fixture','Fixture',?,'approved',?,?) RETURNING id`).bind(origin, clock.toISOString(), clock.toISOString()).first<number>('id');
    return id!;
  }

  const listingKey = `listing:${day}T08:00:1:1`;
  async function countRows(table: 'articles' | 'sync_changes' | 'article_images') {
    return env.DB.prepare('SELECT COUNT(*) AS count FROM ' + table).first<number>('count');
  }

  it('registers tasks at Cron and processes exactly one listing page per queue delivery', async () => {
    await runScheduled(env, clock, clock);
    expect(fixtureFetch).not.toHaveBeenCalled();
    expect(sent).toHaveLength(5);
    const first = await task(listingKey);
    const other = await task(`listing:${day}T08:00:48:1`);
    const { batch, messages } = delivery(first.id, other.id);
    await runCollectionQueue(batch, env, () => clock);
    expect(messages[0].ack).toHaveBeenCalledOnce();
    expect(messages[1].retry).toHaveBeenCalledOnce();
    expect(fixtureFetch.mock.calls.map(([url]) => url)).toEqual([origin + '/list.aspx?id=1']);
    expect((await task(listingKey)).progress).toBe('listed:1');
    expect((await task('article:1:100')).type).toBe('article');
    const next = await task(listingKey + ':next');
    const before = sent.length;
    await runScheduled(env, clock, clock);
    expect(sent.slice(before)).toContain(next.id);
    expect((await task(listingKey)).id).toBe(first.id);
    await deliver(first.id);
    expect(fixtureFetch).toHaveBeenCalledTimes(1);
    await deliver(next.id);
    expect((await task('article:1:101')).type).toBe('article');
    expect(fixtureFetch.mock.calls[1][0]).toBe(origin + '/list.aspx?id=1&page=2');
    expect(metrics).toHaveBeenCalledWith('collection.d1', { kind: 'cron', queries: 2, limit: 64 });
    expect(metrics).toHaveBeenCalledWith('collection.d1', { kind: 'queue', queries: 3, limit: 16 });
  });

  it('uses the task source base URL instead of the global legacy source URL', async () => {
    const sourceId = await approvedSource();
    env.SOURCE_BASE_URL = 'https://disabled.invalid';
    const id = await enqueue({ key: 'source-specific-listing', type: 'listing', sourceId, category: '挂牌图文', payload: { categoryId: 1, page: 1, maxPages: 1 } });
    await deliver(id);
    expect(fixtureFetch).toHaveBeenCalledWith(origin + '/list.aspx?id=1', expect.anything());
    expect((await task('source-specific-listing')).status).toBe('succeeded');
  });

  it.each([1, 2, 5, 10])('enforces articleLimit=%s across listing pages', async (articleLimit) => {
    const listingId = await enqueue({
      key: `bounded-listing-${articleLimit}`, type: 'listing', category: '挂牌图文',
      payload: { categoryId: 1, page: 1, maxPages: 2, articleLimit, imageLimit: 0 },
    });
    await deliver(listingId);
    const next = await env.DB.prepare('SELECT id FROM collection_tasks WHERE task_key=?').bind(`bounded-listing-${articleLimit}:next`).first<{ id: number }>();
    if (next) await deliver(next.id);
    const count = await env.DB.prepare("SELECT COUNT(*) AS count FROM collection_tasks WHERE task_type='article' AND task_key LIKE ?")
      .bind(`article:${listingId}:%`).first<number>('count');
    expect(count).toBe(Math.min(articleLimit, 2));
    const imageLimit = await env.DB.prepare("SELECT payload_json AS payload FROM collection_tasks WHERE task_type='article' AND task_key LIKE ? ORDER BY id LIMIT 1")
      .bind(`article:${listingId}:%`).first<{ payload: string }>();
    expect(JSON.parse(imageLimit!.payload)).toMatchObject({ imageLimit: 0 });
  });

  it('backs off failures, recovers an interrupted claim by type, and rejects an obsolete lease', async () => {
    const id = await enqueue({ key: 'recovery', type: 'listing', category: '挂牌图文', payload: { categoryId: 1, page: 1, maxPages: 1 } });
    const claims = await Promise.all([claimTask(env, id, clock), claimTask(env, id, clock)]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    const abandoned = claims.find(Boolean);
    expect(abandoned?.type).toBe('listing');
    await deliver(id);
    expect(fixtureFetch).not.toHaveBeenCalled();
    advance(121);
    await runScheduled(env, clock, clock);
    expect(await task('recovery')).toMatchObject({ type: 'listing', status: 'queued', retries: 1, progress: 'lease_expired_retry' });
    const obsoleteWrite = await finishTask(env, abandoned!, clock.toISOString()).run();
    expect(obsoleteWrite.meta.changes).toBe(0);
    await deliver(id);
    expect(fixtureFetch).not.toHaveBeenCalled();
    advance(60);
    fixtureFetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await deliver(id);
    const failed = await task('recovery');
    expect(failed).toMatchObject({ type: 'listing', status: 'queued', retries: 2, progress: 'retry_wait' });
    expect(Date.parse(failed.next) - clock.getTime()).toBe(120_000);
    advance(120);
    await deliver(id);
    expect(await task('recovery')).toMatchObject({ status: 'succeeded', type: 'listing' });
    expect(fixtureFetch.mock.calls.map(([url]) => url)).toEqual([origin + '/list.aspx?id=1', origin + '/list.aspx?id=1']);
    const bad = await enqueue({ key: 'malformed-article', type: 'article', sourceId: 1 });
    await deliver(bad);
    expect((await task('malformed-article')).error).toBe('Invalid article task');
    const badListing = await enqueue({ key: 'malformed-listing', type: 'listing', category: '挂牌图文', payload: { page: 1, maxPages: 1 } });
    await deliver(badListing);
    expect((await task('malformed-listing')).error).toBe('Invalid listing task');
    expect(fixtureFetch).toHaveBeenCalledTimes(2);
  });

  it('counts binding calls and rejects work above the invocation budget', async () => {
    const sentBatch = vi.fn((statements: D1PreparedStatement[]) => env.DB.batch(statements));
    const observedDb = { prepare: (sql: string) => env.DB.prepare(sql), batch: sentBatch } as unknown as D1Database;
    await expect(withCollectionBudget({ ...env, DB: observedDb }, 'queue', async ({ DB }) => {
      for (let i = 0; i < 17; i++) await DB.batch([DB.prepare('SELECT 1'), DB.prepare('SELECT 2')]);
    })).rejects.toThrow('Collection invocation D1 budget exhausted');
    expect(sentBatch).toHaveBeenCalledTimes(16);
    expect(metrics).toHaveBeenCalledWith('collection.d1', { kind: 'queue', queries: 16, limit: 16 });
  });

  it('allows the cron budget to finish a seven-column dynamic window', async () => {
    const sentBatch = vi.fn((statements: D1PreparedStatement[]) => env.DB.batch(statements));
    const observedDb = { prepare: (sql: string) => env.DB.prepare(sql), batch: sentBatch } as unknown as D1Database;
    await expect(withCollectionBudget({ ...env, DB: observedDb }, 'cron', async ({ DB }) => {
      for (let i = 0; i < 65; i++) await DB.batch([DB.prepare('SELECT 1')]);
    })).rejects.toThrow('Collection invocation D1 budget exhausted');
    expect(sentBatch).toHaveBeenCalledTimes(64);
    expect(metrics).toHaveBeenCalledWith('collection.d1', { kind: 'cron', queries: 64, limit: 64 });
  });

  it('redelivers registered work after a queue send fails', async () => {
    const slot = clock;
    const send = vi.spyOn(env.COLLECTION_QUEUE!, 'sendBatch').mockRejectedValueOnce(new Error('queue unavailable'));
    await expect(runScheduled(env, slot, clock)).rejects.toThrow('queue unavailable');
    expect((await task(listingKey)).status).toBe('queued');
    advance(119);
    await runScheduled(env, slot, clock);
    expect(send).toHaveBeenCalledTimes(1);
    advance(1);
    await runScheduled(env, slot, clock);
    expect(sent).toHaveLength(5);
    expect(send).toHaveBeenCalledTimes(2);
    expect(fixtureFetch).not.toHaveBeenCalled();
  });

  it('holds staged articles until their images and sync event can commit together', async () => {
    const sourceId = await approvedSource();
    const articleId = await enqueue({ key: 'article:1:100', type: 'article', articleId: '100', sourceId, category: '挂牌图文' });
    await deliver(articleId);
    const publish = await task(`publish:${articleId}`);
    const image = await task(`image:${articleId}:0`);
    expect(publish).toMatchObject({ status: 'waiting', progress: 'waiting_images' });
    expect(await countRows('articles')).toBe(0);
    expect(await queryApi('sync/changes?cursor=0')).toEqual({ cursor: 0, nextCursor: 0, changes: [] });
    await deliver(publish.id);
    expect(fixtureFetch).toHaveBeenCalledTimes(1);

    fixtureFetch.mockResolvedValueOnce(new Response(null, { status: 502 }));
    await deliver(image.id);
    expect((await task(`publish:${articleId}`)).status).toBe('waiting');
    expect(await countRows('articles')).toBe(0);
    advance(60);
    await deliver(image.id);
    expect((await task(`publish:${articleId}`)).status).toBe('queued');
    expect(await countRows('articles')).toBe(0);

    await env.DB.prepare(`CREATE TRIGGER reject_sync_for_test BEFORE INSERT ON sync_changes
      BEGIN SELECT RAISE(ABORT,'test publication interruption'); END`).run();
    await deliver(publish.id);
    expect((await task(`publish:${articleId}`)).status).toBe('queued');
    expect(await countRows('articles')).toBe(0);
    expect(await countRows('article_images')).toBe(0);
    expect(await countRows('sync_changes')).toBe(0);
    await env.DB.prepare('DROP TRIGGER reject_sync_for_test').run();
    advance(60);
    await deliver(publish.id);
    expect(await countRows('articles')).toBe(1);
    expect(await countRows('article_images')).toBe(1);
    expect(await countRows('sync_changes')).toBe(1);
    const ledger = await queryApi<{ changes: Array<{ entityType: string; operation: string; payloadJson: string }> }>('sync/changes?cursor=0');
    expect(ledger.changes).toHaveLength(1);
    expect(ledger.changes[0]).toMatchObject({ entityType: 'article', operation: 'upsert' });
    expect(JSON.parse(ledger.changes[0].payloadJson)).toEqual({ title: '新澳门第338期', issueNo: 338 });
    const archive = await queryApi<{ articles: Array<{ imagesJson: string }> }>(`archives/${day}`);
    expect(JSON.parse(archive.articles[0].imagesJson)).toEqual([expect.objectContaining({ url: '/api/v1/images/1', contentType: 'image/png' })]);
    await deliver(publish.id);
    expect(await countRows('sync_changes')).toBe(1);

    const duplicate = await enqueue({ key: 'retry-of-same-content', type: 'article', articleId: '100', sourceId, category: '挂牌图文' });
    await deliver(duplicate);
    await deliver((await task(`image:${duplicate}:0`)).id);
    await deliver((await task(`publish:${duplicate}`)).id);
    expect(await countRows('articles')).toBe(1);
    expect(await countRows('article_images')).toBe(1);
    expect(await countRows('sync_changes')).toBe(1);

    const revision = await enqueue({ key: 'revised-content', type: 'article', articleId: '100', sourceId, category: '挂牌图文' });
    fixtureFetch.mockResolvedValueOnce(new Response(supportedDetail('新澳门第338期 修订')));
    await deliver(revision);
    let visible = await queryApi<{ articles: Array<{ title: string }> }>(`archives/${day}`);
    expect(visible.articles[0].title).toBe('新澳门第338期');
    expect(await countRows('sync_changes')).toBe(1);
    await deliver((await task(`image:${revision}:0`)).id);
    await deliver((await task(`publish:${revision}`)).id);
    visible = await queryApi<{ articles: Array<{ title: string }> }>(`archives/${day}`);
    expect(visible.articles[0].title).toBe('新澳门第338期 修订');
    expect(await countRows('articles')).toBe(1);
    expect(await countRows('article_images')).toBe(1);
    expect(await countRows('sync_changes')).toBe(2);
  });
});
