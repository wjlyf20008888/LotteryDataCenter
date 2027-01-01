import { withCollectionBudget } from './collection-db';
import { attachStagedImage, publishStagedArticle, stageArticle } from './collection-publication';
import { claimTask, enqueueTask, failTask, finishTask, ownsTask, taskOwner, type ClaimedTask } from './collection-tasks';
import { ensureSource } from './db';
import { beijingDate, isInRetentionWindow, type Env } from './domain';
import { digestToHex, IncrementalSha256 } from './incremental-sha256';
import { cleanupExpiredArchives } from './lifecycle';
import { buildListUrl, findNextPageUrl, parseArticle, parseListing } from './parsers/993345';

type Clock = () => Date;
const fetchDeadlineMs = 25_000;
const supportedImages = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
const defaultImageMaxBytes = 10 * 1024 * 1024;
const imageHardMaxBytes = 10 * 1024 * 1024;
const imageTempPrefix = 'tmp/images/';
const multipartPartBytes = 5 * 1024 * 1024;

interface ImageConfig {
  maxBytes: number;
  connectTimeoutMs: number;
  totalTimeoutMs: number;
  readIdleTimeoutMs: number;
  maxRedirects: number;
  allowedHosts: Set<string>;
}

interface ImageMetrics {
  bytesDownloaded: number;
  peakChunkBytes: number;
  peakBufferedBytes: number;
  durationMs: number;
  redirects: number;
  contentType?: string;
  tempKey?: string;
}

interface ImageDownload {
  tempKey: string;
  sha256: string;
  bytes: number;
  contentType: string;
  metrics: ImageMetrics;
}

interface ImageUploadRow {
  sha256: string;
  tempKey: string | null;
  objectKey: string;
  status: 'staged' | 'committed';
}

class ImageDownloadError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'ImageDownloadError';
  }
}

function boundedInt(value: string | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`Invalid image setting: ${value}`);
  }
  return parsed;
}

function imageConfig(env: Env): ImageConfig {
  const rawHosts = (env.IMAGE_ALLOWED_HOSTS ?? '').split(',').map((host) => host.trim().toLowerCase()).filter(Boolean);
  if (!rawHosts.length || rawHosts.some((host) => host.includes('*') || host.includes('/') || host.includes(':'))) {
    throw new ImageDownloadError('host_not_allowed', 'Image allowlist must contain explicit host names');
  }
  return {
    maxBytes: boundedInt(env.IMAGE_MAX_BYTES, defaultImageMaxBytes, 1, imageHardMaxBytes),
    connectTimeoutMs: boundedInt(env.IMAGE_CONNECT_TIMEOUT_MS, 5_000, 100, 30_000),
    totalTimeoutMs: boundedInt(env.IMAGE_TOTAL_TIMEOUT_MS, fetchDeadlineMs, 500, 120_000),
    readIdleTimeoutMs: boundedInt(env.IMAGE_READ_IDLE_TIMEOUT_MS, 5_000, 100, 30_000),
    maxRedirects: boundedInt(env.IMAGE_MAX_REDIRECTS, 3, 0, 5),
    allowedHosts: new Set(rawHosts),
  };
}

function isPrivateOrSpecialHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host === 'local' || host === 'internal' || host.endsWith('.localhost') ||
      host.endsWith('.local') || host.endsWith('.internal') || host === 'metadata' || host === 'instance-data') return true;
  // Literal IPv6 addresses are rejected rather than trying to maintain a second parser for every reserved range.
  if (host.includes(':')) return true;
  if (/^[0-9.]+$/.test(host)) return true;
  const octets = host.split('.');
  if (octets.length !== 4 || octets.some((part) => !/^\d+$/.test(part))) return false;
  const values = octets.map(Number);
  if (values.some((part) => part < 0 || part > 255)) return true;
  const [a, b] = values;
  return a === 0 || a === 10 || a === 127 || a === 169 && b === 254 ||
    a === 172 && b >= 16 && b <= 31 || a === 192 && b === 168 ||
    a === 100 && b >= 64 && b <= 127 || a >= 224;
}

