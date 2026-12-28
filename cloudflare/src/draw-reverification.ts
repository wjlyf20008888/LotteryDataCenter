import { LOTTERY_ID } from './domain';
import { parseDrawNumbersJson, toDrawRecord, verifyPrediction } from './lottery-verification';
import type { DrawScope, PredictionRecord, VerificationResult } from './lottery-verification-model';
import { canonicalGameplayName } from './article-organizer-rule-library';
import { prepareDrawYearContexts, recordIdsPredicate, type RecordRange } from './draw-year-context';
import { hasOrganizerClosureView, visibleOrganizerSeries } from './organizer-closure-visibility';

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
  drawId: number | null; drawDate: string | null; drawTime: string | null; drawSource: string | null; drawSourceVerified: number | null;
  drawNumbers: string | null; drawUpdatedAt: string | null;
  articleId: number | null; articleCollectedAt: string | null; articleUpdatedAt: string | null; articleHash: string | null;
  articleProven: number;
  timingSnapshotId: number | null; timingCapturedAt: string | null;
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
  const result = await db.prepare(`SELECT k.value AS id,${CORROBORATION_JSON('k.value')} AS evidence
    FROM json_each(?) k`).bind(JSON.stringify(ids)).all<{ id: number; evidence: string }>();
  return new Map((result.results ?? []).map((row) => [row.id, row.evidence]));
}

// Organizer issue_year and issue_key can be generated from archive_date.
// Neither proves the year of a historical block. Only an explicit year and
// issue number at the start of a source snapshot can establish the identity.
// Unary + keeps the correlated lookup on the narrow record_id index.
function snapshotHeaderYear(column: string): string {
  const firstLine = `replace(replace(replace(replace(trim(substr(${column},1,
    instr(${column} || char(10),char(10))-1)),' ',''),char(9),''),char(13),''),'　','')`;
  const tail = `ltrim(substr(${firstLine},CASE WHEN substr(${firstLine},6,1)='第' THEN 7 ELSE 6 END),'0')`;
  return `CASE WHEN substr(${firstLine},1,4) GLOB '[0-9][0-9][0-9][0-9]'
    AND substr(${firstLine},5,1)='年'
    AND CAST(substr(${firstLine},1,4) AS INTEGER) BETWEEN 2000 AND 2100
    AND instr(${tail},CAST(r.issue_no AS TEXT) || '期')=1
    THEN CAST(substr(${firstLine},1,4) AS INTEGER) END`;
}

// A dated draw-time line is evidence only for this exact issue. Match the
// complete calendar date to the indexed draw identity, never a year elsewhere
// in the fragment. Conflicting dated lines veto the resolution.
function snapshotDrawDateYear(column: string): string {
  const marker = `char(10) || CAST(r.issue_no AS TEXT) || '期开奖时间'`;
  const lines = `char(10) || replace(${column},char(13),'') || char(10)`;
  const expected = `CAST(v.issue_year AS TEXT) || '年' || CAST(substr(v.draw_date,6,2) AS INTEGER)
    || '月' || CAST(substr(v.draw_date,9,2) AS INTEGER)`;
  return `(SELECT CASE WHEN pos>0 AND substr(tail,1,4) GLOB '[0-9][0-9][0-9][0-9]'
      AND substr(tail,5,1)='年' THEN CASE WHEN instr(rest,marker)=0 AND EXISTS (
        SELECT 1 FROM draw_results v WHERE v.lottery_id='${LOTTERY_ID.replaceAll("'", "''")}'
          AND v.source_verified=1 AND v.issue_year=CAST(substr(tail,1,4) AS INTEGER) AND v.issue_no=r.issue_no
          AND substr(tail,1,length(${expected}))=${expected}
          AND substr(tail,length(${expected})+1,1) IN ('日',' ','　',char(9),char(10),'星','）',')','，',',')
      ) THEN CAST(substr(tail,1,4) AS INTEGER) ELSE -1 END END
    FROM (SELECT pos,marker,substr(lines,pos+length(marker)) AS tail,
      substr(lines,pos+length(marker)) AS rest FROM (
        SELECT ${lines} AS lines,${marker} AS marker,instr(${lines},${marker}) AS pos)))`;
}

const SNAPSHOT_YEAR = (alias: string, year: string) => `(${snapshotHeaderYear(`${alias}.body_fragment`)}=${year}
  OR ${snapshotHeaderYear(`${alias}.raw_title`)}=${year}
  OR ${snapshotDrawDateYear(`${alias}.body_fragment`)}=${year})`;

