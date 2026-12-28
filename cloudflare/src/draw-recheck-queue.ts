import { LOTTERY_ID } from './domain';
import { reverifyAffectedDraws, type DrawReverificationSummary } from './draw-reverification';
import { hasOrganizerClosureView, visibleOrganizerSeries } from './organizer-closure-visibility';

type Database = Pick<D1Database, 'prepare' | 'batch'>;
interface QueueRow { recordId: number; issueNo: number; queueToken: string }

/** One request may attempt at most 100 records, including conflicts. */
export function drawRecheckBudget(value = 100): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 100) throw new Error('invalid_draw_recheck_budget');
  return value;
}

// Match the verifier's candidate eligibility before resolving year evidence.
// The alias is supplied only by our SQL builders.
export function eligibleDrawRecheckRecord(alias: 'r', hasClosure = false): string {
  return `${alias}.mark='observed' AND ${alias}.verification_status IN ('unverified','verified_hit','verified_miss')
    AND EXISTS (SELECT 1 FROM article_organizer_series s JOIN sources src ON src.id=s.source_id
      LEFT JOIN articles a ON a.id=${alias}.article_id AND a.source_id=s.source_id
      WHERE s.id=${alias}.series_id AND s.recognition_status='recognized' AND COALESCE(a.lottery_id,src.lottery_id)=?
        AND ${visibleOrganizerSeries('s', hasClosure)})`;
}

const leaseMs = 120_000;
const maxAttempts = 5;

// Return a bounded diagnostic category without exposing SQL, evidence or tokens.
function recheckFailureCode(cause: unknown): string {
  const message = cause instanceof Error ? cause.message : String(cause);
  if (/quota|daily.*limit|rows.*limit/i.test(message)) return 'd1_quota';
  if (/too many|exceed|limit|subrequest/i.test(message)) return 'runtime_limit';
  if (/timeout|timed out|deadline/i.test(message)) return 'timeout';
  if (/constraint|unique|foreign key/i.test(message)) return 'data_constraint';
  if (/^draw_[a-z_]+$/.test(message)) return message;
  return 'recheck_failed';
}

async function queueCounts(db: Database) {
  const row = await db.prepare(`SELECT
    COALESCE(sum(pending_count>0),0) AS remainingIssues,
    COALESCE(sum(pending_count),0) AS pendingCount,
    COALESCE(sum(failed_count),0) AS failedRecords
    FROM draw_recheck_queue_counts`).first<{ remainingIssues: number; pendingCount: number; failedRecords: number }>();
  return row ?? { remainingIssues: 0, pendingCount: 0, failedRecords: 0 };
}

/** Claim, attempt and acknowledge only the captured versions. An organizer
 * refresh clears the lease and rotates the token, so an old worker cannot
 * remove or reschedule newly queued work. Failed rows remain for manual retry.
 */
