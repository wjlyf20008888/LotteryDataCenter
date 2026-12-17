import { Env, addDays, beijingDate, DEFAULT_RETENTION_DAYS, nowIso, retentionWindow } from './domain';

const imageTempPrefix = 'tmp/images/';
const imageObjectPrefix = 'images/';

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
  if (!formalKeys.length) return { temporary, formal: 0 };
  const rows = await env.DB.prepare(`
    SELECT object_key AS objectKey FROM images WHERE is_deleted=0 AND object_key IN (${formalKeys.map(() => '?').join(',')})
    UNION
    SELECT object_key AS objectKey FROM image_uploads WHERE status='staged' AND object_key IN (${formalKeys.map(() => '?').join(',')})
  `).bind(...formalKeys, ...formalKeys).all<{ objectKey: string }>();
  const protectedFormal = new Set((rows.results ?? []).map((row) => row.objectKey));
  let formal = 0;
  for (const object of formalObjects) {
    if (protectedFormal.has(object.key)) continue;
    await env.IMAGES_BUCKET.delete(object.key);
    formal += 1;
  }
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
    const count = await env.DB.prepare(`SELECT COUNT(*) as count FROM articles WHERE archive_date=? AND is_deleted=0`).bind(date).first<{ count: number }>();
    articles += count?.count ?? 0;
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
    `SELECT i.id, i.object_key as objectKey FROM images i WHERE i.is_deleted=0
     AND NOT EXISTS (SELECT 1 FROM article_images ai JOIN articles a ON a.id=ai.article_id WHERE ai.image_id=i.id AND a.is_deleted=0)
     AND NOT EXISTS (SELECT 1 FROM comment_images ci JOIN collection_comments cc ON cc.id=ci.comment_id WHERE ci.image_id=i.id)
     AND NOT EXISTS (SELECT 1 FROM collection_stage_images si WHERE si.image_id=i.id)
     ORDER BY i.id LIMIT ?`,
  ).bind(batchSize).all<{ id: number; objectKey: string }>();
  for (const image of orphaned.results ?? []) {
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
 * Explicitly withdraw every article for one archive date, regardless of
 * source column. This is the date-scoped manual cleanup used by the admin UI;
 * it never deletes articles, images or R2 objects physically.
 */
export async function cleanupArchiveDate(env: Env, date: string, actor: string, reason: string): Promise<{ date: string; articles: number; images: number }> {
  const counts = await env.DB.prepare(`SELECT
      (SELECT COUNT(*) FROM articles WHERE archive_date=? AND is_deleted=0) AS articles,
      (SELECT COUNT(DISTINCT ai.image_id) FROM article_images ai JOIN articles a ON a.id=ai.article_id WHERE a.archive_date=? AND a.is_deleted=0) AS images`)
    .bind(date, date).first<{ articles: number; images: number }>();
  await forceWithdraw(env, date, actor, reason);
  return { date, articles: Number(counts?.articles ?? 0), images: Number(counts?.images ?? 0) };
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

