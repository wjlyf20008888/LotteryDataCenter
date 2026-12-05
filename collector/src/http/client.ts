import { setTimeout as sleep } from 'node:timers/promises';
import { Agent, type Dispatcher } from 'undici';
import { UnsafeUrlError, UrlPolicy } from '../security/url-policy.js';
import type { ValidatedUrl } from '../security/url-policy.js';

export interface RequestEvent {
  url: string;
  finalUrl?: string;
  status?: number;
  durationMs: number;
  error?: string;
}

export interface ManagedResponse {
  response: Response;
  finalUrl: string;
  release: () => void;
}

export interface HttpClientOptions {
  urlPolicy: UrlPolicy;
  fetchImpl?: typeof fetch;
  defaultTimeoutMs?: number;
  userAgent?: string;
  onRequest?: (event: RequestEvent) => void;
}

export interface RequestOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  shouldContinue?: () => boolean;
  onRetry?: () => void;
}

export class HttpStatusError extends Error {
  readonly status: number;
  readonly url: string;

  constructor(status: number, url: string) {
    super(`HTTP ${status} for ${url}`);
    this.name = 'HttpStatusError';
    this.status = status;
    this.url = url;
  }
}

export class BodyTooLargeError extends Error {
  constructor(url: string, maxBytes: number) {
    super(`Response exceeded ${maxBytes} bytes: ${url}`);
    this.name = 'BodyTooLargeError';
  }
}

