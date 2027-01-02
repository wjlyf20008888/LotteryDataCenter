
import { beijingDate, retentionWindow, nowIso, sha256Hex, type Env } from './domain';
import { IMAGE_VARIANT, IMAGE_VARIANT_PREFIX, IMAGE_VARIANT_ENCODER, shaValid, variantObjectKey } from './image-variant-keys';
import { claimVariantOperation, finishVariantUpload, retryVariantCleanup } from './image-variant-cleanup';
export { IMAGE_VARIANT, IMAGE_VARIANT_PREFIX, IMAGE_VARIANT_ENCODER, variantObjectKey } from './image-variant-keys';
const maxBytes=10*1024*1024;
const maxPixels=48_000_000;
const supported=new Set(['image/jpeg','image/png','image/gif','image/webp']);
const errorCodes=new Set(['source_missing','source_hash','unsupported','too_large','encode','upload','network','verification']);
type VariantEnv=Pick<Env,'DB'|'IMAGES_BUCKET'>;
type Original={id:number;sha256:string;objectKey:string;contentType:string;byteSize:number;width:number|null;height:number|null};
type VariantStorage={variantSha256:string|null;variantKey:string|null;variantBytes:number|null;variantWidth:number|null;variantHeight:number|null;variantFrames:number|null;variantEncoder:string|null};

export const variantColumns=`v.sha256 AS variantSha256,v.object_key AS variantKey,v.byte_size AS variantBytes,
  v.width AS variantWidth,v.height AS variantHeight,v.frame_count AS variantFrames,v.encoder AS variantEncoder`;
export const variantJoin="LEFT JOIN image_variants v ON v.variant='webp90' AND v.original_sha256=i.sha256";

export function hasValidVariant(row:{sha256:string}&Partial<VariantStorage>): boolean {
  return shaValid(row.sha256)&&shaValid(row.variantSha256)&&row.variantKey===variantObjectKey(row.sha256)
    &&Number.isSafeInteger(row.variantBytes)&&Number(row.variantBytes)>0&&Number(row.variantBytes)<=maxBytes
    &&Number.isSafeInteger(row.variantWidth)&&Number(row.variantWidth)>0&&Number(row.variantWidth)<=65535
    &&Number.isSafeInteger(row.variantHeight)&&Number(row.variantHeight)>0&&Number(row.variantHeight)<=65535
    &&Number.isSafeInteger(row.variantFrames)&&Number(row.variantFrames)>0&&Number(row.variantFrames)<=100
    &&row.variantEncoder===IMAGE_VARIANT_ENCODER;
}
export function clientVariantMetadata(row:{id:number;sha256:string}&Partial<VariantStorage>) {
  const ready=hasValidVariant(row);
  return {id:row.id,variant:IMAGE_VARIANT,variantStatus:ready?'ready':'pending',
    sha256:ready?row.variantSha256:null,contentType:'image/webp',byteSize:ready?Number(row.variantBytes):null,
    url:`/api/client/v1/images/${row.id}?variant=${IMAGE_VARIANT}`};
}

function json(data:unknown,status=200,headers?:Record<string,string>) {
  return new Response(JSON.stringify(data),{status,headers:{'content-type':'application/json; charset=utf-8','cache-control':'private, no-store','x-content-type-options':'nosniff',...headers}});
}
function pending() {
  return json({error:'image variant pending',variant:IMAGE_VARIANT,variantStatus:'pending'},409,{'retry-after':'60'});
}
async function clientRow(env:VariantEnv,id:number) {
  return env.DB.prepare(`SELECT i.id,i.sha256,${variantColumns} FROM images i
    ${variantJoin} WHERE i.id=? AND i.is_deleted=0 AND (
      EXISTS(SELECT 1 FROM article_images ai JOIN articles a ON a.id=ai.article_id WHERE ai.image_id=i.id AND a.is_deleted=0)
      OR EXISTS(SELECT 1 FROM comment_images ci JOIN collection_comments c ON c.id=ci.comment_id WHERE ci.image_id=i.id)
    )`).bind(id).first<{id:number;sha256:string}&VariantStorage>();
}
function storageMatches(object:R2Object|null, hash:string, original:string, size:number, width:number, height:number, frames:number) {
  return !!object&&object.size===size&&object.httpMetadata?.contentType==='image/webp'
    &&object.customMetadata?.sha256===hash&&object.customMetadata?.originalSha256===original
    &&object.customMetadata?.encoder===IMAGE_VARIANT_ENCODER&&object.customMetadata?.width===String(width)
    &&object.customMetadata?.height===String(height)&&object.customMetadata?.frames===String(frames);
}
export async function serveClientVariant(env:VariantEnv,id:number,metadataOnly=false):Promise<Response> {
  const row=await clientRow(env,id);
  if(!row)return json({error:'image not found'},404);
  if(!hasValidVariant(row))return metadataOnly?json(clientVariantMetadata(row)):pending();
  // No HEAD per list item. Only the requested individual blob is checked;
  // a stale/missing object can never cause the original object to be served.
  const object=metadataOnly?await env.IMAGES_BUCKET.head(row.variantKey!):await env.IMAGES_BUCKET.get(row.variantKey!);
  if(!storageMatches(object,row.variantSha256!,row.sha256,row.variantBytes!,row.variantWidth!,row.variantHeight!,row.variantFrames!)) {
    return metadataOnly?json(clientVariantMetadata({id:row.id,sha256:row.sha256})):pending();
  }
  if(metadataOnly)return json(clientVariantMetadata(row));
  return new Response((object as R2ObjectBody).body,{headers:{'content-type':'image/webp','content-length':String(row.variantBytes),
    'cache-control':'private, no-store','x-content-type-options':'nosniff','etag':object!.httpEtag}});
}

