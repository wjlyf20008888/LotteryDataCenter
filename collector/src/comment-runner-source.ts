import { HttpClient, readResponseText } from './http/client.js';
import { UrlPolicy } from './security/url-policy.js';
import { JINNIU_BASE_URL, JINNIU_COMMENT_PROFILE } from './parsing/jinniu-rules.js';
import { MAX_COMMENT_RESPONSE_BYTES, parseRunnerCommentPage, type RunnerCommentPage } from './comment-runner-parser.js';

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

  constructor(listUrl: string, private readonly currentIssue: number, private readonly allowedHosts: readonly string[],
    private readonly deadline: number, fetchImpl: typeof fetch = fetch) {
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

  private async get(url: string, limit: number): Promise<string> {
    const remaining = this.deadline - Date.now();
    if (remaining <= 0) throw new Error('comment_time_budget_exceeded');
    const managed = await this.http.request(url, { timeoutMs: Math.min(10000, remaining) });
    try {
      if (!managed.response.ok) {
        await managed.response.body?.cancel().catch(() => undefined);
        throw new Error('comment_source_http_' + managed.response.status);
      }
      return await readResponseText(managed.response, limit, url);
    } finally { managed.release(); }
  }

  async readPage(page: number, lastId?: string, lastTop?: number): Promise<RunnerCommentPage> {
    if (!this.server) {
      const html = await this.get(this.listUrl, 2 * 1024 * 1024);
      const candidates = commentServiceCandidates(html);
      let lastProtocolError: Error | undefined;
      for (const candidate of candidates) {
        try {
          // A service root can return HTTP 200 with an empty body while its
          // record endpoint is unavailable or returns an error page. Probe
          // the actual JSONP contract and keep the parsed first page so a
          // transient/invalid candidate cannot become the selected server.
          const firstPayload = await this.get(commentRecordUrl(candidate, 1), MAX_COMMENT_RESPONSE_BYTES);
          const firstPage = parseRunnerCommentPage(firstPayload, this.listUrl, this.currentIssue, this.allowedHosts, 1);
          this.server = candidate;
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
    const payload = await this.get(commentRecordUrl(this.server, sourcePage, lastId, lastTop), MAX_COMMENT_RESPONSE_BYTES);
    return parseRunnerCommentPage(payload, this.listUrl, this.currentIssue, this.allowedHosts, page, page > 1 ? lastId : undefined);
  }

  close(): Promise<void> { return this.http.close(); }
}
