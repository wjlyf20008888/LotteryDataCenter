import { MAX_FLAT_COMMENT_PAGE, runnerCommentHash, runnerCommentKey, type RunnerComment, type RunnerCommentPage } from './comment-runner-parser.js';

export interface KnownComment { contentHash: string; likeCount: number | null; imageUrls: string[] }

export interface CommentScan {
  page: number;
  lastId?: string;
  lastTop?: number;
  offset: number;
  anchorKey?: string;
  newestKey?: string;
  newestPostedAt?: string;
  legacy?: true;
  retentionCutoff?: string;
  searchingBoundary?: true;
  boundaryPage?: number;
  boundarySeen?: true;
  restartCount?: number;
}

export interface CommentCursor {
  schemaVersion: 1;
  runnerVersion?: 1;
  pageUrl: string;
  lastCommentKey?: string;
  newestPostedAt?: string;
  updatedAt?: string;
  scan?: CommentScan;
}

export interface ScanOptions {
  cursor: CommentCursor | null;
  listUrl: string;
  maxPages: number;
  maxComments: number;
  deadline: number;
  now?: () => number;
  /** UTC start of the retained Beijing calendar day, supplied only when retention is enabled.
   * Applies to migration and normal scans despite the historical field name. */
  legacyRetentionCutoff?: string;
  prepareComment?: (comment: RunnerComment) => Promise<boolean>;
  lookupKnown?: (keys: string[]) => Promise<Map<string, KnownComment>>;
  readPage: (page: number, lastId?: string, lastTop?: number) => Promise<RunnerCommentPage>;
}

// A migration must never turn a missing watermark into an unbounded history import.
// The page limit applies across invocations because the page is persisted in the cursor.
const LEGACY_MAX_PAGES = 10;
const BOUNDARY_SEARCH_MAX_PAGES = 100;
const RETENTION_SCAN_MAX_PAGES = 100;
const MAX_EXAMINED_PER_RUN = 250;
const LOOKUP_CHUNK_SIZE = 50;
const MAX_ANCHOR_RESTARTS = 3;

function validBoundary(key: string | undefined): key is string {
  return typeof key === 'string' && (/^native:[A-Za-z0-9_.:-]{1,200}$/.test(key) || /^fingerprint:[a-f0-9]{64}$/.test(key));
}

function cutoffTime(value: string | undefined, now: number): number | undefined {
  if (value === undefined) return undefined;
  const time = Date.parse(value);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== value || time > now) {
    throw new Error('comment_legacy_retention_unverified');
  }
  return time;
}

export interface ScanResult {
  status: 'completed' | 'partial';
  comments: RunnerComment[];
  cursor: CommentCursor;
  statistics: { pagesScanned: number; discovered: number; deduplicated: number };
}

function validateCursor(cursor: CommentCursor | null, listUrl: string): void {
  if (!cursor) return;
  if (cursor.schemaVersion !== 1 || cursor.pageUrl !== listUrl) throw new Error('invalid_comment_cursor');
  const scan = cursor.scan;
  if (scan && (!Number.isSafeInteger(scan.page) || scan.page < 1 || scan.page > 10000
    || !Number.isSafeInteger(scan.offset) || scan.offset < 0 || scan.offset > 10000
    || (scan.offset > 0 && !scan.anchorKey) || (scan.legacy !== undefined && scan.legacy !== true)
    || (scan.lastTop !== undefined && !Number.isSafeInteger(scan.lastTop))
    || (scan.searchingBoundary !== undefined && scan.searchingBoundary !== true)
    || (scan.boundarySeen !== undefined && scan.boundarySeen !== true)
    || (scan.restartCount !== undefined && (!Number.isSafeInteger(scan.restartCount) || scan.restartCount < 0 || scan.restartCount > MAX_ANCHOR_RESTARTS))
    || (scan.boundaryPage !== undefined && (!Number.isSafeInteger(scan.boundaryPage) || scan.boundaryPage < 1 || scan.boundaryPage > 10000)))) throw new Error('invalid_comment_scan');
}

