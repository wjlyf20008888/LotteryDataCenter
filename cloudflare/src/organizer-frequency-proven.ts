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
  /** The issue actually read, when a proven result was selected. */
  issueNo?: number;
  rows: Array<Record<string, unknown>>;
  currentFrequency: CurrentNumberFrequency;
}

interface ControlState {
  issueNo: number;
  issueEpoch: number;
  openTime: string | null;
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

function controlYear(state: ControlState): number | undefined {
  if (!positive(state.issueEpoch) || typeof state.openTime !== 'string'
    || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u.test(state.openTime)) return undefined;
  const time = Date.parse(state.openTime);
  if (!Number.isFinite(time)) return undefined;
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
    || (resolution.latestDrawIssue != null && resolution.latestDrawIssue !== issue - 1)) return undefined;
  const year = controlYear({ issueNo: issue, issueEpoch: epoch, openTime: typeof resolution.openTime === 'string' ? resolution.openTime : null });
  if (year === undefined) return undefined;
  const localDate = new Date(Date.parse(String(resolution.openTime)) + 8 * 3_600_000).toISOString().slice(0, 10);
  if (resolution.latestDrawDate != null && resolution.latestDrawDate !== localDate) return undefined;
  return year;
}

function emptyRead(issue?: number): OrganizerProvenFrequencyRead {
  const currentFrequency = buildCurrentNumberFrequency([], issue ?? 0);
  return { status: currentFrequency.status, rows: [], currentFrequency };
}

