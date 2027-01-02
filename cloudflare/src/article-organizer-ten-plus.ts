import { deriveArchiveDirection } from './organizer-archive-direction';
import { extractTenPlusPredictionParts } from './organizer-prediction-parts';
import { LOTTERY_ID, beijingDayUtcRange } from './domain';
import type { Env } from './domain';
import { isEligibleOrganizerArticle, classifyOrganizerPrediction, type OrganizerArticle } from './article-organizer';
import { nowIso } from './domain';
import { extractFullTenPlusRecords } from './full-ten-plus-extractor';

type Db = Pick<Env, 'DB'>;
type Row = Record<string, unknown>;

export interface TenPlusIssueRecord {
  issueNo: number;
  issueYear?: number;
  sourceLabel: string;
  text: string;
  isCurrentPrediction: boolean;
}

export interface TenPlusArticleExtraction {
  qualifies: boolean;
  records: TenPlusIssueRecord[];
  issueNumbers: number[];
  currentPredictionText: string;
  gameplay: string;
  subPlay: string;
  direction: string;
}

export interface TenPlusArticleInput extends OrganizerArticle {
  sourceName?: string;
  columnName: string;
  archiveDate?: string;
}

export interface TenPlusArchiveRow {
  id: number;
  articleKey: string;
  articleId: number | null;
  sourceId: number;
  columnId: number;
  sourceArticleId: string;
  archiveDate: string | null;
  currentIssueNo: number | null;
  currentIssueKey: string | null;
  sourceName: string;
  columnName: string;
  title: string;
  gameplay: string;
  subPlay: string;
  direction: string;
  recordCount: number;
  issueNumbers: number[];
  records: TenPlusIssueRecord[];
  currentPredictionText: string;
  contentHash: string;
  verificationStatus: string;
  drawYear?: number | null;
  drawDate?: string | null;
  drawTime?: string | null;
  drawNumbers?: string | null;
  drawSourceVerified?: number | null;
}

export interface TenPlusArchiveDate {
  archiveDate: string | null;
  issueNo: number | null;
  issueKey?: string | null;
  count: number;
}

export interface TenPlusArchiveSummary {
  total: number;
  checked: number;
  hits: number;
  misses: number;
  pending: number;
}

export interface TenPlusArchiveQuery {
  archiveDate?: string;
  issueNo?: number;
  /** Restrict the archive to one original article. This is intentionally an
   * exact-ID filter so callers do not need to load the article body or scan
   * the archive to locate it. */
  articleId?: number;
  gameplay?: string;
  columnId?: number;
  verificationFilter?: 'checked' | 'unchecked';
  directionFilter?: 'positive' | 'exclude' | 'pending';
  resultFilter?: 'hit' | 'miss';
  page?: number;
  pageSize?: number;
}

export interface TenPlusArchivePage {
  dates: TenPlusArchiveDate[];
  rows: TenPlusArchiveRow[];
  selectedDate: string | null;
  selectedIssue: number | null;
  page: number;
  pageSize: number;
  hasNext: boolean;
  filteredSummary: TenPlusArchiveSummary;
  periodSummary: TenPlusArchiveSummary;
}

function normaliseText(value: string): string {
  return value.replace(/\u00a0/gu, ' ').replace(/\r\n?/gu, '\n').trim();
}

function extractIssueHeader(line: string): { issueNo: number; issueYear?: number; remainder: string } | undefined {
  const match = line.match(/^\s*(?:(20\d{2})\s*年)?\s*(?:第\s*)?(\d{1,3})\s*期\s*(?:[：:：\-]|\s)?\s*(.*)$/u);
  if (!match) return undefined;
  const issueNo = Number(match[2]);
  if (!Number.isSafeInteger(issueNo) || issueNo < 1 || issueNo > 999) return undefined;
  return { issueNo, issueYear: match[1] ? Number(match[1]) : undefined, remainder: match[3] ?? '' };
}

function isNavigationLine(line: string): boolean {
  return /^(?:上一篇|下一篇|上篇|下篇)\s*[：:]/u.test(line.trim());
}

