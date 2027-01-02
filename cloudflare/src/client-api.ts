import { LOTTERY_ID, errorResponse, jsonResponse, type Env } from './domain';
import { createD1UsageTracker, recordResourceUsage } from './resource-monitor';
import { readClientNumberFrequency } from './client-number-frequency';
import { IMAGE_VARIANT, clientVariantMetadata, serveClientVariant, variantColumns, variantJoin } from './image-variants';

type ClientEnv = Pick<Env, 'DB' | 'IMAGES_BUCKET' | 'CLIENT_READ_TOKEN'>;

const maxPageSize = 100;

function privateJson(data: unknown, status = 200): Response {
  return jsonResponse(data, status, {
    'cache-control': 'private, no-store',
    'x-content-type-options': 'nosniff',
  });
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : String(value ?? '');
}

function intParam(value: string | null, fallback: number, max: number): number {
  const parsed = Number(value ?? '');
  return Number.isSafeInteger(parsed) && parsed >= 0 ? Math.min(parsed, max) : fallback;
}

type BeijingDay = { date: string; start: string; end: string };

/** Compare stored UTC ISO timestamps against a Beijing calendar day's bounds.
 * Bare second prefixes cover both ...:00Z and ...:00.000Z forms.
 */
function parseBeijingDay(url: URL): BeijingDay | null | undefined {
  if (!url.searchParams.has('beijingDate')) return undefined;
  const values=url.searchParams.getAll('beijingDate');
  const date=values[0];
  if (values.length!==1 || !/^\d{4}-\d{2}-\d{2}$/.test(date) || date.startsWith('0000')) return null;
  const midnight=Date.parse(date+'T00:00:00Z');
  if (!Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0,10)!==date) return null;
  const start=midnight-8*3_600_000;
  return {date,start:new Date(start).toISOString().slice(0,19),end:new Date(start+86_400_000).toISOString().slice(0,19)};
}

function idParam(value: string | null): number | undefined {
  const parsed = Number(value ?? '');
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function secureEqual(left: string, right: string): boolean {
  const encoder = new TextEncoder();
  const a = encoder.encode(left);
  const b = encoder.encode(right);
  let difference = a.length ^ b.length;
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i += 1) difference |= (a[i % Math.max(a.length, 1)] ?? 0) ^ (b[i % Math.max(b.length, 1)] ?? 0);
  return difference === 0;
}

function authorized(request: Request, env: ClientEnv): boolean {
  const configured = env.CLIENT_READ_TOKEN?.trim();
  const header = request.headers.get('authorization') ?? '';
  const supplied = header.startsWith('Bearer ') ? header.slice(7) : '';
  return Boolean(configured && supplied && secureEqual(supplied, configured));
}

function normalizedJson(value: unknown): unknown {
  if (typeof value !== 'string') return value ?? null;
  try { return JSON.parse(value); } catch { return value; }
}

function sourceColumnOrder(scheduleJson: unknown, fallback: number): number {
  const schedule = normalizedJson(scheduleJson);
  if (schedule && typeof schedule === 'object' && !Array.isArray(schedule)) {
    const raw = (schedule as Record<string, unknown>).sortOrder;
    if (Number.isSafeInteger(raw)) return Number(raw);
  }
  return fallback;
}

interface ArticleRow {
  id: number;
  sourceId: number;
  sourceKey: string;
  sourceName: string;
  columnId: number | null;
  columnKey: string | null;
  columnName: string | null;
  title: string;
  bodyHtml: string;
  bodyText: string;
  sourceArticleId: string;
  sourceUrl: string;
  issueNo: number | null;
  archiveDate: string | null;
  publishedAt: string | null;
  collectedAt: string;
  updatedAt: string;
  contentHash: string;
}

interface ImageRow {
  articleId: number;
  imageId: number;
  sha256: string;
  contentType: string;
  byteSize: number;
  objectKey: string;
  sortOrder: number;
  variantSha256?: string | null;
  variantKey?: string | null;
  variantBytes?: number | null;
  variantWidth?: number | null;
  variantHeight?: number | null;
  variantFrames?: number | null;
  variantEncoder?: string | null;
}

