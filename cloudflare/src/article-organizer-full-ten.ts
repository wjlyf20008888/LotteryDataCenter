import type { Env } from './domain';
import { nowIso } from './domain';

type Db = Pick<Env, 'DB'>;
type Row = Record<string, unknown>;

export interface FullTenArchiveRow {
  id: number;
  archiveDate: string | null;
  issueKey: string;
  issueNo: number;
  issueYear: number | null;
  issueEpoch: number | null;
  seriesId: number;
  recordId: number;
  runId: string | null;
  sourceId: number;
  columnId: number;
  sourceName: string;
  columnName: string;
  seriesTitle: string;
  gameplay: string;
  subPlay: string;
  direction: string;
  pickText: string;
  verificationStatus: string;
}

export interface FullTenArchiveDate {
  archiveDate: string | null;
  issueKey: string;
  issueNo: number;
  issueYear: number | null;
  count: number;
}

export interface FullTenArchiveQuery {
  archiveDate?: string;
  issueNo?: number;
  gameplay?: string;
  columnId?: number;
  page?: number;
  pageSize?: number;
  hiddenSeriesIds?: readonly number[];
  /** Resolve closure visibility only for series present in this archive. */
  applyClosureVisibility?: boolean;
}

export interface FullTenArchivePage {
  dates: FullTenArchiveDate[];
  rows: FullTenArchiveRow[];
  selectedDate: string | null;
  selectedIssue: number | null;
  page: number;
  pageSize: number;
  hasNext: boolean;
}

function isMissingTable(error: unknown): boolean {
  return /no such table: (?:article_organizer_full_ten_archive|article_organizer_closure_hidden_series)|does not exist/iu.test(error instanceof Error ? error.message : String(error));
}

function hiddenSql(ids: readonly number[] | undefined, alias = 'a'): string {
  if (!ids?.length) return '';
  const safe = [...new Set(ids)].filter((id) => Number.isSafeInteger(id) && id > 0);
  return safe.length ? ` AND ${alias}.series_id NOT IN (${safe.join(',')})` : '';
}

/**
 * The general organizer tabs need the complete hidden-series projection. That
 * projection compares every closure snapshot and is deliberately not used by
 * the full-ten archive page. This page only needs to test the small set of
 * series referenced by its archive index. A stale operation is intentionally
 * not hidden here: the existing closure semantics expose it for administrator
 * review, while only active duplicate identities are suppressed.
 */
export async function readFullTenHiddenSeries(db: Db['DB'], seriesIds: readonly number[]): Promise<number[]> {
  const candidates = [...new Set(seriesIds)]
    .filter((id) => Number.isSafeInteger(id) && id > 0)
    .map(Number);
  if (!candidates.length) return [];
  const hidden = new Set<number>();
  try {
    for (let offset = 0; offset < candidates.length; offset += 100) {
      const scope = candidates.slice(offset, offset + 100);
      const rows = await db.prepare(`SELECT DISTINCT duplicate_id AS seriesId
        FROM article_organizer_closure_hidden_series
        WHERE state='active' AND duplicate_id IN (${scope.join(',')})`).all<Row>();
      for (const row of rows.results ?? []) {
        const id = Number(row.seriesId);
        if (Number.isSafeInteger(id) && id > 0) hidden.add(id);
      }
    }
  } catch (error) {
    if (isMissingTable(error)) return [];
    throw error;
  }
  return [...hidden];
}

/** Rebuild only one issue's archive projection. Existing rows are updated only
 * when display metadata changed, so repeating the same run is idempotent and
 * does not create a new archive entry. */
