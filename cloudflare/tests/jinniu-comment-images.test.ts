import { readFile, readdir } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getPlatformProxy, unstable_splitSqlQuery, type PlatformProxy } from 'wrangler';
import { createColumn, createSource } from '../src/collection-config';
import { sha256Hex, type Env } from '../src/domain';
import { syncJinniuComments } from '../src/jinniu-comment-sync';

const sourceUrl = 'https://jinniu-comment-source.example/';
const imageUrl = 'https://img.example.test/comment-1.jpg';
const imageBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x01, 0xff, 0xd9]);

function pageHtml(): string {
  const encoded = btoa('https://comments.example/');
  return `<script>"configUrls": decodeURIComponent(atob("${encoded}"))</script>`;
}

function recordPayload(): string {
  const payload = { total: 1, page: 1, page_total: 1, data: [{
    id: 9001, username: '测试用户', time: Math.floor(Date.now() / 1000), top: 1,
    content: `346期 特码 12<img src="${imageUrl}">`, images: '[]', reference_data: [],
  }] };
  return `callback(${JSON.stringify(payload)})`;
}

function recordPayloadFor(ids: number[], pageTotal: number): string {
  const payload = {
    total: 4,
    page: 1,
    page_total: pageTotal,
    data: ids.map((id, index) => ({
      id, username: `用户${id}`, time: Math.floor(Date.now() / 1000) - index,
      top: 1, content: `346期 评论${id}`, images: '[]', reference_data: [],
    })),
  };
  return `callback(${JSON.stringify(payload)})`;
}