// Preserve the original snapshot keys when a legacy record receives its
// canonical year key. The alias is limited to the old numeric/epoch formats
// and snapshots must still belong to the same record, source, column and issue.
const SNAPSHOT_KEY = (alias: string) => `(+${alias}.issue_key=r.issue_key OR (
  r.issue_year IS NOT NULL AND r.issue_key=printf('%d-%d',r.issue_year,r.issue_no)
  AND (${alias}.issue_key=CAST(r.issue_no AS TEXT) OR
    (r.issue_epoch IS NOT NULL AND ${alias}.issue_key=printf('epoch-%d-%d',r.issue_epoch,r.issue_no)))))`;

// An article timestamp is evidence only when the matching source fragment is
// still present in that very article. An unrelated article ID is insufficient.
const ARTICLE_PROOF = `EXISTS (SELECT 1 FROM article_organizer_evidence_snapshots p
  JOIN article_organizer_series ps ON ps.id=r.series_id
  WHERE p.record_id=r.id AND p.source_id=ps.source_id AND p.column_id=ps.column_id
    AND ${SNAPSHOT_KEY('p')} AND p.issue_no=r.issue_no AND p.article_id=a.id
    AND p.pick_text=r.pick_text AND p.numbers_json=r.numbers_json AND p.direction=ps.direction
    AND length(p.body_fragment)>0 AND instr(a.body_text,p.body_fragment)>0
    AND (${SNAPSHOT_YEAR('p', 'r.resolved_year')} OR EXISTS (
      SELECT 1 FROM draw_year_contexts yc WHERE yc.record_id=r.id AND yc.token='ready' AND yc.sequence_dependencies IS NOT NULL AND yc.issue_year=r.resolved_year
        AND EXISTS (SELECT 1 FROM json_each(yc.snapshot_ids) WHERE value=p.id))))`;

const KEY_HAS_YEAR = `(substr(r.issue_key,1,4) GLOB '[0-9][0-9][0-9][0-9]'
  AND substr(r.issue_key,5,1) IN ('-',':')
  AND length(substr(r.issue_key,6)) BETWEEN 1 AND 4
  AND substr(r.issue_key,6) NOT GLOB '*[^0-9]*')`;

// Declared years can veto a conflicting source header, but cannot establish
// one. All matching snapshots participate in conflict detection, including
// snapshots whose picks differ from the current record.
const PROVEN_YEAR = `(SELECT CASE WHEN min(y)=max(y) AND min(y) BETWEEN 2000 AND 2100
    AND count(CASE WHEN kind<>2 AND y IS NOT NULL AND matches=1 THEN 1 END)>0
    AND (r.issue_year IS NULL OR r.issue_year=min(y))
    AND (NOT ${KEY_HAS_YEAR} OR (CAST(substr(r.issue_key,1,4) AS INTEGER)=min(y)
      AND CAST(substr(r.issue_key,6) AS INTEGER)=r.issue_no))
    THEN min(y) END
  FROM (SELECT CASE k.kind WHEN 0 THEN ${snapshotHeaderYear('e.body_fragment')}
      WHEN 1 THEN ${snapshotHeaderYear('e.raw_title')} WHEN 2 THEN e.issue_year
      WHEN 3 THEN ${snapshotDrawDateYear('e.body_fragment')}
      ELSE (SELECT yc.issue_year FROM draw_year_contexts yc WHERE yc.record_id=r.id AND yc.token='ready' AND yc.sequence_dependencies IS NOT NULL
        AND EXISTS (SELECT 1 FROM json_each(yc.snapshot_ids) WHERE value=e.id)) END AS y,
      k.kind, CASE WHEN e.pick_text=r.pick_text AND e.numbers_json=r.numbers_json AND e.direction=es.direction THEN 1 ELSE 0 END AS matches
    FROM article_organizer_evidence_snapshots e
    JOIN article_organizer_series es ON es.id=r.series_id
    CROSS JOIN (SELECT 0 AS kind UNION ALL SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4) k
    WHERE e.record_id=r.id AND e.source_id=es.source_id AND e.column_id=es.column_id
      AND ${SNAPSHOT_KEY('e')} AND e.issue_no=r.issue_no))`;

