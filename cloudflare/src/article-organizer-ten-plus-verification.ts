import { classifyOrganizerPrediction } from './article-organizer';
import { LOTTERY_ID, nowIso } from './domain';
import { parseDrawNumbersJson, toDrawRecord, verifyPrediction } from './lottery-verification';
import type { PredictionRecord } from './lottery-verification-model';
import { resolveReverificationPlay } from './draw-reverification';

type Db = Pick<D1Database, 'prepare' | 'batch'>;
type Row = Record<string, unknown>;

interface ArchiveRow {
  id: number;
  articleId: number | null;
  title: string;
  sourceLabel: string;
  gameplay: string;
  subPlay: string;
  direction: string;
  currentPredictionText: string;
  recordsJson: string;
  archiveDate: string | null;
  collectedAt: string | null;
  drawYear: number | null;
  drawDate: string | null;
  drawTime: string | null;
  drawNumbers: string | null;
  sourceVerified: number | null;
  oldStatus: string;
}

interface OrganizerCandidate {
  articleId: number;
  numbersJson: string;
  pickText: string;
  sourceLabel: string;
  gameplay: string;
  subPlay: string;
  direction: string;
  mark: string;
}

export interface TenPlusVerificationSummary {
  issueNo: number;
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

/**
 * The ten-plus archive stores the original current-prediction line so the
 * evidence remains readable.  Verification needs the value after the last
 * colon, not the whole line (for example, "...杀 : 【4头】开 ?? 准").
 * Keep the original label separate so explicit scope words such as 特码 or
 * 平码 remain available to the shared verification policy.
 */
export function extractTenPlusPredictionParts(text: string): { label: string; pickText: string } {
  const line = text.split(/[\n；;]/u).map((item) => item.trim()).find(Boolean) ?? text.trim();
  const colon = Math.max(line.lastIndexOf(':'), line.lastIndexOf('：'));
  const label = (colon >= 0 ? line.slice(0, colon) : '').trim();
  const rawPick = (colon >= 0 ? line.slice(colon + 1) : line).trim();
  const bracket = rawPick.match(/[【\[]([^】\]]+)[】\]]/u);
  if (bracket?.[1]?.trim()) return { label, pickText: bracket[1].trim() };
  return { label, pickText: rawPick.replace(/\s+(?:开|開|准|準|不准|不準|命中)(?:\s|$).*/u, '').trim() };
}

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string') return fallback;
  try { return JSON.parse(value) as T; } catch { return fallback; }
}

function sameArticleCandidate(a: OrganizerCandidate, b: OrganizerCandidate): number {
  const score = (candidate: OrganizerCandidate) => (candidate.mark === 'prediction' ? 4 : 0)
    + (candidate.numbersJson && candidate.numbersJson !== '[]' ? 2 : 0)
    + (candidate.pickText.trim() ? 1 : 0);
  return score(b) - score(a);
}

function timingFor(collectedAt: string | null, archiveDate: string | null, drawDate: string): 'pre_draw' | 'post_draw' | 'unknown' {
  const capturedDate = (collectedAt || archiveDate || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(capturedDate)) return 'unknown';
  if (capturedDate < drawDate) return 'pre_draw';
  if (capturedDate > drawDate) return 'post_draw';
  // A date-only timestamp cannot prove whether the article preceded the draw.
  return 'unknown';
}

function encodeStatus(status: string, timing: string, reason: string, sourceVerified: number | null): string {
  const token = status === 'verified_hit' || status === 'verified_miss'
    ? (sourceVerified === 1 ? status : `provisional_${status === 'verified_hit' ? 'hit' : 'miss'}`)
    : status;
  return [token, timing, reason.replace(/[|]/gu, '／').slice(0, 240)].join('|');
}

function candidateFor(row: ArchiveRow, candidates: Map<number, OrganizerCandidate[]>): OrganizerCandidate | undefined {
  if (row.articleId == null) return undefined;
  const rows = candidates.get(row.articleId) ?? [];
  return [...rows].sort((a, b) => {
    const aGameplay = a.gameplay === row.gameplay ? 0 : 1;
    const bGameplay = b.gameplay === row.gameplay ? 0 : 1;
    return aGameplay - bGameplay || sameArticleCandidate(a, b);
  })[0];
}

