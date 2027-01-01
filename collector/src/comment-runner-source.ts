import { HttpClient, readResponseBytes, decodeHtml } from './http/client.js';
import { UrlPolicy } from './security/url-policy.js';
import { JINNIU_BASE_URL, JINNIU_COMMENT_PROFILE } from './parsing/jinniu-rules.js';
import {
  MAX_COMMENT_RESPONSE_BYTES,
  CommentResponseParseError,
  parseRunnerCommentPage,
  type RunnerCommentPage,
} from './comment-runner-parser.js';

export type CommentResponseFormat =
  | 'json'
  | 'jsonp'
  | 'empty'
  | 'html'
  | 'truncated'
  | 'tail-abnormal'
  | 'network-error'
  | 'unknown';

export interface CommentResponseDiagnostic {
  /** The request role, never a source URL. */
  stage: 'source-list' | 'record';
  /** One-based source-service candidate number; omitted for the source list. */
  candidateIndex?: number;
  /** Page requested from the logical collector scan. */
  logicalPage: number;
  /** Page parameter sent to the source service. */
  requestPage: number;
  status?: number;
  contentType?: string;
  declaredBytes?: number;
  actualBytes?: number;
  format: CommentResponseFormat;
  outcome: 'success' | 'failure';
  /** Fixed internal code only; never an exception message or source data. */
  failureCode?: string;
  /** Character offset in the response, when the parser exposed a safe offset. */
  failurePosition?: number;
  /** At most one retry is permitted for a transient tiny JSON placeholder. */
  retryAttempt?: number;
}

export type CommentResponseDiagnosticSink = (event: Readonly<CommentResponseDiagnostic>) => void;

interface CommentResponsePayload {
  text: string;
  status: number;
  contentType?: string;
  declaredBytes?: number;
  actualBytes: number;
}

function normalizeResponsePayload(value: CommentResponsePayload | string): CommentResponsePayload {
  if (typeof value !== 'string') return value;
  return { text: value, status: 200, actualBytes: Buffer.byteLength(value, 'utf8') };
}

interface CommentRequestContext {
  stage: CommentResponseDiagnostic['stage'];
  candidateIndex?: number;
  logicalPage: number;
  requestPage: number;
}

function contentLength(response: Response): number | undefined {
  const value = response.headers.get('content-length');
  if (value === null) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function classifyFormat(payload: string): CommentResponseFormat {
  const value = payload.trimStart();
  if (!value) return 'empty';
  if (value.startsWith('<')) return 'html';
  if (value.startsWith('{') || value.startsWith('[')) return 'json';
  if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\s*\(/u.test(value)) return 'jsonp';
  return 'unknown';
}

function formatForFailure(payload: string, error: unknown): CommentResponseFormat {
  if (error instanceof CommentResponseParseError) {
    if (error.failure === 'empty') return 'empty';
    if (error.failure === 'html') return 'html';
    if (error.failure === 'truncated') return 'truncated';
    if (error.failure === 'trailing') return 'tail-abnormal';
  }
  return classifyFormat(payload);
}

function safeFailureCode(error: unknown): string {
  if (error instanceof CommentResponseParseError) return error.code;
  if (error instanceof Error && error.message === 'comment_time_budget_exceeded') return error.message;
  if (error instanceof Error && error.message === 'comment_cursor_source_empty') return error.message;
  if (error instanceof Error && /^(?:comment_source_http_|comment_server_|comment_response_|comment_flat_|missing_comment_|invalid_comment_)/u.test(error.message)) {
    return error.message;
  }
  return 'comment_source_network_error';
}

function failurePosition(error: unknown): number | undefined {
  return error instanceof CommentResponseParseError && Number.isSafeInteger(error.position)
    ? error.position : undefined;
}

function shouldRetryTinyJson(response: CommentResponsePayload, error: unknown, retryAttempt: number): boolean {
  if (retryAttempt > 0 || response.status !== 200 || response.actualBytes > 2) return false;
  if ((response.contentType ?? '').split(';', 1)[0].trim() !== 'application/json') return false;
  const code = error instanceof Error ? error.message : '';
  return code === 'invalid_comment_data' || code === 'invalid_comment_json' || code === 'invalid_comment_jsonp';
}

function isTinyJsonPlaceholder(response: CommentResponsePayload): boolean {
  return response.status === 200 && response.actualBytes <= 2
    && (response.contentType ?? '').split(';', 1)[0].trim() === 'application/json'
}

export function validateCommentListUrl(raw: string): string {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error('invalid_comment_list_url'); }
  if (url.origin !== new URL(JINNIU_BASE_URL).origin) throw new Error('unsupported_comment_source');
  if (url.pathname !== '/pinglun.html' || url.username || url.password || url.hash) throw new Error('invalid_comment_list_url');
  return url.toString();
}

