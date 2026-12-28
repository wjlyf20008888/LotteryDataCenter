import { LOTTERY_ID } from './domain';
import { reverifyAffectedDraws, type DrawReverificationSummary } from './draw-reverification';
import { hasOrganizerClosureView, visibleOrganizerSeries } from './organizer-closure-visibility';

type Database = Pick<D1Database, 'prepare' | 'batch'>;
interface QueueRow { recordId: number; issueNo: number; queueToken: string }
type FailureStage = 'claim' | 'eligibility' | 'draw_read' | 'verify' | 'acknowledge' | 'counts' | 'queue';
type FailureCategory = 'd1_quota' | 'runtime_limit' | 'timeout' | 'data_constraint' | 'data_conflict' | 'data_limit' | 'invalid_result' | 'unknown';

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

class InvalidQueueResult extends Error {}

// Inspect wrapped D1 errors, but publish only a fixed set of categories.
function recheckFailureCategory(cause: unknown): FailureCategory {
  if (cause instanceof InvalidQueueResult) return 'invalid_result';
  const messages: string[] = [];
  let current: unknown = cause;
  for (let depth = 0; depth < 4 && current != null; depth++) {
    messages.push(current instanceof Error ? current.message : typeof current === 'string' ? current : '');
    current = current instanceof Error ? current.cause : undefined;
  }
  const message = messages.join(' ');
  if (/\bdraw_year_context_(record|evidence|body|draw|corroboration)_limit\b/.test(message)) return 'data_limit';
  if (/\bdraw_year_context_(claim_changed|changed)\b/.test(message)) return 'data_conflict';
  if (/quota|daily.{0,40}(limit|exceed)|rows.{0,20}limit/i.test(message)) return 'd1_quota';
  if (/timeout|timed out|deadline/i.test(message)) return 'timeout';
  if (/too many|exceed|limit|subrequest/i.test(message)) return 'runtime_limit';
  if (/constraint|unique|foreign key/i.test(message)) return 'data_constraint';
  if (/^draw_(year_context_changed|recheck_record_retry|reverification_concurrent_change)$/i.test(message)) return 'data_conflict';
  return 'unknown';
}

// Only known error names can add detail to the public diagnostic code.
function verificationStep(cause: unknown): string | null {
  if (!(cause instanceof Error)) return null;
  const message = cause.message;
  if (/^draw_year_context_(claim_changed|changed|(record|evidence|body|draw|corroboration)_limit)$/.test(message)) return 'year_context';
  if (message === 'draw_year_evidence_resolution_failed') return 'year_evidence';
  if (/^draw_sequence_evidence_(save|checkpoint)_failed$/.test(message)) return 'sequence_evidence';
  if (message === 'draw_identity_backfill_failed') return 'identity';
  if (message === 'draw_reverification_update_failed') return 'update';
  return null;
}

async function queueCounts(db: Database) {
  const row = await db.prepare(`SELECT
    COALESCE(sum(pending_count>0),0) AS remainingIssues,
    COALESCE(sum(pending_count),0) AS pendingCount,
    COALESCE(sum(failed_count),0) AS failedRecords
    FROM draw_recheck_queue_counts`).first<{ remainingIssues: number; pendingCount: number; failedRecords: number }>();
  if (!row) throw new InvalidQueueResult();
  return row;
}

/** Claim, attempt and acknowledge only the captured versions. An organizer
 * refresh clears the lease and rotates the token, so an old worker cannot
 * remove or reschedule newly queued work. Failed rows remain for manual retry.
 */