// SQLite also accepts timestamps without a timezone. Such values cannot
// establish whether a prediction was captured before the draw.
const ZONED_TIMESTAMP = (column: string) => `substr(${column},11,1)='T' AND
  (substr(${column},-1)='Z' OR (substr(${column},-6,1) IN ('+','-') AND substr(${column},-3,1)=':'))`;

// Match the source timestamp only when it belongs to this Beijing draw date.
// The date-only fallback is deliberately conservative.
const TRUSTED_TIME_SOURCE = (d: string) => `(${d}.source_ref='https://macaumarksix.com/api/macaujc2.com'
  OR ${d}.source_ref='https://history.macaumarksix.com/history/macaujc2/y/' || ${d}.issue_year)`;
const DRAW_CUTOFF = (d: string) => `(CASE WHEN ${d}.source_verified=1 AND ${TRUSTED_TIME_SOURCE(d)} AND ${ZONED_TIMESTAMP(`${d}.draw_time`)}
  AND CAST(substr(${d}.draw_time,12,2) AS INTEGER) BETWEEN 0 AND 23
  AND CAST(substr(${d}.draw_time,15,2) AS INTEGER) BETWEEN 0 AND 59
  AND CAST(substr(${d}.draw_time,18,2) AS INTEGER) BETWEEN 0 AND 59
  AND date(${d}.draw_time,'+8 hours')=${d}.draw_date AND julianday(${d}.draw_time) IS NOT NULL
  THEN julianday(${d}.draw_time) ELSE julianday(${d}.draw_date || 'T00:00:00+08:00') END)`;

function drawCutoff(drawDate: string, drawTime: string | null): number | undefined {
  const time = zonedTime(drawTime);
  if (time === undefined || new Date(time + 8 * 3_600_000).toISOString().slice(0, 10) !== drawDate) return undefined;
  return time;
}

function provenBeforeDraw(timestamp: string | null, drawDate: string, drawTime: string | null): boolean {
  // Without a reliable source time, use the start of the Beijing draw date.
  const time = zonedTime(timestamp);
  const cutoff = drawCutoff(drawDate, drawTime) ?? Date.parse(`${drawDate}T00:00:00+08:00`);
  return time !== undefined && Number.isFinite(cutoff) && time < cutoff;
}

