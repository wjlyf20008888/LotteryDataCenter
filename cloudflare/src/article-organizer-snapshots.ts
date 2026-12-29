import { Env, nowIso } from './domain';
import { createD1UsageTracker, recordResourceUsage, summarizeD1Usage } from './resource-monitor';

type SnapshotCandidate = {
  evidenceId: number;
  recordId: number;
  sourceId: number;
  columnId: number;
  issueKey: string;
  issueNo: number;
  issueEpoch: number | null;
  issueYear: number | null;
  articleId: number;
  sourceArticleId: string | null;
  sourceUrl: string | null;
  author: string | null;
  rawTitle: string;
  bodyText: string;
  articleHash: string | null;
  pickText: string;
  numbersJson: string;
  direction: string;
  evidenceHash: string;
};

type SnapshotRunSummary = {
  operation: 'snapshot_backfill';
  cursorEvidenceId: number;
  attempted: number;
  inserted: number;
  existingSnapshots: number;
  unavailableRecordCount: number;
  articleScope?: number[];
};

export type SnapshotBackfillResult = {
  runId: string;
  status: 'completed' | 'partial' | 'failed';
  attempted: number;
  inserted: number;
  existingSnapshots: number;
  unavailableRecordCount: number;
  hasMore: boolean;
  pending: number | null;
  rowsRead: number;
  rowsWritten: number;
  queryCount: number;
  durationMs: number;
  error?: string;
};

export type SnapshotBackfillOptions = {
  batchSize?: number;
  articleIds?: readonly number[];
  runId?: string;
  /** Targeted deletion protection must not run indefinitely in one request. */
  maxBatches?: number;
};

function snapshotFragment(bodyText: string, issueNo: number): string {
  const lines = bodyText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const start = lines.findIndex((line) => new RegExp(`^(?:20\\d{2}年)?(?:第\\s*)?${issueNo}\\s*期`).test(line));
  if (start < 0) return bodyText.slice(0, 1200);
  return lines.slice(start, start + 12).join('\n').slice(0, 4000);
}
function safeInt(value: unknown, fallback = 0): number {
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : fallback;
}

function normalizeArticleIds(values: readonly number[] | undefined): number[] | undefined {
  if (!values) return undefined;
  return [...new Set(values.map((value) => safeInt(value)).filter((value) => value > 0))];
}

function splitArticleIds(values: readonly number[], size = 60): number[][] {
  const chunks: number[][] = [];
  for (let offset = 0; offset < values.length; offset += size) chunks.push(values.slice(offset, offset + size));
  return chunks;
}

function parseSummary(value: unknown): SnapshotRunSummary | null {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) as Record<string, unknown> : value as Record<string, unknown>;
    if (parsed?.operation !== 'snapshot_backfill') return null;
    return {
      operation: 'snapshot_backfill',
      cursorEvidenceId: safeInt(parsed.cursorEvidenceId),
      attempted: safeInt(parsed.attempted),
      inserted: safeInt(parsed.inserted),
      existingSnapshots: safeInt(parsed.existingSnapshots),
      unavailableRecordCount: safeInt(parsed.unavailableRecordCount),
      articleScope: Array.isArray(parsed.articleScope)
        ? parsed.articleScope.map((item) => safeInt(item)).filter((item) => item > 0)
        : undefined,
    };
  } catch {
    return null;
  }
}
async function countUnusableRecords(db: D1Database): Promise<number> {
  const row = await db.prepare(`SELECT COUNT(*) AS count
    FROM article_organizer_records r
    WHERE r.article_id IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM article_organizer_evidence e
        WHERE e.record_id=r.id AND e.article_id IS NOT NULL
      )`).first<{ count: number }>();
  return safeInt(row?.count);
}

async function countMissingForArticles(db: D1Database, articleIds: readonly number[]): Promise<number> {
  if (!articleIds.length) return 0;
  const placeholders = articleIds.map(() => '?').join(',');
  const row = await db.prepare(`SELECT COUNT(*) AS count
    FROM article_organizer_evidence e
    JOIN articles a ON a.id=e.article_id
    WHERE e.article_id IN (${placeholders})
      AND a.is_deleted=0
      AND NOT EXISTS (
        SELECT 1 FROM article_organizer_evidence_snapshots s
        WHERE s.record_id=e.record_id
          AND s.evidence_hash=COALESCE(NULLIF(e.evidence_hash,''),NULLIF(a.content_hash,''),'article:'||a.id)
      )`).bind(...articleIds).first<{ count: number }>();
  return safeInt(row?.count);
}

