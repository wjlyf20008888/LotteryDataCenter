import type { D1Database } from '@cloudflare/workers-types';
import { parseDrawNumbersJson } from './lottery-verification';
import {
  parsePersistedDrawAttributes,
  sanitizePersistedDrawSourceAttributes,
  type DrawAttributeRecord,
  type DrawSourceAttributes,
} from './draw-feed';
import { resolvePersistedDrawRuleContext } from './lottery-verification-rules';

export interface DrawPersistenceInput {
  lotteryId: string;
  issueNo: number;
  issueYear: number;
  drawDate: string;
  /** Source draw timestamp with timezone, when supplied by the feed. */
  drawTime?: string;
  /** Optional explicit position projection; numbers remains the authoritative ordered payload. */
  frontSix?: readonly number[];
  specialNumber?: number;
  numbers: readonly number[];
  source: string;
  /** The upstream verification flag. Null means the source did not provide it. */
  sourceVerified?: boolean | null;
  /** Manual rule context captured at sync time; never inferred from calendar date. */
  ruleYear?: number;
  ruleVersion?: string;
  /** Sanitized source-provided attributes, retained separately from rule output. */
  sourceAttributes?: Partial<Record<'生肖' | '波色', unknown>>;
}

export interface DrawPersistenceResult {
  status: 'inserted' | 'unchanged' | 'conflict';
  issueKey: string;
}

export interface PersistedDrawAttributeReadInput {
  lotteryId: string;
  issueYear: number;
  issueNo: number;
}

export interface PersistedDrawAttributeRead {
  status: 'ready' | 'pending_review';
  issueKey: string;
  issueYear: number;
  issueNo: number;
  orderedNumbers: number[];
  record?: DrawAttributeRecord;
  ruleYear?: number;
  ruleVersion?: string;
  sourceAttributes?: DrawSourceAttributes;
  reason: string;
}

interface StoredIssueRow {
  issue_year: number;
  issue_no: number;
  numbers_json: unknown;
  source_ref: string | null;
}

interface StoredRuleContextRow {
  rule_year: number;
  rule_version: string;
}

interface StoredSourceAttributeRow {
  category: string;
  values_json: string;
  source_ref: string;
  captured_at: string;
}

function missingOptionalDrawAttributeTable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no such table|does not exist/iu.test(message);
}

async function optionalRows<T>(db: D1Database, sql: string, ...values: (string | number)[]): Promise<T[]> {
  try {
    const result = await db.prepare(sql).bind(...values).all<T>();
    return result.results ?? [];
  } catch (error) {
    if (missingOptionalDrawAttributeTable(error)) return [];
    throw error;
  }
}

function readSourceAttributes(rows: readonly StoredSourceAttributeRow[], sourceRef: string | null): DrawSourceAttributes | undefined {
  const result: DrawSourceAttributes = {};
  for (const category of ['生肖', '波色'] as const) {
    const categoryRows = rows.filter((row) => row.category === category);
    const exactRows = sourceRef ? categoryRows.filter((row) => row.source_ref === sourceRef) : [];
    const candidates = exactRows.length ? exactRows : categoryRows;
    const parsed = candidates.map((row) => {
      try {
        const value = JSON.parse(row.values_json) as unknown;
        return sanitizePersistedDrawSourceAttributes({ [category]: value })?.[category];
      } catch {
        return undefined;
      }
    }).filter((value): value is NonNullable<DrawSourceAttributes[typeof category]> => value !== undefined);
    const distinct = new Map(parsed.map((value) => [JSON.stringify(value), value]));
    // Multiple different source claims are a conflict, not a reason to pick a value.
    if (distinct.size === 1) result[category] = distinct.values().next().value;
  }
  return result.生肖 === undefined && result.波色 === undefined ? undefined : result;
}

/**
 * Read a stored draw and its optional 0046 rule/source context without using
 * the 0045 article archive.  Missing 0046 tables or incomplete context leave
 * the attribute cells pending instead of guessing from the issue year.
 */
