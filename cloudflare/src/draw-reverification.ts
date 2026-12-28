import { LOTTERY_ID } from './domain';
import { ARTICLE_PROOF, PROVEN_YEAR_WITH_CONTEXT, SNAPSHOT_KEY, SNAPSHOT_TIMING_YEAR, drawBeforeCutoffSql, drawAfterCutoffSql, zonedTimestampSql } from './draw-evidence-sql';
import { prepareDrawYearContexts, recordIdsPredicate, type RecordRange } from './draw-year-context';
import { resolveAnchoredSequence, type SequenceState } from './draw-sequence-evidence';
import { parseDrawNumbersJson, toDrawRecord, verifyPrediction } from './lottery-verification';
import type { DrawScope, PredictionRecord, VerificationResult } from './lottery-verification-model';
import { canonicalGameplayName } from './article-organizer-rule-library';
import { durableOrganizerClosureSql, hasOrganizerClosureView, visibleOrganizerSeries } from './organizer-closure-visibility';


/** Materialize the closure relation once per statement to keep D1 expression
 * depth bounded when visibility is combined with the verification fences. */
function prepareRecheck(db: Pick<D1Database, 'prepare'>, sql: string, recordIds?: readonly number[]): D1PreparedStatement {
  const visibility = visibleOrganizerSeries('vs', true);
  if (!sql.includes(visibility)) return db.prepare(sql);
  const query = sql.replaceAll(visibility, 'vs.id NOT IN (SELECT duplicate_id FROM recheck_hidden_series)');
  const cte = `recheck_hidden_series AS MATERIALIZED (${durableOrganizerClosureSql(recordIds)})`;
  const full = /^\s*WITH\s/i.test(query)
    ? query.replace(/^\s*WITH\s/i, `WITH ${cte}, `)
    : `WITH ${cte} ${query}`;
  return db.prepare(full);
}

function prepareScopedRecheck(db: Pick<D1Database, 'prepare'>, recordIds: readonly number[] | undefined, sql: string): D1PreparedStatement {
  return prepareRecheck(db, sql, recordIds);
}

type RecheckStep = 'year_context' | 'year_evidence' | 'identity' | 'candidates' | 'corroboration' | 'writes';
async function inRecheckStep<T>(step: RecheckStep, action: () => Promise<T>): Promise<T> {
  try { return await action(); }
  catch (cause) {
    // Lease and checkpoint conflicts are actionable concurrency signals. Keep
    // their identity across nested diagnostic stages for the caller.
    if (cause instanceof Error && cause.message === 'draw_recheck_checkpoint_changed') throw cause;
    throw new Error(`draw_recheck_step_${step}`, { cause });
  }
}

// Split only top-level conjunctions. Indentation also occurs inside correlated
// subqueries, where splitting would change the SQL expression and its binds.
function topLevelConjunctions(sql: string): string[] {
  const parts: string[] = [];
  let depth = 0, start = 0, quoted = false;
  for (let i = 0; i < sql.length; i++) {
    if (sql[i] === "'") {
      if (quoted && sql[i + 1] === "'") { i++; continue; }
      quoted = !quoted;
    } else if (!quoted) {
      if (sql[i] === '(') depth++;
      else if (sql[i] === ')') depth--;
      else if (depth === 0 && /\s/u.test(sql[i])) {
        const separator = /^\s+AND\s+/u.exec(sql.slice(i));
        if (separator) {
          parts.push(sql.slice(start, i).trim());
          i += separator[0].length - 1;
          start = i + 1;
        }
      }
    }
  }
  if (depth !== 0 || quoted) throw new Error('invalid_draw_recheck_guard');
  parts.push(sql.slice(start).trim());
  return parts;
}

/** Draw identity shared with draw_results. Organizer issue_key formats can differ. */
export interface AffectedDrawIssue {
  issueNo: number;
  issueYear: number;
}

export interface DrawReverificationSummary {
  requestedIssues: number;
  matchedRecords: number;
  updated: number;
  unchanged: number;
  skipped: number;
  concurrentChanges: number;
  unresolvedLegacyRecords: number;
  identityBackfilled: number;
  identityCollisions: number;
  unprovenTiming: number;
  /** Observed records whose draw source is unverified. */
  unverifiedDrawRecords: number;
  /** Counts of distinct requested draws with public evidence, independent of source verification. */
  corroboratedIssues: number;
  conflictingCorroborationIssues: number;
  unknownCorroborationIssues: number;
  supplementalUpdated: number;
  supplementalUnchanged: number;
  provisionalUpdated: number;
  provisionalUnchanged: number;
  /** Present for an explicitly bounded record batch. */
  recordBatch?: {
    requestedIds: number[];
    processedIds: number[];
    unresolvedIds: number[];
    missingIds: number[];
    retryIds: number[];
  };
}

export interface DrawReverificationOptions {
  recordIds?: readonly number[];
  recordRange?: RecordRange;
  skipIdentityBackfill?: boolean;
}

interface PlayInput {
  gameplay: string;
  subPlay: string;
  sourceLabel: string;
  title?: string;
  pickText?: string;
  direction: string;
}

interface PlayRule { scope: DrawScope; requiredHitCount: number; selectionCount?: number }

const SIMPLE_PLAYS = new Set([
  '号码', '号码直列', '平码直列', '杀码', '不中', '生肖', '波色', '单双', '大小',
  '家禽野兽', '头数', '尾数', '合数', '合数单双', '半波', '半半波', '波色大小',
  '大小单双', '前后肖', '号码段', '五行',
]);
const FIXED_GAMEPLAYS = new Set(['号码','单双','头数','尾数','合数','合数单双']);
const COMBINATIONS: Record<string, [number, number]> = {
  '一中一': [1, 1], '二中一': [2, 1], '二中二': [2, 2], '三中二': [3, 2], '三中三': [3, 3],
};

/** Resolve only established organizer semantics; ambiguous composite rules stay pending. */
export function resolveReverificationPlay(input: PlayInput): PlayRule | undefined {
  if (!['正选', '排除', '不中'].includes(input.direction)) return undefined;
  // The record label takes precedence over the series title, which can mention other plays.
  const text = [input.sourceLabel, input.subPlay, input.gameplay]
    .map((value) => value.trim()).filter(Boolean).join(' / ');
  // Stored selections can have been expanded using a different year's mapping.
  // No historical rule version is attached to these rows, so even an explicit
  // 特码/平码 scope cannot make an annual or source-defined mapping comparable.
  if (/肖|五行|家禽|野兽|号码段|号段|号码分段/u.test(text)
    || /[鼠牛虎兔龙龍蛇马馬羊猴鸡雞狗猪豬金木水火土]/u.test(input.pickText ?? '')) return undefined;
  if (!FIXED_GAMEPLAYS.has(canonicalGameplayName(input.gameplay))
    || /波色|红波|蓝波|绿波|半波|半半波|大小/u.test(text)) return undefined;
  if (/待识别|生肖号码组合|生肖号码|肖码组合|平特|特肖|特尾|平肖|平尾/u.test(text)) return undefined;
  const explicitScopes: DrawScope[] = [];
  if (/特码/u.test(text)) explicitScopes.push('seventh');
  if (/平码/u.test(text)) explicitScopes.push('front_six');
  if (/全七位|全部七位|全7位|全部7位|七位开奖号码|七个开奖号码|all_7/u.test(text)) explicitScopes.push('all_7');
  if (explicitScopes.length > 1) return undefined;
  const group = text.match(/[一二三四五六七八九十\d]+中[一二三四五六七八九十\d]+/u)?.[0];
  if (group) {
    const rule = COMBINATIONS[group];
    // The organizer identifies these as 平码组合; do not assume an unknown combination's scope.
    if (!rule || !(/平码/u.test(text) || input.gameplay === '平码组合')) return undefined;
    if (input.direction !== '正选') return undefined;
    return { scope: 'front_six', requiredHitCount: rule[1], selectionCount: rule[0] };
  }
  if (/组合/u.test(input.gameplay) || /组合/u.test(input.subPlay)) return undefined;
  if (/中[一二三四五六七八九十\d]+/u.test(text) && input.direction !== '不中') return undefined;
  if (explicitScopes[0] === 'seventh' || explicitScopes[0] === 'front_six') return { scope: explicitScopes[0], requiredHitCount: 1 };
  if (!SIMPLE_PLAYS.has(input.gameplay) && !SIMPLE_PLAYS.has(canonicalGameplayName(input.gameplay))) return undefined;
  // A play name or selection count does not establish the draw scope. In
  // particular, “七码” can mean seven selections rather than seven draws.
  if (explicitScopes[0] === 'all_7') {
    return { scope: 'all_7', requiredHitCount: 1 };
  }
  return undefined;
}

