import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import { getPlatformProxy, unstable_splitSqlQuery, type PlatformProxy } from 'wrangler';
import type { Env } from '../src/domain';
import worker from '../src/index';
import { purgeArchiveDate } from '../src/lifecycle';
import { freezePayload, readExactCache } from '../src/number-frequency-snapshots';
import { FREQUENCY_SCOPES } from '../src/number-frequency-excel';
import { numberSnapshotHistoryContent } from '../src/admin-view';
import { readNumberSnapshotHistory } from '../src/number-frequency-snapshots';

const origin = 'https://client-api.invalid';
const clientToken = 'desktop-client-test-token';

describe('read-only desktop client API', () => {
  let platform: PlatformProxy<Env> | undefined;
  let env: Env;
  beforeAll(async () => {
    platform = await getPlatformProxy<Env>({ configPath: 'wrangler.admin-local.toml', persist: false, remoteBindings: false });
    env = { ...platform.env, CLIENT_READ_TOKEN: clientToken };
    const files = ['0001_init.sql', '0008_multi_source_management.sql', '0012_collection_control_plane.sql', '0013_auto_collection_modes.sql', '0016_issue_epoch_and_run_finalization.sql', '0019_jinniu_comments.sql', '0020_article_source_column.sql', '0048_article_organizer_number_frequency.sql', '0049_number_frequency_snapshots.sql'];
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

  it('returns only active image-bearing article metadata without article body, preserving the legacy path and cursor', async () => {
    const old = await env.DB.prepare("SELECT id FROM articles WHERE source_article_id='desktop-article'").first<{id:number}>();
    const articleId=old!.id;
    const data=await env.DB.prepare("SELECT * FROM articles WHERE id=?").bind(articleId).first<{source_id:number;source_column_id:number}>();
    await env.DB.prepare("INSERT INTO articles(lottery_id,source_id,source_column_id,issue_no,source_article_id,title,body_html,body_text,source_url,collected_at,updated_at,content_hash,review_status,is_prediction) VALUES('new_macau_mark_six',?,?,?,?,?,?,?,?,?,?,?,?,1)")
      .bind(data!.source_id,data!.source_column_id,355,'desktop-picture','彩图标题','<p>私密文字</p>','私密文字','https://source.invalid/picture','2026-12-21T01:00:00.000Z','2026-12-21T01:00:00.000Z','b'.repeat(64),'approved').run();
    const picture=await env.DB.prepare("SELECT id FROM articles WHERE source_article_id='desktop-picture'").first<{id:number}>();
    await env.DB.prepare("INSERT INTO images(sha256,object_key,content_type,byte_size,source_url,created_at,is_deleted) VALUES(?,?,?,?,?,datetime('now'),0),(?,?,?,?,?,datetime('now'),1)")
      .bind('a'.repeat(64),'a.png','image/png',100,'https://source.invalid/a','b'.repeat(64),'b.png','image/png',100,'https://source.invalid/b').run();
    const image=await env.DB.prepare("SELECT id FROM images WHERE object_key='a.png'").first<{id:number}>();
    const deleted=await env.DB.prepare("SELECT id FROM images WHERE object_key='b.png'").first<{id:number}>();
    await env.DB.prepare('INSERT INTO article_images(article_id,image_id,sort_order) VALUES(?,?,0),(?,?,0)').bind(picture!.id,image!.id,articleId,deleted!.id).run();
    const response=await request('/api/client/v1/articles?imagesOnly=1&limit=1');
    expect(response.status).toBe(200);
    const list=await response.json() as {items:Array<{id:number}>;nextAfterId:number};
    expect(list.items).toEqual([expect.objectContaining({id:picture!.id,bodyHtml:'',bodyText:'',images:[expect.objectContaining({id:image!.id})]})]);
    expect(list.nextAfterId).toBe(picture!.id);
    expect((await request('/api/client/v1/articles/'+articleId+'?imagesOnly=1')).status).toBe(404);
    expect(await (await request('/api/client/v1/articles/'+picture!.id+'?imagesOnly=1')).json()).toMatchObject({bodyHtml:'',bodyText:''});
    expect(await (await request('/api/client/v1/articles/'+picture!.id)).json()).toMatchObject({bodyText:'私密文字'});
    expect(await (await request('/api/client/v1/articles?imagesOnly=1&q='+encodeURIComponent('私密文字'))).json()).toMatchObject({items:[]});
    expect(await (await request('/api/client/v1/articles?imagesOnly=1&afterId='+picture!.id)).json()).toMatchObject({items:[]});
    expect(await env.DB.prepare('SELECT body_text FROM articles WHERE id=?').bind(picture!.id).first()).toMatchObject({body_text:'私密文字'});
  });

  it('lists and reads exact complete cached statistics and immutable post-draw imports without evidence', async () => {
    const day='2026-12-26', issue=360, generated='2026-12-27T01:00:00.000Z', captured='2026-12-27T05:00:00.000Z';
    const statements=[];
    for (const scope of FREQUENCY_SCOPES) {
      const key=day+':'+issue+':'+scope;
      statements.push(env.DB.prepare("INSERT INTO article_organizer_number_frequency_runs VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)")
        .bind(key,day,issue,scope,12,3,2,1,0,'{}','[{\"title\":\"DO NOT EXPOSE\"}]',generated,generated));
      for(let number=1;number<=49;number++){
        statements.push(env.DB.prepare('INSERT INTO article_organizer_number_frequency_rows VALUES(?,?,?,?,?,?,?,?)')
          .bind(key,number,999,scope==='all_7'?number:50-number,2,scope==='all_7'?number+2:52-number,'[{\"title\":\"DO NOT EXPOSE\"}]','[]'));
      }
    }
    await env.DB.batch(statements);
    // This same-day assumption remains strict for automatic snapshots.
    await expect(readExactCache(env.DB,{archiveDate:day,issueNo:issue},new Date())).rejects.toThrow('snapshot_cache_timestamp_invalid');
    const data=await readExactCache(env.DB,{archiveDate:day,issueNo:issue},new Date(),false);
    const payload={...freezePayload(data!,'cache',undefined),captureMode:'historical_cache_import' as const};
    // Future defensive allowlist regression: even unexpected legacy evidence is not returned.
    payload.data.scopes.seventh.entries[0].directEvidence=[{title:'DO NOT EXPOSE'}];
    await env.DB.prepare('INSERT INTO article_organizer_number_frequency_snapshots VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .bind(2026,issue,day,captured,generated,'cache',12,9,3,3,3,payload.intersection?.length??null,JSON.stringify(payload)).run();
    const path='/api/client/v1/number-frequency';
    expect((await request(path,'')).status).toBe(401);
    expect((await worker.fetch(new Request(new URL(path,origin),{method:'POST',headers:{authorization:'Bearer '+clientToken}}),env)).status).toBe(405);
    const periods=await (await request(path)).json();
    expect(periods).toEqual({items:[
      {issueYear:2026,issueNo:issue,archiveDate:day,sourceKind:'cache',generatedAt:generated},
      {issueYear:2026,issueNo:issue,archiveDate:day,sourceKind:'snapshot',generatedAt:generated,capturedAt:captured,captureMode:'historical_cache_import'},
    ],hasMore:false,nextPage:null});
    const cacheUrl=path+'?mode=cache&archiveDate='+day+'&issueNo='+issue;
    const snapshotUrl=path+'?mode=snapshot&archiveDate='+day+'&issueNo='+issue;
    for(const mode of ['cache','snapshot']){
      const response=await request(mode==='cache'?cacheUrl:snapshotUrl);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      const detail=await response.json() as {data:typeof payload.data;intersection:typeof payload.intersection};
      expect(detail).toMatchObject({sourceKind:mode,data:{generatedAt:generated,participatingArticleCount:9}});
      expect(detail.data.scopes.seventh.entries).toHaveLength(49);
      expect(detail.data.scopes.seventh.entries[0]).toMatchObject({number:1,rank:1,totalCount:51});
      expect(detail.intersection).toEqual(payload.intersection);
      expect(JSON.stringify(detail)).not.toContain('DO NOT EXPOSE');
      expect(JSON.stringify(detail)).not.toContain('directEvidence');
    }
    expect((await request(path+'?mode=cache&archiveDate=2027-02-30&issueNo=1')).status).toBe(400);
    expect((await request(path+'?mode=cache&archiveDate=2026-12-25&issueNo=359')).status).toBe(404);
    // Incomplete cache is excluded and no backfill/repair happens as a side effect.
    await env.DB.prepare('DELETE FROM article_organizer_number_frequency_rows WHERE run_key=? AND number=1').bind(day+':'+issue+':seventh').run();
    expect((await request(cacheUrl)).status).toBe(404);
    expect((await request(snapshotUrl)).status).toBe(200);
    expect(await (await request(path)).json()).toMatchObject({items:[expect.objectContaining({sourceKind:'snapshot'})]});
    const history=await readNumberSnapshotHistory(env.DB,new URLSearchParams('archiveDate='+day+'&issueNo='+issue));
    expect(history.selected?.captureMode).toBe('historical_cache_import');
    expect(numberSnapshotHistoryContent(history,new URLSearchParams(),day)).toContain('历史补存（非开奖前）');
    expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM article_organizer_number_frequency_rows').first<{count:number}>())?.count).toBe(146);
  },30_000);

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
