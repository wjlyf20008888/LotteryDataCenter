import { createHash } from 'node:crypto';
import { load } from 'cheerio';
import { resolveIssue } from './current-issue.js';
import type { CommentCategory } from './comments/jinniu-comments.js';

export const MAX_COMMENT_RESPONSE_BYTES = 8 * 1024 * 1024;
// Cursor offsets support 10,000 flattened parents and replies per source page.
export const MAX_FLAT_COMMENT_PAGE = 10_000;

/**
 * Safe diagnostics for the response envelope.  The message remains one of the
 * existing allow-listed runner error codes; the extra fields are numeric or
 * fixed classifications and never contain source data, URLs or credentials.
 */
export type CommentResponseParseFailure =
  | 'empty'
  | 'html'
  | 'callback'
  | 'truncated'
  | 'malformed'
  | 'trailing';

export class CommentResponseParseError extends Error {
  readonly code: string;
  readonly failure: CommentResponseParseFailure;
  readonly position?: number;

  constructor(code: string, failure: CommentResponseParseFailure, position?: number) {
    super(code);
    this.name = 'CommentResponseParseError';
    this.code = code;
    this.failure = failure;
    this.position = position;
  }
}

export interface RunnerComment {
  sourceCommentId?: string;
  replyToSourceCommentId?: string;
  identityKind: 'native-id' | 'fingerprint';
  author: string;
  postedAt: string;
  bodyText: string;
  issueNo?: number;
  category: CommentCategory;
  imageUrls: string[];
  likeCount?: number;
  sourceUrl: string;
}

export function runnerCommentKey(comment: RunnerComment): string {
  return comment.sourceCommentId ? 'native:' + comment.sourceCommentId
    : 'fingerprint:' + runnerCommentHash(comment);
}

export function runnerCommentHash(comment: RunnerComment): string {
  return createHash('sha256').update([comment.author, comment.postedAt, comment.bodyText].join('\0')).digest('hex');
}

export function allowedCommentAttachmentUrl(raw: string, base: string, allowedHosts: readonly string[]): string | undefined {
  try {
    const url = new URL(raw, base);
    if (url.protocol !== 'https:' || url.username || url.password || url.hash || (url.port && url.port !== '443')
      || url.toString().length > 2048 || !allowedHosts.includes(url.hostname.toLowerCase())
      || /avatar|head|face|emoji|emotion|smile|icon|logo|qrcode|qr-code|banner|advert|ad\b/i.test(url.pathname + ' ' + url.search)) return undefined;
    return url.toString();
  } catch { return undefined; }
}

function category(body: string, issue: number | undefined, currentIssue: number): CommentCategory {
  if (/https?:\/\/|投注|返水|代理|开户链接|下载|扫码|联系我|点击.*(网址|链接)|推广|广告|备用网址/i.test(body)) return 'advertisement';
  if (issue === currentIssue) return 'current-lottery';
  if (issue !== undefined && issue < currentIssue) return 'historical';
  if (issue !== undefined) return 'unknown';
  return /号码|生肖|开奖|特码|图库|资料/.test(body) ? 'conversation' : 'unknown';
}

export interface RunnerCommentPage {
  comments: RunnerComment[];
  page: number;
  hasNext: boolean;
  nextLastId?: string;
  nextLastTop?: number;
}

interface NormalizedCommentResponse {
  value: string;
  offset: number;
}

function stripCommentResponsePrefix(payload: string): NormalizedCommentResponse {
  let offset = 0;
  const skipWhitespace = (): void => {
    const match = /^[\s\uFEFF]*/u.exec(payload.slice(offset));
    offset += match?.[0].length ?? 0;
  };
  skipWhitespace();
  let changed = true;
  while (changed) {
    changed = false;
    const prefix = /^(?:\)\]\}',?|while\s*\(\s*1\s*\)\s*;|for\s*\(\s*;;\s*\)\s*;)/u.exec(payload.slice(offset));
    if (prefix) {
      offset += prefix[0].length;
      skipWhitespace();
      changed = true;
      continue;
    }
    // A block comment has no executable semantics and is common in JSONP
    // anti-hijacking wrappers.  It is deliberately the only comment syntax
    // accepted by this parser.
    const comment = /^\/\*[\s\S]*?\*\//u.exec(payload.slice(offset));
    if (comment) {
      offset += comment[0].length;
      skipWhitespace();
      changed = true;
    }
  }
  return { value: payload.slice(offset), offset };
}

function extractJsonpBody(payload: string, openParen: number): { body: string; end: number } {
  let depth = 1;
  let inString = false;
  let escaped = false;
  for (let index = openParen + 1; index < payload.length; index += 1) {
    const character = payload[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') {
      inString = true;
      continue;
    }
    if (character === '(') depth += 1;
    else if (character === ')' && --depth === 0) return { body: payload.slice(openParen + 1, index), end: index + 1 };
  }
  throw new CommentResponseParseError('invalid_comment_jsonp_truncated', 'truncated', payload.length);
}

