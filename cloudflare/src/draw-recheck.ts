import { LOTTERY_ID } from './domain';
import { backfillProvenDrawIdentities, reverifyAffectedDraws, type AffectedDrawIssue } from './draw-reverification';
import { hasOrganizerClosureView, visibleOrganizerSeries } from './organizer-closure-visibility';

type Database = Pick<D1Database, 'prepare' | 'batch'>;
interface CheckpointRow {
  id: number;
  updatedAt: string;
  evidenceCount: number;
  evidenceUpdatedAt: string | null;
  checkpointDraw: string | null;
  checkpointCount: number | null;
  checkpointEvidence: string | null;
  checkpointAt: string | null;
}

// An attestation only applies to the exact current date and ordered numbers.
const evidenceMatch = `c.issue_id=d.id AND c.lottery_id=d.lottery_id AND c.issue_year=d.issue_year
  AND c.issue_no=d.issue_no AND c.draw_date=d.draw_date
  AND c.numbers_json=CASE WHEN json_valid(d.numbers_json) THEN json(d.numbers_json) ELSE '' END`;

async function readCheckpoints(db: Database, issues: readonly AffectedDrawIssue[]) {
  const reads = await db.batch(issues.map((i) => db.prepare(`SELECT d.id,d.updated_at AS updatedAt,
    (SELECT count(*) FROM draw_source_corroborations c WHERE ${evidenceMatch}) AS evidenceCount,
    (SELECT max(c.reviewed_at) FROM draw_source_corroborations c WHERE ${evidenceMatch}) AS evidenceUpdatedAt,
    p.draw_updated_at AS checkpointDraw,p.corroboration_count AS checkpointCount,p.corroboration_updated_at AS checkpointEvidence,
    p.checked_at AS checkpointAt
    FROM draw_results d LEFT JOIN draw_recheck_checkpoints p ON p.issue_id=d.id
    WHERE d.lottery_id=? AND d.issue_year=? AND d.issue_no=?`).bind(LOTTERY_ID, i.issueYear, i.issueNo)));
  return reads.map((result) => {
    if (!result.success) throw new Error('draw_recheck_read_failed');
    return result.results?.[0] as unknown as CheckpointRow | undefined;
  });
}

// A claim exists before evidence is read, so mutations during verification can
// invalidate it even on the first check. The final write requires the same claim.
async function writeCheckpoints(db: Database, rows: CheckpointRow[], token: string, claiming: boolean) {
  const writes = await db.batch(rows.map((row) => db.prepare(`INSERT INTO draw_recheck_checkpoints
      (issue_id,draw_updated_at,corroboration_count,corroboration_updated_at,checked_at)
      SELECT d.id,?,?,?,? FROM draw_results d WHERE d.id=? AND d.updated_at=?
        AND (SELECT count(*) FROM draw_source_corroborations c WHERE ${evidenceMatch})=?
        AND (SELECT max(c.reviewed_at) FROM draw_source_corroborations c WHERE ${evidenceMatch}) IS ?
        AND (SELECT checked_at FROM draw_recheck_checkpoints WHERE issue_id=d.id) IS ?
      ON CONFLICT(issue_id) DO UPDATE SET draw_updated_at=excluded.draw_updated_at,
        corroboration_count=excluded.corroboration_count,corroboration_updated_at=excluded.corroboration_updated_at,
        checked_at=excluded.checked_at RETURNING issue_id`).bind(claiming ? 'checking' : row.updatedAt, row.evidenceCount, row.evidenceUpdatedAt,
      claiming ? token : new Date().toISOString(), row.id, row.updatedAt, row.evidenceCount, row.evidenceUpdatedAt,
      claiming ? row.checkpointAt : token)));
  if (writes.some((result) => !result.success || result.results?.length !== 1)) throw new Error('draw_recheck_checkpoint_changed');
}

/** Recheck already stored draws. Successful unchanged draws are skipped on sync.
 * Explicit force is reserved for changed organizer evidence/rules or an admin recheck. */
