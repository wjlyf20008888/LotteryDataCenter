import { parseDrawNumbersJson } from './lottery-verification';
import type { DrawRecord } from './lottery-verification-model';
import {
  NUMBER_ATTRIBUTE_COLUMNS,
  normalizeAttributeValue,
  type NumberAttributeRow,
  type RuleCatalogStatus,
} from './article-organizer-rule-library';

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
  /** Optional, position-safe source attributes. Unknown or malformed source fields are omitted. */
  sourceAttributes?: DrawSourceAttributes;
}

export type DrawAttributeCategory = '生肖' | '波色';
export type DrawAttributePosition = 'front_six' | 'seventh';
export type DrawSourceAttributeSeries = readonly (string | null)[] | Readonly<Record<string, string | null>>;

/** Source-supplied values are retained separately from rule-library values. */
export interface DrawSourceAttributes {
  生肖?: DrawSourceAttributeSeries;
  波色?: DrawSourceAttributeSeries;
}

/** The minimum positional payload needed by the shared attribute projection. */
export interface DrawAttributeInputRecord {
  issueYear: number;
  issueNo: number;
  issueKey: string;
  orderedNumbers: number[];
  positioned: boolean;
  frontSix?: number[];
  specialNumber?: number;
  sourceAttributes?: DrawSourceAttributes;
}

export interface DrawAttributeCell {
  value: string | null;
  status: RuleCatalogStatus;
}

export interface DrawAttributeConflict {
  number: number;
  position: DrawAttributePosition;
  category: DrawAttributeCategory;
  sourceValue: string;
  ruleValue: string;
  ruleStatus: RuleCatalogStatus;
}

export interface DrawAttributeNumber {
  number: number;
  position: DrawAttributePosition;
  attributes: Record<string, DrawAttributeCell>;
  sourceAttributes?: Partial<Record<DrawAttributeCategory, string>>;
}

export interface DrawAttributeRecord {
  issueKey: string;
  issueYear: number;
  issueNo: number;
  orderedNumbers: number[];
  frontSix: number[];
  specialNumber: number;
  positions: DrawAttributeNumber[];
  conflicts: DrawAttributeConflict[];
}

export interface DrawAttributeBatch {
  schema: 'lottery-data-center.draw-attributes.v1';
  ruleYear?: number;
  ruleVersion?: string;
  records: DrawAttributeRecord[];
}