function isValidRecordText(text: string): boolean {
  const clean = text.replace(/[\s\u3000]+/gu, ' ').trim();
  if (clean.length < 2) return false;
  if (/^(?:开奖|開獎|开奖号码|開獎號碼|日期|资料|資料|待补|待補|漏期|暂无|暫無|未采集|未採集|—|-)+[：:：\s]*$/u.test(clean)) return false;
  // A body record must contain prediction language or a concrete value. A
  // bare issue header/quoted cross-reference is deliberately not enough.
  return /生肖|肖|尾|头|頭|码|碼|波|单双|單雙|大小|合数|合數|五行|家禽|野兽|野獸|半波|正选|正選|排除|杀|殺|不中|必出|预测|預測|特|平码|平碼|[【\[][^】\]]+[】\]]|\b(?:[0-4]?\d)\b/iu.test(clean)
    && !/^(?:第?\d{1,3}期|20\d{2}年第?\d{1,3}期)[：:：\s]*$/u.test(clean);
}

function parseBodyBlocks(article: Pick<TenPlusArticleInput, 'bodyText' | 'title'>): Array<{ issueNo: number; issueYear?: number; lines: string[] }> {
  const blocks: Array<{ issueNo: number; issueYear?: number; lines: string[] }> = [];
  let current: { issueNo: number; issueYear?: number; lines: string[] } | undefined;
  const lines = normaliseText(article.bodyText).split('\n').map((line) => line.trim()).filter(Boolean);
  for (const line of lines) {
    if (isNavigationLine(line)) break;
    if (line === article.title.trim()) continue;
    const header = extractIssueHeader(line);
    if (header) {
      current = { issueNo: header.issueNo, issueYear: header.issueYear, lines: [] };
      blocks.push(current);
      if (header.remainder) current.lines.push(header.remainder);
      continue;
    }
    if (current) current.lines.push(line);
  }
  return blocks;
}

function parsePredictionSummary(text: string, title: string): { gameplay: string; subPlay: string; direction: string } {
  const parts = extractTenPlusPredictionParts(text);
  const reviewed = deriveArchiveDirection({ title, direction: '', gameplay: '', subPlay: '', currentPredictionText: text });
  const classified = classifyOrganizerPrediction(parts.pickText, reviewed?.label ?? parts.label, title, [], []);
  return { gameplay: classified.gameplay || '', subPlay: classified.gameplay || '', direction: reviewed?.direction ?? classified.direction ?? '' };
}

/**
 * Extracts records from one original article only. It intentionally does not
 * use organizer series/window state, so a non-contiguous article with ten
 * valid records is still eligible while two short articles can never be
 * combined to qualify.
 */
export function extractTenPlusArticleRecords(article: TenPlusArticleInput): TenPlusArticleExtraction {
  if (!isEligibleOrganizerArticle(article)) return { qualifies: false, records: [], issueNumbers: [], currentPredictionText: '', gameplay: '', subPlay: '', direction: '' };
  const extracted = extractFullTenPlusRecords({ issueNo: article.issueNo, title: article.title, bodyText: article.bodyText, bodyHtml: article.bodyHtml });
  const records: TenPlusIssueRecord[] = extracted.records.map((record) => ({ issueNo: record.issueNo, text: record.bodyText.slice(0, 2048), sourceLabel: record.rawText.split('\n')[1] ?? record.rawText, isCurrentPrediction: record.mark === 'prediction' }));
  const current = records.find((record) => record.isCurrentPrediction);
  const summary = parsePredictionSummary(current?.text ?? records[0]?.text ?? '', article.title);
  return { qualifies: records.length >= 10, records, issueNumbers: records.map((record) => record.issueNo), currentPredictionText: current?.text ?? '', ...summary };
}

function archiveKey(article: TenPlusArticleInput): string {
  const date = article.archiveDate || (article.collectedAt ? article.collectedAt.slice(0, 10) : 'unknown-date');
  return `${article.sourceId}:${article.sourceArticleId}:${date}:${article.issueNo || 0}`;
}

function jsonParse<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string') return fallback;
  try { return JSON.parse(value) as T; } catch { return fallback; }
}

