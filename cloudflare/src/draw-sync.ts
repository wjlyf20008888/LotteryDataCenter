import { beijingDate, LOTTERY_ID, type Env } from './domain';
import { persistCurrentIssueState } from './current-issue';
import { fetchDrawHistory, fetchLatestDraw, type DrawFeedOptions, type DrawFeedRecord } from './draw-feed';
import { persistDrawResult } from './draw-persistence';
import { recheckStoredDrawPage, recheckStoredDraws } from './draw-recheck';
import type { AffectedDrawIssue, DrawReverificationSummary } from './draw-reverification';
import { createD1UsageTracker, recordResourceUsage, summarizeD1Usage } from './resource-monitor';

export interface DrawSyncResult {
  status: 'completed' | 'partial';
  latestIssue: string;
  latestNumbers: number[];
  sourceVerified: boolean | null;
  source: string;
  inserted: number;
  unchanged: number;
  conflicts: number;
  verificationUpdated: number;
  supplementalUpdated: number;
  provisionalUpdated: number;
  verificationMatched: number;
  verificationSkipped: number;
  unverifiedDrawRecords: number;
  unprovenTiming: number;
  unresolvedLegacyRecords: number;
  /** Manual continuation when the per-request verification budget is exhausted. */
  recheckContinuation?: AffectedDrawIssue & { afterRecordId: number };
  errors: string[];
  rowsRead: number;
  rowsWritten: number;
  queries: number;
  durationMs: number;
}

// These are existing Preview cron schedules. Collection switches are independent.
export function shouldSyncLotteryDraws(cron: string): boolean {
  return cron === '36 13 * * *' || cron === '0 18 * * *';
}

const feedReasons = new Set([
  'timeout', 'network', 'json', 'invalid_timeout', 'response_too_large',
  'empty_response', 'invalid_response', 'upstream_error', 'invalid_record',
  'invalid_type', 'invalid_issue', 'invalid_time', 'issue_year_mismatch',
  'invalid_numbers', 'duplicate_issue', 'history_year_mismatch', 'invalid_year',
  'invalid_limit', 'invalid_history_url', 'future_draw', 'no_completed_draw',
]);

/** Only known codes can cross the sync boundary. Upstream and DB messages may contain secrets. */
function feedFailure(stage: 'latest' | 'history', error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  const reason = message.startsWith('draw_feed_') ? message.slice('draw_feed_'.length) : '';
  const safeReason = feedReasons.has(reason) || /^http_[1-5]\d{2}$/u.test(reason) ? reason : 'unavailable';
  return `draw_sync_${stage}_${safeReason}`;
}

async function databaseStage<T>(
  stage: 'draw' | 'current_issue' | 'reverification',
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation();
  } catch {
    throw new Error(`draw_sync_db_${stage}`);
  }
}

function isPastDraw(draw: DrawFeedRecord, now: Date): boolean {
  return Number.isFinite(Date.parse(draw.openTime)) && Date.parse(draw.openTime) <= now.getTime();
}

/** Limit a sync invocation to ten candidate records across pending issues.
 * Completed checkpoints are inspected without reading organizer snapshots. */
