import { parseDrawNumbersJson } from './lottery-verification';
import type { DrawRecord } from './lottery-verification-model';

const latestEndpoint = 'https://macaumarksix.com/api/macaujc2.com';
const historyEndpoint = 'https://history.macaumarksix.com/history/macaujc2/y/{year}';
const maxResponseBytes = 5 * 1024 * 1024;

/** A structurally validated source record. `verified` is the upstream flag. */
export interface DrawFeedRecord extends DrawRecord {
  issueYear: number;
  issueNo: number;
  issueKey: string;
  openTime: string;
  drawDate: string;
  orderedNumbers: number[];
  source: string;
  /** The upstream verify flag; null when it was not supplied or was unrecognised. */
  sourceVerified: boolean | null;
  /** True only when the upstream explicitly reports verification. */
  verified: boolean;
}

export interface DrawFeedOptions {
  fetchImpl?: typeof fetch;
  latestUrl?: string;
  /** Must contain the literal {year} placeholder. */
  historyUrl?: string;
  /** Must contain the literal {year} placeholder. */
  historyUrlTemplate?: string;
  timeoutMs?: number;
  /** Maximum returned records for a single year, from 1 through 500. */
  limit?: number;
}

function parseMacauTime(value: unknown): { openTime: string; drawDate: string; year: number } {
  if (typeof value !== 'string') throw new Error('draw_feed_invalid_time');
  const match = /^(20\d{2})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/u.exec(value.trim());
  if (!match) throw new Error('draw_feed_invalid_time');
  const [, year, month, day, hour, minute, second] = match;
  const local = `${year}-${month}-${day}T${hour}:${minute}:${second}`;
  const time = new Date(`${local}+08:00`);
  // Date normalizes some impossible dates, including February 30.
  if (!Number.isFinite(time.getTime()) || new Date(time.getTime() + 8 * 3_600_000).toISOString().slice(0, 19) !== local) {
    throw new Error('draw_feed_invalid_time');
  }
  return { openTime: time.toISOString(), drawDate: local.slice(0, 10), year: Number(year) };
}

function parseIssueIdentity(value: unknown): { issueYear: number; issueNo: number } {
  const expect = typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
  const identity = /^(20\d{2})(\d{3})$/u.exec(expect);
  if (!identity || Number(identity[2]) < 1) throw new Error('draw_feed_invalid_issue');
  return { issueYear: Number(identity[1]), issueNo: Number(identity[2]) };
}

/** Parse the LotteryManager expect/openTime/type/openCode response shape. */
export function parseDrawFeedRecord(value: unknown): DrawFeedRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('draw_feed_invalid_record');
  const row = value as Record<string, unknown>;
  if (row.type !== '8' && row.type !== 8) throw new Error('draw_feed_invalid_type');
  const { issueYear, issueNo } = parseIssueIdentity(row.expect);
  const time = parseMacauTime(row.openTime);
  if (time.year !== issueYear) throw new Error('draw_feed_issue_year_mismatch');
  // The source defines openCode as comma-separated positions, with the special last.
  const tokens = typeof row.openCode === 'string' ? row.openCode.split(',').map((token) => token.trim()) : [];
  if (tokens.length !== 7 || tokens.some((token) => !/^\d{1,2}$/u.test(token))) throw new Error('draw_feed_invalid_numbers');
  const parsed = parseDrawNumbersJson(tokens);
  if (parsed.status !== 'confirmed' || !parsed.positioned) throw new Error('draw_feed_invalid_numbers');
  const sourceVerified = row.verify === true || row.verify === 'true' || row.verify === 1 || row.verify === '1' ? true
    : row.verify === false || row.verify === 'false' || row.verify === 0 || row.verify === '0' ? false : null;
  return {
    issueYear, issueNo, issueKey: `new_macau_mark_six:${issueYear}:${issueNo}`,
    openTime: time.openTime, drawDate: time.drawDate, orderedNumbers: parsed.orderedNumbers,
    drawStatus: 'confirmed', positioned: true, identityReliable: true,
    frontSix: parsed.frontSix, specialNumber: parsed.specialNumber,
    source: latestEndpoint, sourceVerified, verified: sourceVerified === true,
  };
}