function validateImageUrl(raw: string, config: ImageConfig): URL {
  let url: URL;
  try { url = new URL(raw); } catch { throw new ImageDownloadError('invalid_url', 'Image URL is invalid'); }
  const hostname = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || (url.port && url.port !== '443')) {
    throw new ImageDownloadError('url_policy', 'Image URL must be HTTPS without credentials, fragments, or custom ports');
  }
  if (isPrivateOrSpecialHostname(hostname) || !config.allowedHosts.has(hostname)) {
    throw new ImageDownloadError('host_not_allowed', `Image host is not allowlisted: ${hostname}`);
  }
  return url;
}

function contentLength(response: Response, maxBytes: number): number | undefined {
  const raw = response.headers.get('content-length');
  if (raw === null) return undefined;
  if (!/^\d+$/.test(raw.trim())) throw new ImageDownloadError('invalid_content_length', 'Image Content-Length is invalid');
  const length = Number(raw);
  if (!Number.isSafeInteger(length)) throw new ImageDownloadError('invalid_content_length', 'Image Content-Length is not safe');
  if (length > maxBytes) throw new ImageDownloadError('image_too_large', 'Image Content-Length exceeds the configured limit');
  return length;
}

function hasSignature(contentType: string, bytes: Uint8Array, length: number): boolean {
  const starts = (...values: number[]) => values.length <= length && values.every((value, index) => bytes[index] === value);
  if (contentType === 'image/jpeg') return starts(0xff, 0xd8, 0xff);
  if (contentType === 'image/png') return starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
  if (contentType === 'image/gif') return starts(0x47, 0x49, 0x46, 0x38);
  return length >= 12 && starts(0x52, 0x49, 0x46, 0x46) && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50;
}

