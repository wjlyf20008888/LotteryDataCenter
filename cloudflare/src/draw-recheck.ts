import { LOTTERY_ID } from './domain';
import { reverifyAffectedDraws, type AffectedDrawIssue } from './draw-reverification';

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

/** Recheck already stored draws. Successful unchanged draws are skipped on sync.
 * Explicit force is reserved for changed organizer evidence/rules or an admin recheck. */
export async function recheckStoredDraws(db: Database, issues: readonly AffectedDrawIssue[], force = false) {
  if (issues.length > 10 || issues.some((i) => !Number.isSafeInteger(i.issueYear) || i.issueYear < 2000 || i.issueYear > 2100
    || !Number.isSafeInteger(i.issueNo) || i.issueNo < 1 || i.issueNo > 9999)) throw new Error('invalid_draw_recheck_scope');
  const unique = [...new Map(issues.map((i) => [`${i.issueYear}:${i.issueNo}`, i])).values()];
  if (!unique.length) return { ...await reverifyAffectedDraws(db, []), checkedIssues: 0, skippedIssues: 0 };
  const reads = await db.batch(unique.map((i) => db.prepare(`SELECT d.id,d.updated_at AS updatedAt,
    (SELECT count(*) FROM draw_source_corroborations c WHERE ${evidenceMatch}) AS evidenceCount,
    (SELECT max(c.reviewed_at) FROM draw_source_corroborations c WHERE ${evidenceMatch}) AS evidenceUpdatedAt,
    p.draw_updated_at AS checkpointDraw,p.corroboration_count AS checkpointCount,p.corroboration_updated_at AS checkpointEvidence,
    p.checked_at AS checkpointAt
    FROM draw_results d LEFT JOIN draw_recheck_checkpoints p ON p.issue_id=d.id
    WHERE d.lottery_id=? AND d.issue_year=? AND d.issue_no=?`).bind(LOTTERY_ID, i.issueYear, i.issueNo)));
  const pending: Array<{ key: AffectedDrawIssue; row: CheckpointRow }> = [];
  for (const [index, result] of reads.entries()) {
    if (!result.success) throw new Error('draw_recheck_read_failed');
    const row = result.results?.[0] as unknown as CheckpointRow | undefined;
    if (!row) continue;
    if (!force && row.checkpointDraw === row.updatedAt && row.checkpointCount === row.evidenceCount
      && row.checkpointEvidence === row.evidenceUpdatedAt) continue;
    pending.push({ key: unique[index], row });
  }
  const summary = await reverifyAffectedDraws(db, pending.map((p) => p.key));
  if (pending.length) {
    const writes = await db.batch(pending.map(({ row }) => db.prepare(`INSERT INTO draw_recheck_checkpoints
      (issue_id,draw_updated_at,corroboration_count,corroboration_updated_at,checked_at)
      SELECT d.id,d.updated_at,?,?,? FROM draw_results d WHERE d.id=? AND d.updated_at=?
        AND (SELECT count(*) FROM draw_source_corroborations c WHERE ${evidenceMatch})=?
        AND (SELECT max(c.reviewed_at) FROM draw_source_corroborations c WHERE ${evidenceMatch}) IS ?
        AND (SELECT checked_at FROM draw_recheck_checkpoints WHERE issue_id=d.id) IS ?
      ON CONFLICT(issue_id) DO UPDATE SET draw_updated_at=excluded.draw_updated_at,
        corroboration_count=excluded.corroboration_count,corroboration_updated_at=excluded.corroboration_updated_at,
        checked_at=excluded.checked_at`).bind(row.evidenceCount, row.evidenceUpdatedAt, new Date().toISOString(),
      row.id, row.updatedAt, row.evidenceCount, row.evidenceUpdatedAt, row.checkpointAt)));
    if (writes.some((result) => !result.success || result.meta.changes !== 1)) throw new Error('draw_recheck_checkpoint_changed');
  }
  return { ...summary, checkedIssues: pending.length, skippedIssues: unique.length - pending.length };
}
