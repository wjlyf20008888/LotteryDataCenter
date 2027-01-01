import type { D1Database } from '@cloudflare/workers-types';
import { classifyOrganizerPrediction, type OrganizerRule } from './article-organizer';
import { extractTenPlusPredictionParts } from './article-organizer-ten-plus-verification';
import { recognizeOrganizerRuleDirection } from './article-organizer-rule-recognition';
import { resolveVerificationPlayDetailed } from './lottery-verification-rules';
import type { DrawScope } from './lottery-verification-model';
import type { NumberAttributeRow } from './article-organizer-rule-library';

/**
 * Independent number-frequency contract.
 *
 * The module intentionally has no admin/UI imports and does not use the old
 * rolling-window series or organizer frequency tables. Its only business
 * input is the article-level ten-plus archive for one archiveDate+issueNo.
 */
export type NumberFrequencyScope = DrawScope;

export const NUMBER_FREQUENCY_SCOPES: readonly NumberFrequencyScope[] = ['front_six', 'seventh', 'all_7'];
const NUMBER_SET = Array.from({ length: 49 }, (_, index) => index + 1);

export interface NumberFrequencyPeriod {
  archiveDate: string;
  issueNo: number;
}

/** Minimal projection of article_organizer_ten_plus_archive used by this module. */
export interface NumberFrequencyArchiveRow {
  id: number;
  articleKey: string;
  articleId: number | null;
  sourceId: number;
  columnId: number;
  sourceArticleId: string;
  archiveDate: string | null;
  currentIssueNo: number | null;
  sourceName: string;
  columnName: string;
  title: string;
  gameplay: string;
  subPlay: string;
  direction: string;
  currentPredictionText: string;
  recordsJson?: string;
}

export interface NumberFrequencyRuleContext {
  rules?: readonly OrganizerRule[];
  numberAttributes: readonly NumberAttributeRow[];
}

export type NumberFrequencySkipCode =
  | 'duplicate_archive'
  | 'missing_prediction'
  | 'direction_pending'
  | 'gameplay_unrecognized'
  | 'scope_unresolved'
  | 'content_conflict'
  | 'number_conversion_unresolved'
  | 'special_combination';

export interface NumberFrequencySkippedArticle {
  articleKey: string;
  articleId: number | null;
  title: string;
  gameplay: string;
  direction: string;
  code: NumberFrequencySkipCode;
  reason: string;
}

export interface NumberFrequencyEvidence {
  articleKey: string;
  articleId: number | null;
  sourceId: number;
  columnId: number;
  sourceArticleId: string;
  sourceName: string;
  columnName: string;
  title: string;
  archiveDate: string | null;
  issueNo: number;
  gameplay: string;
  subPlay: string;
  direction: '正选' | '排除' | '不中';
  originalPrediction: string;
  sourceNumbers: number[];
  convertedNumbers: number[];
  conversionReason: string;
}

export interface NumberFrequencyRanking {
  rank: number;
  number: number;
  directPositiveCount: number;
  exclusionConversionCount: number;
  totalCount: number;
  directPositiveEvidence: NumberFrequencyEvidence[];
  exclusionConversionEvidence: NumberFrequencyEvidence[];
}

export interface NumberFrequencyScopeResult {
  scope: NumberFrequencyScope;
  participatingArticleCount: number;
  positiveArticleCount: number;
  exclusionArticleCount: number;
  rankings: NumberFrequencyRanking[];
}

export interface NumberFrequencyResult {
  period: NumberFrequencyPeriod;
  archiveArticleCount: number;
  participatingArticleCount: number;
  positiveArticleCount: number;
  exclusionArticleCount: number;
  skippedArticleCount: number;
  skippedByReason: Record<NumberFrequencySkipCode, number>;
  skippedArticles: NumberFrequencySkippedArticle[];
  scopes: Record<NumberFrequencyScope, NumberFrequencyScopeResult>;
}

export interface NumberFrequencyArchiveQueryResult {
  period: NumberFrequencyPeriod;
  rows: NumberFrequencyArchiveRow[];
}

/**
 * Future persistence adapter. The engine deliberately does not write D1 in
 * this phase; an implementation can atomically save one scope payload later.
 */
export interface NumberFrequencyPersistence {
  save(payload: NumberFrequencyPersistencePayload): Promise<void>;
  saveMany?(payloads: readonly NumberFrequencyPersistencePayload[]): Promise<void>;
  read?(period: NumberFrequencyPeriod, scope: NumberFrequencyScope): Promise<NumberFrequencyPersistedScope | null>;
}

export interface NumberFrequencyPersistencePayload {
  period: NumberFrequencyPeriod;
  scope: NumberFrequencyScope;
  result: NumberFrequencyScopeResult;
  archiveArticleCount: number;
  skippedArticleCount: number;
  skippedByReason: Record<NumberFrequencySkipCode, number>;
  skippedArticles: NumberFrequencySkippedArticle[];
}

