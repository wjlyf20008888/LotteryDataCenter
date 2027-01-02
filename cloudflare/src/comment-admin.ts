import type { Env } from './domain';
import { addDays, beijingDate, beijingDayUtcRange, nowIso, jsonResponse, errorResponse } from './domain';
import { enqueueVariantCleanup, retryVariantCleanup } from './image-variant-cleanup';
import { logAudit } from './db';
import { readCommentReconciliationStatus, reclassifyStoredComments, syncJinniuComments, type CommentReconciliationStatus, type CommentSyncResult } from './jinniu-comment-sync';
import { readEffectiveCurrentIssue } from './current-issue';
import { createD1UsageTracker, recordResourceUsage } from './resource-monitor';

export interface CommentListQuery {
  q: string;
  nickname: string;
  issueNo?: number;
  category: string;
  filterState: string;
  limit: number;
  offset: number;
  commentColumn: string;
  syncStatus?: string;
  syncRunId?: string;
  syncInserted?: number;
  syncUpdated?: number;
  syncDeduplicated?: number;
  syncContinuations?: number;
  syncError?: string;
  cursorReset?: boolean;
  cursorResetColumn?: string;
}

export interface ManualCommentSyncOptions {
  /** Number of persisted batches to drive in this invocation. */
  maxBatches?: number;
}

export interface CommentRetentionSettings {
  enabled: boolean;
  retentionDays: number;
}

export interface CommentCleanupResult {
  cleanupId: string;
  status: string;
  startDate: string;
  endDate: string;
  commentCount: number;
  imageCount: number;
  deletedCount: number;
  imageDeletedCount: number;
  imageFailedCount: number;
  error?: string;
}

function validDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export async function getCommentRetentionSettings(env: Env): Promise<CommentRetentionSettings> {
  const rows = await env.DB.prepare(`SELECT setting_key AS key,setting_value AS value FROM comment_retention_settings`).all<{ key: string; value: string }>();
  const map = new Map((rows.results ?? []).map((row) => [row.key, row.value]));
  const retentionDays = Math.max(1, Math.min(3650, Number(map.get('retention_days') ?? 4) || 4));
  return { enabled: map.get('enabled') === '1', retentionDays };
}

export async function setCommentRetentionSettings(env: Env, actor: string, settings: Partial<CommentRetentionSettings>): Promise<CommentRetentionSettings> {
  const current = await getCommentRetentionSettings(env);
  const next = {
    enabled: settings.enabled ?? current.enabled,
    retentionDays: Math.max(1, Math.min(3650, Math.floor(settings.retentionDays ?? current.retentionDays))),
  };
  const at = nowIso();
  await env.DB.batch([
    env.DB.prepare(`UPDATE comment_retention_settings SET setting_value=?,updated_at=?,updated_by=? WHERE setting_key='enabled'`).bind(next.enabled ? '1' : '0', at, actor),
    env.DB.prepare(`UPDATE comment_retention_settings SET setting_value=?,updated_at=?,updated_by=? WHERE setting_key='retention_days'`).bind(String(next.retentionDays), at, actor),
  ]);
  return next;
}

export async function getCommentCleanupRun(env: Env, cleanupId: string): Promise<CommentCleanupResult | undefined> {
  const row = await env.DB.prepare(`SELECT cleanup_id AS cleanupId,status,start_date AS startDate,end_date AS endDate,comment_count AS commentCount,image_count AS imageCount,deleted_count AS deletedCount,image_deleted_count AS imageDeletedCount,image_failed_count AS imageFailedCount,last_error AS error FROM comment_cleanup_runs WHERE cleanup_id=?`).bind(cleanupId).first<Record<string, unknown>>();
  if (!row) return undefined;
  return {
    cleanupId: String(row.cleanupId), status: String(row.status), startDate: String(row.startDate), endDate: String(row.endDate),
    commentCount: Number(row.commentCount ?? 0), imageCount: Number(row.imageCount ?? 0), deletedCount: Number(row.deletedCount ?? 0),
    imageDeletedCount: Number(row.imageDeletedCount ?? 0), imageFailedCount: Number(row.imageFailedCount ?? 0),
    ...(row.error ? { error: String(row.error) } : {}),
  };
}