function extractJsonValue(payload: string): { body: string; end: number } {
  const stack: string[] = [payload[0]];
  let inString = false;
  let escaped = false;
  for (let index = 1; index < payload.length; index += 1) {
    const character = payload[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') {
      inString = true;
      continue;
    }
    if (character === '{' || character === '[') {
      stack.push(character);
      continue;
    }
    if (character !== '}' && character !== ']') continue;
    const expected = character === '}' ? '{' : '[';
    if (stack.at(-1) !== expected) {
      throw new CommentResponseParseError('invalid_comment_json', 'malformed', index);
    }
    stack.pop();
    if (!stack.length) return { body: payload.slice(0, index + 1), end: index + 1 };
  }
  throw new CommentResponseParseError('invalid_comment_json_truncated', 'truncated', payload.length);
}

function trailingResponsePosition(value: string, start: number): number | undefined {
  let offset = start;
  while (offset < value.length) {
    const whitespace = /^[\s\uFEFF]*/u.exec(value.slice(offset));
    offset += whitespace?.[0].length ?? 0;
    if (offset >= value.length) return undefined;
    if (value[offset] === ';') {
      offset += 1;
      continue;
    }
    if (value.startsWith('/*', offset)) {
      const end = value.indexOf('*/', offset + 2);
      if (end < 0) return value.length;
      offset = end + 2;
      continue;
    }
    return offset;
  }
  return undefined;
}

