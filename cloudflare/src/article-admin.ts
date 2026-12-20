import { beijingDayUtcRange, type Env } from './domain';

export interface ArticleListQuery {
  q: string;
  channel?: string;
  sourceId?: number;
  columnId?: number;
  collectionDate?: string;
  allDates?: boolean;
  collectedFrom?: string;
  collectedTo?: string;
  offset: number;
  limit: number;
}

export interface CollectionDateOption {
  date: string;
  count: number;
}

export interface ArticleFilterOptions {
  sources: Array<{ id: number; name: string; sourceKey: string }>;
  columns: Array<{ id: number; name: string; sourceId: number; sourceName: string; columnKey: string; isEnabled?: boolean }>;
}

export interface AdminArticleListItem {
  id: number;
  title: string;
  sourceName: string;
  sourceKey: string;
  columnName: string | null;
  columnKey: string | null;
  publishedAt: string | null;
  collectedAt: string;
  reviewStatus: string;
  imageCount: number;
  hasImages: boolean;
}

export interface AdminArticleListResult {
  items: AdminArticleListItem[];
  total: number;
  offset: number;
  limit: number;
}

export interface AdminArticleImage {
  imageId: number;
  sha256: string;
  objectKey: string;
  contentType: string;
  byteSize: number;
  sortOrder: number;
  url: string;
}

export interface AdminArticleDetail extends AdminArticleListItem {
  bodyHtml: string;
  bodyText: string;
  sourceUrl: string;
  sourceArticleId: string;
  sourceId: number;
  columnId: number | null;
  categoryName: string | null;
  archiveDate: string | null;
  issueNo: number | null;
  images: AdminArticleImage[];
}

export interface AdminArticleImageObject {
  objectKey: string;
  contentType: string;
}

const listProjection = `
  a.id,
  a.title,
  s.name AS sourceName,
  s.source_key AS sourceKey,
  sc.name AS columnName,
  sc.column_key AS columnKey,
  a.published_at AS publishedAt,
  a.collected_at AS collectedAt,
  a.review_status AS reviewStatus,
  (SELECT COUNT(*) FROM article_images ai WHERE ai.article_id=a.id AND EXISTS (
    SELECT 1 FROM images img WHERE img.id=ai.image_id AND img.is_deleted=0
  )) AS imageCount
`;

function committedColumnIdSql(): string {
  return `COALESCE(a.source_column_id,(SELECT l.column_id FROM collector_ingest_ledger l
    WHERE l.source_id=a.source_id AND l.source_article_id=a.source_article_id AND l.status='committed'
    ORDER BY l.updated_at DESC LIMIT 1))`;
}

function committedColumnIdFor(alias: string): string {
  return `COALESCE(${alias}.source_column_id,(SELECT l.column_id FROM collector_ingest_ledger l
    WHERE l.source_id=${alias}.source_id AND l.source_article_id=${alias}.source_article_id AND l.status='committed'
    ORDER BY l.updated_at DESC LIMIT 1))`;
}

function fromSql(): string {
  return `
    FROM articles a
    JOIN sources s ON s.id=a.source_id
    LEFT JOIN source_columns sc ON sc.id=${committedColumnIdSql()}
  `;
}

function buildWhere(query: ArticleListQuery, includeCollectionDate = true): { sql: string; params: Array<string | number> } {
  const conditions = ['a.is_deleted=0'];
  const params: Array<string | number> = [];
  if (query.q) {
    const value = `%${query.q}%`;
    conditions.push('(a.title LIKE ? OR a.body_text LIKE ? OR a.source_url LIKE ?)');
    params.push(value, value, value);
  }
  if (query.channel) {
    conditions.push(`EXISTS (SELECT 1 FROM source_columns channel_column
      WHERE channel_column.id=${committedColumnIdFor('a')}
        AND channel_column.column_key=?)`);
    params.push(query.channel);
  }
  if (query.sourceId !== undefined) {
    conditions.push('a.source_id=?');
    params.push(query.sourceId);
  }
  if (query.columnId !== undefined) {
    conditions.push(`${committedColumnIdFor('a')}=?`);
    params.push(query.columnId);
  }
  if (includeCollectionDate && query.collectionDate) {
    const range = beijingDayUtcRange(query.collectionDate);
    conditions.push('a.collected_at>=?');
    conditions.push('a.collected_at<?');
    params.push(range.start, range.end);
  }
  if (query.collectedFrom) {
    conditions.push('a.collected_at>=?');
    params.push(beijingDayUtcRange(query.collectedFrom).start);
  }
  if (query.collectedTo) {
    conditions.push('a.collected_at<?');
    params.push(beijingDayUtcRange(query.collectedTo).end);
  }
  return { sql: conditions.join(' AND '), params };
}

