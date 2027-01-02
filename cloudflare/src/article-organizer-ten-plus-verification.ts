import { deriveArchiveDirection } from './organizer-archive-direction';
import { extractTenPlusPredictionParts, predictionLineScore } from './organizer-prediction-parts';
export { extractTenPlusPredictionParts } from './organizer-prediction-parts';
import { classifyOrganizerPrediction, readOrganizerVerificationContext, type OrganizerRule, type OrganizerRulePeriod } from './article-organizer';
import { LOTTERY_ID, nowIso } from './domain';
import { toDrawRecord, verifyPrediction } from './lottery-verification';
import type { PredictionRecord } from './lottery-verification-model';
import { resolveVerificationPlayDetailed, type VerificationPlayInput, type VerificationPlayResolution } from './lottery-verification-rules';
import type { NumberAttributeRow } from './article-organizer-rule-library';
import { encodeTenPlusVerificationStatus, parseTenPlusVerificationStatus } from './ten-plus-verification-state';
import { extractFullTenPlusRecords } from './full-ten-plus-extractor';

type Db = Pick<D1Database, 'prepare' | 'batch'>;
type Row = Record<string, unknown>;

interface ArchiveRow {
  id: number;
  articleId: number | null;
  currentIssueNo: number;
  currentIssueKey: string | null;
  currentIssueYear: number | null;
  title: string;
  sourceLabel: string;
  gameplay: string;
  subPlay: string;
  direction: string;
  currentPredictionText: string;
  recordsJson: string;
  bodyText: string;
  archiveDate: string | null;
  collectedAt: string | null;
  drawYear: number | null;
  drawDate: string | null;
  drawTime: string | null;
  drawNumbers: string | null;
  sourceVerified: number | null;
  oldStatus: string | null;
}

export interface TenPlusVerificationSummary {
  issueNo: number;
  issueYear?: number;
  available: boolean;
  scanned: number;
  checked: number;
  hits: number;
  misses: number;
  provisional: number;
  pending: number;
  unchanged: number;
  updated: number;
}

function safeString(value: unknown): string { return value == null ? '' : String(value); }

export interface TenPlusIssueIdentity {
  issueNo: number;
  issueYear?: number;
  issueKey?: string;
  archiveDate?: string;
}

function issueYearFromKey(value: string | null | undefined): number | undefined {
  const match = value?.trim().match(/^(20\d{2})(?:-|:)(\d{1,4})$/u);
  return match ? Number(match[1]) : undefined;
}

function normalizeIssueIdentity(input: number | TenPlusIssueIdentity, issueNo?: number): TenPlusIssueIdentity {
  if (typeof input === 'object' && input !== null) return { ...input };
  // Preserve the deployed two-argument contract. The three-argument form is
  // year-first so a caller can explicitly request (2026, 365).
  return issueNo == null ? { issueNo: input } : { issueYear: input, issueNo };
}

function validateIssueIdentity(identity: TenPlusIssueIdentity): TenPlusIssueIdentity {
  if (!Number.isSafeInteger(identity.issueNo) || identity.issueNo < 1 || identity.issueNo > 9999) throw new Error('ten_plus_issue_invalid');
  if (identity.issueYear != null && (!Number.isSafeInteger(identity.issueYear) || identity.issueYear < 1900 || identity.issueYear > 2200)) throw new Error('ten_plus_year_invalid');
  const keyYear = issueYearFromKey(identity.issueKey);
  const keyIssue = identity.issueKey?.trim().match(/^20\d{2}(?:-|:)(\d{1,4})$/u)?.[1];
  if (keyYear != null && Number(keyIssue) !== identity.issueNo) throw new Error('ten_plus_issue_key_mismatch');
  if (keyYear != null && identity.issueYear != null && keyYear !== identity.issueYear) throw new Error('ten_plus_year_key_mismatch');
  const year = identity.issueYear ?? keyYear;
  if (identity.archiveDate !== undefined) {
    const date = /^\d{4}-\d{2}-\d{2}$/u.test(identity.archiveDate) ? new Date(`${identity.archiveDate}T00:00:00Z`) : null;
    if (!date || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== identity.archiveDate
      || year == null || Number(identity.archiveDate.slice(0, 4)) !== year) throw new Error('ten_plus_archive_date_invalid');
  }
  return { ...identity, issueYear: year, issueKey: identity.issueKey?.trim() || (year == null ? undefined : `${year}-${identity.issueNo}`) };
}