// A separate, explicit collector scope. The existing collection schedule is
// unchanged; only live original images referenced on the requested Beijing
// day (within the usual retention window) are eligible for a compressed copy.
type Day={date:string;start:string;end:string};
function parseDay(url:URL):Day|undefined {
  const dates=url.searchParams.getAll('beijingDate');
  const date=dates[0];
  if(dates.length!==1||!/^\d{4}-\d{2}-\d{2}$/.test(date))return undefined;
  const stamp=Date.parse(date+'T00:00:00Z');
  if(!Number.isFinite(stamp)||new Date(stamp).toISOString().slice(0,10)!==date)return undefined;
  const range=retentionWindow(beijingDate());
  if(date<range.start||date>range.end)return undefined;
  const start=stamp-8*3_600_000;
  return {date,start:new Date(start).toISOString().slice(0,19),end:new Date(start+86_400_000).toISOString().slice(0,19)};
}
const liveOnDay=`(EXISTS(
  SELECT 1 FROM article_images ai JOIN articles a ON a.id=ai.article_id
  WHERE ai.image_id=i.id AND a.is_deleted=0 AND a.collected_at>=? AND a.collected_at<?
  ) OR EXISTS(
  SELECT 1 FROM comment_images ci JOIN collection_comments c ON c.id=ci.comment_id
  WHERE ci.image_id=i.id AND c.posted_at>=? AND c.posted_at<?
  ))`;
const dayArgs=(day:Day)=>[day.start,day.end,day.start,day.end];
const originalColumns='i.id,i.sha256,i.object_key AS objectKey,i.content_type AS contentType,i.byte_size AS byteSize,i.width,i.height';
async function eligibleOriginal(env:VariantEnv,id:number,day:Day) {
  const row=await env.DB.prepare(`SELECT ${originalColumns} FROM images i WHERE i.id=? AND i.is_deleted=0 AND ${liveOnDay}`)
    .bind(id,...dayArgs(day)).first<Original>();
  return row&&shaValid(row.sha256)&&supported.has(row.contentType)&&Number.isSafeInteger(row.byteSize)&&row.byteSize>0&&row.byteSize<=maxBytes
    &&!row.objectKey.startsWith(IMAGE_VARIANT_PREFIX)?row:null;
}