export interface NumberFrequencyPersistedScope {
  period: NumberFrequencyPeriod;
  scope: NumberFrequencyScopeResult;
  archiveArticleCount: number;
  skippedArticleCount: number;
  skippedByReason: Record<NumberFrequencySkipCode, number>;
  skippedArticles: NumberFrequencySkippedArticle[];
}

function numberFrequencyPersistencePayload(result: NumberFrequencyResult, scope: NumberFrequencyScope): NumberFrequencyPersistencePayload {
  if (!NUMBER_FREQUENCY_SCOPES.includes(scope)) throw new Error('number_frequency_scope_invalid');
  return {
    period: result.period, scope, result: result.scopes[scope], archiveArticleCount: result.archiveArticleCount,
    skippedArticleCount: result.skippedArticleCount, skippedByReason: result.skippedByReason, skippedArticles: result.skippedArticles,
  };
}

export async function persistNumberFrequencyResult(
  persistence: NumberFrequencyPersistence,
  result: NumberFrequencyResult,
  scope: NumberFrequencyScope,
): Promise<void> {
  await persistence.save(numberFrequencyPersistencePayload(result, scope));
}

/** Save all independent scopes as one adapter operation when supported. */
export async function persistNumberFrequencyResults(
  persistence: NumberFrequencyPersistence,
  result: NumberFrequencyResult,
): Promise<void> {
  const payloads = NUMBER_FREQUENCY_SCOPES.map((scope) => numberFrequencyPersistencePayload(result, scope));
  if (persistence.saveMany) {
    await persistence.saveMany(payloads);
    return;
  }
  for (const payload of payloads) await persistence.save(payload);
}
function runKey(period: NumberFrequencyPeriod, scope: NumberFrequencyScope): string {
  validPeriod(period);
  if (!NUMBER_FREQUENCY_SCOPES.includes(scope)) throw new Error('number_frequency_scope_invalid');
  return `${period.archiveDate}:${period.issueNo}:${scope}`;
}

function parseSkipCounts(value: unknown): Record<NumberFrequencySkipCode, number> {
  const result = emptySkipCounts();
  const parsed = parseJson<Record<string, unknown>>(value, {});
  for (const key of Object.keys(result) as NumberFrequencySkipCode[]) {
    const count = Number(parsed[key]);
    if (Number.isSafeInteger(count) && count >= 0) result[key] = count;
  }
  return result;
}

function persistedScopeFromRows(
  period: NumberFrequencyPeriod,
  scope: NumberFrequencyScope,
  run: Record<string, unknown>,
  rows: readonly Record<string, unknown>[],
): NumberFrequencyPersistedScope {
  const rankings = rows.map((row) => ({
    rank: safeInteger(row.rank), number: safeInteger(row.number),
    directPositiveCount: safeInteger(row.directPositiveCount), exclusionConversionCount: safeInteger(row.exclusionConversionCount),
    totalCount: safeInteger(row.totalCount),
    directPositiveEvidence: parseJson<NumberFrequencyEvidence[]>(row.directPositiveEvidenceJson, []),
    exclusionConversionEvidence: parseJson<NumberFrequencyEvidence[]>(row.exclusionConversionEvidenceJson, []),
  })).sort((left, right) => left.rank - right.rank);
  return {
    period, scope: {
      scope, participatingArticleCount: safeNonNegativeInteger(run.participatingArticleCount, 'participating_article_count'),
      positiveArticleCount: safeNonNegativeInteger(run.positiveArticleCount, 'positive_article_count'),
      exclusionArticleCount: safeNonNegativeInteger(run.exclusionArticleCount, 'exclusion_article_count'), rankings,
    }, archiveArticleCount: safeNonNegativeInteger(run.archiveArticleCount, 'archive_article_count'),
    skippedArticleCount: safeNonNegativeInteger(run.skippedArticleCount, 'skipped_article_count'),
    skippedByReason: parseSkipCounts(run.skippedByReasonJson), skippedArticles: parseJson<NumberFrequencySkippedArticle[]>(run.skippedArticlesJson, []),
  };
}

/**
 * Concrete D1 adapter for the optional 0048 persistence schema. It writes one
 * run plus 49 number rows in one D1 batch, replacing only the selected
 * archiveDate+issueNo+scope. No organizer or legacy frequency table is used.
 */
