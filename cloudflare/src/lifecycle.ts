import { Env, addDays, beijingDate, beijingDayUtcRange, DEFAULT_RETENTION_DAYS, nowIso, retentionWindow } from './domain';
import { ensureOrganizerEvidenceSnapshotsForArticles } from './article-organizer-snapshots';
import { enqueueVariantCleanup, prepareVariantCleanup, retryVariantCleanup } from './image-variant-cleanup';
import { originalKeySha } from './image-variant-keys';

const imageTempPrefix = 'tmp/images/';
const imageObjectPrefix = 'images/';
// Cloudflare D1 allows at most 100 bound parameters in one SQL statement.
// Keep room for date/range parameters in statements that combine IDs with a
// legacy collected_at fallback predicate.
const physicalPurgeChunkSize = 80;

function chunks<T>(values: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let offset = 0; offset < values.length; offset += size) result.push(values.slice(offset, offset + size));
  return result;
}

export async function cleanupOrphanImageObjects(
  env: Env, now = nowIso(), limit = 16, orphanAgeMs = 6 * 60 * 60 * 1000,
): Promise<{ temporary: number; formal: number }> {
  const cutoff = Date.parse(now) - orphanAgeMs;
  const temporaryObjects = (await env.IMAGES_BUCKET.list({ prefix: imageTempPrefix, limit })).objects
    .filter((object) => object.uploaded.getTime() < cutoff);
  const temporaryKeys = temporaryObjects.map((object) => object.key);
  let protectedTemporary = new Set<string>();
  if (temporaryKeys.length) {
    const rows = await env.DB.prepare(
      `SELECT temp_key AS tempKey FROM image_uploads WHERE temp_key IN (${temporaryKeys.map(() => '?').join(',')})`,
    ).bind(...temporaryKeys).all<{ tempKey: string }>();
    protectedTemporary = new Set((rows.results ?? []).map((row) => row.tempKey));
  }
  let temporary = 0;
  for (const object of temporaryObjects) {
    if (protectedTemporary.has(object.key)) continue;
    await env.IMAGES_BUCKET.delete(object.key);
    temporary += 1;
  }

  const formalObjects = (await env.IMAGES_BUCKET.list({ prefix: imageObjectPrefix, limit })).objects
    .filter((object) => object.uploaded.getTime() < cutoff);
  const formalKeys = formalObjects.map((object) => object.key);
  if (!formalKeys.length) {
    await retryVariantCleanup(env).catch(()=>console.warn('variant cleanup retry deferred'));
    return { temporary, formal: 0 };
  }
  const rows = await env.DB.prepare(`
    SELECT object_key AS objectKey FROM images WHERE is_deleted=0 AND object_key IN (${formalKeys.map(() => '?').join(',')})
    UNION
    SELECT object_key AS objectKey FROM image_uploads WHERE status='staged' AND object_key IN (${formalKeys.map(() => '?').join(',')})
  `).bind(...formalKeys, ...formalKeys).all<{ objectKey: string }>();
  const protectedFormal = new Set((rows.results ?? []).map((row) => row.objectKey));
  let formal = 0;
  for (const object of formalObjects) {
    if (protectedFormal.has(object.key)) continue;
    const sha=originalKeySha(object.key);
    if(sha)await enqueueVariantCleanup(env,[{sha256:sha,objectKey:object.key}]);
    await env.IMAGES_BUCKET.delete(object.key);
    formal += 1;
  }
  await retryVariantCleanup(env).catch(()=>console.warn('variant cleanup retry deferred'));
  return { temporary, formal };
}

