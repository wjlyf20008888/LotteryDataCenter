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
  reconciliation?: CommentReconciliation;
  /** Latest observed first-page checkpoint; never a proof of historical coverage. */
  freshHead?: CommentFreshHead;
}

export interface CommentFreshHead {
  version: 1;
  newestKey: string;
  newestPostedAt: string;
  checkedAt: string;
  pageComplete: boolean;
}

export interface ReconciliationScan {
  page: number;
  lastId?: string;
  lastTop?: number;
  offset: number;
  anchorKey?: string;
  restartCount?: number;
}

export interface CommentReconciliation {
  version: 1;
  state: 'pending' | 'scanning' | 'blocked';
  nextDueAt: string;
  cycleStartedAt?: string;
  retentionCutoff?: string;
  lastTraversalEndedAt?: string;
  coverageGapBefore?: string;
  scan?: ReconciliationScan;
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
  /** Internal traversal mode. The default preserves the old scanner contract. */
  phase?: 'head' | 'reconcile' | 'fresh';
  reconciliationStartedAt?: string;
  reconciliationRetentionCutoff?: string;
  reconciliationMigrationAt?: string;
}

// A migration must never turn a missing watermark into an unbounded history import.
// The page limit applies across invocations because the page is persisted in the cursor.
const LEGACY_MAX_PAGES = 10;
const BOUNDARY_SEARCH_MAX_PAGES = 100;
const RETENTION_SCAN_MAX_PAGES = 100;
const MAX_EXAMINED_PER_RUN = 250;
const LOOKUP_CHUNK_SIZE = 50;
const MAX_ANCHOR_RESTARTS = 3;
const RECONCILIATION_INTERVAL_MS = 15 * 60_000;
const MAX_TRAVERSAL_PAGES = 10_000;
// The cursor stores a restart count, not a cumulative page count. Reserve
// one quarter of the global budget per attempt whenever a restart is used.
const RESTARTED_TRAVERSAL_PAGES = Math.floor(MAX_TRAVERSAL_PAGES / (MAX_ANCHOR_RESTARTS + 1));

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
  limitReached?: true;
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
  const pageLimit = options.phase === 'reconcile' && scan.restartCount ? RESTARTED_TRAVERSAL_PAGES
    : options.phase === 'reconcile' || (options.phase === 'head' && !legacy) ? MAX_TRAVERSAL_PAGES
    : retentionTime !== undefined ? RETENTION_SCAN_MAX_PAGES
    : scan.boundaryPage ? Math.min(10000, scan.boundaryPage + LEGACY_MAX_PAGES) : LEGACY_MAX_PAGES;
  if (!scan.searchingBoundary && scan.page > pageLimit) {
    if (options.phase === 'reconcile') {
      return { status: 'partial', comments: [], statistics: { pagesScanned: 0, discovered: 0, deduplicated: 0 },
        cursor: { ...cursor!, scan }, limitReached: true };
    }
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
      // A raw [] on a continuation is not an end marker. CommentSource has
      // already made a bounded no-cursor probe and only emits this code when
      // that probe proves the saved cursor is stale. Restart from the saved
      // high-water boundary; lookupKnown makes replay idempotent and the
      // restart counter prevents an endless loop on a broken source.
      if (error instanceof Error && error.message === 'comment_cursor_source_empty'
        && scan.page > 1 && options.lookupKnown && (scan.restartCount ?? 0) < MAX_ANCHOR_RESTARTS) {
        scan = {
          page: 1, offset: 0,
          ...(legacy ? { legacy: true as const } : {}),
          ...(scan.searchingBoundary ? { searchingBoundary: true as const } : {}),
          boundaryPage: scan.boundaryPage, retentionCutoff: scan.retentionCutoff,
          restartCount: (scan.restartCount ?? 0) + 1,
        };
        progress = true;
        continue;
      }
      if (progress && now() >= deadline - 100) return finish('partial');
      throw error;
    }
    statistics.pagesScanned += 1;
    if (page.page !== scan.page) throw new Error('unexpected_comment_page');
    if (page.comments.length > MAX_FLAT_COMMENT_PAGE) throw new Error('comment_flat_page_limit_exceeded');
    const headBoundaryOnPage = options.phase === 'head' && !legacy && boundary !== undefined
      && page.comments.some((comment) => runnerCommentKey(comment) === boundary);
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
        if (!options.lookupKnown || restartCount >= MAX_ANCHOR_RESTARTS
          || (options.phase === 'reconcile' && scan.page > RESTARTED_TRAVERSAL_PAGES)) {
          if (options.phase === 'reconcile') return { ...finish('partial'), limitReached: true };
          throw new Error('comment_resume_anchor_missing');
        }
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
      // Fresh observations use the maximum actual publication timestamp, not
      // source ordering (pinned older comments/replies can precede new posts).
      if ((!expired || (options.phase === 'head' && !boundary && !cursor?.scan))
        && (!scan.newestKey || (options.phase === 'fresh' && Date.parse(comment.postedAt) > Date.parse(scan.newestPostedAt ?? '')))) {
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
      if (!options.phase && key === boundary && retentionTime === undefined) return finish('completed');
    }
    // Persist legacy boundary proof before a head completion. The Worker can
    // then verify the transition against the previously committed cursor.
    if (options.phase === 'head' && legacy && legacyBoundary && scan.boundarySeen) {
      if (!cursor?.scan?.boundarySeen) return finish('partial');
      if (retentionTime === undefined) return finish('completed');
    }
    // Freshness probes cover only this first page, not the old high-water gap.
    if (options.phase === 'fresh') return finish('completed');
    // Finish the boundary page, including replies following the saved key.
    if (headBoundaryOnPage || (options.phase === 'head' && !boundary && !cursor?.scan && scan.newestKey)) {
      return finish('completed');
    }
    progress = true;
    if (!page.hasNext) {
      if (options.phase === 'head' && !legacy && boundary) throw new Error('comment_head_boundary_missing');
      if (legacy && (retentionTime === undefined || (legacyBoundary && !scan.boundarySeen))) throw new Error('comment_legacy_source_boundary_missing');
      return finish('completed');
    }
    if (scan.page >= pageLimit) {
      if (options.phase === 'reconcile') return { ...finish('partial'), limitReached: true };
      throw new Error(legacy ? 'comment_legacy_collection_limit' : 'comment_resume_anchor_missing');
    }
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

