import { toDrawRecord } from './lottery-verification';
import type { DrawRecord, DrawStatus } from './lottery-verification-model';

type D1Result<T> = { results?: T[] };
type D1Like = { prepare: (sql: string) => { bind: (...values: unknown[]) => { all: <T>() => Promise<D1Result<T>> } } };

export interface DrawImportRow {
  issueNo?: unknown;
  issueYear?: unknown;
  issueKey?: unknown;
  drawDate?: unknown;
  numbersJson?: unknown;
  status?: unknown;
}

export interface ManualDrawImportResult {
  rows: DrawImportRow[];
  errors: string[];
}

export interface DrawFallbackContext {
  lotteryId: string;
  limit: number;
  reason: 'empty' | 'd1_error';
  error?: string;
}

export interface DrawFallbackProvider {
  name: string;
  read: (context: DrawFallbackContext) => Promise<readonly DrawImportRow[] | ManualDrawImportResult>;
}

export interface DrawReadOptions {
  limit?: number;
  fallback?: DrawFallbackProvider;
}

export interface DrawReadResult {
  records: DrawRecord[];
  invalidRows: number;
  unpositionedRows: number;
  source: 'd1' | 'manual' | 'unavailable';
  fallbackUsed: boolean;
  errors: string[];
}

interface IssueRow extends DrawImportRow {
  issueNo?: unknown;
  drawDate?: unknown;
  numbersJson?: unknown;
  status?: unknown;
}

function normaliseRow(row: DrawImportRow): DrawImportRow {
  const raw = row as Record<string, unknown>;
  return {
    issueNo: row.issueNo ?? raw.issue_no,
    issueYear: row.issueYear ?? raw.issue_year,
    issueKey: row.issueKey ?? raw.issue_key,
    drawDate: row.drawDate ?? raw.draw_date,
    numbersJson: row.numbersJson ?? raw.numbers_json ?? raw.open_code,
    status: row.status,
  };
}

function parseStatus(value: unknown): DrawStatus {
  if (value === 'confirmed' || value === 'not_drawn' || value === 'invalid' || value === 'unknown') return value;
  if (value === 'pending' || value === 'scheduled') return 'not_drawn';
  return 'unknown';
}

function readInteger(value: unknown): number | undefined {
  const number = typeof value === 'string' && /^\d{1,4}$/u.test(value.trim()) ? Number(value) : value;
  return Number.isSafeInteger(number) && Number(number) > 0 ? Number(number) : undefined;
}

function readYear(value: unknown): number | undefined {
  const number = readInteger(value);
  if (number !== undefined && number >= 2000 && number <= 2100) return number;
  const match = String(value ?? '').match(/(?:[^\d]|^)(20\d{2})(?:[-/]|年)/u);
  const year = match ? Number(match[1]) : undefined;
  return Number.isInteger(year) ? year : undefined;
}

function issueIdentity(lotteryId: string, row: DrawImportRow, issueNo: number, issueYear?: number): { issueKey: string; reliable: boolean } {
  const explicitKey = typeof row.issueKey === 'string' && row.issueKey.trim() ? row.issueKey.trim() : undefined;
  const date = typeof row.drawDate === 'string' && row.drawDate.trim() ? row.drawDate.trim() : undefined;
  const reliable = explicitKey !== undefined || (issueYear !== undefined && date !== undefined);
  return { issueKey: explicitKey ?? `${lotteryId}:${issueYear ?? 'unknown'}:${issueNo}`, reliable };
}

function readRecords(rows: readonly DrawImportRow[], lotteryId: string, limit: number, source: DrawReadResult['source'] = 'd1'): DrawReadResult {
  let invalidRows = 0;
  let unpositionedRows = 0;
  const records: DrawRecord[] = [];
  for (const row of rows) {
    const normalised = normaliseRow(row);
    const issueNo = readInteger(normalised.issueNo);
    if (issueNo === undefined) { invalidRows += 1; continue; }
    const issueYear = readYear(normalised.issueYear ?? normalised.drawDate);
    const identity = issueIdentity(lotteryId, normalised, issueNo, issueYear);
    const record = toDrawRecord({
      issueKey: identity.issueKey,
      issueNo,
      issueYear,
      drawDate: typeof normalised.drawDate === 'string' ? normalised.drawDate.trim() : undefined,
      status: parseStatus(normalised.status),
      numbersJson: normalised.numbersJson,
      identityReliable: identity.reliable,
    });
    if (record.drawStatus === 'invalid') invalidRows += 1;
    if (!record.positioned && record.drawStatus !== 'invalid') unpositionedRows += 1;
    records.push(record);
  }
  records.sort((a, b) => a.issueNo - b.issueNo || a.issueKey.localeCompare(b.issueKey));
  return { records: records.slice(-limit), invalidRows, unpositionedRows, source, fallbackUsed: source === 'manual', errors: [] };
}

async function readD1(db: D1Like, lotteryId: string, limit: number, confirmedOnly: boolean): Promise<DrawReadResult> {
  const statusClause = confirmedOnly ? " WHERE lottery_id=? AND status='confirmed'" : ' WHERE lottery_id=?';
  const result = await db.prepare(`SELECT issue_no AS issueNo,issue_year AS issueYear,draw_date AS drawDate,numbers_json AS numbersJson,status
    FROM issues${statusClause} ORDER BY draw_date DESC,issue_year DESC,issue_no DESC,id DESC LIMIT ?`).bind(lotteryId, limit).all<IssueRow>();
  return readRecords(result.results ?? [], lotteryId, limit);
}