async function attachImages(env: ClientEnv, rows: ArticleRow[], compressed=false) {
  if (!rows.length) return [];
  const map = new Map<number, ImageRow[]>();
  const placeholders = rows.map(() => '?').join(',');
  const images = await env.DB.prepare(`
    SELECT ai.article_id AS articleId,i.id AS imageId,i.sha256,i.content_type AS contentType,
      i.byte_size AS byteSize,i.object_key AS objectKey,ai.sort_order AS sortOrder${compressed?', '+variantColumns:''}
    FROM article_images ai JOIN images i ON i.id=ai.image_id
    ${compressed?variantJoin:''}
    WHERE ai.article_id IN (${placeholders}) AND i.is_deleted=0
    ORDER BY ai.article_id,ai.sort_order,i.id
  `).bind(...rows.map((row) => row.id)).all<ImageRow>();
  for (const image of images.results ?? []) {
    const list = map.get(image.articleId) ?? [];
    list.push(image);
    map.set(image.articleId, list);
  }
  return rows.map((row) => ({
    ...row,
    images: (map.get(row.id) ?? []).map((image) => compressed
      ? {...clientVariantMetadata({...image,id:image.imageId}),sortOrder:Number(image.sortOrder)}
      : ({
      id: image.imageId,
      sha256: image.sha256,
      contentType: image.contentType,
      byteSize: Number(image.byteSize),
      sortOrder: Number(image.sortOrder),
      url: `/api/client/v1/images/${image.imageId}`,
    })),
  }));
}

const activeArticleImage = 'EXISTS (SELECT 1 FROM article_images ai JOIN images i ON i.id=ai.image_id AND i.is_deleted=0 WHERE ai.article_id=a.id)';

async function listArticles(env: ClientEnv, url: URL, day?: BeijingDay, compressed=false): Promise<Response> {
  const limit = Math.max(1, intParam(url.searchParams.get('limit'), 50, maxPageSize));
  const afterId = intParam(url.searchParams.get('afterId'), 0, Number.MAX_SAFE_INTEGER);
  const sourceId = idParam(url.searchParams.get('sourceId'));
  const columnId = idParam(url.searchParams.get('columnId'));
  const date = url.searchParams.get('date');
  const q = (url.searchParams.get('q') ?? '').trim().slice(0, 120);
  const imagesOnly = url.searchParams.get('imagesOnly') === '1';
  const conditions = [
    'a.id>?',
    'a.is_deleted=0',
    '(a.lottery_id=? OR a.lottery_id IS NULL)',
  ];
  const params: unknown[] = [afterId, LOTTERY_ID];
  if (sourceId !== undefined) { conditions.push('a.source_id=?'); params.push(sourceId); }
  if (columnId !== undefined) { conditions.push('a.source_column_id=?'); params.push(columnId); }
  if (day) { conditions.push('a.collected_at>=? AND a.collected_at<?'); params.push(day.start,day.end); }
  else if (date) { conditions.push('substr(a.collected_at,1,10)=?'); params.push(date); }
  if (imagesOnly) conditions.push(activeArticleImage);
  if (q) {
    conditions.push(imagesOnly ? "a.title LIKE '%'||?||'%'" : "(a.title LIKE '%'||?||'%' OR a.body_text LIKE '%'||?||'%')");
    params.push(q);
    if (!imagesOnly) params.push(q);
  }
  const rows = await env.DB.prepare(`
    SELECT a.id,a.source_id AS sourceId,s.source_key AS sourceKey,s.name AS sourceName,
      a.source_column_id AS columnId,c.column_key AS columnKey,c.name AS columnName,
      a.title,${imagesOnly ? "'' AS bodyHtml,'' AS bodyText" : 'a.body_html AS bodyHtml,a.body_text AS bodyText'},a.source_article_id AS sourceArticleId,
      a.source_url AS sourceUrl,a.issue_no AS issueNo,a.archive_date AS archiveDate,
      a.published_at AS publishedAt,a.collected_at AS collectedAt,a.updated_at AS updatedAt,a.content_hash AS contentHash
    FROM articles a ${day ? 'INDEXED BY idx_articles_collected_at' : ''} JOIN sources s ON s.id=a.source_id
      LEFT JOIN source_columns c ON c.id=a.source_column_id
    WHERE ${conditions.join(' AND ')}
    ORDER BY a.id ASC LIMIT ?
  `).bind(...params, day ? limit+1 : limit).all<ArticleRow>();
  const matches=rows.results??[];
  const page=day ? matches.slice(0,limit) : matches;
  const attached = await attachImages(env, page, compressed);
  // An image can expire between the metadata and link reads. Keep the original
  // cursor/hasMore in that case, but do not return an image-less card.
  const items = imagesOnly ? attached.filter(item=>item.images.length>0) : attached;
  const lastId = page.at(-1)?.id ?? afterId;
  return privateJson({ items, nextAfterId: lastId, hasMore: day ? matches.length>limit : attached.length===limit,
    ...(day?{beijingDate:day.date}:{}) });
}

