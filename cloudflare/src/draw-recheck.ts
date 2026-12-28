import { LOTTERY_ID } from './domain';
import { reverifyAffectedDraws, type AffectedDrawIssue, type DrawReverificationSummary } from './draw-reverification';
import { consumeDrawRecheckQueue, drawRecheckBudget, eligibleDrawRecheckRecord } from './draw-recheck-queue';

type Database = Pick<D1Database, 'prepare' | 'batch'>;
export interface DrawRecheckOptions { recordBudget?: number; drainQueue?: boolean }
// Optional progress fields preserve compatibility with existing sync consumers
// that only use the original summary. The implementation always supplies them.
export interface DrawRecheckResult extends DrawReverificationSummary {
  checkedIssues: number; skippedIssues: number; processedRecords?: number;
  pendingRecords?: boolean; remainingIssues?: number; failedIssues?: number; failedRecords?: number;
  nextCursor?: string | null; drainPending?: boolean; drainFailed?: boolean;
}

interface DrawState {
  id: number; issueYear: number; issueNo: number; updatedAt: string;
  evidenceCount: number; evidenceUpdatedAt: string | null;
  checkpointDraw: string | null; checkpointCount: number | null;
  checkpointEvidence: string | null; checkpointAt: string | null;
  generation: string | null; cursorId: number | null; upperId: number | null;
  progressDraw: string | null; progressCount: number | null; progressEvidence: string | null;
  progressCheckpoint: string | null; progressState: 'pending' | 'failed' | null;
  retryAt: number | null; leaseUntil: number | null; attempts: number | null;
}

const evidenceMatch = `c.issue_id=d.id AND c.lottery_id=d.lottery_id AND c.issue_year=d.issue_year
  AND c.issue_no=d.issue_no AND c.draw_date=d.draw_date
  AND c.numbers_json=CASE WHEN json_valid(d.numbers_json) THEN json(d.numbers_json) ELSE '' END`;
const leaseMs = 120_000;
const maxAttempts = 5;
const token = () => crypto.randomUUID();

function validate(issues: readonly AffectedDrawIssue[]): AffectedDrawIssue[] {
  if (issues.length > 10 || issues.some((i) => !Number.isSafeInteger(i.issueYear) || i.issueYear < 2000 || i.issueYear > 2100
    || !Number.isSafeInteger(i.issueNo) || i.issueNo < 1 || i.issueNo > 9999)) throw new Error('invalid_draw_recheck_scope');
  return [...new Map(issues.map((i) => [`${i.issueYear}:${i.issueNo}`, i])).values()];
}

function currentProgress(row: DrawState): boolean {
  return row.generation !== null && row.progressDraw === row.updatedAt && row.progressCount === row.evidenceCount
    && row.progressEvidence === row.evidenceUpdatedAt && row.progressCheckpoint === row.checkpointAt;
}

function currentCheckpoint(row: DrawState): boolean {
  return row.checkpointDraw === row.updatedAt && row.checkpointCount === row.evidenceCount
    && row.checkpointEvidence === row.evidenceUpdatedAt;
}

async function readStates(db: Database, issues: readonly AffectedDrawIssue[]): Promise<DrawState[]> {
  if (!issues.length) return [];
  const result = await db.prepare(`SELECT d.id,d.issue_year AS issueYear,d.issue_no AS issueNo,d.updated_at AS updatedAt,
    (SELECT count(*) FROM draw_source_corroborations c WHERE ${evidenceMatch}) AS evidenceCount,
    (SELECT max(c.reviewed_at) FROM draw_source_corroborations c WHERE ${evidenceMatch}) AS evidenceUpdatedAt,
    p.draw_updated_at AS checkpointDraw,p.corroboration_count AS checkpointCount,
    p.corroboration_updated_at AS checkpointEvidence,p.checked_at AS checkpointAt,
    g.generation,g.cursor_id AS cursorId,g.upper_id AS upperId,g.draw_updated_at AS progressDraw,
    g.corroboration_count AS progressCount,g.corroboration_updated_at AS progressEvidence,
    g.checkpoint_at AS progressCheckpoint,g.state AS progressState,g.retry_at AS retryAt,g.lease_until AS leaseUntil,g.attempts
    FROM json_each(?) k JOIN draw_results d ON d.lottery_id=?
      AND d.issue_year=json_extract(k.value,'$.issueYear') AND d.issue_no=json_extract(k.value,'$.issueNo')
    LEFT JOIN draw_recheck_checkpoints p ON p.issue_id=d.id
    LEFT JOIN draw_recheck_progress g ON g.issue_id=d.id ORDER BY d.issue_year DESC,d.issue_no DESC`)
    .bind(JSON.stringify(issues), LOTTERY_ID).all<DrawState>();
  if (!result.success) throw new Error('draw_recheck_read_failed');
  return result.results ?? [];
}

