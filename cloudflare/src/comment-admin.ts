import type { Env } from './domain';
import { nowIso, jsonResponse, errorResponse } from './domain';
import { syncJinniuComments } from './jinniu-comment-sync';

export interface CommentListQuery {
  q: string;
  nickname: string;
  issueNo?: number;
  category: string;
  filterState: string;
  limit: number;
  offset: number;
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
  };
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
  const sourceId = Number(body.sourceId); const columnId = Number(body.columnId);
  if (!Number.isSafeInteger(sourceId) || !Number.isSafeInteger(columnId)) return errorResponse('sourceId 和 columnId 无效。');
  const column = await env.DB.prepare(`SELECT c.id FROM source_columns c JOIN sources s ON s.id=c.source_id
    WHERE c.id=? AND c.source_id=? AND c.column_key='多说评论'`).bind(columnId, sourceId).first<{ id: number }>();
  if (!column) return errorResponse('来源与评论栏目不匹配。', 404);
  const rules = body.rules;
  if (!rules || typeof rules !== 'object' || Array.isArray(rules)) return errorResponse('rules 必须是对象。');
  const rulesJson = JSON.stringify(rules);
  if (rulesJson.length > 16000) return errorResponse('筛选规则过大。');
  const now = nowIso();
  await env.DB.prepare(`INSERT INTO comment_filter_rules(source_id,column_id,rules_json,updated_at) VALUES(?,?,?,?)
    ON CONFLICT(source_id,column_id) DO UPDATE SET rules_json=excluded.rules_json,rules_version=comment_filter_rules.rules_version+1,updated_at=excluded.updated_at`).bind(sourceId, columnId, rulesJson, now).run();
  return jsonResponse({ ok: true, sourceId, columnId });
}

export async function triggerCommentSync(env: Env, body: Record<string, unknown>): Promise<Response> {
  const sourceId = Number(body.sourceId); const columnId = Number(body.columnId);
  if (!Number.isSafeInteger(sourceId) || !Number.isSafeInteger(columnId)) return errorResponse('sourceId 和 columnId 无效。');
  const result = await syncJinniuComments(env, sourceId, columnId, { currentIssue: body.currentIssue === undefined ? undefined : Number(body.currentIssue) });
  return jsonResponse(result, result.status === 'failed' ? 502 : result.status === 'busy' ? 409 : 200);
}