async function getArticle(env: ClientEnv, id: number, imagesOnly = false, day?: BeijingDay, compressed=false): Promise<Response> {
  const row = await env.DB.prepare(`
    SELECT a.id,a.source_id AS sourceId,s.source_key AS sourceKey,s.name AS sourceName,
      a.source_column_id AS columnId,c.column_key AS columnKey,c.name AS columnName,
      a.title,${imagesOnly ? "'' AS bodyHtml,'' AS bodyText" : 'a.body_html AS bodyHtml,a.body_text AS bodyText'},a.source_article_id AS sourceArticleId,
      a.source_url AS sourceUrl,a.issue_no AS issueNo,a.archive_date AS archiveDate,
      a.published_at AS publishedAt,a.collected_at AS collectedAt,a.updated_at AS updatedAt,a.content_hash AS contentHash
    FROM articles a JOIN sources s ON s.id=a.source_id
      LEFT JOIN source_columns c ON c.id=a.source_column_id
    WHERE a.id=? AND a.is_deleted=0 AND (a.lottery_id=? OR a.lottery_id IS NULL)
    ${imagesOnly ? 'AND '+activeArticleImage : ''}
    ${day ? 'AND a.collected_at>=? AND a.collected_at<?' : ''}
  `).bind(id, LOTTERY_ID, ...(day?[day.start,day.end]:[])).first<ArticleRow>();
  if (!row) return privateJson({ error: 'article not found' }, 404);
  const attached=(await attachImages(env,[row],compressed))[0];
  if (imagesOnly&&!attached.images.length) return privateJson({error:'article not found'},404);
  return privateJson(attached);
}

async function configuration(env: ClientEnv): Promise<Response> {
  const [sources, columns] = await env.DB.batch([
    env.DB.prepare(`SELECT id,source_key AS sourceKey,name,base_url AS baseUrl,license_status AS licenseStatus,
      access_status AS accessStatus,is_enabled AS isEnabled,updated_at AS updatedAt FROM sources ORDER BY id`),
    env.DB.prepare(`SELECT id,source_id AS sourceId,column_key AS columnKey,name,list_url AS listUrl,
      is_enabled AS isEnabled,rules_version AS rulesVersion,schedule_json AS scheduleJson,updated_at AS updatedAt
      FROM source_columns ORDER BY source_id,id`),
  ]);
  return privateJson({
    version: new Date().toISOString(),
    sources: (sources.results as Array<Record<string, unknown>> ?? []).map((row) => ({
      id: Number(row.id), sourceKey: text(row.sourceKey), name: text(row.name), baseUrl: text(row.baseUrl),
      licenseStatus: text(row.licenseStatus), accessStatus: text(row.accessStatus), isEnabled: Number(row.isEnabled) === 1,
      updatedAt: text(row.updatedAt),
    })),
    columns: (columns.results as Array<Record<string, unknown>> ?? []).map((row, index) => ({
      id: Number(row.id), sourceId: Number(row.sourceId), columnKey: text(row.columnKey), name: text(row.name),
      listUrl: text(row.listUrl), isEnabled: Number(row.isEnabled) === 1, rulesVersion: Number(row.rulesVersion ?? 1),
      sortOrder: sourceColumnOrder(row.scheduleJson, index + 1), updatedAt: text(row.updatedAt),
    })),
  });
}

async function changes(env: ClientEnv, url: URL): Promise<Response> {
  const cursor = intParam(url.searchParams.get('cursor'), 0, Number.MAX_SAFE_INTEGER);
  const limit = Math.max(1, intParam(url.searchParams.get('limit'), 100, maxPageSize));
  const result = await env.DB.prepare(`
    SELECT cursor,entity_type AS entityType,entity_id AS entityId,archive_date AS archiveDate,
      operation,payload_json AS payloadJson,created_at AS createdAt
    FROM sync_changes WHERE cursor>? AND entity_type IN ('article','archive') ORDER BY cursor LIMIT ?
  `).bind(cursor, limit).all();
  const items = (result.results ?? []).map((row) => ({ ...row, payload: normalizedJson((row as Record<string, unknown>).payloadJson) }));
  const nextCursor = items.length ? Number(((items.at(-1) as unknown) as { cursor: number }).cursor) : cursor;
  return privateJson({ cursor, nextCursor, items, hasMore: items.length === limit });
}

