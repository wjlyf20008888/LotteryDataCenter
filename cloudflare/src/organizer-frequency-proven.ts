import { LOTTERY_ID, type Env } from './domain';
import { visibleOrganizerSeries } from './organizer-closure-visibility';
import { adminSeriesVisibility } from './organizer-admin-queries';
import { OTHER_IDENTIFIED_GAMEPLAYS } from './organizer-rule-category';
import { organizerRuleImpactReadySql } from './organizer-rule-impact';
import {
  buildCurrentNumberFrequency,
  type CurrentFrequencyEvidence,
  type CurrentFrequencyRecord,
  type CurrentNumberFrequency,
} from './current-number-frequency';

export interface OrganizerProvenFrequencyRead {
  status: CurrentNumberFrequency['status'];
  /** The selected issue, including an empty read for a valid selection. */
  issueNo?: number;
  issueYear?: number;
  issueEpoch?: number;
  rows: Array<Record<string, unknown>>;
  currentFrequency: CurrentNumberFrequency & { issueYear?: number; issueEpoch?: number; ruleGatePending?: boolean };
}

interface ControlState {
  issueNo: number;
  issueEpoch: number;
  openTime: string | null;
  latestDrawIssue: number | null;
  observedAt: string | null;
  source: string;
  hasClosure?: number;
}

type SqlRow = Record<string, unknown>;
const positive = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const supportedGameplay = `s.gameplay NOT IN (${OTHER_IDENTIFIED_GAMEPLAYS.map(value => `'${value}'`).join(',')},'其他')`;

// Collection and archive dates cannot establish the year of a source issue.
function headerYears(title: string, body: string, issue: number): { found: boolean; years: Set<number> } {
  let found = false;
  const years = new Set<number>();
  const lines = [title, ...body.split(/\r?\n/u)];
  for (const line of lines) {
    if (/^\s*(?:上一篇|下一篇|上篇|下篇)\s*[：:]/u.test(line)) break;
    const match = line.match(/^[ \t]*(?:(20\d{2})[ \t]*年[ \t]*)?(?:第[ \t]*)?0*(\d{1,4})[ \t]*期/u);
    if (!match || Number(match[2]) !== issue) continue;
    found = true;
    if (match[1]) years.add(Number(match[1]));
  }
  return { found, years };
}

function controlYear(state: Pick<ControlState, 'issueEpoch' | 'openTime'>): number | undefined {
  const time = zonedTime(state.openTime);
  if (!positive(state.issueEpoch) || time === undefined) return undefined;
  const year = new Date(time + 8 * 3_600_000).getUTCFullYear();
  return year >= 2000 && year <= 2099 ? year : undefined;
}

// The task stores the control-plane observation used when the task was
// issued. Its draw time can establish the year only with the exact target,
// epoch and trusted next-issue source. Archive/creation timestamps cannot.
function taskResolutionYear(value: unknown, issue: number, epoch: number): number | undefined {
  if (typeof value !== 'string' || issue <= 1) return undefined;
  let resolution: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    resolution = parsed as Record<string, unknown>;
  } catch { return undefined; }
  if (resolution.targetIssue !== issue || resolution.issueEpoch !== epoch
    || resolution.basis !== 'next-scheduled-after-latest-draw'
    || resolution.source !== 'https://macaumarksix.com/api/macaujc2.com'
    || resolution.latestDrawIssue !== issue - 1) return undefined;
  const year = controlYear({ issueEpoch: epoch, openTime: typeof resolution.openTime === 'string' ? resolution.openTime : null });
  if (year === undefined) return undefined;
  const localDate = new Date(Date.parse(String(resolution.openTime)) + 8 * 3_600_000).toISOString().slice(0, 10);
  if (resolution.latestDrawDate != null && resolution.latestDrawDate !== localDate) return undefined;
  return year;
}