async function fetchWithTimeout(url: URL, controller: AbortController, timeoutMs: number): Promise<Response> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      fetch(url.toString(), {
        redirect: 'manual',
        headers: { 'user-agent': 'LotteryDataCenter/1.1 image-fetch', accept: 'image/jpeg,image/png,image/gif,image/webp' },
        signal: controller.signal,
      }),
      new Promise<Response>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new ImageDownloadError('connect_timeout', 'Image connection timed out'));
        }, timeoutMs);
      }),
    ]);
  } catch (error) {
    if (error instanceof ImageDownloadError) throw error;
    if (controller.signal.aborted) throw new ImageDownloadError('timeout', 'Image request timed out');
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function readWithTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>, controller: AbortController, timeoutMs: number,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      reader.read(),
      new Promise<ReadableStreamReadResult<Uint8Array>>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new ImageDownloadError('read_timeout', 'Image download stalled'));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function downloadImageToTemp(env: Env, sourceUrl: string, config: ImageConfig, initialResponse?: Response): Promise<ImageDownload> {
  const started = performance.now();
  const metrics: ImageMetrics = { bytesDownloaded: 0, peakChunkBytes: 0, peakBufferedBytes: 0, durationMs: 0, redirects: 0 };
  const controller = new AbortController();
  const totalTimer = setTimeout(() => controller.abort(), config.totalTimeoutMs);
  let tempKey: string | undefined;
  let failure: unknown;
  try {
    let current = validateImageUrl(sourceUrl, config);
    let response: Response | undefined;
    let firstResponse = initialResponse;
    for (let redirect = 0; redirect <= config.maxRedirects; redirect++) {
      response = firstResponse ?? await fetchWithTimeout(current, controller, config.connectTimeoutMs);
      firstResponse = undefined;
      if (![301, 302, 303, 307, 308].includes(response.status)) break;
      if (redirect === config.maxRedirects) throw new ImageDownloadError('too_many_redirects', 'Image redirect limit exceeded');
      const location = response.headers.get('location');
      if (!location) throw new ImageDownloadError('invalid_redirect', 'Image redirect has no Location header');
      await response.body?.cancel();
      current = validateImageUrl(new URL(location, current).toString(), config);
      metrics.redirects += 1;
    }
    if (!response) throw new ImageDownloadError('empty_response', 'Image response is missing');
    if (!response.ok) throw new ImageDownloadError('http_error', `Image HTTP ${response.status}`);
    const contentType = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (!supportedImages.has(contentType)) throw new ImageDownloadError('content_type', `Unsupported image content type ${contentType || '(missing)'}`);
    const advertisedLength = contentLength(response, config.maxBytes);
    metrics.contentType = contentType;
    if (!response.body) throw new ImageDownloadError('empty_body', 'Image response has no body');

    tempKey = `${imageTempPrefix}${crypto.randomUUID()}`;
    metrics.tempKey = tempKey;
    const hasher = new IncrementalSha256();
    const signature = new Uint8Array(16);
    let signatureLength = 0;
    const multipart = await env.IMAGES_BUCKET.createMultipartUpload(tempKey, {
      httpMetadata: { contentType, cacheControl: 'no-store' },
      customMetadata: { sourceUrl, temporary: 'true' },
    });
    const reader = response.body.getReader();
    const parts: R2UploadedPart[] = [];
    const pending: Uint8Array[] = [];
    let pendingBytes = 0;
    const flushPart = async (): Promise<void> => {
      if (!pendingBytes) return;
      const part = new Uint8Array(pendingBytes);
      let offset = 0;
      for (const chunk of pending) {
        part.set(chunk, offset);
        offset += chunk.byteLength;
      }
      pending.length = 0;
      pendingBytes = 0;
      parts.push(await multipart.uploadPart(parts.length + 1, part));
    };
    try {
      while (true) {
        const result = await readWithTimeout(reader, controller, config.readIdleTimeoutMs);
        if (result.done) break;
        const chunk = result.value;
        metrics.peakChunkBytes = Math.max(metrics.peakChunkBytes, chunk.byteLength);
        if (metrics.bytesDownloaded + chunk.byteLength > config.maxBytes) {
          throw new ImageDownloadError('image_too_large', 'Image exceeded the configured limit while downloading');
        }
        if (signatureLength < signature.byteLength) {
          const take = Math.min(signature.byteLength - signatureLength, chunk.byteLength);
          signature.set(chunk.subarray(0, take), signatureLength);
          signatureLength += take;
        }
        for (let offset = 0; offset < chunk.byteLength; offset += 64 * 1024) {
          const piece = chunk.subarray(offset, Math.min(offset + 64 * 1024, chunk.byteLength));
          metrics.bytesDownloaded += piece.byteLength;
          hasher.update(piece);
          pending.push(piece);
          pendingBytes += piece.byteLength;
          metrics.peakBufferedBytes = Math.max(metrics.peakBufferedBytes, pendingBytes);
          if (pendingBytes >= multipartPartBytes) await flushPart();
        }
      }
      if (!metrics.bytesDownloaded) throw new ImageDownloadError('empty_body', 'Image response is empty');
      await flushPart();
      await multipart.complete(parts);
    } catch (error) {
      await multipart.abort().catch(() => undefined);
      await env.IMAGES_BUCKET.delete(tempKey).catch(() => undefined);
      throw error;
    }
    if (advertisedLength !== undefined && advertisedLength !== metrics.bytesDownloaded) {
      await env.IMAGES_BUCKET.delete(tempKey).catch(() => undefined);
      throw new ImageDownloadError('content_length_mismatch', 'Image Content-Length does not match downloaded bytes');
    }
    if (!hasSignature(contentType, signature, signatureLength)) {
      await env.IMAGES_BUCKET.delete(tempKey).catch(() => undefined);
      throw new ImageDownloadError('invalid_image', 'Downloaded bytes do not match the declared image type');
    }
    return { tempKey, sha256: digestToHex(hasher.digest()), bytes: metrics.bytesDownloaded, contentType, metrics };
  } catch (error) {
    failure = error;
    if (tempKey) await env.IMAGES_BUCKET.delete(tempKey).catch(() => undefined);
    throw error;
  } finally {
    clearTimeout(totalTimer);
    metrics.durationMs = Math.round(performance.now() - started);
    console.info('collection.image', {
      url: sourceUrl,
      bytes: metrics.bytesDownloaded,
      peakChunkBytes: metrics.peakChunkBytes,
      peakBufferedBytes: metrics.peakBufferedBytes,
      durationMs: metrics.durationMs,
      redirects: metrics.redirects,
      contentType: metrics.contentType ?? null,
      error: failure instanceof Error ? failure.message : failure === undefined ? undefined : String(failure),
    });
  }
}

