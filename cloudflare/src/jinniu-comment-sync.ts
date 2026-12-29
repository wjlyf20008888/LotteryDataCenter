import { storeImage } from './collector';
import type { Env } from './domain';
import { readEffectiveCurrentIssue } from './current-issue';
import { isCommentSchedulerEffective } from './collection-control';
import { recordResourceUsage } from './resource-monitor';

export interface JinniuCommentProfile {
  rootSelector: string;
  itemSelector: string;
  authorSelector: string;
  timeSelector: string;
  bodySelector: string;
  totalSelector: string;
  serviceSiteId: string;
}

export const JINNIU_COMMENT_PROFILE: JinniuCommentProfile = {
  rootSelector: '#lgyPl_v2_id',
  itemSelector: '.ecomment',
  authorSelector: '.ecommentauthor',
  timeSelector: '.ecommenttime',
  bodySelector: '.ecommentcontent',
  totalSelector: '#lgyPl_v2_comment_total',
  serviceSiteId: '67',
};

export type CommentCategory = 'current-lottery' | 'historical' | 'conversation' | 'advertisement' | 'unknown';

export interface CommentDraft {
  sourceCommentId?: string;
  replyToSourceCommentId?: string;
  identityKind: 'native-id' | 'fingerprint';
  author: string;
  postedAt: string;
  bodyText: string;
  bodyHtml?: string;
  issueNo?: number;
  category: CommentCategory;
  imageUrls: string[];
  likeCount?: number;
  sourceUrl: string;
}

export interface CommentCursor {
  schemaVersion: 1;
  pageUrl: string;
  lastCommentKey?: string;
  newestPostedAt?: string;
  updatedAt: string;
}

/** Public admin status only. Never pass the source URL or cursor identities to the view. */
export interface CommentReconciliationStatus {
  state: 'pending' | 'scanning' | 'blocked';
  nextDueAt: string | null;
  scanPage: number | null;
  lastTraversalEndedAt: string | null;
  coverageGapBefore: string | null;
}

export function readCommentReconciliationStatus(cursorJson: unknown): CommentReconciliationStatus | null {
  let cursor: unknown;
  try { cursor = typeof cursorJson === 'string' ? JSON.parse(cursorJson) : cursorJson; }
  catch { return null; }
  if (!cursor || typeof cursor !== 'object' || Array.isArray(cursor)) return null;
  const rec = (cursor as { reconciliation?: unknown }).reconciliation;
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return null;
  const r = rec as Record<string, unknown>;
  if (r.version !== 1 || (r.state !== 'pending' && r.state !== 'scanning' && r.state !== 'blocked')) return null;
  const time = (value: unknown): string | null => {
    if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)) return null;
    const date = new Date(value);
    return Number.isFinite(date.getTime()) && date.toISOString() === value ? value : null;
  };
  const scan = r.scan && typeof r.scan === 'object' && !Array.isArray(r.scan) ? r.scan as Record<string, unknown> : {};
  const page = scan.page;
  return {
    state: r.state, nextDueAt: time(r.nextDueAt),
    scanPage: Number.isSafeInteger(page) && Number(page) >= 1 && Number(page) <= 10000 ? Number(page) : null,
    lastTraversalEndedAt: time(r.lastTraversalEndedAt), coverageGapBefore: time(r.coverageGapBefore),
  };
}

export interface CommentSyncResult {
  status: 'completed' | 'partial' | 'failed' | 'busy' | 'disabled';
  runId?: string;
  pagesScanned: number;
  discovered: number;
  inserted: number;
  updated: number;
  deduplicated: number;
  continuations?: number;
  visibleTotal?: number;
  error?: string;
}

function clean(value: string): string {
  return value.replace(/\u00a0/g, ' ').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

function decodeHtml(value: string): string {
  return value.replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'");
}

function stripHtml(value: string): string {
  return clean(decodeHtml(value.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]*>/g, '')));
}

function imageUrlsFromHtml(value: string, sourceUrl: string): string[] {
  const urls: string[] = [];
  for (const match of value.matchAll(/<(?:img|source)\b[^>]*(?:data-src|data-original|src)=["']([^"']+)["'][^>]*>/gi)) {
    try { urls.push(new URL(match[1], sourceUrl).toString()); } catch { /* ignore malformed optional image URLs */ }
  }
  return [...new Set(urls)];
}

function issueFrom(text: string): number | undefined {
  const match = /(?:第\s*)?(\d{1,4})\s*期/gu.exec(text);
  return match ? Number(match[1]) : undefined;
}