function emptyRead(issue?: number, ruleGatePending = false): OrganizerProvenFrequencyRead {
  const currentFrequency = buildCurrentNumberFrequency([], issue ?? 0);
  return { status: currentFrequency.status, ...(positive(issue) ? { issueNo: issue } : {}), rows: [],
    currentFrequency: { ...currentFrequency, ruleGatePending } };
}

function materialize(row: SqlRow): CurrentFrequencyRecord {
  return {
    seriesId: Number(row.seriesId), sourceId: Number(row.sourceId), columnId: Number(row.columnId),
    seriesKey: String(row.seriesKey ?? ''), seriesTitle: String(row.seriesTitle ?? ''),
    gameplay: String(row.gameplay ?? ''), subPlay: String(row.subPlay ?? ''), direction: String(row.direction ?? ''),
    // Eligibility is established for the selected issue's own window below.
    isReady: 1, windowSpan: 10, realCount: 10,
    recognitionStatus: String(row.recognitionStatus ?? ''), recordId: Number(row.recordId),
    articleId: row.articleId == null ? null : Number(row.articleId), issueNo: Number(row.issueNo),
    issueKey: String(row.issueKey ?? ''), mark: row.mark === 'conflict' ? 'conflict' : 'prediction', pickText: String(row.pickText ?? ''),
    numbersJson: String(row.numbersJson ?? ''), evidence: [],
  };
}

/** A timestamp without a zone cannot establish pre-draw collection. */
function zonedTime(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const parts = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-](\d{2}):(\d{2}))$/u.exec(value);
  if (!parts || Number(parts[2]) > 23 || Number(parts[3]) > 59 || Number(parts[4]) > 59
    || (parts[5] !== 'Z' && (Number(parts[6]) > 14 || Number(parts[7]) > 59
      || (Number(parts[6]) === 14 && Number(parts[7]) !== 0)))) return undefined;
  const date = new Date(`${parts[1]}T00:00:00Z`);
  const time = Date.parse(value);
  return Number.isFinite(time) && Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === parts[1] ? time : undefined;
}

const trustedSource = (source: unknown, year: number) => source === 'https://macaumarksix.com/api/macaujc2.com'
  || source === `https://history.macaumarksix.com/history/macaujc2/y/${year}`;

function drawCutoff(row: SqlRow, year: number): number | undefined {
  const date = row.drawDate;
  if (row.sourceVerified !== 1 || typeof date !== 'string' || !date.startsWith(`${year}-`)) return undefined;
  const midnight = zonedTime(`${date}T00:00:00+08:00`);
  if (midnight === undefined) return undefined;
  const exact = zonedTime(row.drawTime);
  if (trustedSource(row.drawSource, year) && exact !== undefined
    && new Date(exact + 8 * 3_600_000).toISOString().slice(0, 10) === date) return exact;
  return midnight;
}

function evidenceFrom(row: SqlRow): CurrentFrequencyEvidence | undefined {
  if (row.evidenceId == null) return undefined;
  return {
    id: Number(row.evidenceId), recordId: Number(row.recordId), sourceId: Number(row.sourceId),
    columnId: Number(row.columnId), issueNo: Number(row.issueNo), issueKey: String(row.issueKey),
    articleId: row.articleId == null ? null : Number(row.articleId), direction: String(row.direction),
    pickText: String(row.pickText), numbersJson: String(row.numbersJson),
  };
}