interface StoredRow {
  id: number; seriesId: number; issueKey: string; issueNo: number; issueYear: number | null; issueEpoch: number | null;
  resolvedYear: number | null; identityCollision: number;
  mark: string; numbersJson: string; pickText: string; sourceLabel: string; evidenceJson: string;
  verificationStatus: string; verifiedHitCount: number | null; recordUpdatedAt: string;
  gameplay: string; subPlay: string; direction: string; title: string; recognitionStatus: string; seriesUpdatedAt: string;
  drawId: number | null; drawDate: string | null; drawSource: string | null; drawSourceVerified: number | null;
  drawNumbers: string | null; drawUpdatedAt: string | null; drawTime: string | null;
  articleId: number | null; articleCollectedAt: string | null; articleUpdatedAt: string | null; articleHash: string | null;
  articleProven: number;
  timingSnapshotId: number | null; timingCapturedAt: string | null;
  checkEvidenceValid: number | null;
  preRecordUpdatedAt: string | null; preStatus: string | null; preHitCount: number | null;
  checkRecordId: number | null; checkStatus: string | null; checkHitCount: number | null; checkExpectedHitCount: number | null;
  checkScope: string | null; checkTiming: string | null; checkRecordUpdatedAt: string | null;
  checkSourceUnverified: number | null;
  checkSeriesUpdatedAt: string | null; checkDrawUpdatedAt: string | null;
  checkArticleId: number | null; checkArticleCollectedAt: string | null; checkArticleUpdatedAt: string | null; checkArticleHash: string | null;
}

type Database = Pick<D1Database, 'prepare' | 'batch'>;

export type DrawCorroborationStatus = 'corroborated' | 'conflict' | 'unknown';
interface CorroborationEvidence {
  lotteryId: string; issueYear: number; issueNo: number; drawDate: string;
  numbersJson: string; url: string; kind: string; reviewedAt: string;
}
interface DrawIdentity {
  lotteryId: string; issueYear: number; issueNo: number; drawDate: string | null; numbersJson: string | null;
}

function validCalendarDate(value: string, year?: number): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value) || (year !== undefined && Number(value.slice(0, 4)) !== year)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function zonedTime(value: string | null): number | undefined {
  if (!value) return undefined;
  const parts = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-](\d{2}):(\d{2}))$/u.exec(value);
  if (!parts || !validCalendarDate(parts[1]) || Number(parts[2]) > 23 || Number(parts[3]) > 59 || Number(parts[4]) > 59
    || (parts[5] !== 'Z' && (Number(parts[6]) > 14 || Number(parts[7]) > 59 || (Number(parts[6]) === 14 && Number(parts[7]) !== 0)))) return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : undefined;
}

/** Public agreement is never an official source verification. */
export function resolveDrawCorroboration(draw: DrawIdentity, evidence: readonly CorroborationEvidence[]): DrawCorroborationStatus {
  if (!evidence.length || evidence.length > 16 || !draw.lotteryId || !Number.isSafeInteger(draw.issueYear)
    || draw.issueYear < 2000 || draw.issueYear > 2100 || !Number.isSafeInteger(draw.issueNo) || draw.issueNo < 1 || draw.issueNo > 9999
    || !draw.drawDate || !validCalendarDate(draw.drawDate, draw.issueYear)) return 'unknown';
  const ordered = (json: string | null): number[] | undefined => {
    try {
      const value: unknown = JSON.parse(json ?? 'null');
      if (!Array.isArray(value) || value.length !== 7 || !value.every((n) => Number.isInteger(n) && n >= 1 && n <= 49)
        || new Set(value).size !== 7) return undefined;
      return value;
    } catch { return undefined; }
  };
  const numbers = ordered(draw.numbersJson);
  if (!numbers) return 'unknown';
  const hosts = new Set<string>();
  let incomplete = false;
  for (const entry of evidence) {
    const other = ordered(entry.numbersJson);
    if (entry.lotteryId !== draw.lotteryId || entry.issueYear !== draw.issueYear || entry.issueNo !== draw.issueNo
      || entry.drawDate !== draw.drawDate || (other && other.some((n, i) => n !== numbers[i]))) return 'conflict';
    if (!other) { incomplete = true; continue; }
    try {
      const url = new URL(entry.url);
      if (entry.kind !== 'public_corroboration' || url.protocol !== 'https:' || url.username || url.password || url.port
        || zonedTime(entry.reviewedAt) === undefined) { incomplete = true; continue; }
      hosts.add(url.hostname.toLowerCase().replace(/^www\./u, ''));
    } catch { incomplete = true; }
  }
  return !incomplete && hosts.size >= 2 ? 'corroborated' : 'unknown';
}

// The same bounded, ordered representation is used for reading and for the
// write fence. A change to any evidence row invalidates the calculation.
const CORROBORATION_JSON = (id: string) => `(SELECT json_group_array(json_object(
    'lotteryId',z.lottery_id,'issueYear',z.issue_year,'issueNo',z.issue_no,'drawDate',z.draw_date,
    'numbersJson',z.numbers_json,'url',z.evidence_url,'kind',z.evidence_kind,'reviewedAt',z.reviewed_at))
  FROM (SELECT * FROM draw_source_corroborations WHERE issue_id=${id} ORDER BY evidence_url LIMIT 17) z)`;

async function readCorroborations(db: Database, ids: number[]): Promise<Map<number, string>> {
  if (!ids.length) return new Map();
  const result = await prepareRecheck(db, `SELECT k.value AS id,${CORROBORATION_JSON('k.value')} AS evidence
    FROM json_each(?) k`).bind(JSON.stringify(ids)).all<{ id: number; evidence: string }>();
  return new Map((result.results ?? []).map((row) => [row.id, row.evidence]));
}

// SQLite also accepts timestamps without a timezone. Such values cannot
// establish whether a prediction was captured before the draw.
const ZONED_TIMESTAMP = zonedTimestampSql;

const trustedDrawSource = (source: string | null, year: number) =>
  source === 'https://macaumarksix.com/api/macaujc2.com' || source === `https://history.macaumarksix.com/history/macaujc2/y/${year}`;
const trustedTimeSourceSql = (alias: string) => `(${alias}.source_verified=1 AND
  (${alias}.source_ref='https://macaumarksix.com/api/macaujc2.com' OR
   ${alias}.source_ref='https://history.macaumarksix.com/history/macaujc2/y/' || ${alias}.issue_year))`;
const beforeCutoffSql = (alias: string) => `CASE WHEN ${trustedTimeSourceSql(alias)} THEN ${drawBeforeCutoffSql(alias)}
  ELSE ${alias}.draw_date || 'T00:00:00+08:00' END`;
const afterCutoffSql = (alias: string) => `CASE WHEN ${trustedTimeSourceSql(alias)} THEN ${drawAfterCutoffSql(alias)}
  ELSE date(${alias}.draw_date,'+1 day') || 'T00:00:00+08:00' END`;

function drawBounds(drawDate: string, drawTime: string | null, sourceVerified: number | null, source: string | null, year: number) {
  const exact = zonedTime(drawTime);
  if (sourceVerified === 1 && trustedDrawSource(source, year) && exact !== undefined
    && new Date(exact + 8 * 3_600_000).toISOString().slice(0, 10) === drawDate) return { before: exact, after: exact };
  const before = Date.parse(`${drawDate}T00:00:00+08:00`);
  return { before, after: before + 86_400_000 };
}

function provenBeforeDraw(timestamp: string | null, cutoff: number): boolean {
  const time = zonedTime(timestamp);
  return time !== undefined && Number.isFinite(cutoff) && time < cutoff;
}

function provenAfterDraw(timestamp: string | null, cutoff: number): boolean {
  const time = zonedTime(timestamp);
  return time !== undefined && Number.isFinite(cutoff) && time >= cutoff;
}

function timingSnapshotQuery(after: boolean): string {
  const candidates = `SELECT x.id,x.captured_at FROM article_organizer_evidence_snapshots x WHERE x.record_id=r.id
    AND x.source_id=s.source_id AND x.column_id=s.column_id AND ${SNAPSHOT_KEY('x')}
    AND x.issue_no=r.issue_no AND (x.issue_year IS NULL OR x.issue_year=r.resolved_year)
    AND x.pick_text=r.pick_text AND x.numbers_json=r.numbers_json AND x.direction=s.direction
    AND ${ZONED_TIMESTAMP('x.captured_at')}
    AND julianday(x.captured_at)${after ? '>=' : '<'}julianday(${after ? afterCutoffSql('d') : beforeCutoffSql('d')})`;
  // Separate the two proof paths to stay within D1's expression-depth limit.
  return `SELECT id FROM (
    ${candidates} AND ${SNAPSHOT_TIMING_YEAR('x', 'r.resolved_year')}
    UNION ALL
    ${candidates} AND EXISTS (SELECT 1 FROM draw_year_contexts c JOIN json_each(c.snapshot_ids) j
      WHERE c.record_id=r.id AND c.token='ready' AND c.issue_year=r.resolved_year AND j.value=x.id)
    ) ORDER BY julianday(captured_at),id LIMIT 1`;
}