async function organizerSnapshotSchemaAvailable(db: D1Database): Promise<boolean> {
  const rows = await db.prepare(`SELECT name FROM sqlite_master
    WHERE type='table' AND name IN ('article_organizer_evidence','article_organizer_evidence_snapshots')`).all<{ name: string }>();
  const names = new Set((rows.results ?? []).map((row) => String(row.name)));
  return names.has('article_organizer_evidence') && names.has('article_organizer_evidence_snapshots');
}

async function readCandidates(
  db: D1Database,
  cursorEvidenceId: number,
  batchSize: number,
  articleIds?: readonly number[],
): Promise<SnapshotCandidate[]> {
  const ids = articleIds && articleIds.length ? articleIds : undefined;
  const articlePredicate = ids ? `AND e.article_id IN (${ids.map(() => '?').join(',')})` : '';
  const rows = await db.prepare(`SELECT
      e.id AS evidenceId,
      e.record_id AS recordId,
      s.source_id AS sourceId,
      s.column_id AS columnId,
      r.issue_key AS issueKey,
      r.issue_no AS issueNo,
      r.issue_epoch AS issueEpoch,
      r.issue_year AS issueYear,
      a.id AS articleId,
      a.source_article_id AS sourceArticleId,
      a.source_url AS sourceUrl,
      NULL AS author,
      a.title AS rawTitle,
      a.body_text AS bodyText,
      a.content_hash AS articleHash,
      e.pick_text AS pickText,
      e.numbers_json AS numbersJson,
      e.direction AS direction,
      COALESCE(NULLIF(e.evidence_hash,''),NULLIF(a.content_hash,''),'article:'||a.id) AS evidenceHash
    FROM article_organizer_evidence e
    JOIN article_organizer_records r ON r.id=e.record_id
    JOIN article_organizer_series s ON s.id=r.series_id
    JOIN articles a ON a.id=e.article_id
    WHERE e.article_id IS NOT NULL
      AND a.is_deleted=0
      AND e.id>?
      ${articlePredicate}
      AND NOT EXISTS (
        SELECT 1 FROM article_organizer_evidence_snapshots existing
        WHERE existing.record_id=e.record_id
          AND existing.evidence_hash=COALESCE(NULLIF(e.evidence_hash,''),NULLIF(a.content_hash,''),'article:'||a.id)
      )
    ORDER BY e.id
    LIMIT ?`).bind(cursorEvidenceId, ...(ids ?? []), batchSize + 1).all<Record<string, unknown>>();
  return (rows.results ?? []).flatMap((row) => {
    const evidenceId = safeInt(row.evidenceId);
    const recordId = safeInt(row.recordId);
    const sourceId = safeInt(row.sourceId);
    const columnId = safeInt(row.columnId);
    const issueNo = safeInt(row.issueNo);
    const articleId = safeInt(row.articleId);
    if (![evidenceId, recordId, sourceId, columnId, issueNo, articleId].every((value) => value > 0)) return [];
    return [{
      evidenceId, recordId, sourceId, columnId, issueNo, articleId,
      issueKey: String(row.issueKey ?? String(issueNo)),
      issueEpoch: row.issueEpoch == null ? null : safeInt(row.issueEpoch),
      issueYear: row.issueYear == null ? null : safeInt(row.issueYear),
      sourceArticleId: row.sourceArticleId == null ? null : String(row.sourceArticleId),
      sourceUrl: row.sourceUrl == null ? null : String(row.sourceUrl),
      author: row.author == null ? null : String(row.author),
      rawTitle: String(row.rawTitle ?? ''),
      bodyText: String(row.bodyText ?? ''),
      articleHash: row.articleHash == null ? null : String(row.articleHash),
      pickText: String(row.pickText ?? ''),
      numbersJson: String(row.numbersJson ?? '[]'),
      direction: String(row.direction ?? '待核'),
      evidenceHash: String(row.evidenceHash ?? `article:${articleId}`),
    } satisfies SnapshotCandidate];
  });
}