function validIso(value: string | undefined, now: number): value is string {
  if (!value) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && time <= now && new Date(time).toISOString() === value;
}

function reconciliationPosition(scan: CommentScan): ReconciliationScan {
  return { page: scan.page, lastId: scan.lastId, lastTop: scan.lastTop, offset: scan.offset,
    anchorKey: scan.anchorKey, restartCount: scan.restartCount };
}

/** Start a fresh traversal because historical pagination may have skipped pages. */
function migrateTraversal(cursor: CommentCursor | null, migrationAt: string | undefined,
  currentCutoff: string | undefined, now: number): CommentCursor | null {
  const scan = cursor?.scan;
  const prior = cursor?.reconciliation;
  if (!cursor || !scan || !validIso(migrationAt, now) || !validIso(currentCutoff, now)
    || !validIso(scan.retentionCutoff, now) || !validBoundary(scan.newestKey)
    || scan.searchingBoundary || (scan.legacy && cursor.lastCommentKey && !scan.boundarySeen)
    || (prior && (prior.state !== 'pending' || prior.scan || prior.cycleStartedAt || prior.lastTraversalEndedAt))
    || (prior && !scan.legacy)
    || !Number.isSafeInteger(scan.page) || scan.page < 1 || scan.page > MAX_TRAVERSAL_PAGES
    || !Number.isSafeInteger(scan.offset) || scan.offset < 0 || scan.offset > MAX_FLAT_COMMENT_PAGE
    || (scan.offset > 0 && !validBoundary(scan.anchorKey))
    || (scan.page > 1 && (!scan.lastId || scan.lastId.length > 256))
    || (scan.restartCount !== undefined && (!Number.isSafeInteger(scan.restartCount)
      || scan.restartCount < 0 || scan.restartCount > MAX_ANCHOR_RESTARTS))) return cursor;
  const gap = scan.retentionCutoff < currentCutoff
    ? (prior?.coverageGapBefore && prior.coverageGapBefore > currentCutoff ? prior.coverageGapBefore : currentCutoff)
    : prior?.coverageGapBefore;
  return { schemaVersion: 1, runnerVersion: 1, pageUrl: cursor.pageUrl,
    lastCommentKey: scan.newestKey, newestPostedAt: scan.newestPostedAt, updatedAt: cursor.updatedAt,
    reconciliation: { version: 1, state: 'scanning', nextDueAt: migrationAt,
      cycleStartedAt: migrationAt, retentionCutoff: currentCutoff,
      ...(gap ? { coverageGapBefore: gap } : {}),
      scan: { page: 1, offset: 0, restartCount: 0 } } };
}

