import { nowIso, type Env } from './domain';
import { IMAGE_VARIANT_PREFIX, originalKeySha } from './image-variant-keys';
import { enqueueVariantCleanup, retryVariantCleanup } from './image-variant-cleanup';

const maxR2Pages = 1000;
const orphanMinimumAgeMs = 6 * 60 * 60 * 1000;

type R2AuditObject = { key: string; size: number; uploaded: string; etag: string | null; sha256: string | null };
type ImageRow = { id: number; objectKey: string; sha256: string; byteSize: number; deleted: number; createdAt: string };

export type ImageStorageAudit = {
  generatedAt: string;
  r2: { objectCount: number; byteCount: number; complete: boolean; oldest: string | null; newest: string | null };
  d1: { imageRows: number; activeImageRows: number; activeBytes: number; articleImageLinks: number; commentImageLinks: number };
  orphanObjects: Array<R2AuditObject & { candidateType: 'r2_orphan' | 'deleted_image_residue' }>;
  missingObjects: Array<{ imageId: number; objectKey: string; sha256: string; byteSize: number; deleted: boolean }>;
  unreferencedImageRows: Array<{ imageId: number; objectKey: string; sha256: string; byteSize: number; createdAt: string }>;
  protectedUploadObjects: Array<{ objectKey: string; sha256: string | null; status: string }>;
};

async function listAllObjects(env: Env): Promise<{ objects: R2AuditObject[]; complete: boolean }> {
  const objects: R2AuditObject[] = [];
  let cursor: string | undefined;
  const cursors = new Set<string>();
  for (let page = 0; page < maxR2Pages; page += 1) {
    const result = await env.IMAGES_BUCKET.list({ limit: 1000, ...(cursor ? { cursor } : {}) });
    objects.push(...result.objects.map((object) => ({
      key: object.key,
      size: object.size,
      uploaded: object.uploaded.toISOString(),
      etag: object.etag ?? null,
      sha256: object.customMetadata?.sha256 ?? null,
    })));
    if (!result.truncated || !result.cursor) return { objects, complete: true };
    // A repeated cursor means the provider did not advance the listing. Stop
    // instead of spinning through the safety cap and leaving the UI waiting.
    if (cursors.has(result.cursor)) return { objects, complete: false };
    cursors.add(result.cursor);
    cursor = result.cursor;
  }
  return { objects, complete: false };
}

function chunks<T>(values: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < values.length; index += size) result.push(values.slice(index, index + size));
  return result;
}