export function createD1NumberFrequencyPersistence(db: Pick<D1Database, 'prepare' | 'batch'>): NumberFrequencyPersistence {
  const buildStatements = (payload: NumberFrequencyPersistencePayload, now: string) => {
    const key = runKey(payload.period, payload.scope);
    if (payload.result.rankings.length !== 49 || new Set(payload.result.rankings.map((row) => row.number)).size !== 49) {
      throw new Error('number_frequency_rankings_must_contain_49_numbers');
    }
    const statements = [
      db.prepare(`INSERT INTO article_organizer_number_frequency_runs(
        run_key,archive_date,issue_no,scope,archive_article_count,participating_article_count,
        positive_article_count,exclusion_article_count,skipped_article_count,skipped_by_reason_json,
        skipped_articles_json,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(run_key) DO UPDATE SET archive_article_count=excluded.archive_article_count,
          participating_article_count=excluded.participating_article_count,positive_article_count=excluded.positive_article_count,
          exclusion_article_count=excluded.exclusion_article_count,skipped_article_count=excluded.skipped_article_count,
          skipped_by_reason_json=excluded.skipped_by_reason_json,skipped_articles_json=excluded.skipped_articles_json,
          updated_at=excluded.updated_at`).bind(
        key, payload.period.archiveDate, payload.period.issueNo, payload.scope, payload.archiveArticleCount,
        payload.result.participatingArticleCount, payload.result.positiveArticleCount, payload.result.exclusionArticleCount,
        payload.skippedArticleCount, JSON.stringify(payload.skippedByReason), JSON.stringify(payload.skippedArticles), now, now),
      db.prepare('DELETE FROM article_organizer_number_frequency_rows WHERE run_key=?').bind(key),
    ];
    for (const ranking of payload.result.rankings) {
      statements.push(db.prepare(`INSERT INTO article_organizer_number_frequency_rows(
        run_key,number,rank,direct_positive_count,exclusion_conversion_count,total_count,
        direct_positive_evidence_json,exclusion_conversion_evidence_json)
        VALUES(?,?,?,?,?,?,?,?)`).bind(
        key, ranking.number, ranking.rank, ranking.directPositiveCount, ranking.exclusionConversionCount, ranking.totalCount,
        JSON.stringify(ranking.directPositiveEvidence), JSON.stringify(ranking.exclusionConversionEvidence)));
    }
    return statements;
  };
  return {
    async save(payload) {
      await db.batch(buildStatements(payload, new Date().toISOString()));
    },
    async saveMany(payloads) {
      const now = new Date().toISOString();
      await db.batch(payloads.flatMap((payload) => buildStatements(payload, now)));
    },
    async read(period, scope) {
      const key = runKey(period, scope);
      // D1 returns column names exactly as declared. Keep the read model's
      // camel-case contract explicit instead of relying on `SELECT *` and
      // silently turning the snake-case counters into zeroes.
      const run = await db.prepare(`SELECT
          archive_article_count AS archiveArticleCount,
          participating_article_count AS participatingArticleCount,
          positive_article_count AS positiveArticleCount,
          exclusion_article_count AS exclusionArticleCount,
          skipped_article_count AS skippedArticleCount,
          skipped_by_reason_json AS skippedByReasonJson,
          skipped_articles_json AS skippedArticlesJson,
          updated_at AS updatedAt
        FROM article_organizer_number_frequency_runs WHERE run_key=?`).bind(key).first<Record<string, unknown>>();
      if (!run) return null;
      const rows = await db.prepare(`SELECT number,rank,direct_positive_count AS directPositiveCount,
        exclusion_conversion_count AS exclusionConversionCount,total_count AS totalCount,
        direct_positive_evidence_json AS directPositiveEvidenceJson,
        exclusion_conversion_evidence_json AS exclusionConversionEvidenceJson
        FROM article_organizer_number_frequency_rows WHERE run_key=? ORDER BY rank,number`).bind(key).all<Record<string, unknown>>();
      const rowResults = rows.results ?? [];
      const rowNumbers = rowResults.map((row) => Number(row.number));
      if (rowResults.length !== NUMBER_SET.length
        || rowNumbers.some((number) => !Number.isSafeInteger(number) || number < 1 || number > 49)
        || new Set(rowNumbers).size !== NUMBER_SET.length) {
        throw new Error('number_frequency_cache_rows_incomplete');
      }
      return persistedScopeFromRows(period, scope, run, rowResults);
    },
  };
}
export interface NumberFrequencyReadModel {
  available: boolean;
  status: 'ready' | 'empty' | 'unavailable';
  /** Distinguishes an unrun period from a valid zero-result cache. */
  cacheState: 'not_run' | 'ready' | 'completed_zero' | 'read_error';
  cacheError?: string;
  period?: NumberFrequencyPeriod;
  /** Independent archive navigation, never narrowed by the selected period. */
  periods: Array<NumberFrequencyPeriod & { count: number }>;
  generatedAt?: string;
  scopes: Partial<Record<NumberFrequencyScope, NumberFrequencyScopeResult>>;
  archiveArticleCount: number;
  participatingArticleCount: number;
  skippedArticleCount: number;
  skippedByReason: Record<NumberFrequencySkipCode, number>;
  skippedArticles: NumberFrequencySkippedArticle[];
}