async function startProgress(db: Database, row: DrawState): Promise<void> {
  // The generation comparison prevents a concurrent initializer from replacing
  // newer progress. The final checkpoint also fences the draw and evidence.
  await db.prepare(`INSERT INTO draw_recheck_progress
    (issue_id,issue_no,generation,cursor_id,upper_id,draw_updated_at,corroboration_count,corroboration_updated_at,checkpoint_at)
    VALUES(?,?,?,0,COALESCE((SELECT max(id) FROM article_organizer_records),0),?,?,?,?)
    ON CONFLICT(issue_id) DO UPDATE SET generation=excluded.generation,cursor_id=0,upper_id=excluded.upper_id,
      draw_updated_at=excluded.draw_updated_at,corroboration_count=excluded.corroboration_count,
      corroboration_updated_at=excluded.corroboration_updated_at,checkpoint_at=excluded.checkpoint_at,
      lease_owner=NULL,lease_until=0,attempts=0,retry_at=0,state='pending'
    WHERE draw_recheck_progress.generation=? AND draw_recheck_progress.lease_until<=?`)
    .bind(row.id, row.issueNo, token(), row.updatedAt, row.evidenceCount, row.evidenceUpdatedAt,
      row.checkpointAt, row.generation, Date.now()).run();
}

async function releaseFailure(db: Database, id: number, generation: string, owner: string): Promise<void> {
  const now = Date.now();
  await db.prepare(`UPDATE draw_recheck_progress SET attempts=attempts+1,
    state=CASE WHEN attempts+1>=? THEN 'failed' ELSE 'pending' END,
    retry_at=?+min(3600000,1000*(1 << min(attempts,12))),lease_owner=NULL,lease_until=0
    WHERE issue_id=? AND generation=? AND lease_owner=?`)
    .bind(maxAttempts, now, id, generation, owner).run();
}

async function finishProgress(db: Database, id: number, generation: string, owner: string): Promise<void> {
  const checkedAt = `recheck:${token()}`;
  const result = await db.batch([
    db.prepare(`INSERT INTO draw_recheck_checkpoints
      (issue_id,draw_updated_at,corroboration_count,corroboration_updated_at,checked_at)
      SELECT d.id,d.updated_at,g.corroboration_count,g.corroboration_updated_at,?
      FROM draw_recheck_progress g JOIN draw_results d ON d.id=g.issue_id
      WHERE g.issue_id=? AND g.generation=? AND g.lease_owner=?
        AND d.updated_at=g.draw_updated_at
        AND (SELECT checked_at FROM draw_recheck_checkpoints WHERE issue_id=d.id) IS g.checkpoint_at
        AND (SELECT count(*) FROM draw_source_corroborations c WHERE ${evidenceMatch})=g.corroboration_count
        AND (SELECT max(c.reviewed_at) FROM draw_source_corroborations c WHERE ${evidenceMatch}) IS g.corroboration_updated_at
      ON CONFLICT(issue_id) DO UPDATE SET draw_updated_at=excluded.draw_updated_at,
        corroboration_count=excluded.corroboration_count,corroboration_updated_at=excluded.corroboration_updated_at,
        checked_at=excluded.checked_at`).bind(checkedAt, id, generation, owner),
    db.prepare(`DELETE FROM draw_recheck_progress WHERE issue_id=? AND generation=? AND lease_owner=?
      AND EXISTS (SELECT 1 FROM draw_recheck_checkpoints WHERE issue_id=? AND checked_at=?)`)
      .bind(id, generation, owner, id, checkedAt),
  ]);
  if (result.some((r) => !r.success || r.meta.changes !== 1)) throw new Error('draw_recheck_checkpoint_changed');
}

function addSummary(total: DrawReverificationSummary, part: DrawReverificationSummary): void {
  for (const key of ['matchedRecords','updated','unchanged','skipped','concurrentChanges','unresolvedLegacyRecords',
    'identityBackfilled','identityCollisions','unprovenTiming','unverifiedDrawRecords','corroboratedIssues',
    'conflictingCorroborationIssues','unknownCorroborationIssues','supplementalUpdated','supplementalUnchanged',
    'provisionalUpdated','provisionalUnchanged'] as const) total[key] += part[key];
}