async function previewCommentCleanupInternal(env: Env, startDate: string, endDate: string, actor: string, reason: string): Promise<CommentCleanupResult> {
  if (!validDate(startDate) || !validDate(endDate) || startDate > endDate) throw new Error('请选择有效的北京时间起止日期。');
  if (!reason.trim() || reason.length > 500) throw new Error('请填写清理原因。');
  const start = beijingDayUtcRange(startDate).start;
  const end = beijingDayUtcRange(endDate).end;
  const comments = await env.DB.prepare(`SELECT c.id FROM collection_comments c
    WHERE COALESCE(NULLIF(c.posted_at,''),c.created_at)>=? AND COALESCE(NULLIF(c.posted_at,''),c.created_at)<? ORDER BY c.id`).bind(start, end).all<{ id: number }>();
  const commentIds = (comments.results ?? []).map((row) => Number(row.id)).filter(Number.isSafeInteger);
  // D1 limits the number of bound parameters in one statement.  A single
  // cleanup preview can legitimately contain hundreds of comments, so do not
  // put every comment id into one IN (...) clause.  Keep the image set
  // de-duplicated because one image may be referenced by multiple comments.
  const imageById = new Map<number, { imageId: number; objectKey: string }>();
  for (const group of chunks(commentIds, 80)) {
    if (!group.length) continue;
    const images = await env.DB.prepare(`SELECT ci.image_id AS imageId,i.object_key AS objectKey
      FROM comment_images ci JOIN images i ON i.id=ci.image_id
      WHERE ci.comment_id IN (${group.map(() => '?').join(',')})`).bind(...group).all<{ imageId: number; objectKey: string }>();
    for (const row of images.results ?? []) {
      const imageId = Number(row.imageId);
      if (Number.isSafeInteger(imageId) && row.objectKey && !imageById.has(imageId)) imageById.set(imageId, { imageId, objectKey: row.objectKey });
    }
  }
  const imageRows = [...imageById.values()];
  const cleanupId = crypto.randomUUID();
  const at = nowIso();
  await env.DB.prepare(`INSERT INTO comment_cleanup_runs(cleanup_id,start_date,end_date,reason,actor,status,comment_count,image_count,created_at)
    VALUES(?,?,?,?,?,'preview',?,?,?)`).bind(cleanupId, startDate, endDate, reason.trim(), actor, commentIds.length, imageRows.length, at).run();
  for (const group of chunks(commentIds, 80)) {
    if (!group.length) continue;
    await env.DB.batch(group.map((commentId) => env.DB.prepare(`INSERT OR IGNORE INTO comment_cleanup_comments(cleanup_id,comment_id,status) VALUES(?,?,?)`).bind(cleanupId, commentId, 'pending')));
  }
  for (const group of chunks(imageRows, 80)) {
    if (!group.length) continue;
    await env.DB.batch(group.map((row) => env.DB.prepare(`INSERT OR IGNORE INTO comment_cleanup_images(cleanup_id,image_id,object_key,status) VALUES(?,?,?,'pending')`).bind(cleanupId, Number(row.imageId), row.objectKey)));
  }
  return { cleanupId, status: 'preview', startDate, endDate, commentCount: commentIds.length, imageCount: imageRows.length, deletedCount: 0, imageDeletedCount: 0, imageFailedCount: 0 };
}

export async function previewCommentCleanup(env: Env, startDate: string, endDate: string, actor: string, reason: string): Promise<CommentCleanupResult> {
  const startedAt = nowIso();
  const tracker = createD1UsageTracker(env.DB);
  let status = 'completed';
  try {
    return await previewCommentCleanupInternal({ ...env, DB: tracker.db }, startDate, endDate, actor, reason);
  } catch (error) {
    status = 'failed';
    throw error;
  } finally {
    await recordResourceUsage(env, 'comments.cleanup.preview', tracker.results, startedAt, status, { startDate, endDate, queryCalls: tracker.calls });
  }
}

function chunks<T>(items: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) result.push(items.slice(index, index + size));
  return result;
}

