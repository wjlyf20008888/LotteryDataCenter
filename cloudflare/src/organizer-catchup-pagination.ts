import { prepareD1BoundStatement } from './d1-safe-batch';

export type CatchUpCandidateScope = {
  lotteryId: string;
  issueNo: number;
  /** Exclusive article ID. Zero starts a scan. */
  afterId?: number;
  /** Inclusive upper bound for a separate dirty-prefix pass. */
  throughId?: number;
  limit: number;
};

export type CatchUpCandidatePage = {
  ids: number[];
  hasMore: boolean;
  nextCursor: number | null;
};

function positiveInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function cursorInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

// A bounded rowid probe avoids sorting the entire issue on every dense page.
// Sparse ranges fall back to the source/column index after the probe.
const ROWID_PROBE_SPAN = 4096;
const ROWID_TAIL_SPAN = 65536;

/**
 * Read raw candidate IDs in durable article ID order. Callers own historical
 * binding checks, checkpoint comparison, dirty-prefix revisits, and final CAS.
 * The page is not proof of coverage. Legacy rows are included even if their
 * ledger binding is absent so the caller can reject unproven evidence.
 */
export async function readCatchUpCandidatePage(db: D1Database, scope: CatchUpCandidateScope): Promise<CatchUpCandidatePage> {
  const { lotteryId, issueNo, afterId = 0, throughId, limit } = scope;
  if (typeof lotteryId !== 'string' || !lotteryId.trim() || !positiveInteger(issueNo)
    || !positiveInteger(limit) || limit > 48 || !cursorInteger(afterId)
    || (throughId !== undefined && !cursorInteger(throughId))) throw new RangeError('organizer_catchup_page_invalid');

  if (throughId !== undefined && throughId <= afterId) return { ids: [], hasMore: false, nextCursor: null };

  const readWindow = async (start: number, end: number, take: number) => {
    const page = await prepareD1BoundStatement(db, `
    SELECT a.id FROM articles a NOT INDEXED
    CROSS JOIN sources s
    LEFT JOIN source_columns sc ON sc.id=a.source_column_id AND sc.source_id=a.source_id
    WHERE s.id=a.source_id AND (a.source_column_id IS NULL OR sc.id IS NOT NULL)
      AND a.issue_no=? AND a.is_deleted=0 AND a.id>? AND a.id<=?
      AND (a.lottery_id=? OR (a.lottery_id IS NULL AND s.lottery_id=?))
    ORDER BY a.id LIMIT ?`, [issueNo, start, end, lotteryId, lotteryId, take]).all<{ id: number }>();
    return page.results ?? [];
  };
  const probeEnd = Math.min(throughId ?? Number.MAX_SAFE_INTEGER, afterId + ROWID_PROBE_SPAN);
  const candidates = await readWindow(afterId, probeEnd, limit + 1);
  if (candidates.length <= limit && probeEnd < (throughId ?? Number.MAX_SAFE_INTEGER)) {
    // MAX(id) is a single rowid lookup. Avoid rescanning a large issue index
    // just to establish the end of a dense final page.
    const max = await prepareD1BoundStatement(db, 'SELECT MAX(id) AS maxId FROM articles').first<{ maxId: number | null }>();
    const tailEnd = Math.min(throughId ?? Number.MAX_SAFE_INTEGER, Number(max?.maxId ?? 0));
    if (tailEnd > probeEnd && tailEnd - probeEnd <= ROWID_TAIL_SPAN) {
      candidates.push(...await readWindow(probeEnd, tailEnd, limit + 1 - candidates.length));
    } else if (tailEnd > probeEnd) {
    // Drive the selective index from each source/column for sparse ranges.
    // The second arm covers articles predating the materialized column link.
    const articleBounds = `a.issue_no=? AND a.is_deleted=0 AND a.id>?
    ${throughId === undefined ? '' : 'AND a.id<=?'}
    AND (a.lottery_id=? OR (a.lottery_id IS NULL AND s.lottery_id=?))`;
    const bounds = [issueNo, probeEnd, ...(throughId === undefined ? [] : [throughId]), lotteryId, lotteryId];
    const result = await prepareD1BoundStatement(db, `
    SELECT a.id FROM sources s CROSS JOIN source_columns sc CROSS JOIN articles a INDEXED BY idx_articles_source_column
    WHERE sc.source_id=s.id AND a.source_id=s.id AND a.source_column_id=sc.id AND ${articleBounds}
    UNION ALL
    SELECT a.id FROM sources s CROSS JOIN articles a INDEXED BY idx_articles_source_column
    WHERE a.source_id=s.id AND a.source_column_id IS NULL AND ${articleBounds}
    ORDER BY 1 LIMIT ?`, [...bounds, ...bounds, limit + 1 - candidates.length]).all<{ id: number }>();
    candidates.push(...(result.results ?? []));
    }
  }
  const ids = candidates.slice(0, limit).map(row => Number(row.id));
  return { ids, hasMore: candidates.length > limit, nextCursor: ids.at(-1) ?? null };
}

function idList(ids: readonly number[]): string {
  if (ids.length > 1000 || ids.some(id => !positiveInteger(id))) throw new RangeError('organizer_catchup_ids_invalid');
  return JSON.stringify([...new Set(ids)]);
}

