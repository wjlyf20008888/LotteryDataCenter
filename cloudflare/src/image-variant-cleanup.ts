import { nowIso, type Env } from './domain';
import { IMAGE_VARIANT_PREFIX, shaValid, variantObjectKey } from './image-variant-keys';

type DbEnv=Pick<Env,'DB'>;
type CleanupEnv=Pick<Env,'DB'|'IMAGES_BUCKET'|'WORKER_ENVIRONMENT'>;
type Original={sha256:string;objectKey:string};
type QueueRow={sha256:string;originalKey:string;variantKey:string};
const leaseMs=5*60_000;

export async function imageVariantSchemaAvailable(env:CleanupEnv):Promise<boolean>{
  if(env.WORKER_ENVIRONMENT!=='preview')return false;
  const table=await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='image_variant_cleanup'").first<{name:string}>();
  return table?.name==='image_variant_cleanup';
}

/** Only called inside existing authorized original deletion routines, BEFORE
 * changing/removing the original row, so even partial failures remain queued.
 * One batched SELECT with <=77 parameters/chunk; no original data is modified.
 */
export async function prepareVariantCleanup(env:CleanupEnv,originals:Original[]):Promise<D1PreparedStatement[]>{
  const unique=[...new Map(originals.filter(o=>shaValid(o.sha256)&&!!o.objectKey&&!o.objectKey.startsWith(IMAGE_VARIANT_PREFIX)).map(o=>[o.sha256,o])).values()];
  if(!unique.length||!await imageVariantSchemaAvailable(env))return [];
  const at=nowIso(),statements:D1PreparedStatement[]=[];
  for(let index=0;index<unique.length;index+=25){
    const batch=unique.slice(index,index+25);
    const values=batch.map(()=>'(?,?,?)').join(',');
    statements.push(env.DB.prepare(`WITH candidate(sha,raw_key,variant_key) AS (VALUES ${values})
      INSERT OR IGNORE INTO image_variant_cleanup(original_sha256,original_object_key,variant_object_key,queued_at,updated_at)
      SELECT c.sha,c.raw_key,c.variant_key,?,? FROM candidate c
      WHERE EXISTS(SELECT 1 FROM image_variants v WHERE v.original_sha256=c.sha AND v.variant='webp90')
         OR EXISTS(SELECT 1 FROM image_variant_operations o WHERE o.original_sha256=c.sha AND o.operation='upload')`)
      .bind(...batch.flatMap(o=>[o.sha256,o.objectKey,variantObjectKey(o.sha256)]),at,at));
  }
  return statements;
}

export async function enqueueVariantCleanup(env:CleanupEnv,originals:Original[]):Promise<void>{
  const statements=await prepareVariantCleanup(env,originals);
  if(statements.length)await env.DB.batch(statements);
}

export async function claimVariantOperation(env:DbEnv,original:Original,operation:'upload'|'cleanup'):Promise<string|null>{
  if(!shaValid(original.sha256)||!original.objectKey||original.objectKey.startsWith(IMAGE_VARIANT_PREFIX))return null;
  const token=crypto.randomUUID(),at=nowIso(),expires=new Date(Date.parse(at)+leaseMs).toISOString();
  const guard=operation==='upload'
    ?"EXISTS(SELECT 1 FROM images WHERE sha256=? AND object_key=? AND is_deleted=0)"
    :"EXISTS(SELECT 1 FROM image_variant_cleanup WHERE original_sha256=? AND original_object_key=?)";
  const claimed=await env.DB.prepare(`INSERT INTO image_variant_operations(original_sha256,original_object_key,operation,token,expires_at)
    SELECT ?,?,?,?,? WHERE ${guard}
    ON CONFLICT(original_sha256) DO UPDATE SET original_object_key=excluded.original_object_key,
      operation=excluded.operation,token=excluded.token,expires_at=excluded.expires_at
    WHERE image_variant_operations.expires_at<=?
    RETURNING token`).bind(original.sha256,original.objectKey,operation,token,expires,original.sha256,original.objectKey,at).first<{token:string}>();
  return claimed?.token===token?token:null;
}

export async function releaseVariantOperation(env:DbEnv,sha:string,token:string):Promise<void>{
  await env.DB.prepare('DELETE FROM image_variant_operations WHERE original_sha256=? AND token=?').bind(sha,token).run();
}

/** Keep an expired operation record if upload failed after its R2 write. It
 * makes an interrupted unregistered derivative discoverable during original
 * deletion; a retry may take the expired lease immediately.
 */
export async function finishVariantUpload(env:DbEnv,sha:string,token:string,committed:boolean):Promise<void>{
  if(committed)return releaseVariantOperation(env,sha,token);
  await env.DB.prepare('UPDATE image_variant_operations SET expires_at=? WHERE original_sha256=? AND token=?').bind(nowIso(),sha,token).run();
}