/**
 * Recheck at most recordBudget records per request. Server-side progress is
 * authoritative. A force request starts completed/failed work again; callers
 * resume with force=false. An unresolved year is an attempted terminal result.
 */
async function recheckScope(
  db: Database, issues: readonly AffectedDrawIssue[], force = false, options: DrawRecheckOptions = {},
) {
  const unique = validate(issues);
  const budget = drawRecheckBudget(options.recordBudget);
  const summary = await reverifyAffectedDraws(db, []);
  summary.requestedIssues = unique.length;
  let checkedIssues = 0;
  let skippedIssues = 0;
  let processedRecords = 0;
  let examined = 0;
  const states = await readStates(db, unique);
  skippedIssues = unique.length - states.length;
  for (const row of states) {
    const active = currentProgress(row);
    if (!force && !active && currentCheckpoint(row)) {
      skippedIssues++;
      if (row.generation) await db.prepare(`DELETE FROM draw_recheck_progress
        WHERE issue_id=? AND generation=? AND lease_until<=?`).bind(row.id, row.generation, Date.now()).run();
      continue;
    }
    if (!active) await startProgress(db, row);
    if (active && force && (row.progressState === 'failed' || (row.attempts ?? 0) > 0)) {
      // Explicit retry preserves the last durable cursor.
      await db.prepare(`UPDATE draw_recheck_progress SET state='pending',attempts=0,retry_at=0,
        lease_owner=NULL,lease_until=0 WHERE issue_id=? AND generation=? AND lease_until<=?`)
        .bind(row.id, row.generation, Date.now()).run();
    }
    if (active && row.progressState === 'failed' && !force) continue;
    if (examined >= budget) continue;
    // Reload after initialization so a concurrent initializer's generation wins.
    const state = (await readStates(db, [row]))[0];
    if (!state?.generation || !currentProgress(state) || state.progressState !== 'pending'
      || (state.retryAt ?? 0) > Date.now() || (state.leaseUntil ?? 0) > Date.now()) continue;
    const owner = token();
    const [claim] = await db.batch([db.prepare(`UPDATE draw_recheck_progress SET lease_owner=?,lease_until=?
      WHERE issue_id=? AND generation=? AND state='pending' AND retry_at<=? AND lease_until<=?`)
      .bind(owner, Date.now() + leaseMs, state.id, state.generation, Date.now(), Date.now())]);
    if (claim.meta.changes !== 1) continue;
    try {
      // The extra row tells us whether the captured range is complete.
      const limit = budget - examined;
      const idsResult = await db.prepare(`SELECT r.id,q.queue_token AS queueToken FROM article_organizer_records r
        LEFT JOIN draw_recheck_pending_records q ON q.record_id=r.id AND (q.lease_owner IS NULL OR q.lease_until<=?)
        WHERE r.issue_no=? AND r.id>? AND r.id<=? AND (r.issue_year=? OR r.issue_year IS NULL)
          AND ${eligibleDrawRecheckRecord('r')}
        ORDER BY r.id LIMIT ?`).bind(Date.now(), state.issueNo, state.cursorId ?? 0, state.upperId ?? 0, state.issueYear, LOTTERY_ID, limit + 1)
        .all<{ id: number; queueToken: string | null }>();
      const allIds = (idsResult.results ?? []).map((r) => r.id);
      const ids = allIds.slice(0, limit);
      examined += ids.length;
      if (ids.length) {
        const part = await reverifyAffectedDraws(db, [state], { recordIds: ids });
        if (!part.recordBatch) throw new Error('draw_recheck_missing_batch_result');
        addSummary(summary, part);
        processedRecords += part.recordBatch.processedIds.length;
        const acknowledged = new Set([...part.recordBatch.processedIds, ...part.recordBatch.missingIds]);
        const versions = (idsResult.results ?? []).filter((r) => r.queueToken && acknowledged.has(r.id))
          .map((r) => [r.id, r.queueToken]);
        if (versions.length) await db.prepare(`DELETE FROM draw_recheck_pending_records
          WHERE record_id IN (SELECT json_extract(value,'$[0]') FROM json_each(?))
            AND (lease_owner IS NULL OR lease_until<=?) AND EXISTS (SELECT 1 FROM json_each(?) j
              WHERE json_extract(j.value,'$[0]')=record_id AND json_extract(j.value,'$[1]')=queue_token)`)
          .bind(JSON.stringify(versions), Date.now(), JSON.stringify(versions)).run();
        const retry = new Set(part.recordBatch.retryIds);
        const firstRetry = ids.findIndex((id) => retry.has(id));
        if (firstRetry >= 0) {
          if (firstRetry > 0) await db.prepare(`UPDATE draw_recheck_progress SET cursor_id=? WHERE issue_id=? AND generation=? AND lease_owner=?`)
            .bind(ids[firstRetry - 1], state.id, state.generation, owner).run();
          throw new Error('draw_recheck_record_retry');
        }
      }
      if (allIds.length <= limit) {
        await finishProgress(db, state.id, state.generation, owner);
        checkedIssues++;
      } else {
        const advanced = await db.prepare(`UPDATE draw_recheck_progress SET cursor_id=?,attempts=0,retry_at=0,
          lease_owner=NULL,lease_until=0 WHERE issue_id=? AND generation=? AND lease_owner=?`)
          .bind(ids[ids.length - 1], state.id, state.generation, owner).run();
        if (advanced.meta.changes !== 1) throw new Error('draw_recheck_lease_changed');
      }
    } catch (error) {
      await releaseFailure(db, state.id, state.generation, owner);
      throw error;
    }
  }
  const final = await readStates(db, unique);
  const pending = final.filter((r) => currentProgress(r) && r.progressState === 'pending');
  const failedIssues = final.filter((r) => currentProgress(r) && r.progressState === 'failed').length;
  const failedQueue = unique.length ? await db.prepare(`SELECT COALESCE(sum(failed_count),0) AS n
    FROM draw_recheck_queue_counts WHERE issue_no IN (SELECT json_extract(value,'$.issueNo') FROM json_each(?))`)
    .bind(JSON.stringify(unique)).first<{ n: number }>() : null;
  return { ...summary, checkedIssues, skippedIssues, processedRecords, pendingRecords: pending.length > 0,
    remainingIssues: pending.length, failedIssues, failedRecords: failedQueue?.n ?? 0,
    nextCursor: pending.length ? `${pending[0].issueYear}-${pending[0].issueNo}:${pending[0].cursorId ?? 0}` : null };
}