function withdrawOwnedResult(db: Database, row: StoredRow): D1PreparedStatement | undefined {
  if (row.preRecordUpdatedAt !== row.recordUpdatedAt || row.preStatus !== row.verificationStatus
    || row.preHitCount !== row.verifiedHitCount || !['verified_hit', 'verified_miss'].includes(row.verificationStatus)) return undefined;
  const drawState = row.drawId === null ? null : JSON.stringify([
    row.drawId, row.drawSourceVerified, row.drawDate, row.drawTime, row.drawNumbers, row.drawSource, row.drawUpdatedAt,
  ]);
  return prepareRecheck(db, `UPDATE article_organizer_records AS r
    SET verification_status='unverified',verified_hit_count=NULL,updated_at=?
    WHERE r.id=? AND r.updated_at=? AND r.verification_status=? AND r.verified_hit_count IS ?
      AND EXISTS (SELECT 1 FROM article_organizer_draw_pre_evidence p
        WHERE p.record_id=r.id AND p.record_updated_at=r.updated_at AND p.verification_status=r.verification_status
          AND p.hit_count=r.verified_hit_count)
      AND EXISTS (SELECT 1 FROM article_organizer_year_evidence_cache y
        WHERE y.record_id=r.id AND y.valid=1 AND y.resolved_year IS ?)
      AND EXISTS (SELECT 1 FROM article_organizer_series s WHERE s.id=r.series_id AND s.updated_at=?)
      AND (SELECT json_array(d.id,d.source_verified,d.draw_date,d.draw_time,d.numbers_json,d.source_ref,d.updated_at)
        FROM draw_results d WHERE d.lottery_id=? AND d.issue_year=? AND d.issue_no=r.issue_no) IS ?
    RETURNING id`)
    .bind(new Date().toISOString(), row.id, row.recordUpdatedAt, row.verificationStatus, row.verifiedHitCount,
      row.resolvedYear, row.seriesUpdatedAt, LOTTERY_ID, row.resolvedYear, drawState);
}

function validateIssues(issues: readonly AffectedDrawIssue[]): AffectedDrawIssue[] {
  const unique = new Map<string, AffectedDrawIssue>();
  for (const issue of issues) {
    if (!Number.isSafeInteger(issue.issueNo) || issue.issueNo < 1 || issue.issueNo > 9999
      || !Number.isSafeInteger(issue.issueYear) || issue.issueYear < 2000 || issue.issueYear > 2100
    ) {
      throw new Error('invalid_affected_draw_identity');
    }
    unique.set(`${issue.issueYear}:${issue.issueNo}`, { issueYear: issue.issueYear, issueNo: issue.issueNo });
  }
  return [...unique.values()];
}

function validateRecordIds(ids: readonly number[] | undefined): number[] | undefined {
  if (ids === undefined) return undefined;
  if (ids.some((id) => !Number.isSafeInteger(id) || id < 1)) throw new Error('invalid_draw_reverification_record_ids');
  const unique = [...new Set(ids)];
  if (unique.length > 100) throw new Error('draw_reverification_record_batch_too_large');
  return unique;
}

function issueChunks(issues: AffectedDrawIssue[], ids: number[] | undefined): AffectedDrawIssue[][] {
  if (ids !== undefined) return issues.length && ids.length ? [issues] : [];
  return Array.from({ length: Math.ceil(issues.length / 100) }, (_, index) => issues.slice(index * 100, index * 100 + 100));
}

function candidateScope(issues: AffectedDrawIssue[], ids: number[] | undefined, range: RecordRange | undefined, hasClosure: boolean) {
  recordIdsPredicate(range);
  if (range && (!Number.isSafeInteger(range.after) || range.after < 0 || !Number.isSafeInteger(range.through)
    || range.through < range.after)) throw new Error('invalid_draw_reverification_range');
  const scopedRange = ids?.length ? { after: range?.after ?? Math.min(...ids) - 1,
    through: range?.through ?? Math.max(...ids), ids } : range;
  const rangeSql = scopedRange ? ` AND r.id>${scopedRange.after} AND r.id<=${scopedRange.through}${recordIdsPredicate(scopedRange)}` : '';
  const visible = `EXISTS (SELECT 1 FROM article_organizer_series vs WHERE vs.id=r.series_id AND ${visibleOrganizerSeries('vs', hasClosure)})`;
  const issueSql = `r.issue_no IN (SELECT json_extract(value,'$.issueNo') FROM json_each(?))`;
  return { sql: (ids === undefined ? issueSql : `r.id IN (SELECT value FROM json_each(?)) AND ${issueSql}`) + rangeSql + ` AND ${visible}`,
    values: ids === undefined ? [JSON.stringify(issues)] : [JSON.stringify(ids), JSON.stringify(issues)],
    issues, ids, range: scopedRange, visible };
}

const eligibleRecord = `r.mark='observed' AND r.verification_status IN ('unverified','verified_hit','verified_miss')
  AND EXISTS (SELECT 1 FROM article_organizer_series es JOIN sources src ON src.id=es.source_id
    LEFT JOIN articles a ON a.id=r.article_id AND a.source_id=es.source_id
    WHERE es.id=r.series_id AND es.recognition_status='recognized' AND COALESCE(a.lottery_id,src.lottery_id)=?)`;

// The 0035 context cache identifies exact snapshots in their own source section.
// Its result participates in the same conflict aggregate as explicit headers.
const provenYearWithContext = PROVEN_YEAR_WITH_CONTEXT;
const timingYear = (alias: string, year: string) => `(${SNAPSHOT_TIMING_YEAR(alias, year)} OR EXISTS (
  SELECT 1 FROM draw_year_contexts c JOIN json_each(c.snapshot_ids) j
  WHERE c.record_id=r.id AND c.token='ready' AND c.sequence_dependencies IS NOT NULL
    AND c.issue_year=${year} AND j.value=${alias}.id))`;
const articleProofWithContext = ARTICLE_PROOF.replace(/\)\s*$/u, ` AND ${timingYear('p', 'r.resolved_year')})`);

// Resolve once per changed record, including negative results. Triggers in
// 0033 invalidate the cache on changes to any input used by PROVEN_YEAR.
async function ensureYearEvidence(db: Database, scope: ReturnType<typeof candidateScope>): Promise<void> {
  await inRecheckStep('year_context', () => prepareDrawYearContexts(db, scope.issues, scope.range, resolveDrawCorroboration));
  const result = await inRecheckStep('year_evidence', () => db.batch([prepareScopedRecheck(db, scope.ids, `INSERT INTO article_organizer_year_evidence_cache
      (record_id,issue_no,resolved_year,valid)
    SELECT r.id,r.issue_no,${provenYearWithContext},1 FROM article_organizer_records r
    WHERE ${scope.sql} AND ${eligibleRecord}
      AND NOT EXISTS (SELECT 1 FROM article_organizer_year_evidence_cache y WHERE y.record_id=r.id AND y.valid=1)
    ON CONFLICT(record_id) DO UPDATE SET issue_no=excluded.issue_no,resolved_year=excluded.resolved_year,valid=1,sequence_checked=0`)
    .bind(...scope.values, LOTTERY_ID)]));
  if (!result[0]?.success) throw new Error('draw_year_evidence_resolution_failed');
  await inRecheckStep('year_evidence', () => resolveSequenceYears(db, scope));
}

interface SequenceSnapshot {
  recordId: number; revision: number; issueNo: number; issueYear: number | null; issueKey: string; issueEpoch: number | null;
  pick: string; snapshotId: number; snapshotYear: number | null; fragment: string; rawTitle: string;
  snapshotPick: string; snapshotNumbers: string; recordNumbers: string; articleId: number | null;
  sourceId: number; columnId: number;
}
interface SequenceArticle {
  id: number; sourceId: number; columnId: number | null; issueNo: number; title: string; body: string;
  sourceArticleId: string | null; sourceUrl: string | null; collectedAt: string; updatedAt: string; hash: string | null;
}
interface SequenceDraw {
  id: number; lotteryId: string; issueYear: number; issueNo: number; drawDate: string;
  drawTime: string | null; numbersJson: string; sourceRef: string;
}

const timeForSequence = zonedTime;