function toArchiveRow(row: Row): TenPlusArchiveRow {
  return {
    id: Number(row.id), articleKey: String(row.articleKey ?? ''), articleId: row.articleId == null ? null : Number(row.articleId),
    sourceId: Number(row.sourceId), columnId: Number(row.columnId), sourceArticleId: String(row.sourceArticleId ?? ''),
    archiveDate: row.archiveDate == null ? null : String(row.archiveDate), currentIssueNo: row.currentIssueNo == null ? null : Number(row.currentIssueNo),
    currentIssueKey: row.currentIssueKey == null ? null : String(row.currentIssueKey), sourceName: String(row.sourceName ?? ''), columnName: String(row.columnName ?? ''),
    title: String(row.title ?? ''), gameplay: String(row.gameplay ?? ''), subPlay: String(row.subPlay ?? ''), direction: String(row.direction ?? ''),
    recordCount: Number(row.recordCount ?? 0), issueNumbers: jsonParse<number[]>(row.issueNumbersJson, []), records: jsonParse<TenPlusIssueRecord[]>(row.recordsJson, []),
    currentPredictionText: String(row.currentPredictionText ?? ''), contentHash: String(row.contentHash ?? ''), verificationStatus: String(row.verificationStatus ?? 'unverified'),
    drawYear: row.drawYear == null ? null : Number(row.drawYear), drawDate: row.drawDate == null ? null : String(row.drawDate),
    drawTime: row.drawTime == null ? null : String(row.drawTime), drawNumbers: row.drawNumbers == null ? null : String(row.drawNumbers),
    drawSourceVerified: row.drawSourceVerified == null ? null : Number(row.drawSourceVerified),
  };
}

export async function upsertTenPlusArchiveArticle(db: Db['DB'], article: TenPlusArticleInput, now = nowIso()): Promise<{ qualified: boolean; changed: boolean; recordCount: number }> {
  const extracted = extractTenPlusArticleRecords(article);
  if (!extracted.qualifies) return { qualified: false, changed: false, recordCount: extracted.records.length };
  const key = archiveKey(article);
  const archiveDate = article.archiveDate || article.collectedAt?.slice(0, 10) || null;
  const currentIssueKey = article.issueKey || (article.issueNo ? String(article.issueNo) : null);
  const existing = await db.prepare('SELECT content_hash AS contentHash,record_count AS recordCount,issue_numbers_json AS issueNumbersJson,records_json AS recordsJson,current_prediction_text AS currentPredictionText FROM article_organizer_ten_plus_archive WHERE article_key=?').bind(key).first<Row>();
  const values = [key, article.id, article.sourceId, article.columnId, article.sourceArticleId || String(article.id), archiveDate, article.issueNo || null, currentIssueKey,
    article.sourceName || '', article.columnName || '', article.title, extracted.gameplay, extracted.subPlay, extracted.direction, extracted.records.length,
    JSON.stringify(extracted.issueNumbers), JSON.stringify(extracted.records), extracted.currentPredictionText, article.contentHash || '', 'unverified', now, now];
  const changed = !existing || String(existing.contentHash ?? '') !== String(article.contentHash ?? '') || Number(existing.recordCount ?? 0) !== extracted.records.length || String(existing.issueNumbersJson ?? '') !== String(values[15]) || String(existing.recordsJson ?? '') !== String(values[16]) || String(existing.currentPredictionText ?? '') !== extracted.currentPredictionText;
  if (!changed) return { qualified: true, changed: false, recordCount: extracted.records.length };
  await db.prepare(`INSERT INTO article_organizer_ten_plus_archive(
    article_key,article_id,source_id,column_id,source_article_id,archive_date,current_issue_no,current_issue_key,
    source_name,column_name,title,gameplay,sub_play,direction,record_count,issue_numbers_json,records_json,
    current_prediction_text,content_hash,verification_status,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(article_key) DO UPDATE SET article_id=excluded.article_id,source_id=excluded.source_id,column_id=excluded.column_id,
      source_article_id=excluded.source_article_id,archive_date=excluded.archive_date,current_issue_no=excluded.current_issue_no,
      current_issue_key=excluded.current_issue_key,source_name=excluded.source_name,column_name=excluded.column_name,title=excluded.title,
      gameplay=excluded.gameplay,sub_play=excluded.sub_play,direction=excluded.direction,record_count=excluded.record_count,
      issue_numbers_json=excluded.issue_numbers_json,records_json=excluded.records_json,current_prediction_text=excluded.current_prediction_text,
      content_hash=excluded.content_hash,verification_status=excluded.verification_status,updated_at=excluded.updated_at`).bind(...values).run();
  return { qualified: true, changed: true, recordCount: extracted.records.length };
}

export interface TenPlusArchiveSelection {
  issueYear: number;
  issueNo: number;
  archiveDate: string;
}