async function fetchText(url: string): Promise<string> {
  const response = await fetch(url, {
    headers: { 'user-agent': 'LotteryDataCenter/1.1 source-audit', accept: 'text/html,application/xhtml+xml' },
    cf: { cacheTtl: 60, cacheEverything: false },
    signal: AbortSignal.timeout(fetchDeadlineMs),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
  const bytes = await response.arrayBuffer();
  const encoding = /charset\s*=\s*["']?gb/i.test(response.headers.get('content-type') ?? '') ? 'gb18030' : 'utf-8';
  try {
    return new TextDecoder(encoding).decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

interface ListingPayload {
  categoryId?: number; listUrl?: string; page: number; maxPages: number;
  articleLimit?: number; imageLimit?: number; maxRetries?: number; articleOffset?: number;
  scheduleWindowKey?: string; listingTaskId?: number;
  historicalTarget?: { issueYear: number; issueNo: number };
}

async function sourceBaseUrl(env: Env, sourceId: number | null): Promise<string> {
  if (sourceId === null) return env.SOURCE_BASE_URL;
  const row = await env.DB.prepare('SELECT base_url AS baseUrl FROM sources WHERE id=?').bind(sourceId).first<{ baseUrl: string }>();
  if (!row?.baseUrl) throw new Error('Source base URL is missing');
  return row.baseUrl;
}

async function collectListing(env: Env, task: ClaimedTask, clock: Clock): Promise<void> {
  const payload = JSON.parse(task.payload) as ListingPayload;
  let categoryId = payload.categoryId;
  if (categoryId === undefined && typeof payload.listUrl === 'string') {
    const parsed = new URL(payload.listUrl);
    const fromUrl = Number(parsed.searchParams.get('id'));
    categoryId = Number.isSafeInteger(fromUrl) && fromUrl > 0 ? fromUrl : undefined;
  }
  const { page, maxPages, articleLimit, imageLimit, maxRetries, scheduleWindowKey } = payload;
  if (typeof categoryId !== 'number' || !Number.isSafeInteger(categoryId) || categoryId < 1 || ![1, 2].includes(page)
      || ![1, 2].includes(maxPages) || page > maxPages || !task.category) throw new Error('Invalid listing task');

  const effectiveArticleLimit = articleLimit === undefined ? 1 : articleLimit;
  const effectiveImageLimit = imageLimit === undefined ? 1 : imageLimit;
  const articleOffset = payload.articleOffset === undefined ? 0 : payload.articleOffset;
  if (!Number.isSafeInteger(effectiveArticleLimit) || effectiveArticleLimit < 1 || effectiveArticleLimit > 100
      || !Number.isSafeInteger(effectiveImageLimit) || effectiveImageLimit < 0 || effectiveImageLimit > 100
      || !Number.isSafeInteger(articleOffset) || articleOffset < 0 || articleOffset > 100) {
    throw new Error('Invalid listing task');
  }
  const baseUrl = await sourceBaseUrl(env, task.sourceId);
  const html = await fetchText(buildListUrl(baseUrl, categoryId, page));
  const listing = parseListing(html, baseUrl, task.category, page);
  const sourceId = task.sourceId ?? await ensureSource(env, env.SOURCE_KEY, env.SOURCE_BASE_URL);
  const now = clock().toISOString();
  const remaining = Math.max(effectiveArticleLimit - articleOffset, 0);
  const listingTaskId = payload.listingTaskId ?? task.id;
  const candidates = listing.articles
    .filter((article) => !payload.historicalTarget
      || (article.issueNo === payload.historicalTarget.issueNo
        && typeof article.archiveDate === 'string'
        && article.archiveDate.startsWith(`${payload.historicalTarget.issueYear}-`)))
    .slice(0, remaining)
    .map((article) => ({ id: article.sourceArticleId, date: article.archiveDate ?? task.date, imageLimit: effectiveImageLimit, maxRetries, scheduleWindowKey, listingTaskId, historicalTarget: payload.historicalTarget }));
  const writes = [
    env.DB.prepare(`INSERT INTO collection_tasks(task_key,task_type,source_id,source_article_id,category_slug,archive_date,
      payload_json,status,progress,next_run_at,created_at,updated_at)
      SELECT 'article:' || CAST(? AS INTEGER) || ':' || json_extract(value,'$.id'),'article',?,json_extract(value,'$.id'),?,json_extract(value,'$.date'),
        json_object('imageLimit',json_extract(value,'$.imageLimit'),'maxRetries',json_extract(value,'$.maxRetries'),
          'scheduleWindowKey',json_extract(value,'$.scheduleWindowKey'),'listingTaskId',json_extract(value,'$.listingTaskId'),
          'historicalTarget',json_extract(value,'$.historicalTarget')),
        'queued','queued',?,?,? FROM json_each(?) WHERE ${ownsTask}
      ON CONFLICT(task_key) DO NOTHING`)
      .bind(sourceId, sourceId, task.category, now, now, now, JSON.stringify(candidates), ...taskOwner(task, now)),
  ];
  const nextPage = page < maxPages ? findNextPageUrl(html, baseUrl) : undefined;
  if (nextPage && articleOffset + candidates.length < effectiveArticleLimit) {
    const next = new URL(nextPage);
    const expected = new URL(buildListUrl(baseUrl, categoryId, page + 1));
    if (next.origin === expected.origin && next.pathname === expected.pathname
        && next.searchParams.get('id') === String(categoryId) && next.searchParams.get('page') === String(page + 1)) {
      writes.push(enqueueTask(env, {
        key: `${task.key}:next`, type: 'listing', date: task.date, sourceId, category: task.category,
        payload: { categoryId, page: page + 1, maxPages, articleLimit: effectiveArticleLimit,
          imageLimit: effectiveImageLimit, maxRetries, articleOffset: articleOffset + candidates.length,
          scheduleWindowKey, listingTaskId },
      }, now, task));
    }
  }
  writes.push(finishTask(env, task, now, `listed:${candidates.length}`));
  await env.DB.batch(writes);
}

async function collectArticle(env: Env, task: ClaimedTask, clock: Clock): Promise<void> {
  if (!task.articleId || !/^\d+$/.test(task.articleId) || !task.sourceId || !task.date) throw new Error('Invalid article task');
  // Use the scheduled/listing day only to decide whether the work is still current.
  const today = beijingDate(clock());
  if (!isInRetentionWindow(task.date, today)) throw new Error('Article task is outside the retention window');
  const baseUrl = await sourceBaseUrl(env, task.sourceId);
  const url = new URL('/article.aspx', baseUrl);
  url.searchParams.set('id', task.articleId);
  const html = await fetchText(url.toString());
  const article = parseArticle(html, task.articleId, baseUrl, task.category || '图文文章');
  let target: { issueYear: number; issueNo: number } | undefined;
  try { target = (JSON.parse(task.payload) as { historicalTarget?: { issueYear?: unknown; issueNo?: unknown } }).historicalTarget as typeof target; } catch { /* fail closed below */ }
  if (target && (article.issueNo !== target.issueNo || !article.archiveDate?.startsWith(`${target.issueYear}-`))) throw new Error('historical_target_mismatch');
  if (!article.archiveDate || !isInRetentionWindow(article.archiveDate, today)) article.reviewStatus = 'pending_review';
  await stageArticle(env, task, article, clock().toISOString());
}

async function collectImage(env: Env, task: ClaimedTask, clock: Clock): Promise<void> {
  const { stageId, position } = JSON.parse(task.payload) as { stageId: number; position: number };
  if (!Number.isSafeInteger(stageId) || stageId < 1 || !Number.isSafeInteger(position) || position < 0) throw new Error('Invalid image task');
  const row = await env.DB.prepare('SELECT source_url AS url FROM collection_stage_images WHERE stage_id=? AND sort_order=?')
    .bind(stageId, position).first<{ url: string }>();
  if (!row) throw new Error('Image stage is missing');
  const image = await storeImage(env, row.url);
  if (!supportedImages.has(image.contentType)) throw new Error('Image type is unavailable to the client sync API');
  await attachStagedImage(env, task, stageId, position, image.imageId, clock().toISOString());
}

async function processTask(env: Env, task: ClaimedTask, clock: Clock): Promise<void> {
  switch (task.type) {
    case 'listing': return collectListing(env, task, clock);
    case 'article': return collectArticle(env, task, clock);
    case 'image': return collectImage(env, task, clock);
    case 'publish': {
      const { stageId } = JSON.parse(task.payload) as { stageId: number };
      if (!Number.isSafeInteger(stageId) || stageId < 1) throw new Error('Invalid publication task');
      return publishStagedArticle(env, task, stageId, clock);
    }
    case 'cleanup': {
      const { page } = JSON.parse(task.payload) as { page: number };
      if (!Number.isSafeInteger(page) || page < 1) throw new Error('Invalid cleanup task');
      const size = 2;
      const result = await cleanupExpiredArchives(env, task.date, size);
      const now = clock().toISOString();
      const writes = [finishTask(env, task, now)];
      if (result.dates === size || result.images === size) writes.unshift(enqueueTask(env, {
        key: `cleanup:${task.date}:${page + 1}`, type: 'cleanup', date: task.date, payload: { page: page + 1 },
      }, now, task));
      await env.DB.batch(writes);
      return;
    }
    case 'draw_check':
    case 'history_backfill':
      await finishTask(env, task, clock().toISOString(), 'deferred_no_parser').run();
  }
}

export async function runCollectionQueue(
  batch: MessageBatch<{ taskId: number }>, env: Env, clock: Clock = () => new Date(),
): Promise<void> {
  const [message, ...extra] = batch.messages;
  // Even a misconfigured delivery never processes more than one task in this invocation.
  for (const item of extra) item.retry({ delaySeconds: 30 });
  if (!message) return;
  const id = message.body?.taskId;
  if (!Number.isSafeInteger(id) || id < 1) {
    message.ack();
    return;
  }
  await withCollectionBudget(env, 'queue', async (counted) => {
    const task = await claimTask(counted, id, clock());
    if (task) {
      try {
        await processTask(counted, task, clock);
      } catch (error) {
        await failTask(counted, task, error, clock());
      }
    }
    message.ack();
  });
}

async function storeImageInternal(env: Env, sourceUrl: string, initialResponse?: Response): Promise<{
  imageId: number; sha256: string; objectKey: string; contentType: string;
  bytes: number; durationMs: number; peakChunkBytes: number; peakBufferedBytes: number;
}> {
  const config = imageConfig(env);
  const storeStarted = performance.now();
  let download: ImageDownload | undefined;
  try {
    download = await downloadImageToTemp(env, sourceUrl, config, initialResponse);
    const existing = await env.DB.prepare(
      'SELECT id,object_key AS objectKey,content_type AS contentType FROM images WHERE sha256=? AND is_deleted=0',
    ).bind(download.sha256).first<{ id: number; objectKey: string; contentType: string }>();
    if (existing && await env.IMAGES_BUCKET.head(existing.objectKey)) {
      await env.IMAGES_BUCKET.delete(download.tempKey).catch(() => undefined);
      return {
        imageId: existing.id,
        sha256: download.sha256,
        objectKey: existing.objectKey,
        contentType: existing.contentType,
        bytes: download.bytes,
        durationMs: Math.round(performance.now() - storeStarted),
        peakChunkBytes: download.metrics.peakChunkBytes,
        peakBufferedBytes: download.metrics.peakBufferedBytes,
      };
    }

    const objectKey = `images/${download.sha256.slice(0, 2)}/${download.sha256}`;
    const now = new Date().toISOString();
    const upload = await env.DB.prepare(`
      INSERT INTO image_uploads(sha256,temp_key,object_key,content_type,byte_size,source_url,status,created_at,updated_at,last_error)
      VALUES(?,?,?,?,?,?, 'staged',?,?,NULL)
      ON CONFLICT(sha256) DO UPDATE SET temp_key=excluded.temp_key,object_key=excluded.object_key,
        content_type=excluded.content_type,byte_size=excluded.byte_size,source_url=excluded.source_url,
        status='staged',updated_at=excluded.updated_at,last_error=NULL
      RETURNING sha256,temp_key,object_key,status
    `).bind(download.sha256, download.tempKey, objectKey, download.contentType, download.bytes, sourceUrl, now, now)
      .first<ImageUploadRow>();
    if (!upload) throw new Error('image upload ledger was not written');

    const stableObject = await env.IMAGES_BUCKET.head(objectKey);
    if (!stableObject || stableObject.size !== download.bytes) {
      const temporary = await env.IMAGES_BUCKET.get(download.tempKey);
      if (!temporary?.body) throw new Error('temporary image object is missing');
      await env.IMAGES_BUCKET.put(objectKey, temporary.body, {
        httpMetadata: { contentType: download.contentType, cacheControl: 'public, max-age=31536000, immutable' },
        customMetadata: { sourceUrl, sha256: download.sha256 },
      });
    }

    const committed = await env.DB.batch([
      env.DB.prepare(`
        INSERT INTO images(sha256,object_key,content_type,byte_size,source_url,created_at) VALUES(?,?,?,?,?,?)
        ON CONFLICT(sha256) DO UPDATE SET is_deleted=0,object_key=excluded.object_key,
          content_type=excluded.content_type,byte_size=excluded.byte_size,source_url=excluded.source_url
        RETURNING id
      `).bind(download.sha256, objectKey, download.contentType, download.bytes, sourceUrl, now),
      env.DB.prepare(`UPDATE image_uploads SET status='committed',temp_key=NULL,updated_at=?,last_error=NULL WHERE sha256=?`)
        .bind(now, download.sha256),
    ]);
    const row = committed[0]?.results?.[0] as { id?: number } | undefined;
    if (!row?.id) throw new Error('image index was not written');
    await env.IMAGES_BUCKET.delete(download.tempKey).catch(() => undefined);
    return {
      imageId: row.id,
      sha256: download.sha256,
      objectKey,
      contentType: download.contentType,
      bytes: download.bytes,
      durationMs: Math.round(performance.now() - storeStarted),
      peakChunkBytes: download.metrics.peakChunkBytes,
      peakBufferedBytes: download.metrics.peakBufferedBytes,
    };
  } catch (error) {
    const metrics = download?.metrics;
    if (metrics) console.warn('collection.image.commit', {
      url: sourceUrl,
      bytes: metrics.bytesDownloaded,
      peakChunkBytes: metrics.peakChunkBytes,
      peakBufferedBytes: metrics.peakBufferedBytes,
      durationMs: Math.round(performance.now() - storeStarted),
      contentType: metrics.contentType ?? null,
      error: error instanceof Error ? error.message : String(error),
    });
    // A completed R2 write is intentionally left for the upload ledger/orphan
    // reaper when D1 commit fails; deleting it here would lose recoverability.
    throw error;
  }
}

export async function storeImage(env: Env, sourceUrl: string): Promise<{
  imageId: number; sha256: string; objectKey: string; contentType: string;
  bytes: number; durationMs: number; peakChunkBytes: number; peakBufferedBytes: number;
}> {
  return storeImageInternal(env, sourceUrl);
}

// Test-only entry point used by the isolated preview fixture route. It still runs
// the complete bounded reader, incremental hash, R2 multipart upload and D1
// commit path, while avoiding a self-fetch to a Preview workers.dev hostname.
export async function storeImageFromResponse(env: Env, sourceUrl: string, response: Response): Promise<{
  imageId: number; sha256: string; objectKey: string; contentType: string;
  bytes: number; durationMs: number; peakChunkBytes: number; peakBufferedBytes: number;
}> {
  return storeImageInternal(env, sourceUrl, response);
}