export interface DrawAttributeBatchOptions {
  /** The manually selected rule year. It is never inferred across years. */
  ruleYear?: number;
  /** Version of the supplied rule-library snapshot, when the caller has it. */
  ruleVersion?: string;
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

const sourceAttributeAliases: Record<DrawAttributeCategory, readonly string[]> = {
  生肖: ['生肖', 'zodiac', 'shengxiao', 'animal', 'animalName', 'sourceZodiac'],
  波色: ['波色', 'wave', 'color', 'colour', 'colorName', 'sourceWave', 'sourceColor'],
};

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function sanitizeSourceAttributeSeries(value: unknown): DrawSourceAttributeSeries | undefined {
  if (Array.isArray(value)) {
    if (value.length !== 7) return undefined;
    const values = value.map((item) => {
      if (item == null) return null;
      if (typeof item !== 'string') return undefined;
      const text = item.trim();
      return text && text.length <= 64 ? text : undefined;
    });
    return values.every((item) => item !== undefined) ? values as (string | null)[] : undefined;
  }
  const object = readRecord(value);
  if (!object || Object.keys(object).length > 49) return undefined;
  const values: Record<string, string | null> = {};
  for (const [key, item] of Object.entries(object)) {
    if (!/^\d{1,2}$/u.test(key) || Number(key) < 1 || Number(key) > 49) return undefined;
    if (item == null) { values[key] = null; continue; }
    if (typeof item !== 'string') return undefined;
    const text = item.trim();
    if (!text || text.length > 64) return undefined;
    values[key] = text;
  }
  return Object.keys(values).length ? values : undefined;
}

function readSourceAttributes(row: Record<string, unknown>): DrawSourceAttributes | undefined {
  const containers = [row.sourceAttributes, row.numberAttributes, row.attributes, row];
  const result: DrawSourceAttributes = {};
  for (const category of ['生肖', '波色'] as const) {
    for (const container of containers) {
      const object = readRecord(container);
      if (!object) continue;
      const key = sourceAttributeAliases[category].find((candidate) => Object.prototype.hasOwnProperty.call(object, candidate));
      if (!key) continue;
      const values = sanitizeSourceAttributeSeries(object[key]);
      if (values !== undefined) {
        result[category] = values;
        break;
      }
    }
  }
  return result.生肖 === undefined && result.波色 === undefined ? undefined : result;
}

/** Validate JSON read from 0046 before it is attached to a draw projection. */
export function sanitizePersistedDrawSourceAttributes(value: unknown): DrawSourceAttributes | undefined {
  return readSourceAttributes({ sourceAttributes: value });
}

function sourceAttributeValue(series: DrawSourceAttributeSeries | undefined, number: number, index: number): string | undefined {
  if (Array.isArray(series)) {
    const value = series[index];
    return typeof value === 'string' ? value : undefined;
  }
  const value = series && typeof series === 'object' ? (series as Readonly<Record<string, string | null>>)[String(number)] : undefined;
  return typeof value === 'string' ? value : undefined;
}

function validRuleStatus(value: unknown): value is RuleCatalogStatus {
  return value === 'verified' || value === 'pending_review' || value === 'disabled';
}

function inferRuleYear(rows: readonly NumberAttributeRow[], requested?: number): number | undefined {
  if (requested !== undefined) return requested;
  const years = [...new Set(rows.map((row) => row.ruleYear).filter((year): year is number => Number.isSafeInteger(year)))];
  return years.length === 1 ? years[0] : undefined;
}

function ruleCell(row: NumberAttributeRow | undefined, category: string): DrawAttributeCell {
  const value = typeof row?.values[category] === 'string' && row.values[category].trim() ? row.values[category] : null;
  const status = validRuleStatus(row?.statuses[category]) ? row!.statuses[category] : 'pending_review';
  return { value, status };
}

/**
 * Resolve a bounded set of positioned draw records through the existing
 * rule-library rows. This is a pure read/parse operation: it never opens or
 * writes D1, and it never supplies a fallback number-to-attribute mapping.
 */
export function parseDrawAttributes(
  records: readonly DrawAttributeInputRecord[],
  rows: readonly NumberAttributeRow[],
  options: DrawAttributeBatchOptions = {},
): DrawAttributeBatch {
  if (!Array.isArray(records) || records.length > 500) throw new Error('draw_feed_invalid_attribute_batch');
  if (!Array.isArray(rows)) throw new Error('draw_feed_invalid_attribute_rows');
  if (options.ruleYear !== undefined && (!Number.isSafeInteger(options.ruleYear) || options.ruleYear < 1900 || options.ruleYear > 2200)) {
    throw new Error('draw_feed_invalid_rule_year');
  }
  if (options.ruleVersion !== undefined && (typeof options.ruleVersion !== 'string' || !options.ruleVersion.trim() || options.ruleVersion.trim().length > 128)) {
    throw new Error('draw_feed_invalid_rule_version');
  }
  const byNumber = new Map<number, NumberAttributeRow>();
  const ambiguous = new Set<number>();
  for (const row of rows) {
    if (!Number.isSafeInteger(row?.number) || row.number < 1 || row.number > 49) continue;
    if (byNumber.has(row.number)) ambiguous.add(row.number);
    else byNumber.set(row.number, row);
  }
  const ruleYear = inferRuleYear(rows, options.ruleYear);
  const recordsOut = records.map((record) => {
    const frontSix = record?.frontSix;
    const specialNumber = record?.specialNumber;
    if (!record || !record.positioned || record.orderedNumbers.length !== 7 || frontSix?.length !== 6
      || specialNumber !== record.orderedNumbers[6] || frontSix.some((number: number, index: number) => number !== record.orderedNumbers[index])) {
      throw new Error('draw_feed_invalid_attribute_record');
    }
    const positions: DrawAttributeNumber[] = [];
    const conflicts: DrawAttributeConflict[] = [];
    record.orderedNumbers.forEach((number: number, index: number) => {
      const position: DrawAttributePosition = index < 6 ? 'front_six' : 'seventh';
      const row = ambiguous.has(number) ? undefined : byNumber.get(number);
      const attributes = Object.fromEntries(NUMBER_ATTRIBUTE_COLUMNS.map((category) => [category, ruleCell(row, category)])) as Record<string, DrawAttributeCell>;
      const sourceForNumber: Partial<Record<DrawAttributeCategory, string>> = {};
      for (const category of ['生肖', '波色'] as const) {
        const sourceValue = sourceAttributeValue(record.sourceAttributes?.[category], number, index);
        if (sourceValue === undefined) continue;
        sourceForNumber[category] = sourceValue;
        const cell = attributes[category];
        if (cell.status === 'verified' && cell.value && cell.value !== '待核验'
          && normalizeAttributeValue(category, sourceValue) !== normalizeAttributeValue(category, cell.value)) {
          conflicts.push({ number, position, category, sourceValue, ruleValue: cell.value, ruleStatus: cell.status });
        }
      }
      positions.push({ number, position, attributes, ...(Object.keys(sourceForNumber).length ? { sourceAttributes: sourceForNumber } : {}) });
    });
    return {
      issueKey: record.issueKey, issueYear: record.issueYear, issueNo: record.issueNo,
      orderedNumbers: [...record.orderedNumbers], frontSix: [...frontSix], specialNumber,
      positions, conflicts,
    };
  });
  return {
    schema: 'lottery-data-center.draw-attributes.v1',
    ...(ruleYear !== undefined ? { ruleYear } : {}),
    ...(options.ruleVersion !== undefined ? { ruleVersion: options.ruleVersion.trim() } : {}),
    records: recordsOut,
  };
}

/** Descriptive alias for callers that treat the result as a batch builder. */
export const buildDrawAttributeBatch = parseDrawAttributes;
export const parseDrawAttributeBatch = parseDrawAttributes;

/**
 * Project one D1 `issues.numbers_json` value through the same path as a live
 * feed record.  No date, position, or number-to-attribute fallback is added:
 * the stored payload must itself be a positioned seven-number draw.
 */
export function parsePersistedDrawAttributes(
  input: { issueYear: number; issueNo: number; issueKey: string; numbersJson: unknown; sourceAttributes?: DrawSourceAttributes },
  rows: readonly NumberAttributeRow[],
  options: DrawAttributeBatchOptions = {},
): DrawAttributeRecord {
  const parsed = parseDrawNumbersJson(input.numbersJson);
  if (parsed.status !== 'confirmed' || !parsed.positioned || parsed.orderedNumbers.length !== 7
    || !parsed.frontSix || parsed.frontSix.length !== 6 || parsed.specialNumber === undefined) {
    throw new Error('draw_feed_invalid_attribute_record');
  }
  return parseDrawAttributes([{
    issueYear: input.issueYear,
    issueNo: input.issueNo,
    issueKey: input.issueKey,
    orderedNumbers: parsed.orderedNumbers,
    positioned: true,
    frontSix: parsed.frontSix,
    specialNumber: parsed.specialNumber,
    ...(input.sourceAttributes ? { sourceAttributes: input.sourceAttributes } : {}),
  }], rows, options).records[0];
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
  const sourceAttributes = readSourceAttributes(row);
  return {
    issueYear, issueNo, issueKey: `new_macau_mark_six:${issueYear}:${issueNo}`,
    openTime: time.openTime, drawDate: time.drawDate, orderedNumbers: parsed.orderedNumbers,
    drawStatus: 'confirmed', positioned: true, identityReliable: true,
    frontSix: parsed.frontSix, specialNumber: parsed.specialNumber,
    source: latestEndpoint, sourceVerified, verified: sourceVerified === true,
    ...(sourceAttributes ? { sourceAttributes } : {}),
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