async function pendingImages(env:VariantEnv,url:URL,day:Day):Promise<Response> {
  const after=Number(url.searchParams.get('afterId')??0),limit=Number(url.searchParams.get('limit')??30);
  if(!Number.isSafeInteger(after)||after<0||!Number.isSafeInteger(limit)||limit<1||limit>100)return json({error:'invalid cursor or limit'},400);
  // Existing index-backed day filters bound both branches; UNION deduplicates
  // shared images before checking the independent variant/retry metadata.
  const result=await env.DB.prepare(`WITH referenced AS (
    SELECT ai.image_id AS id FROM articles a INDEXED BY idx_articles_collected_at
      JOIN article_images ai ON a.id=ai.article_id WHERE a.is_deleted=0 AND a.collected_at>=? AND a.collected_at<?
    UNION
    SELECT ci.image_id AS id FROM collection_comments c INDEXED BY idx_comments_posted_id
      JOIN comment_images ci ON c.id=ci.comment_id WHERE c.posted_at>=? AND c.posted_at<?
  ) SELECT i.id,i.sha256,i.content_type AS contentType,i.byte_size AS byteSize
  FROM referenced r JOIN images i ON i.id=r.id WHERE i.id>? AND i.is_deleted=0
      AND i.content_type IN ('image/jpeg','image/png','image/gif','image/webp') AND i.byte_size BETWEEN 1 AND ?
      AND i.object_key NOT LIKE 'variants/%'
      AND NOT EXISTS(SELECT 1 FROM image_variants v WHERE v.variant='webp90' AND v.original_sha256=i.sha256)
      AND NOT EXISTS(SELECT 1 FROM image_variant_attempts a WHERE a.image_id=i.id AND a.variant='webp90' AND a.original_sha256=i.sha256 AND a.next_attempt_at>?)
    ORDER BY i.id LIMIT ?`).bind(...dayArgs(day),after,maxBytes,nowIso(),limit+1).all<{id:number;sha256:string;contentType:string;byteSize:number}>();
  const matches=result.results??[],items=matches.slice(0,limit);
  const cleanup=await env.DB.prepare('SELECT COUNT(*) AS n FROM image_variant_cleanup WHERE last_error IS NULL OR updated_at<=?').bind(new Date(Date.now()-30*60_000).toISOString()).first<{n:number}>();
  return json({items,beijingDate:day.date,hasMore:matches.length>limit,nextAfterId:items.at(-1)?.id??after,cleanupPending:Number(cleanup?.n??0)});
}

async function sourceImage(env:VariantEnv,id:number,day:Day):Promise<Response> {
  const row=await eligibleOriginal(env,id,day);
  if(!row)return json({error:'original image not eligible'},404);
  const object=await env.IMAGES_BUCKET.get(row.objectKey);
  if(!object||object.size!==row.byteSize)return json({error:'original image missing or invalid'},409);
  return new Response(object.body,{headers:{'content-type':row.contentType,'content-length':String(row.byteSize),
    'x-original-sha256':row.sha256,'cache-control':'private, no-store','x-content-type-options':'nosniff'}});
}

/** Inspect the WebP RIFF container without requiring a paid transform binding.
 * The actual decode, encode and same-resolution decode verification run in the
 * independent pinned-Pillow collector process. Worker also checks dimensions,
 * frame count, exact transfer length, real SHA and immutable source identity.
 */
export function inspectWebp(bytes:Uint8Array):{width:number;height:number;frames:number}|null {
  if(bytes.length<20)return null;
  const d=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  const tag=(at:number)=>String.fromCharCode(...bytes.subarray(at,at+4));
  const uint24=(at:number)=>bytes[at]|bytes[at+1]<<8|bytes[at+2]<<16;
  if(tag(0)!=='RIFF'||tag(8)!=='WEBP'||d.getUint32(4,true)!==bytes.length-8)return null;
  let width=0,height=0,frames=0,staticImage=false,canvas=false;
  for(let at=12;at+8<=bytes.length;){
    const name=tag(at),size=d.getUint32(at+4,true),p=at+8,end=p+size,next=end+(size%2);
    if(end>bytes.length||next>bytes.length||next<=at)return null;
    if(name==='VP8X') {
      if(size!==10||canvas)return null;
      width=uint24(p+4)+1;height=uint24(p+7)+1;canvas=true;
    }else if(name==='VP8 '){
      if(size<10||bytes[p+3]!==0x9d||bytes[p+4]!==0x01||bytes[p+5]!==0x2a)return null;
      const w=d.getUint16(p+6,true)&0x3fff,h=d.getUint16(p+8,true)&0x3fff;
      if(!w||!h||(canvas&&(w!==width||h!==height)))return null;
      if(!canvas){width=w;height=h;}
      staticImage=true;
    }else if(name==='VP8L'){
      if(size<5||bytes[p]!==0x2f)return null;
      const packed=d.getUint32(p+1,true),w=(packed&0x3fff)+1,h=((packed>>>14)&0x3fff)+1;
      if(canvas&&(w!==width||h!==height))return null;
      if(!canvas){width=w;height=h;}
      staticImage=true;
    }else if(name==='ANMF'){
      if(!canvas||size<24)return null;
      const x=2*uint24(p),y=2*uint24(p+3),w=uint24(p+6)+1,h=uint24(p+9)+1;
      if(w+x>width||h+y>height)return null;
      frames++;
    }
    at=next;
    if(at===bytes.length){
      const count=frames||Number(staticImage);
      return count>0&&count<=100&&width>0&&height>0&&width<=65535&&height<=65535&&width*height*count<=maxPixels
        &&!(frames&&staticImage)?{width,height,frames:count}:null;
    }
  }
  return null;
}

