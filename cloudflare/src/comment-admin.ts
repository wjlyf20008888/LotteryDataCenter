import type { Env } from './domain';
import { nowIso, jsonResponse, errorResponse } from './domain';
import { syncJinniuComments, type CommentSyncResult } from './jinniu-comment-sync';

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
}

export interface ManualCommentSyncOptions {
  /** Number of persisted batches to drive in this invocation. */
  maxBatches?: number;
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
  commentCount: number;
}

export async function listCommentAdminColumns(env: Env): Promise<CommentAdminColumn[]> {
  const rows = await env.DB.prepare(`SELECT
      c.source_id AS sourceId,c.id AS columnId,s.source_key AS sourceKey,s.name AS sourceName,
      c.column_key AS columnKey,c.name AS columnName,c.list_url AS listUrl,
      COALESCE(st.status,'idle') AS status,st.last_success_at AS lastSuccessAt,
      st.next_run_at AS nextRunAt,COALESCE(st.backoff_seconds,0) AS backoffSeconds,
      st.last_error AS lastError,
      (SELECT r.run_id FROM comment_sync_runs r WHERE r.source_id=c.source_id AND r.column_id=c.id ORDER BY r.started_at DESC LIMIT 1) AS lastRunId,
      (SELECT r.status FROM comment_sync_runs r WHERE r.source_id=c.source_id AND r.column_id=c.id ORDER BY r.started_at DESC LIMIT 1) AS lastRunStatus,
      (SELECT r.started_at FROM comment_sync_runs r WHERE r.source_id=c.source_id AND r.column_id=c.id ORDER BY r.started_at DESC LIMIT 1) AS lastRunStartedAt,
      (SELECT r.finished_at FROM comment_sync_runs r WHERE r.source_id=c.source_id AND r.column_id=c.id ORDER BY r.started_at DESC LIMIT 1) AS lastRunFinishedAt,
      COALESCE((SELECT r.inserted_count FROM comment_sync_runs r WHERE r.source_id=c.source_id AND r.column_id=c.id ORDER BY r.started_at DESC LIMIT 1),0) AS lastRunInserted,
      COALESCE((SELECT r.updated_count FROM comment_sync_runs r WHERE r.source_id=c.source_id AND r.column_id=c.id ORDER BY r.started_at DESC LIMIT 1),0) AS lastRunUpdated,
      (SELECT COUNT(*) FROM collection_comments cc WHERE cc.source_id=c.source_id AND cc.column_id=c.id) AS commentCount
    FROM source_columns c
    JOIN sources s ON s.id=c.source_id
    LEFT JOIN comment_sync_state st ON st.source_id=c.source_id AND st.column_id=c.id
    WHERE c.column_key='多说评论' AND c.is_enabled=1 AND s.is_enabled=1 AND s.license_status='approved'
    ORDER BY s.id,c.id`).all<Record<string, unknown>>();
  return (rows.results ?? []).map((row) => ({
    sourceId: Number(row.sourceId), columnId: Number(row.columnId), sourceKey: String(row.sourceKey), sourceName: String(row.sourceName),
    columnKey: String(row.columnKey), columnName: String(row.columnName), listUrl: String(row.listUrl), status: String(row.status ?? 'idle'),
    lastSuccessAt: row.lastSuccessAt == null ? null : String(row.lastSuccessAt), nextRunAt: row.nextRunAt == null ? null : String(row.nextRunAt),
    backoffSeconds: Number(row.backoffSeconds ?? 0), lastError: row.lastError == null ? null : String(row.lastError),
    lastRunId: row.lastRunId == null ? null : String(row.lastRunId), lastRunStatus: row.lastRunStatus == null ? null : String(row.lastRunStatus),
    lastRunStartedAt: row.lastRunStartedAt == null ? null : String(row.lastRunStartedAt), lastRunFinishedAt: row.lastRunFinishedAt == null ? null : String(row.lastRunFinishedAt),
    lastRunInserted: Number(row.lastRunInserted ?? 0), lastRunUpdated: Number(row.lastRunUpdated ?? 0), commentCount: Number(row.commentCount ?? 0),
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
  const currentIssue = body.currentIssue === undefined || body.currentIssue === '' ? undefined : positiveInteger(body.currentIssue);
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
  const result = await runManualCommentSync(env, body, { maxBatches: 8 });
  return jsonResponse(result, result.status === 'failed' ? 502 : result.status === 'busy' ? 409 : 200);
}
