import { beijingDayUtcRange, type Env } from './domain';
import type { CollectionDateOption } from './article-admin';

export interface ImageListQuery {
  q: string;
  sourceId?: number;
  columnId?: number;
  issueNo?: number;
  collectionDate?: string;
  allDates?: boolean;
  collectedFrom?: string;
  collectedTo?: string;
  offset: number;
  limit: number;
}

export interface AdminImageListItem {
  id: number;
  sha256: string;
  objectKey: string;
  contentType: string;
  byteSize: number;
  width: number | null;
  height: number | null;
  sourceUrl: string | null;
  createdAt: string;
  articleCount: number;
  articleTitle: string | null;
  sourceName: string | null;
  columnName: string | null;
  issueNo: number | null;
  url: string;
}

export interface AdminImageListResult {
  items: AdminImageListItem[];
  total: number;
  offset: number;
  limit: number;
}

function committedColumnIdFor(alias: string): string {
  return `COALESCE(${alias}.source_column_id,(SELECT c_l.column_id FROM collector_ingest_ledger c_l
    WHERE c_l.source_id=${alias}.source_id AND c_l.source_article_id=${alias}.source_article_id AND c_l.status='committed'
    ORDER BY c_l.updated_at DESC LIMIT 1))`;
}

function integer(value: string | null, fallback: number, max: number): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? Math.min(parsed, max) : fallback;
}

export function parseImageListQuery(search: URLSearchParams): ImageListQuery {
  const sourceId = integer(search.get('sourceId'), 0, Number.MAX_SAFE_INTEGER);
  const columnId = integer(search.get('columnId'), 0, Number.MAX_SAFE_INTEGER);
  const issueNo = integer(search.get('issueNo'), 0, 9999);
  return {
    q: (search.get('q') ?? '').trim().slice(0, 120),
    sourceId: sourceId > 0 ? sourceId : undefined,
    columnId: columnId > 0 ? columnId : undefined,
    issueNo: issueNo > 0 ? issueNo : undefined,
    collectionDate: dateFilter(search.get('collectionDate')),
    allDates: search.get('allDates') === '1',
    collectedFrom: dateFilter(search.get('collectedFrom')),
    collectedTo: dateFilter(search.get('collectedTo')),
    offset: integer(search.get('offset'), 0, 1_000_000),
    limit: Math.max(1, Math.min(50, integer(search.get('limit'), 20, 50) || 20)),
  };
}

function dateFilter(value: string | null): string | undefined {
  return value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : undefined;
}

function where(query: ImageListQuery, includeCollectionDate = true): { sql: string; params: Array<string | number> } {
  const conditions = ['i.is_deleted=0'];
  const params: Array<string | number> = [];
  if (query.q) {
    const value = `%${query.q}%`;
    conditions.push('(i.sha256 LIKE ? OR i.object_key LIKE ? OR i.source_url LIKE ? OR EXISTS (SELECT 1 FROM article_images q_ai JOIN articles q_a ON q_a.id=q_ai.article_id WHERE q_ai.image_id=i.id AND q_a.title LIKE ?))');
    params.push(value, value, value, value);
  }
  if (query.sourceId !== undefined) {
    conditions.push('EXISTS (SELECT 1 FROM article_images f_ai JOIN articles f_a ON f_a.id=f_ai.article_id WHERE f_ai.image_id=i.id AND f_a.source_id=?)');
    params.push(query.sourceId);
  }
  if (query.columnId !== undefined) {
    conditions.push(`EXISTS (SELECT 1 FROM article_images c_ai JOIN articles c_a ON c_a.id=c_ai.article_id
      WHERE c_ai.image_id=i.id AND ${committedColumnIdFor('c_a')}=?)`);
    params.push(query.columnId);
  }
  if (query.issueNo !== undefined) {
    conditions.push('EXISTS (SELECT 1 FROM article_images n_ai JOIN articles n_a ON n_a.id=n_ai.article_id WHERE n_ai.image_id=i.id AND n_a.issue_no=?)');
    params.push(query.issueNo);
  }
  if (includeCollectionDate && query.collectionDate) {
    const range = beijingDayUtcRange(query.collectionDate);
    conditions.push(`EXISTS (SELECT 1 FROM article_images d_ai JOIN articles d_a ON d_a.id=d_ai.article_id
      WHERE d_ai.image_id=i.id AND d_a.is_deleted=0 AND d_a.collected_at>=? AND d_a.collected_at<?)`);
    params.push(range.start, range.end);
  }
  if (query.collectedFrom) {
    const range = beijingDayUtcRange(query.collectedFrom);
    conditions.push(`EXISTS (SELECT 1 FROM article_images f_ai JOIN articles f_a ON f_a.id=f_ai.article_id
      WHERE f_ai.image_id=i.id AND f_a.is_deleted=0 AND f_a.collected_at>=?)`);
    params.push(range.start);
  }
  if (query.collectedTo) {
    const range = beijingDayUtcRange(query.collectedTo);
    conditions.push(`EXISTS (SELECT 1 FROM article_images t_ai JOIN articles t_a ON t_a.id=t_ai.article_id
      WHERE t_ai.image_id=i.id AND t_a.is_deleted=0 AND t_a.collected_at<?)`);
    params.push(range.end);
  }
  return { sql: conditions.join(' AND '), params };
}