/** Head and reconciliation checkpoints are independent. Never promote a deep watermark. */
export async function scanRunnerHeadComments(options: ScanOptions): Promise<ScanResult> {
  const now = options.now ?? Date.now;
  const cursor = migrateTraversal(options.cursor, options.reconciliationMigrationAt, options.legacyRetentionCutoff, now());
  // A long head traversal is historical work once its original first page
  // has been committed. A new source session reads page one while selecting
  // the endpoint, but discards that page when resuming the deep cursor.
  // Process page one independently before continuing, without changing the
  // historical bookmark or pretending the gap between the two is covered.
  let freshHead = cursor?.freshHead;
  let fresh: ScanResult | undefined;
  const bookmark = cursor?.scan;
  if (!Number.isSafeInteger(options.maxPages) || options.maxPages < 1 || options.maxPages > 10) throw new Error('invalid_comment_limits');
  if (cursor && bookmark && !bookmark.legacy && bookmark.page > 1
    && validBoundary(bookmark.newestKey) && options.lookupKnown) {
    const probeCursor: CommentCursor = { schemaVersion: 1, runnerVersion: 1, pageUrl: options.listUrl,
      lastCommentKey: bookmark.newestKey };
    fresh = await scanRunnerComments({ ...options, cursor: probeCursor, maxPages: 1, phase: 'fresh' });
    const observedKey = fresh.cursor.scan?.newestKey ?? fresh.cursor.lastCommentKey;
    const observedAt = fresh.cursor.scan?.newestPostedAt ?? fresh.cursor.newestPostedAt;
    if (validBoundary(observedKey) && observedAt) {
      freshHead = { version: 1, newestKey: observedKey, newestPostedAt: observedAt,
        checkedAt: new Date(now()).toISOString(), pageComplete: fresh.status === 'completed' };
    }
    // Commit fresh changes on their own so a broken historical anchor cannot
    // roll back the new comments, and do not reuse the payload/image budget.
    // The next claim re-reads page one (DB lookup deduplicates prior commits),
    // so newer arrivals are not skipped even if this page was only partial.
    if (fresh.comments.length || Math.min(options.maxPages, 3) <= fresh.statistics.pagesScanned
      || now() >= options.deadline) {
      return { ...fresh, status: 'partial', cursor: { ...cursor,
        ...(freshHead ? { freshHead } : {}), updatedAt: new Date(now()).toISOString() } };
    }
  }
  // Only an unchanged first-page probe shares a claim with deep traversal.
  // Their comment/image payloads do not overlap; the total page cap still applies.
  const remainingPages = Math.min(options.maxPages, 3) - (fresh?.statistics.pagesScanned ?? 0);
  const result = await scanRunnerComments({ ...options, cursor, maxPages: remainingPages, phase: 'head' });
  if (fresh) {
    result.statistics.pagesScanned += fresh.statistics.pagesScanned;
    result.statistics.discovered += fresh.statistics.discovered;
    result.statistics.deduplicated += fresh.statistics.deduplicated;
  }
  if (freshHead) result.cursor.freshHead = freshHead;
  if (cursor?.reconciliation) result.cursor.reconciliation = cursor.reconciliation;
  return result;
}