async function readJson(url: string, options: DrawFeedOptions): Promise<unknown> {
  const timeout = options.timeoutMs ?? 10_000;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 60_000) throw new Error('draw_feed_invalid_timeout');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  // Never propagate fetch, stream or JSON parser messages. They may contain
  // URLs, credentials, response bodies or platform-specific diagnostics.
  const transportError = (error: unknown) => {
    const detail = error && typeof error === 'object' ? error as { name?: unknown; code?: unknown; cause?: { code?: unknown } } : {};
    const timeoutError = controller.signal.aborted || detail.name === 'TimeoutError' || detail.name === 'AbortError'
      || detail.code === 'ETIMEDOUT' || detail.cause?.code === 'UND_ERR_CONNECT_TIMEOUT' || detail.cause?.code === 'ETIMEDOUT';
    return new Error(timeoutError ? 'draw_feed_timeout' : 'draw_feed_network');
  };
  try {
    let response: Response;
    try {
      response = await (options.fetchImpl ?? fetch)(url, {
        // Workers without fetch_redirect_error reject redirect: 'error' before
        // sending the request. Manual mode still prevents following redirects.
        method: 'GET', headers: { accept: 'application/json' }, signal: controller.signal, redirect: 'manual',
      });
    } catch (error) {
      throw transportError(error);
    }
    if (!response.ok) throw new Error(`draw_feed_http_${response.status}`);
    const length = response.headers.get('content-length');
    if (length && Number(length) > maxResponseBytes) throw new Error('draw_feed_response_too_large');
    if (!response.body) throw new Error('draw_feed_empty_response');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let bytes = 0;
    let body = '';
    try {
      for (;;) {
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try {
          chunk = await reader.read();
        } catch (error) {
          throw transportError(error);
        }
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > maxResponseBytes) {
          await reader.cancel();
          throw new Error('draw_feed_response_too_large');
        }
        body += decoder.decode(chunk.value, { stream: true });
      }
      body += decoder.decode();
    } finally {
      reader.releaseLock();
    }
    try {
      return JSON.parse(body) as unknown;
    } catch {
      throw new Error('draw_feed_json');
    }
  } finally {
    clearTimeout(timer);
  }
}

function rowsFromPayload(payload: unknown, allowSingleton: boolean): unknown[] {
  if (Array.isArray(payload)) return payload;
  if (payload && typeof payload === 'object') {
    const obj = payload as Record<string, unknown>;
    if (obj.result === false) throw new Error('draw_feed_upstream_error');
    if (Array.isArray(obj.data)) return obj.data;
    if (allowSingleton && 'expect' in obj) return [obj];
  }
  throw new Error('draw_feed_invalid_response');
}

function parseRows(rows: unknown[], source: string, year?: number): DrawFeedRecord[] {
  const seen = new Set<string>();
  const records: DrawFeedRecord[] = [];
  for (const row of rows) {
    // The history endpoint can include records from the preceding year.
    // Select by the source issue before validating the rest of each record.
    if (year !== undefined) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('draw_feed_invalid_record');
      if (parseIssueIdentity((row as Record<string, unknown>).expect).issueYear !== year) continue;
    }
    const record = parseDrawFeedRecord(row);
    if (seen.has(record.issueKey)) throw new Error('draw_feed_duplicate_issue');
    seen.add(record.issueKey);
    records.push({ ...record, source });
  }
  if (year !== undefined && records.length === 0) throw new Error('draw_feed_history_year_mismatch');
  return records.sort((a, b) => b.issueYear - a.issueYear || b.issueNo - a.issueNo);
}

/** Parse a source array or its data wrapper, validating every row before limiting. */
export function parseDrawFeed(payload: unknown, options: { expectedYear?: number; limit?: number; source?: string } = {}): DrawFeedRecord[] {
  if (options.expectedYear !== undefined && (!Number.isSafeInteger(options.expectedYear) || options.expectedYear < 2000 || options.expectedYear > 2099)) {
    throw new Error('draw_feed_invalid_year');
  }
  if (options.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > 500)) {
    throw new Error('draw_feed_invalid_limit');
  }
  const source = options.source ?? (options.expectedYear === undefined ? latestEndpoint : historyEndpoint.replace('{year}', String(options.expectedYear)));
  return parseRows(rowsFromPayload(payload, options.expectedYear === undefined), source, options.expectedYear)
    .slice(0, options.limit ?? 500);
}

/** Read the latest completed draw. No persistence or fallback is performed. */
export async function fetchLatestDraw(options: DrawFeedOptions = {}): Promise<DrawFeedRecord> {
  const url = options.latestUrl ?? latestEndpoint;
  const records = parseDrawFeed(await readJson(url, options), { source: url });
  if (!records.length) throw new Error('draw_feed_empty_response');
  return records[0];
}

/** Read at most `limit` newest records from one calendar year, newest first. */
export async function fetchDrawHistory(year: number, options: DrawFeedOptions = {}): Promise<DrawFeedRecord[]> {
  if (!Number.isSafeInteger(year) || year < 2000 || year > 2099) throw new Error('draw_feed_invalid_year');
  const limit = options.limit ?? 500;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new Error('draw_feed_invalid_limit');
  const template = options.historyUrlTemplate ?? options.historyUrl ?? historyEndpoint;
  if (!template.includes('{year}')) throw new Error('draw_feed_invalid_history_url');
  const url = template.replaceAll('{year}', String(year));
  return parseDrawFeed(await readJson(url, options), { expectedYear: year, limit, source: url });
}

/** Read the most recent completed draw from the public feed. */
export const readLatestDraw = fetchLatestDraw;
/** Read a bounded set of records from one year, newest first. */
export const readHistoricalDraws = fetchDrawHistory;