/** Only the public source page may nominate a JSONP service. Redirects are rejected. */
export function commentServiceCandidates(html: string): string[] {
  const encoded = /["']?configUrls["']?\s*:\s*decodeURIComponent\(atob\(["']([^"']+)["']\)\)/i.exec(html)?.[1];
  if (!encoded || encoded.length > 8192) throw new Error('comment_server_config_missing');
  let decoded: string;
  try { decoded = decodeURIComponent(Buffer.from(encoded, 'base64').toString('utf8')); }
  catch { throw new Error('comment_server_config_encoding'); }
  const candidates: string[] = [];
  for (const value of decoded.split(',')) {
    try {
      const url = new URL(value.trim());
      // The configured Jinniu source uses HTTPS port 17466. Only its public
      // page may nominate service endpoints; DNS/IP validation still runs
      // before each request in HttpClient.
      if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
        || (url.port && url.port !== '443' && url.port !== '17466')) continue;
      url.pathname = url.pathname.replace(/\/?$/, '/') + 'com/';
      if (!candidates.includes(url.toString())) candidates.push(url.toString());
    } catch { /* Ignore invalid candidates. */ }
  }
  if (!candidates.length) throw new Error('comment_server_config_no_https');
  if (candidates.length > 12) throw new Error('comment_server_config_too_many');
  return candidates;
}

export function commentRecordUrl(server: string, page: number, lastId?: string, lastTop?: number): string {
  const url = new URL('record.html', server);
  for (const [key, value] of Object.entries({
    callback: 'codexCommentResponse', orderby: 'plid', id: JINNIU_COMMENT_PROFILE.serviceSiteId,
    classid: '0', id2: '', key_word: '', key_msg_word: '',
  })) url.searchParams.set(key, value);
  if (page > 1) {
    url.searchParams.set('page', String(page));
    if (lastId) url.searchParams.set('lastid', lastId);
    if (lastTop !== undefined) url.searchParams.set('last_top', String(lastTop));
  }
  return url.toString();
}

export class CommentSource {
  private readonly http: HttpClient;
  private readonly listUrl: string;
  private server?: string;
  private serverCandidateIndex?: number;

  constructor(listUrl: string, private readonly currentIssue: number, private readonly allowedHosts: readonly string[],
    private readonly deadline: number, fetchImpl: typeof fetch = fetch,
    private readonly onDiagnostic?: CommentResponseDiagnosticSink) {
    this.listUrl = validateCommentListUrl(listUrl);
    const referer = this.listUrl;
    this.http = new HttpClient({
      urlPolicy: new UrlPolicy({ allowedProtocols: ['https:'], maxRedirects: 0 }),
      defaultTimeoutMs: 10000,
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
      fetchImpl: (input, init) => {
        const headers = new Headers(init?.headers);
        headers.set('referer', referer);
        headers.set('accept-language', 'zh-CN,zh;q=0.9,en;q=0.8');
        return fetchImpl(input, { ...init, headers });
      },
    });
  }

  private emitDiagnostic(event: CommentResponseDiagnostic): void {
    try { this.onDiagnostic?.(event); } catch { /* Diagnostics must never break collection. */ }
  }

  private async get(url: string, limit: number, context: CommentRequestContext): Promise<CommentResponsePayload> {
    const remaining = this.deadline - Date.now();
    if (remaining <= 0) {
      this.emitDiagnostic({ ...context, format: 'network-error', outcome: 'failure', failureCode: 'comment_time_budget_exceeded' });
      throw new Error('comment_time_budget_exceeded');
    }
    let managed;
    try {
      managed = await this.http.request(url, { timeoutMs: Math.min(10000, remaining) });
    } catch (error) {
      this.emitDiagnostic({ ...context, format: 'network-error', outcome: 'failure', failureCode: safeFailureCode(error) });
      throw error;
    }
    const { response } = managed;
    const contentType = response.headers.get('content-type')?.trim().toLowerCase() || undefined;
    const declaredBytes = contentLength(response);
    try {
      if (!managed.response.ok) {
        await managed.response.body?.cancel().catch(() => undefined);
        this.emitDiagnostic({ ...context, status: response.status, contentType, declaredBytes,
          format: 'unknown', outcome: 'failure', failureCode: 'comment_source_http_' + response.status });
        throw new Error('comment_source_http_' + managed.response.status);
      }
      const bytes = await readResponseBytes(managed.response, limit, url);
      return { text: decodeHtml(bytes, contentType ?? null), status: response.status, contentType, declaredBytes, actualBytes: bytes.length };
    } catch (error) {
      if (!(error instanceof Error && error.message.startsWith('comment_source_http_'))) {
        this.emitDiagnostic({ ...context, status: response.status, contentType, declaredBytes,
          format: 'network-error', outcome: 'failure', failureCode: 'comment_source_response_read_failed' });
      }
      throw error;
    } finally { managed.release(); }
  }

  private async readRecordPage(url: string, context: CommentRequestContext, expectedPage: number, lastId?: string): Promise<RunnerCommentPage> {
    for (let retryAttempt = 0; ; retryAttempt += 1) {
      const response = normalizeResponsePayload(await this.get(url, MAX_COMMENT_RESPONSE_BYTES, context));
      // Some source nodes return a two-byte JSON placeholder whose decoded
      // text is not stable enough to match literally (occasionally logged as
      // format=unknown). On continuation pages it carries no page metadata,
      // so treat it as the same bounded stale-cursor signal as raw [].
      const tinyJsonContinuation = isTinyJsonPlaceholder(response) && context.logicalPage > 1;
      // Classify repeated raw [] placeholders before parser errors so cursor
      // recovery can handle them without reporting invalid_comment_data.
      if (tinyJsonContinuation && retryAttempt > 0) {
        this.emitDiagnostic({ ...context, status: response.status, contentType: response.contentType,
          declaredBytes: response.declaredBytes, actualBytes: response.actualBytes, format: classifyFormat(response.text),
          outcome: 'failure', failureCode: 'comment_cursor_source_empty', retryAttempt });
        throw new Error('comment_cursor_source_empty');
      }
      try {
        const result = parseRunnerCommentPage(response.text, this.listUrl, this.currentIssue, this.allowedHosts,
          expectedPage, expectedPage > 1 ? lastId : undefined);
        this.emitDiagnostic({ ...context, status: response.status, contentType: response.contentType,
          declaredBytes: response.declaredBytes, actualBytes: response.actualBytes, format: classifyFormat(response.text),
          outcome: 'success', ...(retryAttempt ? { retryAttempt } : {}) });
        return result;
      } catch (error) {
        const retryTinyJson = shouldRetryTinyJson(response, error, retryAttempt);
        const cursorEmpty = !retryTinyJson && tinyJsonContinuation;
        this.emitDiagnostic({ ...context, status: response.status, contentType: response.contentType,
          declaredBytes: response.declaredBytes, actualBytes: response.actualBytes, format: formatForFailure(response.text, error),
          outcome: 'failure', failureCode: safeFailureCode(cursorEmpty ? new Error('comment_cursor_source_empty') : error), failurePosition: failurePosition(error),
          ...(retryAttempt ? { retryAttempt } : {}) });
        if (!retryTinyJson) {
          // A raw [] has no pagination metadata. It is a source placeholder,
          // not an authoritative end marker. On continuation pages, let the
          // caller perform a bounded no-cursor check so a stale cursor can be
          // recovered without advancing or losing the saved checkpoint.
          if (cursorEmpty) {
            throw new Error('comment_cursor_source_empty');
          }
          throw error;
        }
      }
    }
  }

  async readPage(page: number, lastId?: string, lastTop?: number): Promise<RunnerCommentPage> {
    if (!this.server) {
      const listResponse = normalizeResponsePayload(await this.get(this.listUrl, 2 * 1024 * 1024, {
        stage: 'source-list', logicalPage: 1, requestPage: 1,
      }));
      let candidates: string[];
      try {
        candidates = commentServiceCandidates(listResponse.text);
        this.emitDiagnostic({ stage: 'source-list', logicalPage: 1, requestPage: 1, status: listResponse.status,
          contentType: listResponse.contentType, declaredBytes: listResponse.declaredBytes, actualBytes: listResponse.actualBytes,
          format: classifyFormat(listResponse.text), outcome: 'success' });
      } catch (error) {
        this.emitDiagnostic({ stage: 'source-list', logicalPage: 1, requestPage: 1, status: listResponse.status,
          contentType: listResponse.contentType, declaredBytes: listResponse.declaredBytes, actualBytes: listResponse.actualBytes,
          format: classifyFormat(listResponse.text), outcome: 'failure', failureCode: safeFailureCode(error),
          failurePosition: failurePosition(error) });
        throw error;
      }
      let lastProtocolError: Error | undefined;
      for (const [candidateOffset, candidate] of candidates.entries()) {
        const candidateIndex = candidateOffset + 1;
        try {
          // A service root can return HTTP 200 with an empty body while its
          // record endpoint is unavailable or returns an error page. Probe
          // the actual JSONP contract and keep the parsed first page so a
          // transient/invalid candidate cannot become the selected server.
          const firstUrl = commentRecordUrl(candidate, 1);
          const firstPage = await this.readRecordPage(firstUrl, {
            stage: 'record', candidateIndex, logicalPage: 1, requestPage: 1,
          }, 1);
          this.server = candidate;
          this.serverCandidateIndex = candidateIndex;
          if (page === 1 && lastId === undefined && lastTop === undefined) return firstPage;
          break;
        } catch (error) {
          if (error instanceof Error && /^(?:invalid_comment_|comment_response_empty|comment_flat_page_limit_exceeded|missing_comment_page_anchor)/u.test(error.message)) {
            lastProtocolError = error;
          }
          // Try only the next source-provided candidate. Network and protocol
          // errors are deliberately not returned with source response data.
        }
      }
      if (!this.server) throw lastProtocolError ?? new Error('comment_server_unavailable');
    }
    if (page > 1 && !lastId) throw new Error('missing_comment_page_anchor');
    // The source applies both lastid and the page offset. Advancing both
    // skips pages, so use page 2 for every keyset continuation.
    const sourcePage = page > 1 ? 2 : 1;
    try {
      return await this.readRecordPage(commentRecordUrl(this.server, sourcePage, lastId, lastTop), {
        stage: 'record', candidateIndex: this.serverCandidateIndex, logicalPage: page, requestPage: sourcePage,
      }, page, lastId);
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'comment_cursor_source_empty') throw error;
      // The source can return a bare [] for an expired/stale lastid while the
      // same logical page is still available. Probe that page without a
      // cursor, once. A valid non-empty response proves the cursor was bad;
      // a valid explicit empty envelope proves the source really ended.
      try {
        const control = await this.readRecordPage(commentRecordUrl(this.server, page), {
          stage: 'record', candidateIndex: this.serverCandidateIndex, logicalPage: page, requestPage: page,
        }, page);
        if (!control.comments.length && !control.hasNext) return control;
      } catch { /* Preserve the original placeholder failure. */ }
      throw error;
    }
  }

  close(): Promise<void> { return this.http.close(); }
}