/**
 * Verify only the current prediction belonging to one ten-plus archive node.
 * The article's other historical records remain qualification evidence and are
 * deliberately not turned into verification jobs.
 */
export async function verifyTenPlusArchiveForIssue(db: Db, issueNo: number): Promise<TenPlusVerificationSummary> {
  if (!Number.isSafeInteger(issueNo) || issueNo < 1 || issueNo > 9999) throw new Error('ten_plus_issue_invalid');
  const summary: TenPlusVerificationSummary = { issueNo, available: true, scanned: 0, checked: 0, hits: 0, misses: 0, provisional: 0, pending: 0, unchanged: 0, updated: 0 };
  try {
    const archiveResult = await db.prepare(`SELECT ar.id,ar.article_id AS articleId,ar.title,ar.source_name AS sourceName,
      ar.gameplay,ar.sub_play AS subPlay,ar.direction,ar.current_prediction_text AS currentPredictionText,
      ar.records_json AS recordsJson,ar.archive_date AS archiveDate,ar.verification_status AS oldStatus,
      a.collected_at AS collectedAt,
      d.issue_year AS drawYear,d.draw_date AS drawDate,d.draw_time AS drawTime,d.numbers_json AS drawNumbers,
      d.source_verified AS sourceVerified
      FROM article_organizer_ten_plus_archive ar
      LEFT JOIN articles a ON a.id=ar.article_id
      LEFT JOIN draw_results d ON d.lottery_id=?
        AND d.issue_no=ar.current_issue_no
        AND d.issue_year=CAST(substr(COALESCE(a.collected_at,ar.archive_date,''),1,4) AS INTEGER)
      WHERE ar.current_issue_no=? ORDER BY ar.id`).bind(LOTTERY_ID, issueNo).all<Row>();
    const rows: ArchiveRow[] = (archiveResult.results ?? []).map((row) => ({
      id: Number(row.id), articleId: row.articleId == null ? null : Number(row.articleId), title: safeString(row.title),
      sourceLabel: safeString(row.sourceName), gameplay: safeString(row.gameplay), subPlay: safeString(row.subPlay),
      direction: safeString(row.direction), currentPredictionText: safeString(row.currentPredictionText), recordsJson: safeString(row.recordsJson),
      archiveDate: row.archiveDate == null ? null : String(row.archiveDate), collectedAt: row.collectedAt == null ? null : String(row.collectedAt),
      drawYear: row.drawYear == null ? null : Number(row.drawYear), drawDate: row.drawDate == null ? null : String(row.drawDate),
      drawTime: row.drawTime == null ? null : String(row.drawTime), drawNumbers: row.drawNumbers == null ? null : String(row.drawNumbers),
      sourceVerified: row.sourceVerified == null ? null : Number(row.sourceVerified), oldStatus: safeString(row.oldStatus),
    }));
    summary.scanned = rows.length;
    if (!rows.length) return summary;

    const candidatesResult = await db.prepare(`SELECT r.article_id AS articleId,r.numbers_json AS numbersJson,r.pick_text AS pickText,
      r.source_label AS sourceLabel,r.mark,s.gameplay,s.sub_play AS subPlay,s.direction
      FROM article_organizer_records r JOIN article_organizer_series s ON s.id=r.series_id
      JOIN article_organizer_ten_plus_archive ar ON ar.article_id=r.article_id
      WHERE ar.current_issue_no=? AND r.issue_no=? AND r.mark IN ('prediction','observed','unverified')`).bind(issueNo, issueNo).all<Row>();
    const candidates = new Map<number, OrganizerCandidate[]>();
    for (const row of candidatesResult.results ?? []) {
      const candidate: OrganizerCandidate = { articleId: Number(row.articleId), numbersJson: safeString(row.numbersJson), pickText: safeString(row.pickText), sourceLabel: safeString(row.sourceLabel), gameplay: safeString(row.gameplay), subPlay: safeString(row.subPlay), direction: safeString(row.direction), mark: safeString(row.mark) };
      const list = candidates.get(candidate.articleId) ?? [];
      list.push(candidate); candidates.set(candidate.articleId, list);
    }

    const writes: D1PreparedStatement[] = [];
    const now = nowIso();
    for (const row of rows) {
      let status: string;
      let timing: 'pre_draw' | 'post_draw' | 'unknown' = 'unknown';
      let reason = '';
      const candidate = candidateFor(row, candidates);
      let gameplay = candidate?.gameplay || row.gameplay;
      let subPlay = candidate?.subPlay || row.subPlay;
      let direction = candidate?.direction || row.direction;
      let pickText = candidate?.pickText || row.currentPredictionText;
      let ruleSourceLabel = candidate?.sourceLabel || row.sourceLabel;
      let classificationReason = '';
      let numbers = parseJson<unknown>(candidate?.numbersJson ?? '', []);
      if (!Array.isArray(numbers) || !numbers.every((value) => Number.isInteger(value) && Number(value) >= 1 && Number(value) <= 49)) {
        const records = parseJson<Array<{ issueNo?: unknown; isCurrentPrediction?: unknown; sourceLabel?: unknown; text?: unknown }>>(row.recordsJson, []);
        const current = records.find((record) => Boolean(record.isCurrentPrediction) || Number(record.issueNo) === issueNo);
        const storedText = safeString(current?.text || row.currentPredictionText);
        const extracted = extractTenPlusPredictionParts(storedText);
        pickText = extracted.pickText || storedText;
        ruleSourceLabel = extracted.label || safeString(current?.sourceLabel || row.sourceLabel);
        const classification = classifyOrganizerPrediction(pickText, ruleSourceLabel, row.title, [], []);
        gameplay = candidate?.gameplay || classification.gameplay || gameplay;
        subPlay = candidate?.subPlay || classification.subPlay || subPlay;
        direction = candidate?.direction || classification.direction || direction;
        numbers = classification.numbers;
        classificationReason = classification.reason ?? '';
      }
      const predictionNumbers = (Array.isArray(numbers) ? numbers : []).map(Number).filter((value) => Number.isInteger(value) && value >= 1 && value <= 49);
      const rule = resolveReverificationPlay({ gameplay, subPlay, direction, sourceLabel: ruleSourceLabel, title: row.title, pickText });
      if (!row.drawYear || !row.drawDate || !row.drawNumbers) {
        status = 'pending_verification'; reason = '没有对应的完整开奖记录，待核验';
      } else if (!rule) {
        status = 'pending_verification'; reason = classificationReason || '玩法范围或规则无法确定，待核验';
      } else if (!predictionNumbers.length) {
        status = 'pending_verification'; reason = '当期预测未解析出有效号码，待核验';
      } else {
        timing = timingFor(row.collectedAt, row.archiveDate, row.drawDate);
        const draw = toDrawRecord({ issueKey: `${row.drawYear}:${issueNo}`, issueNo, issueYear: row.drawYear, drawDate: row.drawDate, status: 'confirmed', numbersJson: row.drawNumbers, identityReliable: true });
        const prediction: PredictionRecord = { issueKey: `${row.drawYear}:${issueNo}`, issueNo, issueYear: row.drawYear, numbers: predictionNumbers, direction: direction as PredictionRecord['direction'], drawScope: rule.scope, requiredHitCount: rule.requiredHitCount, selectionCount: rule.selectionCount, recordStatus: 'observed', collectionTiming: timing };
        const result = verifyPrediction(prediction, draw);
        status = result.checkStatus;
        reason = result.verificationReason;
        if (result.checkStatus === 'verified_hit') summary.hits++;
        if (result.checkStatus === 'verified_miss') summary.misses++;
        if (row.sourceVerified !== 1 && (result.checkStatus === 'verified_hit' || result.checkStatus === 'verified_miss')) summary.provisional++;
        if (result.checkStatus === 'verified_hit' || result.checkStatus === 'verified_miss') summary.checked++;
      }
      if (status === 'pending_verification' || status === 'conflict') summary.pending++;
      const encoded = encodeStatus(status, timing, reason, row.sourceVerified);
      if (encoded === row.oldStatus) { summary.unchanged++; continue; }
      writes.push(db.prepare(`UPDATE article_organizer_ten_plus_archive SET verification_status=?,updated_at=? WHERE id=? AND verification_status IS ?`).bind(encoded, now, row.id, row.oldStatus));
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