async function boundedBytes(request:Request,size:number):Promise<Uint8Array|null> {
  if(!request.body)return null;
  const reader=request.body.getReader(),output=new Uint8Array(size);let offset=0;
  try{
    while(true){
      const {done,value}=await reader.read();if(done)break;
      if(offset+value.byteLength>size){await reader.cancel();return null;}
      output.set(value,offset);offset+=value.byteLength;
    }
  }catch{return null;}finally{reader.releaseLock();}
  return offset===size?output:null;
}
const positiveHeader=(request:Request,name:string)=>Number(request.headers.get(name)??0);
async function installVariant(request:Request,env:VariantEnv,id:number,day:Day):Promise<Response>{
  const original=await eligibleOriginal(env,id,day);
  if(!original)return json({error:'original image not eligible'},404);
  const sourceSha=request.headers.get('x-original-sha256'),hash=request.headers.get('x-variant-sha256');
  const size=positiveHeader(request,'x-variant-byte-size'),width=positiveHeader(request,'x-source-width'),height=positiveHeader(request,'x-source-height');
  const frames=positiveHeader(request,'x-source-frames');
  if(sourceSha!==original.sha256||!shaValid(hash)||request.headers.get('content-type')!=='image/webp'
    ||request.headers.get('x-variant-encoder')!==IMAGE_VARIANT_ENCODER
    ||!Number.isSafeInteger(size)||size<1||size>maxBytes||!Number.isSafeInteger(width)||width<1||width>65535
    ||!Number.isSafeInteger(height)||height<1||height>65535||!Number.isSafeInteger(frames)||frames<1||frames>100
    ||width*height*frames>maxPixels||(original.width!==null&&Number(original.width)>0&&original.width!==width)
    ||(original.height!==null&&Number(original.height)>0&&original.height!==height))return json({error:'invalid variant metadata'},400);
  const payload=await boundedBytes(request,size);
  if(!payload||await sha256Hex(payload.buffer as ArrayBuffer)!==hash)return json({error:'variant length or sha256 mismatch'},400);
  const shape=inspectWebp(payload);
  if(!shape||shape.width!==width||shape.height!==height||shape.frames!==frames)return json({error:'variant dimensions or frame count mismatch'},400);
  const key=variantObjectKey(original.sha256);
  if(key===original.objectKey)return json({error:'invalid object key'},409);
  const lease=await claimVariantOperation(env,original,'upload');
  if(!lease)return json({error:'variant operation in progress'},409);
  let committed=false;
  try{
  const before=await clientRow(env,id);
  if(before?.variantSha256&&(before.variantSha256!==hash||before.variantBytes!==size||before.variantKey!==key
    ||before.variantWidth!==width||before.variantHeight!==height||before.variantFrames!==frames))return json({error:'existing compressed variant is immutable'},409);
  let object=await env.IMAGES_BUCKET.head(key);
  if(!object){
    // Never overwrite another object. A concurrent/retried writer may win the
    // conditional put; only matching verified metadata can be registered.
    object=await env.IMAGES_BUCKET.put(key,payload,{onlyIf:{etagDoesNotMatch:'*'},sha256:hash,
      httpMetadata:{contentType:'image/webp',cacheControl:'private, no-store'},
      customMetadata:{sha256:hash,originalSha256:original.sha256,encoder:IMAGE_VARIANT_ENCODER,
        width:String(width),height:String(height),frames:String(frames)}})??await env.IMAGES_BUCKET.head(key);
  }
  if(!storageMatches(object,hash,original.sha256,size,width,height,frames))return json({error:'compressed object conflict'},409);
  const checksum=object!.checksums?.sha256;
  if(checksum) {
    const storedSha=[...new Uint8Array(checksum)].map(byte=>byte.toString(16).padStart(2,'0')).join('');
    if(storedSha!==hash)return json({error:'compressed checksum conflict'},409);
  }else if(!before?.variantSha256) {
    // Recover an interrupted R2-first upload only after verifying actual bytes.
    const recovered=await env.IMAGES_BUCKET.get(key);
    if(!recovered||recovered.size!==size||await sha256Hex(await recovered.arrayBuffer())!==hash)
      return json({error:'compressed checksum conflict'},409);
  }
  const created=nowIso();
  // A late original-image deletion cannot produce a visible variant. Any
  // derivative left by an interrupted write is protected from original cleanup
  // and can be registered on an idempotent retry.
  await env.DB.batch([
    env.DB.prepare(`INSERT OR IGNORE INTO image_variants(original_sha256,original_object_key,variant,sha256,object_key,content_type,byte_size,width,height,frame_count,encoder,created_at)
      SELECT i.sha256,i.object_key,'webp90',?,?,'image/webp',?,?,?,?,?,? FROM images i
      WHERE i.id=? AND i.sha256=? AND i.is_deleted=0 AND ${liveOnDay}
        AND EXISTS(SELECT 1 FROM image_variant_operations o WHERE o.original_sha256=i.sha256 AND o.operation='upload' AND o.token=? AND o.expires_at>?)`)
      .bind(hash,key,size,width,height,frames,IMAGE_VARIANT_ENCODER,created,id,original.sha256,...dayArgs(day),lease,nowIso()),
    env.DB.prepare(`DELETE FROM image_variant_attempts WHERE image_id=? AND variant='webp90' AND EXISTS(
      SELECT 1 FROM image_variants v WHERE v.variant='webp90' AND v.original_sha256=? AND v.sha256=?)`)
      .bind(id,original.sha256,hash),
  ]);
  const stored=await clientRow(env,id);
  if(!stored||!hasValidVariant(stored)||stored.variantSha256!==hash||stored.variantBytes!==size)return json({error:'original or variant changed'},409);
  committed=true;
  return json({...clientVariantMetadata(stored),width,height,frames});
  }finally{
    await finishVariantUpload(env,original.sha256,lease,committed).catch(()=>undefined);
  }
}
async function reportFailure(request:Request,env:VariantEnv,id:number,day:Day):Promise<Response>{
  const original=await eligibleOriginal(env,id,day);
  if(!original)return json({error:'original image not eligible'},404);
  const code=request.headers.get('x-variant-error')??'';
  if(!errorCodes.has(code))return json({error:'invalid failure code'},400);
  const now=nowIso(),next=new Date(Date.parse(now)+30*60_000).toISOString();
  await env.DB.prepare(`INSERT INTO image_variant_attempts(image_id,variant,original_sha256,attempt_count,last_attempt_at,next_attempt_at,error_code)
    SELECT i.id,'webp90',i.sha256,1,?,?,? FROM images i WHERE i.id=? AND i.sha256=? AND i.is_deleted=0
    AND NOT EXISTS (SELECT 1 FROM image_variants v WHERE v.variant='webp90' AND v.original_sha256=i.sha256)
    ON CONFLICT(image_id,variant) DO UPDATE SET original_sha256=excluded.original_sha256,
      attempt_count=image_variant_attempts.attempt_count+1,last_attempt_at=excluded.last_attempt_at,next_attempt_at=excluded.next_attempt_at,error_code=excluded.error_code`)
    .bind(now,next,code,id,original.sha256).run();
  return json({variant:IMAGE_VARIANT,variantStatus:'pending',nextAttemptAt:next});
}