/**
 * The ten-plus archive stores the original current-prediction line so the
 * evidence remains readable.  Verification needs the value after the last
 * colon, not the whole line (for example, "...杀 : 【4头】开 ?? 准").
 * Keep the original label separate so explicit scope words such as 特码 or
 * 平码 remain available to the shared verification policy.
 */
function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string') return fallback;
  try { return JSON.parse(value) as T; } catch { return fallback; }
}

function instant(value: string | null): number | undefined {
  if (!value || !/T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/u.test(value)) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function timingFor(collectedAt: string | null, archiveDate: string | null, drawDate: string, drawTime: string | null): 'pre_draw' | 'post_draw' | 'unknown' {
  const capturedInstant = instant(collectedAt);
  const drawInstant = instant(drawTime);
  if (capturedInstant !== undefined && drawInstant !== undefined) {
    if (capturedInstant < drawInstant) return 'pre_draw';
    if (capturedInstant > drawInstant) return 'post_draw';
    return 'unknown';
  }
  const capturedDate = (collectedAt || archiveDate || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(capturedDate)) return 'unknown';
  if (capturedDate < drawDate) return 'pre_draw';
  if (capturedDate > drawDate) return 'post_draw';
  // A date-only timestamp cannot prove whether the article preceded the draw.
  return 'unknown';
}

interface ArchivedCurrentRecord {
  issueNo?: unknown;
  issueYear?: unknown;
  isCurrentPrediction?: unknown;
  text?: unknown;
  bodyText?: unknown;
}

function selectedArchivedCurrentRecord(row: ArchiveRow): ArchivedCurrentRecord | undefined {
  const records = parseJson<ArchivedCurrentRecord[]>(row.recordsJson, []);
  // A true flag from a different issue is not current-issue evidence. A
  // different explicit annual identity is also ineligible for fallback.
  const selected = records.filter(record => Number(record.issueNo) === row.currentIssueNo
    && (record.issueYear == null || row.currentIssueYear == null || Number(record.issueYear) === row.currentIssueYear));
  const marked = selected.filter(record => Boolean(record.isCurrentPrediction));
  return marked.length === 1 ? marked[0] : marked.length === 0 && selected.length === 1 ? selected[0] : undefined;
}
function archiveRecordText(row: ArchiveRow): string {
  // Older archive rows sometimes copied the article title into
  // current_prediction_text. The original body is authoritative for this
  // issue-specific pass, so prefer its selected current block whenever it is
  // available.
  const bodyCurrent = articleCurrentPrediction(row);
  if (bodyCurrent) return bodyCurrent;
  const current = selectedArchivedCurrentRecord(row);
  const archived = row.currentPredictionText.trim() || safeString(current?.text ?? current?.bodyText).trim();
  return isInternalArchiveText(archived) ? '' : archived;
}

function isInternalArchiveText(value: string): boolean {
  const text = value.trim();
  return /^(?:待识别|待核|待核验|未知玩法)(?:\s*[：:，,、]|$)/u.test(text);
}

function usableVerificationEvidence(value: string): boolean {
  const text = value.trim();
  return Boolean(text) && !isInternalArchiveText(text);
}

function joinVerificationEvidence(values: readonly string[]): string {
  return values.map(value => value.trim()).filter(usableVerificationEvidence).join(' / ');
}

function currentPredictionTextForPersistence(row: ArchiveRow, bodyCurrent: string): string {
  if (bodyCurrent.trim()) return extractPredictionSourceLine(bodyCurrent);
  const current = selectedArchivedCurrentRecord(row);
  const archived = row.currentPredictionText.trim() || safeString(current?.text ?? current?.bodyText).trim();
  return isInternalArchiveText(archived) ? '' : archived;
}

function extractPredictionSourceLine(value: string): string {
  const lines = value.split(/[\n；;]/u).map((item) => item.trim()).filter(Boolean);
  if (!lines.length) return '';
  return lines
    .map((text, index) => ({ text, index }))
    .sort((left, right) => predictionLineScore(right.text, right.index) - predictionLineScore(left.text, left.index))[0]?.text ?? '';
}

function stripArchivedGameplayPrefix(value: string, gameplay: string, subPlay: string): string {
  let result = value.trim();
  if (gameplay === '生肖' || /肖/u.test(subPlay)) {
    result = result.replace(/^(?:[一二三四五六七八九十两\d]+)?肖\s*[：:，,、]?\s*/u, '');
  }
  return result.replace(/^(?:正选|正選|推荐|推薦|预测|預測|平码|平碼|特码|特碼|平特|波色|单双|單雙|大小|合数|合數|半波|半半波|家禽野兽|家禽野獸|杀肖|殺肖|杀尾|殺尾|杀头|殺頭|杀码|殺碼|不中|不出|绝杀|絶殺)\s*[：:，,、]?\s*/u, '').trim();
}

function archivePrediction(row: ArchiveRow): { label: string; pickText: string } {
  const text = archiveRecordText(row);
  const extracted = extractTenPlusPredictionParts(text);
  const label = extracted.label || row.subPlay || row.gameplay;
  return { label, pickText: stripArchivedGameplayPrefix(extracted.pickText || text, row.gameplay, row.subPlay) };
}

/** Read the selected issue block from the original ten-plus article. The
 * archive fields are a compact projection and may have an empty number list;
 * the article body is the authoritative fallback for this verification pass. */
function explicitYearFromRecord(recordText: string): number | undefined {
  const match = recordText.trim().match(/^\s*(20\d{2})\s*年\s*(?:第\s*)?\d{1,4}\s*期/u);
  return match ? Number(match[1]) : undefined;
}

const ISSUE_HEADER_FOR_SELECTION = /^\s*(?:(20\d{2})\s*年\s*)?(?:第\s*)?(\d{1,4})\s*期(?:\s*[：:、,，|｜\-—]?\s*(.*))?\s*$/u;

function selectExplicitYearIssueBlock(bodyText: string, issueNo: number, issueYear: number): string | undefined {
  const lines = bodyText.replace(/\r\n?/gu, '\n').split('\n').map(line => line.trim()).filter(Boolean);
  const issueYears = new Set<number>();
  let start = -1;
  for (let index = 0; index < lines.length; index++) {
    const match = lines[index].match(ISSUE_HEADER_FOR_SELECTION);
    if (!match || Number(match[2]) !== issueNo) continue;
    if (match[1]) issueYears.add(Number(match[1]));
    if (match[1] && Number(match[1]) === issueYear) start = index;
  }
  if (start < 0) return issueYears.size ? '' : undefined;
  const selected: string[] = [lines[start]];
  for (let index = start + 1; index < lines.length; index++) {
    if (ISSUE_HEADER_FOR_SELECTION.test(lines[index])) break;
    selected.push(lines[index]);
  }
  return selected.join('\n');
}

export function extractTenPlusCurrentPrediction(bodyText: string, issueNo: number, issueYear?: number, title = ''): string {
  if (!bodyText.trim()) return '';
  const selectedBody = issueYear == null ? undefined : selectExplicitYearIssueBlock(bodyText, issueNo, issueYear);
  if (selectedBody === '') return '';
  const extracted = extractFullTenPlusRecords({ issueNo, title, bodyText: selectedBody ?? bodyText });
  const candidates = extracted.records.filter(record => record.issueNo === issueNo && record.mark === 'prediction');
  const current = issueYear == null
    ? candidates[0]
    : candidates.find(record => explicitYearFromRecord(record.rawText) === issueYear);
  if (current) return current.bodyText.trim();
  // A source may omit the year in every article heading. It is safe to use an
  // unyear-tagged block only when the target issue has a single candidate;
  // never fall back to a different explicit annual block.
  if (issueYear != null && candidates.length === 1 && explicitYearFromRecord(candidates[0].rawText) == null) return candidates[0].bodyText.trim();
  if (issueYear == null && candidates.length === 1) return candidates[0].bodyText.trim();
  // Some archived rows contain only the already-selected current block rather
  // than issue headers. Do not mistake a multi-issue body without the target
  // block for the current prediction.
  return extracted.records.length === 0 && !bodyText.replace(/\r\n?/gu, '\n').split('\n').some(line => ISSUE_HEADER_FOR_SELECTION.test(line))
    ? bodyText.trim() : '';
}

function articleCurrentPrediction(row: ArchiveRow, issueYear?: number): string {
  const bodyText = row.bodyText.trim();
  if (!bodyText) return '';
  return extractTenPlusCurrentPrediction(bodyText, row.currentIssueNo, issueYear ?? row.currentIssueYear ?? undefined, row.title);
}

interface VerificationContext {
  rules: OrganizerRule[];
  attributes: NumberAttributeRow[];
  recorded: boolean;
}

/**
 * Keep the ten-plus entry point explicit while delegating scope policy to the
 * shared resolver. Ordinary registered plays use the global default seventh
 * scope; unknown, conflicting, combination, and source-required plays remain
 * pending. The issue number is intentionally not a policy switch.
 */
export function resolveTenPlusVerificationPlay(issueNo: number, input: VerificationPlayInput): VerificationPlayResolution {
  void issueNo;
  return resolveVerificationPlayDetailed(input);
}

async function readVerificationContext(db: Db, period: OrganizerRulePeriod): Promise<VerificationContext> {
  const context = await readOrganizerVerificationContext({ DB: db as D1Database }, period, { requireRecordedPeriod: true });
  const recorded = context.rulePeriod?.source === 'recorded' && context.activeYear === context.rulePeriod.ruleYear;
  // The recorded rule year is not necessarily the draw's calendar year.
  return { rules: recorded ? context.rules : [], attributes: recorded ? context.numberAttributes : [], recorded };
}

/**
 * Verify only the current prediction belonging to one ten-plus archive node.
 * The article's other historical records remain qualification evidence and are
 * deliberately not turned into verification jobs.
 */
export async function verifyTenPlusArchiveForIssue(db: Db, issueOrYear: number | TenPlusIssueIdentity, issueNo?: number): Promise<TenPlusVerificationSummary> {
  const identity = validateIssueIdentity(normalizeIssueIdentity(issueOrYear, issueNo));
  const targetIssueNo = identity.issueNo;
  const targetYear = identity.issueYear;
  const summary: TenPlusVerificationSummary = { issueNo: targetIssueNo, issueYear: targetYear, available: true, scanned: 0, checked: 0, hits: 0, misses: 0, provisional: 0, pending: 0, unchanged: 0, updated: 0 };
  try {
    const archiveYear = `CASE WHEN substr(ar.current_issue_key,1,4) GLOB '[12][0-9][0-9][0-9]' AND substr(ar.current_issue_key,5,1) IN ('-', ':') THEN CAST(substr(ar.current_issue_key,1,4) AS INTEGER)
      ELSE CAST(substr(COALESCE(NULLIF(ar.archive_date,''),date(a.collected_at,'+8 hours'),''),1,4) AS INTEGER) END`;
    const drawJoin = targetYear == null ? `AND d.issue_year=${archiveYear}` : 'AND d.issue_year=?';
    const archiveWhere = (targetYear == null ? 'WHERE ar.current_issue_no=?' : `WHERE ar.current_issue_no=? AND ${archiveYear}=?`)
      + (identity.archiveDate ? ' AND ar.archive_date=?' : '');
    const query = `SELECT ar.id,ar.article_id AS articleId,ar.current_issue_no AS currentIssueNo,ar.current_issue_key AS currentIssueKey,${archiveYear} AS currentIssueYear,ar.title,ar.source_name AS sourceName,
      ar.gameplay,ar.sub_play AS subPlay,ar.direction,ar.current_prediction_text AS currentPredictionText,
      ar.records_json AS recordsJson,ar.archive_date AS archiveDate,ar.verification_status AS oldStatus,
      a.collected_at AS collectedAt,a.body_text AS bodyText,
      d.issue_year AS drawYear,d.draw_date AS drawDate,d.draw_time AS drawTime,d.numbers_json AS drawNumbers,
      d.source_verified AS sourceVerified
      FROM article_organizer_ten_plus_archive ar
      LEFT JOIN articles a ON a.id=ar.article_id
      LEFT JOIN draw_results d ON d.lottery_id=?
        AND d.issue_no=ar.current_issue_no
        ${drawJoin}
      ${archiveWhere} ORDER BY ar.id`;
    const binds: Array<string | number> = targetYear == null ? [LOTTERY_ID, targetIssueNo] : [LOTTERY_ID, targetYear, targetIssueNo, targetYear];
    if (identity.archiveDate) binds.push(identity.archiveDate);
    const archiveResult = await db.prepare(query).bind(...binds).all<Row>();
    const rows: ArchiveRow[] = (archiveResult.results ?? []).map((row) => ({
      id: Number(row.id), articleId: row.articleId == null ? null : Number(row.articleId), currentIssueNo: Number(row.currentIssueNo ?? targetIssueNo),
      currentIssueKey: row.currentIssueKey == null ? null : String(row.currentIssueKey),
      currentIssueYear: row.currentIssueYear == null ? null : Number(row.currentIssueYear), title: safeString(row.title),
      sourceLabel: safeString(row.sourceName), gameplay: safeString(row.gameplay), subPlay: safeString(row.subPlay),
      direction: safeString(row.direction), currentPredictionText: safeString(row.currentPredictionText), recordsJson: safeString(row.recordsJson),
      bodyText: safeString(row.bodyText),
      archiveDate: row.archiveDate == null ? null : String(row.archiveDate), collectedAt: row.collectedAt == null ? null : String(row.collectedAt),
      drawYear: row.drawYear == null ? null : Number(row.drawYear), drawDate: row.drawDate == null ? null : String(row.drawDate),
      drawTime: row.drawTime == null ? null : String(row.drawTime), drawNumbers: row.drawNumbers == null ? null : String(row.drawNumbers),
      sourceVerified: row.sourceVerified == null ? null : Number(row.sourceVerified), oldStatus: row.oldStatus == null ? null : String(row.oldStatus),
    }));
    summary.scanned = rows.length;
    if (!rows.length) return summary;

    // Reuse one immutable rule binding per draw period, never one per article.
    const contexts = new Map<string, VerificationContext>();
    const contextFor = async (row: ArchiveRow): Promise<VerificationContext | undefined> => {
      if (!row.drawYear || !row.drawDate || !row.drawNumbers || row.currentIssueNo !== targetIssueNo
        || (targetYear != null && row.drawYear !== targetYear)
        || (row.currentIssueYear != null && row.currentIssueYear !== row.drawYear)) return undefined;
      const key = `${row.drawYear}:${row.currentIssueNo}:${row.drawDate}`;
      let context = contexts.get(key);
      if (!context) {
        context = await readVerificationContext(db, { issueYear: row.drawYear, issueNo: row.currentIssueNo, effectiveDate: row.drawDate });
        contexts.set(key, context);
      }
      return context;
    };
    const writes: D1PreparedStatement[] = [];
    const now = nowIso();
    for (const row of rows) {
      let status: string;
      let timing: 'pre_draw' | 'post_draw' | 'unknown' = 'unknown';
      let reason = '';
      const bodyCurrent = articleCurrentPrediction(row, targetYear);
      const archived = archivePrediction(row);
      let gameplay = row.gameplay;
      let subPlay = row.subPlay;
      let direction = row.direction;
      let pickText = archived.pickText;
      // Archive rows sometimes store a compact label such as “平特” while
      // the article title carries the actual scope (“平特一尾/平特一肖”).
      // Keep both as auditable evidence; using only the compact label made
      // otherwise parseable current predictions fail with missing_scope.
      let classificationLabel = [archived.label, row.sourceLabel, row.subPlay, row.gameplay]
        .find(usableVerificationEvidence) ?? '';
      let ruleSourceLabel = joinVerificationEvidence([classificationLabel, row.title, row.sourceLabel, row.subPlay, row.gameplay]);
      let classificationReason = '';
      const context = await contextFor(row);
      const attributes = context?.attributes ?? [];
      const rules = context?.rules ?? [];
      const reviewed = deriveArchiveDirection({ ...row, currentPredictionText: row.currentPredictionText || bodyCurrent }, rules, attributes);
      if (reviewed?.reviewedTemplate) {
        classificationLabel = reviewed.label;
        ruleSourceLabel = reviewed.label;
        pickText = reviewed.pickText;
      }
      let classification = classifyOrganizerPrediction(pickText, classificationLabel, row.title, rules, attributes);
      let predictionNumbers = classification.numbers.map(Number).filter((value) => Number.isInteger(value) && value >= 1 && value <= 49);
      if (!predictionNumbers.length && !reviewed?.reviewedTemplate) {
        const bodyPrediction = articleCurrentPrediction(row, targetYear);
        if (bodyPrediction) {
          const bodyExtracted = extractTenPlusPredictionParts(bodyPrediction);
          const bodyLabel = bodyExtracted.label || classificationLabel;
          const bodyPickText = stripArchivedGameplayPrefix(bodyExtracted.pickText || bodyPrediction, row.gameplay, row.subPlay);
          pickText = bodyPickText;
          classificationLabel = [bodyLabel, row.sourceLabel, row.subPlay, row.gameplay]
            .find(usableVerificationEvidence) ?? '';
          ruleSourceLabel = joinVerificationEvidence([classificationLabel, row.title, row.sourceLabel, row.subPlay, row.gameplay]);
          classification = classifyOrganizerPrediction(pickText, classificationLabel, row.title, rules, attributes);
          predictionNumbers = classification.numbers.map(Number).filter((value) => Number.isInteger(value) && value >= 1 && value <= 49);
        }
      }
      gameplay = classification.gameplay || gameplay;
      subPlay = classification.subPlay || subPlay;
      if (reviewed) direction = reviewed.direction;
      else if (classification.direction === '排除' || classification.direction === '不中' || !['正选', '排除', '不中'].includes(direction)) direction = classification.direction;
      if (reviewed?.directionOnly) predictionNumbers = [];
      classificationReason = classification.reason ?? '';
      const playResolution = resolveTenPlusVerificationPlay(targetIssueNo, {
        gameplay, subPlay, direction, sourceLabel: ruleSourceLabel, title: reviewed?.reviewedTemplate ? reviewed.label : row.title, pickText,
      });
      const rule = playResolution.rule;
      const drawYear = row.drawYear;
      if (!drawYear || !row.drawDate || !row.drawNumbers) {
        status = 'pending_verification'; reason = '没有对应的完整开奖记录，待核验';
      } else if (!context?.recorded) {
        status = 'pending_verification'; reason = '当期开奖记录尚未绑定可核验的规则年度与版本，待核验';
        gameplay = row.gameplay; subPlay = row.subPlay; direction = row.direction;
      } else if (reviewed?.directionOnly) {
        status = 'pending_verification'; reason = '方向已确认；组合玩法转换待核验';
      } else if (!rule) {
        status = 'pending_verification'; reason = playResolution.reason || classificationReason || '玩法范围或规则无法确定，待核验';
      } else if (!predictionNumbers.length) {
        status = 'pending_verification'; reason = '当期预测未解析出有效号码，待核验';
      } else {
        timing = timingFor(row.collectedAt, row.archiveDate, row.drawDate, row.drawTime);
        const draw = toDrawRecord({ issueKey: `${drawYear}-${targetIssueNo}`, issueNo: targetIssueNo, issueYear: drawYear, drawDate: row.drawDate, status: 'confirmed', numbersJson: row.drawNumbers, identityReliable: true });
        const prediction: PredictionRecord = { issueKey: `${drawYear}-${targetIssueNo}`, issueNo: targetIssueNo, issueYear: drawYear, numbers: predictionNumbers, direction: direction as PredictionRecord['direction'], drawScope: rule.scope, requiredHitCount: rule.requiredHitCount, selectionCount: rule.selectionCount, recordStatus: 'observed', collectionTiming: timing };
        const result = verifyPrediction(prediction, draw);
        status = result.checkStatus;
        reason = result.verificationReason;
      }
      const encoded = encodeTenPlusVerificationStatus({ status, timing, reason, sourceVerified: row.sourceVerified });
      // Do not collapse an already captured complete current block (including
      // multi-line evidence), or rewrite evidence when the bound rule is
      // unavailable. Older incorrect derived projections keep their existing
      // repair path; the source article and historical records_json never change.
      const currentPredictionText = !context?.recorded || (row.currentPredictionText && (
        reviewed?.reviewedTemplate || row.currentPredictionText.trim() === bodyCurrent.trim()))
        ? row.currentPredictionText : currentPredictionTextForPersistence(row, bodyCurrent);
      const bucket = parseTenPlusVerificationStatus(encoded);
      // Each persisted row contributes to one bucket only. Provisional is an
      // evidence-quality annotation on the same objective comparison.
      if (bucket.bucket === 'formal_hit' || bucket.bucket === 'provisional_hit') { summary.checked++; summary.hits++; }
      else if (bucket.bucket === 'formal_miss' || bucket.bucket === 'provisional_miss') { summary.checked++; summary.misses++; }
      if (bucket.provisional) summary.provisional++;
      if (bucket.pending || bucket.bucket === 'unknown') summary.pending++;
      const classificationChanged = gameplay !== row.gameplay || subPlay !== row.subPlay || direction !== row.direction;
      const predictionChanged = currentPredictionText !== row.currentPredictionText;
      const verificationChanged = encoded !== row.oldStatus;
      if (!classificationChanged && !predictionChanged && !verificationChanged) { summary.unchanged++; continue; }
      writes.push(db.prepare(`UPDATE article_organizer_ten_plus_archive
        SET gameplay=?,sub_play=?,direction=?,current_prediction_text=?,verification_status=?,updated_at=?
        WHERE id=? AND gameplay IS ? AND sub_play IS ? AND direction IS ?
          AND current_prediction_text IS ? AND verification_status IS ?`)
        .bind(gameplay, subPlay, direction, currentPredictionText, encoded, now, row.id,
          row.gameplay, row.subPlay, row.direction, row.currentPredictionText, row.oldStatus));
      summary.updated++;
    }
    for (let offset = 0; offset < writes.length; offset += 40) {
      const result = await db.batch(writes.slice(offset, offset + 40));
      if (result.some((entry) => !entry.success)) throw new Error('ten_plus_verification_write_failed');
    }
    return summary;
  } catch (error) {
    if (/no such table: article_organizer_ten_plus_archive|does not exist/iu.test(error instanceof Error ? error.message : String(error))) {
      return { ...summary, available: false };
    }
    throw error;
  }
}