export async function auditImageStorage(env: Env, at = nowIso()): Promise<ImageStorageAudit> {
  const [{ objects, complete }, imageRows, articleLinks, commentLinks, uploadRows] = await Promise.all([
    listAllObjects(env),
    env.DB.prepare('SELECT id,object_key AS objectKey,sha256,byte_size AS byteSize,is_deleted AS deleted,created_at AS createdAt FROM images').all<ImageRow>(),
    env.DB.prepare('SELECT image_id AS imageId,COUNT(*) AS count FROM article_images GROUP BY image_id').all<{ imageId: number; count: number }>(),
    env.DB.prepare('SELECT image_id AS imageId,COUNT(*) AS count FROM comment_images GROUP BY image_id').all<{ imageId: number; count: number }>(),
    env.DB.prepare("SELECT object_key AS objectKey,sha256,status FROM image_uploads WHERE status='staged'").all<{ objectKey: string; sha256: string; status: string }>(),
  ]);
  const rows = imageRows.results ?? [];
  const dbByKey = new Map(rows.map((row) => [row.objectKey, row]));
  const articleRef = new Map((articleLinks.results ?? []).map((row) => [row.imageId, Number(row.count)]));
  const commentRef = new Map((commentLinks.results ?? []).map((row) => [row.imageId, Number(row.count)]));
  const protectedUploadObjects: ImageStorageAudit['protectedUploadObjects'] = [
    ...(uploadRows.results ?? []),
    ...objects.filter((object) => object.key.startsWith('test/round3/')).map((object) => ({ objectKey: object.key, sha256: object.sha256, status: 'test-fixture' })),
    // Derivative objects have their own independent ledger and cleanup plan.
    // Keep the old original-image cleanup incapable of deleting this namespace,
    // even after a source expires or while a compressed write is in flight.
    ...objects.filter(object=>object.key.startsWith(IMAGE_VARIANT_PREFIX))
      .map(object=>({objectKey:object.key,sha256:object.sha256,status:'compressed-variant'})),
  ];
  const protectedKeys = new Set(protectedUploadObjects.map((row) => row.objectKey));
  const r2Keys = new Set(objects.map((object) => object.key));
  const orphanObjects: ImageStorageAudit['orphanObjects'] = [];
  for (const object of objects) {
    const row = dbByKey.get(object.key);
    if (row) {
      if (row.deleted === 1 && !protectedKeys.has(object.key)) orphanObjects.push({ ...object, candidateType: 'deleted_image_residue' });
      continue;
    }
    if (!protectedKeys.has(object.key)) orphanObjects.push({ ...object, candidateType: 'r2_orphan' });
  }
  const missingObjects = rows.filter((row) => !r2Keys.has(row.objectKey)).map((row) => ({
    imageId: row.id, objectKey: row.objectKey, sha256: row.sha256, byteSize: row.byteSize, deleted: row.deleted === 1,
  }));
  const unreferencedImageRows = rows.filter((row) => row.deleted === 0 && !articleRef.has(row.id) && !commentRef.has(row.id))
    .map((row) => ({ imageId: row.id, objectKey: row.objectKey, sha256: row.sha256, byteSize: row.byteSize, createdAt: row.createdAt }));
  const activeRows = rows.filter((row) => row.deleted === 0);
  const dates = objects.map((object) => object.uploaded).sort();
  return {
    generatedAt: at,
    r2: {
      objectCount: objects.length,
      byteCount: objects.reduce((sum, object) => sum + object.size, 0),
      complete,
      oldest: dates[0] ?? null,
      newest: dates[dates.length - 1] ?? null,
    },
    d1: {
      imageRows: rows.length,
      activeImageRows: activeRows.length,
      activeBytes: activeRows.reduce((sum, row) => sum + row.byteSize, 0),
      articleImageLinks: (articleLinks.results ?? []).reduce((sum, row) => sum + Number(row.count), 0),
      commentImageLinks: (commentLinks.results ?? []).reduce((sum, row) => sum + Number(row.count), 0),
    },
    orphanObjects,
    missingObjects,
    unreferencedImageRows,
    protectedUploadObjects,
  };
}

export async function createImageCleanupPreview(env: Env, actor: string, reason: string, at = nowIso()): Promise<{ cleanupId: string; audit: ImageStorageAudit; previewObjects: ImageStorageAudit['orphanObjects'] }> {
  const audit = await auditImageStorage(env, at);
  if (!audit.r2.complete) throw new Error('R2对象列表未完整扫描，不能创建清理预览，请稍后重试。');
  const cutoff = Date.parse(at) - orphanMinimumAgeMs;
  const candidates = audit.orphanObjects.filter((object) => Date.parse(object.uploaded) <= cutoff);
  const cleanupId = crypto.randomUUID();
  const statements: D1PreparedStatement[] = [env.DB.prepare(`INSERT INTO image_cleanup_tasks(cleanup_id,scope_type,status,actor,reason,object_count,byte_count,created_at)
    VALUES(?,'orphan_objects','preview',?,?,?,?,?)`).bind(cleanupId, actor, reason, candidates.length, candidates.reduce((sum, object) => sum + object.size, 0), at)];
  for (const group of chunks(candidates, 80)) {
    for (const object of group) statements.push(env.DB.prepare(`INSERT INTO image_cleanup_objects(cleanup_id,object_key,image_id,sha256,byte_size,candidate_type,status)
      VALUES(?,?,?,?,?,?, 'pending')`).bind(cleanupId, object.key, null, object.sha256, object.size, object.candidateType));
  }
  for (const group of chunks(statements, 90)) await env.DB.batch(group);
  return { cleanupId, audit, previewObjects: candidates };
}