/** Invoked only after the collector bearer authorization in collector-api.ts. */
export async function handleCollectorImageVariants(request:Request,env:Env,url:URL):Promise<Response>{
  if(env.WORKER_ENVIRONMENT!=='preview')return json({error:'not found'},404);
  const day=parseDay(url);
  if(!day)return json({error:'invalid Beijing day or outside retention window'},400);
  if(url.pathname==='/api/collector/image-variants/pending'&&request.method==='GET')return pendingImages(env,url,day);
  if(url.pathname==='/api/collector/image-variants/cleanup-retry'&&request.method==='POST')return json(await retryVariantCleanup(env,16,url.searchParams.get('dueOnly')==='1'));
  const match=url.pathname.match(/^\/api\/collector\/image-variants\/(\d+)\/(source|webp90|retry)$/);
  if(!match)return json({error:'not found'},404);
  const id=Number(match[1]);
  if(!Number.isSafeInteger(id)||id<1)return json({error:'invalid image id'},400);
  if(match[2]==='source'&&request.method==='GET')return sourceImage(env,id,day);
  if(match[2]==='webp90'&&request.method==='PUT')return installVariant(request,env,id,day);
  if(match[2]==='retry'&&request.method==='POST')return reportFailure(request,env,id,day);
  return json({error:'method not allowed'},405);
}