async function executeCommentCleanupInternal(env: Env, cleanupId: string, actor: string): Promise<CommentCleanupResult> {
  const task = await getCommentCleanupRun(env, cleanupId);
  if (!task) throw new Error('评论清理预览不存在。');
  if (!['preview', 'partial', 'failed'].includes(task.status)) return task;
  await env.DB.prepare(`UPDATE comment_cleanup_runs SET status='running',actor=?,started_at=?,last_error=NULL WHERE cleanup_id=?`).bind(actor, nowIso(), cleanupId).run();
  const ids = await env.DB.prepare(`SELECT comment_id AS id FROM comment_cleanup_comments WHERE cleanup_id=? AND status='pending' ORDER BY comment_id`).bind(cleanupId).all<{ id: number }>();
  const commentIds = (ids.results ?? []).map((row) => Number(row.id)).filter(Number.isSafeInteger);
  for (const group of chunks(commentIds, 80)) {
    if (!group.length) continue;
    await env.DB.batch([
      env.DB.prepare(`DELETE FROM collection_comments WHERE id IN (${group.map(() => '?').join(',')})`).bind(...group),
      env.DB.prepare(`UPDATE comment_cleanup_comments SET status='deleted' WHERE cleanup_id=? AND comment_id IN (${group.map(() => '?').join(',')})`).bind(cleanupId, ...group),
    ]);
  }
  let imageDeletedCount = 0;
  let imageFailedCount = 0;
  let lastError: string | undefined;
  const imageRows = await env.DB.prepare(`SELECT image_id AS imageId,object_key AS objectKey FROM comment_cleanup_images WHERE cleanup_id=? AND status IN ('pending','failed') ORDER BY image_id`).bind(cleanupId).all<{ imageId: number; objectKey: string }>();
  for (const row of imageRows.results ?? []) {
    const imageId = Number(row.imageId);
    const objectKey = String(row.objectKey);
    const referenced = await env.DB.prepare(`SELECT 1 FROM article_images WHERE image_id=? UNION ALL SELECT 1 FROM comment_images WHERE image_id=? LIMIT 1`).bind(imageId, imageId).first();
    if (referenced) {
      await env.DB.prepare(`UPDATE comment_cleanup_images SET status='protected',last_error=NULL WHERE cleanup_id=? AND image_id=?`).bind(cleanupId, imageId).run();
      continue;
    }
    const image = await env.DB.prepare(`SELECT id,sha256,object_key AS objectKey FROM images WHERE id=? AND is_deleted=0`).bind(imageId).first<{ id: number; sha256:string; objectKey:string }>();
    if (!image) {
      await env.DB.prepare(`UPDATE comment_cleanup_images SET status='deleted',last_error=NULL WHERE cleanup_id=? AND image_id=?`).bind(cleanupId, imageId).run();
      continue;
    }
    try {
      if(image.objectKey===objectKey)await enqueueVariantCleanup(env,[image]);
      await env.IMAGES_BUCKET.delete(objectKey);
      await env.DB.prepare('DELETE FROM images WHERE id=?').bind(imageId).run();
      await env.DB.prepare(`UPDATE comment_cleanup_images SET status='deleted',last_error=NULL WHERE cleanup_id=? AND image_id=?`).bind(cleanupId, imageId).run();
      imageDeletedCount += 1;
    } catch (error) {
      imageFailedCount += 1;
      lastError = error instanceof Error ? error.message : String(error);
      await env.DB.prepare(`UPDATE comment_cleanup_images SET status='failed',last_error=? WHERE cleanup_id=? AND image_id=?`).bind(lastError, cleanupId, imageId).run();
    }
  }
  await retryVariantCleanup(env,100).catch(()=>console.warn('variant cleanup retry deferred'));
  const deletedCountRow = await env.DB.prepare(`SELECT COUNT(*) AS count FROM comment_cleanup_comments WHERE cleanup_id=? AND status='deleted'`).bind(cleanupId).first<{ count: number }>();
  const failedCountRow = await env.DB.prepare(`SELECT COUNT(*) AS count FROM comment_cleanup_images WHERE cleanup_id=? AND status='failed'`).bind(cleanupId).first<{ count: number }>();
  const imageDeletedRow = await env.DB.prepare(`SELECT COUNT(*) AS count FROM comment_cleanup_images WHERE cleanup_id=? AND status='deleted'`).bind(cleanupId).first<{ count: number }>();
  imageDeletedCount = Number(imageDeletedRow?.count ?? 0);
  imageFailedCount = Number(failedCountRow?.count ?? 0);
  const status = imageFailedCount ? 'partial' : 'completed';
  await env.DB.prepare(`UPDATE comment_cleanup_runs SET status=?,deleted_count=?,image_deleted_count=?,image_failed_count=?,finished_at=?,last_error=? WHERE cleanup_id=?`).bind(status, Number(deletedCountRow?.count ?? 0), imageDeletedCount, imageFailedCount, nowIso(), lastError ?? null, cleanupId).run();
  const result = await getCommentCleanupRun(env, cleanupId);
  if (!result) throw new Error('评论清理结果丢失。');
  return result;
}