function isMissingNumberFrequencySchema(error: unknown): boolean {
  return /no such table:\s*article_organizer_number_frequency_(?:runs|rows)|does not exist/iu.test(error instanceof Error ? error.message : String(error));
}

/** Read the independent materialized model. A page request never recalculates
 * the archive; the selected node is loaded from at most three scope runs. */
export async function readNumberFrequencyReadModel(
  db: Pick<D1Database, 'prepare' | 'batch'>,
  period?: NumberFrequencyPeriod,
): Promise<NumberFrequencyReadModel> {
  let periods: Array<NumberFrequencyPeriod & { count: number }> = [];
  try {
    const periodRows = await db.prepare(`SELECT archive_date AS archiveDate,issue_no AS issueNo,
        MAX(archive_article_count) AS count
      FROM article_organizer_number_frequency_runs
      GROUP BY archive_date,issue_no
      ORDER BY archive_date DESC,issue_no DESC`).all<Record<string, unknown>>();
    periods = (periodRows.results ?? [])
      .map((row) => ({
        archiveDate: String(row.archiveDate ?? ''),
        issueNo: Number(row.issueNo),
        count: Number(row.count ?? 0),
      }))
      .filter((node) => /^\d{4}-\d{2}-\d{2}$/u.test(node.archiveDate)
        && Number.isSafeInteger(node.issueNo) && node.issueNo > 0);
    let archivePeriodRows: { results?: Array<Record<string, unknown>> } = {};
    try {
      archivePeriodRows = await db.prepare(`SELECT archive_date AS archiveDate,current_issue_no AS issueNo,COUNT(*) AS count
        FROM article_organizer_ten_plus_archive
        WHERE archive_date IS NOT NULL AND current_issue_no IS NOT NULL
        GROUP BY archive_date,current_issue_no
        ORDER BY archive_date DESC,current_issue_no DESC`).all<Record<string, unknown>>();
    } catch {
      // Older/local fixtures may not include the source archive table; cached runs remain usable.
    }
    const periodByKey = new Map(periods.map((node) => [`${node.archiveDate}:${node.issueNo}`, node]));
    for (const row of archivePeriodRows.results ?? []) {
      const archiveDate = String(row.archiveDate ?? ''), issueNo = Number(row.issueNo);
      if (!/^\d{4}-\d{2}-\d{2}$/u.test(archiveDate) || !Number.isSafeInteger(issueNo) || issueNo < 1) continue;
      const key = `${archiveDate}:${issueNo}`, count = Number(row.count ?? 0);
      const existing = periodByKey.get(key);
      periodByKey.set(key, { archiveDate, issueNo, count: Math.max(existing?.count ?? 0, Number.isFinite(count) ? count : 0) });
    }
    periods = [...periodByKey.values()].sort((left, right) => right.archiveDate.localeCompare(left.archiveDate) || right.issueNo - left.issueNo);
    const run = period
      ? await db.prepare(`SELECT archive_date AS archiveDate,issue_no AS issueNo,updated_at AS updatedAt,
          COUNT(*) AS scopeCount
          FROM article_organizer_number_frequency_runs
          WHERE archive_date=? AND issue_no=?
          GROUP BY archive_date,issue_no`)
        .bind(period.archiveDate, period.issueNo).first<Record<string, unknown>>()
      : await db.prepare(`SELECT archive_date AS archiveDate,issue_no AS issueNo,MAX(updated_at) AS updatedAt,
          COUNT(*) AS scopeCount
          FROM article_organizer_number_frequency_runs
          GROUP BY archive_date,issue_no ORDER BY MAX(updated_at) DESC LIMIT 1`).first<Record<string, unknown>>();
    const selected = run ? { archiveDate: String(run.archiveDate), issueNo: Number(run.issueNo) } : period
      ?? (periods[0] ? { archiveDate: periods[0].archiveDate, issueNo: periods[0].issueNo } : undefined);
    if (!selected) return {
      available: true, status: 'empty', cacheState: 'not_run', periods, scopes: {}, archiveArticleCount: 0,
      participatingArticleCount: 0, skippedArticleCount: 0, skippedByReason: emptySkipCounts(), skippedArticles: [],
    };
    if (!run) return {
      available: true, status: 'empty', cacheState: 'not_run', period: selected, periods, scopes: {}, archiveArticleCount: 0,
      participatingArticleCount: 0, skippedArticleCount: 0, skippedByReason: emptySkipCounts(), skippedArticles: [],
    };
    const scopeCount = safeNonNegativeInteger(run.scopeCount, 'scope_count');
    if (scopeCount !== NUMBER_FREQUENCY_SCOPES.length) {
      return {
        available: false, status: 'unavailable', cacheState: 'read_error', cacheError: '统计缓存板块不完整，未将缺失板块显示为0。',
        period: selected, periods, scopes: {}, archiveArticleCount: 0, participatingArticleCount: 0,
        skippedArticleCount: 0, skippedByReason: emptySkipCounts(), skippedArticles: [],
      };
    }
    const persistence = createD1NumberFrequencyPersistence(db);
    const scopes: Partial<Record<NumberFrequencyScope, NumberFrequencyScopeResult>> = {};
    let archiveArticleCount = 0, participatingArticleCount = 0, skippedArticleCount = 0;
    let skippedByReason = emptySkipCounts();
    let skippedArticles: NumberFrequencySkippedArticle[] = [];
    let generatedAt: string | undefined;
    for (const scope of NUMBER_FREQUENCY_SCOPES) {
      const stored = await persistence.read?.(selected, scope);
      if (!stored) continue;
      scopes[scope] = stored.scope;
      archiveArticleCount = Math.max(archiveArticleCount, stored.archiveArticleCount);
      // Each archive article resolves to exactly one supported scope. Sum the
      // three independent counters instead of taking Math.max; the latter
      // made a valid 0-count front-six board hide the other two boards.
      participatingArticleCount += stored.scope.participatingArticleCount;
      skippedArticleCount = Math.max(skippedArticleCount, stored.skippedArticleCount);
      skippedByReason = stored.skippedByReason;
      skippedArticles = stored.skippedArticles;
      generatedAt = generatedAt ?? String(run?.updatedAt ?? '');
    }
    if (Object.keys(scopes).length !== NUMBER_FREQUENCY_SCOPES.length) {
      return {
        available: false, status: 'unavailable', cacheState: 'read_error', cacheError: '统计缓存读取不完整，未将缺失板块显示为0。',
        period: selected, periods, scopes: {}, archiveArticleCount: 0, participatingArticleCount: 0,
        skippedArticleCount: 0, skippedByReason: emptySkipCounts(), skippedArticles: [],
      };
    }
    return {
      available: true, status: 'ready',
      cacheState: participatingArticleCount === 0 ? 'completed_zero' : 'ready',
      period: selected, periods, generatedAt,
      scopes, archiveArticleCount, participatingArticleCount, skippedArticleCount, skippedByReason, skippedArticles,
    };
  } catch (error) {
    if (isMissingNumberFrequencySchema(error)) return {
      available: false, status: 'unavailable', cacheState: 'read_error', cacheError: '统计缓存表不可用。', periods, scopes: {}, archiveArticleCount: 0,
      participatingArticleCount: 0, skippedArticleCount: 0, skippedByReason: emptySkipCounts(), skippedArticles: [],
    };
    return {
      available: false, status: 'unavailable', cacheState: 'read_error', cacheError: '统计缓存读取失败，未将读取失败显示为0。',
      periods, scopes: {}, archiveArticleCount: 0, participatingArticleCount: 0,
      skippedArticleCount: 0, skippedByReason: emptySkipCounts(), skippedArticles: [],
    };
  }
}