/** Manual archive runs are scoped to the immutable period selected in the
 * admin page. Fresh current articles do not have an archive_date yet: resolve
 * their date using the Beijing collection day, not the UTC date substring.
 * Retain the old bare issue path for legacy organizer-internal callers.
 */
export async function syncTenPlusArchiveForIssue(db: Db['DB'], selection: number | TenPlusArchiveSelection): Promise<{ available: boolean; scanned: number; archived: number; changed: number; skipped: number }> {
  const period = typeof selection === 'number' ? undefined : selection;
  const issueNo = typeof selection === 'number' ? selection : selection.issueNo;
  if (!Number.isSafeInteger(issueNo) || issueNo < 1 || issueNo > 9999) throw new Error('ten_plus_issue_invalid');
  if (period) {
    const date = /^\d{4}-\d{2}-\d{2}$/u.test(period.archiveDate) ? new Date(`${period.archiveDate}T00:00:00Z`) : null;
    if (!Number.isSafeInteger(period.issueYear) || period.issueYear < 2000 || period.issueYear > 2100
      || !date || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== period.archiveDate
      || Number(period.archiveDate.slice(0, 4)) !== period.issueYear) throw new Error('ten_plus_period_invalid');
  }
  const range = period ? beijingDayUtcRange(period.archiveDate) : undefined;
  const periodSql = period
    ? ' AND (a.archive_date=? OR ((a.archive_date IS NULL OR trim(a.archive_date)=\'\') AND a.collected_at>=? AND a.collected_at<?))'
    : '';
  const bindings = period && range ? [issueNo, period.archiveDate, range.start, range.end] : [issueNo];
  try {
    const result = await db.prepare(`SELECT a.id,a.source_id AS sourceId,COALESCE(a.source_column_id,(SELECT l.column_id FROM collector_ingest_ledger l
      WHERE l.source_id=a.source_id AND l.source_article_id=a.source_article_id AND l.status='committed' AND l.column_id IS NOT NULL
      ORDER BY l.updated_at DESC,l.ingest_idempotency_key DESC LIMIT 1)) AS columnId,a.issue_no AS issueNo,a.title,a.body_text AS bodyText,
      a.body_html AS bodyHtml,a.content_hash AS contentHash,a.source_article_id AS sourceArticleId,a.source_url AS sourceUrl,
      a.collected_at AS collectedAt,a.updated_at AS updatedAt,a.archive_date AS archiveDate,
      s.name AS sourceName,COALESCE(sc.name,'') AS columnName,COALESCE(sc.column_key,'') AS columnKey,cat.kind AS categoryKind
      FROM articles a JOIN sources s ON s.id=a.source_id LEFT JOIN source_columns sc ON sc.id=COALESCE(a.source_column_id,(SELECT l.column_id FROM collector_ingest_ledger l
        WHERE l.source_id=a.source_id AND l.source_article_id=a.source_article_id AND l.status='committed' AND l.column_id IS NOT NULL
        ORDER BY l.updated_at DESC,l.ingest_idempotency_key DESC LIMIT 1))
      LEFT JOIN categories cat ON cat.id=a.category_id
      WHERE a.is_deleted=0 AND a.issue_no=? AND length(trim(coalesce(a.body_text,'')))>0${periodSql}`).bind(...bindings).all<Row>();
    const rows = result.results ?? [];
    let archived = 0; let changed = 0; let skipped = 0;
    for (const row of rows) {
      const columnId = Number(row.columnId);
      if (!Number.isSafeInteger(columnId) || columnId <= 0) { skipped++; continue; }
      const article: TenPlusArticleInput = { id: Number(row.id), sourceId: Number(row.sourceId), columnId, columnName: String(row.columnName ?? ''), columnKey: String(row.columnKey ?? ''), categoryKind: row.categoryKind == null ? undefined : String(row.categoryKind), issueNo: Number(row.issueNo), title: String(row.title ?? ''), bodyText: String(row.bodyText ?? ''), bodyHtml: String(row.bodyHtml ?? ''), contentHash: String(row.contentHash ?? ''), sourceArticleId: String(row.sourceArticleId ?? ''), sourceUrl: String(row.sourceUrl ?? ''), collectedAt: String(row.collectedAt ?? ''), updatedAt: String(row.updatedAt ?? ''), archiveDate: period?.archiveDate ?? (row.archiveDate == null ? undefined : String(row.archiveDate)), ...(period ? { issueYear: period.issueYear, issueKey: `${period.issueYear}-${String(period.issueNo).padStart(3, '0')}` } : {}), sourceName: String(row.sourceName ?? '') };
      const saved = await upsertTenPlusArchiveArticle(db, article);
      if (saved.qualified) { archived++; if (saved.changed) changed++; } else skipped++;
    }
    return { available: true, scanned: rows.length, archived, changed, skipped };
  } catch (error) {
    if (/no such table: article_organizer_ten_plus_archive|does not exist/iu.test(error instanceof Error ? error.message : String(error))) return { available: false, scanned: 0, archived: 0, changed: 0, skipped: 0 };
    throw error;
  }
}