export async function consumeDrawRecheckQueue(db: Database, options: { recordBudget?: number; reason?: 'multiline_year_context_retry' } = {}) {
  const budget = drawRecheckBudget(options.recordBudget);
  const owner = crypto.randomUUID();
  const now = Date.now();
  let processedRecords = 0;
  let summary: DrawReverificationSummary | undefined;
  let error = false;
  let failureCode: string | null = null;
  let failureStage: FailureStage | null = null;
  const reportFailure = (stage: FailureStage, cause: unknown) => {
    const category = recheckFailureCategory(cause);
    error = true;
    failureStage = stage;
    const step = stage === 'verify' ? verificationStep(cause) : null;
    failureCode = `${stage}_${step ? `${step}_` : ''}${category}`;
    return category;
  };
  const result = (counts?: { pendingCount: number; remainingIssues: number; failedRecords: number }) => ({
    summary, processedRecords, pendingRecords: counts ? counts.pendingCount > 0 : true,
    remainingIssues: counts?.remainingIssues ?? null, failedRecords: counts?.failedRecords ?? null,
    error, failureCode, failureStage,
  });
  let rows: QueueRow[];
  try {
    // After a batch fails, claim one previously attempted record at a time.
    // The lease and selection occur in the same statement.
    const claim = await db.prepare(`WITH candidates AS MATERIALIZED (
      SELECT record_id,attempts,retry_at FROM draw_recheck_pending_records
      WHERE state='pending' AND retry_at<=? AND lease_until<=? ${options.reason ? 'AND reason=?' : ''}
      ORDER BY retry_at,record_id LIMIT ?)
      UPDATE draw_recheck_pending_records SET lease_owner=?,lease_until=?
      WHERE record_id IN (SELECT record_id FROM candidates WHERE
        CASE WHEN EXISTS (SELECT 1 FROM candidates WHERE attempts>0)
          THEN record_id=(SELECT record_id FROM candidates WHERE attempts>0 ORDER BY retry_at,record_id LIMIT 1)
          ELSE 1 END)
      RETURNING record_id AS recordId,issue_no AS issueNo,queue_token AS queueToken`)
      .bind(now, now, ...(options.reason ? [options.reason] : []), budget, owner, now + leaseMs).all<QueueRow>();
    if (!claim.success || !Array.isArray(claim.results)) throw new InvalidQueueResult();
    rows = claim.results;
  } catch (cause) {
    reportFailure('claim', cause);
    return result();
  }
  if (rows.length) {
    const retry = new Set<number>();
    const completed = new Set<number>();
    let stage: FailureStage = 'eligibility';
    let deferWithoutAttempt = false;
    try {
      const hasClosure = await hasOrganizerClosureView(db);
      const eligible = await db.prepare(`SELECT r.id,r.issue_no AS issueNo FROM article_organizer_records r
        WHERE r.id IN (SELECT value FROM json_each(?)) AND ${eligibleDrawRecheckRecord('r', hasClosure)}`)
        .bind(JSON.stringify(rows.map((r) => r.recordId)), LOTTERY_ID).all<{ id: number; issueNo: number }>();
      if (!eligible.success || !Array.isArray(eligible.results)) throw new InvalidQueueResult();
      const eligibleRows = eligible.results;
      const eligibleIds = new Set(eligibleRows.map((r) => r.id));
      // Entries whose records are no longer eligible can be acknowledged
      // without creating year-evidence cache rows.
      for (const row of rows) if (!eligibleIds.has(row.recordId)) completed.add(row.recordId);
      stage = 'draw_read';
      const keys = await db.prepare(`SELECT issue_year AS issueYear,issue_no AS issueNo FROM draw_results
        WHERE lottery_id=? AND issue_no IN (SELECT value FROM json_each(?))`)
        .bind(LOTTERY_ID, JSON.stringify([...new Set(eligibleRows.map((r) => r.issueNo))]))
        .all<{ issueYear: number; issueNo: number }>();
      if (!keys.success || !Array.isArray(keys.results)) throw new InvalidQueueResult();
      const issues = keys.results;
      const present = new Set(issues.map((i) => i.issueNo));
      for (const row of eligibleRows) if (!present.has(row.issueNo)) retry.add(row.id);
      const ids = eligibleRows.filter((r) => present.has(r.issueNo)).map((r) => r.id);
      if (ids.length) {
        stage = 'verify';
        summary = await reverifyAffectedDraws(db, issues, { recordIds: ids });
        const batch = summary.recordBatch;
        if (!batch || !Array.isArray(batch.requestedIds) || !Array.isArray(batch.processedIds)
          || !Array.isArray(batch.missingIds) || !Array.isArray(batch.retryIds)) throw new InvalidQueueResult();
        const requested = new Set(ids);
        const returned = new Set(batch.requestedIds);
        if (returned.size !== requested.size || batch.requestedIds.length !== requested.size
          || ids.some((id) => !returned.has(id))
          || [...batch.processedIds, ...batch.missingIds, ...batch.retryIds].some((id) => !requested.has(id)))
          throw new InvalidQueueResult();
        const failed = new Set([...batch.missingIds, ...batch.retryIds]);
        const processed = new Set(batch.processedIds);
        // A missing or unaccounted-for record must be retried, never acknowledged.
        for (const id of ids) if (!processed.has(id)) failed.add(id);
        for (const id of failed) retry.add(id);
        for (const id of processed) if (!failed.has(id)) completed.add(id);
        processedRecords = completed.size - rows.filter((r) => !eligibleIds.has(r.recordId)).length;
      }
    } catch (cause) {
      const category = reportFailure(stage, cause);
      // Infrastructure failures before verification affect the whole claim.
      // A single record that still hits a runtime limit can be retried later.
      deferWithoutAttempt = category === 'd1_quota' || stage !== 'verify'
        || (rows.length === 1 && (category === 'runtime_limit' || category === 'timeout'));
      for (const row of rows) retry.add(row.recordId);
      completed.clear();
      processedRecords = 0;
      summary = undefined;
    }
    // Owner and token are both checked. Expired/reclaimed or refreshed rows
    // cannot be acknowledged by an older batch.
    const versions = (ids: Set<number>) => JSON.stringify(rows.filter((r) => ids.has(r.recordId))
      .map((r) => [r.recordId, r.queueToken]));
    try {
      const writes: D1PreparedStatement[] = [];
      if (completed.size) writes.push(db.prepare(`DELETE FROM draw_recheck_pending_records
        WHERE record_id IN (SELECT json_extract(value,'$[0]') FROM json_each(?))
          AND lease_owner=? AND EXISTS (SELECT 1 FROM json_each(?) j
          WHERE json_extract(j.value,'$[0]')=record_id AND json_extract(j.value,'$[1]')=queue_token)`)
        .bind(versions(completed), owner, versions(completed)));
      if (retry.size && deferWithoutAttempt) writes.push(db.prepare(`UPDATE draw_recheck_pending_records
        SET retry_at=?+60000,lease_owner=NULL,lease_until=0
        WHERE record_id IN (SELECT json_extract(value,'$[0]') FROM json_each(?))
          AND lease_owner=? AND EXISTS (SELECT 1 FROM json_each(?) j
          WHERE json_extract(j.value,'$[0]')=record_id AND json_extract(j.value,'$[1]')=queue_token)`)
        .bind(Date.now(), versions(retry), owner, versions(retry)));
      if (retry.size && !deferWithoutAttempt) writes.push(db.prepare(`UPDATE draw_recheck_pending_records SET attempts=attempts+1,
        state=CASE WHEN attempts+1>=? THEN 'failed' ELSE 'pending' END,
        retry_at=?+min(3600000,1000*(1 << min(attempts,12))),lease_owner=NULL,lease_until=0
        WHERE record_id IN (SELECT json_extract(value,'$[0]') FROM json_each(?))
          AND lease_owner=? AND EXISTS (SELECT 1 FROM json_each(?) j
          WHERE json_extract(j.value,'$[0]')=record_id AND json_extract(j.value,'$[1]')=queue_token)`)
        .bind(maxAttempts, Date.now(), versions(retry), owner, versions(retry)));
      if (writes.length) {
        const results = await db.batch(writes);
        if (results.length !== writes.length || results.some((r) => !r.success)) throw new InvalidQueueResult();
      }
    } catch (cause) {
      processedRecords = 0;
      summary = undefined;
      reportFailure('acknowledge', cause);
      return result();
    }
  }
  try {
    const counts = options.reason ? await db.prepare(`SELECT COALESCE(sum(state='pending'),0) AS pendingCount,
      COALESCE(sum(state='failed'),0) AS failedRecords, count(DISTINCT CASE WHEN state='pending' THEN issue_no END) AS remainingIssues
      FROM draw_recheck_pending_records WHERE reason=?`).bind(options.reason)
      .first<{ pendingCount: number; failedRecords: number; remainingIssues: number }>() : await queueCounts(db);
    if (!counts) throw new InvalidQueueResult();
    // A drained queue with exhausted records still needs attention.
    if (!error && !counts.pendingCount && counts.failedRecords > 0) {
      error = true;
      failureStage = 'queue';
      failureCode = 'queue_retry_exhausted';
    }
    return result(counts);
  } catch (cause) {
    reportFailure('counts', cause);
    return result();
  }
}