/** One bounded deep slice. An observed source end is a traversal end, not full coverage. */
export async function scanRunnerReconciliation(options: ScanOptions): Promise<ScanResult> {
  const now = options.now ?? Date.now;
  const time = now();
  const cursor = options.cursor;
  validateCursor(cursor, options.listUrl);
  const previous = cursor?.reconciliation;
  if (!cursor || !previous || previous.version !== 1 || (previous.state !== 'pending' && previous.state !== 'scanning')
    || !Number.isFinite(Date.parse(previous.nextDueAt)) || Date.parse(previous.nextDueAt) > time) {
    throw new Error('comment_reconciliation_not_due');
  }
  const nextDueAt = () => new Date(now() + RECONCILIATION_INTERVAL_MS).toISOString();
  const blocked = (reconciliation: CommentReconciliation): ScanResult => ({
    status: 'completed', comments: [], statistics: { pagesScanned: 0, discovered: 0, deduplicated: 0 },
    cursor: { ...cursor, reconciliation: { ...reconciliation, state: 'blocked', nextDueAt: nextDueAt() } },
  });
  const current = options.legacyRetentionCutoff;
  const cutoff = previous.retentionCutoff ?? options.reconciliationRetentionCutoff;
  const started = previous.cycleStartedAt ?? options.reconciliationStartedAt;
  // Without a current retention policy, a deep sweep could import all history.
  if (!validIso(current, time) || !validIso(cutoff, time) || !validIso(started, time)
    || cutoff !== options.reconciliationRetentionCutoff || started !== options.reconciliationStartedAt
    || Date.parse(current) < Date.parse(cutoff)
    || (previous.state === 'scanning' && (!previous.scan || !previous.cycleStartedAt || !previous.retentionCutoff))
    || (previous.state === 'pending' && (previous.scan || previous.cycleStartedAt || previous.retentionCutoff))) return blocked(previous);
  const gap = Date.parse(current) > Date.parse(cutoff)
    ? [previous.coverageGapBefore, current].filter((value): value is string => validIso(value, time))
      .sort((a, b) => Date.parse(b) - Date.parse(a))[0] : previous.coverageGapBefore;
  const scan = previous.scan;
  const traversal: CommentCursor = { schemaVersion: 1, runnerVersion: 1, pageUrl: options.listUrl,
    lastCommentKey: 'native:__reconciliation__',
    scan: scan ? { ...scan, retentionCutoff: cutoff } : { page: 1, offset: 0, retentionCutoff: cutoff } };
  const result = await scanRunnerComments({ ...options, cursor: traversal, phase: 'reconcile' });
  const common = { version: 1 as const, nextDueAt: nextDueAt(),
    ...(previous.lastTraversalEndedAt ? { lastTraversalEndedAt: previous.lastTraversalEndedAt } : {}),
    ...(gap ? { coverageGapBefore: gap } : {}) };
  let reconciliation: CommentReconciliation;
  if (result.status === 'completed') {
    reconciliation = { ...common, state: 'pending', lastTraversalEndedAt: new Date(now()).toISOString() };
  } else if (result.limitReached) {
    reconciliation = { ...previous, state: 'blocked', nextDueAt: nextDueAt(),
      ...(gap ? { coverageGapBefore: gap } : {}) };
  } else {
    const nextScan = result.cursor.scan;
    if (!nextScan) throw new Error('invalid_comment_scan');
    reconciliation = { ...common, state: 'scanning',
      cycleStartedAt: started, retentionCutoff: cutoff, scan: reconciliationPosition(nextScan) };
  }
  return { ...result, status: result.limitReached ? 'completed' : result.status,
    cursor: { ...cursor, reconciliation } };
}
