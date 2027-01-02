
import { beforeAll,afterAll,describe,it,expect } from 'vitest';
import { getPlatformProxy,unstable_splitSqlQuery,type PlatformProxy } from 'wrangler';
import { readFile } from 'node:fs/promises';
import worker from '../src/index';
import { beijingDate,beijingDayUtcRange,addDays,sha256Hex,type Env } from '../src/domain';
import { inspectWebp,IMAGE_VARIANT_ENCODER,variantObjectKey } from '../src/image-variants';
import { claimVariantOperation,releaseVariantOperation,retryVariantCleanup } from '../src/image-variant-cleanup';
import { purgeArchiveDate } from '../src/lifecycle';
import { previewCommentCleanup,executeCommentCleanup } from '../src/comment-admin';
import { auditImageStorage } from '../src/image-storage-admin';

// Real 96x64 synthetic JPEG + Pillow 12.3.0 WebP q90/method4; no real source material.
const jpg=Uint8Array.from(Buffer.from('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','base64'));
const webp=Uint8Array.from(Buffer.from('UklGRv4BAABXRUJQVlA4IPIBAABQDwCdASpgAEAAPjEYikOiIaERVXQgAwS0gAngL5fXKf2D8d9EB/K8c9/Q/yl4DPzItYA/i/9V/JL1gPJ38y/1r8sfoD/hv8k/pv9L/bX+5///wQfoB7D36ZjysN+vVVVVH61rN9aYfdOQN0OFI6+MX8zIEAsw6p16NOajfsY1rJ8oAAD+//4YVWf/2a//zEvcpH385kAQ/9zOH8vHg5dBHS/RjPEk/+IDOGDv+VEbnh3flx/Z9lQDFHHjTldusjvaV2TcY/pzfO1dl6ZA498ZENkbvooPfxIvzMzgULy7dpX107/F70sdyuChTohT2Z4UOzt57dRP0dZtZCZn9/5hPtIPByMy0kNmZ0MRW6cMWTP+ZRVbB6n/S9Jxyqp/T2/+AtBxpwHWBhh52Bfw+RO387gXh+XF/ZV59/yrYxqAZGVcF/fb+hl+6DY4QdOmUTQvOWJh7qVo37/BC1x/A5w20lB20szVjKI19xv/Ka8lHOUbyff/RMWvGABSLkX4Z5ZB//2nw1SCBMhE5Va+4aZ1Hy84/ahBU+e3fFz4MQcpaJXjL6+sKJMdi6Uw+qRLDCw4zLZpEkPmLfJOBUvwrud11K+yu3Q+msmnp3utpLn8qQzOP9wy7DMTTHWCvlZMKOEU0nAy6d/s7cDpSAt0AAAAAAA=','base64'));
const origin='https://client-api.invalid',client='client-test-token',collector='collector-test-token';
const today=beijingDate(),yesterday=addDays(today,-1),older=addDays(today,-2);
const at=(date:string)=>new Date(Date.parse(beijingDayUtcRange(date).start)+3_600_000).toISOString();
const bodyHash=(bytes:Uint8Array)=>sha256Hex(bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength) as ArrayBuffer);
type Original={id:number;sha256:string;objectKey:string;raw:Uint8Array};
let platform:PlatformProxy<Env>|undefined,env:Env,source:number,column:number,first:Original,second:Original,third:Original;
let derivativeSha:string;