function provenAfterDraw(timestamp: string | null, drawDate: string, drawTime: string | null): boolean {
  const time = zonedTime(timestamp);
  const cutoff = drawCutoff(drawDate, drawTime) ?? (Date.parse(`${drawDate}T00:00:00+08:00`) + 86_400_000);
  return time !== undefined && Number.isFinite(cutoff) && time >= cutoff;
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

const identityCollision = (year: string) => `EXISTS (SELECT 1 FROM article_organizer_records other
  WHERE other.series_id=r.series_id AND other.id<>r.id AND (
    other.issue_key=printf('%d-%d',${year},r.issue_no) OR
    (other.issue_no=r.issue_no AND (other.issue_year IS NULL OR other.issue_year=${year}))))`;

function recordRangeSql(range?: RecordRange): string {
  if (!range) return '';
  if (!Number.isSafeInteger(range.after) || !Number.isSafeInteger(range.through) || range.after < 0 || range.through < range.after)
    throw new Error('invalid_draw_record_range');
  return ` AND r.id>${range.after} AND r.id<=${range.through}${recordIdsPredicate(range)}`;
}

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
export async function backfillProvenDrawIdentities(db: Database, affectedIssues: readonly AffectedDrawIssue[], range?: RecordRange) {
  const issues = validateIssues(affectedIssues);
  const result = { updated: 0, collisions: 0, concurrentChanges: 0 };
  const rangeSql = recordRangeSql(range);
  const visible = visibleOrganizerSeries('s', await hasOrganizerClosureView(db));
  await prepareDrawYearContexts(db, issues, range, resolveDrawCorroboration);
  for (let offset = 0; offset < issues.length; offset += 100) {
    const keys = JSON.stringify(issues.slice(offset, offset + 100));
    const candidates = await db.prepare(`WITH candidates AS MATERIALIZED (
      SELECT r.*,${PROVEN_YEAR} AS resolved_year FROM article_organizer_records r
      WHERE r.issue_no IN (SELECT json_extract(value,'$.issueNo') FROM json_each(?)) ${rangeSql}
        AND r.mark='observed' AND (r.issue_year IS NULL OR r.issue_key<>printf('%d-%d',r.issue_year,r.issue_no)))
      SELECT r.id,r.series_id AS seriesId,r.issue_key AS issueKey,r.issue_no AS issueNo,r.issue_year AS issueYear,
        r.issue_epoch AS issueEpoch,r.resolved_year AS resolvedYear,r.numbers_json AS numbersJson,
        r.pick_text AS pickText,r.updated_at AS updatedAt,${identityCollision('r.resolved_year')} AS collision
      FROM candidates r JOIN article_organizer_series s ON s.id=r.series_id
      JOIN sources src ON src.id=s.source_id
      LEFT JOIN articles a ON a.id=r.article_id AND a.source_id=s.source_id
      JOIN draw_results d ON d.lottery_id=? AND d.issue_year=r.resolved_year AND d.issue_no=r.issue_no
      WHERE (r.resolved_year,r.issue_no) IN (SELECT json_extract(value,'$.issueYear'),json_extract(value,'$.issueNo') FROM json_each(?))
        AND COALESCE(a.lottery_id,src.lottery_id)=? AND s.recognition_status='recognized' AND ${visible}
        AND (r.issue_key=CAST(r.issue_no AS TEXT) OR r.issue_key=printf('%d-%d',r.resolved_year,r.issue_no)
          OR (r.issue_epoch IS NOT NULL AND r.issue_key=printf('epoch-%d-%d',r.issue_epoch,r.issue_no)))`)
      .bind(keys, LOTTERY_ID, keys, LOTTERY_ID).all<BackfillRow>();
    const statements: D1PreparedStatement[] = [];
    for (const row of candidates.results ?? []) {
      if (row.collision) { result.collisions++; continue; }
      statements.push(db.prepare(`UPDATE article_organizer_records AS r SET issue_year=?,issue_key=?,updated_at=?,
          verification_status='unverified',verified_hit_count=NULL
        WHERE r.id=? AND r.series_id=? AND r.issue_key=? AND r.issue_year IS ? AND r.issue_epoch IS ?
          AND r.issue_no=? AND r.mark='observed' AND r.numbers_json=? AND r.pick_text=? AND r.updated_at=?
          AND ${PROVEN_YEAR}=? AND NOT ${identityCollision('?')}
          AND EXISTS (SELECT 1 FROM article_organizer_series s JOIN sources src ON src.id=s.source_id
            LEFT JOIN articles a ON a.id=r.article_id AND a.source_id=s.source_id
            WHERE s.id=r.series_id AND s.recognition_status='recognized' AND COALESCE(a.lottery_id,src.lottery_id)=?)
          AND EXISTS (SELECT 1 FROM draw_results d WHERE d.lottery_id=? AND d.issue_year=? AND d.issue_no=?) RETURNING id`)
        .bind(row.resolvedYear, `${row.resolvedYear}-${row.issueNo}`, new Date().toISOString(),
          row.id, row.seriesId, row.issueKey, row.issueYear, row.issueEpoch, row.issueNo, row.numbersJson, row.pickText,
          row.updatedAt, row.resolvedYear, row.resolvedYear, row.resolvedYear, LOTTERY_ID, LOTTERY_ID, row.resolvedYear, row.issueNo));
    }
    for (let start = 0; start < statements.length; start += 50) {
      for (const write of await db.batch(statements.slice(start, start + 50))) {
        if (!write.success) throw new Error('draw_identity_backfill_failed');
        if (write.results?.length === 1) result.updated++;
        else result.concurrentChanges++;
      }
    }
  }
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
export async function reverifyAffectedDraws(db: Database, affectedIssues: readonly AffectedDrawIssue[],
  options: { skipIdentityBackfill?: boolean; recordRange?: RecordRange } = {}): Promise<DrawReverificationSummary> {
  const issues = validateIssues(affectedIssues);
  const rangeSql = recordRangeSql(options.recordRange);
  const summary: DrawReverificationSummary = {
    requestedIssues: issues.length, matchedRecords: 0, updated: 0, unchanged: 0, skipped: 0, concurrentChanges: 0,
    unresolvedLegacyRecords: 0, identityBackfilled: 0, identityCollisions: 0, unprovenTiming: 0, unverifiedDrawRecords: 0,
    corroboratedIssues: 0, conflictingCorroborationIssues: 0, unknownCorroborationIssues: 0,
    supplementalUpdated: 0, supplementalUnchanged: 0,
    provisionalUpdated: 0, provisionalUnchanged: 0,
  };
  if (!issues.length) return summary;
  const visible = visibleOrganizerSeries('s', await hasOrganizerClosureView(db));
  const backfill = options.skipIdentityBackfill ? { updated: 0, collisions: 0, concurrentChanges: 0 }
    : await backfillProvenDrawIdentities(db, issues, options.recordRange);
  summary.identityBackfilled = backfill.updated;
  summary.identityCollisions = backfill.collisions;
  summary.concurrentChanges = backfill.concurrentChanges;
  const byKey = new Map(issues.map((issue) => [`${issue.issueYear}:${issue.issueNo}`, issue]));
  const updates: Array<{ statement: D1PreparedStatement; kind: 'original' | 'supplemental' | 'provisional' | 'cleanup' }> = [];
  const seen = new Set<number>();
  const seenDraws = new Set<number>();
  // One JSON parameter per chunk avoids D1's bound parameter limit.
  for (let offset = 0; offset < issues.length; offset += 100) {
    const keys = issues.slice(offset, offset + 100);
    // Materialize the bounded issue candidates so the legacy-year aggregate
    // is evaluated once per record instead of being expanded at each join.
    const rows = await db.prepare(`WITH candidates AS MATERIALIZED (
      SELECT r.*,${PROVEN_YEAR} AS resolved_year FROM article_organizer_records r
      WHERE r.issue_no IN (SELECT json_extract(value,'$.issueNo') FROM json_each(?)) ${rangeSql})
      SELECT r.id,r.series_id AS seriesId,r.issue_key AS issueKey,r.issue_no AS issueNo,
      r.issue_year AS issueYear,r.issue_epoch AS issueEpoch,r.resolved_year AS resolvedYear,
      CASE WHEN r.resolved_year IS NOT NULL AND ${identityCollision('r.resolved_year')} THEN 1 ELSE 0 END AS identityCollision,
      r.mark,r.numbers_json AS numbersJson,
      r.pick_text AS pickText,r.source_label AS sourceLabel,r.evidence_json AS evidenceJson,r.verification_status AS verificationStatus,
      r.verified_hit_count AS verifiedHitCount,r.updated_at AS recordUpdatedAt,
      s.gameplay,s.sub_play AS subPlay,s.direction,s.normalized_title AS title,s.recognition_status AS recognitionStatus,s.updated_at AS seriesUpdatedAt,
      d.id AS drawId,d.draw_date AS drawDate,d.draw_time AS drawTime,d.source_ref AS drawSource,d.source_verified AS drawSourceVerified,
      d.numbers_json AS drawNumbers,d.updated_at AS drawUpdatedAt,
      a.id AS articleId,a.collected_at AS articleCollectedAt,a.updated_at AS articleUpdatedAt,a.content_hash AS articleHash,
      CASE WHEN a.id IS NOT NULL AND ${ARTICLE_PROOF} THEN 1 ELSE 0 END AS articleProven,
      e.id AS timingSnapshotId,e.captured_at AS timingCapturedAt,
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
      LEFT JOIN article_organizer_evidence_snapshots e ON e.id=(
        SELECT x.id FROM article_organizer_evidence_snapshots x WHERE x.record_id=r.id
          AND x.source_id=s.source_id AND x.column_id=s.column_id AND ${SNAPSHOT_KEY('x')}
          AND x.issue_no=r.issue_no AND (x.issue_year IS NULL OR x.issue_year=r.resolved_year)
          AND ${SNAPSHOT_YEAR('x', 'r.resolved_year')}
          AND x.pick_text=r.pick_text AND x.numbers_json=r.numbers_json AND x.direction=s.direction
          AND ${ZONED_TIMESTAMP('x.captured_at')}
          AND julianday(x.captured_at)<${DRAW_CUTOFF('d')}
        ORDER BY julianday(x.captured_at),x.id LIMIT 1)
      WHERE ${visible} AND (r.resolved_year IS NULL OR (r.resolved_year,r.issue_no) IN (
        SELECT json_extract(value,'$.issueYear'),json_extract(value,'$.issueNo') FROM json_each(?)))
        AND COALESCE(a.lottery_id,src.lottery_id)=?`)
      .bind(JSON.stringify(keys), LOTTERY_ID, JSON.stringify(keys), LOTTERY_ID).all<StoredRow>();
    const drawIds = [...new Set((rows.results ?? []).filter((row) => row.drawId !== null && row.drawSourceVerified !== 1)
      .map((row) => row.drawId!))];
    const evidenceById = await readCorroborations(db, drawIds);
    for (const row of rows.results ?? []) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      if (row.resolvedYear === null) { summary.unresolvedLegacyRecords++; continue; }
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
            updates.push({ kind: 'cleanup', statement: db.prepare(`DELETE FROM article_organizer_draw_checks
              WHERE record_id=? AND source_unverified=1 AND EXISTS (SELECT 1 FROM draw_results d
                WHERE d.id=? AND d.lottery_id=? AND d.issue_year=? AND d.issue_no=? AND d.source_verified IS ?
                  AND d.draw_date IS ? AND d.draw_time IS ? AND d.numbers_json IS ? AND d.updated_at IS ?
                  AND ${CORROBORATION_JSON('d.id')}=?)`)
              .bind(row.id, row.drawId, LOTTERY_ID, issue.issueYear, issue.issueNo, row.drawSourceVerified,
                row.drawDate, row.drawTime, row.drawNumbers, row.drawUpdatedAt, evidenceJson) });
          }
          summary.skipped++; continue;
        }
        if (row.drawSourceVerified !== 0 && corroboration !== 'corroborated') { summary.skipped++; continue; }
      }
      const result = evaluate(row, issue, corroboration === 'corroborated');
      if (!result) { summary.skipped++; continue; }
      const timeSource = row.drawSource === 'https://macaumarksix.com/api/macaujc2.com'
        || row.drawSource === `https://history.macaumarksix.com/history/macaujc2/y/${issue.issueYear}`;
      const trustedDrawTime = row.drawSourceVerified === 1 && timeSource ? row.drawTime : null;
      const snapshotBefore = row.timingSnapshotId !== null && provenBeforeDraw(row.timingCapturedAt, row.drawDate!, trustedDrawTime);
      const articleBefore = row.articleProven === 1 && row.articleId !== null && provenBeforeDraw(row.articleCollectedAt, row.drawDate!, trustedDrawTime)
        && provenBeforeDraw(row.articleUpdatedAt, row.drawDate!, trustedDrawTime);
      const count = result.hitCount ?? null;
      const preDraw = snapshotBefore || articleBefore;
      const sourceUnverified = row.drawSourceVerified !== 1;
      const timing = preDraw ? 'pre_draw' : row.articleProven === 1 && provenAfterDraw(row.articleCollectedAt, row.drawDate!, trustedDrawTime) ? 'post_draw' : 'unknown';
      const checkStatus = sourceUnverified ? (result.checkStatus === 'verified_hit' ? 'provisional_hit' : 'provisional_miss') : result.checkStatus;
      if (!preDraw) summary.unprovenTiming++;
      const checkCurrent = row.checkRecordId !== null && row.checkRecordUpdatedAt === row.recordUpdatedAt
        && row.checkSeriesUpdatedAt === row.seriesUpdatedAt && row.checkDrawUpdatedAt === row.drawUpdatedAt
        && row.checkArticleId === row.articleId && row.checkArticleCollectedAt === row.articleCollectedAt
        && row.checkArticleUpdatedAt === row.articleUpdatedAt && row.checkArticleHash === row.articleHash;
      if ((sourceUnverified || !preDraw) && checkCurrent && row.checkSourceUnverified === Number(sourceUnverified)
        && row.checkStatus === checkStatus && row.checkHitCount === count
        && row.checkExpectedHitCount === result.expectedHitCount && row.checkScope === result.drawScope && row.checkTiming === timing) {
        summary.supplementalUnchanged++;
        if (sourceUnverified) summary.provisionalUnchanged++;
        continue;
      }
      const writeOriginal = preDraw && !sourceUnverified;
      const originalUnchanged = writeOriginal && row.verificationStatus === result.checkStatus && row.verifiedHitCount === count;
      if (originalUnchanged && row.checkRecordId === null) { summary.unchanged++; continue; }
      const timingGuard = snapshotBefore
        ? `EXISTS (SELECT 1 FROM article_organizer_evidence_snapshots e JOIN article_organizer_series s ON s.id=r.series_id
            WHERE e.id=? AND e.record_id=r.id AND e.source_id=s.source_id AND e.column_id=s.column_id
              AND ${SNAPSHOT_KEY('e')} AND e.issue_no=r.issue_no AND (e.issue_year IS NULL OR e.issue_year=?)
              AND ${SNAPSHOT_YEAR('e', '?')}
              AND e.pick_text=r.pick_text AND e.numbers_json=r.numbers_json AND e.direction=s.direction AND e.captured_at=?)`
        : `EXISTS (SELECT 1 FROM articles a JOIN article_organizer_series s ON s.id=r.series_id AND s.source_id=a.source_id
            WHERE a.id=r.article_id AND a.id=? AND a.collected_at IS ? AND a.updated_at IS ? AND a.content_hash IS ?
              AND ${ARTICLE_PROOF.replaceAll('r.resolved_year', '?')})`;
      const timingParams = snapshotBefore
        ? [row.timingSnapshotId, row.resolvedYear, row.resolvedYear, row.resolvedYear, row.resolvedYear, row.timingCapturedAt]
        : [row.articleId, row.articleCollectedAt, row.articleUpdatedAt, row.articleHash, row.resolvedYear, row.resolvedYear, row.resolvedYear, row.resolvedYear];
      const guard = `r.id=? AND r.series_id=? AND r.issue_key=? AND r.issue_no=? AND r.issue_year IS ? AND r.issue_epoch IS ?
          AND r.mark=? AND r.numbers_json=? AND r.source_label=? AND r.evidence_json=? AND r.pick_text=? AND r.article_id IS ?
          AND r.verification_status=? AND r.verified_hit_count IS ? AND r.updated_at=?
          AND ${PROVEN_YEAR}=?
          AND NOT ${identityCollision('?')}
          AND EXISTS (SELECT 1 FROM article_organizer_series s WHERE s.id=r.series_id
            AND s.gameplay=? AND s.sub_play=? AND s.direction=? AND s.normalized_title=? AND s.recognition_status=? AND s.updated_at=?
            AND COALESCE((SELECT a.lottery_id FROM articles a WHERE a.id=r.article_id),
              (SELECT src.lottery_id FROM sources src WHERE src.id=s.source_id))=?)
          AND EXISTS (SELECT 1 FROM draw_results d WHERE d.lottery_id=? AND d.issue_year=? AND d.issue_no=? AND d.source_verified IS ?
            AND d.draw_date IS ? AND d.draw_time IS ? AND d.numbers_json IS ? AND d.source_ref IS ? AND d.updated_at IS ?
            ${sourceUnverified ? `AND ${CORROBORATION_JSON('d.id')}=?` : ''})
          AND ${timingGuard}`;
      const guardParams = [row.id, row.seriesId, row.issueKey, row.issueNo, row.issueYear,
          row.issueEpoch, row.mark, row.numbersJson, row.sourceLabel, row.evidenceJson, row.pickText, row.articleId,
          row.verificationStatus, row.verifiedHitCount, row.recordUpdatedAt, row.resolvedYear, row.resolvedYear, row.resolvedYear,
          row.gameplay, row.subPlay, row.direction, row.title,
          row.recognitionStatus, row.seriesUpdatedAt, LOTTERY_ID, LOTTERY_ID, row.resolvedYear, row.issueNo, row.drawSourceVerified,
          row.drawDate, row.drawTime, row.drawNumbers, row.drawSource, row.drawUpdatedAt, ...(sourceUnverified ? [evidenceJson] : [])];
      if (writeOriginal) {
        if (originalUnchanged) {
          summary.unchanged++;
          // A newly proven pre-draw record supersedes its derived display result.
          updates.push({ kind: 'cleanup', statement: db.prepare(`DELETE FROM article_organizer_draw_checks WHERE record_id=?
            AND EXISTS (SELECT 1 FROM article_organizer_records r WHERE ${guard})`)
            .bind(row.id, ...guardParams, ...timingParams) });
        } else {
          updates.push({ kind: 'original', statement: db.prepare(`UPDATE article_organizer_records AS r
            SET verification_status=?,verified_hit_count=?,updated_at=? WHERE ${guard} RETURNING id`)
            .bind(result.checkStatus, count, new Date().toISOString(), ...guardParams, ...timingParams) });
        }
      } else {
        // Prevent a newly captured pre-draw snapshot from racing this write.
        const noPreSnapshot = `NOT EXISTS (SELECT 1 FROM article_organizer_evidence_snapshots e
          JOIN article_organizer_series s ON s.id=r.series_id WHERE e.record_id=r.id
          AND e.source_id=s.source_id AND e.column_id=s.column_id AND ${SNAPSHOT_KEY('e')}
          AND e.issue_no=r.issue_no AND (e.issue_year IS NULL OR e.issue_year=?)
          AND ${SNAPSHOT_YEAR('e', '?')}
          AND e.pick_text=r.pick_text AND e.numbers_json=r.numbers_json AND e.direction=s.direction
          AND ${ZONED_TIMESTAMP('e.captured_at')}
          AND julianday(e.captured_at)<julianday(?))`;
        // Guard the article timestamps even when the article was missing at read time.
        const articleGuard = `EXISTS (SELECT 1 FROM article_organizer_series s WHERE s.id=r.series_id
          AND (SELECT a.id FROM articles a WHERE a.id=r.article_id AND a.source_id=s.source_id) IS ?
          AND (SELECT a.collected_at FROM articles a WHERE a.id=r.article_id AND a.source_id=s.source_id) IS ?
          AND (SELECT a.updated_at FROM articles a WHERE a.id=r.article_id AND a.source_id=s.source_id) IS ?
          AND (SELECT a.content_hash FROM articles a WHERE a.id=r.article_id AND a.source_id=s.source_id) IS ?)`;
        // Use the article guard in place of the pre-draw timing guard.
        const supplementalGuard = preDraw ? guard : guard.replace(timingGuard, articleGuard);
        const now = new Date().toISOString();
        updates.push({ kind: sourceUnverified ? 'provisional' : 'supplemental', statement: db.prepare(`INSERT INTO article_organizer_draw_checks
          (record_id,lottery_id,issue_year,issue_no,draw_scope,check_status,hit_count,expected_hit_count,collection_timing,
            source_unverified,record_updated_at,series_updated_at,draw_updated_at,article_id,article_collected_at,article_updated_at,article_content_hash,checked_at)
          SELECT r.id,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,? FROM article_organizer_records r WHERE ${supplementalGuard} ${preDraw ? '' : `AND ${noPreSnapshot}`}
          ON CONFLICT(record_id) DO UPDATE SET lottery_id=excluded.lottery_id,issue_year=excluded.issue_year,issue_no=excluded.issue_no,
            draw_scope=excluded.draw_scope,check_status=excluded.check_status,hit_count=excluded.hit_count,
            expected_hit_count=excluded.expected_hit_count,collection_timing=excluded.collection_timing,source_unverified=excluded.source_unverified,
            record_updated_at=excluded.record_updated_at,series_updated_at=excluded.series_updated_at,
            draw_updated_at=excluded.draw_updated_at,article_id=excluded.article_id,article_collected_at=excluded.article_collected_at,
            article_updated_at=excluded.article_updated_at,article_content_hash=excluded.article_content_hash,checked_at=excluded.checked_at RETURNING record_id`)
          .bind(LOTTERY_ID, row.resolvedYear, row.issueNo, result.drawScope, checkStatus, count, result.expectedHitCount,
            timing, Number(sourceUnverified), row.recordUpdatedAt, row.seriesUpdatedAt, row.drawUpdatedAt, row.articleId, row.articleCollectedAt,
            row.articleUpdatedAt, row.articleHash, now, ...guardParams,
            ...(preDraw ? timingParams : [row.articleId, row.articleCollectedAt, row.articleUpdatedAt, row.articleHash,
              row.resolvedYear, row.resolvedYear, row.resolvedYear, row.resolvedYear,
              new Date(drawCutoff(row.drawDate!, trustedDrawTime) ?? Date.parse(`${row.drawDate}T00:00:00+08:00`)).toISOString()])) });
      }
    }
  }
  for (let offset = 0; offset < updates.length; offset += 50) {
    const batch = updates.slice(offset, offset + 50);
    const results = await db.batch(batch.map((update) => update.statement));
    for (const [index, result] of results.entries()) {
      if (!result.success) throw new Error('draw_reverification_update_failed');
      if (batch[index].kind === 'cleanup') continue;
      if (result.results?.length === 1) {
        if (batch[index].kind === 'original') summary.updated++;
        else {
          summary.supplementalUpdated++;
          if (batch[index].kind === 'provisional') summary.provisionalUpdated++;
        }
      } else summary.concurrentChanges++;
    }
  }
  return summary;
}