export async function readPersistedDrawAttributes(
  db: D1Database,
  input: PersistedDrawAttributeReadInput,
): Promise<PersistedDrawAttributeRead | undefined> {
  if (!input || typeof input.lotteryId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(input.lotteryId)
    || !Number.isSafeInteger(input.issueYear) || input.issueYear < 2000 || input.issueYear > 2100
    || !Number.isSafeInteger(input.issueNo) || input.issueNo < 1 || input.issueNo > 9999) {
    throw new Error('invalid_draw_attribute_read');
  }
  const issue = await db.prepare(`SELECT issue_year,issue_no,numbers_json,source_ref
    FROM issues WHERE lottery_id=? AND issue_year=? AND issue_no=?`)
    .bind(input.lotteryId, input.issueYear, input.issueNo).first<StoredIssueRow>();
  if (!issue) return undefined;

  const contextRows = await optionalRows<StoredRuleContextRow>(db, `SELECT rule_year,rule_version
    FROM draw_rule_contexts WHERE lottery_id=? AND issue_year=? AND issue_no=?`, input.lotteryId, input.issueYear, input.issueNo);
  const sourceRows = await optionalRows<StoredSourceAttributeRow>(db, `SELECT category,values_json,source_ref,captured_at
    FROM draw_source_attributes WHERE lottery_id=? AND issue_year=? AND issue_no=?
    ORDER BY category ASC,captured_at DESC,source_ref ASC`, input.lotteryId, input.issueYear, input.issueNo);
  const sourceAttributes = readSourceAttributes(sourceRows, issue.source_ref);
  const context = contextRows[0] && {
    ruleYear: Number(contextRows[0].rule_year),
    ruleVersion: String(contextRows[0].rule_version),
  };
  const ruleResolution = resolvePersistedDrawRuleContext(context);
  const parsed = parseDrawNumbersJson(issue.numbers_json);
  const issueKey = `${input.lotteryId}:${input.issueYear}:${input.issueNo}`;
  const base: PersistedDrawAttributeRead = {
    status: 'pending_review', issueKey, issueYear: input.issueYear, issueNo: input.issueNo,
    orderedNumbers: [...parsed.orderedNumbers],
    ...(ruleResolution.ruleYear !== undefined ? { ruleYear: ruleResolution.ruleYear } : {}),
    ...(ruleResolution.ruleVersion !== undefined ? { ruleVersion: ruleResolution.ruleVersion } : {}),
    ...(sourceAttributes ? { sourceAttributes } : {}),
    reason: parsed.reason,
  };
  if (parsed.status !== 'confirmed' || !parsed.positioned || parsed.orderedNumbers.length !== 7) return base;

  const record = parsePersistedDrawAttributes({
    issueYear: input.issueYear, issueNo: input.issueNo, issueKey, numbersJson: issue.numbers_json, sourceAttributes,
  }, ruleResolution.rows, { ruleYear: ruleResolution.ruleYear, ruleVersion: ruleResolution.ruleVersion });
  const hasConflict = record.conflicts.length > 0;
  return {
    ...base,
    status: ruleResolution.status === 'resolved' && !hasConflict ? 'ready' : 'pending_review',
    record,
    reason: hasConflict ? '0046来源属性与01–49规则不一致' : ruleResolution.reason,
  };
}