async function comments(env: ClientEnv, url: URL, day?: BeijingDay, compressed=false): Promise<Response> {
  const afterId = intParam(url.searchParams.get('afterId'), 0, Number.MAX_SAFE_INTEGER);
  const limit = Math.max(1, intParam(url.searchParams.get('limit'), 100, maxPageSize));
  const sourceId = idParam(url.searchParams.get('sourceId'));
  const columnId = idParam(url.searchParams.get('columnId'));
  const conditions = ['cc.id>?'];
  const params: unknown[] = [afterId];
  if (day) { conditions.push('cc.posted_at>=? AND cc.posted_at<?'); params.push(day.start,day.end); }
  if (sourceId !== undefined) { conditions.push('cc.source_id=?'); params.push(sourceId); }
  if (columnId !== undefined) { conditions.push('cc.column_id=?'); params.push(columnId); }
  const result = await env.DB.prepare(`
    SELECT cc.id,cc.source_id AS sourceId,cc.column_id AS columnId,cc.source_comment_id AS sourceCommentId,
      cc.author,cc.posted_at AS postedAt,cc.body_text AS bodyText,cc.body_html AS bodyHtml,cc.issue_no AS issueNo,
      cc.category,cc.filter_state AS filterState,cc.filter_reason AS filterReason,cc.like_count AS likeCount,
      cc.reply_to_id AS replyToId,cc.source_url AS sourceUrl,cc.content_hash AS contentHash,cc.updated_at AS updatedAt
    FROM collection_comments cc ${day ? 'INDEXED BY idx_comments_posted_id' : ''} WHERE ${conditions.join(' AND ')} ORDER BY cc.id ASC LIMIT ?
  `).bind(...params, day ? limit+1 : limit).all();
  const matches=(result.results??[]) as Array<Record<string, unknown>>;
  const commentRows=day ? matches.slice(0,limit) : matches;
  const commentIds = commentRows.map((row) => Number(row.id));
  const imageMap = new Map<number, unknown[]>();
  if (commentIds.length) {
    const links = await env.DB.prepare(`SELECT ci.comment_id AS commentId,i.id,i.sha256,i.content_type AS contentType,
      i.byte_size AS byteSize,ci.sort_order AS sortOrder${compressed?', '+variantColumns:''}
      FROM comment_images ci JOIN images i ON i.id=ci.image_id
      ${compressed?variantJoin:''}
      WHERE ci.comment_id IN (${commentIds.map(() => '?').join(',')}) AND i.is_deleted=0 ORDER BY ci.comment_id,ci.sort_order`).bind(...commentIds).all();
    for (const link of links.results ?? []) {
      const row = link as Record<string, unknown>;
      const list = imageMap.get(Number(row.commentId)) ?? [];
      list.push(compressed
        ? {...clientVariantMetadata({...row,id:Number(row.id),sha256:text(row.sha256)}),sortOrder:Number(row.sortOrder)}
        : { id: Number(row.id), sha256: text(row.sha256), contentType: text(row.contentType), byteSize: Number(row.byteSize), sortOrder: Number(row.sortOrder), url: `/api/client/v1/images/${Number(row.id)}` });
      imageMap.set(Number(row.commentId), list);
    }
  }
  const items = commentRows.map((row) => ({ ...row, images: imageMap.get(Number(row.id)) ?? [] }));
  const lastId = commentRows.at(-1)?.id ? Number(commentRows.at(-1)!.id) : afterId;
  return privateJson({ items, nextAfterId: lastId, hasMore: day ? matches.length>limit : items.length===limit,
    ...(day?{beijingDate:day.date}:{}) });
}