async function boundedDrawRecheck(db: D1Database, issues: AffectedDrawIssue[]): Promise<{
  summary: DrawReverificationSummary; continuation?: AffectedDrawIssue & { afterRecordId: number };
}> {
  if (!issues.length) return { summary: await recheckStoredDraws(db, []) };
  const pending = await db.prepare(`SELECT d.issue_year AS issueYear,d.issue_no AS issueNo,
      (SELECT count(*) FROM (SELECT 1 FROM article_organizer_records r WHERE r.issue_no=d.issue_no LIMIT 11)) AS candidates
    FROM draw_results d JOIN json_each(?) k ON d.issue_year=json_extract(k.value,'$.issueYear')
      AND d.issue_no=json_extract(k.value,'$.issueNo')
    LEFT JOIN draw_recheck_checkpoints p ON p.issue_id=d.id
    WHERE d.lottery_id=? AND (p.issue_id IS NULL OR p.draw_updated_at IS NOT d.updated_at
      OR p.corroboration_count IS NOT (SELECT count(*) FROM draw_source_corroborations c WHERE c.issue_id=d.id
        AND c.lottery_id=d.lottery_id AND c.issue_year=d.issue_year AND c.issue_no=d.issue_no AND c.draw_date=d.draw_date
        AND c.numbers_json=CASE WHEN json_valid(d.numbers_json) THEN json(d.numbers_json) ELSE '' END)
      OR p.corroboration_updated_at IS NOT (SELECT max(c.reviewed_at) FROM draw_source_corroborations c WHERE c.issue_id=d.id
        AND c.lottery_id=d.lottery_id AND c.issue_year=d.issue_year AND c.issue_no=d.issue_no AND c.draw_date=d.draw_date
        AND c.numbers_json=CASE WHEN json_valid(d.numbers_json) THEN json(d.numbers_json) ELSE '' END))
    ORDER BY CAST(k.key AS INTEGER)`).bind(JSON.stringify(issues), LOTTERY_ID).all<AffectedDrawIssue & { candidates: number }>();
  const work = pending.results ?? [];
  if (!work.length) return { summary: await recheckStoredDraws(db, issues) };
  const first = work[0];
  const key = { issueYear: first.issueYear, issueNo: first.issueNo };
  if (first.candidates > 10) {
    const page = await recheckStoredDrawPage(db, key);
    const next = work[1];
    const continuation = page.hasMore && page.nextAfterRecordId !== null ? { ...key, afterRecordId: page.nextAfterRecordId }
      : next ? { issueYear: next.issueYear, issueNo: next.issueNo, afterRecordId: 0 } : undefined;
    return { summary: page.summary, ...(continuation ? { continuation } : {}) };
  }
  const selected: AffectedDrawIssue[] = [];
  let count = 0;
  for (const item of work) {
    if (count + item.candidates > 10) break;
    selected.push({ issueYear: item.issueYear, issueNo: item.issueNo });
    count += item.candidates;
  }
  const result = await recheckStoredDraws(db, selected);
  const next = work[selected.length];
  return { summary: result, ...(next ? { continuation: { issueYear: next.issueYear, issueNo: next.issueNo, afterRecordId: 0 } } : {}) };
}