function validDate(value: string, year: number): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value) || Number(value.slice(0, 4)) !== year) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** Store a draw once per lottery/year/issue, retaining its original source and flag. */
export async function persistDrawResult(db: D1Database, input: DrawPersistenceInput): Promise<DrawPersistenceResult> {
  if (!input || typeof input.lotteryId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(input.lotteryId)
    || !Number.isSafeInteger(input.issueNo) || input.issueNo < 1 || input.issueNo > 9999
    || !Number.isSafeInteger(input.issueYear) || input.issueYear < 2000 || input.issueYear > 2100
    || typeof input.drawDate !== 'string' || !validDate(input.drawDate, input.issueYear)
    || (input.drawTime !== undefined && (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u.test(input.drawTime)
      || !Number.isFinite(Date.parse(input.drawTime))
      || new Date(Date.parse(input.drawTime) + 8 * 3_600_000).toISOString().slice(0, 10) !== input.drawDate))
    || !Array.isArray(input.numbers) || input.numbers.length !== 7
    || Array.from(input.numbers).some((n) => !Number.isSafeInteger(n) || n < 1 || n > 49) || new Set(input.numbers).size !== 7
    || (input.frontSix !== undefined && (!Array.isArray(input.frontSix) || input.frontSix.length !== 6
      || input.frontSix.some((n, index) => !Number.isSafeInteger(n) || n < 1 || n > 49 || n !== input.numbers[index])))
    || (input.specialNumber !== undefined && (!Number.isSafeInteger(input.specialNumber) || input.specialNumber < 1 || input.specialNumber > 49
      || input.specialNumber !== input.numbers[6]))
    || typeof input.source !== 'string' || !input.source.trim() || input.source.trim().length > 512
    || (input.sourceVerified != null && typeof input.sourceVerified !== 'boolean')
    || (input.ruleYear !== undefined && (!Number.isSafeInteger(input.ruleYear) || input.ruleYear < 2000 || input.ruleYear > 2100))
    || (input.ruleVersion !== undefined && (typeof input.ruleVersion !== 'string' || !input.ruleVersion.trim() || input.ruleVersion.trim().length > 128))
    || (input.sourceAttributes !== undefined && (typeof input.sourceAttributes !== 'object' || input.sourceAttributes === null || Array.isArray(input.sourceAttributes)))) {
    throw new Error('invalid_draw_result');
  }
  const { lotteryId, issueNo, issueYear, drawDate } = input;
  const numbers = JSON.stringify(input.numbers);
  const issueKey = `${lotteryId}:${issueYear}:${issueNo}`;
  const now = new Date().toISOString();
  const results = await db.batch([
    db.prepare(`INSERT INTO issues(lottery_id,issue_year,issue_no,draw_date,draw_time,numbers_json,source_ref,source_verified,status,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(lottery_id,issue_year,issue_no) DO NOTHING`)
      .bind(lotteryId, issueYear, issueNo, drawDate, input.drawTime ?? null, numbers, input.source.trim(),
        input.sourceVerified == null ? null : Number(input.sourceVerified), input.sourceVerified === true ? 'confirmed' : 'source_reported', now, now),
    // Fill a previously absent flag only for the same source and draw.
    db.prepare(`UPDATE issues SET source_verified=?,status=CASE WHEN ?=1 THEN 'confirmed' ELSE status END,updated_at=?
      WHERE lottery_id=? AND issue_year=? AND issue_no=? AND draw_date=? AND status IN ('confirmed','source_reported')
        AND CASE WHEN json_valid(numbers_json) THEN json(numbers_json) ELSE '' END=?
        AND source_ref=? AND source_verified IS NULL AND ? IS NOT NULL AND ? IS NOT NULL`)
      .bind(input.sourceVerified == null ? null : Number(input.sourceVerified), input.sourceVerified == null ? null : Number(input.sourceVerified), now,
        lotteryId, issueYear, issueNo, drawDate, numbers, input.source.trim(),
        input.sourceVerified == null ? null : Number(input.sourceVerified), input.sourceVerified == null ? null : Number(input.sourceVerified)),
    db.prepare(`SELECT draw_date,status,CASE WHEN json_valid(numbers_json) THEN json(numbers_json) ELSE NULL END AS numbers_json
      FROM issues WHERE lottery_id=? AND issue_year=? AND issue_no=?`)
      .bind(lotteryId, issueYear, issueNo),
  ]);
  const stored = results[2].results?.[0] as { draw_date: string; numbers_json: string | null; status: string } | undefined;
  if (!stored) throw new Error('draw_result_unavailable');
  const status = !['confirmed','source_reported'].includes(stored.status) || stored.draw_date !== drawDate || stored.numbers_json !== numbers
    ? 'conflict' : results[0].meta.changes > 0 ? 'inserted' : 'unchanged';
  const extraStatements = [];
  if (input.ruleYear !== undefined && input.ruleVersion !== undefined) {
    extraStatements.push(db.prepare(`INSERT INTO draw_rule_contexts
      (lottery_id,issue_year,issue_no,rule_year,rule_version,selected_at)
      VALUES(?,?,?,?,?,?)
      ON CONFLICT(lottery_id,issue_year,issue_no) DO UPDATE SET
        rule_year=excluded.rule_year,rule_version=excluded.rule_version,selected_at=excluded.selected_at
      WHERE draw_rule_contexts.rule_year IS NOT excluded.rule_year
        OR draw_rule_contexts.rule_version IS NOT excluded.rule_version`)
      .bind(lotteryId, issueYear, issueNo, input.ruleYear, input.ruleVersion.trim(), now));
  }
  if (input.sourceAttributes !== undefined) {
    const encoded = JSON.stringify(input.sourceAttributes);
    if (encoded.length > 20_000) throw new Error('invalid_draw_source_attributes');
    for (const category of ['生肖', '波色'] as const) {
      if (!Object.prototype.hasOwnProperty.call(input.sourceAttributes, category)) continue;
      extraStatements.push(db.prepare(`INSERT INTO draw_source_attributes
        (lottery_id,issue_year,issue_no,category,values_json,source_ref,captured_at)
        VALUES(?,?,?,?,?,?,?) ON CONFLICT(lottery_id,issue_year,issue_no,category,source_ref) DO NOTHING`)
        .bind(lotteryId, issueYear, issueNo, category, JSON.stringify(input.sourceAttributes[category]), input.source.trim(), now));
    }
  }
  if (extraStatements.length) {
    try { await db.batch(extraStatements); }
    catch { throw new Error('draw_attribute_persistence_unavailable'); }
  }
  return { status, issueKey };
}