function categoryFor(body: string, issueNo: number | undefined, currentIssue?: number): CommentCategory {
  if (/https?:\/\/|投注|返水|代理|开户链接|下载|扫码|联系我|点击.*(网址|链接)|推广|广告|备用网址/i.test(body)) return 'advertisement';
  if (currentIssue === undefined) return issueNo === undefined && /号码|生肖|开奖|特码|图库|资料/.test(body) ? 'conversation' : 'unknown';
  if (currentIssue !== undefined && issueNo === currentIssue) return 'current-lottery';
  if (issueNo !== undefined && issueNo < currentIssue) return 'historical';
  if (issueNo !== undefined) return 'unknown';
  return /号码|生肖|开奖|特码|图库|资料/.test(body) ? 'conversation' : 'unknown';
}

export function classifyCommentCategory(body: string, issueNo: number | undefined, currentIssue?: number): CommentCategory {
  return categoryFor(body, issueNo, currentIssue);
}

export async function reclassifyStoredComments(env: Env, currentIssue: number): Promise<number> {
  try {
    const checkpoint = await env.DB.prepare('SELECT current_issue AS currentIssue FROM comment_category_checkpoint WHERE id=1').first<{ currentIssue: number }>();
    if (checkpoint && Number(checkpoint.currentIssue) === currentIssue) return 0;
  } catch {
    // 0025 is additive. A mixed-version Worker falls back to the old safe
    // behavior until the checkpoint table is available.
  }
  const rows = await env.DB.prepare('SELECT id,body_text AS bodyText,issue_no AS issueNo,category FROM collection_comments ORDER BY id').all<{ id: number; bodyText: string; issueNo: number | null; category: string }>();
  const now = new Date().toISOString();
  const statements = (rows.results ?? []).flatMap((row) => {
    const body = String(row.bodyText ?? '');
    const issueNo = issueFrom(body);
    const category = categoryFor(body, issueNo, currentIssue);
    if ((row.issueNo == null ? null : Number(row.issueNo)) === (issueNo ?? null) && String(row.category ?? '') === category) return [];
    return [env.DB.prepare('UPDATE collection_comments SET issue_no=?,category=?,updated_at=? WHERE id=?')
      .bind(issueNo ?? null, category, now, Number(row.id))];
  });
  const startedAt = new Date().toISOString();
  for (let index = 0; index < statements.length; index += 80) {
    const results = await env.DB.batch(statements.slice(index, index + 80));
    await recordResourceUsage(env, 'comments.reclassify', results, startedAt, 'completed', { updated: statements.slice(index, index + 80).length });
  }
  try {
    await env.DB.prepare(`INSERT INTO comment_category_checkpoint(id,current_issue,updated_at) VALUES(1,?,?)
      ON CONFLICT(id) DO UPDATE SET current_issue=excluded.current_issue,updated_at=excluded.updated_at`).bind(currentIssue, now).run();
  } catch { /* 0025 not applied in an older local fixture */ }
  return statements.length;
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function pageUrl(base: string, page: number): string {
  const url = new URL(base);
  if (page > 1) url.searchParams.set('page', String(page));
  return url.toString();
}

function sourceRequestHeaders(requestUrl: string): HeadersInit {
  const origin = new URL(requestUrl).origin;
  return {
    accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
    referer: `${origin}/`,
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
  };
}

const COMMENT_REQUEST_TIMEOUT_MS = 10_000;

async function fetchCommentSource(requestUrl: string, init: RequestInit = {}): Promise<{ response: Response; text: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), COMMENT_REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(requestUrl, { ...init, signal: controller.signal });
    return { response, text: await response.text() };
  } catch (error) {
    if (controller.signal.aborted) throw errorWithRetryAfter('comment_request_timeout', 60);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function parseHtml(html: string, sourceUrl: string, profile: JinniuCommentProfile, currentIssue?: number): Promise<{ comments: CommentDraft[]; visibleTotal?: number }> {
  const comments: CommentDraft[] = [];
  let active: CommentDraft | undefined;
  const handler = new HTMLRewriter()
    .on(profile.itemSelector, {
      element(element) {
        const sourceCommentId = element.getAttribute('data-comment-id') ?? element.getAttribute('data-id') ?? element.getAttribute('id') ?? undefined;
        active = { sourceCommentId, identityKind: sourceCommentId ? 'native-id' : 'fingerprint', author: '', postedAt: '', bodyText: '', imageUrls: [], sourceUrl, category: 'unknown' };
        element.onEndTag(() => {
          if (active) {
            active.author = clean(active.author);
            active.postedAt = clean(active.postedAt);
            active.bodyText = clean(decodeHtml(active.bodyText));
            active.issueNo = issueFrom(active.bodyText);
            active.category = categoryFor(active.bodyText, active.issueNo, currentIssue);
            if (active.author && active.bodyText) comments.push(active);
            active = undefined;
          }
        });
      },
    })
    .on(profile.authorSelector, { text(text) { if (active) active.author += text.text; } })
    .on(profile.timeSelector, { text(text) { if (active) active.postedAt += text.text; } })
    .on(profile.bodySelector, { text(text) { if (active) active.bodyText += text.text; } })
    .on('img', { element(element) { if (active) { const value = element.getAttribute('src') ?? element.getAttribute('data-src'); if (value) active.imageUrls.push(new URL(value, sourceUrl).toString()); } } });
  await handler.transform(new Response(html)).text();
  const totalMatch = html.match(/id=["']lgyPl_v2_comment_total["'][^>]*>\s*([\d,]+)/i);
  const visibleTotal = totalMatch ? Number(totalMatch[1].replaceAll(',', '')) : undefined;
  return { comments, visibleTotal };
}

export function parseJinniuRecordJsonp(payload: string, sourceUrl: string, currentIssue?: number): { comments: CommentDraft[]; visibleTotal?: number; pageTotal?: number; nextPage?: number } {
  const json = payload.replace(/^\s*[^(]+\(/, '').replace(/\)\s*;?\s*$/, '');
  const value = JSON.parse(json) as { total?: number; page_total?: number; page?: number; data?: Array<Record<string, unknown>> };
  const data = Array.isArray(value.data) ? value.data : [];
  const parseItem = (item: Record<string, unknown>, replyToSourceCommentId?: string): CommentDraft => {
    const id = item.id == null ? undefined : String(item.id);
    const bodyHtml = typeof item.content === 'string' ? item.content : '';
    const bodyText = stripHtml(bodyHtml);
    const issueNo = issueFrom(bodyText);
    let imageUrls: string[] = [];
    if (typeof item.images === 'string') {
      try {
        const images = JSON.parse(item.images) as unknown;
        if (Array.isArray(images)) imageUrls = images.filter((image): image is string => typeof image === 'string').map((image) => new URL(image, sourceUrl).toString());
      } catch { /* malformed optional image metadata is ignored */ }
    }
    imageUrls = [...new Set([...imageUrls, ...imageUrlsFromHtml(bodyHtml, sourceUrl)])];
    return {
      sourceCommentId: id,
      ...(replyToSourceCommentId ? { replyToSourceCommentId } : {}),
      identityKind: id ? 'native-id' as const : 'fingerprint' as const,
      author: typeof item.username === 'string' ? clean(item.username) : '',
      postedAt: typeof item.time === 'number' ? new Date(item.time * 1000).toISOString() : '',
      bodyText,
      bodyHtml,
      issueNo,
      category: categoryFor(bodyText, issueNo, currentIssue),
      imageUrls,
      likeCount: typeof item.top === 'number' ? item.top : undefined,
      sourceUrl,
    };
  };
  const comments: CommentDraft[] = [];
  for (const item of data) {
    const parentId = item.id == null ? undefined : String(item.id);
    const parent = parseItem(item);
    if (parent.author && parent.bodyText && parent.postedAt) comments.push(parent);
    if (Array.isArray(item.reference_data)) {
      for (const reference of item.reference_data) {
        if (!reference || typeof reference !== 'object') continue;
        const reply = parseItem(reference as Record<string, unknown>, parentId);
        if (reply.author && reply.bodyText && reply.postedAt) comments.push(reply);
      }
    }
  }
  const page = Number(value.page ?? 1);
  const pageTotal = Number(value.page_total ?? 1);
  return { comments, visibleTotal: Number(value.total ?? 0), pageTotal, nextPage: page < pageTotal ? page + 1 : undefined };
}

async function discoverCommentServer(pageUrl: string): Promise<{ server: string; pageHtml: string }> {
  const pageResult = await fetchCommentSource(pageUrl, { redirect: 'manual', headers: sourceRequestHeaders(pageUrl) });
  if (!pageResult.response.ok) throw new Error(`comment_page_${pageResult.response.status}`);
  const pageHtml = pageResult.text;
  const encoded = pageHtml.match(/["']?configUrls["']?\s*:\s*decodeURIComponent\(atob\(["']([^"']+)["']\)\)/i)?.[1];
  if (!encoded) throw new Error('comment_server_config_missing');
  const candidates = decodeURIComponent(atob(encoded)).split(',').map((value) => value.trim()).filter(Boolean);
  for (const candidate of candidates) {
    if (!/^https:\/\//i.test(candidate)) continue;
    const server = candidate.endsWith('/') ? `${candidate}com/` : `${candidate}/com/`;
    try {
      const probe = await fetchCommentSource(server, { redirect: 'manual', headers: sourceRequestHeaders(pageUrl) });
      if (probe.response.ok) return { server, pageHtml };
    } catch { /* try the next server listed by the source page */ }
  }
  throw new Error('comment_server_unavailable');
}

function retryAfterSeconds(value: string | null, now: Date): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(3600, Math.ceil(seconds));
  const date = Date.parse(value);
  if (!Number.isNaN(date)) return Math.min(3600, Math.max(0, Math.ceil((date - now.getTime()) / 1000)));
  return undefined;
}

function errorWithRetryAfter(message: string, retryAfterSeconds?: number): Error & { retryAfterSeconds?: number } {
  const error = new Error(message) as Error & { retryAfterSeconds?: number };
  error.retryAfterSeconds = retryAfterSeconds;
  return error;
}

export function nextCommentBackoffSeconds(previousSeconds = 0, retryAfter?: number): number {
  return Math.min(3600, Math.max(retryAfter ?? 0, previousSeconds > 0 ? previousSeconds * 2 : 60));
}

export function filterComment(draft: CommentDraft, rules: Record<string, unknown>): { state: 'accepted' | 'blocked' | 'pending'; reason?: string } {
  const blocklist = Array.isArray(rules.blocklist) ? rules.blocklist.filter((value): value is string => typeof value === 'string') : [];
  const watchlist = Array.isArray(rules.watchlist) ? rules.watchlist.filter((value): value is string => typeof value === 'string') : [];
  const include = Array.isArray(rules.includeKeywords) ? rules.includeKeywords.filter((value): value is string => typeof value === 'string') : [];
  const exclude = Array.isArray(rules.excludeKeywords) ? rules.excludeKeywords.filter((value): value is string => typeof value === 'string') : [];
  const includeRegex = Array.isArray(rules.includeRegex) ? rules.includeRegex.filter((value): value is string => typeof value === 'string') : [];
  const excludeRegex = Array.isArray(rules.excludeRegex) ? rules.excludeRegex.filter((value): value is string => typeof value === 'string') : [];
  const haystack = `${draft.author}\n${draft.bodyText}`;
  const regexMatch = (patterns: string[]): { matched: boolean; invalid: boolean } => {
    let invalid = false;
    const matched = patterns.some((pattern) => {
      try { return new RegExp(pattern, 'iu').test(haystack); } catch { invalid = true; return false; }
    });
    return { matched, invalid };
  };
  if (blocklist.includes(draft.author)) return { state: 'blocked', reason: 'blocklist' };
  if (draft.category === 'advertisement') return { state: 'blocked', reason: 'advertisement' };
  if (exclude.some((word) => word && haystack.includes(word))) return { state: 'blocked', reason: 'exclude-keyword' };
  const excludedByRegex = regexMatch(excludeRegex);
  if (excludedByRegex.invalid) return { state: 'pending', reason: 'invalid-regex' };
  if (excludedByRegex.matched) return { state: 'blocked', reason: 'exclude-regex' };
  if (watchlist.includes(draft.author)) return { state: 'accepted', reason: 'watchlist' };
  const includedByRegex = regexMatch(includeRegex);
  if (includedByRegex.invalid) return { state: 'pending', reason: 'invalid-regex' };
  const included = include.some((word) => word && haystack.includes(word)) || includedByRegex.matched;
  if ((include.length || includeRegex.length) && !included) return { state: 'pending', reason: 'include-keyword-missing' };
  return { state: 'accepted' };
}

function isCommentAttachmentUrl(raw: string, env: Env): boolean {
  let url: URL;
  try { url = new URL(raw); } catch { return false; }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || (url.port && url.port !== '443')) return false;
  const allowedHosts = new Set((env.IMAGE_ALLOWED_HOSTS ?? '').split(',').map((host) => host.trim().toLowerCase()).filter(Boolean));
  if (!allowedHosts.has(url.hostname.toLowerCase())) return false;
  const identity = `${url.pathname} ${url.search}`.toLowerCase();
  return !/(?:avatar|head|face|emoji|emotion|smile|icon|logo|qrcode|qr-code|banner|advert|ad\b)/i.test(identity);
}

async function persistCommentImageWithRetry(env: Env, sourceUrl: string): Promise<{ imageId: number }> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const image = await storeImage(env, sourceUrl);
      return { imageId: image.imageId };
    } catch (error) {
      lastError = error;
      if (attempt < 2) await new Promise<void>((resolve) => setTimeout(resolve, 50 * 2 ** attempt));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function loadRules(env: Env, sourceId: number, columnId: number): Promise<Record<string, unknown>> {
  const row = await env.DB.prepare('SELECT rules_json AS rulesJson FROM comment_filter_rules WHERE source_id=? AND column_id=?').bind(sourceId, columnId).first<{ rulesJson: string }>();
  if (!row) return {};
  try { const parsed = JSON.parse(row.rulesJson) as unknown; return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}; } catch { return {}; }
}

export async function syncJinniuComments(env: Env, sourceId: number, columnId: number, options: { currentIssue?: number; maxPages?: number; maxComments?: number; now?: Date; trigger?: 'manual' | 'scheduled' } = {}): Promise<CommentSyncResult> {
  // The independent comment switch controls only the scheduled trigger. A
  // manual admin invocation is an explicit, authenticated operation and must
  // remain available while automatic comment polling is disabled.
  if ((options.trigger ?? 'scheduled') === 'scheduled' && !await isCommentSchedulerEffective(env)) {
    return { status: 'disabled', pagesScanned: 0, discovered: 0, inserted: 0, updated: 0, deduplicated: 0 };
  }
  const effectiveCurrentIssue = options.currentIssue ?? await readEffectiveCurrentIssue(env, options.now ?? new Date());
  if (effectiveCurrentIssue !== undefined) await reclassifyStoredComments(env, effectiveCurrentIssue);
  const source = await env.DB.prepare('SELECT base_url AS baseUrl FROM sources WHERE id=? AND is_enabled=1').bind(sourceId).first<{ baseUrl: string }>();
  const column = await env.DB.prepare('SELECT list_url AS listUrl FROM source_columns WHERE id=? AND source_id=? AND is_enabled=1').bind(columnId, sourceId).first<{ listUrl: string }>();
  if (!source || !column) return { status: 'failed', pagesScanned: 0, discovered: 0, inserted: 0, updated: 0, deduplicated: 0, error: 'source_or_column_missing' };
  const host = new URL(source.baseUrl).hostname;
  const list = new URL(column.listUrl);
  if (list.hostname !== host || list.pathname !== '/pinglun.html') return { status: 'failed', pagesScanned: 0, discovered: 0, inserted: 0, updated: 0, deduplicated: 0, error: 'comment_endpoint_host_mismatch' };
  const now = options.now ?? new Date();
  const nowIso = now.toISOString();
  await env.DB.prepare(`INSERT INTO comment_sync_state(source_id,column_id,updated_at) VALUES(?,?,?) ON CONFLICT(source_id,column_id) DO NOTHING`).bind(sourceId, columnId, nowIso).run();
  const stale = new Date(now.getTime() - 10 * 60_000).toISOString();
  // A Worker can be terminated between two D1 writes, so the normal catch
  // block is not sufficient to release the old running marker. Recover only
  // rows that are older than the existing stale window; a live invocation is
  // never cleared by this path.
  await env.DB.batch([
    env.DB.prepare(`UPDATE comment_sync_runs SET status='failed',last_error='stale_run_recovered',finished_at=?
      WHERE source_id=? AND column_id=? AND status='running' AND started_at<?`).bind(nowIso, sourceId, columnId, stale),
    env.DB.prepare(`UPDATE comment_sync_state SET status='idle',last_error='stale_run_recovered',backoff_seconds=0,next_run_at=NULL,updated_at=?
      WHERE source_id=? AND column_id=? AND status='running' AND updated_at<?`).bind(nowIso, sourceId, columnId, stale),
  ]);
  const runId = crypto.randomUUID();
  const claimed = await env.DB.prepare(`UPDATE comment_sync_state SET status='running',updated_at=?,last_error=NULL WHERE source_id=? AND column_id=? AND (status!='running' OR updated_at<?)`).bind(nowIso, sourceId, columnId, stale).run();
  if (claimed.meta.changes !== 1) return { status: 'busy', pagesScanned: 0, discovered: 0, inserted: 0, updated: 0, deduplicated: 0 };
  await env.DB.prepare('INSERT INTO comment_sync_runs(run_id,source_id,column_id,status,started_at) VALUES(?,?,?,?,?)').bind(runId, sourceId, columnId, 'running', nowIso).run();
  const rules = await loadRules(env, sourceId, columnId);
  const cursorRow = await env.DB.prepare('SELECT cursor_json AS cursorJson FROM comment_sync_state WHERE source_id=? AND column_id=?').bind(sourceId, columnId).first<{ cursorJson: string }>();
  let cursor: CommentCursor = { schemaVersion: 1, pageUrl: list.toString(), updatedAt: nowIso };
  try { if (cursorRow?.cursorJson) cursor = { ...cursor, ...(JSON.parse(cursorRow.cursorJson) as Partial<CommentCursor>) }; } catch { /* reset only malformed cursor */ }
  const maxPages = Math.max(1, Math.min(10, options.maxPages ?? 3));
  // D1 writes, reply linking and optional image publication are deliberately
  // bounded per invocation.  A small batch finishes before the Worker wall
  // clock, while the persisted cursor lets the next invocation overlap from
  // the newest boundary without importing the full historical comment set.
  const maxComments = Math.max(1, Math.min(50, options.maxComments ?? 20));
  let inserted = 0; let updated = 0; let deduplicated = 0; let discovered = 0; let imageDiscovered = 0; let imageUploaded = 0; let imageFailed = 0; let imageLastError: string | undefined;
  let visibleTotal: number | undefined; let lastKey: string | undefined; let newestPostedAt: string | undefined; let page = 1; let pagesScanned = 0;
  let scanComplete = false;
  let batchLimitReached = false;
  const deadline = Date.now() + 25_000;
  const ensureWithinBudget = (): void => {
    if (Date.now() > deadline) throw new Error('comment_sync_time_budget_exceeded');
  };
  const heartbeat = async (): Promise<void> => {
    ensureWithinBudget();
    const result = await env.DB.prepare(`UPDATE comment_sync_state SET updated_at=? WHERE source_id=? AND column_id=? AND status='running'`).bind(new Date().toISOString(), sourceId, columnId).run();
    if (result.meta.changes !== 1) throw new Error('comment_sync_lease_lost');
  };
  try {
    const { server } = await discoverCommentServer(list.toString());
    let lastId: string | undefined;
    let lastTop: number | undefined;
    for (; page <= maxPages; page += 1) {
      await heartbeat();
      const url = new URL(`${server}record.html`);
      url.searchParams.set('callback', 'codexCommentResponse');
      url.searchParams.set('orderby', 'plid');
      url.searchParams.set('id', JINNIU_COMMENT_PROFILE.serviceSiteId);
      url.searchParams.set('classid', '0');
      url.searchParams.set('id2', '');
      url.searchParams.set('key_word', '');
      url.searchParams.set('key_msg_word', '');
      if (page > 1) { url.searchParams.set('page', String(page)); if (lastId) url.searchParams.set('lastid', lastId); if (lastTop !== undefined) url.searchParams.set('last_top', String(lastTop)); }
      const result = await fetchCommentSource(url.toString(), { redirect: 'manual', headers: sourceRequestHeaders(list.toString()) });
      if (!result.response.ok) throw errorWithRetryAfter(`comment_record_${result.response.status}`, retryAfterSeconds(result.response.headers.get('retry-after'), now));
      const parsed = parseJinniuRecordJsonp(result.text, url.toString(), effectiveCurrentIssue);
      visibleTotal = parsed.visibleTotal ?? visibleTotal;
      pagesScanned = page;
      if (!parsed.comments.length) { scanComplete = true; break; }
      let reachedCursor = false;
      const pending: Array<{ draft: CommentDraft; key: string; decision: ReturnType<typeof filterComment>; contentHash: string }> = [];
      for (const draft of parsed.comments) {
        ensureWithinBudget();
        const key = draft.sourceCommentId ? `native:${draft.sourceCommentId}` : `fingerprint:${await sha256Hex(`${draft.author}\0${draft.postedAt}\0${draft.bodyText}`)}`;
        // The persisted boundary must remain observable even when the batch
        // limit has been reached. Otherwise every invocation stops just before
        // the boundary and can never transition from partial to completed.
        if (cursor.lastCommentKey && key === cursor.lastCommentKey) {
          reachedCursor = true;
          break;
        }
        if (discovered >= maxComments) {
          // Reaching the per-invocation batch size is an expected checkpoint,
          // not a source failure. The cursor was persisted after the previous
          // comment, so the next invocation can continue from this boundary.
          batchLimitReached = true;
          break;
        }
        const decision = filterComment(draft, rules);
        const contentHash = await sha256Hex(`${draft.author}\0${draft.postedAt}\0${draft.bodyText}`);
        // Collect one page/batch in memory. Existing rows are read once and
        // unchanged rows are ignored by the conditional upsert below.
        pending.push({ draft, key, decision, contentHash });
        if (pending.length >= maxComments) { batchLimitReached = true; break; }
      }
      if (pending.length) {
        const keys = pending.map((item) => item.key);
        const existingRows = await env.DB.prepare(`SELECT id,comment_key AS commentKey,content_hash AS contentHash FROM collection_comments WHERE source_id=? AND column_id=? AND comment_key IN (${keys.map(() => '?').join(',')})`).bind(sourceId, columnId, ...keys).all<{ id: number; commentKey: string; contentHash: string }>();
        const existing = new Map((existingRows.results ?? []).map((row) => [String(row.commentKey), row]));
        for (const item of pending) {
          const previous = existing.get(item.key);
          if (!previous) inserted += 1;
          else if (previous.contentHash === item.contentHash) deduplicated += 1;
          else updated += 1;
        }
        const upserts = pending.map(({ draft, key, decision, contentHash }) => env.DB.prepare(`INSERT INTO collection_comments(source_id,column_id,source_comment_id,identity_kind,comment_key,author,posted_at,body_text,body_html,issue_no,category,filter_state,filter_reason,like_count,source_url,content_hash,created_at,updated_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(source_id,column_id,comment_key) DO UPDATE SET author=excluded.author,posted_at=excluded.posted_at,body_text=excluded.body_text,body_html=excluded.body_html,issue_no=excluded.issue_no,category=excluded.category,filter_state=excluded.filter_state,filter_reason=excluded.filter_reason,like_count=excluded.like_count,source_url=excluded.source_url,content_hash=excluded.content_hash,updated_at=excluded.updated_at
          WHERE collection_comments.content_hash<>excluded.content_hash OR collection_comments.author<>excluded.author OR collection_comments.posted_at<>excluded.posted_at OR collection_comments.issue_no IS NOT excluded.issue_no OR collection_comments.category<>excluded.category OR collection_comments.filter_state<>excluded.filter_state OR collection_comments.filter_reason IS NOT excluded.filter_reason OR collection_comments.like_count IS NOT excluded.like_count OR collection_comments.body_html IS NOT excluded.body_html`).bind(sourceId, columnId, draft.sourceCommentId ?? null, draft.identityKind, key, draft.author, draft.postedAt, draft.bodyText, draft.bodyHtml ?? null, draft.issueNo ?? null, draft.category, decision.state, decision.reason ?? null, draft.likeCount ?? null, draft.sourceUrl, contentHash, nowIso, nowIso));
        const upsertResults = await env.DB.batch(upserts);
        await recordResourceUsage(env, 'comments.sync.upsert', upsertResults, nowIso, 'completed', { sourceId, columnId, batchSize: pending.length });
        const savedRows = await env.DB.prepare(`SELECT id,comment_key AS commentKey,source_comment_id AS sourceCommentId FROM collection_comments WHERE source_id=? AND column_id=? AND comment_key IN (${keys.map(() => '?').join(',')})`).bind(sourceId, columnId, ...keys).all<{ id: number; commentKey: string; sourceCommentId: string | null }>();
        const saved = new Map((savedRows.results ?? []).map((row) => [String(row.commentKey), row]));
        for (const item of pending) {
          const comment = saved.get(item.key);
          if (comment && item.draft.replyToSourceCommentId) {
            const parent = await env.DB.prepare('SELECT id FROM collection_comments WHERE source_id=? AND column_id=? AND source_comment_id=?').bind(sourceId, columnId, item.draft.replyToSourceCommentId).first<{ id: number }>();
            if (parent) await env.DB.prepare('UPDATE collection_comments SET reply_to_id=? WHERE id=? AND (reply_to_id IS NOT ? OR reply_to_id IS NULL)').bind(parent.id, comment.id, parent.id).run();
          }
          discovered += 1; lastKey = item.key; newestPostedAt = item.draft.postedAt;
          if (comment && item.decision.state !== 'blocked') for (const [sortOrder, imageUrl] of item.draft.imageUrls.entries()) {
          if (!isCommentAttachmentUrl(imageUrl, env)) continue;
          imageDiscovered += 1;
          try {
            const image = await persistCommentImageWithRetry(env, imageUrl);
            await env.DB.prepare('INSERT OR IGNORE INTO comment_images(comment_id,image_id,sort_order) VALUES(?,?,?)').bind(comment.id, image.imageId, sortOrder).run();
            imageUploaded += 1;
          } catch (error) {
            imageFailed += 1;
            imageLastError = error instanceof Error ? error.message : String(error);
          }
          }
        }
        // Advance the cursor only after the whole D1 comment batch has been
        // committed. Images remain independently retryable.
        await env.DB.prepare(`UPDATE comment_sync_state SET cursor_json=?,updated_at=? WHERE source_id=? AND column_id=? AND status='running'`)
          .bind(JSON.stringify({ schemaVersion: 1, pageUrl: list.toString(), lastCommentKey: lastKey, newestPostedAt, updatedAt: nowIso }), nowIso, sourceId, columnId).run();
      }
      if (reachedCursor) { scanComplete = true; break; }
      if (batchLimitReached) break;
      const tail = parsed.comments[parsed.comments.length - 1];
      lastId = tail.sourceCommentId;
      lastTop = tail.likeCount;
      await heartbeat();
      if (!parsed.nextPage) { scanComplete = true; break; }
    }
    const nextCursor: CommentCursor = { schemaVersion: 1, pageUrl: list.toString(), lastCommentKey: lastKey ?? cursor.lastCommentKey, newestPostedAt: newestPostedAt ?? cursor.newestPostedAt, updatedAt: nowIso };
    if (!scanComplete) {
      const normalBatchCheckpoint = batchLimitReached;
      const backoffSeconds = normalBatchCheckpoint ? 0 : nextCommentBackoffSeconds(0);
      const nextRunAt = new Date(now.getTime() + (normalBatchCheckpoint ? 60 : backoffSeconds) * 1000).toISOString();
      await env.DB.batch([
        env.DB.prepare(`UPDATE comment_sync_state SET status='backoff',cursor_json=?,last_error=?,backoff_seconds=?,next_run_at=?,updated_at=? WHERE source_id=? AND column_id=?`).bind(JSON.stringify(nextCursor), normalBatchCheckpoint ? null : 'comment_page_budget_exceeded', backoffSeconds, nextRunAt, nowIso, sourceId, columnId),
        env.DB.prepare(`UPDATE comment_sync_runs SET status='partial',pages_scanned=?,discovered_count=?,inserted_count=?,updated_count=?,image_discovered_count=?,image_uploaded_count=?,image_failed_count=?,last_error=?,finished_at=? WHERE run_id=?`).bind(pagesScanned, discovered, inserted, updated, imageDiscovered, imageUploaded, imageFailed, normalBatchCheckpoint ? null : 'comment_page_budget_exceeded', nowIso, runId),
      ]);
      return normalBatchCheckpoint
        ? { status: 'partial', runId, pagesScanned, discovered, inserted, updated, deduplicated, visibleTotal }
        : { status: 'partial', runId, pagesScanned, discovered, inserted, updated, deduplicated, visibleTotal, error: 'comment_page_budget_exceeded' };
    }
    if (imageFailed > 0) {
      const backoffSeconds = nextCommentBackoffSeconds(0);
      const nextRunAt = new Date(now.getTime() + backoffSeconds * 1000).toISOString();
      await env.DB.batch([
        env.DB.prepare(`UPDATE comment_sync_state SET status='backoff',cursor_json=?,last_error=?,backoff_seconds=?,next_run_at=?,updated_at=? WHERE source_id=? AND column_id=?`).bind(JSON.stringify(nextCursor), imageLastError ?? 'comment image upload failed', backoffSeconds, nextRunAt, nowIso, sourceId, columnId),
        env.DB.prepare(`UPDATE comment_sync_runs SET status='partial',pages_scanned=?,discovered_count=?,inserted_count=?,updated_count=?,image_discovered_count=?,image_uploaded_count=?,image_failed_count=?,last_error=?,finished_at=? WHERE run_id=?`).bind(pagesScanned, discovered, inserted, updated, imageDiscovered, imageUploaded, imageFailed, imageLastError ?? 'comment image upload failed', nowIso, runId),
      ]);
      return { status: 'partial', runId, pagesScanned, discovered, inserted, updated, deduplicated, visibleTotal, error: imageLastError ?? 'comment image upload failed' };
    }
    await env.DB.batch([
      env.DB.prepare(`UPDATE comment_sync_state SET status='idle',cursor_json=?,last_success_at=?,next_run_at=NULL,backoff_seconds=0,updated_at=? WHERE source_id=? AND column_id=?`).bind(JSON.stringify(nextCursor), nowIso, nowIso, sourceId, columnId),
      env.DB.prepare(`UPDATE comment_sync_runs SET status='completed',pages_scanned=?,discovered_count=?,inserted_count=?,updated_count=?,image_discovered_count=?,image_uploaded_count=?,image_failed_count=0,finished_at=? WHERE run_id=?`).bind(pagesScanned, discovered, inserted, updated, imageDiscovered, imageUploaded, nowIso, runId),
    ]);
    return { status: 'completed', runId, pagesScanned, discovered, inserted, updated, deduplicated, visibleTotal };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const previous = await env.DB.prepare('SELECT backoff_seconds AS backoffSeconds FROM comment_sync_state WHERE source_id=? AND column_id=?').bind(sourceId, columnId).first<{ backoffSeconds: number }>();
    const requestedBackoff = error && typeof error === 'object' && 'retryAfterSeconds' in error && typeof (error as { retryAfterSeconds?: unknown }).retryAfterSeconds === 'number'
      ? Number((error as { retryAfterSeconds: number }).retryAfterSeconds) : undefined;
    const backoffSeconds = nextCommentBackoffSeconds(Number(previous?.backoffSeconds ?? 0), requestedBackoff);
    const nextRunAt = new Date(now.getTime() + backoffSeconds * 1000).toISOString();
    const recoveryCursor: CommentCursor = {
      schemaVersion: 1,
      pageUrl: list.toString(),
      lastCommentKey: lastKey ?? cursor.lastCommentKey,
      newestPostedAt: newestPostedAt ?? cursor.newestPostedAt,
      updatedAt: nowIso,
    };
    const resumable = message === 'comment_sync_time_budget_exceeded' || message === 'comment_batch_budget_exceeded';
    await env.DB.batch([
      env.DB.prepare(`UPDATE comment_sync_state SET status='backoff',cursor_json=?,last_error=?,backoff_seconds=?,next_run_at=?,updated_at=? WHERE source_id=? AND column_id=?`).bind(JSON.stringify(recoveryCursor), message.slice(0, 500), backoffSeconds, nextRunAt, nowIso, sourceId, columnId),
      env.DB.prepare(`UPDATE comment_sync_runs SET status=?,pages_scanned=?,discovered_count=?,inserted_count=?,updated_count=?,image_discovered_count=?,image_uploaded_count=?,image_failed_count=?,last_error=?,finished_at=? WHERE run_id=?`).bind(resumable ? 'partial' : 'failed', pagesScanned, discovered, inserted, updated, imageDiscovered, imageUploaded, imageFailed, message.slice(0, 500), nowIso, runId),
    ]);
    return { status: resumable ? 'partial' : 'failed', runId, pagesScanned, discovered, inserted, updated, deduplicated, error: message };
  }
}