function validPeriod(period: NumberFrequencyPeriod): void {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(period.archiveDate)) throw new Error('number_frequency_archive_date_invalid');
  if (!Number.isSafeInteger(period.issueNo) || period.issueNo < 1 || period.issueNo > 9999) {
    throw new Error('number_frequency_issue_invalid');
  }
}

function safeString(value: unknown): string {
  return value == null ? '' : String(value);
}

function safeInteger(value: unknown, fallback = 0): number {
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : fallback;
}

function safeNonNegativeInteger(value: unknown, field: string): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0) throw new Error(`number_frequency_cache_invalid_${field}`);
  return number;
}

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string') return fallback;
  try { return JSON.parse(value) as T; } catch { return fallback; }
}

function archiveRowFromD1(row: Record<string, unknown>): NumberFrequencyArchiveRow {
  return {
    id: safeInteger(row.id), articleKey: safeString(row.articleKey), articleId: row.articleId == null ? null : safeInteger(row.articleId),
    sourceId: safeInteger(row.sourceId), columnId: safeInteger(row.columnId), sourceArticleId: safeString(row.sourceArticleId),
    archiveDate: row.archiveDate == null ? null : safeString(row.archiveDate), currentIssueNo: row.currentIssueNo == null ? null : safeInteger(row.currentIssueNo),
    sourceName: safeString(row.sourceName), columnName: safeString(row.columnName), title: safeString(row.title),
    gameplay: safeString(row.gameplay), subPlay: safeString(row.subPlay), direction: safeString(row.direction),
    currentPredictionText: safeString(row.currentPredictionText), recordsJson: row.recordsJson == null ? undefined : safeString(row.recordsJson),
  };
}

