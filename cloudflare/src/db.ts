import { CalendarRow, Env, LOTTERY_ID, nowIso, ParsedArticle } from './domain';

export async function ensureSource(env: Env, sourceKey: string, baseUrl: string): Promise<number> {
  const now = nowIso();
  const row = await env.DB.prepare(
    `INSERT INTO sources(source_key, name, base_url, lottery_id, license_status, access_status, is_enabled, request_timeout_ms, concurrency_limit, retry_limit, rules_version, created_at, updated_at)
     VALUES(?, ?, ?, NULL, 'approved', 'unknown', 1, 15000, 1, 1, 1, ?, ?)
     ON CONFLICT(source_key) DO UPDATE SET base_url=excluded.base_url, updated_at=excluded.updated_at
     RETURNING id`,
  ).bind(sourceKey, sourceKey === '993345' ? '金多宝 993345' : sourceKey, baseUrl, now, now).first<{ id: number }>();
  if (!row) throw new Error(`source ${sourceKey} was not created`);
  return row.id;
}

export async function ensureArchive(env: Env, archiveDate: string): Promise<void> {
  const now = nowIso();
  const expiresAt = `${archiveDate}T23:59:59+08:00`;
  await env.DB.prepare(
    `INSERT INTO archives(archive_date, lottery_id, expires_at, updated_at)
     VALUES(?, ?, ?, ?)
     ON CONFLICT(archive_date) DO UPDATE SET updated_at=excluded.updated_at`,
  ).bind(archiveDate, LOTTERY_ID, expiresAt, now).run();
}