export async function syncFullTenArchiveForIssue(
  db: Db['DB'], issueNo: number, runId?: string,
): Promise<{ available: boolean; archived: number; removed: number }> {
  const now = nowIso();
  try {
    const rows = await db.prepare(`SELECT
        COALESCE(NULLIF(a.archive_date,''),substr(datetime(a.collected_at,'+8 hours'),1,10),substr(datetime(r.updated_at,'+8 hours'),1,10)) AS archiveDate,
        r.issue_key AS issueKey,r.issue_no AS issueNo,r.issue_year AS issueYear,r.issue_epoch AS issueEpoch,
        s.id AS seriesId,r.id AS recordId,s.source_id AS sourceId,s.column_id AS columnId,
        COALESCE(src.name,'') AS sourceName,COALESCE(c.name,'') AS columnName,
        s.normalized_title AS seriesTitle,s.gameplay,s.sub_play AS subPlay,s.direction,
        r.pick_text AS pickText,r.verification_status AS verificationStatus
      FROM article_organizer_records r
      JOIN article_organizer_series s ON s.id=r.series_id
      LEFT JOIN articles a ON a.id=r.article_id
      LEFT JOIN sources src ON src.id=s.source_id
      LEFT JOIN source_columns c ON c.id=s.column_id
      WHERE r.issue_no=? AND r.mark='prediction' AND length(trim(r.pick_text))>0
        AND s.window_span=10 AND s.real_count=10 AND s.gap_count=0 AND s.is_ready=1
      ORDER BY s.id`).bind(issueNo).all<Row>();
    const eligible = rows.results ?? [];
    const keep = new Set(eligible.map((row) => `${String(row.issueKey ?? '')}|${Number(row.seriesId)}`));
    const existing = await db.prepare('SELECT issue_key AS issueKey,series_id AS seriesId FROM article_organizer_full_ten_archive WHERE issue_no=?').bind(issueNo).all<Row>();
    const stale = (existing.results ?? []).filter((row) => !keep.has(`${String(row.issueKey ?? '')}|${Number(row.seriesId)}`));
    const statements: D1PreparedStatement[] = [];
    if (stale.length) {
      statements.push(db.prepare('DELETE FROM article_organizer_full_ten_archive WHERE issue_no=? AND (issue_key,series_id) IN (SELECT value->>\'$[0]\',CAST(value->>\'$[1]\' AS INTEGER) FROM json_each(?))')
        .bind(issueNo, JSON.stringify(stale.map((row) => [String(row.issueKey ?? ''), Number(row.seriesId)]))));
    }
    for (const row of eligible) {
      statements.push(db.prepare(`INSERT INTO article_organizer_full_ten_archive(
          archive_date,issue_key,issue_no,issue_year,issue_epoch,series_id,record_id,run_id,source_id,column_id,
          source_name,column_name,series_title,gameplay,sub_play,direction,pick_text,verification_status,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(issue_key,series_id) DO UPDATE SET
          archive_date=excluded.archive_date,issue_no=excluded.issue_no,issue_year=excluded.issue_year,
          issue_epoch=excluded.issue_epoch,record_id=excluded.record_id,run_id=excluded.run_id,
          source_id=excluded.source_id,column_id=excluded.column_id,source_name=excluded.source_name,
          column_name=excluded.column_name,series_title=excluded.series_title,gameplay=excluded.gameplay,
          sub_play=excluded.sub_play,direction=excluded.direction,pick_text=excluded.pick_text,
          verification_status=excluded.verification_status,updated_at=excluded.updated_at
        WHERE archive_date IS NOT excluded.archive_date OR issue_no IS NOT excluded.issue_no
          OR issue_year IS NOT excluded.issue_year OR issue_epoch IS NOT excluded.issue_epoch
          OR record_id IS NOT excluded.record_id
          OR source_name IS NOT excluded.source_name OR column_name IS NOT excluded.column_name
          OR series_title IS NOT excluded.series_title OR gameplay IS NOT excluded.gameplay
          OR sub_play IS NOT excluded.sub_play OR direction IS NOT excluded.direction
          OR pick_text IS NOT excluded.pick_text OR verification_status IS NOT excluded.verification_status`)
        .bind(row.archiveDate ?? null, row.issueKey, Number(row.issueNo), row.issueYear ?? null, row.issueEpoch ?? null,
          Number(row.seriesId), Number(row.recordId), runId ?? null, Number(row.sourceId), Number(row.columnId),
          String(row.sourceName ?? ''), String(row.columnName ?? ''), String(row.seriesTitle ?? ''), String(row.gameplay ?? ''),
          String(row.subPlay ?? ''), String(row.direction ?? ''), String(row.pickText ?? ''), String(row.verificationStatus ?? 'unverified'), now));
    }
    for (let offset = 0; offset < statements.length; offset += 100) {
      await db.batch(statements.slice(offset, offset + 100));
    }
    return { available: true, archived: eligible.length, removed: stale.length };
  } catch (error) {
    if (isMissingTable(error)) return { available: false, archived: 0, removed: 0 };
    throw error;
  }
}

