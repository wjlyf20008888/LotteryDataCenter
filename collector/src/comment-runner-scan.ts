import { runnerCommentHash, runnerCommentKey, type RunnerComment, type RunnerCommentPage } from './comment-runner-parser.js';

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
  prepareComment?: (comment: RunnerComment) => Promise<boolean>;
  lookupKnown?: (keys: string[]) => Promise<Map<string, KnownComment>>;
  readPage: (page: number, lastId?: string, lastTop?: number) => Promise<RunnerCommentPage>;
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
    || (scan.lastTop !== undefined && !Number.isSafeInteger(scan.lastTop)))) throw new Error('invalid_comment_scan');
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
  // Legacy lastCommentKey was the last processed item, even after a
  // premature "completed". Its coverage cannot be inferred from the cursor.
  const legacy = !cursor || cursor.runnerVersion !== 1 || cursor.scan?.legacy === true;
  let scan: CommentScan = legacy && !cursor?.scan?.legacy
    ? { page: 1, offset: 0, legacy: true }
    : { ...(cursor?.scan ?? { page: 1, offset: 0 }) };
  const boundary = legacy ? undefined : cursor?.lastCommentKey;
  if (legacy && !options.lookupKnown) throw new Error('comment_legacy_lookup_required');
  const comments: RunnerComment[] = [];
  const keys = new Set<string>();
  const imageUrls = new Set<string>();
  let serializedBytes = 0;
  let examined = 0;
  const statistics = { pagesScanned: 0, discovered: 0, deduplicated: 0 };
  let restarted = false;
  let progress = false;
  const finish = (status: 'completed' | 'partial'): ScanResult => ({
    status, comments, statistics,
    cursor: {
      schemaVersion: 1, runnerVersion: 1, pageUrl: listUrl,
      lastCommentKey: status === 'completed' ? scan.newestKey ?? boundary : boundary,
      newestPostedAt: status === 'completed' ? scan.newestPostedAt ?? cursor?.newestPostedAt : cursor?.newestPostedAt,
      ...(status === 'partial' ? { scan } : {}),
      updatedAt: new Date(now()).toISOString(),
    },
  });
  while (statistics.pagesScanned < options.maxPages) {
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
        if (restarted) throw new Error('comment_resume_anchor_missing');
        restarted = true;
        scan = { page: 1, offset: 0, ...(legacy ? { legacy: true as const } : {}) };
        continue;
      }
      scan.offset = index;
      if (scan.anchorKey) keys.add(scan.anchorKey);
    }
    // Lookup also protects normal scans when the source has removed the old
    // watermark. The boundary itself is refreshed for edits and likes.
    const known = options.lookupKnown && index < page.comments.length && examined < options.maxComments
      ? await options.lookupKnown!([...new Set(page.comments.slice(index, index + options.maxComments - examined).map(runnerCommentKey))])
      : new Map<string, KnownComment>();
    for (; index < page.comments.length; index += 1) {
      if (now() >= deadline) {
        if (!progress) throw new Error('comment_time_budget_exceeded');
        return finish('partial');
      }
      const comment = page.comments[index];
      const key = runnerCommentKey(comment);
      const previous = known.get(key);
      const unchanged = previous && previous.contentHash === runnerCommentHash(comment)
        && previous.likeCount === (comment.likeCount ?? null)
        && previous.imageUrls.length === comment.imageUrls.length
        && previous.imageUrls.every((url, i) => url === comment.imageUrls[i]);
      const duplicate = keys.has(key) || (Boolean(unchanged) && key !== boundary);
      const additions = duplicate ? [] : comment.imageUrls.filter((url) => !imageUrls.has(url));
      if (comment.imageUrls.length > 10) throw new Error('comment_attachment_limit_exceeded');
      const bytes = duplicate ? 0 : Buffer.byteLength(JSON.stringify(comment), 'utf8');
      if (examined >= options.maxComments || imageUrls.size + additions.length > 10
        || serializedBytes + bytes > 750000) {
        if (!progress && !comments.length) throw new Error('comment_payload_limit_exceeded');
        return finish('partial');
      }
      if (!duplicate && options.prepareComment && !await options.prepareComment(comment)) {
        if (!comments.length) throw new Error('comment_image_budget_exceeded');
        return finish('partial');
      }
      if (!scan.newestKey) {
        scan.newestKey = key;
        scan.newestPostedAt = comment.postedAt;
      }
      statistics.discovered += 1;
      examined += 1;
      if (duplicate) { keys.add(key); statistics.deduplicated += 1; }
      else {
        keys.add(key);
        comments.push(comment);
        serializedBytes += bytes;
        for (const url of comment.imageUrls) imageUrls.add(url);
      }
      scan.offset = index + 1;
      scan.anchorKey = key;
      progress = true;
      // Include the boundary record so edits and like counts can be refreshed.
      if (key === boundary) return finish('completed');
    }
    progress = true;
    if (!page.hasNext) return finish('completed');
    if (!page.nextLastId || scan.page >= 10000) throw new Error('missing_comment_page_anchor');
    scan = {
      page: scan.page + 1, lastId: page.nextLastId, lastTop: page.nextLastTop, offset: 0,
      newestKey: scan.newestKey, newestPostedAt: scan.newestPostedAt,
      ...(legacy ? { legacy: true as const } : {}),
    };
    if (examined >= options.maxComments || imageUrls.size >= 10) return finish('partial');
  }
  return finish('partial');
}