export async function upsertArticle(env: Env, sourceId: number, article: ParsedArticle, sourceColumnId?: number): Promise<number> {
  const now = nowIso();
  const archiveDate = article.archiveDate;
  if (archiveDate) await ensureArchive(env, archiveDate);
  const contentHash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${article.title}\n${article.bodyText}`));
  const hash = [...new Uint8Array(contentHash)].map((b) => b.toString(16).padStart(2, '0')).join('');
  await env.DB.prepare(
    `INSERT INTO articles(lottery_id, source_id, source_column_id, category_id, archive_date, issue_no, source_article_id, title, body_html, body_text,
      source_url, published_at, collected_at, updated_at, content_hash, review_status, is_prediction)
     VALUES(?, ?, ?, (SELECT id FROM categories WHERE slug = ?), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(source_id, source_article_id) DO UPDATE SET
      lottery_id=excluded.lottery_id, source_column_id=excluded.source_column_id, category_id=excluded.category_id, archive_date=excluded.archive_date, issue_no=excluded.issue_no,
      title=excluded.title, body_html=excluded.body_html, body_text=excluded.body_text, source_url=excluded.source_url,
      published_at=excluded.published_at, updated_at=excluded.updated_at, content_hash=excluded.content_hash,
      review_status=excluded.review_status, is_prediction=excluded.is_prediction, is_deleted=0`,
  ).bind(
    article.lotteryId ?? null,
    sourceId,
    sourceColumnId ?? null,
    article.categorySlug,
    archiveDate ?? null,
    article.issueNo ?? null,
    article.sourceArticleId,
    article.title,
    article.bodyHtml,
    article.bodyText,
    article.sourceUrl,
    article.publishedDate ?? null,
    now,
    now,
    hash,
    article.reviewStatus,
    article.isPrediction ? 1 : 0,
  ).run();
  const row = await env.DB.prepare('SELECT id FROM articles WHERE source_id = ? AND source_article_id = ?').bind(sourceId, article.sourceArticleId).first<{ id: number }>();
  if (!row) throw new Error(`article ${article.sourceArticleId} was not written`);
  await env.DB.prepare(
    `INSERT INTO sync_changes(entity_type, entity_id, archive_date, operation, payload_json, created_at)
     VALUES('article', ?, ?, 'upsert', ?, ?)`,
  ).bind(row.id, archiveDate ?? null, JSON.stringify({ title: article.title, issueNo: article.issueNo }), now).run();
  return row.id;
}

export async function refreshArchiveStats(env: Env, archiveDate: string): Promise<void> {
  const now = nowIso();
  await env.DB.prepare(
    `UPDATE archives SET
      article_count=(SELECT COUNT(*) FROM articles WHERE archive_date=? AND is_deleted=0),
      image_count=(SELECT COUNT(DISTINCT ai.image_id) FROM article_images ai JOIN articles a ON a.id=ai.article_id WHERE a.archive_date=? AND a.is_deleted=0),
      pending_review_count=(SELECT COUNT(*) FROM articles WHERE archive_date=? AND is_deleted=0 AND review_status='pending_review'),
      failed_task_count=(SELECT COUNT(*) FROM collection_tasks WHERE archive_date=? AND status='failed'),
      cloud_status=CASE
        WHEN (SELECT COUNT(*) FROM articles WHERE archive_date=? AND is_deleted=0)=0 THEN 'not_collected'
        WHEN (SELECT COUNT(*) FROM collection_tasks WHERE archive_date=? AND status='failed')>0 THEN 'partial'
        WHEN (SELECT COUNT(*) FROM articles WHERE archive_date=? AND is_deleted=0 AND review_status='pending_review')>0 THEN 'pending_review'
        ELSE 'complete'
      END,
      cloud_completeness=CASE WHEN (SELECT COUNT(*) FROM articles WHERE archive_date=? AND is_deleted=0)=0 THEN 0
        WHEN (SELECT COUNT(*) FROM collection_tasks WHERE archive_date=? AND status='failed')>0 THEN 0.5 ELSE 1 END,
      version=version+1, updated_at=?
      WHERE archive_date=?`,
  ).bind(archiveDate, archiveDate, archiveDate, archiveDate, archiveDate, archiveDate, archiveDate, archiveDate, archiveDate, now, archiveDate).run();
}

export async function listCalendar(env: Env, from: string, to: string): Promise<CalendarRow[]> {
  const result = await env.DB.prepare(
    `SELECT archive_date as archiveDate, cloud_status as cloudStatus, cloud_completeness as cloudCompleteness,
      issue_count as issueCount, article_count as articleCount, image_count as imageCount,
      failed_task_count as failedTaskCount, pending_review_count as pendingReviewCount, version, expires_at as expiresAt
     FROM archives WHERE archive_date BETWEEN ? AND ? ORDER BY archive_date`,
  ).bind(from, to).all<CalendarRow>();
  return result.results ?? [];
}

export async function getArchive(env: Env, date: string): Promise<unknown> {
  const archive = await env.DB.prepare('SELECT * FROM archives WHERE archive_date=?').bind(date).first();
  const articles = await env.DB.prepare(
    `SELECT a.id, a.title, a.body_text as bodyText, a.archive_date as archiveDate,
      a.issue_no as issueNo, a.source_url as sourceUrl, a.published_at as publishedAt, a.review_status as reviewStatus,
      c.slug as categorySlug,
      COALESCE((SELECT json_group_array(json_object('id', i.id, 'url', '/api/v1/images/' || i.id, 'sha256', i.sha256, 'contentType', i.content_type))
        FROM (SELECT img.id,img.sha256,img.content_type FROM article_images ai JOIN published_images img ON img.id=ai.image_id
          WHERE ai.article_id=a.id ORDER BY ai.sort_order, img.id) i), '[]') as imagesJson
     FROM published_articles a LEFT JOIN categories c ON c.id=a.category_id
     WHERE a.archive_date=? ORDER BY a.id DESC`,
  ).bind(date).all();
  return { archive, articles: articles.results ?? [] };
}

export async function listChanges(env: Env, cursor: number, limit: number): Promise<unknown> {
  const result = await env.DB.prepare(
    `SELECT cursor, entity_type as entityType, entity_id as entityId, archive_date as archiveDate,
      operation, payload_json as payloadJson, created_at as createdAt
     FROM sync_changes WHERE cursor>? AND (
       entity_type <> 'article' OR operation <> 'upsert' OR EXISTS (
         SELECT 1 FROM published_articles a WHERE a.id=sync_changes.entity_id
       )
     ) ORDER BY cursor LIMIT ?`,
  ).bind(cursor, Math.min(limit, 500)).all();
  const nextCursor = result.results?.length ? (result.results[result.results.length - 1] as { cursor: number }).cursor : cursor;
  return { cursor, nextCursor, changes: result.results ?? [] };
}

export async function logAudit(env: Env, action: string, actor: string, targetType: string, targetId: string, detail: unknown): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO audit_logs(action, actor, target_type, target_id, detail_json, created_at) VALUES(?, ?, ?, ?, ?, ?)`,
  ).bind(action, actor, targetType, targetId, JSON.stringify(detail ?? {}), nowIso()).run();
}