function req(path:string,token=client,method='GET',headers?:Record<string,string>,body?:Uint8Array|ArrayBuffer,override=env):Promise<Response>{
  return worker.fetch(new Request(new URL(path,origin),{method,headers:{authorization:'Bearer '+token,...headers},...(body?{body:body as BodyInit}:{})}),override);
}
const variantPath=(id:number,action:string,day=today)=>'/api/collector/image-variants/'+id+'/'+action+'?beijingDate='+day;
const readPath=(i:number)=>'/api/client/v1/images/'+i+'?variant=webp90';
async function makeOriginal(suffix:number):Promise<Original>{
  // Trailing harmless byte differentiates otherwise identical synthetic JPEGs.
  const raw=suffix?new Uint8Array([...jpg,suffix]):jpg;
  const sha256=await bodyHash(raw),objectKey='images/'+sha256.slice(0,2)+'/'+sha256;
  await env.IMAGES_BUCKET.put(objectKey,raw,{httpMetadata:{contentType:'image/jpeg'},customMetadata:{sha256}});
  const row=await env.DB.prepare(`INSERT INTO images(sha256,object_key,content_type,byte_size,width,height,source_url,created_at)
    VALUES(?,?,'image/jpeg',?,96,64,'https://source.invalid/synthetic',?) RETURNING id`)
    .bind(sha256,objectKey,raw.byteLength,at(today)).first<{id:number}>();
  return {id:row!.id,sha256,objectKey,raw};
}
async function linkArticle(original:Original,date:string,key:string){
  const row=await env.DB.prepare(`INSERT INTO articles(lottery_id,source_id,source_column_id,issue_no,source_article_id,title,body_html,body_text,source_url,collected_at,updated_at,content_hash,review_status,is_prediction)
    VALUES('new_macau_mark_six',?,?,2,?,'synthetic','<p>private body</p>','private body','https://source.invalid/synthetic',?,?,?,'approved',1) RETURNING id`).bind(source,column,key,at(date),at(date),key).first<{id:number}>();
  await env.DB.prepare('INSERT INTO article_images(article_id,image_id,sort_order) VALUES(?,?,0)').bind(row!.id,original.id).run();
  return row!.id;
}
async function linkComment(original:Original,date:string){
  const row=await env.DB.prepare(`INSERT INTO collection_comments(source_id,column_id,source_comment_id,identity_kind,comment_key,author,posted_at,body_text,body_html,issue_no,category,filter_state,source_url,content_hash,created_at,updated_at)
    VALUES(?,?,'test','native-id','test','synthetic',?,'comment','<p>comment</p>',2,'conversation','accepted','https://source.invalid/test','hash',?,?) RETURNING id`).bind(source,column,at(date),at(date),at(date)).first<{id:number}>();
  await env.DB.prepare('INSERT INTO comment_images(comment_id,image_id,sort_order) VALUES(?,?,0)').bind(row!.id,original.id).run();
}
function upload(original:Original,day=today,more:Record<string,string>={},bytes=webp){
  return req(variantPath(original.id,'webp90',day),collector,'PUT',{'content-type':'image/webp','x-original-sha256':original.sha256,
    'x-variant-sha256':derivativeSha,'x-variant-byte-size':String(webp.length),'x-source-width':'96','x-source-height':'64',
    'x-source-frames':'1','x-variant-encoder':IMAGE_VARIANT_ENCODER,...more},bytes);
}
async function count(table:string){return Number((await env.DB.prepare('SELECT COUNT(*) AS n FROM '+table).first<{n:number}>())?.n??0);}
async function exists(key:string){return !!await env.IMAGES_BUCKET.head(key);}
function failingVariantR2(target:string):Env{
  const original=env.IMAGES_BUCKET;
  const bucket=new Proxy(original,{get(obj,key){
    if(key==='delete')return async (value:string|string[])=>{if(value===target)throw new Error('synthetic R2 failure');return original.delete(value);};
    const v=Reflect.get(obj,key);return typeof v==='function'?v.bind(obj):v;
  }});
  return {...env,IMAGES_BUCKET:bucket};
}

