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
    // These indexes already exist in production migrations 0014/0025. This
    // minimal route fixture loads only the relevant schema, so mirror them.
    await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_articles_collected_at ON articles(collected_at,is_deleted)').run();
    await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_comments_posted_id ON collection_comments(posted_at DESC,id DESC)').run();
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

  it('pages exactly the Beijing day of active image metadata and rejects out-of-day detail', async () => {
    const day='2027-01-02';
    const source=await env.DB.prepare("SELECT id FROM sources WHERE source_key='desktop-source'").first<{id:number}>();
    const column=await env.DB.prepare("SELECT id FROM source_columns WHERE source_id=?").bind(source!.id).first<{id:number}>();
    await env.DB.prepare("INSERT INTO images(sha256,object_key,content_type,byte_size,source_url,created_at,is_deleted) VALUES(?,?,?,?,?,datetime('now'),0)")
      .bind('c'.repeat(64),'day.png','image/png',100,'https://source.invalid/day.png').run();
    const image=await env.DB.prepare("SELECT id FROM images WHERE object_key='day.png'").first<{id:number}>();
    const inDay=['2027-01-01T16:00:00Z','2027-01-01T16:00:00.000Z',...Array.from({length:37},(_,i)=>'2027-01-02T00:'+String(i).padStart(2,'0')+':00.000Z'),'2027-01-02T15:59:59.999Z'];
    const samples=[
      {key:'day-before',stamp:'2027-01-01T15:59:59.999Z',hasImage:true},
      ...inDay.slice(0,20).map((stamp,i)=>({key:'day-picture-'+i,stamp,hasImage:true})),
      {key:'day-after',stamp:'2027-01-02T16:00:00Z',hasImage:true},
      {key:'day-after-ms',stamp:'2027-01-02T16:00:00.000Z',hasImage:true},
      {key:'day-text',stamp:'2027-01-02T03:00:00.000Z',hasImage:false},
      ...inDay.slice(20).map((stamp,i)=>({key:'day-picture-'+(i+20),stamp,hasImage:true})),
    ];
    const statements=[];
    for(const [index,sample] of samples.entries()){
      statements.push(env.DB.prepare("INSERT INTO articles(lottery_id,source_id,source_column_id,issue_no,source_article_id,title,body_html,body_text,source_url,collected_at,updated_at,content_hash,review_status,is_prediction) VALUES('new_macau_mark_six',?,?,?,?,?,?,?,?,?,?,?,?,1)")
        .bind(source!.id,column!.id,2,sample.key,sample.key,'<p>PRIVATE ARTICLE BODY</p>','PRIVATE ARTICLE BODY','https://source.invalid/day',sample.stamp,'2027-01-03T01:00:00.000Z',index.toString(16).padStart(64,'0'),'approved'));
      if(sample.hasImage)statements.push(env.DB.prepare("INSERT INTO article_images(article_id,image_id,sort_order) SELECT id,?,0 FROM articles WHERE source_article_id=?").bind(image!.id,sample.key));
    }
    await env.DB.batch(statements);
    type Page={items:Array<{id:number;sourceArticleId:string;collectedAt:string;bodyHtml:string;bodyText:string;images:Array<{id:number}>}>;nextAfterId:number;hasMore:boolean;beijingDate?:string};
    const base='/api/client/v1/articles?imagesOnly=1&beijingDate='+day+'&limit=20';
    expect((await request(base,'')).status).toBe(401);
    const first=await (await request(base+'&afterId=0')).json() as Page;
    expect(first).toMatchObject({beijingDate:day,hasMore:true});
    expect(first.items).toHaveLength(20);
    expect(first.nextAfterId).toBe(first.items[19].id);
    const second=await (await request(base+'&afterId='+first.nextAfterId)).json() as Page;
    expect(second).toMatchObject({beijingDate:day,hasMore:false});
    expect(second.items).toHaveLength(20);
    expect(second.nextAfterId).toBe(second.items[19].id);
    const all=[...first.items,...second.items];
    expect(all.map(a=>a.sourceArticleId)).toEqual(inDay.map((_,i)=>'day-picture-'+i));
    expect(all.map(a=>a.collectedAt)).toEqual(inDay);
    expect(new Set(all.map(a=>a.id)).size).toBe(40);
    expect(all.every(a=>a.bodyHtml===''&&a.bodyText===''&&a.images.length===1&&a.images[0].id===image!.id)).toBe(true);
    const detail='/api/client/v1/articles/'+first.items[0].id+'?imagesOnly=1';
    expect(await (await request(detail+'&beijingDate='+day)).json()).toMatchObject({bodyHtml:'',bodyText:'',collectedAt:inDay[0]});
    expect((await request(detail+'&beijingDate=2027-01-01')).status).toBe(404);
    const out=await env.DB.prepare("SELECT id FROM articles WHERE source_article_id='day-before'").first<{id:number}>();
    expect((await request('/api/client/v1/articles/'+out!.id+'?imagesOnly=1&beijingDate='+day)).status).toBe(404);
    expect((await request('/api/client/v1/articles/'+out!.id+'?imagesOnly=1')).status).toBe(200);
    const empty=await (await request(base+'&afterId='+second.nextAfterId)).json() as Page;
    expect(empty).toEqual({items:[],nextAfterId:second.nextAfterId,hasMore:false,beijingDate:day});
    const legacy=await (await request('/api/client/v1/articles?imagesOnly=1&date=2027-01-01&limit=100')).json() as Page;
    expect(legacy.beijingDate).toBeUndefined();
    expect(legacy.items.map(a=>a.sourceArticleId)).toEqual(['day-before','day-picture-0','day-picture-1']);
    expect((await env.DB.prepare("SELECT body_text FROM articles WHERE id=?").bind(first.items[0].id).first<{body_text:string}>())?.body_text).toBe('PRIVATE ARTICLE BODY');
    expect(await (await request(base+'&q=PRIVATE%20ARTICLE%20BODY')).json()).toMatchObject({items:[],beijingDate:day});
    for(const invalid of ['2027-02-29','2027-02-30','2027-1-2','2027-13-01','','2027-01-02T00:00:00Z']){
      const encoded=encodeURIComponent(invalid);
      expect((await request('/api/client/v1/articles?imagesOnly=1&beijingDate='+encoded)).status).toBe(400);
      expect((await request(detail+'&beijingDate='+encoded)).status).toBe(400);
    }
    expect((await request(base+'&beijingDate=2027-01-03')).status).toBe(400);
    expect((await request('/api/client/v1/articles?imagesOnly=1&beijingDate=2028-02-29')).status).toBe(200);
    expect((await env.DB.prepare("SELECT count(*) AS n FROM articles WHERE source_article_id LIKE 'day-%'").first<{n:number}>())?.n).toBe(samples.length);
  });

  it('pages comments by Beijing posted date rather than updated or collected date, without affecting the old route', async () => {
    const day='2027-01-02';
    const source=await env.DB.prepare("SELECT id FROM sources WHERE source_key='desktop-source'").first<{id:number}>();
    const column=await env.DB.prepare("SELECT id FROM source_columns WHERE source_id=?").bind(source!.id).first<{id:number}>();
    const inDay=['2027-01-01T16:00:00Z','2027-01-01T16:00:00.000Z',...Array.from({length:38},(_,i)=>'2027-01-02T01:'+String(i).padStart(2,'0')+':00.000Z'),'2027-01-02T15:59:59.999Z'];
    const samples=[
      {key:'before',stamp:'2027-01-01T15:59:59.999Z'},
      ...inDay.slice(0,20).map((stamp,i)=>({key:'inside-'+i,stamp})),
      {key:'after',stamp:'2027-01-02T16:00:00Z'},
      {key:'after-ms',stamp:'2027-01-02T16:00:00.000Z'},
      {key:'unknown-time',stamp:''},
      ...inDay.slice(20).map((stamp,i)=>({key:'inside-'+(i+20),stamp})),
    ];
    await env.DB.batch(samples.map(({key,stamp})=>env.DB.prepare("INSERT INTO collection_comments(source_id,column_id,source_comment_id,identity_kind,comment_key,author,posted_at,body_text,body_html,issue_no,category,filter_state,source_url,content_hash,created_at,updated_at) VALUES(?,?,?,'native-id',?,'fixture',?,?,?,2,'conversation','accepted','https://source.invalid/comments','hash',?,?)")
      .bind(source!.id,column!.id,key,key,stamp,'Comment '+key,'<p>Comment '+key+'</p>','2027-01-02T05:00:00.000Z','2027-01-03T01:00:00.000Z')));
    const firstId=await env.DB.prepare("SELECT id FROM collection_comments WHERE comment_key='inside-0'").first<{id:number}>();
    const image=await env.DB.prepare("SELECT id FROM images WHERE object_key='day.png'").first<{id:number}>();
    await env.DB.prepare('INSERT INTO comment_images(comment_id,image_id,sort_order) VALUES(?,?,0)').bind(firstId!.id,image!.id).run();
    type Page={items:Array<{id:number;sourceCommentId:string;postedAt:string;bodyText:string;images:Array<{id:number}>}>;nextAfterId:number;hasMore:boolean;beijingDate?:string};
    const base='/api/client/v1/comments?beijingDate='+day+'&limit=20';
    expect((await request(base,'')).status).toBe(401);
    const pages:Page[]=[];
    let afterId=0;
    do {
      const response=await request(base+'&afterId='+afterId);
      expect(response.status).toBe(200);
      const page=await response.json() as Page;
      expect(page.beijingDate).toBe(day);
      expect(page.nextAfterId).toBe(page.items.at(-1)?.id??afterId);
      expect(page.nextAfterId).toBeGreaterThan(afterId);
      afterId=page.nextAfterId;
      pages.push(page);
    } while(pages.at(-1)!.hasMore&&pages.length<5);
    expect(pages.map(p=>[p.items.length,p.hasMore])).toEqual([[20,true],[20,true],[1,false]]);
    const all=pages.flatMap(p=>p.items);
    expect(all.map(c=>c.sourceCommentId)).toEqual(inDay.map((_,i)=>'inside-'+i));
    expect(all.map(c=>c.postedAt)).toEqual(inDay);
    expect(all[0]).toMatchObject({bodyText:'Comment inside-0',images:[expect.objectContaining({id:image!.id})]});
    expect(new Set(all.map(c=>c.id)).size).toBe(41);
    expect(await (await request(base+'&afterId='+afterId)).json()).toEqual({items:[],nextAfterId:afterId,hasMore:false,beijingDate:day});
    const legacy=await (await request('/api/client/v1/comments?limit=100')).json() as Page;
    expect(legacy.beijingDate).toBeUndefined();
    expect(legacy.items.map(c=>c.sourceCommentId)).toEqual(samples.map(s=>s.key));
    expect((await request('/api/client/v1/comments?beijingDate=2027-02-29')).status).toBe(400);
    expect((await request('/api/client/v1/comments?beijingDate=')).status).toBe(400);
    expect((await request(base+'&beijingDate=2027-01-03')).status).toBe(400);
    expect((await env.DB.prepare('SELECT count(*) AS n FROM collection_comments').first<{n:number}>())?.n).toBe(samples.length);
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