// The confirmed collection-state anchor can resolve cases where the public
// three-result proof cannot. Only unresolved records use this fenced fallback.
async function resolveSequenceYears(db: Database, scope: ReturnType<typeof candidateScope>): Promise<void> {
  const pending = await prepareScopedRecheck(db, scope.ids, `SELECT r.id AS recordId,y.revision FROM article_organizer_records r
    JOIN article_organizer_year_evidence_cache y ON y.record_id=r.id
    WHERE ${scope.sql} AND y.valid=1 AND y.resolved_year IS NULL AND y.sequence_checked=0`)
    .bind(...scope.values).all<{ recordId: number; revision: number }>();
  const versions = pending.results ?? [];
  if (!versions.length) return;
  const snapshots = await prepareScopedRecheck(db, scope.ids, `SELECT r.id AS recordId,y.revision,r.issue_no AS issueNo,r.issue_year AS issueYear,
    r.issue_key AS issueKey,r.issue_epoch AS issueEpoch,r.pick_text AS pick,r.numbers_json AS recordNumbers,
    e.id AS snapshotId,e.issue_year AS snapshotYear,e.body_fragment AS fragment,e.raw_title AS rawTitle,
    e.pick_text AS snapshotPick,e.numbers_json AS snapshotNumbers,e.article_id AS articleId,
    s.source_id AS sourceId,s.column_id AS columnId
    FROM article_organizer_records r JOIN article_organizer_year_evidence_cache y ON y.record_id=r.id
    JOIN article_organizer_series s ON s.id=r.series_id
    JOIN article_organizer_evidence_snapshots e ON e.record_id=r.id AND e.source_id=s.source_id AND e.column_id=s.column_id
    WHERE ${scope.sql} AND y.valid=1 AND y.resolved_year IS NULL AND y.sequence_checked=0
      AND e.article_id=r.article_id AND e.issue_no=r.issue_no AND ${SNAPSHOT_KEY('e')} AND e.direction=s.direction
      AND NOT EXISTS (SELECT 1 FROM draw_year_contexts c WHERE c.record_id=r.id AND c.token='ready' AND c.issue_year=-1)`)
    .bind(...scope.values).all<SequenceSnapshot>();
  const rows = snapshots.results ?? [];
  if (!rows.length) {
    await markSequenceChecked(db, versions);
    return;
  }
  const articleIds = [...new Set(rows.flatMap(r => r.articleId === null ? [] : [r.articleId]))];
  const articles = await prepareRecheck(db, `SELECT id,source_id AS sourceId,source_column_id AS columnId,issue_no AS issueNo,
    title,body_text AS body,source_article_id AS sourceArticleId,source_url AS sourceUrl,collected_at AS collectedAt,
    updated_at AS updatedAt,content_hash AS hash FROM articles WHERE id IN (SELECT value FROM json_each(?))`)
    .bind(JSON.stringify(articleIds)).all<SequenceArticle>();
  const byArticle = new Map((articles.results ?? []).map(a => [a.id, a]));
  const states = await prepareRecheck(db, `SELECT issue_no AS issueNo,latest_draw_issue AS latestDraw,open_time AS openTime,
    observed_at AS observedAt,status,source FROM collection_issue_state WHERE lottery_id=?`)
    .bind(LOTTERY_ID).all<SequenceState>();
  const state = states.results?.[0];
  const opened = state ? timeForSequence(state.openTime) : undefined;
  const year = opened === undefined ? 0 : Number(new Date(opened + 8 * 3_600_000).toISOString().slice(0, 4));
  const draws = state && year ? await prepareRecheck(db, `SELECT id,lottery_id AS lotteryId,issue_year AS issueYear,
    issue_no AS issueNo,draw_date AS drawDate,draw_time AS drawTime,numbers_json AS numbersJson,source_ref AS sourceRef
    FROM draw_results WHERE lottery_id=? AND issue_year=? AND issue_no BETWEEN ? AND ?`)
    .bind(LOTTERY_ID, year, Math.max(1, state.latestDraw - 10), state.latestDraw).all<SequenceDraw>() : null;
  const groups = new Map<number, SequenceSnapshot[]>();
  for (const row of rows) groups.set(row.recordId, [...(groups.get(row.recordId) ?? []), row]);
  const resolved: Array<{ row: SequenceSnapshot; article: SequenceArticle; year: number }> = [];
  for (const group of groups.values()) {
    if (!state || !draws || group.some(r => r.snapshotYear !== null || r.snapshotPick !== r.pick || r.snapshotNumbers !== r.recordNumbers
      || /^\s*\d{4}年/u.test(r.rawTitle ?? '') || /^\s*\d{4}年/u.test(r.fragment ?? '')
      || /\d{1,4}期开奖时间\d{4}年/u.test(r.fragment ?? ''))) continue;
    const years = new Set<number>();
    let proof: { row: SequenceSnapshot; article: SequenceArticle; year: number } | undefined;
    for (const row of group) {
      const article = row.articleId === null ? undefined : byArticle.get(row.articleId);
      if (!article) continue;
      const resolvedYear = resolveAnchoredSequence(row, article, state, draws.results ?? [], LOTTERY_ID);
      if (resolvedYear !== null) { years.add(resolvedYear); proof = { row, article, year: resolvedYear }; }
    }
    if (proof && years.size === 1) resolved.push(proof);
  }
  for (let i = 0; i < resolved.length; i += 50) {
    const payload = JSON.stringify(resolved.slice(i, i + 50).map(({ row, article, year }) => ({
      ...row, year, articleUpdated: article.updatedAt, articleHash: article.hash, articleTitle: article.title, collectedAt: article.collectedAt,
    })));
    const [write] = await db.batch([prepareRecheck(db, `UPDATE article_organizer_year_evidence_cache AS y
      SET resolved_year=json_extract(j.value,'$.year'),sequence_checked=1 FROM json_each(?) j
      WHERE y.record_id IN (SELECT json_extract(value,'$.recordId') FROM json_each(?))
        AND y.record_id=json_extract(j.value,'$.recordId') AND y.revision=json_extract(j.value,'$.revision')
        AND y.valid=1 AND y.resolved_year IS NULL AND y.sequence_checked=0
        AND EXISTS (SELECT 1 FROM article_organizer_evidence_snapshots e JOIN articles a ON a.id=e.article_id
          JOIN article_organizer_records r ON r.id=e.record_id WHERE e.id=json_extract(j.value,'$.snapshotId') AND e.record_id=y.record_id
          AND e.body_fragment=json_extract(j.value,'$.fragment') AND r.pick_text=json_extract(j.value,'$.pick')
          AND r.numbers_json=json_extract(j.value,'$.recordNumbers') AND r.issue_no=json_extract(j.value,'$.issueNo')
          AND r.issue_key=json_extract(j.value,'$.issueKey') AND r.issue_year IS json_extract(j.value,'$.issueYear')
          AND a.updated_at IS json_extract(j.value,'$.articleUpdated') AND a.content_hash IS json_extract(j.value,'$.articleHash')
          AND a.title=json_extract(j.value,'$.articleTitle') AND a.collected_at=json_extract(j.value,'$.collectedAt')
          AND a.source_id=json_extract(j.value,'$.sourceId') AND a.source_column_id=json_extract(j.value,'$.columnId')
          AND instr(a.body_text,e.body_fragment)>0)`).bind(payload,payload)]);
    if (!write.success) throw new Error('draw_sequence_evidence_save_failed');
  }
  await markSequenceChecked(db, versions);
}

async function markSequenceChecked(db: Database, versions: Array<{ recordId: number; revision: number }>): Promise<void> {
  for (let i = 0; i < versions.length; i += 100) {
    const marked = await db.batch([prepareRecheck(db, `UPDATE article_organizer_year_evidence_cache SET sequence_checked=1
      WHERE valid=1 AND resolved_year IS NULL AND sequence_checked=0 AND (record_id,revision) IN (
        SELECT json_extract(value,'$.recordId'),json_extract(value,'$.revision') FROM json_each(?))`)
      .bind(JSON.stringify(versions.slice(i, i + 100)))]);
    if (!marked[0]?.success) throw new Error('draw_sequence_evidence_checkpoint_failed');
  }
}

const currentYear = (year: string) => `EXISTS (SELECT 1 FROM article_organizer_year_evidence_cache y
  WHERE y.record_id=r.id AND y.valid=1 AND y.resolved_year=${year})`;

const cachedYear = `(SELECT y.resolved_year FROM article_organizer_year_evidence_cache y WHERE y.record_id=r.id AND y.valid=1)`;

// Write fences must use the same resolved identity as the read path. Keeping
// it in SQL avoids coupling bind counts to the number of proof branches.

const identityCollision = (year: string) => `EXISTS (SELECT 1 FROM article_organizer_records other
  WHERE other.series_id=r.series_id AND other.id<>r.id AND (
    other.issue_key=printf('%d-%d',${year},r.issue_no) OR
    (other.issue_no=r.issue_no AND (other.issue_year IS NULL OR other.issue_year=${year}))))`;

interface BackfillRow {
  id: number; seriesId: number; issueKey: string; issueNo: number; issueYear: number | null; issueEpoch: number | null;
  resolvedYear: number; numbersJson: string; pickText: string; updatedAt: string; collision: number;
}

