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

  // Drive the article index from each source/column. The second arm covers
  // articles predating the materialized column link. The arms are disjoint.
  const articleBounds = `a.issue_no=? AND a.is_deleted=0 AND a.id>?
    ${throughId === undefined ? '' : 'AND a.id<=?'}
    AND (a.lottery_id=? OR (a.lottery_id IS NULL AND s.lottery_id=?))`;
  const bounds = [issueNo, afterId, ...(throughId === undefined ? [] : [throughId]), lotteryId, lotteryId];
  const result = await prepareD1BoundStatement(db, `
    SELECT a.id FROM sources s CROSS JOIN source_columns sc CROSS JOIN articles a INDEXED BY idx_articles_source_column
    WHERE sc.source_id=s.id AND a.source_id=s.id AND a.source_column_id=sc.id AND ${articleBounds}
    UNION ALL
    SELECT a.id FROM sources s CROSS JOIN articles a INDEXED BY idx_articles_source_column
    WHERE a.source_id=s.id AND a.source_column_id IS NULL AND ${articleBounds}
    ORDER BY 1 LIMIT ?`, [...bounds, ...bounds, limit + 1]).all<{ id: number }>();
  const candidates = result.results ?? [];
  const ids = candidates.slice(0, limit).map(row => Number(row.id));
  return { ids, hasMore: candidates.length > limit, nextCursor: ids.at(-1) ?? null };
}