async function existingTables(env:DbEnv):Promise<Set<string>>{
  const result=await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('collection_stage_images','image_upload_grants','image_uploads','comment_images','collection_comments')").all<{name:string}>();
  return new Set((result.results??[]).map(r=>r.name));
}
async function originalStillProtected(env:DbEnv,row:QueueRow,tables:Set<string>):Promise<boolean>{
  const predicates=[
    "EXISTS(SELECT 1 FROM images i WHERE (i.sha256=? OR i.object_key=?) AND (i.is_deleted=0 OR EXISTS(SELECT 1 FROM article_images ai JOIN articles a ON a.id=ai.article_id WHERE ai.image_id=i.id AND a.is_deleted=0)"+(tables.has('comment_images')&&tables.has('collection_comments')?" OR EXISTS(SELECT 1 FROM comment_images ci JOIN collection_comments c ON c.id=ci.comment_id WHERE ci.image_id=i.id)":"")+(tables.has('collection_stage_images')?" OR EXISTS(SELECT 1 FROM collection_stage_images si WHERE si.image_id=i.id)":"")+"))",
  ];
  const binds:unknown[]=[row.sha256,row.originalKey];
  if(tables.has('image_upload_grants')){
    predicates.push("EXISTS(SELECT 1 FROM image_upload_grants g WHERE (g.sha256=? OR g.object_key=?) AND g.status IN ('issued','uploaded') AND g.expires_at>?)");
    binds.push(row.sha256,row.originalKey,nowIso());
  }
  if(tables.has('image_uploads')){
    predicates.push("EXISTS(SELECT 1 FROM image_uploads u WHERE (u.sha256=? OR u.object_key=?) AND u.status='staged')");
    binds.push(row.sha256,row.originalKey);
  }
  const result=await env.DB.prepare('SELECT CASE WHEN '+predicates.join(' OR ')+' THEN 1 ELSE 0 END AS protected').bind(...binds).first<{protected:number}>();
  return result?.protected!==0;
}
async function updatePending(env:DbEnv,sha:string,code:string):Promise<void>{
  await env.DB.prepare('UPDATE image_variant_cleanup SET updated_at=?,attempt_count=attempt_count+1,last_error=? WHERE original_sha256=?')
    .bind(nowIso(),code,sha).run();
}

type Result={removed:number;pending:number;protected:number};
/** Retry only queue entries created by an existing legal original deletion.
 * The fixed derivative key is the only possible R2 deletion target.
 */
export async function retryVariantCleanup(env:CleanupEnv,limit=16,dueOnly=false):Promise<Result>{
  const total={removed:0,pending:0,protected:0};
  if(!await imageVariantSchemaAvailable(env))return total;
  const rows=await env.DB.prepare(`SELECT original_sha256 AS sha256,original_object_key AS originalKey,variant_object_key AS variantKey
    FROM image_variant_cleanup ${dueOnly?'WHERE last_error IS NULL OR updated_at<=?':''} ORDER BY updated_at,original_sha256 LIMIT ?`).bind(...(dueOnly?[new Date(Date.now()-30*60_000).toISOString()]:[]),Math.max(1,Math.min(100,limit))).all<QueueRow>();
  if(!rows.results?.length)return total;
  const tables=await existingTables(env);
  for(const row of rows.results){
    let token:string|null=null;
    try{
      if(!shaValid(row.sha256)||row.variantKey!==variantObjectKey(row.sha256)||!row.originalKey||row.originalKey.startsWith(IMAGE_VARIANT_PREFIX)){
        await updatePending(env,row.sha256,'invalid_key');total.protected++;continue;
      }
      token=await claimVariantOperation(env,{sha256:row.sha256,objectKey:row.originalKey},'cleanup');
      if(!token){await updatePending(env,row.sha256,'upload_or_cleanup_in_progress');total.pending++;continue;}
      if(await originalStillProtected(env,row,tables)||await env.IMAGES_BUCKET.head(row.originalKey)){
        await updatePending(env,row.sha256,'original_still_protected');total.protected++;continue;
      }
      const derivative=await env.IMAGES_BUCKET.head(row.variantKey);
      if(derivative){
        if(derivative.customMetadata?.originalSha256!==row.sha256||derivative.httpMetadata?.contentType!=='image/webp'){
          await updatePending(env,row.sha256,'variant_metadata_unrecognized');total.protected++;continue;
        }
        // Recheck immediately before irreversible derivative deletion. Active
        // references or grants appearing during the prior R2 checks block it.
        if(await originalStillProtected(env,row,tables)||await env.IMAGES_BUCKET.head(row.originalKey)){
          await updatePending(env,row.sha256,'original_still_protected');total.protected++;continue;
        }
        try{await env.IMAGES_BUCKET.delete(row.variantKey);}
        catch{await updatePending(env,row.sha256,'variant_r2_delete_failed');total.pending++;continue;}
      }
      // R2 is now absent. The shared lock prevents derivative upload during
      // metadata removal. If D1 fails, the queue survives and absence is safe
      // to verify again; an original reinsert will show pending and regenerate.
      await env.DB.batch([
        env.DB.prepare(`DELETE FROM image_variants WHERE original_sha256=? AND variant='webp90' AND object_key=?
          AND EXISTS(SELECT 1 FROM image_variant_operations WHERE original_sha256=? AND token=? AND operation='cleanup')`).bind(row.sha256,row.variantKey,row.sha256,token),
        env.DB.prepare(`DELETE FROM image_variant_cleanup WHERE original_sha256=? AND variant_object_key=?
          AND EXISTS(SELECT 1 FROM image_variant_operations WHERE original_sha256=? AND token=? AND operation='cleanup')`).bind(row.sha256,row.variantKey,row.sha256,token),
      ]);
      total.removed++;
    }catch{
      total.pending++;
      // If D1 itself is unavailable the durable queue row cannot be changed;
      // do not report success or disturb the original cleanup.
      await updatePending(env,row.sha256,'variant_cleanup_retry').catch(()=>undefined);
    }finally{
      if(token)await releaseVariantOperation(env,row.sha256,token).catch(()=>undefined);
    }
  }
  return total;
}