export async function executeCommentCleanup(env: Env, cleanupId: string, actor: string): Promise<CommentCleanupResult> {
  const startedAt = nowIso();
  const tracker = createD1UsageTracker(env.DB);
  let status = 'completed';
  try {
    return await executeCommentCleanupInternal({ ...env, DB: tracker.db }, cleanupId, actor);
  } catch (error) {
    status = 'failed';
    throw error;
  } finally {
    await recordResourceUsage(env, 'comments.cleanup.execute', tracker.results, startedAt, status, { cleanupId, queryCalls: tracker.calls });
  }
}

export async function cleanupExpiredComments(env: Env, now = new Date()): Promise<CommentCleanupResult | undefined> {
  const settings = await getCommentRetentionSettings(env);
  if (!settings.enabled) return undefined;
  const today = beijingDate(now);
  const cutoff = addDays(today, -(settings.retentionDays - 1));
  const preview = await previewCommentCleanup(env, '1970-01-01', addDays(cutoff, -1), 'scheduler', `自动保留${settings.retentionDays}天清理`);
  return executeCommentCleanup(env, preview.cleanupId, 'scheduler');
}

export function parseCommentListQuery(params: URLSearchParams): CommentListQuery {
  const integer = (name: string): number | undefined => {
    const raw = params.get(name);
    if (!raw || !/^\d+$/.test(raw)) return undefined;
    const value = Number(raw);
    return Number.isSafeInteger(value) ? value : undefined;
  };
  return {
    q: (params.get('q') ?? '').trim().slice(0, 100),
    nickname: (params.get('nickname') ?? '').trim().slice(0, 80),
    issueNo: integer('issueNo'),
    category: (params.get('category') ?? '').trim().slice(0, 40),
    filterState: (params.get('filterState') ?? '').trim().slice(0, 20),
    limit: Math.max(1, Math.min(100, integer('limit') ?? 50)),
    offset: Math.max(0, integer('offset') ?? 0),
    commentColumn: (params.get('commentColumn') ?? '').trim().slice(0, 80),
    syncStatus: (params.get('sync') ?? '').trim().slice(0, 20) || undefined,
    syncRunId: (params.get('runId') ?? '').trim().slice(0, 80) || undefined,
    syncInserted: integer('inserted'),
    syncUpdated: integer('updated'),
    syncDeduplicated: integer('deduplicated'),
    syncContinuations: integer('continuations'),
    syncError: (params.get('error') ?? '').trim().slice(0, 200) || undefined,
    cursorReset: params.get('cursorReset') === '1',
    cursorResetColumn: (params.get('cursorResetColumn') ?? '').trim().slice(0, 80) || undefined,
  };
}

export interface CommentAdminColumn {
  sourceId: number;
  columnId: number;
  sourceKey: string;
  sourceName: string;
  columnKey: string;
  columnName: string;
  listUrl: string;
  status: string;
  lastSuccessAt: string | null;
  nextRunAt: string | null;
  backoffSeconds: number;
  lastError: string | null;
  lastRunId: string | null;
  lastRunStatus: string | null;
  lastRunStartedAt: string | null;
  lastRunFinishedAt: string | null;
  lastRunInserted: number;
  lastRunUpdated: number;
  lastRunPagesScanned: number;
  lastRunDiscovered: number;
  lastRunUsage: { rowsRead: number; rowsWritten: number; queries: number } | null;
  stateUpdatedAt: string | null;
  cursorKey: string | null;
  reconciliation: CommentReconciliationStatus | null;
  commentCount: number;
}

