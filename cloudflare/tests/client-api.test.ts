import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import { getPlatformProxy, unstable_splitSqlQuery, type PlatformProxy } from 'wrangler';
import type { Env } from '../src/domain';
import worker from '../src/index';
import { purgeArchiveDate } from '../src/lifecycle';

const origin = 'https://client-api.invalid';
const clientToken = 'desktop-client-test-token';

describe('read-only desktop client API', () => {
  let platform: PlatformProxy<Env> | undefined;
  let env: Env;
  beforeAll(async () => {
    platform = await getPlatformProxy<Env>({ configPath: 'wrangler.admin-local.toml', persist: false, remoteBindings: false });
    env = { ...platform.env, CLIENT_READ_TOKEN: clientToken };
    const files = ['0001_init.sql', '0008_multi_source_management.sql', '0012_collection_control_plane.sql', '0013_auto_collection_modes.sql', '0016_issue_epoch_and_run_finalization.sql', '0019_jinniu_comments.sql', '0020_article_source_column.sql'];
    for (const file of files) {
      const sql = await (await import('node:fs/promises')).readFile(new URL(`../migrations/${file}`, import.meta.url), 'utf8');
      await env.DB.batch(unstable_splitSqlQuery(sql).map((query) => env.DB.prepare(query)));
    }
    await env.DB.prepare("INSERT INTO sources(source_key,name,base_url,license_status,access_status,is_enabled,created_at,updated_at) VALUES('desktop-source','桌面测试来源','https://source.invalid','approved','ok',1,datetime('now'),datetime('now'))").run();
    const source = await env.DB.prepare("SELECT id FROM sources WHERE source_key='desktop-source'").first<{ id: number }>();
    await env.DB.prepare("INSERT INTO source_columns(source_id,column_key,name,list_url,rules_json,schedule_json,is_enabled,created_at,updated_at) VALUES(?,?,?,?,?,'{}',1,datetime('now'),datetime('now'))")
      .bind(source!.id, 'desktop-column', '动态图文栏目', 'https://source.invalid/list', '{"articleLinkSelector":"a"}').run();
    const column = await env.DB.prepare("SELECT id FROM source_columns WHERE source_id=?").bind(source!.id).first<{ id: number }>();
    await env.DB.prepare("INSERT INTO archives(archive_date,lottery_id,updated_at) VALUES('2026-12-20','new_macau_mark_six',datetime('now'))").run();
    await env.DB.prepare("INSERT INTO articles(lottery_id,source_id,source_column_id,archive_date,issue_no,source_article_id,title,body_html,body_text,source_url,collected_at,updated_at,content_hash,review_status,is_prediction) VALUES('new_macau_mark_six',?,?,?,?,?,?,?,?,?,?,?,?,?,1)")
      .bind(source!.id, column!.id, '2026-12-20', 355, 'desktop-article', '完整标题', '<p>完整正文</p>', '完整正文', 'https://source.invalid/article', '2026-12-20T01:00:00.000Z', '2026-12-20T01:00:00.000Z', 'a'.repeat(64), 'approved').run();
  }, 30_000);
  afterAll(async () => { await platform?.dispose(); });

  function request(path: string, token = clientToken): Promise<Response> {
    return worker.fetch(new Request(new URL(path, origin), { headers: token ? { authorization: `Bearer ${token}` } : undefined }), env);
  }

  it('requires the separate read-only token and returns dynamic configuration', async () => {
    expect((await request('/api/client/v1/configuration', '')).status).toBe(401);
    const response = await request('/api/client/v1/configuration');
    expect(response.status).toBe(200);
    const body = await response.json() as { sources: Array<{ id: number }>; columns: Array<{ sourceId: number; name: string }> };
    expect(body.sources).toHaveLength(1);
    expect(body.columns).toEqual([expect.objectContaining({ name: '动态图文栏目', sourceId: body.sources[0].id })]);
  });

  it('returns full article content and supports incremental changes', async () => {
    const list = await (await request('/api/client/v1/articles?limit=10')).json() as { items: Array<{ bodyText: string; columnId: number | null }> };
    expect(list.items).toEqual([expect.objectContaining({ bodyText: '完整正文', columnId: expect.any(Number) })]);
    const changes = await (await request('/api/client/v1/sync/changes?cursor=0')).json() as { items: unknown[] };
    expect(changes.items).toEqual([]);
  });

  it('returns the issue contract without exposing write routes', async () => {
    expect((await request('/api/client/v1/issue')).status).toBe(200);
    expect((await worker.fetch(new Request(new URL('/api/client/v1/configuration', origin), { method: 'POST', headers: { authorization: `Bearer ${clientToken}` } }), env)).status).toBe(405);
  });

  it('emits a deletion change before physically purging an article', async () => {
    const result = await purgeArchiveDate(env, '2026-12-20', 'test-admin', 'desktop-sync-test');
    expect(result.articles).toBe(1);
    const changes = await (await request('/api/client/v1/sync/changes?cursor=0')).json() as { items: Array<{ operation: string; entityType: string }> };
    expect(changes.items).toEqual(expect.arrayContaining([expect.objectContaining({ operation: 'delete', entityType: 'article' })]));
  });
});