/** Batch proof for selected articles, including legacy rows with no column link.
 * The ledger is probed by source, native article ID and exact content hash.
 * This does not replace the caller's write-time CAS or timing checks.
 */
export async function readCatchUpHistoricalBindings(db: D1Database, ids: readonly number[],
  proof: { issueEpoch: number; source: string; openTime: string }): Promise<Array<{ id: number; columnId: number }>> {
  const wanted = idList(ids);
  if (!positiveInteger(proof.issueEpoch) || !proof.source.trim() || !proof.openTime.trim())
    throw new RangeError('organizer_catchup_proof_invalid');
  if (!ids.length) return [];
  const payload = "CASE WHEN json_valid(t.payload_json) THEN t.payload_json ELSE '{}' END";
  const rows = await prepareD1BoundStatement(db, `
    WITH scoped AS (
      SELECT a.id,a.source_id,a.source_article_id,a.content_hash,a.issue_no,sc.id AS columnId
      FROM json_each(?) wanted CROSS JOIN articles a CROSS JOIN source_columns sc
      WHERE a.id=wanted.value AND sc.id=a.source_column_id AND sc.source_id=a.source_id
      UNION ALL
      SELECT a.id,a.source_id,a.source_article_id,a.content_hash,a.issue_no,sc.id AS columnId
      FROM json_each(?) wanted CROSS JOIN articles a
      CROSS JOIN source_columns sc INDEXED BY idx_source_columns_enabled
      WHERE a.id=wanted.value AND a.source_column_id IS NULL AND sc.source_id=a.source_id
    )
    SELECT a.id,a.columnId FROM scoped a
    WHERE EXISTS (SELECT 1 FROM collector_ingest_ledger l INDEXED BY idx_collector_ingest_article
        CROSS JOIN collection_tasks t
        WHERE l.source_id=a.source_id AND l.source_article_id=a.source_article_id
          AND l.content_hash=a.content_hash AND l.status='committed' AND l.column_id=a.columnId
          AND t.id=l.task_id AND t.source_id=l.source_id AND t.column_id=l.column_id
          AND t.execution_mode='normal' AND t.issue_epoch=?
          AND json_extract(${payload},'$.currentIssue')=a.issue_no
          AND json_extract(${payload},'$.currentIssueResolution.basis')='next-scheduled-after-latest-draw'
          AND json_extract(${payload},'$.currentIssueResolution.targetIssue')=a.issue_no
          AND json_extract(${payload},'$.currentIssueResolution.latestDrawIssue')=a.issue_no-1
          AND json_extract(${payload},'$.issueEpoch')=t.issue_epoch
          AND (json_extract(${payload},'$.currentIssueResolution.issueEpoch') IS NULL
            OR json_extract(${payload},'$.currentIssueResolution.issueEpoch')=t.issue_epoch)
          AND json_extract(${payload},'$.currentIssueResolution.source')=?
          AND (substr(json_extract(${payload},'$.currentIssueResolution.openTime'),-1)='Z'
            OR substr(json_extract(${payload},'$.currentIssueResolution.openTime'),-6,1) IN ('+','-'))
          AND julianday(json_extract(${payload},'$.currentIssueResolution.openTime'))=julianday(?))
    ORDER BY a.id,a.columnId`, [wanted,wanted,proof.issueEpoch,proof.source,proof.openTime]).all<{ id: number; columnId: number }>();
  return rows.results ?? [];
}

/** Read legacy alias proof only for selected series and their matching records.
 * Force the record index for snapshots; the issue index can rescan an entire
 * issue for each record when SQLite estimates the join poorly.
 */
export async function readCatchUpLegacyAliasSnapshots(db: D1Database, seriesIds: readonly number[],
  minIssue: number, maxIssue: number): Promise<Array<Record<string, unknown>>> {
  const wanted = idList(seriesIds);
  if (!positiveInteger(minIssue) || !positiveInteger(maxIssue) || minIssue > maxIssue)
    throw new RangeError('organizer_catchup_issue_range_invalid');
  if (!seriesIds.length) return [];
  const rows = await prepareD1BoundStatement(db, `
    SELECT e.id,e.record_id,e.source_id,e.column_id,e.issue_key,e.issue_no,e.issue_year,e.issue_epoch,
      e.raw_title,e.pick_text,e.numbers_json,e.direction,r.series_id
    FROM json_each(?) k
    CROSS JOIN article_organizer_records r INDEXED BY idx_article_organizer_records_series_issue
    CROSS JOIN article_organizer_evidence_snapshots e INDEXED BY idx_article_organizer_snapshots_record
    WHERE r.series_id=k.value AND e.record_id=r.id
      AND r.issue_year IS NULL AND r.issue_epoch IS NULL AND r.issue_key=CAST(r.issue_no AS TEXT)
      AND r.issue_no BETWEEN ? AND ? AND r.mark<>'missing' AND r.mark<>'conflict'
      AND e.issue_key=r.issue_key AND e.issue_no=r.issue_no AND e.issue_year IS NULL AND e.issue_epoch IS NULL
      AND e.pick_text=r.pick_text AND e.numbers_json=r.numbers_json`,
  [wanted,minIssue,maxIssue]).all<Record<string, unknown>>();
  return rows.results ?? [];
}