function withSource(result: DrawReadResult, source: 'd1' | 'manual', fallbackUsed: boolean, errors: string[] = []): DrawReadResult {
  return { ...result, source, fallbackUsed, errors: [...errors, ...result.errors] };
}

function isManualImportResult(value: readonly DrawImportRow[] | ManualDrawImportResult): value is ManualDrawImportResult {
  return !Array.isArray(value) && typeof value === 'object' && value !== null && 'rows' in value;
}

export async function readRecentConfirmedDraws(db: D1Like, lotteryId: string, limit = 10): Promise<DrawReadResult> {
  const boundedLimit = Math.max(1, Math.min(12, Math.trunc(limit)));
  return readD1(db, lotteryId, boundedLimit, true);
}

export async function readRecentDraws(db: D1Like, lotteryId: string, limit = 10): Promise<DrawReadResult> {
  const boundedLimit = Math.max(1, Math.min(12, Math.trunc(limit)));
  return readD1(db, lotteryId, boundedLimit, false);
}

/** Use an explicitly configured fallback only when D1 is empty or unavailable. */
export async function readDrawsWithFallback(db: D1Like, lotteryId: string, options: DrawReadOptions = {}): Promise<DrawReadResult> {
  const limit = Math.max(1, Math.min(12, Math.trunc(options.limit ?? 10)));
  let d1Result: DrawReadResult | undefined;
  let d1Error: string | undefined;
  try {
    d1Result = await readRecentDraws(db, lotteryId, limit);
    if (d1Result.records.length > 0 || !options.fallback) return d1Result;
  } catch { d1Error = 'D1开奖查询失败'; }
  if (!options.fallback) return { records: d1Result?.records ?? [], invalidRows: d1Result?.invalidRows ?? 0, unpositionedRows: d1Result?.unpositionedRows ?? 0, source: d1Error ? 'unavailable' : 'd1', fallbackUsed: false, errors: d1Error ? [d1Error] : [] };
  try {
    const imported = await options.fallback.read({ lotteryId, limit, reason: d1Error ? 'd1_error' : 'empty', error: d1Error });
    const importResult: ManualDrawImportResult = isManualImportResult(imported) ? imported : { rows: [...imported], errors: [] };
    const manual = readRecords(importResult.rows, lotteryId, limit, 'manual');
    return withSource(manual, 'manual', true, [...(d1Error ? [d1Error] : []), `使用备用开奖来源：${options.fallback.name}`, ...importResult.errors]);
  } catch {
    return { records: [], invalidRows: 0, unpositionedRows: 0, source: 'unavailable', fallbackUsed: false, errors: [d1Error ?? 'D1没有开奖记录', `备用开奖来源不可用：${options.fallback.name}`] };
  }
}

function normaliseHeader(value: string): string { return value.trim().toLowerCase().replace(/[\s_\-]/g, ''); }

function parseCsvLine(line: string): string[] {
  const values: string[] = [];
  let current = ''; let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char === '"') { if (quoted && line[index + 1] === '"') { current += '"'; index += 1; } else quoted = !quoted; }
    else if (char === ',' && !quoted) { values.push(current.trim()); current = ''; }
    else current += char;
  }
  values.push(current.trim());
  return values;
}

function parseManualCsv(text: string): ManualDrawImportResult {
  const lines = text.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  if (lines.length < 2) return { rows: [], errors: ['人工导入CSV至少需要标题行和一条数据'] };
  const headers = parseCsvLine(lines[0]).map(normaliseHeader);
  const aliases: Record<string, keyof DrawImportRow> = { issueno: 'issueNo', issue: 'issueNo', issueyear: 'issueYear', year: 'issueYear', issuekey: 'issueKey', drawdate: 'drawDate', date: 'drawDate', numbersjson: 'numbersJson', numbers: 'numbersJson', opencode: 'numbersJson', result: 'numbersJson', status: 'status' };
  const mapped = headers.map((header) => aliases[header]);
  if (!mapped.some(Boolean)) return { rows: [], errors: ['人工导入CSV缺少issue_no、draw_date、numbers_json或status字段'] };
  const rows: DrawImportRow[] = []; const errors: string[] = [];
  for (let lineIndex = 1; lineIndex < lines.length; lineIndex += 1) {
    const values = parseCsvLine(lines[lineIndex]); const row: DrawImportRow = {};
    mapped.forEach((key, index) => { if (key) row[key] = values[index]; });
    if (readInteger(row.issueNo) === undefined) errors.push(`第${lineIndex + 1}行缺少有效期号`); else rows.push(row);
  }
  return { rows, errors };
}

/** Parse JSON rows or a strict CSV template for an operator-controlled import. */
export function parseManualDrawImport(payload: unknown): ManualDrawImportResult {
  if (typeof payload === 'string') {
    const text = payload.trim();
    if (!text) return { rows: [], errors: ['人工导入内容为空'] };
    try { payload = JSON.parse(text); } catch { return parseManualCsv(text); }
  }
  const value = payload && typeof payload === 'object' && !Array.isArray(payload)
    ? ((payload as Record<string, unknown>).draws ?? (payload as Record<string, unknown>).records ?? payload)
    : payload;
  const values = Array.isArray(value) ? value : [value];
  const rows: DrawImportRow[] = []; const errors: string[] = [];
  values.forEach((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) { errors.push(`第${index + 1}条不是对象`); return; }
    const row = normaliseRow(item as DrawImportRow);
    if (readInteger(row.issueNo) === undefined) errors.push(`第${index + 1}条缺少有效期号`); else rows.push(row);
  });
  return { rows, errors };
}