type UnreferencedImageCandidate = ImageStorageAudit['unreferencedImageRows'][number] & { candidateType: 'unreferenced_image_row' };

export async function createUnreferencedImageCleanupPreview(env: Env, actor: string, reason: string, at = nowIso()): Promise<{ cleanupId: string; audit: ImageStorageAudit; previewObjects: UnreferencedImageCandidate[] }> {
  const audit = await auditImageStorage(env, at);
  if (!audit.r2.complete) throw new Error('R2对象列表未完整扫描，不能创建未引用图片记录预览，请稍后重试。');
  const cutoff = Date.parse(at) - orphanMinimumAgeMs;
  const candidates = audit.unreferencedImageRows
    .filter((row) => Date.parse(row.createdAt) <= cutoff)
    .map((row) => ({ ...row, candidateType: 'unreferenced_image_row' as const }));
  const cleanupId = crypto.randomUUID();
  const statements: D1PreparedStatement[] = [env.DB.prepare(`INSERT INTO image_cleanup_tasks(cleanup_id,scope_type,scope_value,status,actor,reason,object_count,byte_count,created_at)
    VALUES(?,'orphan_objects','unreferenced_image_rows','preview',?,?,?,?,?)`).bind(cleanupId, actor, reason, candidates.length, candidates.reduce((sum, row) => sum + row.byteSize, 0), at)];
  for (const group of chunks(candidates, 80)) {
    for (const row of group) statements.push(env.DB.prepare(`INSERT INTO image_cleanup_objects(cleanup_id,object_key,image_id,sha256,byte_size,candidate_type,status)
      VALUES(?,?,?,?,?,'deleted_image_residue','pending')`).bind(cleanupId, row.objectKey, row.imageId, row.sha256, row.byteSize));
  }
  for (const group of chunks(statements, 90)) await env.DB.batch(group);
  return { cleanupId, audit, previewObjects: candidates };
}

async function optionalImageTables(env: Env): Promise<Set<string>> {
  const rows = await env.DB.prepare(`SELECT name FROM sqlite_master
    WHERE type='table' AND name IN ('collection_stage_images','image_upload_grants','image_uploads')`).all<{ name: string }>();
  return new Set((rows.results ?? []).map((row) => row.name));
}

async function findUnreferencedImage(env: Env, imageId: number, at: string, tables: Set<string>): Promise<{ id: number; objectKey: string; sha256: string; byteSize: number } | null> {
  const stageGuard = tables.has('collection_stage_images')
    ? 'AND NOT EXISTS (SELECT 1 FROM collection_stage_images si WHERE si.image_id=i.id)' : '';
  const grantGuard = tables.has('image_upload_grants')
    ? "AND NOT EXISTS (SELECT 1 FROM image_upload_grants g WHERE g.sha256=i.sha256 AND g.status IN ('issued','uploaded') AND g.expires_at>?)" : '';
  const uploadGuard = tables.has('image_uploads')
    ? "AND NOT EXISTS (SELECT 1 FROM image_uploads u WHERE u.sha256=i.sha256 AND u.status='staged')" : '';
  const binds: unknown[] = [imageId];
  if (tables.has('image_upload_grants')) binds.push(at);
  return env.DB.prepare(`SELECT i.id,i.object_key AS objectKey,i.sha256,i.byte_size AS byteSize FROM images i
    WHERE i.id=? AND i.is_deleted=0
      AND NOT EXISTS (SELECT 1 FROM article_images ai WHERE ai.image_id=i.id)
      AND NOT EXISTS (SELECT 1 FROM comment_images ci WHERE ci.image_id=i.id)
      AND NOT EXISTS (SELECT 1 FROM images shared WHERE shared.id<>i.id AND shared.is_deleted=0 AND shared.object_key=i.object_key)
      ${stageGuard}${grantGuard}${uploadGuard}`).bind(...binds).first<{ id: number; objectKey: string; sha256: string; byteSize: number }>();
}