export async function readFullTenArchivePage(db: Db['DB'], query: FullTenArchiveQuery = {}): Promise<FullTenArchivePage> {
  const page = Number.isSafeInteger(query.page) && Number(query.page) > 0 ? Math.min(Number(query.page), 100000) : 1;
  const pageSize = [25, 50, 100].includes(Number(query.pageSize)) ? Number(query.pageSize) : 50;
  const where: string[] = ['1=1'];
  const binds: unknown[] = [];
  if (query.archiveDate) { where.push('a.archive_date=?'); binds.push(query.archiveDate); }
  if (Number.isSafeInteger(query.issueNo) && Number(query.issueNo) > 0) { where.push('a.issue_no=?'); binds.push(query.issueNo); }
  if (query.gameplay) { where.push('a.gameplay=?'); binds.push(query.gameplay); }
  if (Number.isSafeInteger(query.columnId) && Number(query.columnId) > 0) { where.push('a.column_id=?'); binds.push(query.columnId); }
  try {
    let hiddenSeriesIds = query.hiddenSeriesIds;
    if (query.applyClosureVisibility && hiddenSeriesIds === undefined) {
      const candidates = await db.prepare(`SELECT DISTINCT a.series_id AS seriesId
        FROM article_organizer_full_ten_archive a WHERE ${where.join(' AND ')}`).bind(...binds).all<Row>();
      hiddenSeriesIds = await readFullTenHiddenSeries(db, (candidates.results ?? []).map((row) => Number(row.seriesId)));
    }
    const archiveWhere = [...where, hiddenSql(hiddenSeriesIds, 'a').replace(/^\s*AND\s*/u, '') || '1=1'];
    const dates = await db.prepare(`SELECT archive_date AS archiveDate,issue_key AS issueKey,issue_no AS issueNo,issue_year AS issueYear,COUNT(*) AS count
      FROM article_organizer_full_ten_archive a WHERE ${archiveWhere.join(' AND ')} GROUP BY archive_date,issue_key,issue_no,issue_year
      ORDER BY archive_date DESC,issue_year DESC,issue_no DESC,issue_key DESC`).bind(...binds).all<Row>();
    const groups = (dates.results ?? []).map((row) => ({ archiveDate: row.archiveDate == null ? null : String(row.archiveDate), issueKey: String(row.issueKey), issueNo: Number(row.issueNo), issueYear: row.issueYear == null ? null : Number(row.issueYear), count: Number(row.count) }));
    const selected = query.archiveDate || query.issueNo
      ? groups.find((row) => (!query.archiveDate || row.archiveDate === query.archiveDate) && (!query.issueNo || row.issueNo === query.issueNo))
      : groups[0];
    const rowWhere = [...archiveWhere];
    const rowBinds = [...binds];
    // The page opens at the newest archived issue. Date navigation selects one
    // issue group and never falls back to the live current-issue value.
    if (selected) { rowWhere.push('a.issue_key=?'); rowBinds.push(selected.issueKey); }
    const pageRows = await db.prepare(`SELECT a.id,a.archive_date AS archiveDate,a.issue_key AS issueKey,a.issue_no AS issueNo,a.issue_year AS issueYear,a.issue_epoch AS issueEpoch,
        a.series_id AS seriesId,a.record_id AS recordId,a.run_id AS runId,a.source_id AS sourceId,a.column_id AS columnId,
        a.source_name AS sourceName,a.column_name AS columnName,a.series_title AS seriesTitle,a.gameplay,a.sub_play AS subPlay,
        a.direction,a.pick_text AS pickText,a.verification_status AS verificationStatus
      FROM article_organizer_full_ten_archive a WHERE ${rowWhere.join(' AND ')}
      ORDER BY a.archive_date DESC,a.issue_year DESC,a.issue_no DESC,a.series_title,a.series_id
      LIMIT ? OFFSET ?`).bind(...rowBinds, pageSize + 1, (page - 1) * pageSize).all<Row>();
    const rows = (pageRows.results ?? []).slice(0, pageSize).map((row) => ({
      id: Number(row.id), archiveDate: row.archiveDate == null ? null : String(row.archiveDate), issueKey: String(row.issueKey), issueNo: Number(row.issueNo),
      issueYear: row.issueYear == null ? null : Number(row.issueYear), issueEpoch: row.issueEpoch == null ? null : Number(row.issueEpoch),
      seriesId: Number(row.seriesId), recordId: Number(row.recordId), runId: row.runId == null ? null : String(row.runId), sourceId: Number(row.sourceId), columnId: Number(row.columnId),
      sourceName: String(row.sourceName ?? ''), columnName: String(row.columnName ?? ''), seriesTitle: String(row.seriesTitle ?? ''), gameplay: String(row.gameplay ?? ''),
      subPlay: String(row.subPlay ?? ''), direction: String(row.direction ?? ''), pickText: String(row.pickText ?? ''), verificationStatus: String(row.verificationStatus ?? 'unverified'),
    }));
    return { dates: groups, rows, selectedDate: selected?.archiveDate ?? null, selectedIssue: selected?.issueNo ?? null, page, pageSize, hasNext: (pageRows.results ?? []).length > pageSize };
  } catch (error) {
    if (isMissingTable(error)) return { dates: [], rows: [], selectedDate: null, selectedIssue: null, page, pageSize, hasNext: false };
    throw error;
  }
}