/** The old high-water mark stays fixed until the whole scan reaches it or the source end. */
export async function scanRunnerComments(options: ScanOptions): Promise<ScanResult> {
  const { cursor, listUrl, readPage, deadline } = options;
  const now = options.now ?? Date.now;
  if (!Number.isSafeInteger(options.maxPages) || options.maxPages < 1 || options.maxPages > 10
    || !Number.isSafeInteger(options.maxComments) || options.maxComments < 1 || options.maxComments > 50) {
    throw new Error('invalid_comment_limits');
  }
  validateCursor(cursor, listUrl);
  // The old cursor records the last processed item of a head-first scan.
  // Verify that identity in storage before using it as the migration boundary.
  const legacy = !cursor || cursor.runnerVersion !== 1 || cursor.scan?.legacy === true || !cursor.lastCommentKey;
  const resumingLegacy = cursor?.runnerVersion === 1 && cursor.scan?.legacy === true;
  const legacyBoundary = legacy ? cursor?.lastCommentKey : undefined;
  if (legacyBoundary !== undefined && !validBoundary(legacyBoundary)) throw new Error('comment_legacy_key_invalid');
  let scan: CommentScan = legacy && !resumingLegacy
    ? { page: 1, offset: 0, legacy: true }
    : { ...(cursor?.scan ?? { page: 1, offset: 0 }) };
  const boundary = cursor?.lastCommentKey;
  if (legacy && !options.lookupKnown) throw new Error('comment_legacy_lookup_required');
  {
    const progressed = scan.page !== 1 || scan.offset !== 0 || scan.newestKey !== undefined;
    // Pin the cutoff for every continuation. A moving cutoff can omit comments
    // that were in scope when the migration began.
    if (resumingLegacy && progressed && !scan.retentionCutoff && options.legacyRetentionCutoff !== undefined) {
      throw new Error('comment_legacy_retention_unverified');
    }
    const cutoff = scan.retentionCutoff ?? options.legacyRetentionCutoff;
    cutoffTime(cutoff, now());
    const currentCutoff = cutoffTime(options.legacyRetentionCutoff, now());
    if (scan.retentionCutoff && currentCutoff !== undefined && currentCutoff < Date.parse(scan.retentionCutoff)) {
      throw new Error('comment_legacy_retention_unverified');
    }
    if (cutoff !== undefined) scan.retentionCutoff = cutoff;
    if (legacy && !legacyBoundary && !cutoff) throw new Error('comment_legacy_scope_missing');
  }
  // A later claim may have a newer cutoff. Never reinsert comments that have
  // expired since the checkpoint, even while preserving its original scope.
  const retentionTimes = [cutoffTime(scan.retentionCutoff, now()), cutoffTime(options.legacyRetentionCutoff, now())]
    .filter((value): value is number => value !== undefined);
  const retentionTime = retentionTimes.length ? Math.max(...retentionTimes) : undefined;
  if (legacy && legacyBoundary && !scan.boundaryPage && !scan.searchingBoundary) {
    // Locate the saved key before writing. A deleted source key must not
    // cause a historical import while the runner searches for it.
    scan = { page: 1, offset: 0, legacy: true, searchingBoundary: true, retentionCutoff: scan.retentionCutoff,
      restartCount: scan.restartCount };
  }
  if (scan.searchingBoundary) {
    if (scan.page > BOUNDARY_SEARCH_MAX_PAGES) throw new Error('comment_legacy_search_limit');
    if (!legacyBoundary || !await options.lookupKnown!([legacyBoundary]).then((found) => found.has(legacyBoundary))) {
      throw new Error('comment_legacy_key_not_stored');
    }
  }
  const pageLimit = retentionTime !== undefined ? RETENTION_SCAN_MAX_PAGES
    : scan.boundaryPage ? Math.min(10000, scan.boundaryPage + LEGACY_MAX_PAGES) : LEGACY_MAX_PAGES;
  if (!scan.searchingBoundary && scan.page > pageLimit) {
    throw new Error(legacy ? 'comment_legacy_collection_limit' : 'comment_resume_anchor_missing');
  }
  const comments: RunnerComment[] = [];
  const keys = new Set<string>();
  const imageUrls = new Set<string>();
  let serializedBytes = 0;
  let examined = 0;
  const examinedLimit = Math.min(MAX_EXAMINED_PER_RUN, options.maxComments * 5);
  const statistics = { pagesScanned: 0, discovered: 0, deduplicated: 0 };
  let progress = false;
  const finish = (status: 'completed' | 'partial'): ScanResult => ({
    status, comments, statistics,
    cursor: {
      schemaVersion: 1, runnerVersion: 1, pageUrl: listUrl,
      lastCommentKey: status === 'completed' ? scan.newestKey ?? (legacy ? undefined : boundary) : boundary,
      newestPostedAt: status === 'completed' ? scan.newestPostedAt ?? cursor?.newestPostedAt : cursor?.newestPostedAt,
      ...(status === 'partial' ? { scan } : {}),
      updatedAt: new Date(now()).toISOString(),
    },
  });
  while (statistics.pagesScanned < Math.min(options.maxPages, 3)) {
    if (now() >= deadline) {
      if (!progress) throw new Error('comment_time_budget_exceeded');
      return finish('partial');
    }
    let page: RunnerCommentPage;
    try { page = await readPage(scan.page, scan.lastId, scan.lastTop); }
    catch (error) {
      if (progress && now() >= deadline - 100) return finish('partial');
      throw error;
    }
    statistics.pagesScanned += 1;
    if (page.page !== scan.page) throw new Error('unexpected_comment_page');
    if (page.comments.length > MAX_FLAT_COMMENT_PAGE) throw new Error('comment_flat_page_limit_exceeded');
    if (scan.searchingBoundary) {
      if (page.comments.some((comment) => runnerCommentKey(comment) === legacyBoundary)) {
        scan = { page: 1, offset: 0, legacy: true, boundaryPage: page.page, retentionCutoff: scan.retentionCutoff,
          restartCount: scan.restartCount };
        return finish('partial');
      }
      if (!page.hasNext) throw new Error('comment_legacy_source_boundary_missing');
      if (scan.page >= BOUNDARY_SEARCH_MAX_PAGES) throw new Error('comment_legacy_search_limit');
      if (!page.nextLastId) throw new Error('missing_comment_page_anchor');
      scan = { page: scan.page + 1, lastId: page.nextLastId, lastTop: page.nextLastTop, offset: 0,
        legacy: true, searchingBoundary: true, retentionCutoff: scan.retentionCutoff, restartCount: scan.restartCount };
      progress = true;
      continue;
    }
    let index = scan.offset;
    if (index > 0) {
      // Pages can shift between slots. Locate the last committed identity before
      // continuing, and restart safely when the source no longer contains it.
      if (index > page.comments.length || runnerCommentKey(page.comments[index - 1]) !== scan.anchorKey) {
        index = 0;
        for (let i = 0; i < page.comments.length; i += 1) {
          if (runnerCommentKey(page.comments[i]) === scan.anchorKey) index = i + 1;
        }
      }
      if (index === 0) {
        const restartCount = scan.restartCount ?? 0;
        // Replaying the head is safe only with storage lookup for deduplication.
        // Persist the count even if this invocation has exhausted its page budget.
        if (!options.lookupKnown || restartCount >= MAX_ANCHOR_RESTARTS) throw new Error('comment_resume_anchor_missing');
        scan = { page: 1, offset: 0, ...(legacy ? { legacy: true as const } : {}),
          boundaryPage: scan.boundaryPage, retentionCutoff: scan.retentionCutoff, restartCount: restartCount + 1 };
        progress = true;
        continue;
      }
      scan.offset = index;
      if (scan.anchorKey) keys.add(scan.anchorKey);
    }
    // Lookup also protects normal scans when the source has removed the old
    // watermark. The boundary itself is refreshed for edits and likes.
    // Lookups are limited to 50 keys. Expired entries cannot be written.
    let known = new Map<string, KnownComment>();
    let chunkEnd = index;
    for (; index < page.comments.length; index += 1) {
      if (now() >= deadline) {
        if (!progress) throw new Error('comment_time_budget_exceeded');
        return finish('partial');
      }
      if (examined >= examinedLimit || comments.length >= options.maxComments) return finish('partial');
      if (index >= chunkEnd) {
        chunkEnd = Math.min(page.comments.length, index + LOOKUP_CHUNK_SIZE, index + examinedLimit - examined);
        const candidates = page.comments.slice(index, chunkEnd)
          .filter((item) => retentionTime === undefined || Date.parse(item.postedAt) >= retentionTime);
        const lookupKeys = [...new Set(candidates.map(runnerCommentKey))];
        known = options.lookupKnown && lookupKeys.length ? await options.lookupKnown(lookupKeys) : new Map();
      }
      const comment = page.comments[index];
      const key = runnerCommentKey(comment);
      const previous = known.get(key);
      const atLegacyBoundary = legacy && key === legacyBoundary;
      if (atLegacyBoundary && !previous && retentionTime === undefined) throw new Error('comment_legacy_key_not_stored');
      if (atLegacyBoundary) scan.boundarySeen = true;
      const expired = retentionTime !== undefined && Date.parse(comment.postedAt) < retentionTime;
      if (retentionTime !== undefined && !Number.isFinite(Date.parse(comment.postedAt))) {
        throw new Error('comment_legacy_retention_unverified');
      }
      const unchanged = previous && previous.contentHash === runnerCommentHash(comment)
        && previous.likeCount === (comment.likeCount ?? null)
        && previous.imageUrls.length === comment.imageUrls.length
        && previous.imageUrls.every((url, i) => url === comment.imageUrls[i]);
      const duplicate = expired || keys.has(key) || Boolean(unchanged);
      const additions = duplicate ? [] : comment.imageUrls.filter((url) => !imageUrls.has(url));
      if (!expired && comment.imageUrls.length > 10) throw new Error('comment_attachment_limit_exceeded');
      const bytes = duplicate ? 0 : Buffer.byteLength(JSON.stringify(comment), 'utf8');
      if (imageUrls.size + additions.length > 10
        || serializedBytes + bytes > 750000) {
        if (!progress && !comments.length) throw new Error('comment_payload_limit_exceeded');
        return finish('partial');
      }
      if (!duplicate && options.prepareComment && !await options.prepareComment(comment)) {
        if (!comments.length) throw new Error('comment_image_budget_exceeded');
        return finish('partial');
      }
      if (!expired && !scan.newestKey) {
        scan.newestKey = key;
        scan.newestPostedAt = comment.postedAt;
      }
      examined += 1;
      if (!expired) statistics.discovered += 1;
      if (expired) { keys.add(key); }
      else if (duplicate) { keys.add(key); statistics.deduplicated += 1; }
      else {
        keys.add(key);
        comments.push(comment);
        serializedBytes += bytes;
        for (const url of comment.imageUrls) imageUrls.add(url);
      }
      scan.offset = index + 1;
      scan.anchorKey = key;
      progress = true;
      // A legacy checkpoint proves the prefix through that key only. With a
      // retention window, older retained records may still be missing. Continue
      // to the source end unless coverage of the whole window can be proved.
      // Replies are flattened beneath older parents, so the saved key does not prove coverage when retention is enabled.
      if (key === boundary && retentionTime === undefined) return finish('completed');
    }
    progress = true;
    if (!page.hasNext) {
      if (legacy && (retentionTime === undefined || (legacyBoundary && !scan.boundarySeen))) throw new Error('comment_legacy_source_boundary_missing');
      return finish('completed');
    }
    if (scan.page >= pageLimit) throw new Error(legacy ? 'comment_legacy_collection_limit' : 'comment_resume_anchor_missing');
    if (!page.nextLastId || scan.page >= 10000) throw new Error('missing_comment_page_anchor');
    scan = {
      page: scan.page + 1, lastId: page.nextLastId, lastTop: page.nextLastTop, offset: 0,
      newestKey: scan.newestKey, newestPostedAt: scan.newestPostedAt,
      ...(legacy ? { legacy: true as const } : {}), retentionCutoff: scan.retentionCutoff,
      boundaryPage: scan.boundaryPage, boundarySeen: scan.boundarySeen,
      restartCount: scan.restartCount,
    };
    if (examined >= examinedLimit || comments.length >= options.maxComments || imageUrls.size >= 10) return finish('partial');
  }
  return finish('partial');
}