export async function executeUnreferencedImageCleanup(env: Env, cleanupId: string, actor: string, at = nowIso()): Promise<Record<string, unknown>> {
  const task = await env.DB.prepare("SELECT cleanup_id AS cleanupId,status,scope_value AS scopeValue FROM image_cleanup_tasks WHERE cleanup_id=?").bind(cleanupId).first<{ cleanupId: string; status: string; scopeValue: string }>();
  if (!task || task.scopeValue !== 'unreferenced_image_rows') throw new Error('未引用图片清理预览不存在。');
  if (!['preview', 'partial', 'failed'].includes(task.status)) throw new Error('未引用图片清理任务当前状态不允许执行。');
  await env.DB.prepare("UPDATE image_cleanup_tasks SET status='running',started_at=?,last_error=NULL WHERE cleanup_id=?").bind(at, cleanupId).run();
  const tables = await optionalImageTables(env);
  const rows = await env.DB.prepare("SELECT object_key AS objectKey,image_id AS imageId,status FROM image_cleanup_objects WHERE cleanup_id=? AND status IN ('pending','failed')").bind(cleanupId).all<{ objectKey: string; imageId: number; status: string }>();
  let deletedRows = 0;
  let deletedObjects = 0;
  let failed = 0;
  for (const row of rows.results ?? []) {
    const image = await findUnreferencedImage(env, row.imageId, at, tables);
    if (!image) {
      await env.DB.prepare("UPDATE image_cleanup_objects SET status='protected',error=? WHERE cleanup_id=? AND object_key=?").bind('图片已被重新引用、删除或仍处于上传保护期。', cleanupId, row.objectKey).run();
      continue;
    }
    try {
      const object = await env.IMAGES_BUCKET.head(image.objectKey);
      if (object && Date.parse(object.uploaded.toISOString()) > Date.parse(at) - orphanMinimumAgeMs) {
        await env.DB.prepare("UPDATE image_cleanup_objects SET status='protected',error=? WHERE cleanup_id=? AND object_key=?").bind('R2对象尚未达到安全等待时间。', cleanupId, row.objectKey).run();
        continue;
      }
      await enqueueVariantCleanup(env,[image]);
      if (object) {
        await env.IMAGES_BUCKET.delete(image.objectKey);
        deletedObjects += 1;
      }
      await env.DB.prepare('DELETE FROM images WHERE id=? AND is_deleted=0').bind(image.id).run();
      await env.DB.prepare("UPDATE image_cleanup_objects SET status='deleted',error=NULL WHERE cleanup_id=? AND object_key=?").bind(cleanupId, row.objectKey).run();
      deletedRows += 1;
    } catch (error) {
      failed += 1;
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 500);
      await env.DB.prepare("UPDATE image_cleanup_objects SET status='failed',error=? WHERE cleanup_id=? AND object_key=?").bind(message, cleanupId, row.objectKey).run();
    }
  }
  const pending = await env.DB.prepare("SELECT COUNT(*) AS count FROM image_cleanup_objects WHERE cleanup_id=? AND status IN ('pending','failed')").bind(cleanupId).first<{ count: number }>();
  const status = Number(pending?.count ?? 0) === 0 && failed === 0 ? 'completed' : (deletedRows > 0 ? 'partial' : 'failed');
  await env.DB.prepare("UPDATE image_cleanup_tasks SET status=?,deleted_count=?,failed_count=?,finished_at=?,last_error=? WHERE cleanup_id=?")
    .bind(status, deletedRows, failed, at, failed ? '部分未引用图片记录清理失败，可重试。' : null, cleanupId).run();
  await retryVariantCleanup(env,100).catch(()=>console.warn('variant cleanup retry deferred'));
  return { cleanupId, status, deletedRows, deletedObjects, failedCount: failed, remaining: Number(pending?.count ?? 0), actor };
}