export async function readTenPlusArchivePage(db: Db['DB'], query: TenPlusArchiveQuery = {}): Promise<TenPlusArchivePage> {
  const page = Number.isSafeInteger(query.page) && Number(query.page) > 0 ? Math.min(Number(query.page), 100000) : 1;
  const pageSize = [25, 50, 100].includes(Number(query.pageSize)) ? Number(query.pageSize) : 50;
  const where: string[] = ['1=1']; const binds: unknown[] = [];
  if (query.archiveDate) { where.push('archive_date=?'); binds.push(query.archiveDate); }
  if (Number.isSafeInteger(query.issueNo) && Number(query.issueNo) > 0) { where.push('current_issue_no=?'); binds.push(query.issueNo); }
  if (Number.isSafeInteger(query.articleId) && Number(query.articleId) > 0) { where.push('article_id=?'); binds.push(query.articleId); }
  if (query.gameplay) { where.push('gameplay=?'); binds.push(query.gameplay); }
  if (Number.isSafeInteger(query.columnId) && Number(query.columnId) > 0) { where.push('column_id=?'); binds.push(query.columnId); }
  const checkedSql = `(verification_status IN ('verified_hit','verified_miss','provisional_hit','provisional_miss') OR verification_status LIKE 'verified_hit|%' OR verification_status LIKE 'verified_miss|%' OR verification_status LIKE 'provisional_hit|%' OR verification_status LIKE 'provisional_miss|%')`;
  const hitSql = `(verification_status='verified_hit' OR verification_status LIKE 'verified_hit|%' OR verification_status='provisional_hit' OR verification_status LIKE 'provisional_hit|%')`;
  const missSql = `(verification_status='verified_miss' OR verification_status LIKE 'verified_miss|%' OR verification_status='provisional_miss' OR verification_status LIKE 'provisional_miss|%')`;
  if (query.verificationFilter === 'checked') where.push(checkedSql);
  if (query.verificationFilter === 'unchecked') where.push(`NOT ${checkedSql}`);
  if (query.directionFilter === 'positive') where.push(`direction='正选'`);
  if (query.directionFilter === 'exclude') where.push(`direction IN ('排除','不中')`);
  if (query.directionFilter === 'pending') where.push(`(direction IS NULL OR TRIM(direction)='' OR direction NOT IN ('正选','排除','不中'))`);
  if (query.resultFilter === 'hit') where.push(hitSql);
  if (query.resultFilter === 'miss') where.push(missSql);
  try {
    // Date/issue navigation is deliberately independent from the active
    // article filters. Otherwise selecting gameplay, direction or result
    // filters hides historical nodes (for example 360–365) that have no match
    // in the filtered subset. This query returns navigation metadata only;
    // article rows remain bounded by the selected node and SQL pagination.
    const dates = await db.prepare(`SELECT archive_date AS archiveDate,current_issue_no AS issueNo,current_issue_key AS issueKey,COUNT(*) AS count
      FROM article_organizer_ten_plus_archive
      WHERE archive_date IS NOT NULL AND current_issue_no IS NOT NULL
      GROUP BY archive_date,current_issue_no,current_issue_key
      ORDER BY archive_date DESC,current_issue_no DESC,current_issue_key DESC LIMIT ?`).bind(1000).all<Row>();
    const groups = (dates.results ?? []).map((row) => ({ archiveDate: row.archiveDate == null ? null : String(row.archiveDate), issueNo: row.issueNo == null ? null : Number(row.issueNo), issueKey: row.issueKey == null ? null : String(row.issueKey), count: Number(row.count ?? 0) }));
    const hasRequestedScope = Boolean(query.archiveDate || (Number.isSafeInteger(query.issueNo) && Number(query.issueNo) > 0));
    const selected = groups.find((row) => (!query.archiveDate || row.archiveDate === query.archiveDate)
      && (!query.issueNo || row.issueNo === query.issueNo)) ?? (hasRequestedScope ? undefined : groups[0]);
    const rowWhere = [...where]; const rowBinds = [...binds];
    if (selected) { rowWhere.push('archive_date IS ?'); rowBinds.push(selected.archiveDate); rowWhere.push('current_issue_no IS ?'); rowBinds.push(selected.issueNo); }
    // A filter can legitimately have zero matches. Resolve the period summary
    // from the requested or newest archive node independently of the row
    // filter, so "整期汇总" does not collapse to zero just because the
    // current filter has no matching articles.
    let selectedScope = selected
      ? { archiveDate: selected.archiveDate, issueNo: selected.issueNo }
      : undefined;
    if (!selectedScope && (query.issueNo || query.archiveDate || query.gameplay || query.columnId || query.verificationFilter || query.directionFilter || query.resultFilter)) {
      const fallback = await db.prepare(`SELECT archive_date AS archiveDate,current_issue_no AS issueNo
        FROM article_organizer_ten_plus_archive
        WHERE (? IS NULL OR archive_date=?) AND (? IS NULL OR current_issue_no=?) AND archive_date IS NOT NULL
        ORDER BY archive_date DESC,current_issue_no DESC,id DESC LIMIT 1`).bind(query.archiveDate ?? null, query.archiveDate ?? null, query.issueNo ?? null, query.issueNo ?? null).first<Row>();
      if (fallback) selectedScope = { archiveDate: fallback.archiveDate == null ? null : String(fallback.archiveDate), issueNo: fallback.issueNo == null ? null : Number(fallback.issueNo) };
    }
    // Derive direction only for the selected archive node. Use the same
    // projection for filters, summaries, and paginated rows; no archive or
    // frequency-cache mutations. Numeric IDs originate in the D1 query, are
    // validated below, and cannot inject SQL.
    const overrides = new Map<string, number[]>();
    const recheckIds: number[] = [];
    if (selectedScope?.archiveDate != null && selectedScope.issueNo != null) {
      const candidates = await db.prepare(`SELECT id,title,gameplay,sub_play AS subPlay,direction,
        current_prediction_text AS currentPredictionText,verification_status AS verificationStatus
        FROM article_organizer_ten_plus_archive WHERE archive_date IS ? AND current_issue_no IS ?`)
        .bind(selectedScope.archiveDate, selectedScope.issueNo).all<Row>();
      for (const candidate of candidates.results ?? []) {
        const id = Number(candidate.id);
        if (!Number.isSafeInteger(id) || id <= 0) continue;
        const oldDirection = String(candidate.direction ?? '').trim();
        const derived = deriveArchiveDirection({ title: String(candidate.title ?? ''), gameplay: String(candidate.gameplay ?? ''),
          subPlay: String(candidate.subPlay ?? ''), direction: oldDirection, currentPredictionText: String(candidate.currentPredictionText ?? '') });
        if (!derived || derived.direction === oldDirection) continue;
        const ids = overrides.get(derived.direction) ?? [];
        ids.push(id); overrides.set(derived.direction, ids);
        if (/^(?:verified|provisional)_(?:hit|miss)(?:\||$)/u.test(String(candidate.verificationStatus ?? ''))) recheckIds.push(id);
      }
    }
    const projection = (name: 'direction' | 'verification_status', prefix = '') => {
      if (name === 'direction' && overrides.size) {
        const cases = [...overrides].map(([direction, ids]) => `WHEN ${prefix}id IN (${ids.join(',')}) THEN '${direction}'`);
        return `(CASE ${cases.join(' ')} ELSE ${prefix}direction END)`;
      }
      if (name === 'verification_status' && recheckIds.length) {
        return `(CASE WHEN ${prefix}id IN (${recheckIds.join(',')}) THEN 'pending_verification|unknown|方向原文复核已修正，历史结果待重新核验' ELSE ${prefix}verification_status END)`;
      }
      return prefix + name;
    };
    const project = (sql: string, prefix = '') => sql.replace(/\b(?:direction|verification_status)\b/gu, name => projection(name as 'direction' | 'verification_status', prefix));
    const summary = (row: Row | null | undefined): TenPlusArchiveSummary => ({
      total: Number(row?.total ?? 0), checked: Number(row?.checked ?? 0), hits: Number(row?.hits ?? 0),
      misses: Number(row?.misses ?? 0), pending: Number(row?.pending ?? 0),
    });
    const summarySelect = `COUNT(*) AS total,
      SUM(CASE WHEN ${checkedSql} THEN 1 ELSE 0 END) AS checked,
      SUM(CASE WHEN ${hitSql} THEN 1 ELSE 0 END) AS hits,
      SUM(CASE WHEN ${missSql} THEN 1 ELSE 0 END) AS misses,
      SUM(CASE WHEN NOT ${checkedSql} THEN 1 ELSE 0 END) AS pending`;
    const filteredSummary = await db.prepare(`SELECT ${project(summarySelect)} FROM article_organizer_ten_plus_archive WHERE ${project(rowWhere.join(' AND '))}`).bind(...rowBinds).first<Row>();
    const periodWhere: string[] = [];
    const periodBinds: unknown[] = [];
    if (selectedScope?.archiveDate != null) { periodWhere.push('archive_date IS ?'); periodBinds.push(selectedScope.archiveDate); }
    if (selectedScope?.issueNo != null) { periodWhere.push('current_issue_no IS ?'); periodBinds.push(selectedScope.issueNo); }
    if (!periodWhere.length) periodWhere.push('0=1');
    const periodSummary = await db.prepare(`SELECT ${project(summarySelect)} FROM article_organizer_ten_plus_archive WHERE ${project(periodWhere.join(' AND '))}`).bind(...periodBinds).first<Row>();
    const rows = await db.prepare(`SELECT a.id,a.article_key AS articleKey,a.article_id AS articleId,a.source_id AS sourceId,a.column_id AS columnId,a.source_article_id AS sourceArticleId,
      archive_date AS archiveDate,current_issue_no AS currentIssueNo,current_issue_key AS currentIssueKey,source_name AS sourceName,column_name AS columnName,title,
      gameplay,sub_play AS subPlay,${projection('direction', 'a.')} AS direction,record_count AS recordCount,issue_numbers_json AS issueNumbersJson,records_json AS recordsJson,current_prediction_text AS currentPredictionText,
      content_hash AS contentHash,${projection('verification_status', 'a.')} AS verificationStatus,
      d.issue_year AS drawYear,d.draw_date AS drawDate,d.draw_time AS drawTime,d.numbers_json AS drawNumbers,d.source_verified AS drawSourceVerified
      FROM article_organizer_ten_plus_archive a
      LEFT JOIN draw_results d ON d.lottery_id=? AND d.issue_no=a.current_issue_no
        AND d.issue_year=CAST(substr(COALESCE(a.archive_date,''),1,4) AS INTEGER)
      WHERE ${rowWhere.map((part) => part.replace(/\barchive_date\b/gu, 'a.archive_date').replace(/\bcurrent_issue_no\b/gu, 'a.current_issue_no').replace(/\barticle_id\b/gu, 'a.article_id').replace(/\bgameplay\b/gu, 'a.gameplay').replace(/\bcolumn_id\b/gu, 'a.column_id').replace(/\b(?:direction|verification_status)\b/gu, name => projection(name as 'direction' | 'verification_status', 'a.'))).join(' AND ')} ORDER BY a.archive_date DESC,a.current_issue_no DESC,a.title,a.id LIMIT ? OFFSET ?`).bind(LOTTERY_ID, ...rowBinds, pageSize + 1, (page - 1) * pageSize).all<Row>();
    const resultRows = (rows.results ?? []).map(toArchiveRow);
    return { dates: groups, rows: resultRows.slice(0, pageSize), selectedDate: selected?.archiveDate ?? selectedScope?.archiveDate ?? null, selectedIssue: selected?.issueNo ?? selectedScope?.issueNo ?? null, page, pageSize, hasNext: resultRows.length > pageSize,
      filteredSummary: summary(filteredSummary), periodSummary: summary(periodSummary) };
  } catch (error) {
    if (/no such table: article_organizer_ten_plus_archive|does not exist/iu.test(error instanceof Error ? error.message : String(error))) return { dates: [], rows: [], selectedDate: null, selectedIssue: null, page, pageSize, hasNext: false,
      filteredSummary: { total: 0, checked: 0, hits: 0, misses: 0, pending: 0 }, periodSummary: { total: 0, checked: 0, hits: 0, misses: 0, pending: 0 } };
    throw error;
  }
}