/**
 * Fill only source-proven identities in the requested draw window. Preserve
 * snapshot keys and refuse collisions, including another unresolved row for
 * the same series and issue number. All conditions are checked again at write
 * time. Retrying after an interrupted batch is safe.
 */
export async function backfillProvenDrawIdentities(db: Database, affectedIssues: readonly AffectedDrawIssue[], input: DrawReverificationOptions | RecordRange = {}) {
  const options: DrawReverificationOptions = 'after' in input ? { recordRange: input, recordIds: input.ids } : input;
  const issues = validateIssues(affectedIssues);
  const ids = validateRecordIds(options.recordIds ?? options.recordRange?.ids);
  const hasClosure = await hasOrganizerClosureView(db);
  const retryIds = new Set<number>();
  const result = { updated: 0, collisions: 0, concurrentChanges: 0, ...(ids !== undefined ? { retryIds: [] as number[] } : {}) };
  for (const chunk of issueChunks(issues, ids)) {
    const keys = JSON.stringify(chunk);
    const scope = candidateScope(chunk, ids, options.recordRange, hasClosure);
    await ensureYearEvidence(db, scope);
    const candidates = await prepareScopedRecheck(db, ids, `WITH candidates AS MATERIALIZED (
      SELECT r.*,y.resolved_year FROM article_organizer_records r
      JOIN article_organizer_year_evidence_cache y ON y.record_id=r.id AND y.valid=1
      WHERE ${scope.sql}
        AND r.mark='observed' AND (r.issue_year IS NULL OR r.issue_key<>printf('%d-%d',r.issue_year,r.issue_no)))
      SELECT r.id,r.series_id AS seriesId,r.issue_key AS issueKey,r.issue_no AS issueNo,r.issue_year AS issueYear,
        r.issue_epoch AS issueEpoch,r.resolved_year AS resolvedYear,r.numbers_json AS numbersJson,
        r.pick_text AS pickText,r.updated_at AS updatedAt,${identityCollision('r.resolved_year')} AS collision
      FROM candidates r JOIN article_organizer_series s ON s.id=r.series_id
      JOIN sources src ON src.id=s.source_id
      LEFT JOIN articles a ON a.id=r.article_id AND a.source_id=s.source_id
      JOIN draw_results d ON d.lottery_id=? AND d.issue_year=r.resolved_year AND d.issue_no=r.issue_no
      WHERE (r.resolved_year,r.issue_no) IN (SELECT json_extract(value,'$.issueYear'),json_extract(value,'$.issueNo') FROM json_each(?))
        AND COALESCE(a.lottery_id,src.lottery_id)=? AND s.recognition_status='recognized'
        AND (r.issue_key=CAST(r.issue_no AS TEXT) OR r.issue_key=printf('%d-%d',r.resolved_year,r.issue_no)
          OR (r.issue_epoch IS NOT NULL AND r.issue_key=printf('epoch-%d-%d',r.issue_epoch,r.issue_no)))`)
      .bind(...scope.values, LOTTERY_ID, keys, LOTTERY_ID).all<BackfillRow>();
    const rows = (candidates.results ?? []).filter(row => {
      if (row.collision) { result.collisions++; return false; }
      return true;
    });
    // One indexed update per bounded group. Each row retains the same write
    // fence as the single-record path, including collision and evidence checks.
    for (let start = 0; start < rows.length; start += 50) {
      const batch = rows.slice(start, start + 50);
      const payload = JSON.stringify(batch);
      const input = `SELECT json_extract(value,'$.id') AS recordId,json_extract(value,'$.seriesId') AS seriesId,
        json_extract(value,'$.issueKey') AS issueKey,json_extract(value,'$.issueYear') AS issueYear,
        json_extract(value,'$.issueEpoch') AS issueEpoch,json_extract(value,'$.issueNo') AS issueNo,
        json_extract(value,'$.resolvedYear') AS year,json_extract(value,'$.numbersJson') AS numbersJson,
        json_extract(value,'$.pickText') AS pickText,json_extract(value,'$.updatedAt') AS updatedAt FROM json_each(?)`;
      const [write] = await db.batch([prepareScopedRecheck(db, ids, `UPDATE article_organizer_records AS r
        SET issue_year=i.year,issue_key=printf('%d-%d',i.year,i.issueNo),updated_at=?,
          verification_status='unverified',verified_hit_count=NULL FROM (${input}) i
        WHERE r.id IN (SELECT json_extract(value,'$.id') FROM json_each(?)) AND r.id=i.recordId
          AND r.series_id=i.seriesId AND r.issue_key=i.issueKey AND r.issue_year IS i.issueYear AND r.issue_epoch IS i.issueEpoch
          AND r.issue_no=i.issueNo AND r.mark='observed' AND r.numbers_json=i.numbersJson AND r.pick_text=i.pickText AND r.updated_at=i.updatedAt
          AND ${currentYear('i.year')} AND NOT ${identityCollision('i.year')} AND ${scope.visible}
          AND EXISTS (SELECT 1 FROM article_organizer_series s JOIN sources src ON src.id=s.source_id
            LEFT JOIN articles a ON a.id=r.article_id AND a.source_id=s.source_id
            WHERE s.id=r.series_id AND s.recognition_status='recognized' AND COALESCE(a.lottery_id,src.lottery_id)=?)
          AND EXISTS (SELECT 1 FROM draw_results d WHERE d.lottery_id=? AND d.issue_year=i.year AND d.issue_no=i.issueNo)
        RETURNING id`)
        .bind(new Date().toISOString(), payload, payload, LOTTERY_ID, LOTTERY_ID)]);
      if (!write.success) throw new Error('draw_identity_backfill_failed');
      // D1's change count includes trigger writes. RETURNING counts only
      // records actually backfilled by this statement.
      const changed = write.results?.length ?? 0;
      result.updated += changed;
      if (changed !== batch.length) {
        result.concurrentChanges += batch.length - changed;
        // Retry the group idempotently so a concurrent change is never lost.
        for (const row of batch) retryIds.add(row.id);

      }
    }
  }
  if (result.retryIds) result.retryIds = [...retryIds];
  return result;
}