function decodeCommentResponse(payload: string): Record<string, unknown> {
  const normalized = stripCommentResponsePrefix(payload);
  const value = normalized.value;
  if (!value) throw new CommentResponseParseError('comment_response_empty', 'empty', normalized.offset);
  if (/^</u.test(value)) throw new CommentResponseParseError('invalid_comment_html', 'html', normalized.offset);

  const looksLikeJson = /^(?:\{|\[|["0-9tfn-])/u.test(value);
  let json = value;
  if (value.startsWith('{') || value.startsWith('[')) {
    const extracted = extractJsonValue(value);
    const trailing = value.slice(extracted.end).search(/\S/u);
    if (trailing >= 0) {
      throw new CommentResponseParseError('invalid_comment_json', 'trailing',
        normalized.offset + extracted.end + trailing);
    }
    json = extracted.body;
  } else if (!looksLikeJson) {
    const callback = /^([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*\(/u.exec(value);
    // The collector requests codexCommentResponse. A different callback is a
    // protocol mismatch, not an empty page, and must not advance the cursor.
    if (!callback || callback[1] !== 'codexCommentResponse') {
      throw new CommentResponseParseError('invalid_comment_jsonp', 'callback', normalized.offset);
    }
    const openParen = callback[0].lastIndexOf('(');
    const extracted = extractJsonpBody(value, openParen);
    const trailing = trailingResponsePosition(value, extracted.end);
    if (trailing !== undefined) {
      if (trailing === value.length && value.slice(extracted.end).includes('/*')) {
        throw new CommentResponseParseError('invalid_comment_jsonp_truncated', 'truncated', normalized.offset + trailing);
      }
      throw new CommentResponseParseError('invalid_comment_jsonp', 'trailing', normalized.offset + trailing);
    }
    json = extracted.body;
  }

  let parsed: unknown;
  try { parsed = JSON.parse(json); } catch {
    throw new CommentResponseParseError(
      looksLikeJson ? 'invalid_comment_json' : 'invalid_comment_jsonp',
      'malformed', normalized.offset + value.length,
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid_comment_data');
  return parsed as Record<string, unknown>;
}

/** Parse the record.html JSON/JSONP shape used by the source, including replies. */
export function parseRunnerCommentPage(payload: string, listUrl: string, currentIssue: number,
  allowedHosts: readonly string[], expectedPage: number, lastId?: string): RunnerCommentPage {
  if (Buffer.byteLength(payload, 'utf8') > MAX_COMMENT_RESPONSE_BYTES) throw new Error('comment_response_limit_exceeded');
  const value = decodeCommentResponse(payload);
  if (!value || !Array.isArray(value.data)) throw new Error('invalid_comment_data');
  const page = Number(value.page ?? 1);
  if (value.page_total == null) throw new Error('invalid_comment_pagination_total_missing');
  const total = Number(value.page_total);
  const tail = value.data.at(-1) as Record<string, unknown> | undefined;
  const nextLastId = tail?.id == null ? undefined : String(tail.id);
  const nextLastTop = typeof tail?.top === 'number' && Number.isSafeInteger(tail.top) && tail.top >= 0 ? tail.top : undefined;
  const cursorRequest = expectedPage > 1 && lastId !== undefined;
  if (cursorRequest) {
    if (!lastId.trim()) throw new Error('invalid_comment_pagination_cursor_anchor_missing');
    if (!tail || (typeof tail.id !== 'string' && !Number.isSafeInteger(tail.id)) || !nextLastId?.trim()) {
      throw new Error('invalid_comment_pagination_cursor_tail_missing');
    }
    if (nextLastId.trim() === lastId.trim()) throw new Error('invalid_comment_pagination_cursor_stalled');
  }
  // Cursor responses can reset page to 1 and report the remaining pages.
  const keysetPage = cursorRequest && value.page != null && page === 1;
  // Keep the existing acceptance rules while distinguishing protocol failures.
  // Codes never contain source values or response content.
  if (!Number.isSafeInteger(page)) throw new Error('invalid_comment_pagination_page_invalid');
  if (page !== expectedPage && !keysetPage) {
    if (value.page == null) throw new Error('invalid_comment_pagination_page_missing');
    throw new Error(page < expectedPage ? 'invalid_comment_pagination_page_behind' : 'invalid_comment_pagination_page_ahead');
  }
  if (!Number.isSafeInteger(total)) throw new Error('invalid_comment_pagination_total_invalid');
  if (total < 0 || total > 10000) throw new Error('invalid_comment_pagination_total_range');
  // Jinniu returns one explicit empty envelope after the last page (for
  // example page=657 with page_total=656). It is a normal end marker, not a
  // malformed pagination response. A bare [] is still rejected above because
  // it carries no page metadata and cannot safely advance a cursor.
  const sourceTotal = value.total == null ? NaN : Number(value.total);
  const emptyAfterLastPage = value.data.length === 0 && page === total + 1
    && Number.isSafeInteger(sourceTotal) && sourceTotal >= 0;
  if (total < page && !emptyAfterLastPage && !(page === 1 && total === 0 && value.data.length === 0)) {
    throw new Error('invalid_comment_pagination_total_before_page');
  }
  // Bound raw entries before invoking the HTML parser for every reply.
  let flatCount = value.data.length;
  for (const parent of value.data) {
    if (parent && typeof parent === 'object' && Array.isArray((parent as Record<string, unknown>).reference_data)) {
      flatCount += ((parent as Record<string, unknown>).reference_data as unknown[]).length;
    }
    if (flatCount > MAX_FLAT_COMMENT_PAGE) throw new Error('comment_flat_page_limit_exceeded');
  }
  if (flatCount > MAX_FLAT_COMMENT_PAGE) throw new Error('comment_flat_page_limit_exceeded');
  const comments: RunnerComment[] = [];
  const hosts = allowedHosts.map((host) => host.toLowerCase());
  const parseItem = (raw: unknown, parentId?: string): void => {
    if (!raw || typeof raw !== 'object') throw new Error('invalid_comment_data');
    const item = raw as Record<string, unknown>;
    const id = item.id == null ? undefined : String(item.id).trim() || undefined;
    const author = typeof item.username === 'string' ? item.username.replace(/\s+/g, ' ').trim() : '';
    const seconds = typeof item.time === 'number' || (typeof item.time === 'string' && /^\d+$/.test(item.time))
      ? Number(item.time) : NaN;
    const time = new Date(seconds * 1000);
    const postedAt = Number.isFinite(time.getTime()) ? time.toISOString() : '';
    const html = typeof item.content === 'string' ? item.content : '';
    const $ = load(html, null, false);
    const images: string[] = [];
    const addImage = (rawUrl: string): void => {
      const url = allowedCommentAttachmentUrl(rawUrl, listUrl, hosts);
      if (url && !images.includes(url)) images.push(url);
    };
    $('img,source').each((_, element) => {
      const node = $(element);
      const src = node.attr('data-original') ?? node.attr('data-src') ?? node.attr('src');
      if (src) addImage(src);
    });
    if (typeof item.images === 'string') {
      try {
        const metadata: unknown = JSON.parse(item.images);
        if (Array.isArray(metadata)) for (const image of metadata) if (typeof image === 'string') addImage(image);
      } catch { /* Optional source metadata can be malformed. */ }
    } else if (Array.isArray(item.images)) {
      for (const image of item.images) if (typeof image === 'string') addImage(image);
    }
    $('br').replaceWith('\n');
    const bodyText = $.root().text().replace(/\u00a0/g, ' ').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
    if (!bodyText && !images.length) return;
    if (!author || !postedAt) throw new Error('invalid_comment_data');
    if (bodyText.length > 16000 || author.length > 200 || (id && id.length > 200)) throw new Error('comment_field_too_large');
    const issueNo = resolveIssue(bodyText);
    const likeCount = typeof item.top === 'number' && Number.isSafeInteger(item.top) && item.top >= 0 ? item.top : undefined;
    comments.push({
      ...(id ? { sourceCommentId: id } : {}), ...(parentId ? { replyToSourceCommentId: parentId } : {}),
      identityKind: id ? 'native-id' : 'fingerprint', author, postedAt, bodyText, issueNo,
      category: category(bodyText, issueNo, currentIssue), imageUrls: images, likeCount, sourceUrl: listUrl,
    });
  };
  for (const item of value.data) {
    if (!item || typeof item !== 'object') throw new Error('invalid_comment_data');
    const parent = item as Record<string, unknown>;
    parseItem(parent);
    if (Array.isArray(parent.reference_data)) {
      for (const reply of parent.reference_data) parseItem(reply, parent.id == null ? undefined : String(parent.id));
    }
  }
  const hasNext = keysetPage ? total > 1 : page < total;
  if (hasNext && (!tail || !nextLastId)) throw new Error('missing_comment_page_anchor');
  return { comments, page: keysetPage ? expectedPage : page, hasNext, nextLastId, nextLastTop };
}