const projection = `i.id,i.sha256,i.object_key AS objectKey,i.content_type AS contentType,i.byte_size AS byteSize,
  i.width,i.height,i.source_url AS sourceUrl,i.created_at AS createdAt,
  (SELECT COUNT(*) FROM article_images c_ai JOIN articles c_a ON c_a.id=c_ai.article_id WHERE c_ai.image_id=i.id AND c_a.is_deleted=0) AS articleCount,
  (SELECT c_a.title FROM article_images c_ai JOIN articles c_a ON c_a.id=c_ai.article_id WHERE c_ai.image_id=i.id AND c_a.is_deleted=0 ORDER BY c_a.collected_at DESC,c_a.id DESC LIMIT 1) AS articleTitle,
  (SELECT s.name FROM article_images s_ai JOIN articles s_a ON s_a.id=s_ai.article_id JOIN sources s ON s.id=s_a.source_id WHERE s_ai.image_id=i.id AND s_a.is_deleted=0 ORDER BY s_a.id DESC LIMIT 1) AS sourceName,
  (SELECT sc.name FROM article_images d_ai JOIN articles d_a ON d_a.id=d_ai.article_id
    JOIN source_columns sc ON sc.id=${committedColumnIdFor('d_a')}
    WHERE d_ai.image_id=i.id ORDER BY d_a.id DESC LIMIT 1) AS columnName,
  (SELECT i_a.issue_no FROM article_images i_ai JOIN articles i_a ON i_a.id=i_ai.article_id WHERE i_ai.image_id=i.id AND i_a.is_deleted=0 ORDER BY i_a.id DESC LIMIT 1) AS issueNo`;

export async function listAdminImages(env: Env, query: ImageListQuery): Promise<AdminImageListResult> {
  const filter = where(query);
  const count = await env.DB.prepare(`SELECT COUNT(*) AS count FROM images i WHERE ${filter.sql}`).bind(...filter.params).first<{ count: number }>();
  const rows = await env.DB.prepare(`SELECT ${projection} FROM images i WHERE ${filter.sql} ORDER BY i.created_at DESC,i.id DESC LIMIT ? OFFSET ?`)
    .bind(...filter.params, query.limit, query.offset).all<Record<string, unknown>>();
  return {
    total: Number(count?.count ?? 0), offset: query.offset, limit: query.limit,
    items: (rows.results ?? []).map((row) => ({
      id: Number(row.id), sha256: String(row.sha256), objectKey: String(row.objectKey), contentType: String(row.contentType), byteSize: Number(row.byteSize),
      width: row.width == null ? null : Number(row.width), height: row.height == null ? null : Number(row.height), sourceUrl: row.sourceUrl == null ? null : String(row.sourceUrl),
      createdAt: String(row.createdAt), articleCount: Number(row.articleCount ?? 0), articleTitle: row.articleTitle == null ? null : String(row.articleTitle),
      sourceName: row.sourceName == null ? null : String(row.sourceName), columnName: row.columnName == null ? null : String(row.columnName), issueNo: row.issueNo == null ? null : Number(row.issueNo),
      url: `/api/admin/images/${Number(row.id)}/content`,
    })),
  };
}

export async function listImageCollectionDates(env: Env, query: ImageListQuery): Promise<CollectionDateOption[]> {
  const filter = where(query, false);
  const rows = await env.DB.prepare(`SELECT substr(datetime(a.collected_at,'+8 hours'),1,10) AS date,COUNT(DISTINCT i.id) AS count
    FROM images i JOIN article_images ai ON ai.image_id=i.id JOIN articles a ON a.id=ai.article_id
    WHERE ${filter.sql} AND a.is_deleted=0
    GROUP BY substr(datetime(a.collected_at,'+8 hours'),1,10)
    ORDER BY date DESC`).bind(...filter.params).all<Record<string, unknown>>();
  return (rows.results ?? []).map((row) => ({ date: String(row.date), count: Number(row.count ?? 0) }));
}

export async function getAdminImage(env: Env, id: number): Promise<AdminImageListItem | null> {
  const result = await listAdminImages(env, { q: '', offset: 0, limit: 1 });
  return result.items.find((item) => item.id === id) ?? null;
}

export async function getAdminImageObject(env: Env, id: number): Promise<{ objectKey: string; contentType: string } | null> {
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  return env.DB.prepare('SELECT object_key AS objectKey,content_type AS contentType FROM images WHERE id=? AND is_deleted=0').bind(id).first<{ objectKey: string; contentType: string }>();
}