export async function cleanupExpiredArchives(env: Env, today = beijingDate(), batchSize = 100): Promise<{ dates: number; articles: number; images: number }> {
  const { start } = retentionWindow(today);
  const candidates = await env.DB.prepare(
    `SELECT archive_date as archiveDate FROM archives
     WHERE archive_date < ? AND cloud_status<>'expired'
       AND archive_date NOT IN (SELECT archive_date FROM retention_exceptions WHERE expires_at IS NULL OR expires_at >= ?)
     ORDER BY archive_date LIMIT ?`,
  ).bind(start, nowIso(), batchSize).all<{ archiveDate: string }>();
  let dates = 0;
  let articles = 0;
  let images = 0;
  for (const candidate of candidates.results ?? []) {
    const date = candidate.archiveDate;
    const candidateArticles = await env.DB.prepare(`SELECT id FROM articles WHERE archive_date=? AND is_deleted=0`).bind(date).all<{ id: number }>();
    const articleIds = (candidateArticles.results ?? []).map((row) => Number(row.id)).filter((value) => Number.isSafeInteger(value) && value > 0);
    await ensureOrganizerEvidenceSnapshotsForArticles(env, articleIds);
    articles += articleIds.length;
    await env.DB.batch([
      env.DB.prepare(`UPDATE articles SET body_html='', body_text='', is_deleted=1, updated_at=? WHERE archive_date=? AND is_deleted=0`).bind(nowIso(), date),
      env.DB.prepare(`UPDATE archives SET cloud_status='expired', cloud_completeness=0, updated_at=? WHERE archive_date=?`).bind(nowIso(), date),
      env.DB.prepare(`INSERT INTO sync_changes(entity_type, entity_id, archive_date, operation, payload_json, created_at)
        SELECT 'archive', 0, ?, 'expired', ?, ?`).bind(date, JSON.stringify({ reason: 'natural_retention_expiry', localDataPreserved: true }), nowIso()),
      env.DB.prepare(`INSERT INTO audit_logs(action, actor, target_type, target_id, detail_json, created_at) VALUES('natural_expiry', 'system', 'archive', ?, ?, ?)`)
        .bind(date, JSON.stringify({ retainedDays: DEFAULT_RETENTION_DAYS }), nowIso()),
    ]);
    dates += 1;
  }
  const orphaned = await env.DB.prepare(
    `SELECT i.id, i.object_key as objectKey,i.sha256 FROM images i WHERE i.is_deleted=0
     AND NOT EXISTS (SELECT 1 FROM article_images ai JOIN articles a ON a.id=ai.article_id WHERE ai.image_id=i.id AND a.is_deleted=0)
     AND NOT EXISTS (SELECT 1 FROM comment_images ci JOIN collection_comments cc ON cc.id=ci.comment_id WHERE ci.image_id=i.id)
     AND NOT EXISTS (SELECT 1 FROM collection_stage_images si WHERE si.image_id=i.id)
     ORDER BY i.id LIMIT ?`,
  ).bind(batchSize).all<{ id: number; objectKey: string; sha256:string }>();
  for (const image of orphaned.results ?? []) {
    await enqueueVariantCleanup(env,[image]);
    try { await env.IMAGES_BUCKET.delete(image.objectKey); } catch { /* R2 deletion is retried by next scheduled cleanup. */ }
    await env.DB.prepare(`UPDATE images SET is_deleted=1 WHERE id=?`).bind(image.id).run();
    images += 1;
  }
  const recovered = await cleanupOrphanImageObjects(env, nowIso(), Math.min(batchSize, 16));
  console.info('collection.image-orphans', recovered);
  images += recovered.formal;
  return { dates, articles, images };
}

export async function forceWithdraw(env: Env, date: string, actor: string, reason: string): Promise<void> {
  const now = nowIso();
  const rows = await env.DB.prepare('SELECT id FROM articles WHERE archive_date=? AND is_deleted=0').bind(date).all<{ id: number }>();
  await ensureOrganizerEvidenceSnapshotsForArticles(env, (rows.results ?? []).map((row) => Number(row.id)));
  await env.DB.prepare(`UPDATE articles SET is_deleted=1, updated_at=? WHERE archive_date=?`).bind(now, date).run();
  await env.DB.prepare(`UPDATE archives SET cloud_status='withdrawn', cloud_completeness=0, updated_at=? WHERE archive_date=?`).bind(now, date).run();
  await env.DB.prepare(
    `INSERT INTO sync_changes(entity_type, entity_id, archive_date, operation, payload_json, created_at)
     VALUES('archive', 0, ?, 'withdrawn', ?, ?)`,
  ).bind(date, JSON.stringify({ reason, clientAction: 'apply_withdrawal_policy' }), now).run();
  await env.DB.prepare(
    `INSERT INTO audit_logs(action, actor, target_type, target_id, detail_json, created_at) VALUES('force_withdraw', ?, 'archive', ?, ?, ?)`,
  ).bind(actor, date, JSON.stringify({ reason }), now).run();
}

