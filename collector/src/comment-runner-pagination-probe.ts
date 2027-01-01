import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { commentRecordUrl, commentServiceCandidates } from './comment-runner-source.js';
import { HttpClient, readResponseText } from './http/client.js';
import { JINNIU_COMMENT_PROFILE } from './parsing/jinniu-rules.js';
import { UrlPolicy } from './security/url-policy.js';

const LIST_URL = JINNIU_COMMENT_PROFILE.listUrl;
const ENTRY_LIMIT = 2 * 1024 * 1024;
const PAGE_LIMIT = 8 * 1024 * 1024;
type ReadText = (url: string, limit: number) => Promise<string>;
type Page = { actualPage: number; total: number; count: number; hashes: string[]; tailId?: string; tailTop?: number };
type Summary = { expectedPage: number; actualPage: number; total: number; count: number };

function numeric(value: unknown): number {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d{1,9}$/.test(value))) return -1;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 && n <= 1_000_000_000 ? n : -1;
}
function parentId(item: unknown): string | undefined {
  if (!item || typeof item !== 'object') return undefined;
  const id: unknown = (item as Record<string, unknown>).id;
  if (typeof id !== 'string' && !Number.isSafeInteger(id)) return undefined;
  const text = String(id);
  return /^[A-Za-z0-9_.:-]{1,200}$/.test(text) ? text : undefined;
}
function digest(value: string): string { return createHash('sha256').update(value).digest('hex'); }
function inspectPage(payload: string): Page {
  const match = /^\s*codexCommentResponse\s*\(([\s\S]*)\)\s*;?\s*$/.exec(payload);
  if (!match) throw new Error('probe_invalid_jsonp');
  let value: Record<string, unknown>;
  try { value = JSON.parse(match[1]) as Record<string, unknown>; }
  catch { throw new Error('probe_invalid_json'); }
  if (!value || !Array.isArray(value.data) || value.data.length > 10000) throw new Error('probe_invalid_page');
  const tail: unknown = value.data.at(-1);
  const top = tail && typeof tail === 'object' ? (tail as Record<string, unknown>).top : undefined;
  return {
    actualPage: numeric(value.page), total: numeric(value.page_total), count: value.data.length,
    hashes: value.data.flatMap((item) => { const id = parentId(item); return id ? [digest(id)] : []; }),
    tailId: parentId(tail),
    tailTop: typeof top === 'number' && Number.isSafeInteger(top) && top >= 0 ? top : undefined,
  };
}
function summary(page: Page, expectedPage: number): Summary {
  return { expectedPage, actualPage: page.actualPage, total: page.total, count: page.count };
}
function tailHash(page: Page): string | undefined { return page.tailId ? digest(page.tailId) : undefined; }
function matches(a: string | undefined, b: string | undefined): boolean { return a !== undefined && b !== undefined && a === b; }
function compare(page: Page, first: Page) {
  const firstTail = tailHash(first);
  return { tailMatchesFirst: matches(tailHash(page), firstTail),
    firstTailPresent: firstTail !== undefined && page.hashes.includes(firstTail) };
}

/** One entry discovery, then page 1, cursor page 2, and an optional control.
 * Only numeric metadata and hash-comparison booleans leave this function.
 */
export async function probeCommentPagination(readText: ReadText, depth = 1) {
  if (!Number.isSafeInteger(depth) || depth < 1 || depth > 3) throw new Error('probe_invalid_depth');
  const entry = await readText(LIST_URL, ENTRY_LIMIT);
  let server: string | undefined;
  let first: Page | undefined;
  let firstError: unknown;
  for (const candidate of commentServiceCandidates(entry)) {
    try {
      first = inspectPage(await readText(commentRecordUrl(candidate, 1), PAGE_LIMIT));
      server = candidate;
      break;
    } catch (error) {
      firstError ??= error;
    }
  }
  if (!server || !first) throw firstError instanceof Error ? firstError : new Error('probe_server_unavailable');
  const result: {
    first: Summary;
    cursor?: Summary & ReturnType<typeof compare>;
    control?: Summary & ReturnType<typeof compare> & { tailMatchesCursor: boolean };
    chain?: Array<Summary & ReturnType<typeof compare> & { previousTailPresent: boolean; tailMatchesControl?: boolean }>;
  } = { first: summary(first, 1) };
  // Never invent a cursor value. Without both fields, the cursor experiment
  // cannot establish the behavior of the requested parameter pair.
  if (!first.tailId || first.tailTop === undefined || first.total === 0 || first.total === 1) return result;
  const cursor = inspectPage(await readText(commentRecordUrl(server, 2, first.tailId, first.tailTop), PAGE_LIMIT));
  result.cursor = { ...summary(cursor, 2), ...compare(cursor, first) };
  if (cursor.actualPage !== 2 || cursor.count === 0 || result.cursor.tailMatchesFirst || result.cursor.firstTailPresent) {
    const control = inspectPage(await readText(commentRecordUrl(server, 2), PAGE_LIMIT));
    result.control = { ...summary(control, 2), ...compare(control, first),
      tailMatchesCursor: matches(tailHash(control), tailHash(cursor)) };
  }
  if (depth > 1 && cursor.tailId && cursor.total > 1) {
    const chain: NonNullable<typeof result.chain> = [];
    let previous = cursor;
    for (let expected = 3; expected <= depth + 1 && previous.tailId && previous.total > 1; expected += 1) {
      // Keep the source's cursor request at page 2. Advancing both the page
      // offset and lastid can skip records.
      const next = inspectPage(await readText(commentRecordUrl(server, 2, previous.tailId, previous.tailTop), PAGE_LIMIT));
      const item = { ...summary(next, expected), ...compare(next, first),
        previousTailPresent: previous.tailId !== undefined && next.hashes.includes(digest(previous.tailId)) };
      const control = inspectPage(await readText(commentRecordUrl(server, expected), PAGE_LIMIT));
      chain.push({ ...item, tailMatchesControl: matches(tailHash(next), tailHash(control)) });
      if (!next.tailId || next.tailId === previous.tailId) break;
      previous = next;
    }
    result.chain = chain;
  }
  return result;
}

async function main(): Promise<void> {
  const deadline = AbortSignal.timeout(30_000);
  const http = new HttpClient({
    urlPolicy: new UrlPolicy({ allowedProtocols: ['https:'], maxRedirects: 0 }),
    defaultTimeoutMs: 8000,
    fetchImpl: (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set('referer', LIST_URL);
      headers.set('accept-language', 'zh-CN,zh;q=0.9,en;q=0.8');
      return fetch(input, { ...init, headers });
    },
  });
  try {
    let requests = 0;
    const result = await probeCommentPagination(async (url, limit) => {
      if (++requests > 8 || deadline.aborted) throw new Error('probe_budget_exceeded');
      const response = await http.request(url, { timeoutMs: 8000, signal: deadline });
      try {
        if (!response.response.ok) {
          await response.response.body?.cancel().catch(() => undefined);
          throw new Error('probe_http_failed');
        }
        return await readResponseText(response.response, limit, url);
      } finally { response.release(); }
    }, 3);
    process.stdout.write(JSON.stringify(result) + '\n');
    if (result.first.total > 1 && !result.cursor) process.exitCode = 1;
  } finally { await http.close().catch(() => undefined); }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  // Never print exceptions, URLs, source payloads, IDs, or hashes.
  try { await main(); } catch { process.exitCode = 1; }
}