// The article, committed ledger and task must identify the same source issue.
// A numeric key or an organizer-assigned year alone cannot establish its year.
function provenIdentity(row: SqlRow, year: number, controlIssue: number, controlEpoch: number): number | undefined {
  const issue = Number(row.issueNo), epoch = Number(row.taskEpoch), key = String(row.issueKey ?? '');
  if (!positive(issue) || Number(row.linkedArticleIssue) !== issue || !positive(epoch) || epoch > controlEpoch
    || (issue !== controlIssue && epoch >= controlEpoch)
    || (row.recordEpoch != null && Number(row.recordEpoch) !== epoch)
    || (row.issueYear != null && Number(row.issueYear) !== year)
    || ![String(issue), `epoch-${epoch}-${issue}`, `${year}-${issue}`].includes(key)) return undefined;
  const header = headerYears(String(row.sourceTitle ?? ''), String(row.sourceBody ?? ''), issue);
  if (!header.found || header.years.size > 1 || (header.years.size === 1 && !header.years.has(year))) return undefined;
  const resolution = taskResolutionYear(row.taskResolution, issue, epoch);
  if (row.taskResolution != null && resolution !== year) return undefined;
  if (!header.years.has(year) && resolution !== year) return undefined;
  return epoch;
}

// Undated numeric records can establish window coverage only. They never
// establish an annual identity, a task epoch, or pre-draw collection time.
function legacyWindowRecord(row: SqlRow, year: number): boolean {
  const issue = Number(row.issueNo);
  if (row.issueYear != null || row.recordEpoch != null || row.taskEpoch != null
    || row.issueKey !== String(issue) || row.legacySnapshotMatches !== 1) return false;
  const source = headerYears(String(row.sourceTitle ?? ''), String(row.sourceBody ?? ''), issue);
  const snapshot = headerYears(String(row.legacyTitle ?? ''), String(row.legacyBody ?? ''), issue);
  return (source.found || snapshot.found) && source.years.size <= 1 && (!source.years.size || source.years.has(year))
    && snapshot.years.size <= 1 && (!snapshot.years.size || snapshot.years.has(year));
}

/** The target must have a proven identity. Earlier numeric legacy records
 * establish coverage only; known epochs must still increase. Duplicate record
 * identities or conflicting snapshots invalidate the window. */
function hasSelectedWindow(rows: SqlRow[], issue: number, year: number, controlIssue: number, controlEpoch: number): boolean {
  if (issue < 10) return false;
  const byIssue = new Map<number, { recordId: number; epoch: number; valid: boolean }>();
  for (const row of rows) {
    const n = Number(row.issueNo);
    if (n < issue - 9 || n > issue) continue;
    const provenEpoch = provenIdentity(row, year, controlIssue, controlEpoch);
    const legacy = n < issue && legacyWindowRecord(row, year);
    const epoch = provenEpoch ?? (legacy ? 0 : undefined);
    const previous = byIssue.get(n);
    const valid = epoch !== undefined && (row.mark === 'prediction' || row.mark === 'observed'
      || (n === issue && row.mark === 'conflict')) && (row.mark === 'conflict'
      || (String(row.pickText ?? '').trim().length > 0 && validNumbers(row.numbersJson)));
    if (previous) {
      if (previous.recordId !== Number(row.recordId) || previous.epoch !== epoch || !valid) previous.valid = false;
    } else {
      byIssue.set(n, { recordId: Number(row.recordId), epoch: epoch ?? 0, valid });
    }
  }
  if (byIssue.size !== 10) return false;
  let lastEpoch = 0;
  for (let n = issue - 9; n <= issue; n++) {
    const row = byIssue.get(n);
    if (!row?.valid || (row.epoch !== 0 && row.epoch <= lastEpoch)) return false;
    if (row.epoch !== 0) lastEpoch = row.epoch;
  }
  return true;
}

function validNumbers(value: unknown): boolean {
  try {
    const numbers: unknown = JSON.parse(String(value));
    return Array.isArray(numbers) && numbers.length > 0 && numbers.every(n =>
      (typeof n === 'number' || typeof n === 'string' && /^\d{1,2}$/u.test(n))
      && Number.isInteger(Number(n)) && Number(n) >= 1 && Number(n) <= 49);
  } catch { return false; }
}