async function image(env: ClientEnv, id: number): Promise<Response> {
  const row = await env.DB.prepare('SELECT object_key AS objectKey,content_type AS contentType FROM images WHERE id=? AND is_deleted=0').bind(id).first<{ objectKey: string; contentType: string }>();
  if (!row) return privateJson({ error: 'image not found' }, 404);
  const object = await env.IMAGES_BUCKET.get(row.objectKey);
  if (!object) return privateJson({ error: 'image object missing' }, 404);
  return new Response(object.body, { headers: { 'content-type': row.contentType, 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff', etag: object.httpEtag } });
}

export async function handleClientApi(request: Request, env: ClientEnv, path: string): Promise<Response> {
  if (request.method !== 'GET') return privateJson({ error: 'method not allowed' }, 405);
  if (!env.CLIENT_READ_TOKEN) return privateJson({ error: 'CLIENT_READ_TOKEN is not configured' }, 503);
  if (!authorized(request, env)) return privateJson({ error: 'client authorization required' }, 401);
  const url = new URL(request.url);
  const articleMatch = path.match(/^\/api\/client\/v1\/articles\/(\d+)$/);
  const dayScoped=path==='/api/client/v1/articles' || !!articleMatch || path==='/api/client/v1/comments';
  const day=dayScoped ? parseBeijingDay(url) : undefined;
  const variants=dayScoped?url.searchParams.getAll('imageVariant'):[];
  if(variants.length>1||variants.length===1&&variants[0]!==IMAGE_VARIANT)return privateJson({error:'invalid imageVariant'},400);
  const compressed=variants[0]===IMAGE_VARIANT;
  if (day===null) return privateJson({error:'invalid beijingDate; expected YYYY-MM-DD'},400);
  const startedAt = new Date().toISOString();
  const tracker = createD1UsageTracker(env.DB);
  const trackedEnv = { ...env, DB: tracker.db };
  const operation = path === '/api/client/v1/sync/changes'
    ? 'windows.sync.changes'
    : path === '/api/client/v1/articles' || path.startsWith('/api/client/v1/articles/')
      ? 'windows.sync.articles'
      : path === '/api/client/v1/comments'
        ? 'windows.sync.comments'
        : 'windows.sync.metadata';
  let status = 'completed';
  try {
    if (path === '/api/client/v1/health') return privateJson({ ok: true, lotteryId: LOTTERY_ID, time: new Date().toISOString() });
    if (path === '/api/client/v1/configuration') return configuration(trackedEnv);
    if (path === '/api/client/v1/issue') {
      const state = await trackedEnv.DB.prepare(`SELECT issue_no AS activeCollectionIssue,latest_draw_issue AS latestDrawnIssue,issue_epoch AS issueEpoch,status,updated_at AS updatedAt FROM collection_issue_state WHERE lottery_id=?`).bind(LOTTERY_ID).first();
      return privateJson(state ?? { activeCollectionIssue: null, latestDrawnIssue: null, issueEpoch: null, status: 'unknown' });
    }
    if (path === '/api/client/v1/number-frequency') return await readClientNumberFrequency(trackedEnv, url, privateJson);
    if (path === '/api/client/v1/articles') return listArticles(trackedEnv, url, day, compressed);
    if (articleMatch) return getArticle(trackedEnv, Number(articleMatch[1]), url.searchParams.get('imagesOnly') === '1', day, compressed);
    if (path === '/api/client/v1/sync/changes') return changes(trackedEnv, url);
    if (path === '/api/client/v1/comments') return comments(trackedEnv, url, day, compressed);
    const imageMatch = path.match(/^\/api\/client\/v1\/images\/(\d+)(\/metadata)?$/);
    if(imageMatch){
      const requested=url.searchParams.getAll('variant'),id=Number(imageMatch[1]);
      if(!Number.isSafeInteger(id)||id<1)return privateJson({error:'invalid image id'},400);
      if(requested.length>1||requested.length===1&&requested[0]!==IMAGE_VARIANT||imageMatch[2]&&requested[0]!==IMAGE_VARIANT)
        return privateJson({error:'invalid variant'},400);
      if(requested[0]===IMAGE_VARIANT)return await serveClientVariant(trackedEnv,id,!!imageMatch[2]);
      return image(trackedEnv,id);
    }
    return privateJson({ error: 'client API route not found' }, 404);
  } catch (error) {
    status = 'failed';
    console.error('Client API request failed', error);
    return errorResponse('client API internal error', 500);
  } finally {
    await recordResourceUsage(env, operation, tracker.results, startedAt, status, { path, status });
  }
}