export async function recheckStoredDraws(db: Database, issues: readonly AffectedDrawIssue[], force = false) {
  if (issues.length > 10 || issues.some((i) => !Number.isSafeInteger(i.issueYear) || i.issueYear < 2000 || i.issueYear > 2100
    || !Number.isSafeInteger(i.issueNo) || i.issueNo < 1 || i.issueNo > 9999)) throw new Error('invalid_draw_recheck_scope');
  const unique = [...new Map(issues.map((i) => [`${i.issueYear}:${i.issueNo}`, i])).values()];
  if (!unique.length) return { ...await reverifyAffectedDraws(db, []), checkedIssues: 0, skippedIssues: 0 };
  const reads = await readCheckpoints(db, unique);
  const pending: Array<{ key: AffectedDrawIssue; row: CheckpointRow }> = [];
  for (const [index, row] of reads.entries()) {
    if (!row) continue;
    if (!force && row.checkpointDraw === row.updatedAt && row.checkpointCount === row.evidenceCount
      && row.checkpointEvidence === row.evidenceUpdatedAt) continue;
    pending.push({ key: unique[index], row });
  }
  const keys = pending.map((p) => p.key);
  if (!keys.length) return { ...await reverifyAffectedDraws(db, []), checkedIssues: 0, skippedIssues: unique.length };
  // The non-paged path is intended for small automatic updates only. Refuse
  // oversized work before claiming or writing any checkpoint.
  const sizes = await db.batch(keys.map((key) => db.prepare(`SELECT count(*) AS n FROM (
    SELECT id FROM article_organizer_records WHERE issue_no=? LIMIT 101)` ).bind(key.issueNo)));
  if (sizes.some((r) => !r.success) || sizes.reduce((n, r) => n + Number((r.results?.[0] as { n?: number } | undefined)?.n ?? 0), 0) > 100)
    throw new Error('draw_recheck_requires_paging');
  // Identity backfill changes record versions. Complete it before claiming.
  const backfill = await backfillProvenDrawIdentities(db, keys);
  if (backfill.concurrentChanges) throw new Error('draw_recheck_identity_changed');
  const refreshed = await readCheckpoints(db, keys);
  if (refreshed.some((row) => !row)) throw new Error('draw_recheck_checkpoint_changed');
  const rows = refreshed as CheckpointRow[];
  const token = `checking:${crypto.randomUUID()}`;
  await writeCheckpoints(db, rows, token, true);
  const summary = await reverifyAffectedDraws(db, keys, { skipIdentityBackfill: true });
  if (summary.concurrentChanges) throw new Error('draw_recheck_input_changed');
  await writeCheckpoints(db, rows, token, false);
  summary.identityBackfilled += backfill.updated;
  summary.identityCollisions += backfill.collisions;
  return { ...summary, checkedIssues: pending.length, skippedIssues: unique.length - pending.length };
}

/** Bounded manual recheck. The cursor is exclusive and applies to one issue.
 * Each page uses the normal input fences. No full-issue checkpoint is written
 * from a partial traversal, so a changed earlier page remains eligible for recheck. */
export async function recheckStoredDrawPage(db: Database, issue: AffectedDrawIssue, afterRecordId = 0) {
  if (!Number.isSafeInteger(issue.issueYear) || issue.issueYear < 2000 || issue.issueYear > 2100
    || !Number.isSafeInteger(issue.issueNo) || issue.issueNo < 1 || issue.issueNo > 9999
    || !Number.isSafeInteger(afterRecordId) || afterRecordId < 0) throw new Error('invalid_draw_recheck_scope');
  const [draw] = await readCheckpoints(db, [issue]);
  if (!draw) throw new Error('draw_recheck_draw_missing');
  const visible = visibleOrganizerSeries('s', await hasOrganizerClosureView(db));
  const page = await db.prepare(`SELECT r.id FROM article_organizer_records r JOIN article_organizer_series s ON s.id=r.series_id
    WHERE r.issue_no=? AND r.id>? AND ${visible} ORDER BY r.id LIMIT 11`).bind(issue.issueNo, afterRecordId).all<{ id: number }>();
  const ids = (page.results ?? []).map((row) => row.id);
  const hasMore = ids.length > 10;
  const through = ids[Math.min(ids.length, 10) - 1] ?? afterRecordId;
  const summary = await reverifyAffectedDraws(db, ids.length ? [issue] : [], {
    recordRange: ids.length ? { after: afterRecordId, through, ids: ids.slice(0, 10) } : undefined,
  });
  const retry = summary.concurrentChanges > 0;
  return { summary, hasMore: retry || hasMore, retry,
    nextAfterRecordId: retry ? afterRecordId : hasMore ? through : null };
}