/** Sync only confirmed source observations and the identities used by the recent organizer window. */
export async function syncLotteryDraws(
  env: Pick<Env, 'DB' | 'CURRENT_ISSUE_API_URL'>,
  now = new Date(),
  options: DrawFeedOptions = {},
): Promise<DrawSyncResult> {
  const started = Date.now();
  const tracker = createD1UsageTracker(env.DB);
  const db = tracker.db;
  const errors: string[] = [];
  let latestFromLive = true;
  let fallbackHistory: DrawFeedRecord[] | undefined;
  let latest: DrawFeedRecord;
  try {
    latest = await fetchLatestDraw({ ...options, latestUrl: options.latestUrl ?? env.CURRENT_ISSUE_API_URL });
    if (!isPastDraw(latest, now)) throw new Error('draw_feed_future_draw');
  } catch (error) {
    latestFromLive = false;
    errors.push(feedFailure('latest', error));
    try {
      fallbackHistory = await fetchDrawHistory(Number(beijingDate(now).slice(0, 4)), { ...options, limit: 12 });
      const candidate = fallbackHistory.find((draw) => isPastDraw(draw, now));
      if (!candidate) throw new Error('draw_feed_no_completed_draw');
      latest = candidate;
    } catch (historyError) {
      // Preserve both safe stage codes when neither source can supply a draw.
      throw new Error(`${errors[0]}__${feedFailure('history', historyError).slice('draw_sync_'.length)}`);
    }
  }

  const result: DrawSyncResult = {
    status: 'completed', latestIssue: latest.issueKey, latestNumbers: latest.orderedNumbers, sourceVerified: latest.sourceVerified, source: latest.source,
    inserted: 0, unchanged: 0, conflicts: 0, verificationUpdated: 0, supplementalUpdated: 0, provisionalUpdated: 0, verificationMatched: 0,
    verificationSkipped: 0, unverifiedDrawRecords: 0, unprovenTiming: 0, unresolvedLegacyRecords: 0, errors, rowsRead: 0, rowsWritten: 0, queries: 0, durationMs: 0,
  };
  const saved = new Map<string, DrawFeedRecord>();
  async function save(draw: DrawFeedRecord): Promise<void> {
    if (!isPastDraw(draw, now)) return;
    const identity = `${draw.issueYear}-${draw.issueNo}`;
    if (saved.has(identity)) return;
    const outcome = await databaseStage('draw', () => persistDrawResult(db, {
      lotteryId: LOTTERY_ID, issueNo: draw.issueNo, issueYear: draw.issueYear, drawDate: draw.drawDate, drawTime: draw.openTime,
      numbers: draw.orderedNumbers, source: draw.source, sourceVerified: draw.sourceVerified,
    }));
    result[outcome.status === 'inserted' ? 'inserted' : outcome.status === 'unchanged' ? 'unchanged' : 'conflicts']++;
    if (outcome.status !== 'conflict') saved.set(identity, draw);
  }
  // Request the recent draw window, including the preceding year only when
  // the current year has not yet accumulated ten completed draws.
  const latestKey = `${latest.issueYear}-${latest.issueNo}`;
  const window = new Map<string, DrawFeedRecord>([[latestKey, latest]]);
  let latestConflict = false;
  let latestStale = false;
  try {
    for (const draw of fallbackHistory ?? await fetchDrawHistory(latest.issueYear, { ...options, limit: 12 })) {
      const key = `${draw.issueYear}-${draw.issueNo}`;
      if (key === latestKey) {
        if (draw.drawDate !== latest.drawDate || draw.orderedNumbers.join() !== latest.orderedNumbers.join()) {
          latestConflict = true;
          window.delete(latestKey);
          errors.push('draw_feed_conflicting_sources');
        }
        continue;
      }
      if (isPastDraw(draw, now) && draw.issueNo > latest.issueNo && !latestStale) {
        // The history endpoint may have advanced before the latest endpoint.
        // Keep the observation but do not advance the current issue from it.
        latestStale = true;
        errors.push('draw_feed_latest_stale');
      }
      if (isPastDraw(draw, now) && Date.parse(draw.openTime) <= Date.parse(latest.openTime)) {
        if (!window.has(key)) window.set(key, draw);
      }
    }
    if (window.size < 10 && latest.issueNo < 10) {
      for (const draw of await fetchDrawHistory(latest.issueYear - 1, { ...options, limit: 12 })) {
        if (isPastDraw(draw, now)) window.set(`${draw.issueYear}-${draw.issueNo}`, draw);
      }
    }
  } catch (error) {
    errors.push(feedFailure('history', error));
  }
  const recent = [...window.values()].sort((a, b) => Date.parse(b.openTime) - Date.parse(a.openTime)).slice(0, 10);
  for (const draw of recent) await save(draw);
  // Advance only after the latest observation has passed source and storage
  // conflict checks. A stale observation or year boundary must not invent an issue.
  const dayDelta = (Date.parse(`${beijingDate(now)}T00:00:00Z`) - Date.parse(`${latest.drawDate}T00:00:00Z`)) / 86_400_000;
  if (latestFromLive && !latestConflict && !latestStale && saved.has(latestKey) && dayDelta >= 0 && dayDelta <= 2
    && Number(beijingDate(now).slice(0, 4)) === latest.issueYear && latest.issueNo < 999) {
    await databaseStage('current_issue', () => persistCurrentIssueState({ DB: db }, {
      latestDrawIssue: latest.issueNo, targetIssue: latest.issueNo + 1, openTime: latest.openTime,
      latestDrawDate: latest.drawDate, resolvedAt: now.toISOString(),
      basis: 'next-scheduled-after-latest-draw', source: latest.source,
    }));
  }
  const wanted = new Set(recent.map((draw) => `${draw.issueYear}-${draw.issueNo}`));
  // Checkpoints retain interrupted work while avoiding repeated scans for
  // unchanged draws that were already checked successfully.
  const affected = [...saved.values()].map((draw) => ({ issueNo: draw.issueNo, issueYear: draw.issueYear }));
  const recheck = await databaseStage('reverification', () => boundedDrawRecheck(db, affected));
  const verification = recheck.summary;
  if (recheck.continuation) {
    result.recheckContinuation = recheck.continuation;
    errors.push('draw_recheck_pending');
  }
  result.verificationUpdated = verification.updated;
  result.supplementalUpdated = verification.supplementalUpdated;
  result.provisionalUpdated = verification.provisionalUpdated;
  result.verificationMatched = verification.matchedRecords;
  result.verificationSkipped = verification.skipped + verification.concurrentChanges;
  result.unverifiedDrawRecords = verification.unverifiedDrawRecords;
  result.unprovenTiming = verification.unprovenTiming;
  result.unresolvedLegacyRecords = verification.unresolvedLegacyRecords;
  if (errors.length || result.conflicts || [...wanted].some((key) => !saved.has(key))) result.status = 'partial';
  const usage = summarizeD1Usage(tracker.results);
  result.rowsRead = usage.rowsRead;
  result.rowsWritten = usage.rowsWritten;
  result.queries = tracker.calls;
  result.durationMs = Date.now() - started;
  await recordResourceUsage(env, 'lottery.draw.sync', tracker.results, new Date(started).toISOString(), result.status, {
    latestIssue: result.latestIssue, inserted: result.inserted, conflicts: result.conflicts,
    verificationUpdated: result.verificationUpdated, unverifiedDrawRecords: result.unverifiedDrawRecords, sourceVerified: result.sourceVerified,
  });
  return result;
}