export async function listCommentAdminColumns(env: Env): Promise<CommentAdminColumn[]> {
  const rows = await env.DB.prepare(`WITH latest_runs AS (
      SELECT r.*,ROW_NUMBER() OVER (PARTITION BY r.source_id,r.column_id ORDER BY r.started_at DESC) AS rowNumber
      FROM comment_sync_runs r
    ), comment_counts AS (
      SELECT source_id,column_id,COUNT(*) AS commentCount
      FROM collection_comments GROUP BY source_id,column_id
    ) SELECT
      c.source_id AS sourceId,c.id AS columnId,s.source_key AS sourceKey,s.name AS sourceName,
      c.column_key AS columnKey,c.name AS columnName,c.list_url AS listUrl,
      COALESCE(st.status,'idle') AS status,st.last_success_at AS lastSuccessAt,
      st.next_run_at AS nextRunAt,COALESCE(st.backoff_seconds,0) AS backoffSeconds,
      st.last_error AS lastError,st.updated_at AS stateUpdatedAt,st.cursor_json AS cursorJson,
      lr.run_id AS lastRunId,lr.status AS lastRunStatus,lr.started_at AS lastRunStartedAt,lr.finished_at AS lastRunFinishedAt,
      COALESCE(lr.inserted_count,0) AS lastRunInserted,COALESCE(lr.updated_count,0) AS lastRunUpdated,
      COALESCE(lr.pages_scanned,0) AS lastRunPagesScanned,COALESCE(lr.discovered_count,0) AS lastRunDiscovered,
      (SELECT CASE WHEN COUNT(*)=0 THEN NULL ELSE json_object('rowsRead',SUM(u.rows_read),'rowsWritten',SUM(u.rows_written),'queries',SUM(u.query_count)) END
       FROM resource_usage_events u WHERE u.started_at>=lr.started_at AND u.started_at<=lr.finished_at
       AND u.operation IN ('comments.runner.claim','comments.runner.commit','comments.runner.fail') AND json_extract(u.detail_json,'$.runId')=lr.run_id) AS lastRunUsage,
      COALESCE(cc.commentCount,0) AS commentCount
    FROM source_columns c
    JOIN sources s ON s.id=c.source_id
    LEFT JOIN comment_sync_state st ON st.source_id=c.source_id AND st.column_id=c.id
    LEFT JOIN latest_runs lr ON lr.source_id=c.source_id AND lr.column_id=c.id AND lr.rowNumber=1
    LEFT JOIN comment_counts cc ON cc.source_id=c.source_id AND cc.column_id=c.id
    WHERE c.column_key='多说评论' AND c.is_enabled=1 AND s.is_enabled=1 AND s.license_status='approved'
    ORDER BY s.id,c.id`).all<Record<string, unknown>>();
  return (rows.results ?? []).map((row) => ({
    sourceId: Number(row.sourceId), columnId: Number(row.columnId), sourceKey: String(row.sourceKey), sourceName: String(row.sourceName),
    columnKey: String(row.columnKey), columnName: String(row.columnName), listUrl: String(row.listUrl), status: String(row.status ?? 'idle'),
    lastSuccessAt: row.lastSuccessAt == null ? null : String(row.lastSuccessAt), nextRunAt: row.nextRunAt == null ? null : String(row.nextRunAt),
    backoffSeconds: Number(row.backoffSeconds ?? 0), lastError: row.lastError == null ? null : String(row.lastError),
    lastRunId: row.lastRunId == null ? null : String(row.lastRunId), lastRunStatus: row.lastRunStatus == null ? null : String(row.lastRunStatus),
    lastRunStartedAt: row.lastRunStartedAt == null ? null : String(row.lastRunStartedAt), lastRunFinishedAt: row.lastRunFinishedAt == null ? null : String(row.lastRunFinishedAt),
    lastRunInserted: Number(row.lastRunInserted ?? 0), lastRunUpdated: Number(row.lastRunUpdated ?? 0),
    lastRunPagesScanned: Number(row.lastRunPagesScanned ?? 0), lastRunDiscovered: Number(row.lastRunDiscovered ?? 0),
    lastRunUsage: (() => { try { const value = JSON.parse(String(row.lastRunUsage ?? 'null')) as CommentAdminColumn['lastRunUsage']; return value; } catch { return null; } })(),
    stateUpdatedAt: row.stateUpdatedAt == null ? null : String(row.stateUpdatedAt),
    cursorKey: (() => { try { const value = JSON.parse(String(row.cursorJson ?? '{}')) as { lastCommentKey?: unknown }; return typeof value.lastCommentKey === 'string' ? value.lastCommentKey : null; } catch { return null; } })(),
    reconciliation: readCommentReconciliationStatus(row.cursorJson),
    commentCount: Number(row.commentCount ?? 0),
  }));
}