// Both the selected record and every window record use this exact source/task
// join. LEFT joins retain broken identities for window rejection.
const identityJoins = (sameArticleIssue: boolean) => `
  LEFT JOIN articles a ON a.id=r.article_id AND a.source_id=s.source_id ${sameArticleIssue ? 'AND a.issue_no=r.issue_no' : ''}
    AND a.is_deleted=0 AND (a.source_column_id IS NULL OR a.source_column_id=s.column_id)
  LEFT JOIN collector_ingest_ledger l ON l.source_id=a.source_id AND l.source_article_id=a.source_article_id
    AND l.content_hash=a.content_hash AND l.column_id=s.column_id AND l.status='committed'
  LEFT JOIN collection_tasks t ON t.id=l.task_id AND t.source_id=l.source_id AND t.column_id=l.column_id
    AND json_extract(CASE WHEN json_valid(t.payload_json) THEN t.payload_json ELSE '{}' END,'$.currentIssue')=r.issue_no`;
const identityFields = `
  r.id AS recordId,r.series_id AS seriesId,r.article_id AS articleId,r.issue_no AS issueNo,r.issue_key AS issueKey,
  r.issue_year AS issueYear,r.issue_epoch AS recordEpoch,r.mark,r.pick_text AS pickText,r.numbers_json AS numbersJson,
  t.issue_epoch AS taskEpoch,a.issue_no AS linkedArticleIssue,
  json_extract(CASE WHEN json_valid(t.payload_json) THEN t.payload_json ELSE '{}' END,'$.currentIssueResolution') AS taskResolution,
  substr(a.title,1,512) AS sourceTitle,substr(a.body_text,1,2048) AS sourceBody`;

// Snapshot fragments can be assembled from trimmed source lines.
const compactWhitespace = (sql: string) => `replace(replace(replace(replace(${sql},' ',''),char(10),''),char(13),''),char(9),'')`;
const legacyWindowFields = `
  w.raw_title AS legacyTitle,w.body_fragment AS legacyBody,
  CASE WHEN w.id IS NOT NULL AND a.id IS NOT NULL AND w.article_id=a.id
    AND w.source_id=s.source_id AND w.column_id=s.column_id
    AND w.issue_no=r.issue_no AND w.issue_key=r.issue_key
    AND w.issue_year IS NULL AND w.issue_epoch IS NULL AND w.raw_article_deleted=0
    AND (w.source_article_id IS NULL OR w.source_article_id=coalesce(a.source_article_id,''))
    AND w.direction=s.direction AND w.pick_text=r.pick_text AND w.numbers_json=r.numbers_json
    AND w.raw_title=a.title AND length(${compactWhitespace('w.body_fragment')})>0
    AND instr(${compactWhitespace('a.body_text')},${compactWhitespace('w.body_fragment')})>0
    THEN 1 ELSE 0 END AS legacySnapshotMatches`;

/**
 * Read only selected-issue contributions with committed source identity and
 * pre-draw evidence. Window records establish eligibility and never contribute
 * numbers. An explicit selection is never replaced by another issue.
 */