function positiveInt(value: string | null, fallback: number, max: number): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? Math.min(parsed, max) : fallback;
}

function dateFilter(value: string | null): string | undefined {
  return value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : undefined;
}

export function parseArticleListQuery(search: URLSearchParams): ArticleListQuery {
  const channel = (search.get('channel') ?? '').trim().slice(0, 80);
  const sourceId = positiveInt(search.get('sourceId'), 0, Number.MAX_SAFE_INTEGER);
  const columnId = positiveInt(search.get('columnId'), 0, Number.MAX_SAFE_INTEGER);
  return {
    q: (search.get('q') ?? '').trim().slice(0, 120),
    channel: channel || undefined,
    sourceId: sourceId > 0 ? sourceId : undefined,
    columnId: columnId > 0 ? columnId : undefined,
    collectionDate: dateFilter(search.get('collectionDate')),
    allDates: search.get('allDates') === '1',
    collectedFrom: dateFilter(search.get('collectedFrom')),
    collectedTo: dateFilter(search.get('collectedTo')),
    offset: positiveInt(search.get('offset'), 0, 1_000_000),
    limit: Math.max(1, Math.min(50, positiveInt(search.get('limit'), 20, 50) || 20)),
  };
}

export async function listArticleFilterOptions(env: Env): Promise<ArticleFilterOptions> {
  const [sources, columns] = await env.DB.batch([
    env.DB.prepare('SELECT id,name,source_key AS sourceKey FROM sources ORDER BY name,id'),
    env.DB.prepare('SELECT c.id,c.name,c.source_id AS sourceId,c.column_key AS columnKey,c.is_enabled AS isEnabled,s.name AS sourceName FROM source_columns c JOIN sources s ON s.id=c.source_id ORDER BY c.source_id,c.name,c.id'),
  ]);
  return {
    sources: (sources.results as Array<Record<string, unknown>> ?? []).map((row) => ({ id: Number(row.id), name: String(row.name), sourceKey: String(row.sourceKey) })),
    columns: (columns.results as Array<Record<string, unknown>> ?? []).map((row) => ({ id: Number(row.id), name: String(row.name), sourceId: Number(row.sourceId), sourceName: String(row.sourceName), columnKey: String(row.columnKey), isEnabled: Number(row.isEnabled ?? 0) === 1 })),
  };
}

export async function listAdminArticles(env: Env, query: ArticleListQuery): Promise<AdminArticleListResult> {
  const { sql, params } = buildWhere(query);
  const count = await env.DB.prepare(`SELECT COUNT(*) AS count ${fromSql()} WHERE ${sql}`).bind(...params).first<{ count: number }>();
  const rows = await env.DB.prepare(`SELECT ${listProjection} ${fromSql()} WHERE ${sql}
    ORDER BY a.collected_at DESC,a.id DESC LIMIT ? OFFSET ?`).bind(...params, query.limit, query.offset).all<Record<string, unknown>>();
  const items = (rows.results ?? []).map((row) => ({
    id: Number(row.id),
    title: String(row.title),
    sourceName: String(row.sourceName),
    sourceKey: String(row.sourceKey),
    columnName: row.columnName == null ? null : String(row.columnName),
    columnKey: row.columnKey == null ? null : String(row.columnKey),
    publishedAt: row.publishedAt == null ? null : String(row.publishedAt),
    collectedAt: String(row.collectedAt),
    reviewStatus: String(row.reviewStatus),
    imageCount: Number(row.imageCount ?? 0),
    hasImages: Number(row.imageCount ?? 0) > 0,
  }));
  return { items, total: Number(count?.count ?? 0), offset: query.offset, limit: query.limit };
}