/**
 * Physically purge every article for one archive date, regardless of source
 * column. Older rows may have archive_date=NULL, so collected_at is used as
 * the compatibility fallback for a date-scoped administrator purge.
 */
export async function cleanupArchiveDate(env: Env, date: string, actor: string, reason: string): Promise<{ date: string; articles: number; images: number; imageDeleteFailures?: number; cleanupId?: string }> {
  const result = await purgeArchiveDate(env, date, actor, reason);
  return { date: result.date, articles: result.articles, images: result.images,
    ...(result.imageDeleteFailures ? { imageDeleteFailures: result.imageDeleteFailures } : {}),
    ...(result.cleanupId ? { cleanupId: result.cleanupId } : {}) };
}

type PhysicalArchivePurgeResult = {
  date: string;
  articles: number;
  images: number;
  imageDeleteFailures: number;
  cleanupId?: string;
};

/** Permanently removes date-scoped article data and unshared image objects. */
export async function purgeArchiveDate(env: Env, date: string, actor: string, reason: string): Promise<PhysicalArchivePurgeResult> {
  const { start, end } = beijingDayUtcRange(date);
  const targetRows = await env.DB.prepare(`SELECT id FROM articles
    WHERE archive_date=? OR (archive_date IS NULL AND collected_at>=? AND collected_at<?)`).bind(date, start, end).all<{ id: number }>();
  const articleIds = (targetRows.results ?? []).map((row) => row.id);
  await ensureOrganizerEvidenceSnapshotsForArticles(env, articleIds);
  const now = nowIso();
  const optionalImageTableRows = await env.DB.prepare(`SELECT name FROM sqlite_master
    WHERE type='table' AND name IN ('collection_stage_images','image_upload_grants','image_uploads')`).all<{ name: string }>();
  const optionalImageTables = new Set((optionalImageTableRows.results ?? []).map((row) => row.name));
  let imageRows: Array<{ id: number; objectKey: string; sha256: string; byteSize: number }> = [];
  const ledgerKeys = new Set<string>();
  const dateLedger = await env.DB.prepare(`SELECT l.ingest_idempotency_key AS ingestIdempotencyKey
    FROM collector_ingest_ledger l
    WHERE EXISTS (SELECT 1 FROM collection_tasks t WHERE t.id=l.task_id AND t.archive_date=?)`).bind(date)
    .all<{ ingestIdempotencyKey: string }>();
  for (const row of dateLedger.results ?? []) ledgerKeys.add(row.ingestIdempotencyKey);

  if (articleIds.length) {
    const targetImageById = new Map<number, { id: number; objectKey: string; sha256: string; byteSize: number }>();
    for (const articleIdChunk of chunks(articleIds, physicalPurgeChunkSize)) {
      const placeholders = articleIdChunk.map(() => '?').join(',');
      const targetLedger = await env.DB.prepare(`SELECT DISTINCT l.ingest_idempotency_key AS ingestIdempotencyKey
        FROM collector_ingest_ledger l JOIN articles a
          ON a.source_id=l.source_id AND a.source_article_id=l.source_article_id
        WHERE a.id IN (${placeholders})`).bind(...articleIdChunk).all<{ ingestIdempotencyKey: string }>();
      for (const row of targetLedger.results ?? []) ledgerKeys.add(row.ingestIdempotencyKey);

      const targetImages = await env.DB.prepare(`SELECT DISTINCT i.id,i.object_key AS objectKey,i.sha256,i.byte_size AS byteSize
        FROM images i JOIN article_images ai ON ai.image_id=i.id
        WHERE ai.article_id IN (${placeholders})`).bind(...articleIdChunk).all<{ id: number; objectKey: string; sha256: string; byteSize: number }>();
      for (const row of targetImages.results ?? []) targetImageById.set(row.id, row);
    }

    const imageIds = [...targetImageById.keys()];
    const deletableImageById = new Map<number, { id: number; objectKey: string; sha256: string; byteSize: number }>();
    for (const imageIdChunk of chunks(imageIds, physicalPurgeChunkSize)) {
      const placeholders = imageIdChunk.map(() => '?').join(',');
      const stageGuard = optionalImageTables.has('collection_stage_images')
        ? `AND NOT EXISTS (SELECT 1 FROM collection_stage_images si WHERE si.image_id=i.id)` : '';
      const rows = await env.DB.prepare(`SELECT i.id,i.object_key AS objectKey,i.sha256,i.byte_size AS byteSize FROM images i
        WHERE i.id IN (${placeholders})
          AND NOT EXISTS (SELECT 1 FROM article_images ai JOIN articles linked ON linked.id=ai.article_id
            WHERE ai.image_id=i.id
              AND COALESCE(linked.archive_date=? OR (linked.archive_date IS NULL AND linked.collected_at>=? AND linked.collected_at<?), 0)=0)
          AND NOT EXISTS (SELECT 1 FROM comment_images ci WHERE ci.image_id=i.id)
          ${stageGuard}`)
        .bind(...imageIdChunk, date, start, end).all<{ id: number; objectKey: string; sha256: string; byteSize: number }>();
      for (const row of rows.results ?? []) deletableImageById.set(row.id, row);
    }
    imageRows = [...deletableImageById.values()];
  }

  // A failed collector result can leave a formal image row without an
  // article_images link (the old upload-confirm path did exactly that). A
  // date purge must still remove those rows when they were created on the
  // requested Beijing date, while protecting any image that is referenced by
  // a live article, comment, staged collection, or an active upload grant.
  const stageGuard = optionalImageTables.has('collection_stage_images')
    ? `AND NOT EXISTS (SELECT 1 FROM collection_stage_images si WHERE si.image_id=i.id)` : '';
  const grantGuard = optionalImageTables.has('image_upload_grants')
    ? `AND NOT EXISTS (SELECT 1 FROM image_upload_grants g
        WHERE g.sha256=i.sha256 AND g.status IN ('issued','uploaded') AND g.expires_at>?)` : '';
  const uploadGuard = optionalImageTables.has('image_uploads')
    ? `AND NOT EXISTS (SELECT 1 FROM image_uploads u WHERE u.sha256=i.sha256 AND u.status='staged')` : '';
  const orphanImageRows = await env.DB.prepare(`SELECT i.id,i.object_key AS objectKey,i.sha256,i.byte_size AS byteSize
    FROM images i
    WHERE i.is_deleted=0 AND i.created_at>=? AND i.created_at<?
      AND NOT EXISTS (SELECT 1 FROM article_images ai JOIN articles linked ON linked.id=ai.article_id
        WHERE ai.image_id=i.id AND linked.is_deleted=0)
      AND NOT EXISTS (SELECT 1 FROM comment_images ci JOIN collection_comments cc ON cc.id=ci.comment_id
        WHERE ci.image_id=i.id)
      ${stageGuard}
      ${grantGuard}
      ${uploadGuard}`)
    .bind(...[start, end, ...(optionalImageTables.has('image_upload_grants') ? [now] : [])])
    .all<{ id: number; objectKey: string; sha256: string; byteSize: number }>();
  const allImageRows = new Map<number, { id: number; objectKey: string; sha256: string; byteSize: number }>();
  for (const row of imageRows) allImageRows.set(row.id, row);
  for (const row of orphanImageRows.results ?? []) allImageRows.set(row.id, row);
  imageRows = [...allImageRows.values()];

  const statements: D1PreparedStatement[] = [];
  for (const ledgerKeyChunk of chunks([...ledgerKeys], physicalPurgeChunkSize)) {
    statements.push(env.DB.prepare(`DELETE FROM collector_ingest_ledger WHERE ingest_idempotency_key IN (${ledgerKeyChunk.map(() => '?').join(',')})`).bind(...ledgerKeyChunk));
  }
  if (articleIds.length) {
    for (const articleIdChunk of chunks(articleIds, physicalPurgeChunkSize)) {
      const placeholders = articleIdChunk.map(() => '?').join(',');
      statements.push(env.DB.prepare(`DELETE FROM article_images WHERE article_id IN (${placeholders})`).bind(...articleIdChunk));
      statements.push(env.DB.prepare(`INSERT INTO sync_changes(entity_type,entity_id,archive_date,operation,payload_json,created_at)
        SELECT 'article',id,archive_date,'delete',json_object('reason','physical_delete','localDataPreserved',false),? FROM articles WHERE id IN (${placeholders})`).bind(now, ...articleIdChunk));
      statements.push(env.DB.prepare(`DELETE FROM articles WHERE id IN (${placeholders})`).bind(...articleIdChunk));
    }
  } else {
    statements.push(env.DB.prepare('DELETE FROM sync_changes WHERE archive_date=?').bind(date));
  }
  statements.push(...await prepareVariantCleanup(env,imageRows));
  for (const imageRowChunk of chunks(imageRows, physicalPurgeChunkSize)) {
    statements.push(env.DB.prepare(`DELETE FROM images WHERE id IN (${imageRowChunk.map(() => '?').join(',')})`).bind(...imageRowChunk.map((row) => row.id)));
  }
  statements.push(env.DB.prepare(`DELETE FROM archives WHERE archive_date=? AND NOT EXISTS (SELECT 1 FROM articles WHERE archive_date=?)`).bind(date, date));
  statements.push(env.DB.prepare('DELETE FROM retention_exceptions WHERE archive_date=?').bind(date));
  statements.push(env.DB.prepare(`INSERT INTO audit_logs(action, actor, target_type, target_id, detail_json, created_at)
    VALUES('physical_delete', ?, 'archive', ?, ?, ?)`).bind(actor, date, JSON.stringify({ reason, articles: articleIds.length, images: imageRows.length }), now));
  await env.DB.batch(statements);

  let imageDeleteFailures = 0;
  const failedImages: Array<{ id: number; objectKey: string; sha256: string; byteSize: number; error: string }> = [];
  for (const image of imageRows) {
    try { await env.IMAGES_BUCKET.delete(image.objectKey); } catch (error) {
      imageDeleteFailures += 1;
      failedImages.push({ ...image, error: (error instanceof Error ? error.message : String(error)).slice(0, 500) });
    }
  }
  let cleanupId: string | undefined;
  if (failedImages.length) {
    cleanupId = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO image_cleanup_tasks(cleanup_id,scope_type,scope_value,status,actor,reason,object_count,byte_count,failed_count,created_at,last_error)
        VALUES(?,'archive_date',?,'partial',?,?,?,?,?,?,?)`).bind(cleanupId, date, actor, reason, failedImages.length, failedImages.reduce((sum, image) => sum + image.byteSize, 0), failedImages.length, now, 'R2对象删除失败，可通过存储清理重试。'),
      ...failedImages.map((image) => env.DB.prepare(`INSERT INTO image_cleanup_objects(cleanup_id,object_key,image_id,sha256,byte_size,candidate_type,status,error)
        VALUES(?,?,?,?,?,'archive_unshared','failed',?)`).bind(cleanupId, image.objectKey, image.id, image.sha256, image.byteSize, image.error)),
    ]);
  }
  await retryVariantCleanup(env,100).catch(()=>console.warn('variant cleanup retry deferred'));
  return { date, articles: articleIds.length, images: imageRows.length, imageDeleteFailures, cleanupId };
}

export async function markRetentionException(env: Env, date: string, actor: string, reason: string, expiresAt?: string): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO retention_exceptions(archive_date, reason, expires_at, created_at) VALUES(?, ?, ?, ?)
     ON CONFLICT(archive_date) DO UPDATE SET reason=excluded.reason, expires_at=excluded.expires_at`,
  ).bind(date, reason, expiresAt ?? null, nowIso()).run();
  await env.DB.prepare(`INSERT INTO audit_logs(action, actor, target_type, target_id, detail_json, created_at) VALUES('retention_exception', ?, 'archive', ?, ?, ?)`)
    .bind(actor, date, JSON.stringify({ reason, expiresAt }), nowIso()).run();
}

export function nextRetryAt(retryCount: number, now = Date.now()): string {
  const minutes = [1, 2, 5, 10, 20][Math.min(Math.max(retryCount - 1, 0), 4)];
  const jitter = Math.floor(Math.random() * 30_000);
  return new Date(now + minutes * 60_000 + jitter).toISOString();
}