describe('Preview immutable WebP copies through real worker routes and authorized deletion hooks',()=>{
  beforeAll(async()=>{
    platform=await getPlatformProxy<Env>({configPath:'wrangler.admin-local.toml',persist:false,remoteBindings:false});
    env={...platform.env,WORKER_ENVIRONMENT:'preview',CLIENT_READ_TOKEN:client,COLLECTOR_API_TOKEN:collector,COLLECTOR_INGEST_TOKEN:collector};
    for(const file of ['0001_init.sql','0007_image_upload_ledger.sql','0008_multi_source_management.sql','0012_collection_control_plane.sql','0013_auto_collection_modes.sql','0016_issue_epoch_and_run_finalization.sql','0019_jinniu_comments.sql','0020_article_source_column.sql','0021_image_storage_cleanup.sql','0022_comment_retention.sql','0050_image_variants.sql']){
      const sql=await readFile(new URL('../migrations/'+file,import.meta.url),'utf8');
      await env.DB.batch(unstable_splitSqlQuery(sql).map(query=>env.DB.prepare(query)));
    }
    await env.DB.batch([
      env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_articles_collected_at ON articles(collected_at,is_deleted)'),
      env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_comments_posted_id ON collection_comments(posted_at DESC,id DESC)'),
    ]);
    source=(await env.DB.prepare("INSERT INTO sources(source_key,name,base_url,license_status,access_status,is_enabled,created_at,updated_at) VALUES('variants','synthetic','https://source.invalid','approved','ok',1,datetime('now'),datetime('now')) RETURNING id").first<{id:number}>())!.id;
    column=(await env.DB.prepare("INSERT INTO source_columns(source_id,column_key,name,list_url,rules_json,schedule_json,is_enabled,created_at,updated_at) VALUES(?,'synthetic','synthetic','https://source.invalid','{}','{}',1,datetime('now'),datetime('now')) RETURNING id").bind(source).first<{id:number}>())!.id;
    first=await makeOriginal(0);second=await makeOriginal(1);third=await makeOriginal(2);
    await linkArticle(first,today,'first-today');await linkArticle(first,yesterday,'first-yesterday');
    await linkArticle(second,today,'second-pending');await linkArticle(third,older,'third-older');
    await linkComment(first,today);
    derivativeSha=await bodyHash(webp);
  },30_000);
  afterAll(async()=>{await platform?.dispose();});

  it('never uses the original as a fallback and keeps legacy metadata and download unchanged',async()=>{
    expect(inspectWebp(webp)).toEqual({width:96,height:64,frames:1});
    expect(webp.length).toBeLessThan(jpg.length);
    expect(inspectWebp(jpg)).toBeNull();
    const list=await req('/api/client/v1/articles?imagesOnly=1&beijingDate='+today+'&imageVariant=webp90&limit=100');
    expect(list.status).toBe(200);
    const payload=await list.json() as {items:Array<{images:unknown[];bodyText:string}>};
    expect(payload.items).toHaveLength(2);
    expect(payload.items[0].bodyText).toBe('');
    expect(payload.items[0].images).toEqual([expect.objectContaining({id:first.id,variant:'webp90',variantStatus:'pending',sha256:null,byteSize:null,contentType:'image/webp',url:readPath(first.id)})]);
    const old=await req('/api/client/v1/articles?imagesOnly=1&beijingDate='+today+'&limit=100');
    expect(await old.json()).toMatchObject({items:[{images:[{id:first.id,sha256:first.sha256,byteSize:jpg.length,contentType:'image/jpeg'}]},{images:[{id:second.id}]}]});
    const missing=await req(readPath(first.id));expect(missing.status).toBe(409);expect(missing.headers.get('retry-after')).toBe('60');
    expect(await missing.json()).toMatchObject({variantStatus:'pending'});
    expect(await (await req('/api/client/v1/images/'+first.id+'/metadata?variant=webp90')).json()).toMatchObject({variantStatus:'pending',sha256:null});
    expect(await (await req('/api/client/v1/images/'+first.id)).arrayBuffer()).toEqual(jpg.buffer);
    expect((await req('/api/client/v1/images/'+first.id+'?variant=original')).status).toBe(400);
    expect((await req('/api/client/v1/articles?imageVariant=other')).status).toBe(400);
    expect((await req(readPath(first.id),'invalid')).status).toBe(401);
    const pending='/api/collector/image-variants/pending?beijingDate='+today;
    expect((await req(pending,client)).status).toBe(401);
    expect((await req(pending,collector,'GET',undefined,undefined,{...env,WORKER_ENVIRONMENT:'production'})).status).toBe(404);
    const queue=await (await req(pending,collector)).json();
    expect(queue).toMatchObject({beijingDate:today,items:[{id:first.id,sha256:first.sha256},{id:second.id,sha256:second.sha256}],cleanupPending:0});
    expect((await req(variantPath(third.id,'source'),collector)).status).toBe(404);
    const sourceResponse=await req(variantPath(first.id,'source'),collector);
    expect(sourceResponse.headers.get('x-original-sha256')).toBe(first.sha256);
    expect(new Uint8Array(await sourceResponse.arrayBuffer())).toEqual(jpg);
  });

  it('verifies actual byte SHA and dimensions, stores only a separate immutable object, and serves ready metadata',async()=>{
    expect((await upload(first,today,{'x-variant-sha256':'a'.repeat(64)})).status).toBe(400);
    expect((await upload(first,today,{'x-source-width':'95'})).status).toBe(400);
    expect((await upload(first,today,{'x-source-frames':'2'})).status).toBe(400);
    const response=await upload(first);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({id:first.id,variantStatus:'ready',sha256:derivativeSha,byteSize:webp.length,width:96,height:64,frames:1});
    expect(await count('image_variants')).toBe(1);
    expect((await upload(first)).status).toBe(200);expect(await count('image_variants')).toBe(1);
    const stored=await env.IMAGES_BUCKET.get(variantObjectKey(first.sha256));
    expect(stored?.customMetadata).toMatchObject({originalSha256:first.sha256,sha256:derivativeSha,encoder:IMAGE_VARIANT_ENCODER});
    expect(new Uint8Array(await stored!.arrayBuffer())).toEqual(webp);
    expect(new Uint8Array(await (await env.IMAGES_BUCKET.get(first.objectKey))!.arrayBuffer())).toEqual(jpg);
    const download=await req(readPath(first.id));expect(download.headers.get('content-type')).toBe('image/webp');
    expect(await bodyHash(new Uint8Array(await download.arrayBuffer()))).toBe(derivativeSha);
    const comments=await (await req('/api/client/v1/comments?beijingDate='+today+'&imageVariant=webp90')).json();
    expect(comments).toMatchObject({items:[{images:[{id:first.id,sha256:derivativeSha,variantStatus:'ready',byteSize:webp.length}]}]});
    const article=await env.DB.prepare("SELECT id FROM articles WHERE source_article_id='first-today'").first<{id:number}>();
    const detail=await (await req('/api/client/v1/articles/'+article!.id+'?imagesOnly=1&beijingDate='+today+'&imageVariant=webp90')).json();
    expect(detail).toMatchObject({images:[{id:first.id,sha256:derivativeSha,contentType:'image/webp',variantStatus:'ready'}],bodyText:''});
    const audit=await auditImageStorage(env);
    expect(audit.orphanObjects.some(x=>x.key===variantObjectKey(first.sha256))).toBe(false);
    expect(audit.protectedUploadObjects).toContainEqual(expect.objectContaining({objectKey:variantObjectKey(first.sha256),status:'compressed-variant'}));
  });

  it('backs off failed pending images without blocking the other page or mutating original rows',async()=>{
    expect((await req(variantPath(second.id,'retry'),collector,'POST',{'x-variant-error':'encode'})).status).toBe(200);
    const queue=await (await req('/api/collector/image-variants/pending?beijingDate='+today,collector)).json();
    expect(queue).toMatchObject({items:[]});
    expect(await count('image_variant_attempts')).toBe(1);
    expect(await exists(second.objectKey)).toBe(true);
    expect((await req(readPath(second.id))).status).toBe(409);
    expect(await count('images')).toBe(3);
  });

  it('protects shared images, retains failed derivative metadata, retries after R2 and D1 partial failure, and is idempotent',async()=>{
    const key=variantObjectKey(first.sha256);
    await purgeArchiveDate(env,today,'test','authorized synthetic archive deletion');
    expect(await exists(first.objectKey)).toBe(true);expect(await exists(key)).toBe(true);
    await purgeArchiveDate(env,yesterday,'test','authorized synthetic shared deletion');
    // There is still a live comment reference.
    expect(await exists(first.objectKey)).toBe(true);expect(await exists(key)).toBe(true);
    expect(await count('image_variant_cleanup')).toBe(0);
    const task=await previewCommentCleanup(env,today,today,'test','authorized synthetic comment deletion');
    const cleaned=await executeCommentCleanup(failingVariantR2(key),task.cleanupId,'test');
    expect(cleaned.status).toBe('completed'); // original comment/image succeeded; separate derivative queue reports failure
    expect(await exists(first.objectKey)).toBe(false);
    expect(await exists(key)).toBe(true);
    expect(await count('image_variant_cleanup')).toBe(1);
    expect(await env.DB.prepare('SELECT last_error FROM image_variant_cleanup').first()).toMatchObject({last_error:'variant_r2_delete_failed'});
    expect(await count('image_variants')).toBe(1);
    expect((await req(readPath(first.id))).status).toBe(404);
    const realDb=env.DB;
    const badDb=new Proxy(realDb,{get(obj,prop){
      if(prop==='batch')return async()=>{throw new Error('synthetic D1 commit failure');};
      const v=Reflect.get(obj,prop);return typeof v==='function'?v.bind(obj):v;
    }});
    const partial=await retryVariantCleanup({...env,DB:badDb});
    expect(partial.pending).toBe(1);
    expect(await exists(key)).toBe(false);expect(await count('image_variant_cleanup')).toBe(1);expect(await count('image_variants')).toBe(1);
    const completed=await req('/api/collector/image-variants/cleanup-retry?beijingDate='+today,collector,'POST');
    expect(await completed.json()).toMatchObject({removed:1,pending:0});
    expect(await count('image_variants')).toBe(0);expect(await count('image_variant_cleanup')).toBe(0);
    expect(await retryVariantCleanup(env)).toEqual({removed:0,pending:0,protected:0});
  });

  it('defers derivative deletion while a write lease is active and then reclaims only the derivative',async()=>{
    const key=variantObjectKey(third.sha256);
    expect((await upload(third,older)).status).toBe(200);
    const lease=await claimVariantOperation(env,third,'upload');expect(lease).toBeTruthy();
    await purgeArchiveDate(env,older,'test','authorized synthetic deletion during derivative upload');
    expect(await exists(third.objectKey)).toBe(false);
    expect(await exists(key)).toBe(true);expect(await count('image_variant_cleanup')).toBe(1);
    expect(await retryVariantCleanup(env)).toMatchObject({pending:1});
    await releaseVariantOperation(env,third.sha256,lease!);
    expect(await retryVariantCleanup(env)).toMatchObject({removed:1,pending:0});
    expect(await exists(key)).toBe(false);expect(await count('image_variant_cleanup')).toBe(0);expect(await count('image_variants')).toBe(0);
  });
});