export async function consumeDrawRecheckQueue(db: Database, options: { recordBudget?: number; reason?: 'multiline_year_context_retry' } = {}) {
  const budget = drawRecheckBudget(options.recordBudget);
  const owner = crypto.randomUUID();
  const now = Date.now();
  const claim = await db.prepare(`UPDATE draw_recheck_pending_records SET lease_owner=?,lease_until=?
    WHERE record_id IN (SELECT record_id FROM draw_recheck_pending_records
      WHERE state='pending' AND retry_at<=? AND lease_until<=? ${options.reason ? 'AND reason=?' : ''}
      ORDER BY retry_at,record_id LIMIT ?)
    RETURNING record_id AS recordId,issue_no AS issueNo,queue_token AS queueToken`)
    .bind(owner, now + leaseMs, now, now, ...(options.reason ? [options.reason] : []), budget).all<QueueRow>();
  if (!claim.success) throw new Error('draw_recheck_queue_claim_failed');
  const rows = claim.results ?? [];
  let processedRecords = 0;
  let summary: DrawReverificationSummary | undefined;
  let error = false;
  let failureCode: string | null = null;
  if (rows.length) {
    const retry = new Set<number>();
    const completed = new Set<number>();
    try {
      const hasClosure = await hasOrganizerClosureView(db);
      const eligible = await db.prepare(`SELECT r.id,r.issue_no AS issueNo FROM article_organizer_records r
        WHERE r.id IN (SELECT value FROM json_each(?)) AND ${eligibleDrawRecheckRecord('r', hasClosure)}`)
        .bind(JSON.stringify(rows.map((r) => r.recordId)), LOTTERY_ID).all<{ id: number; issueNo: number }>();
      if (!eligible.success) throw new Error('draw_recheck_queue_eligibility_failed');
      const eligibleRows = eligible.results ?? [];
      const eligibleIds = new Set(eligibleRows.map((r) => r.id));
      // Entries whose records are no longer eligible can be acknowledged
      // without creating year-evidence cache rows.
      for (const row of rows) if (!eligibleIds.has(row.recordId)) completed.add(row.recordId);
      const keys = await db.prepare(`SELECT issue_year AS issueYear,issue_no AS issueNo FROM draw_results
        WHERE lottery_id=? AND issue_no IN (SELECT value FROM json_each(?))`)
        .bind(LOTTERY_ID, JSON.stringify([...new Set(eligibleRows.map((r) => r.issueNo))]))
        .all<{ issueYear: number; issueNo: number }>();
      if (!keys.success) throw new Error('draw_recheck_queue_draw_read_failed');
      const issues = keys.results ?? [];
      const present = new Set(issues.map((i) => i.issueNo));
      for (const row of eligibleRows) if (!present.has(row.issueNo)) retry.add(row.id);
      const ids = eligibleRows.filter((r) => present.has(r.issueNo)).map((r) => r.id);
      if (ids.length) {
        summary = await reverifyAffectedDraws(db, issues, { recordIds: ids });
        if (!summary.recordBatch) throw new Error('draw_recheck_missing_batch_result');
        processedRecords = summary.recordBatch.processedIds.length;
        for (const id of [...summary.recordBatch.processedIds, ...summary.recordBatch.missingIds]) completed.add(id);
        for (const id of summary.recordBatch.retryIds) retry.add(id);
      }
    } catch (cause) {
      error = true;
      failureCode = recheckFailureCode(cause);
      for (const row of rows) retry.add(row.recordId);
      completed.clear();
    }
    // Owner and token are both checked. Expired/reclaimed or refreshed rows
    // cannot be acknowledged by an older batch.
    const versions = (ids: Set<number>) => JSON.stringify(rows.filter((r) => ids.has(r.recordId))
      .map((r) => [r.recordId, r.queueToken]));
    const writes: D1PreparedStatement[] = [];
    if (completed.size) writes.push(db.prepare(`DELETE FROM draw_recheck_pending_records
      WHERE record_id IN (SELECT json_extract(value,'$[0]') FROM json_each(?))
        AND lease_owner=? AND EXISTS (SELECT 1 FROM json_each(?) j
        WHERE json_extract(j.value,'$[0]')=record_id AND json_extract(j.value,'$[1]')=queue_token)`)
      .bind(versions(completed), owner, versions(completed)));
    if (retry.size) writes.push(db.prepare(`UPDATE draw_recheck_pending_records SET attempts=attempts+1,
      state=CASE WHEN attempts+1>=? THEN 'failed' ELSE 'pending' END,
      retry_at=?+min(3600000,1000*(1 << min(attempts,12))),lease_owner=NULL,lease_until=0
      WHERE record_id IN (SELECT json_extract(value,'$[0]') FROM json_each(?))
        AND lease_owner=? AND EXISTS (SELECT 1 FROM json_each(?) j
        WHERE json_extract(j.value,'$[0]')=record_id AND json_extract(j.value,'$[1]')=queue_token)`)
      .bind(maxAttempts, Date.now(), versions(retry), owner, versions(retry)));
    if (writes.length) {
      const results = await db.batch(writes);
      if (results.some((r) => !r.success)) throw new Error('draw_recheck_queue_ack_failed');
    }
  }
  const counts = options.reason ? await db.prepare(`SELECT COALESCE(sum(state='pending'),0) AS pendingCount,
    COALESCE(sum(state='failed'),0) AS failedRecords, count(DISTINCT CASE WHEN state='pending' THEN issue_no END) AS remainingIssues
    FROM draw_recheck_pending_records WHERE reason=?`).bind(options.reason)
    .first<{ pendingCount: number; failedRecords: number; remainingIssues: number }>() ??
    { pendingCount: 0, failedRecords: 0, remainingIssues: 0 } : await queueCounts(db);
  return { summary, processedRecords, pendingRecords: counts.pendingCount > 0,
    remainingIssues: counts.remainingIssues, failedRecords: counts.failedRecords, error, failureCode };
}