function evaluate(row: StoredRow, issue: AffectedDrawIssue, corroborated: boolean): VerificationResult | undefined {
  if (row.issueNo !== issue.issueNo || row.resolvedYear !== issue.issueYear
    || row.mark !== 'observed' || row.recognitionStatus !== 'recognized'
    || !['unverified', 'verified_hit', 'verified_miss'].includes(row.verificationStatus)
    || (row.drawSourceVerified !== 1 && row.drawSourceVerified !== 0 && !(row.drawSourceVerified === null && corroborated))
    || !row.drawSource || !row.drawDate
    || !new RegExp(`^${issue.issueYear}-\\d{2}-\\d{2}$`, 'u').test(row.drawDate)) return undefined;
  const date = new Date(`${row.drawDate}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== row.drawDate) return undefined;
  const rule = resolveReverificationPlay(row);
  if (!rule) return undefined;
  let numbers: unknown;
  try { numbers = JSON.parse(row.numbersJson); } catch { return undefined; }
  if (!Array.isArray(numbers) || numbers.length < rule.requiredHitCount
    || (rule.selectionCount !== undefined && numbers.length !== rule.selectionCount)) return undefined;
  const draw = toDrawRecord({ issueKey: row.issueKey, issueNo: issue.issueNo, issueYear: issue.issueYear,
    drawDate: row.drawDate, status: 'confirmed', numbersJson: row.drawNumbers, identityReliable: true });
  // Do not replace an existing result when the draw is malformed or cannot be positioned.
  if (parseDrawNumbersJson(row.drawNumbers).status !== 'confirmed') return undefined;
  const prediction: PredictionRecord = {
    issueKey: row.issueKey, issueNo: issue.issueNo, issueYear: issue.issueYear, numbers,
    direction: row.direction as PredictionRecord['direction'], drawScope: rule.scope,
    requiredHitCount: rule.requiredHitCount, recordStatus: 'observed', collectionTiming: 'unknown',
  };
  const result = verifyPrediction(prediction, draw);
  return result.checkStatus === 'verified_hit' || result.checkStatus === 'verified_miss' ? result : undefined;
}

/**
 * Recheck only the supplied identities after the draw write succeeds. Pre-draw
 * evidence updates the existing verification fields. Other results are stored
 * separately and never enter the existing hit rate. A changed input/draw wins over
 * this stale calculation. Earlier batches may commit if a later batch fails;
 * retrying the same identities is safe.
 */
export async function reverifyAffectedDraws(db: Database, affectedIssues: readonly AffectedDrawIssue[], options: DrawReverificationOptions = {}): Promise<DrawReverificationSummary> {
  const issues = validateIssues(affectedIssues);
  recordIdsPredicate(options.recordRange);
  const ids = validateRecordIds(options.recordIds ?? options.recordRange?.ids);
  const summary: DrawReverificationSummary = {
    requestedIssues: issues.length, matchedRecords: 0, updated: 0, unchanged: 0, skipped: 0, concurrentChanges: 0,
    unresolvedLegacyRecords: 0, identityBackfilled: 0, identityCollisions: 0, unprovenTiming: 0, unverifiedDrawRecords: 0,
    corroboratedIssues: 0, conflictingCorroborationIssues: 0, unknownCorroborationIssues: 0,
    supplementalUpdated: 0, supplementalUnchanged: 0,
    provisionalUpdated: 0, provisionalUnchanged: 0,
  };
  if (ids !== undefined) summary.recordBatch = { requestedIds: ids, processedIds: [], unresolvedIds: [], missingIds: [...ids], retryIds: [] };
  if (!issues.length) return summary;
  if (ids?.length === 0) return summary;
  const hasClosure = await hasOrganizerClosureView(db);
  const backfill = options.skipIdentityBackfill ? { updated: 0, collisions: 0, concurrentChanges: 0, retryIds: [] as number[] }
    : await inRecheckStep('identity', () => backfillProvenDrawIdentities(db, issues, options));
  summary.identityBackfilled = backfill.updated;
  summary.identityCollisions = backfill.collisions;
  summary.concurrentChanges = backfill.concurrentChanges;
  const byKey = new Map(issues.map((issue) => [`${issue.issueYear}:${issue.issueNo}`, issue]));
  const updates: Array<{ id: number; statement: D1PreparedStatement; kind: 'original' | 'supplemental' | 'provisional' | 'cleanup' | 'proof' | 'demote' | 'withdraw' }> = [];
  const seen = new Set<number>();
  const unresolved = new Set<number>();
  const retry = new Set<number>(backfill.retryIds ?? []);
  const seenDraws = new Set<number>();
  // One JSON parameter per chunk avoids D1's bound parameter limit.
  for (const keys of issueChunks(issues, ids)) {
    const scope = candidateScope(keys, ids, options.recordRange, hasClosure);
    await ensureYearEvidence(db, scope);
    // Materialize the bounded issue candidates so the legacy-year aggregate
    // is evaluated once per record instead of being expanded at each join.
    const rows = await inRecheckStep('candidates', () => prepareScopedRecheck(db, ids, `WITH candidates AS MATERIALIZED (
      SELECT r.*,y.resolved_year FROM article_organizer_records r
      JOIN article_organizer_year_evidence_cache y ON y.record_id=r.id AND y.valid=1
      WHERE ${scope.sql} AND ${eligibleRecord})
      SELECT r.id,r.series_id AS seriesId,r.issue_key AS issueKey,r.issue_no AS issueNo,
      r.issue_year AS issueYear,r.issue_epoch AS issueEpoch,r.resolved_year AS resolvedYear,
      CASE WHEN r.resolved_year IS NOT NULL AND ${identityCollision('r.resolved_year')} THEN 1 ELSE 0 END AS identityCollision,
      r.mark,r.numbers_json AS numbersJson,
      r.pick_text AS pickText,r.source_label AS sourceLabel,r.evidence_json AS evidenceJson,r.verification_status AS verificationStatus,
      r.verified_hit_count AS verifiedHitCount,r.updated_at AS recordUpdatedAt,
      s.gameplay,s.sub_play AS subPlay,s.direction,s.normalized_title AS title,s.recognition_status AS recognitionStatus,s.updated_at AS seriesUpdatedAt,
      d.id AS drawId,d.draw_date AS drawDate,d.source_ref AS drawSource,d.source_verified AS drawSourceVerified,
      d.numbers_json AS drawNumbers,d.updated_at AS drawUpdatedAt,d.draw_time AS drawTime,
      a.id AS articleId,a.collected_at AS articleCollectedAt,a.updated_at AS articleUpdatedAt,a.content_hash AS articleHash,
      CASE WHEN a.id IS NOT NULL AND ${articleProofWithContext} THEN 1 ELSE 0 END AS articleProven,
      e.id AS timingSnapshotId,e.captured_at AS timingCapturedAt,
      c.evidence_valid AS checkEvidenceValid,
      pe.record_updated_at AS preRecordUpdatedAt,pe.verification_status AS preStatus,pe.hit_count AS preHitCount,
      c.record_id AS checkRecordId,c.check_status AS checkStatus,c.hit_count AS checkHitCount,
      c.expected_hit_count AS checkExpectedHitCount,c.draw_scope AS checkScope,c.collection_timing AS checkTiming,
      c.source_unverified AS checkSourceUnverified,
      c.record_updated_at AS checkRecordUpdatedAt,c.series_updated_at AS checkSeriesUpdatedAt,c.draw_updated_at AS checkDrawUpdatedAt,
      c.article_id AS checkArticleId,c.article_collected_at AS checkArticleCollectedAt,c.article_updated_at AS checkArticleUpdatedAt,
      c.article_content_hash AS checkArticleHash
      FROM candidates r JOIN article_organizer_series s ON s.id=r.series_id
      JOIN sources src ON src.id=s.source_id
      LEFT JOIN articles a ON a.id=r.article_id AND a.source_id=s.source_id
      LEFT JOIN draw_results d ON d.lottery_id=? AND d.issue_year=r.resolved_year AND d.issue_no=r.issue_no
      LEFT JOIN article_organizer_draw_checks c ON c.record_id=r.id AND c.lottery_id=d.lottery_id
        AND c.issue_year=d.issue_year AND c.issue_no=d.issue_no
      LEFT JOIN article_organizer_evidence_snapshots e ON e.id=(${timingSnapshotQuery(false)})
      LEFT JOIN article_organizer_draw_pre_evidence pe ON pe.record_id=r.id
      WHERE ${ids === undefined ? `(r.resolved_year IS NULL OR (r.resolved_year,r.issue_no) IN (
        SELECT json_extract(value,'$.issueYear'),json_extract(value,'$.issueNo') FROM json_each(?)))` : `r.issue_no IN (
        SELECT json_extract(value,'$.issueNo') FROM json_each(?))`}
        AND COALESCE(a.lottery_id,src.lottery_id)=?`)
      .bind(...scope.values, LOTTERY_ID, LOTTERY_ID, JSON.stringify(keys), LOTTERY_ID).all<StoredRow>());
    const drawIds = [...new Set((rows.results ?? []).filter((row) => row.drawId !== null && row.drawSourceVerified !== 1)
      .map((row) => row.drawId!))];
    const evidenceById = await inRecheckStep('corroboration', () => readCorroborations(db, drawIds));
    for (const row of rows.results ?? []) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      if (row.resolvedYear === null) {
        summary.unresolvedLegacyRecords++; unresolved.add(row.id);
        const statement = withdrawOwnedResult(db, row);
        if (statement) updates.push({ id: row.id, kind: 'withdraw', statement });
        continue;
      }
      const issue = byKey.get(`${row.resolvedYear}:${row.issueNo}`);
      if (!issue) continue;
      summary.matchedRecords++;
      if (row.identityCollision) { summary.skipped++; continue; }
      const evidenceJson = row.drawId === null ? '[]' : evidenceById.get(row.drawId) ?? '[]';
      const corroboration = resolveDrawCorroboration({ lotteryId: LOTTERY_ID, issueYear: issue.issueYear,
        issueNo: issue.issueNo, drawDate: row.drawDate, numbersJson: row.drawNumbers }, JSON.parse(evidenceJson) as CorroborationEvidence[]);
      if (row.drawId !== null && row.drawSourceVerified !== 1 && !seenDraws.has(row.drawId)) {
        seenDraws.add(row.drawId);
        if (corroboration === 'corroborated') summary.corroboratedIssues++;
        else if (corroboration === 'conflict') summary.conflictingCorroborationIssues++;
        else summary.unknownCorroborationIssues++;
      }
      if (row.mark === 'observed' && row.recognitionStatus === 'recognized' && row.drawDate !== null && row.drawSourceVerified !== 1) {
        summary.unverifiedDrawRecords++;
        if (corroboration === 'conflict') {
          // Remove only a stale provisional comparison for this exact draw.
          if (row.checkSourceUnverified === 1 && row.drawId !== null) {
            updates.push({ id: row.id, kind: 'cleanup', statement: prepareRecheck(db, `DELETE FROM article_organizer_draw_checks
              WHERE record_id=? AND source_unverified=1 AND EXISTS (SELECT 1 FROM draw_results d
                WHERE d.id=? AND d.lottery_id=? AND d.issue_year=? AND d.issue_no=? AND d.source_verified IS ?
                  AND d.draw_date IS ? AND d.numbers_json IS ? AND d.updated_at IS ?
                  AND ${CORROBORATION_JSON('d.id')}=?)`)
              .bind(row.id, row.drawId, LOTTERY_ID, issue.issueYear, issue.issueNo, row.drawSourceVerified,
                row.drawDate, row.drawNumbers, row.drawUpdatedAt, evidenceJson) });
          }
          summary.skipped++; continue;
        }
        if (row.drawSourceVerified !== 0 && corroboration !== 'corroborated') { summary.skipped++; continue; }
      }
      const result = evaluate(row, issue, corroboration === 'corroborated');
      if (!result) {
        summary.skipped++;
        const statement = withdrawOwnedResult(db, row);
        if (statement) updates.push({ id: row.id, kind: 'withdraw', statement });
        continue;
      }
      const bounds = drawBounds(row.drawDate!, row.drawTime, row.drawSourceVerified, row.drawSource, issue.issueYear);
      const snapshotBefore = row.timingSnapshotId !== null && provenBeforeDraw(row.timingCapturedAt, bounds.before);
      const articleBefore = row.articleProven === 1 && row.articleId !== null && provenBeforeDraw(row.articleCollectedAt, bounds.before)
        && provenBeforeDraw(row.articleUpdatedAt, bounds.before);
      const count = result.hitCount ?? null;
      const preDraw = snapshotBefore || articleBefore;
      const sourceUnverified = row.drawSourceVerified !== 1;
      // A snapshot made after the draw can be a backfill of an older article.
      // Only the original article collection time establishes post-draw collection.
      const timing = preDraw ? 'pre_draw' : row.articleProven === 1 && provenAfterDraw(row.articleCollectedAt, bounds.after) ? 'post_draw' : 'unknown';
      const checkStatus = sourceUnverified ? (result.checkStatus === 'verified_hit' ? 'provisional_hit' : 'provisional_miss') : result.checkStatus;
      if (!preDraw) summary.unprovenTiming++;
      const checkCurrent = row.checkRecordId !== null && row.checkEvidenceValid === 1 && row.checkRecordUpdatedAt === row.recordUpdatedAt
        && row.checkSeriesUpdatedAt === row.seriesUpdatedAt && row.checkDrawUpdatedAt === row.drawUpdatedAt
        && row.checkArticleId === row.articleId && row.checkArticleCollectedAt === row.articleCollectedAt
        && row.checkArticleUpdatedAt === row.articleUpdatedAt && row.checkArticleHash === row.articleHash;
      const needsDemotion = (!preDraw || sourceUnverified) && row.preRecordUpdatedAt === row.recordUpdatedAt
        && row.preStatus === row.verificationStatus && row.preHitCount === row.verifiedHitCount
        && ['verified_hit', 'verified_miss'].includes(row.verificationStatus);
      if (!needsDemotion && (sourceUnverified || !preDraw) && checkCurrent && row.checkSourceUnverified === Number(sourceUnverified)
        && row.checkStatus === checkStatus && row.checkHitCount === count
        && row.checkExpectedHitCount === result.expectedHitCount && row.checkScope === result.drawScope && row.checkTiming === timing) {
        summary.supplementalUnchanged++;
        if (sourceUnverified) summary.provisionalUnchanged++;
        continue;
      }
      const writeOriginal = preDraw && !sourceUnverified;
      const originalUnchanged = writeOriginal && row.verificationStatus === result.checkStatus && row.verifiedHitCount === count;
      const timingGuard = snapshotBefore
        ? `EXISTS (SELECT 1 FROM article_organizer_evidence_snapshots e JOIN article_organizer_series s ON s.id=r.series_id
            WHERE e.id=? AND e.record_id=r.id AND e.source_id=s.source_id AND e.column_id=s.column_id
              AND ${SNAPSHOT_KEY('e')} AND e.issue_no=r.issue_no AND (e.issue_year IS NULL OR e.issue_year=?)
              AND ${timingYear('e', cachedYear)}
              AND e.pick_text=r.pick_text AND e.numbers_json=r.numbers_json AND e.direction=s.direction AND e.captured_at=?)`
        : `EXISTS (SELECT 1 FROM articles a JOIN article_organizer_series s ON s.id=r.series_id AND s.source_id=a.source_id
            WHERE a.id=r.article_id AND a.id=? AND a.collected_at IS ? AND a.updated_at IS ? AND a.content_hash IS ?
              AND ${articleProofWithContext.replaceAll('r.resolved_year', cachedYear)})`;
      const timingParams = snapshotBefore
        ? [row.timingSnapshotId, row.resolvedYear, row.timingCapturedAt]
        : [row.articleId, row.articleCollectedAt, row.articleUpdatedAt, row.articleHash];
      const guardText = `r.id=? AND r.series_id=? AND r.issue_key=? AND r.issue_no=? AND r.issue_year IS ? AND r.issue_epoch IS ?
          AND r.mark=? AND r.numbers_json=? AND r.source_label=? AND r.evidence_json=? AND r.pick_text=? AND r.article_id IS ?
          AND r.verification_status=? AND r.verified_hit_count IS ? AND r.updated_at=?
          AND ${currentYear('?')} AND ${scope.visible}
          AND NOT ${identityCollision('?')}
          AND EXISTS (SELECT 1 FROM article_organizer_series s WHERE s.id=r.series_id
            AND s.gameplay=? AND s.sub_play=? AND s.direction=? AND s.normalized_title=? AND s.recognition_status=? AND s.updated_at=?
            AND COALESCE((SELECT a.lottery_id FROM articles a WHERE a.id=r.article_id),
              (SELECT src.lottery_id FROM sources src WHERE src.id=s.source_id))=?)
          AND EXISTS (SELECT 1 FROM draw_results d WHERE d.lottery_id=? AND d.issue_year=? AND d.issue_no=? AND d.source_verified IS ?
            AND d.draw_date IS ? AND d.numbers_json IS ? AND d.source_ref IS ? AND d.updated_at IS ? AND d.draw_time IS ?
            ${sourceUnverified ? `AND ${CORROBORATION_JSON('d.id')}=?` : ''})
          AND ${timingGuard}`;
      const guardParts = topLevelConjunctions(guardText);
      const balance = (parts: string[]): string => parts.length === 1 ? `(${parts[0]})` :
        `(${balance(parts.slice(0, Math.floor(parts.length / 2)))} AND ${balance(parts.slice(Math.floor(parts.length / 2)))})`;
      const guard = balance(guardParts);
      const guardParams = [row.id, row.seriesId, row.issueKey, row.issueNo, row.issueYear,
          row.issueEpoch, row.mark, row.numbersJson, row.sourceLabel, row.evidenceJson, row.pickText, row.articleId,
          row.verificationStatus, row.verifiedHitCount, row.recordUpdatedAt, row.resolvedYear, row.resolvedYear, row.resolvedYear,
          row.gameplay, row.subPlay, row.direction, row.title,
          row.recognitionStatus, row.seriesUpdatedAt, LOTTERY_ID, LOTTERY_ID, row.resolvedYear, row.issueNo, row.drawSourceVerified,
          row.drawDate, row.drawNumbers, row.drawSource, row.drawUpdatedAt, row.drawTime, ...(sourceUnverified ? [evidenceJson] : [])];
      if (needsDemotion) {
        // Retry the record after withdrawing only our own stale original result.
        const demoteGuard = balance(guardParts.slice(0, -1));
        updates.push({ id: row.id, kind: 'demote', statement: prepareScopedRecheck(db, [row.id], `UPDATE article_organizer_records AS r
          SET verification_status='unverified',verified_hit_count=NULL,updated_at=? WHERE ${demoteGuard}
          AND EXISTS (SELECT 1 FROM article_organizer_draw_pre_evidence p WHERE p.record_id=r.id
            AND p.record_updated_at=r.updated_at AND p.verification_status=r.verification_status AND p.hit_count=r.verified_hit_count)
          RETURNING id`)
          .bind(new Date().toISOString(), ...guardParams) });
        continue;
      }
      if (writeOriginal) {
        const originalUpdatedAt = originalUnchanged ? row.recordUpdatedAt : new Date().toISOString();
        updates.push({ id: row.id, kind: 'proof', statement: prepareScopedRecheck(db, [row.id], `INSERT INTO article_organizer_draw_pre_evidence
          (record_id,issue_year,issue_no,source_kind,source_id,captured_at,content_updated_at,draw_id,draw_time,draw_date,
           draw_updated_at,record_updated_at,series_updated_at,verification_status,hit_count,valid)
          SELECT r.id,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1 FROM article_organizer_records r WHERE ${guard}
          ON CONFLICT(record_id) DO UPDATE SET issue_year=excluded.issue_year,issue_no=excluded.issue_no,
           source_kind=excluded.source_kind,source_id=excluded.source_id,captured_at=excluded.captured_at,
           content_updated_at=excluded.content_updated_at,draw_id=excluded.draw_id,draw_time=excluded.draw_time,
           draw_date=excluded.draw_date,draw_updated_at=excluded.draw_updated_at,record_updated_at=excluded.record_updated_at,
           series_updated_at=excluded.series_updated_at,verification_status=excluded.verification_status,hit_count=excluded.hit_count,valid=1
          RETURNING record_id`)
          .bind(row.resolvedYear, row.issueNo, snapshotBefore ? 'snapshot' : 'article',
            snapshotBefore ? row.timingSnapshotId : row.articleId, snapshotBefore ? row.timingCapturedAt : row.articleCollectedAt,
            snapshotBefore ? null : row.articleUpdatedAt, row.drawId, row.drawTime, row.drawDate, row.drawUpdatedAt,
            originalUpdatedAt, row.seriesUpdatedAt, result.checkStatus, count, ...guardParams, ...timingParams) });
        if (originalUnchanged) {
          summary.unchanged++;
          // A newly proven pre-draw record supersedes its derived display result.
          // The preceding proof write and this cleanup share one D1 transaction.
          // A current, valid proof is sufficient to retire the supplemental row.
          updates.push({ id: row.id, kind: 'cleanup', statement: db.prepare(`DELETE FROM article_organizer_draw_checks WHERE record_id=?
            AND EXISTS (SELECT 1 FROM article_organizer_draw_pre_evidence p
              JOIN article_organizer_records r ON r.id=p.record_id
              JOIN article_organizer_series s ON s.id=r.series_id
              JOIN draw_results d ON d.id=p.draw_id AND d.lottery_id=? AND d.issue_year=p.issue_year AND d.issue_no=p.issue_no
              JOIN article_organizer_year_evidence_cache y ON y.record_id=r.id AND y.valid=1 AND y.resolved_year=p.issue_year
              WHERE p.record_id=article_organizer_draw_checks.record_id AND p.valid=1
                AND p.record_updated_at=r.updated_at AND p.series_updated_at=s.updated_at AND p.draw_updated_at=d.updated_at
                AND p.verification_status=r.verification_status AND p.hit_count=r.verified_hit_count)`)
            .bind(row.id, LOTTERY_ID) });
        } else {
          updates.push({ id: row.id, kind: 'original', statement: prepareScopedRecheck(db, [row.id], `UPDATE article_organizer_records AS r
            SET verification_status=?,verified_hit_count=?,updated_at=? WHERE ${guard} RETURNING id`)
            .bind(result.checkStatus, count, originalUpdatedAt, ...guardParams, ...timingParams) });

        }
      } else {
        // Prevent a newly captured pre-draw snapshot from racing this write.
        // Keep the snapshot proof in a separate, materialized query. Expanding
        // the year-evidence expression inside the write fence exceeds D1's
        // expression-depth limit. The record ID scopes this to one record,
        // and the fence is still evaluated in the same statement as the write.
        const snapshotCte = preDraw ? '' : `WITH pre_draw_snapshots AS MATERIALIZED (
          SELECT e.id FROM article_organizer_evidence_snapshots e
          JOIN article_organizer_records r ON r.id=e.record_id
          JOIN article_organizer_series s ON s.id=r.series_id WHERE r.id=?
          AND e.source_id=s.source_id AND e.column_id=s.column_id AND ${SNAPSHOT_KEY('e')}
          AND e.issue_no=r.issue_no AND (e.issue_year IS NULL OR e.issue_year=?)
          AND ${timingYear('e', cachedYear)}
          AND e.pick_text=r.pick_text AND e.numbers_json=r.numbers_json AND e.direction=s.direction
          AND ${ZONED_TIMESTAMP('e.captured_at')}
          AND julianday(e.captured_at)<julianday(?)) `;
        // Guard the article timestamps even when the article was missing at read time.
        const articleGuard = `EXISTS (SELECT 1 FROM article_organizer_series s WHERE s.id=r.series_id
          AND (SELECT a.id FROM articles a WHERE a.id=r.article_id AND a.source_id=s.source_id) IS ?
          AND (SELECT a.collected_at FROM articles a WHERE a.id=r.article_id AND a.source_id=s.source_id) IS ?
          AND (SELECT a.updated_at FROM articles a WHERE a.id=r.article_id AND a.source_id=s.source_id) IS ?
          AND (SELECT a.content_hash FROM articles a WHERE a.id=r.article_id AND a.source_id=s.source_id) IS ?)`;
        // Use the article guard in place of the pre-draw timing guard.
        const supplementalGuard = preDraw ? guard : guard.replace(timingGuard, articleGuard);
        const timingId = snapshotBefore ? row.timingSnapshotId : null;
        const capturedAt = snapshotBefore ? row.timingCapturedAt : null;
        const now = new Date().toISOString();
        updates.push({ id: row.id, kind: sourceUnverified ? 'provisional' : 'supplemental', statement: prepareScopedRecheck(db, [row.id], `${snapshotCte}INSERT INTO article_organizer_draw_checks
          (record_id,lottery_id,issue_year,issue_no,draw_scope,check_status,hit_count,expected_hit_count,collection_timing,
            source_unverified,record_updated_at,series_updated_at,draw_updated_at,article_id,article_collected_at,article_updated_at,article_content_hash,checked_at,
            evidence_valid,timing_snapshot_id,timing_captured_at)
          SELECT r.id,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,? FROM article_organizer_records r WHERE ${supplementalGuard} ${preDraw ? '' : 'AND NOT EXISTS (SELECT 1 FROM pre_draw_snapshots)'}
          ON CONFLICT(record_id) DO UPDATE SET lottery_id=excluded.lottery_id,issue_year=excluded.issue_year,issue_no=excluded.issue_no,
            draw_scope=excluded.draw_scope,check_status=excluded.check_status,hit_count=excluded.hit_count,
            expected_hit_count=excluded.expected_hit_count,collection_timing=excluded.collection_timing,source_unverified=excluded.source_unverified,
            record_updated_at=excluded.record_updated_at,series_updated_at=excluded.series_updated_at,
            draw_updated_at=excluded.draw_updated_at,article_id=excluded.article_id,article_collected_at=excluded.article_collected_at,
            article_updated_at=excluded.article_updated_at,article_content_hash=excluded.article_content_hash,checked_at=excluded.checked_at,
            evidence_valid=1,timing_snapshot_id=excluded.timing_snapshot_id,timing_captured_at=excluded.timing_captured_at
          RETURNING record_id`)

          .bind(...(preDraw ? [] : [row.id, row.resolvedYear, new Date(bounds.before).toISOString()]),
            LOTTERY_ID, row.resolvedYear, row.issueNo, result.drawScope, checkStatus, count, result.expectedHitCount,
            timing, Number(sourceUnverified), row.recordUpdatedAt, row.seriesUpdatedAt, row.drawUpdatedAt, row.articleId, row.articleCollectedAt,
            row.articleUpdatedAt, row.articleHash, now, timingId, capturedAt, ...guardParams,
            ...(preDraw ? timingParams : [row.articleId, row.articleCollectedAt, row.articleUpdatedAt, row.articleHash])) });
      }
    }
  }
  for (let offset = 0; offset < updates.length;) {
    // The proof and original result must commit in the same D1 transaction.
    let end = Math.min(offset + 50, updates.length);
    if (updates[end - 1].kind === 'proof') end--;
    const batch = updates.slice(offset, end);
    offset = end;
    const results = await inRecheckStep('writes', () => db.batch(batch.map((update) => update.statement)));
    for (const [index, result] of results.entries()) {
      if (!result.success) throw new Error('draw_reverification_update_failed');
      if (batch[index].kind === 'cleanup') continue;
      if (batch[index].kind === 'demote') { retry.add(batch[index].id); continue; }
      const changed = result.results?.length ?? 0;
      if (batch[index].kind === 'withdraw') {
        if (changed !== 1) { summary.concurrentChanges++; retry.add(batch[index].id); }
        continue;
      }
      if (batch[index].kind === 'proof') {
        if (changed !== 1 && !retry.has(batch[index].id)) {
          summary.concurrentChanges++; retry.add(batch[index].id);
        }
        continue;
      }
      if (changed === 1) {

        if (batch[index].kind === 'original') summary.updated++;
        else {
          summary.supplementalUpdated++;
          if (batch[index].kind === 'provisional') summary.provisionalUpdated++;
        }
      } else if (!retry.has(batch[index].id)) { summary.concurrentChanges++; retry.add(batch[index].id); }
    }
  }
  if (summary.recordBatch && ids !== undefined) {
    summary.recordBatch.retryIds = ids.filter((id) => retry.has(id));
    summary.recordBatch.processedIds = ids.filter((id) => seen.has(id) && !retry.has(id));
    summary.recordBatch.unresolvedIds = ids.filter((id) => unresolved.has(id));
    summary.recordBatch.missingIds = ids.filter((id) => !seen.has(id));
  }
  return summary;
}