export async function readOrganizerProvenFrequency(
  env: Pick<Env, 'DB'>, currentIssue: number | undefined, requestedIssue?: number, hiddenIds?: number[],
): Promise<OrganizerProvenFrequencyRead> {
  if (!positive(currentIssue)) return emptyRead();
  const first = Math.max(1, currentIssue - 9);
  if (requestedIssue !== undefined && (!positive(requestedIssue) || requestedIssue < first || requestedIssue > currentIssue)) return emptyRead();
  const selectedIssue = requestedIssue ?? currentIssue;
  const ruleReady = organizerRuleImpactReadySql();
  const readiness = await env.DB.prepare(`SELECT ${ruleReady} AS ready`).first<{ ready: number }>();
  if (readiness?.ready !== 1) return emptyRead(selectedIssue, true);
  const state = await env.DB.prepare(`SELECT issue_no AS issueNo,issue_epoch AS issueEpoch,open_time AS openTime,
    latest_draw_issue AS latestDrawIssue,observed_at AS observedAt,source,
    EXISTS(SELECT 1 FROM sqlite_master WHERE type='view' AND name='article_organizer_closure_hidden_series') AS hasClosure
    FROM collection_issue_state WHERE lottery_id=? AND status='confirmed' AND length(trim(source))>0`)
    .bind(LOTTERY_ID).first<ControlState>();
  const year = state && state.issueNo === currentIssue ? controlYear(state) : undefined;
  if (!state || year === undefined || !trustedSource(state.source, year)) return emptyRead(selectedIssue);
  const confirmedYear = year;
  const controlIssue = currentIssue;
  const controlEpoch = state.issueEpoch;
  const controlSource = state.source;
  const latestDrawIssue = state.latestDrawIssue;
  const visibility = hiddenIds ? adminSeriesVisibility(hiddenIds) : visibleOrganizerSeries('s', Number(state.hasClosure) === 1);
  const observed = zonedTime(state.observedAt), priorDraw = zonedTime(state.openTime);
  // The feed reports the latest completed draw. Its observation can prove
  // collection before the next issue only through the observed instant.
  const currentObservation = state.latestDrawIssue === currentIssue - 1 && observed !== undefined
    && priorDraw !== undefined && priorDraw <= observed ? observed : undefined;

  async function readRange(low: number, high: number): Promise<OrganizerProvenFrequencyRead | undefined> {
    const result = await env.DB.prepare(`SELECT DISTINCT ${identityFields},
      s.source_id AS sourceId,s.column_id AS columnId,s.series_key AS seriesKey,
      s.normalized_title AS seriesTitle,s.gameplay,s.sub_play AS subPlay,s.direction,s.recognition_status AS recognitionStatus,
      a.collected_at AS articleCollectedAt,a.updated_at AS articleUpdatedAt,
      e.id AS evidenceId,e.issue_year AS evidenceYear,e.issue_epoch AS evidenceEpoch,
      e.raw_title AS evidenceTitle,e.body_fragment AS evidenceBody,e.captured_at AS capturedAt,
      CASE WHEN length(e.body_fragment)>0 AND instr(a.body_text,e.body_fragment)>0 THEN 1 ELSE 0 END AS articleMatches
      FROM article_organizer_records r INDEXED BY idx_article_organizer_records_no_year
      JOIN article_organizer_series s ON s.id=r.series_id ${identityJoins(true)}
      LEFT JOIN article_organizer_evidence_snapshots e ON e.record_id=r.id AND e.article_id=a.id
        AND e.source_id=s.source_id AND e.column_id=s.column_id AND e.issue_no=r.issue_no AND e.issue_key=r.issue_key
        AND e.direction=s.direction AND e.pick_text=r.pick_text AND e.numbers_json=r.numbers_json
        AND (e.source_article_id IS NULL OR e.source_article_id=a.source_article_id)
        AND e.raw_article_deleted=0 AND (e.issue_year IS NULL OR e.issue_year=r.issue_year OR r.issue_year IS NULL)
        AND (e.issue_epoch IS NULL OR e.issue_epoch=t.issue_epoch)
      WHERE ${ruleReady} AND ${visibility} AND r.issue_no BETWEEN ? AND ?
        AND r.mark IN ('prediction','observed','conflict') AND s.recognition_status='recognized' AND ${supportedGameplay}
        AND t.issue_epoch BETWEEN 1 AND ? AND (r.issue_epoch IS NULL OR r.issue_epoch=t.issue_epoch)
      ORDER BY r.issue_no DESC,s.id,r.id,e.id`).bind(low, high, controlEpoch).all<SqlRow>();
    if (!result.results?.length) return undefined;

    const draws = await env.DB.prepare(`SELECT issue_no AS issueNo,draw_date AS drawDate,draw_time AS drawTime,
      source_ref AS drawSource,source_verified AS sourceVerified FROM draw_results
      WHERE lottery_id=? AND issue_year=? AND issue_no BETWEEN ? AND ?`)
      .bind(LOTTERY_ID, confirmedYear, low, high).all<SqlRow>();
    const cutoffs = new Map<number, number | undefined>();
    for (const draw of draws.results ?? []) {
      const issue = Number(draw.issueNo);
      let cutoff = drawCutoff(draw, confirmedYear);
      // The control feed identifies the latest completed draw. Its timestamp
      // can bound collection for that exact issue even while the stored draw
      // remains source_verified=0. This read never changes verification state.
      if (cutoff === undefined && draw.sourceVerified === 0 && issue === controlIssue - 1
        && latestDrawIssue === issue && draw.drawSource === controlSource
        && priorDraw !== undefined && observed !== undefined && priorDraw <= observed
        && zonedTime(draw.drawTime) === priorDraw
        && typeof draw.drawDate === 'string'
        && new Date(priorDraw + 8 * 3_600_000).toISOString().slice(0, 10) === draw.drawDate
        && draw.drawDate.startsWith(`${confirmedYear}-`)) cutoff = priorDraw;
      cutoffs.set(issue, cutoff);
    }
    if (!cutoffs.has(controlIssue - 1) && latestDrawIssue === controlIssue - 1
      && priorDraw !== undefined && observed !== undefined && priorDraw <= observed) {
      cutoffs.set(controlIssue - 1, priorDraw);
    }
    // A stored draw with insufficient provenance must not fall back to the
    // control observation. Historical issues always require a verified draw.
    if (!cutoffs.has(controlIssue) && currentObservation !== undefined) cutoffs.set(controlIssue, currentObservation + 1);

    const candidates = new Map<number, { epochs: Set<number>; records: Map<number, CurrentFrequencyRecord> }>();
    let conflictingYear = false;
    for (const row of result.results) {
      const issue = Number(row.issueNo);
      const header = headerYears(String(row.sourceTitle ?? ''), String(row.sourceBody ?? ''), issue);
      if (issue === controlIssue && Number(row.taskEpoch) === controlEpoch && row.evidenceId != null
        && header.years.size === 1 && !header.years.has(confirmedYear) && (row.evidenceYear == null || Number(row.evidenceYear) === [...header.years][0])) {
        conflictingYear = true;
        continue;
      }
      const epoch = provenIdentity(row, confirmedYear, controlIssue, controlEpoch);
      if (epoch === undefined) continue;
      const cutoff = cutoffs.get(issue);
      const captured = zonedTime(row.capturedAt), collected = zonedTime(row.articleCollectedAt), updated = zonedTime(row.articleUpdatedAt);
      const snapshotHeader = headerYears(String(row.evidenceTitle ?? ''), String(row.evidenceBody ?? ''), issue);
      const hasEvidence = row.evidenceId != null && (row.evidenceYear == null || Number(row.evidenceYear) === confirmedYear)
        && snapshotHeader.years.size <= 1 && (!snapshotHeader.years.size || snapshotHeader.years.has(confirmedYear));
      const snapshotYearProven = snapshotHeader.years.has(confirmedYear)
        || (row.evidenceEpoch != null && Number(row.evidenceEpoch) === epoch && taskResolutionYear(row.taskResolution, issue, epoch) === confirmedYear);
      const before = cutoff !== undefined && hasEvidence && collected !== undefined && collected < cutoff
        && ((snapshotYearProven && captured !== undefined && collected <= captured && captured < cutoff)
          || (row.articleMatches === 1 && updated !== undefined && collected <= updated && updated < cutoff));
      // Keep explicit conflicts to block duplicate series. A historical
      // observed record is eligible only with the same pre-draw proof as a prediction.
      if (!before && row.mark !== 'conflict') continue;
      if (!hasEvidence && row.mark !== 'conflict') continue;
      const candidate = candidates.get(issue) ?? { epochs: new Set<number>(), records: new Map<number, CurrentFrequencyRecord>() };
      candidate.epochs.add(epoch);
      candidates.set(issue, candidate);
      const id = Number(row.recordId);
      let record = candidate.records.get(id);
      if (!record) { record = materialize(row); candidate.records.set(id, record); }
      const evidence = hasEvidence ? evidenceFrom(row) : undefined;
      if (evidence && !record.evidence.some(item => item.id === evidence.id)) (record.evidence as CurrentFrequencyEvidence[]).push(evidence);
    }
    if (conflictingYear) return { status: 'ambiguous_issue', rows: [], currentFrequency: { ...buildCurrentNumberFrequency([], high), status: 'ambiguous_issue', ruleGatePending: false } };
    if (!candidates.size) return undefined;

    // Read all candidate series windows in one bounded index scan. No
    // correlated history query is repeated for each evidence or candidate row.
    const ids = [...new Set([...candidates.values()].flatMap(c => [...c.records.values()].map(r => r.seriesId)))];
    const windows = await env.DB.prepare(`SELECT DISTINCT ${identityFields},${legacyWindowFields}
      FROM article_organizer_records r INDEXED BY idx_article_organizer_records_no_year
      JOIN article_organizer_series s ON s.id=r.series_id ${identityJoins(false)}
      LEFT JOIN article_organizer_evidence_snapshots w ON w.record_id=r.id
      WHERE r.issue_no BETWEEN ? AND ? AND r.series_id IN (SELECT value FROM json_each(?))
      ORDER BY r.series_id,r.issue_no,r.id,t.issue_epoch`)
      .bind(Math.max(1, low - 9), high, JSON.stringify(ids)).all<SqlRow>();
    const bySeries = new Map<number, SqlRow[]>();
    for (const row of windows.results ?? []) {
      const id = Number(row.seriesId);
      const list = bySeries.get(id) ?? [];
      list.push(row);
      bySeries.set(id, list);
    }
    for (const issue of [...candidates.keys()].sort((a, b) => b - a)) {
      const candidate = candidates.get(issue)!;
      if (candidate.epochs.size !== 1 || (issue === controlIssue && !candidate.epochs.has(controlEpoch))) continue;
      const eligible = [...candidate.records.values()].filter(row =>
        hasSelectedWindow(bySeries.get(row.seriesId) ?? [], issue, confirmedYear, controlIssue, controlEpoch));
      // Legacy spellings of the same proven annual issue share one aggregation
      // identity. Preserve the stored keys in the returned drill-down rows.
      const canonicalKey = `${confirmedYear}-${issue}`;
      const originalKeys = new Map(eligible.map(row => [row.recordId, row.issueKey]));
      const frequency = buildCurrentNumberFrequency(eligible.map(row => ({
        ...row, issueKey: canonicalKey, evidence: row.evidence.map(e => ({ ...e, issueKey: canonicalKey })),
      })), issue, canonicalKey);
      frequency.series = frequency.series.map(row => ({ ...row, issueKey: originalKeys.get(row.recordId) ?? row.issueKey }));
      frequency.entries = frequency.entries.map(row => ({ ...row, issueKey: originalKeys.get(row.recordId) ?? row.issueKey }));
      if (frequency.status === 'ok') {
        const issueEpoch = [...candidate.epochs][0];
        return { status: frequency.status, issueNo: issue, issueYear: confirmedYear, issueEpoch,
          currentFrequency: { ...frequency, issueYear: confirmedYear, issueEpoch, ruleGatePending: false }, rows: frequency.entries.map(entry => ({ ...entry })) };
      }
    }
    return undefined;
  }

  if (requestedIssue !== undefined) return await readRange(requestedIssue, requestedIssue) ?? emptyRead(requestedIssue);
  const current = await readRange(currentIssue, currentIssue);
  if (current) return current;
  if (first === currentIssue) return emptyRead(currentIssue);
  return await readRange(first, currentIssue - 1) ?? emptyRead(currentIssue);
}