/** Read only the selected archive node. No old series/frequency table is touched. */
export async function readNumberFrequencyArchiveRows(
  db: Pick<D1Database, 'prepare'>,
  period: NumberFrequencyPeriod,
): Promise<NumberFrequencyArchiveQueryResult> {
  validPeriod(period);
  const result = await db.prepare(`
    SELECT id,article_key AS articleKey,article_id AS articleId,source_id AS sourceId,column_id AS columnId,
      source_article_id AS sourceArticleId,archive_date AS archiveDate,current_issue_no AS currentIssueNo,
      source_name AS sourceName,column_name AS columnName,title,gameplay,sub_play AS subPlay,direction,
      current_prediction_text AS currentPredictionText,records_json AS recordsJson
    FROM article_organizer_ten_plus_archive
    WHERE archive_date=? AND current_issue_no=?
    ORDER BY id ASC`).bind(period.archiveDate, period.issueNo).all<Record<string, unknown>>();
  return { period, rows: (result.results ?? []).map(archiveRowFromD1) };
}

function emptySkipCounts(): Record<NumberFrequencySkipCode, number> {
  return {
    duplicate_archive: 0, missing_prediction: 0, direction_pending: 0, gameplay_unrecognized: 0,
    scope_unresolved: 0, content_conflict: 0, number_conversion_unresolved: 0, special_combination: 0,
  };
}

function canonicalCombinationText(value: string): boolean {
  return /[一二三四五六七八九十两\d]+\s*中\s*[一二三四五六七八九十两\d]+/u.test(value)
    || /(?:组合|化组|复式)/u.test(value);
}

function articleIdentity(row: NumberFrequencyArchiveRow): string {
  return row.articleKey.trim() || `archive:${row.id}`;
}

interface ArchivedCurrentPrediction {
  issueNo?: unknown;
  isCurrentPrediction?: unknown;
  text?: unknown;
  bodyText?: unknown;
}

function archivePredictionText(row: NumberFrequencyArchiveRow): string {
  if (row.currentPredictionText.trim()) return row.currentPredictionText.trim();
  const records = parseJson<ArchivedCurrentPrediction[]>(row.recordsJson, []);
  const current = records.find((record) => Boolean(record.isCurrentPrediction) || Number(record.issueNo) === row.currentIssueNo);
  return safeString(current?.text ?? current?.bodyText).trim();
}