export async function listArticleCollectionDates(env: Env, query: ArticleListQuery): Promise<CollectionDateOption[]> {
  const filter = buildWhere(query, false);
  const rows = await env.DB.prepare(`SELECT substr(datetime(a.collected_at,'+8 hours'),1,10) AS date,COUNT(*) AS count
    ${fromSql()} WHERE ${filter.sql}
    GROUP BY substr(datetime(a.collected_at,'+8 hours'),1,10)
    ORDER BY date DESC`).bind(...filter.params).all<Record<string, unknown>>();
  return (rows.results ?? []).map((row) => ({ date: String(row.date), count: Number(row.count ?? 0) }));
}

export async function getAdminArticle(env: Env, id: number): Promise<AdminArticleDetail | null> {
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  const row = await env.DB.prepare(`SELECT ${listProjection},a.body_html AS bodyHtml,a.body_text AS bodyText,a.source_url AS sourceUrl,
      a.source_article_id AS sourceArticleId,a.source_id AS sourceId,
      ${committedColumnIdSql()} AS columnId,cat.name AS categoryName,a.archive_date AS archiveDate,a.issue_no AS issueNo
    ${fromSql()} LEFT JOIN categories cat ON cat.id=a.category_id WHERE a.id=? AND a.is_deleted=0`).bind(id).first<Record<string, unknown>>();
  if (!row) return null;
  const imageRows = await env.DB.prepare(`SELECT i.id AS imageId,i.sha256,i.object_key AS objectKey,i.content_type AS contentType,
      i.byte_size AS byteSize,ai.sort_order AS sortOrder
    FROM article_images ai JOIN images i ON i.id=ai.image_id
    WHERE ai.article_id=? AND i.is_deleted=0 ORDER BY ai.sort_order,i.id`).bind(id).all<Record<string, unknown>>();
  return {
    id: Number(row.id),
    title: String(row.title),
    sourceName: String(row.sourceName),
    sourceKey: String(row.sourceKey),
    columnName: row.columnName == null ? null : String(row.columnName),
    columnKey: row.columnKey == null ? null : String(row.columnKey),
    publishedAt: row.publishedAt == null ? null : String(row.publishedAt),
    collectedAt: String(row.collectedAt),
    reviewStatus: String(row.reviewStatus),
    imageCount: Number(row.imageCount ?? 0),
    hasImages: Number(row.imageCount ?? 0) > 0,
    bodyHtml: String(row.bodyHtml ?? ''),
    bodyText: String(row.bodyText ?? ''),
    sourceUrl: String(row.sourceUrl),
    sourceArticleId: String(row.sourceArticleId),
    sourceId: Number(row.sourceId),
    columnId: row.columnId == null ? null : Number(row.columnId),
    categoryName: row.categoryName == null ? null : String(row.categoryName),
    archiveDate: row.archiveDate == null ? null : String(row.archiveDate),
    issueNo: row.issueNo == null ? null : Number(row.issueNo),
    images: (imageRows.results ?? []).map((image) => ({
      imageId: Number(image.imageId),
      sha256: String(image.sha256),
      objectKey: String(image.objectKey),
      contentType: String(image.contentType),
      byteSize: Number(image.byteSize),
      sortOrder: Number(image.sortOrder),
      url: `/api/admin/articles/${id}/images/${Number(image.imageId)}`,
    })),
  };
}

export async function getAdminArticleImage(env: Env, articleId: number, imageId: number): Promise<AdminArticleImageObject | null> {
  if (!Number.isSafeInteger(articleId) || articleId <= 0 || !Number.isSafeInteger(imageId) || imageId <= 0) return null;
  return env.DB.prepare(`SELECT i.object_key AS objectKey,i.content_type AS contentType
    FROM article_images ai JOIN images i ON i.id=ai.image_id
    WHERE ai.article_id=? AND ai.image_id=? AND i.is_deleted=0`).bind(articleId, imageId).first<AdminArticleImageObject>();
}