function positiveInteger(value: unknown): number | undefined {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : undefined;
}

function selectedCommentIds(body: Record<string, unknown>): { sourceId: number; columnId: number } | null {
  const selected = typeof body.commentColumn === 'string' ? body.commentColumn.trim().match(/^(\d+):(\d+)$/) : null;
  const sourceId = selected ? positiveInteger(selected[1]) : positiveInteger(body.sourceId);
  const columnId = selected ? positiveInteger(selected[2]) : positiveInteger(body.columnId);
  return sourceId && columnId ? { sourceId, columnId } : null;
}

async function resolveCommentColumn(env: Env, body: Record<string, unknown>): Promise<{ sourceId: number; columnId: number } | null> {
  const ids = selectedCommentIds(body);
  if (!ids) return null;
  const row = await env.DB.prepare(`SELECT c.id FROM source_columns c JOIN sources s ON s.id=c.source_id
    WHERE c.id=? AND c.source_id=? AND c.column_key='多说评论' AND c.is_enabled=1 AND s.is_enabled=1 AND s.license_status='approved'`)
    .bind(ids.columnId, ids.sourceId).first<{ id: number }>();
  return row ? ids : null;
}

export async function resetCommentSyncCursor(env: Env, body: Record<string, unknown>, actor: string): Promise<{ sourceId: number; columnId: number }> {
  const ids = await resolveCommentColumn(env, body);
  if (!ids) throw new Error('来源与评论栏目不匹配。');
  const current = await env.DB.prepare('SELECT status FROM comment_sync_state WHERE source_id=? AND column_id=?').bind(ids.sourceId, ids.columnId).first<{ status: string }>();
  if (current?.status === 'running') throw new Error('当前评论栏目正在采集，不能重置游标。');
  const at = nowIso();
  await env.DB.prepare(`INSERT INTO comment_sync_state(source_id,column_id,cursor_json,status,last_success_at,next_run_at,backoff_seconds,last_error,updated_at)
    VALUES(?,?,?,'idle',NULL,NULL,0,NULL,?)
    ON CONFLICT(source_id,column_id) DO UPDATE SET cursor_json='{}',status='idle',last_success_at=NULL,next_run_at=NULL,backoff_seconds=0,last_error=NULL,updated_at=excluded.updated_at`)
    .bind(ids.sourceId, ids.columnId, '{}', at).run();
  await logAudit(env, 'comment_sync_cursor_reset', actor, 'comment_column', `${ids.sourceId}:${ids.columnId}`, { reason: 'manual_test_recollect' });
  return ids;
}

export async function listAdminComments(env: Env, query: CommentListQuery): Promise<{ items: Array<Record<string, unknown>>; total: number; limit: number; offset: number }> {
  const where: string[] = ['1=1'];
  const binds: Array<string | number> = [];
  if (query.q) { where.push('(c.author LIKE ? OR c.body_text LIKE ?)'); binds.push(`%${query.q}%`, `%${query.q}%`); }
  if (query.nickname) { where.push('c.author=?'); binds.push(query.nickname); }
  if (query.issueNo !== undefined) { where.push('c.issue_no=?'); binds.push(query.issueNo); }
  if (query.category) { where.push('c.category=?'); binds.push(query.category); }
  if (query.filterState) { where.push('c.filter_state=?'); binds.push(query.filterState); }
  const condition = where.join(' AND ');
  const total = await env.DB.prepare(`SELECT COUNT(*) AS count FROM collection_comments c WHERE ${condition}`).bind(...binds).first<{ count: number }>();
  const rows = await env.DB.prepare(`SELECT c.id,c.author,c.posted_at AS postedAt,c.body_text AS bodyText,c.issue_no AS issueNo,c.category,c.filter_state AS filterState,c.filter_reason AS filterReason,c.source_url AS sourceUrl,c.updated_at AS updatedAt,s.name AS sourceName,sc.name AS columnName
    FROM collection_comments c JOIN sources s ON s.id=c.source_id JOIN source_columns sc ON sc.id=c.column_id
    WHERE ${condition} ORDER BY c.posted_at DESC,c.id DESC LIMIT ? OFFSET ?`).bind(...binds, query.limit, query.offset).all<Record<string, unknown>>();
  return { items: rows.results ?? [], total: Number(total?.count ?? 0), limit: query.limit, offset: query.offset };
}