/** Resume captured ranges even after they leave the recent draw window. */
export async function resumeDrawRecheckProgress(db: Database, options: DrawRecheckOptions = {}) {
  const budget = drawRecheckBudget(options.recordBudget);
  const rows = await db.prepare(`SELECT d.issue_year AS issueYear,d.issue_no AS issueNo FROM draw_recheck_progress g
    JOIN issues d ON d.id=g.issue_id WHERE g.state='pending' AND g.retry_at<=? AND g.lease_until<=?
      AND d.lottery_id=? AND d.issue_year BETWEEN 2000 AND 2100
    ORDER BY g.retry_at,g.issue_id LIMIT 10`).bind(Date.now(), Date.now(), LOTTERY_ID)
    .all<AffectedDrawIssue>();
  return recheckScope(db, rows.results ?? [], false, { recordBudget: budget });
}

/** The existing sync schedule drains both older progress and organizer work.
 * Budgets are shared across all three paths, including attempted conflicts.
 */
export async function recheckStoredDraws(
  db: Database, issues: readonly AffectedDrawIssue[], force = false, options: DrawRecheckOptions = {},
): Promise<DrawRecheckResult> {
  const budget = drawRecheckBudget(options.recordBudget);
  if (!options.drainQueue) return recheckScope(db, issues, force, options);
  const recentBudget = Math.max(1, Math.floor(budget / 2));
  const resumeBudget = Math.floor((budget - recentBudget) / 2);
  const queueBudget = budget - recentBudget - resumeBudget;
  const result = await recheckScope(db, issues, force, { recordBudget: recentBudget });
  const resumed = resumeBudget ? await resumeDrawRecheckProgress(db, { recordBudget: resumeBudget }) : undefined;
  const queue = queueBudget ? await consumeDrawRecheckQueue(db, { recordBudget: queueBudget }) : undefined;
  if (resumed) {
    addSummary(result, resumed);
    result.processedRecords += resumed.processedRecords;
    result.checkedIssues += resumed.checkedIssues;
  }
  if (queue?.summary) addSummary(result, queue.summary);
  result.processedRecords += queue?.processedRecords ?? 0;
  return { ...result, drainPending: result.pendingRecords || Boolean(resumed?.pendingRecords) || Boolean(queue?.pendingRecords),
    drainFailed: Boolean(result.failedIssues || result.failedRecords || resumed?.failedIssues || queue?.failedRecords || queue?.error) };
}