export async function executeImageCleanup(env: Env, cleanupId: string, actor: string, at = nowIso()): Promise<Record<string, unknown>> {
  const task = await env.DB.prepare("SELECT cleanup_id AS cleanupId,status FROM image_cleanup_tasks WHERE cleanup_id=?").bind(cleanupId).first<{ cleanupId: string; status: string }>();
  if (!task) throw new Error('清理预览不存在。');
  if (!['preview', 'partial', 'failed'].includes(task.status)) throw new Error('清理任务当前状态不允许执行。');
  await env.DB.prepare("UPDATE image_cleanup_tasks SET status='running',started_at=?,last_error=NULL WHERE cleanup_id=?").bind(at, cleanupId).run();
  const audit = await auditImageStorage(env, at);
  if (!audit.r2.complete) {
    await env.DB.prepare("UPDATE image_cleanup_tasks SET status='partial',last_error=? WHERE cleanup_id=?")
      .bind('R2对象列表未完整扫描，本次未执行删除。', cleanupId).run();
    throw new Error('R2对象列表未完整扫描，本次未执行删除。');
  }
  const current = new Map(audit.orphanObjects.map((object) => [object.key, object]));
  const rows = await env.DB.prepare("SELECT object_key AS objectKey FROM image_cleanup_objects WHERE cleanup_id=? AND status IN ('pending','failed')").bind(cleanupId).all<{ objectKey: string }>();
  let deleted = 0;
  let failed = 0;
  for (const row of rows.results ?? []) {
    const object = current.get(row.objectKey);
    if (!object || Date.parse(object.uploaded) > Date.parse(at) - orphanMinimumAgeMs) {
      await env.DB.prepare("UPDATE image_cleanup_objects SET status='protected',error=? WHERE cleanup_id=? AND object_key=?").bind('对象已不存在、已被引用或未达到安全等待时间。', cleanupId, row.objectKey).run();
      continue;
    }
    try {
      const sha=originalKeySha(row.objectKey);
      if(sha)await enqueueVariantCleanup(env,[{sha256:sha,objectKey:row.objectKey}]);
      await env.IMAGES_BUCKET.delete(row.objectKey);
      await env.DB.prepare("UPDATE image_cleanup_objects SET status='deleted',error=NULL WHERE cleanup_id=? AND object_key=?").bind(cleanupId, row.objectKey).run();
      deleted += 1;
    } catch (error) {
      failed += 1;
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 500);
      await env.DB.prepare("UPDATE image_cleanup_objects SET status='failed',error=? WHERE cleanup_id=? AND object_key=?").bind(message, cleanupId, row.objectKey).run();
    }
  }
  const pending = await env.DB.prepare("SELECT COUNT(*) AS count FROM image_cleanup_objects WHERE cleanup_id=? AND status IN ('pending','failed')").bind(cleanupId).first<{ count: number }>();
  const status = Number(pending?.count ?? 0) === 0 && failed === 0 ? 'completed' : (deleted > 0 ? 'partial' : 'failed');
  await env.DB.prepare("UPDATE image_cleanup_tasks SET status=?,deleted_count=?,failed_count=?,finished_at=?,last_error=? WHERE cleanup_id=?")
    .bind(status, deleted, failed, at, failed ? '部分对象删除失败，可重试。' : null, cleanupId).run();
  await retryVariantCleanup(env,100).catch(()=>console.warn('variant cleanup retry deferred'));
  return { cleanupId, status, deletedCount: deleted, failedCount: failed, remaining: Number(pending?.count ?? 0), actor };
}