function predictionParts(row: NumberFrequencyArchiveRow, predictionText: string): { label: string; pickText: string } {
  const extracted = extractTenPlusPredictionParts(predictionText);
  const label = extracted.label.trim() || row.subPlay.trim() || row.gameplay.trim();
  let pickText = extracted.pickText.trim();
  // The archive normally stores “标签：值”. For older compact rows, remove a
  // known label prefix before passing the value to the shared classifier.
  if (!pickText && predictionText) pickText = predictionText;
  if (pickText && label && !extracted.label) {
    const prefix = new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}\\s*[：:]?\\s*`, 'u');
    pickText = pickText.replace(prefix, '').trim();
  }
  return { label, pickText };
}

function hasPredictionConflict(text: string): boolean {
  const lines = text.split(/[\n；;]/u).map((item) => item.trim()).filter(Boolean);
  if (lines.length < 2) return false;
  const labels = lines.filter((line) => /^[^：:]{1,40}[：:]/u.test(line)
    && !/^(?:开|開|开奖|開獎|说明|說明|备注|備註)/u.test(line));
  return labels.length > 1;
}

function makeEvidence(row: NumberFrequencyArchiveRow, originalPrediction: string, period: NumberFrequencyPeriod, direction: '正选' | '排除' | '不中', sourceNumbers: number[], convertedNumbers: number[], scope: NumberFrequencyScope): NumberFrequencyEvidence {
  return {
    articleKey: articleIdentity(row), articleId: row.articleId, sourceId: row.sourceId, columnId: row.columnId,
    sourceArticleId: row.sourceArticleId, sourceName: row.sourceName, columnName: row.columnName, title: row.title,
    archiveDate: row.archiveDate, issueNo: period.issueNo, gameplay: row.gameplay, subPlay: row.subPlay, direction,
    originalPrediction, sourceNumbers: [...sourceNumbers], convertedNumbers: [...convertedNumbers],
    conversionReason: direction === '正选'
      ? `正选号码集合（${scope}）`
      : `排除/不中号码集合取01–49补集（${scope}）`,
  };
}

interface ResolvedContribution {
  row: NumberFrequencyArchiveRow;
  direction: '正选' | '排除' | '不中';
  scope: NumberFrequencyScope;
  numbers: number[];
  sourceNumbers: number[];
  originalPrediction: string;
}

function resolveContribution(row: NumberFrequencyArchiveRow, context: NumberFrequencyRuleContext):
  | { contribution: ResolvedContribution }
  | { skipped: Omit<NumberFrequencySkippedArticle, 'articleKey' | 'articleId' | 'title' | 'gameplay' | 'direction'> } {
  let direction = row.direction.trim();
  // Older imports have neither direction nor sub-play metadata. Reclassify
  // only that legacy shape; explicit pending directions must remain pending.
  const legacyMetadata = !direction && !row.subPlay.trim();
  if (!legacyMetadata && direction !== '正选' && direction !== '排除' && direction !== '不中') {
    return { skipped: { code: 'direction_pending', reason: '方向未明确，不能默认按正选或排除统计' } };
  }
  const text = archivePredictionText(row);
  if (!text) return { skipped: { code: 'missing_prediction', reason: '没有当期预测正文' } };
  if (hasPredictionConflict(text)) return { skipped: { code: 'content_conflict', reason: '当期预测正文包含多个未能可靠配对的预测段' } };
  const parts = predictionParts(row, text);
  if (!parts.label || !parts.pickText) return { skipped: { code: 'missing_prediction', reason: '当期预测正文无法拆出玩法标签和预测内容' } };

  const classification = classifyOrganizerPrediction(parts.pickText, parts.label, row.title, context.rules ?? [], context.numberAttributes);
  if (legacyMetadata) {
    // An explicit local prediction label is required: neither legacy
    // metadata nor a title alone can establish the direction. Apply the
    // established convention only for recognizable play/direction labels.
    const archivedLabel = extractTenPlusPredictionParts(text).label.trim();
    const labelHasPlayEvidence = /正选|推荐|精选|必中|不中|杀|不出|不取|不选|不入|不要|避开|禁|剔除|排除|干掉|砍|特[肖尾头码段]|平特|平码|生肖|肖|尾|码|波|单双|大小|家禽|野兽|头|合|五行|前后肖/u.test(archivedLabel);
    if (!archivedLabel || !labelHasPlayEvidence || classification.direction === '待核'
      || classification.gameplay === '待识别'
      || classification.direction !== recognizeOrganizerRuleDirection(archivedLabel)) {
      return { skipped: { code: 'direction_pending', reason: '旧归档缺少方向，原文证据不足或分类未核验，不强行统计' } };
    }
    direction = classification.direction;
    // Derived values exist only in this calculation/evidence; never rewrite
    // the saved archival record or any other period's cache.
    row = { ...row, direction, gameplay: classification.gameplay, subPlay: classification.subPlay };
  }
  const gameplay = classification.gameplay.trim();
  const combinedText = `${row.gameplay} ${row.subPlay} ${parts.label} ${parts.pickText} ${row.title}`;
  if (canonicalCombinationText(combinedText) || gameplay === '平码组合' || /组合/u.test(row.gameplay) || /组合/u.test(row.subPlay)) {
    return { skipped: { code: 'special_combination', reason: '几中几、化组或复式组合玩法不参与号码次数统计' } };
  }
  if (gameplay === '待识别' || !gameplay || row.gameplay.trim() === '待识别') {
    return { skipped: { code: 'gameplay_unrecognized', reason: classification.reason ?? '玩法未识别' } };
  }
  if (classification.reason || classification.numbers.length === 0) {
    return { skipped: { code: 'number_conversion_unresolved', reason: classification.reason ?? '预测内容无法转换为有效号码' } };
  }
  const resolution = resolveVerificationPlayDetailed({
    gameplay: row.gameplay || classification.gameplay,
    subPlay: row.subPlay || classification.subPlay,
    sourceLabel: parts.label,
    direction,
    title: row.title,
    pickText: parts.pickText,
  });
  if (!resolution.rule || resolution.reasonCode !== 'valid') {
    const code: NumberFrequencySkipCode = resolution.reasonCode === 'unknown_gameplay' || resolution.reasonCode === 'unresolved_play'
      ? 'gameplay_unrecognized' : resolution.reasonCode === 'unsupported_direction' ? 'direction_pending' : 'scope_unresolved';
    return { skipped: { code, reason: resolution.reason } };
  }
  if (resolution.definition?.scopePolicy === 'combination') {
    return { skipped: { code: 'special_combination', reason: '组合玩法不参与三个普通号码次数板块' } };
  }
  if (direction !== '正选' && direction !== '排除' && direction !== '不中') {
    return { skipped: { code: 'direction_pending', reason: '方向仍待核验' } };
  }
  const scope = resolution.rule.scope;
  const sourceNumbers = [...new Set(classification.numbers)].filter((number) => NUMBER_SET.includes(number)).sort((a, b) => a - b);
  if (sourceNumbers.length === 0) return { skipped: { code: 'number_conversion_unresolved', reason: '没有有效的01–49号码转换结果' } };
  const numbers = direction === '正选'
    ? sourceNumbers
    : NUMBER_SET.filter((number) => !sourceNumbers.includes(number));
  return { contribution: { row, direction, scope, numbers, sourceNumbers, originalPrediction: text } };
}

function buildScopeResult(scope: NumberFrequencyScope, contributions: readonly ResolvedContribution[], period: NumberFrequencyPeriod): NumberFrequencyScopeResult {
  const scoped = contributions.filter((item) => item.scope === scope);
  const direct = new Map<number, Map<string, NumberFrequencyEvidence>>();
  const excluded = new Map<number, Map<string, NumberFrequencyEvidence>>();
  const add = (target: Map<number, Map<string, NumberFrequencyEvidence>>, number: number, key: string, evidence: NumberFrequencyEvidence) => {
    const values = target.get(number) ?? new Map<string, NumberFrequencyEvidence>();
    values.set(key, evidence);
    target.set(number, values);
  };
  for (const item of scoped) {
    const evidence = makeEvidence(item.row, item.originalPrediction, period, item.direction, item.sourceNumbers, item.numbers, scope);
    for (const number of item.numbers) add(item.direction === '正选' ? direct : excluded, number, articleIdentity(item.row), evidence);
  }
  const rows = NUMBER_SET.map((number) => ({
    number,
    directPositiveCount: direct.get(number)?.size ?? 0,
    exclusionConversionCount: excluded.get(number)?.size ?? 0,
    totalCount: (direct.get(number)?.size ?? 0) + (excluded.get(number)?.size ?? 0),
    directPositiveEvidence: [...(direct.get(number)?.values() ?? [])],
    exclusionConversionEvidence: [...(excluded.get(number)?.values() ?? [])],
  })).sort((left, right) => right.totalCount - left.totalCount || left.number - right.number);
  return {
    scope, participatingArticleCount: scoped.length,
    positiveArticleCount: scoped.filter((item) => item.direction === '正选').length,
    exclusionArticleCount: scoped.filter((item) => item.direction !== '正选').length,
    rankings: rows.map((row, index) => ({ rank: index + 1, ...row })),
  };
}

/** Pure, deterministic calculation for one archive period. */
export function calculateNumberFrequency(
  period: NumberFrequencyPeriod,
  rows: readonly NumberFrequencyArchiveRow[],
  context: NumberFrequencyRuleContext,
): NumberFrequencyResult {
  validPeriod(period);
  const skippedByReason = emptySkipCounts();
  const skippedArticles: NumberFrequencySkippedArticle[] = [];
  const contributions: ResolvedContribution[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const key = articleIdentity(row);
    if (seen.has(key)) {
      skippedByReason.duplicate_archive++;
      skippedArticles.push({ articleKey: key, articleId: row.articleId, title: row.title, gameplay: row.gameplay, direction: row.direction,
        code: 'duplicate_archive', reason: '同一归档文章已处理，重复行不再次贡献次数' });
      continue;
    }
    seen.add(key);
    const resolved = resolveContribution(row, context);
    if ('skipped' in resolved) {
      skippedByReason[resolved.skipped.code]++;
      skippedArticles.push({ articleKey: key, articleId: row.articleId, title: row.title, gameplay: row.gameplay, direction: row.direction,
        ...resolved.skipped });
      continue;
    }
    if (row.archiveDate !== period.archiveDate || row.currentIssueNo !== period.issueNo) {
      skippedByReason.content_conflict++;
      skippedArticles.push({ articleKey: key, articleId: row.articleId, title: row.title, gameplay: row.gameplay, direction: row.direction,
        code: 'content_conflict', reason: '归档日期或当期期号与选择的统计节点不一致' });
      continue;
    }
    contributions.push(resolved.contribution);
  }
  const scopes = {
    front_six: buildScopeResult('front_six', contributions, period),
    seventh: buildScopeResult('seventh', contributions, period),
    all_7: buildScopeResult('all_7', contributions, period),
  } satisfies Record<NumberFrequencyScope, NumberFrequencyScopeResult>;
  const participating = new Set(contributions.map((item) => articleIdentity(item.row)));
  return {
    period, archiveArticleCount: rows.length, participatingArticleCount: participating.size,
    positiveArticleCount: new Set(contributions.filter((item) => item.direction === '正选').map((item) => articleIdentity(item.row))).size,
    exclusionArticleCount: new Set(contributions.filter((item) => item.direction !== '正选').map((item) => articleIdentity(item.row))).size,
    skippedArticleCount: skippedArticles.length, skippedByReason, skippedArticles, scopes,
  };
}