describe('Jinniu comment image publication', () => {
  let local: PlatformProxy<Env>;
  let env: Env;
  let sourceId: number;
  let columnId: number;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    local = await getPlatformProxy<Env>({ configPath: 'wrangler.collector-local.toml', persist: false, remoteBindings: false });
    const migrationDir = new URL('../migrations/', import.meta.url);
    for (const file of (await readdir(migrationDir)).filter((name) => name.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(file, migrationDir), 'utf8');
      await local.env.DB.batch(unstable_splitSqlQuery(sql).map((statement) => local.env.DB.prepare(statement)));
    }
    env = { ...local.env, WORKER_ENVIRONMENT: 'local', COMMENT_SYNC_ENABLED: 'true', IMAGE_ALLOWED_HOSTS: 'img.example.test' };
    sourceId = await createSource(env, { sourceKey: 'jinniu-comments', name: '金牛版', baseUrl: sourceUrl, homepageUrl: sourceUrl, lotteryId: 'new_macau_mark_six' });
    columnId = await createColumn(env, sourceId, {
      columnKey: '多说评论', name: '多说评论', listUrl: `${sourceUrl}pinglun.html`,
      parsingRules: { articleLinkSelector: '.ecomment', titleSelector: '.ecommentauthor', bodySelector: '.ecommentcontent' },
    });
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  }, 30_000);

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await local?.dispose();
  });

  function imageResponse(): Response {
    return new Response(imageBytes, { status: 200, headers: { 'content-type': 'image/jpeg', 'content-length': String(imageBytes.byteLength) } });
  }

  it('downloads comment bytes, hashes them, stores them in R2 and links the comment', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(pageHtml(), { status: 200 }))
      .mockResolvedValueOnce(new Response('ok', { status: 200 }))
      .mockResolvedValueOnce(new Response(recordPayload(), { status: 200 }))
      .mockResolvedValueOnce(imageResponse());
    const first = await syncJinniuComments(env, sourceId, columnId, { currentIssue: 346, maxPages: 1 });
    expect(first.status).toBe('completed');
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM collection_comments').first<number>('count')).toBe(1);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM comment_images').first<number>('count')).toBe(1);
    const image = await env.DB.prepare('SELECT sha256,object_key AS objectKey FROM images WHERE is_deleted=0').first<{ sha256: string; objectKey: string }>();
    expect(image?.sha256).toBe(await sha256Hex(imageBytes.buffer));
    const object = await env.IMAGES_BUCKET.get(image!.objectKey);
    expect(object).not.toBeNull();
    expect(new Uint8Array(await object!.arrayBuffer())).toEqual(imageBytes);

    fetchMock
      .mockResolvedValueOnce(new Response(pageHtml(), { status: 200 }))
      .mockResolvedValueOnce(new Response('ok', { status: 200 }))
      .mockResolvedValueOnce(new Response(recordPayload(), { status: 200 }))
      .mockResolvedValueOnce(imageResponse());
    await syncJinniuComments(env, sourceId, columnId, { currentIssue: 346, maxPages: 1 });
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM images WHERE is_deleted=0').first<number>('count')).toBe(1);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM comment_images').first<number>('count')).toBe(1);
  });

  it('allows an authenticated manual run while scheduled comment polling is disabled', async () => {
    env.COMMENT_SYNC_ENABLED = 'false';
    fetchMock
      .mockResolvedValueOnce(new Response(pageHtml(), { status: 200 }))
      .mockResolvedValueOnce(new Response('ok', { status: 200 }))
      .mockResolvedValueOnce(new Response(recordPayloadFor([9051], 1), { status: 200 }));

    const manual = await syncJinniuComments(env, sourceId, columnId, { currentIssue: 346, maxPages: 1, trigger: 'manual' });
    expect(manual.status).toBe('completed');
    expect(manual.inserted).toBe(1);
    expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM collection_comments').first<number>('count'))).toBe(1);

    const scheduled = await syncJinniuComments(env, sourceId, columnId, { currentIssue: 346, trigger: 'scheduled' });
    expect(scheduled.status).toBe('disabled');
  });

  it('keeps the comment but returns partial and backoff when image publication fails', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(pageHtml(), { status: 200 }))
      .mockResolvedValueOnce(new Response('ok', { status: 200 }))
      .mockResolvedValueOnce(new Response(recordPayload(), { status: 200 }))
      .mockResolvedValue(new Response('upstream failure', { status: 503 }));
    const result = await syncJinniuComments(env, sourceId, columnId, { currentIssue: 346, maxPages: 1 });
    expect(result.status).toBe('partial');
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM collection_comments').first<number>('count')).toBe(1);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM comment_images').first<number>('count')).toBe(0);
    expect(await env.DB.prepare('SELECT status FROM comment_sync_state').first<string>('status')).toBe('backoff');
    expect(await env.DB.prepare('SELECT image_failed_count FROM comment_sync_runs').first<number>('image_failed_count')).toBe(1);
    expect(JSON.parse((await env.DB.prepare('SELECT cursor_json AS cursor FROM comment_sync_state').first<{ cursor: string }>())!.cursor).lastCommentKey).toBe('native:9001');
  });

  it('recovers a stale running sync before claiming a new run', async () => {
    const old = '2026-12-16T05:00:00.000Z';
    const now = new Date('2026-12-16T06:00:00.000Z');
    await env.DB.prepare(`INSERT INTO comment_sync_state(source_id,column_id,status,updated_at) VALUES(?,?,?,?)
      ON CONFLICT(source_id,column_id) DO UPDATE SET status='running',updated_at=?`)
      .bind(sourceId, columnId, 'running', old, old).run();
    await env.DB.prepare(`INSERT INTO comment_sync_runs(run_id,source_id,column_id,status,started_at) VALUES(?,?,?,?,?)`)
      .bind('stale-comment-run', sourceId, columnId, 'running', old).run();
    fetchMock
      .mockResolvedValueOnce(new Response(pageHtml(), { status: 200 }))
      .mockResolvedValueOnce(new Response('ok', { status: 200 }))
      .mockResolvedValueOnce(new Response(recordPayload(), { status: 200 }))
      .mockResolvedValueOnce(imageResponse());

    const result = await syncJinniuComments(env, sourceId, columnId, { currentIssue: 346, maxPages: 1, now });
    expect(result.status).toBe('completed');
    expect(await env.DB.prepare(`SELECT status,last_error FROM comment_sync_runs WHERE run_id='stale-comment-run'`).first()).toMatchObject({ status: 'failed', last_error: 'stale_run_recovered' });
    expect(await env.DB.prepare(`SELECT COUNT(*) AS count FROM comment_sync_runs WHERE status='completed'`).first<number>('count')).toBe(1);
    expect(await env.DB.prepare('SELECT status,cursor_json AS cursor FROM comment_sync_state').first()).toMatchObject({ status: 'idle' });
    expect(JSON.parse((await env.DB.prepare('SELECT cursor_json AS cursor FROM comment_sync_state').first<{ cursor: string }>())!.cursor).lastCommentKey).toBe('native:9001');
  });

  it('uses the persisted comment boundary instead of rescanning older pages', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(pageHtml(), { status: 200 }))
      .mockResolvedValueOnce(new Response('ok', { status: 200 }))
      .mockResolvedValueOnce(new Response(recordPayloadFor([9101, 9100], 2), { status: 200 }));
    const first = await syncJinniuComments(env, sourceId, columnId, { currentIssue: 346, maxPages: 1 });
    expect(first.status).toBe('partial');
    const firstCursor = await env.DB.prepare('SELECT cursor_json AS cursor FROM comment_sync_state').first<{ cursor: string }>();
    expect(JSON.parse(firstCursor!.cursor).lastCommentKey).toBe('native:9100');

    fetchMock
      .mockResolvedValueOnce(new Response(pageHtml(), { status: 200 }))
      .mockResolvedValueOnce(new Response('ok', { status: 200 }))
      .mockResolvedValueOnce(new Response(recordPayloadFor([9102, 9100], 2), { status: 200 }));
    const second = await syncJinniuComments(env, sourceId, columnId, { currentIssue: 346, maxPages: 3 });
    expect(second.status).toBe('completed');
    expect(fetchMock).toHaveBeenCalledTimes(6);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM collection_comments').first<number>('count')).toBe(3);
  });

  it('stops at a small resumable batch before the wall-clock budget', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(pageHtml(), { status: 200 }))
      .mockResolvedValueOnce(new Response('ok', { status: 200 }))
      .mockResolvedValueOnce(new Response(recordPayloadFor([9201, 9200], 2), { status: 200 }));

    const first = await syncJinniuComments(env, sourceId, columnId, { currentIssue: 346, maxPages: 1, maxComments: 1 });
    expect(first.status).toBe('partial');
    expect(first.error).toBeUndefined();
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM collection_comments').first<number>('count')).toBe(1);
    expect(await env.DB.prepare('SELECT status FROM comment_sync_state').first<string>('status')).toBe('backoff');
    expect(await env.DB.prepare('SELECT last_error FROM comment_sync_state').first<string | null>('last_error')).toBeNull();

    fetchMock
      .mockResolvedValueOnce(new Response(pageHtml(), { status: 200 }))
      .mockResolvedValueOnce(new Response('ok', { status: 200 }))
      .mockResolvedValueOnce(new Response(recordPayloadFor([9202, 9201], 2), { status: 200 }));
    const second = await syncJinniuComments(env, sourceId, columnId, { currentIssue: 346, maxPages: 1, maxComments: 2 });
    expect(second.status).toBe('completed');
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM collection_comments').first<number>('count')).toBe(2);
  });

  it('recognizes the persisted boundary after the batch limit instead of staying partial forever', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(pageHtml(), { status: 200 }))
      .mockResolvedValueOnce(new Response('ok', { status: 200 }))
      .mockResolvedValueOnce(new Response(recordPayloadFor([9302, 9301, 9300], 3), { status: 200 }));

    const first = await syncJinniuComments(env, sourceId, columnId, { currentIssue: 346, maxPages: 1, maxComments: 2 });
    expect(first.status).toBe('partial');
    expect(JSON.parse((await env.DB.prepare('SELECT cursor_json AS cursor FROM comment_sync_state').first<{ cursor: string }>())!.cursor).lastCommentKey).toBe('native:9301');

    fetchMock
      .mockResolvedValueOnce(new Response(pageHtml(), { status: 200 }))
      .mockResolvedValueOnce(new Response('ok', { status: 200 }))
      .mockResolvedValueOnce(new Response(recordPayloadFor([9301], 1), { status: 200 }));

    const second = await syncJinniuComments(env, sourceId, columnId, { currentIssue: 346, maxPages: 1, maxComments: 2 });
    expect(second.status).toBe('completed');
    expect(second.error).toBeUndefined();
    expect(await env.DB.prepare('SELECT status FROM comment_sync_state').first<string>('status')).toBe('idle');
  });

});