async function loadOrCreateRun(db: D1Database, requestedRunId: string | undefined, scope: number[] | undefined): Promise<{ runId: string; summary: SnapshotRunSummary }> {
  if (requestedRunId) {
    const row = await db.prepare("SELECT run_id AS runId,change_summary_json AS summary FROM article_organizer_runs WHERE run_id=? AND status IN ('running','failed')").bind(requestedRunId).first<{ runId: string; summary: string }>();
    const summary = parseSummary(row?.summary);
    if (!row || !summary) throw new Error('snapshot_backfill_run_not_found');
    if (scope && JSON.stringify([...scope].sort((a,b) => a-b)) !== JSON.stringify([...(summary.articleScope ?? [])].sort((a,b) => a-b)))
      throw new Error('snapshot_backfill_scope_mismatch');
    return { runId: String(row.runId), summary };
  }
  const resumable = await db.prepare(`SELECT run_id AS runId,change_summary_json AS summary
    FROM article_organizer_runs
    WHERE status IN ('running','failed') AND CASE WHEN json_valid(change_summary_json)
      THEN json_extract(change_summary_json,'$.operation') END='snapshot_backfill'
      AND (CASE WHEN json_valid(change_summary_json) THEN json_type(change_summary_json,'$.articleScope') END) IS NULL
    ORDER BY started_at DESC LIMIT 1`).first<{ runId: string; summary: string }>();
  const resumableSummary = parseSummary(resumable?.summary);
  if (resumable && resumableSummary && !scope) return { runId: String(resumable.runId), summary: resumableSummary };
  const runId = crypto.randomUUID();
  const now = nowIso();
  const existing = await db.prepare('SELECT COUNT(*) AS count FROM article_organizer_evidence_snapshots').first<{ count: number }>();
  const summary: SnapshotRunSummary = {
    operation: 'snapshot_backfill', cursorEvidenceId: 0, attempted: 0, inserted: 0,
    existingSnapshots: safeInt(existing?.count), unavailableRecordCount: await countUnusableRecords(db),
    ...(scope ? { articleScope: scope } : {}),
  };
  await db.prepare(`INSERT INTO article_organizer_runs(run_id,mode,status,current_issue,article_count,series_count,started_at,change_summary_json,rows_read,rows_written,query_count,duration_ms)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).bind(runId, 'manual', 'running', null, 0, 0, now, JSON.stringify(summary), 0, 0, 0, 0).run();
  return { runId, summary };
}

function resultFrom(
  runId: string,
  status: SnapshotBackfillResult['status'],
  summary: SnapshotRunSummary,
  hasMore: boolean,
  usage: { rowsRead: number; rowsWritten: number },
  queryCount: number,
  durationMs: number,
  error?: string,
): SnapshotBackfillResult {
  return {
    runId, status, attempted: summary.attempted, inserted: summary.inserted,
    existingSnapshots: summary.existingSnapshots, unavailableRecordCount: summary.unavailableRecordCount,
    hasMore, pending: hasMore ? null : 0, rowsRead: usage.rowsRead, rowsWritten: usage.rowsWritten,
    queryCount, durationMs, ...(error ? { error } : {}),
  };
}

export async function backfillOrganizerEvidenceSnapshots(
  env: Pick<Env, 'DB'>,
  options: SnapshotBackfillOptions = {},
): Promise<SnapshotBackfillResult> {
  const startedAt = nowIso();
  const batchSize = Math.max(1, Math.min(48, safeInt(options.batchSize, 32)));
  const scope = normalizeArticleIds(options.articleIds);
  const maxBatches = Math.max(1, Math.min(8, safeInt(options.maxBatches, scope ? 8 : 1)));
  const tracker = createD1UsageTracker(env.DB);
  const db = tracker.db;
  let runId = options.runId ?? '';
  let summary: SnapshotRunSummary | undefined;
  let runLoaded = false;
  let hasMore = false;
  let status: SnapshotBackfillResult['status'] = 'partial';
  let failure: string | undefined;
  try {
    if (scope && !scope.length) throw new Error('snapshot_backfill_empty_scope');
    const run = await loadOrCreateRun(db, options.runId, scope);
    runId = run.runId;
    summary = run.summary;
    runLoaded = true;
    const effectiveScope = summary.articleScope ?? scope;
    for (let batch = 0; batch < maxBatches; batch += 1) {
      const candidates = await readCandidates(db, summary.cursorEvidenceId, batchSize, effectiveScope);
      const work = candidates.slice(0, batchSize);
      hasMore = candidates.length > work.length;
      if (!work.length) {
        status = 'completed';
        hasMore = false;
        break;
      }
      const now = nowIso();
      const results = await db.batch(work.map((candidate) => db.prepare(`INSERT OR IGNORE INTO article_organizer_evidence_snapshots(
          record_id,source_id,column_id,issue_key,issue_no,issue_epoch,issue_year,article_id,source_article_id,source_url,author,raw_title,body_fragment,pick_text,numbers_json,direction,evidence_hash,raw_article_deleted,captured_at
        ) SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE EXISTS (
          SELECT 1 FROM article_organizer_evidence e JOIN article_organizer_records r ON r.id=e.record_id
          JOIN article_organizer_series s ON s.id=r.series_id JOIN articles a ON a.id=e.article_id
          WHERE e.id=? AND e.record_id=? AND e.article_id=? AND s.source_id=? AND s.column_id=?
            AND r.issue_key=? AND r.issue_no=? AND r.issue_epoch IS ? AND r.issue_year IS ?
            AND a.is_deleted=0 AND a.content_hash IS ? AND a.title IS ? AND a.body_text IS ?
            AND a.source_article_id IS ? AND a.source_url IS ? AND e.pick_text IS ? AND e.numbers_json IS ? AND e.direction IS ?
            AND COALESCE(NULLIF(e.evidence_hash,''),NULLIF(a.content_hash,''),'article:'||a.id)=?
            AND (NULLIF(e.evidence_hash,'') IS NULL OR e.evidence_hash=a.content_hash)
        )`).bind(
          candidate.recordId, candidate.sourceId, candidate.columnId, candidate.issueKey, candidate.issueNo,
          candidate.issueEpoch, candidate.issueYear, candidate.articleId, candidate.sourceArticleId, candidate.sourceUrl,
          candidate.author, candidate.rawTitle, snapshotFragment(candidate.bodyText, candidate.issueNo), candidate.pickText,
          candidate.numbersJson, candidate.direction, candidate.evidenceHash, 0, now,
          candidate.evidenceId, candidate.recordId, candidate.articleId, candidate.sourceId, candidate.columnId,
          candidate.issueKey, candidate.issueNo, candidate.issueEpoch, candidate.issueYear, candidate.articleHash,
          candidate.rawTitle, candidate.bodyText, candidate.sourceArticleId, candidate.sourceUrl, candidate.pickText,
          candidate.numbersJson, candidate.direction, candidate.evidenceHash,
        )));
      // INSERT OR IGNORE can also ignore a changed source or a constraint.
      // Advance the cursor only after every requested snapshot exists.
      const missing = await db.prepare(`SELECT COUNT(*) AS n FROM json_each(?) w WHERE NOT EXISTS (
        SELECT 1 FROM article_organizer_evidence_snapshots s WHERE s.record_id=json_extract(w.value,'$[0]')
          AND s.evidence_hash=json_extract(w.value,'$[1]'))`).bind(JSON.stringify(work.map((c) => [c.recordId,c.evidenceHash]))).first<{ n: number }>();
      if (Number(missing?.n ?? 0) > 0) throw new Error('snapshot_backfill_source_changed_or_unavailable');
      const inserted = results.reduce((total, result) => total + safeInt(result?.meta?.changes), 0);
      summary.cursorEvidenceId = work[work.length - 1].evidenceId;
      summary.attempted += work.length;
      summary.inserted += inserted;
      await db.prepare(`UPDATE article_organizer_runs SET status='running',article_count=?,change_summary_json=?,rows_read=?,rows_written=?,query_count=?,duration_ms=? WHERE run_id=?`).bind(
        summary.attempted, JSON.stringify(summary), summarizeD1Usage(tracker.results).rowsRead,
        summarizeD1Usage(tracker.results).rowsWritten, tracker.calls, Date.now() - Date.parse(startedAt), runId,
      ).run();
      if (!hasMore) {
        status = 'completed';
        break;
      }
    }
    if (status === 'partial') {
      await db.prepare(`UPDATE article_organizer_runs SET status='running',change_summary_json=?,rows_read=?,rows_written=?,query_count=?,duration_ms=? WHERE run_id=?`).bind(
        JSON.stringify(summary), summarizeD1Usage(tracker.results).rowsRead, summarizeD1Usage(tracker.results).rowsWritten,
        tracker.calls, Date.now() - Date.parse(startedAt), runId,
      ).run();
    } else {
      await db.prepare(`UPDATE article_organizer_runs SET status='completed',finished_at=?,error=NULL,change_summary_json=?,rows_read=?,rows_written=?,query_count=?,duration_ms=? WHERE run_id=?`).bind(
        nowIso(), JSON.stringify(summary), summarizeD1Usage(tracker.results).rowsRead, summarizeD1Usage(tracker.results).rowsWritten,
        tracker.calls, Date.now() - Date.parse(startedAt), runId,
      ).run();
    }
  } catch (error) {
    failure = (error instanceof Error ? error.message : String(error)).slice(0, 1000);
    status = 'failed';
    if (runLoaded) {
      try { await env.DB.prepare(`UPDATE article_organizer_runs SET status='failed',finished_at=?,error=?,change_summary_json=?,rows_read=?,rows_written=?,query_count=?,duration_ms=? WHERE run_id=?`).bind(
        nowIso(), failure, JSON.stringify(summary ?? { operation: 'snapshot_backfill', cursorEvidenceId: 0, attempted: 0, inserted: 0, existingSnapshots: 0, unavailableRecordCount: 0 }),
        summarizeD1Usage(tracker.results).rowsRead, summarizeD1Usage(tracker.results).rowsWritten, tracker.calls,
        Date.now() - Date.parse(startedAt), runId,
      ).run(); } catch { /* preserve the original backfill failure */ }
    }
  }
  const usage = summarizeD1Usage(tracker.results);
  const durationMs = Date.now() - Date.parse(startedAt);
  await recordResourceUsage(env, 'article-organizer.snapshot-backfill', tracker.results, startedAt, status, {
    batchSize, targeted: Boolean(scope), runId, hasMore, queryCalls: tracker.calls,
  });
  return resultFrom(runId, status, summary ?? { operation: 'snapshot_backfill', cursorEvidenceId: 0, attempted: 0, inserted: 0, existingSnapshots: 0, unavailableRecordCount: 0 }, hasMore, usage, tracker.calls, durationMs, failure);
}

/**
 * Called immediately before a raw-article deletion. Ordinary articles that
 * never entered the organizer have no evidence rows and therefore pass
 * without any write. If the bounded repair cannot finish, deletion is
 * rejected instead of losing the only copy of the historical evidence.
 */
export async function ensureOrganizerEvidenceSnapshotsForArticles(
  env: Pick<Env, 'DB'>,
  articleIds: readonly number[],
): Promise<void> {
  const ids = normalizeArticleIds(articleIds) ?? [];
  if (!ids.length) return;
  // Older isolated fixtures and pre-0028 databases do not have organizer
  // tables at all. There is no organizer evidence to protect in that schema;
  // make this explicit instead of swallowing an arbitrary SQL error.
  if (!await organizerSnapshotSchemaAvailable(env.DB)) return;
  // Large date purges often contain thousands of ordinary articles. Resolve
  // the small set that ever entered the organizer once, rather than binding
  // every raw article ID through repeated full evidence checks.
  let protectedIds = ids;
  if (ids.length > 60) {
    const evidenceRows = await env.DB.prepare('SELECT DISTINCT article_id AS articleId FROM article_organizer_evidence WHERE article_id IS NOT NULL').all<{ articleId: number }>();
    const evidenceIds = new Set((evidenceRows.results ?? []).map((row) => Number(row.articleId)));
    protectedIds = ids.filter((articleId) => evidenceIds.has(articleId));
  }
  for (const chunk of splitArticleIds(protectedIds)) {
    const initial = await countMissingForArticles(env.DB, chunk);
    if (!initial) continue;
    const result = await backfillOrganizerEvidenceSnapshots(env, { articleIds: chunk, batchSize: 32, maxBatches: 8 });
    const remaining = await countMissingForArticles(env.DB, chunk);
    if (result.status === 'failed' || remaining > 0) {
      const reason = result.error ? `（${result.error}）` : '';
      throw new Error(`整理历史证据快照未完成，已阻止原始资料删除：仍缺少 ${remaining || initial} 条快照${reason}`);
    }
  }
}