export async function updateCommentRules(env: Env, body: Record<string, unknown>): Promise<Response> {
  const ids = await resolveCommentColumn(env, body);
  if (!ids) return errorResponse('来源与评论栏目不匹配。', 404);
  const { sourceId, columnId } = ids;
  const rules = body.rules;
  if (!rules || typeof rules !== 'object' || Array.isArray(rules)) return errorResponse('rules 必须是对象。');
  const rulesJson = JSON.stringify(rules);
  if (rulesJson.length > 16000) return errorResponse('筛选规则过大。');
  const now = nowIso();
  await env.DB.prepare(`INSERT INTO comment_filter_rules(source_id,column_id,rules_json,updated_at) VALUES(?,?,?,?)
    ON CONFLICT(source_id,column_id) DO UPDATE SET rules_json=excluded.rules_json,rules_version=comment_filter_rules.rules_version+1,updated_at=excluded.updated_at`).bind(sourceId, columnId, rulesJson, now).run();
  return jsonResponse({ ok: true, sourceId, columnId });
}

export async function runManualCommentSync(env: Env, body: Record<string, unknown>, options: ManualCommentSyncOptions = {}): Promise<CommentSyncResult> {
  const ids = await resolveCommentColumn(env, body);
  if (!ids) return { status: 'failed', pagesScanned: 0, discovered: 0, inserted: 0, updated: 0, deduplicated: 0, error: 'source_or_column_missing' };
  const currentIssue = body.currentIssue === undefined || body.currentIssue === ''
    ? await readEffectiveCurrentIssue(env)
    : positiveInteger(body.currentIssue);
  if (currentIssue === undefined) return { status: 'failed', pagesScanned: 0, discovered: 0, inserted: 0, updated: 0, deduplicated: 0, error: 'current_issue_unavailable' };
  await reclassifyStoredComments(env, currentIssue);
  const maxBatches = Math.max(1, Math.min(32, Math.floor(options.maxBatches ?? 1)));
  let pagesScanned = 0;
  let discovered = 0;
  let inserted = 0;
  let updated = 0;
  let deduplicated = 0;
  let visibleTotal: number | undefined;
  let runId: string | undefined;
  let lastError: string | undefined;
  let status: CommentSyncResult['status'] = 'partial';
  let continuations = 0;
  for (let batch = 0; batch < maxBatches; batch += 1) {
    const result = await syncJinniuComments(env, ids.sourceId, ids.columnId, {
      currentIssue,
      trigger: 'manual',
      maxPages: 4,
      maxComments: 50,
    });
    pagesScanned += result.pagesScanned;
    discovered += result.discovered;
    inserted += result.inserted;
    updated += result.updated;
    deduplicated += result.deduplicated;
    visibleTotal = result.visibleTotal ?? visibleTotal;
    runId = result.runId ?? runId;
    status = result.status;
    lastError = result.error;
    if (result.status !== 'partial') break;
    if (result.error && !['comment_page_budget_exceeded', 'comment_batch_budget_exceeded', 'comment_sync_time_budget_exceeded'].includes(result.error)) break;
    continuations += 1;
  }
  if (status === 'partial' && maxBatches > 1 && continuations >= maxBatches) lastError = 'manual_continuation_limit';
  return { status, runId, pagesScanned, discovered, inserted, updated, deduplicated, visibleTotal, continuations, ...(lastError ? { error: lastError } : {}) };
}

export async function triggerCommentSync(env: Env, body: Record<string, unknown>): Promise<Response> {
  // Keep each authenticated API request short. The admin page drives the
  // persisted cursor one batch at a time, so a Worker interruption cannot
  // leave a long waitUntil chain looking like a permanently running sync.
  const result = await runManualCommentSync(env, body, { maxBatches: 1 });
  return jsonResponse(result, result.status === 'failed' ? 502 : result.status === 'busy' ? 409 : 200);
}