function materialize(row: SqlRow): CurrentFrequencyRecord {
  return {
    seriesId: Number(row.seriesId), sourceId: Number(row.sourceId), columnId: Number(row.columnId),
    seriesKey: String(row.seriesKey ?? ''), seriesTitle: String(row.seriesTitle ?? ''),
    gameplay: String(row.gameplay ?? ''), subPlay: String(row.subPlay ?? ''), direction: String(row.direction ?? ''),
    isReady: Number(row.isReady), windowSpan: Number(row.windowSpan), realCount: Number(row.realCount),
    recognitionStatus: String(row.recognitionStatus ?? ''), recordId: Number(row.recordId),
    articleId: row.articleId == null ? null : Number(row.articleId), issueNo: Number(row.issueNo),
    issueKey: String(row.issueKey ?? ''), mark: String(row.mark ?? ''), pickText: String(row.pickText ?? ''),
    numbersJson: String(row.numbersJson ?? ''), evidence: [],
  };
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

/**
 * Read only organizer records linked to the exact committed article content.
 * A historical fallback needs a source year or a trusted task resolution
 * and an earlier proven task epoch. Epochs are never inferred by subtraction.
 */
export async function readOrganizerProvenFrequency(
  env: Pick<Env, 'DB'>, currentIssue: number | undefined, requestedIssue?: number, hiddenIds?: number[],
): Promise<OrganizerProvenFrequencyRead> {
  if (!positive(currentIssue)) return emptyRead();
  const ruleReady = organizerRuleImpactReadySql();
  const readiness = await env.DB.prepare(`SELECT ${ruleReady} AS ready`).first<{ ready: number }>();
  if (readiness?.ready !== 1) return emptyRead(currentIssue);
  const first = Math.max(1, currentIssue - 9);
  if (requestedIssue !== undefined && (!positive(requestedIssue) || requestedIssue < first || requestedIssue > currentIssue)) {
    return emptyRead();
  }
  const state = await env.DB.prepare(`SELECT issue_no AS issueNo,issue_epoch AS issueEpoch,open_time AS openTime,
    EXISTS(SELECT 1 FROM sqlite_master WHERE type='view' AND name='article_organizer_closure_hidden_series') AS hasClosure
    FROM collection_issue_state WHERE lottery_id=? AND status='confirmed' AND length(trim(source))>0`)
    .bind(LOTTERY_ID).first<ControlState>();
  const year = state && state.issueNo === currentIssue ? controlYear(state) : undefined;
  if (!state || year === undefined) return emptyRead(currentIssue);
  const controlEpoch = state.issueEpoch;
  const controlIssue = currentIssue;
  const confirmedYear = year;
  const visibility = hiddenIds ? adminSeriesVisibility(hiddenIds) : visibleOrganizerSeries('s', Number(state.hasClosure) === 1);

  async function readIssue(issueNo: number): Promise<OrganizerProvenFrequencyRead | undefined> {
  const result = await env.DB.prepare(`SELECT DISTINCT
      s.id AS seriesId,s.source_id AS sourceId,s.column_id AS columnId,s.series_key AS seriesKey,
      s.normalized_title AS seriesTitle,s.gameplay,s.sub_play AS subPlay,s.direction,
      s.is_ready AS isReady,s.window_span AS windowSpan,s.real_count AS realCount,s.recognition_status AS recognitionStatus,
      r.id AS recordId,r.article_id AS articleId,r.issue_no AS issueNo,r.issue_key AS issueKey,
      r.issue_year AS issueYear,r.issue_epoch AS recordEpoch,r.mark,r.pick_text AS pickText,r.numbers_json AS numbersJson,
      t.issue_epoch AS taskEpoch,
      json_extract(CASE WHEN json_valid(t.payload_json) THEN t.payload_json ELSE '{}' END,'$.currentIssueResolution') AS taskResolution,
      substr(a.title,1,512) AS sourceTitle,substr(a.body_text,1,2048) AS sourceBody,
      e.id AS evidenceId,e.issue_year AS evidenceYear
    FROM article_organizer_records r INDEXED BY idx_article_organizer_records_no_year
    JOIN article_organizer_series s ON s.id=r.series_id
    JOIN articles a ON a.id=r.article_id AND a.source_id=s.source_id AND a.issue_no=r.issue_no
      AND a.is_deleted=0 AND (a.source_column_id IS NULL OR a.source_column_id=s.column_id)
    JOIN collector_ingest_ledger l ON l.source_id=a.source_id AND l.source_article_id=a.source_article_id
      AND l.content_hash=a.content_hash AND l.column_id=s.column_id AND l.status='committed'
    JOIN collection_tasks t ON t.id=l.task_id AND t.source_id=l.source_id AND t.column_id=l.column_id
      AND json_extract(CASE WHEN json_valid(t.payload_json) THEN t.payload_json ELSE '{}' END,'$.currentIssue')=r.issue_no
    LEFT JOIN article_organizer_evidence_snapshots e ON e.record_id=r.id AND e.article_id=a.id
      AND e.source_id=s.source_id AND e.column_id=s.column_id AND e.issue_no=r.issue_no AND e.issue_key=r.issue_key
      AND e.direction=s.direction AND e.pick_text=r.pick_text AND e.numbers_json=r.numbers_json
      AND (e.source_article_id IS NULL OR e.source_article_id=a.source_article_id)
      AND e.raw_article_deleted=0 AND (e.issue_year IS NULL OR e.issue_year=r.issue_year OR r.issue_year IS NULL)
      AND (e.issue_epoch IS NULL OR e.issue_epoch=t.issue_epoch)
    WHERE ${ruleReady} AND ${visibility} AND r.issue_no=? AND r.mark IN ('prediction','conflict')
      AND s.is_ready=1 AND s.window_span=10 AND s.real_count=10 AND s.recognition_status='recognized' AND ${supportedGameplay}
      AND t.issue_epoch BETWEEN 1 AND ? AND (r.issue_epoch IS NULL OR r.issue_epoch=t.issue_epoch)
    ORDER BY r.issue_no DESC,s.id,r.id,e.id`)
    .bind(issueNo, controlEpoch).all<SqlRow>();

  const candidates = new Map<number, { epochs: Set<number>; records: Map<number, CurrentFrequencyRecord> }>();
  let conflictingYear = false;
  for (const row of result.results ?? []) {
    const issue = Number(row.issueNo), epoch = Number(row.taskEpoch), key = String(row.issueKey ?? '');
    if (!positive(issue) || !positive(epoch) || (issue !== controlIssue && epoch >= controlEpoch)) continue;
    const header = headerYears(String(row.sourceTitle ?? ''), String(row.sourceBody ?? ''), issue);
    if (!header.found || header.years.size > 1) continue;
    const sourceYear = [...header.years][0];
    const recordYear = row.issueYear == null ? undefined : Number(row.issueYear);
    if (issue === controlIssue && epoch === controlEpoch && row.evidenceId != null
      && (row.evidenceYear == null || Number(row.evidenceYear) === sourceYear)
      && sourceYear !== undefined && sourceYear !== confirmedYear
      && (recordYear === undefined || recordYear === sourceYear)
      && [String(issue), `epoch-${epoch}-${issue}`, `${sourceYear}-${issue}`].includes(key)) {
      conflictingYear = true;
      continue;
    }
    if (recordYear !== undefined && recordYear !== confirmedYear) continue;
    if (![String(issue), `epoch-${epoch}-${issue}`, `${confirmedYear}-${issue}`].includes(key)) continue;
    const resolutionYear = taskResolutionYear(row.taskResolution, issue, epoch);
    if ((header.years.size === 1 && !header.years.has(confirmedYear))
      || (resolutionYear !== undefined && resolutionYear !== confirmedYear)
      || (issue !== controlIssue && !header.years.has(confirmedYear) && resolutionYear !== confirmedYear)) continue;
    if (issue === controlIssue && epoch !== controlEpoch && !header.years.has(confirmedYear)) continue;
    const hasEvidence = row.evidenceId != null && (row.evidenceYear == null || Number(row.evidenceYear) === confirmedYear);
    // A task and article alone do not establish an alternative epoch for a
    // record. Only a matching snapshot can make another epoch ambiguous.
    if (!hasEvidence && epoch !== controlEpoch) continue;
    // An unproven prediction must not introduce a second issue key into the
    // frequency builder. Keep explicit conflicts so their series stays blocked.
    if (!hasEvidence && row.mark !== 'conflict') continue;
    const candidate = candidates.get(issue) ?? { epochs: new Set<number>(), records: new Map<number, CurrentFrequencyRecord>() };
    candidate.epochs.add(epoch);
    candidates.set(issue, candidate);
    if (issue === controlIssue && epoch !== controlEpoch) continue;
    const id = Number(row.recordId);
    let record = candidate.records.get(id);
    if (!record) { record = materialize(row); candidate.records.set(id, record); }
    const evidence = hasEvidence ? evidenceFrom(row) : undefined;
    if (evidence && !record.evidence.some(item => item.id === evidence.id)) {
      (record.evidence as CurrentFrequencyEvidence[]).push(evidence);
    }
  }

  if (conflictingYear) return { status: 'ambiguous_issue', rows: [], currentFrequency: { ...buildCurrentNumberFrequency([], issueNo), status: 'ambiguous_issue' } };
  for (const issue of [...candidates.keys()].sort((a, b) => b - a)) {
    const candidate = candidates.get(issue)!;
    if (candidate.epochs.size !== 1 || (issue === controlIssue && !candidate.epochs.has(controlEpoch))) continue;
    const frequency = buildCurrentNumberFrequency([...candidate.records.values()], issue);
    if (frequency.status === 'ok' || frequency.status === 'ambiguous_issue') {
      return { status: frequency.status, issueNo: issue, currentFrequency: frequency, rows: frequency.entries.map(entry => ({ ...entry })) };
    }
  }
  return undefined;
  }

  // An explicit selection is never replaced by a different issue.
  if (requestedIssue !== undefined) return await readIssue(requestedIssue) ?? emptyRead(requestedIssue);

  // The common path touches only the current issue. Candidate discovery
  // reads the issue index without article text and stays inside the ten-issue window.
  const current = await readIssue(currentIssue);
  if (current) return current;
  if (first === currentIssue) return emptyRead(currentIssue);
  const candidates = await env.DB.prepare(`SELECT DISTINCT r.issue_no AS issueNo
    FROM article_organizer_records r INDEXED BY idx_article_organizer_records_no_year
    JOIN article_organizer_series s ON s.id=r.series_id
    WHERE ${visibility} AND r.issue_no BETWEEN ? AND ? AND r.mark IN ('prediction','conflict')
      AND s.is_ready=1 AND s.window_span=10 AND s.real_count=10 AND s.recognition_status='recognized' AND ${supportedGameplay}
    ORDER BY r.issue_no DESC LIMIT 9`).bind(first, currentIssue - 1).all<{ issueNo: number }>();
  for (const candidate of candidates.results ?? []) {
    if (!positive(candidate.issueNo) || candidate.issueNo < first || candidate.issueNo >= currentIssue) continue;
    const read = await readIssue(candidate.issueNo);
    if (read) return read;
  }
  return emptyRead(currentIssue);
}