export class TimeBudgetExceededError extends Error {
  constructor() {
    super('Task time budget was exhausted');
    this.name = 'TimeBudgetExceededError';
  }
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export class HttpClient {
  private readonly urlPolicy: UrlPolicy;
  private readonly fetchImpl: typeof fetch;
  private readonly defaultTimeoutMs: number;
  private readonly userAgent: string;
  private readonly onRequest?: (event: RequestEvent) => void;
  private readonly pinnedAgents = new Map<string, Agent>();

  constructor(options: HttpClientOptions) {
    this.urlPolicy = options.urlPolicy;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.defaultTimeoutMs = Math.max(100, options.defaultTimeoutMs ?? 15_000);
    this.userAgent = options.userAgent ?? 'LotteryDataCenter-Collector/0.1';
    this.onRequest = options.onRequest;
  }

  async request(rawUrl: string, options: Pick<RequestOptions, 'timeoutMs' | 'signal'> = {}): Promise<ManagedResponse> {
    let current = await this.urlPolicy.validateForRequest(rawUrl);
    const timeoutMs = Math.max(100, options.timeoutMs ?? this.defaultTimeoutMs);

    for (let redirectCount = 0; ; redirectCount += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const started = performance.now();
      try {
        const requestSignal = options.signal
          ? AbortSignal.any([controller.signal, options.signal])
          : controller.signal;
        const requestInit = {
          method: 'GET',
          redirect: 'manual',
          signal: requestSignal,
          dispatcher: this.getPinnedAgent(current) as unknown as Dispatcher,
          headers: {
            accept: '*/*',
            'user-agent': this.userAgent,
          },
        } as RequestInit & { dispatcher?: Dispatcher };
        const response = await this.fetchImpl(current.url.href, requestInit as RequestInit);
        const durationMs = performance.now() - started;
        this.onRequest?.({ url: rawUrl, finalUrl: current.url.href, status: response.status, durationMs });

        if (REDIRECT_STATUSES.has(response.status)) {
          const location = response.headers.get('location');
          await response.body?.cancel();
          clearTimeout(timer);
          if (!location) {
            return { response, finalUrl: current.url.href, release: () => undefined };
          }
          if (redirectCount >= this.urlPolicy.maxRedirects) {
            throw new Error(`Too many redirects for ${rawUrl}`);
          }
          current = await this.urlPolicy.validateForRequest(location, current.url.href);
          continue;
        }

        return {
          response,
          finalUrl: current.url.href,
          release: () => clearTimeout(timer),
        };
      } catch (error) {
        clearTimeout(timer);
        this.onRequest?.({
          url: rawUrl,
          finalUrl: current.url.href,
          durationMs: performance.now() - started,
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
    }
  }

  async close(): Promise<void> {
    const agents = [...this.pinnedAgents.values()];
    this.pinnedAgents.clear();
    await Promise.all(agents.map((agent) => agent.close()));
  }

  private getPinnedAgent(validated: ValidatedUrl): Agent {
    const key = `${validated.url.protocol}//${validated.hostname}:${validated.url.port || (validated.url.protocol === 'https:' ? '443' : '80')}|${validated.connectAddress}`;
    const existing = this.pinnedAgents.get(key);
    if (existing) {
      return existing;
    }
    const connectAddress = validated.connectAddress;
    const family = validated.addressFamily;
    const agent = new Agent({
      connect: {
        lookup: (_hostname, _options, callback) => {
          callback(null, [{ address: connectAddress, family }]);
        },
      },
    } as ConstructorParameters<typeof Agent>[0]);
    this.pinnedAgents.set(key, agent);
    return agent;
  }

  async requestWithRetry(rawUrl: string, options: RequestOptions = {}): Promise<ManagedResponse> {
    const maxRetries = Math.max(0, Math.min(5, Math.floor(options.maxRetries ?? 2)));
    const retryBaseDelayMs = Math.max(10, options.retryBaseDelayMs ?? 250);
    let lastError: unknown;

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      if (options.shouldContinue && !options.shouldContinue()) {
        throw new TimeBudgetExceededError();
      }
      try {
        const managed = await this.request(rawUrl, options);
        if (!this.isRetryableStatus(managed.response.status) || attempt === maxRetries) {
          return managed;
        }
        await managed.response.body?.cancel();
        managed.release();
        lastError = new HttpStatusError(managed.response.status, managed.finalUrl);
      } catch (error) {
        lastError = error;
        if ((options.shouldContinue && !options.shouldContinue()) || options.signal?.aborted) {
          throw new TimeBudgetExceededError();
        }
        if (error instanceof UnsafeUrlError) {
          throw error;
        }
        if (attempt === maxRetries) {
          throw error;
        }
      }

      options.onRetry?.();
      const delay = retryBaseDelayMs * 2 ** attempt;
      if (options.shouldContinue && !options.shouldContinue()) {
        throw new TimeBudgetExceededError();
      }
      await sleep(delay);
    }

    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  private isRetryableStatus(status: number): boolean {
    return status === 408 || status === 425 || status === 429 || status >= 500;
  }
}

export async function readResponseBytes(response: Response, maxBytes: number, url: string): Promise<Buffer> {
  const contentLength = response.headers.get('content-length');
  if (contentLength !== null) {
    const declared = Number(contentLength);
    if (!Number.isInteger(declared) || declared < 0) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Invalid Content-Length for ${url}: ${contentLength}`);
    }
    if (declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new BodyTooLargeError(url, maxBytes);
    }
  }

  if (!response.body) {
    return Buffer.alloc(0);
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      const chunk = Buffer.from(value);
      total += chunk.length;
      if (total > maxBytes) {
        await reader.cancel();
        throw new BodyTooLargeError(url, maxBytes);
      }
      chunks.push(chunk);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  }
  return Buffer.concat(chunks, total);
}

export function decodeHtml(bytes: Buffer, contentType: string | null): string {
  const charsetFromHeader = contentType?.match(/charset\s*=\s*["']?([^;"'\s]+)/i)?.[1];
  const prefix = bytes.subarray(0, 4096).toString('latin1');
  const charsetFromMeta = prefix.match(/<meta[^>]+charset\s*=\s*["']?([^\s"'>/]+)/i)?.[1];
  const charset = (charsetFromHeader ?? charsetFromMeta ?? 'utf-8').toLowerCase();
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

export async function readResponseText(response: Response, maxBytes: number, url: string): Promise<string> {
  const bytes = await readResponseBytes(response, maxBytes, url);
  return decodeHtml(bytes, response.headers.get('content-type'));
}
