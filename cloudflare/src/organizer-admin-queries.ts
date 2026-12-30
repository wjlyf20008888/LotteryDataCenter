import type { Env } from './domain';
import { durableOrganizerClosureSql } from './organizer-closure-visibility';
import { OTHER_IDENTIFIED_GAMEPLAYS } from './organizer-rule-category';
import { organizerRuleImpactReadySql } from './organizer-rule-impact';

type Row = Record<string, unknown>;
type Database = Pick<Env, 'DB'>;

const otherGameplaySql = (alias: string): string => `${alias}.gameplay IN (${OTHER_IDENTIFIED_GAMEPLAYS.map(value => `'${value}'`).join(',')})`;
const ruleCategorySql = (alias: string): string => `CASE WHEN ${otherGameplaySql(alias)} THEN '其他' ELSE ${alias}.gameplay END`;
// Only the documented conversion reasons establish legacy identification.
// Other pending reasons, including same-issue content conflicts, stay pending.
const legacyRuleReasonSql = (alias: string): string => `(
  (${alias}.gameplay='前后肖' AND ${alias}.reason='前后肖规则未核验') OR
  (${alias}.gameplay='号码段' AND ${alias}.reason='号码段映射规则未核验') OR
  (${alias}.gameplay='生肖号码组合' AND ${alias}.reason='生肖与号码组合规则未核验'))`;
const recognitionSql = (alias: string): string => `CASE WHEN ${alias}.recognition_status='pending_review' AND ${legacyRuleReasonSql(alias)} THEN 'recognized' ELSE ${alias}.recognition_status END`;

/** Keep the shared durable comparison. Materialize saved rows once per stale
 * operation so comparisons can seek by operation and row key instead of
 * repeatedly walking each JSON array for every current row. */
export function adminClosureVisibilitySql(): string {
  let sql = durableOrganizerClosureSql();
  const from = `FROM article_organizer_closure_hidden_series h
    JOIN article_organizer_closure_operations op ON op.operation_id=h.operation_id
    JOIN article_organizer_series dup ON dup.id=h.duplicate_id
    JOIN article_organizer_series target ON target.id=h.target_id`;
  if (!sql.includes(from)) throw new Error('unsupported_organizer_closure_query');
  sql = sql.replace(from, `FROM article_organizer_closure_operations op
    CROSS JOIN article_organizer_closure_hidden_series h ON h.operation_id=op.operation_id
    CROSS JOIN article_organizer_series dup ON dup.id=h.duplicate_id
    CROSS JOIN article_organizer_series target ON target.id=h.target_id`);
  const keys = { series: 'id', records: 'id', evidence: 'id', snapshots: 'id', frequency: 'number', checks: 'record_id' } as const;
  const keySql = (value: string) => `CAST(CAST(${value} AS NUMERIC) AS INTEGER)`;
  const ctes: string[] = [];
  for (const [section, key] of Object.entries(keys)) {
    const source = `FROM json_each(op.post_json,'$.${section}') j WHERE`;
    if (!sql.includes(source)) throw new Error('unsupported_organizer_closure_query');
    // The first comparison in each current-row match is part of the shared
    // equality predicate. Adding its key narrows the candidate set only.
    sql = sql.split(source).map((part, index) => {
      if (!index) return part;
      const rowMatch = /^\s*\(+c\./u.test(part);
      const targetMatch = section === 'series' && /^\s*\(+target\./u.test(part);
      const predicate = rowMatch ? `j.lookup_key=(op.operation_id||':'||${keySql(`c.${key}`)})`
        : targetMatch ? `j.lookup_key=(op.operation_id||':'||${keySql('target.id')})` : 'j.operation_id=op.operation_id';
      return `FROM saved_${section} j WHERE ${predicate} AND${part}`;
    }).join('');
    ctes.push(`saved_${section} AS MATERIALIZED (SELECT o.operation_id,
      (o.operation_id||':'||${keySql(`json_extract(j.value,'$.${key}')`)}) AS lookup_key,j.value FROM article_organizer_closure_operations o
      CROSS JOIN json_each(o.post_json,'$.${section}') j WHERE o.state='stale')`);
  }
  return `WITH ${ctes.join(',\n')} ${sql}`;
}

export interface OrganizerPage {
  page: number;
  size: number;
  hasNext: boolean;
}

export function organizerPage(search: URLSearchParams): OrganizerPage {
  const rawPage = Number(search.get('page') ?? 1);
  const rawSize = Number(search.get('pageSize') ?? 50);
  return {
    page: Number.isSafeInteger(rawPage) && rawPage > 0 ? Math.min(rawPage, 100000) : 1,
    size: [25, 50, 100].includes(rawSize) ? rawSize : 50,
    hasNext: false,
  };
}

// An uncorrelated IN relation is evaluated once per statement. The previous
// correlated visibility predicate could re-evaluate closure snapshots per row.
type Visibility = boolean | readonly number[];
export function adminSeriesVisibility(hasClosure: Visibility, alias = 's'): string {
  if (Array.isArray(hasClosure)) {
    if (!hasClosure.length) return '1=1';
    if (hasClosure.some(id => !Number.isSafeInteger(id) || id <= 0)) throw new Error('invalid_hidden_series_id');
    return `${alias}.id NOT IN (${hasClosure.join(',')})`;
  }
  return hasClosure ? `${alias}.id NOT IN (SELECT duplicate_id FROM (${adminClosureVisibilitySql()}))` : '1=1';
}

const hiddenCache = new WeakMap<object, { pending: Promise<number[]>; invalidated: boolean }>();
export function invalidateAdminVisibility(db: Env['DB']): void {
  const entry = hiddenCache.get(db);
  if (entry) entry.invalidated = true;
  hiddenCache.delete(db);
}

/** Coalesce concurrent reads only. There is no database revision for stale
 * closure snapshots, so a time based cache could hide changed series after a
 * different isolate writes them. Each subsequent request rechecks the SQL. */
export async function readAdminVisibility(env: Database, hasClosure: boolean): Promise<number[]> {
  if (!hasClosure) return [];
  const cached = hiddenCache.get(env.DB);
  if (cached) {
    const ids = await cached.pending;
    return cached.invalidated ? readAdminVisibility(env, true) : [...ids];
  }
  const pending = Promise.resolve().then(async () => {
    const rows = await env.DB.prepare(adminClosureVisibilitySql()).all<{ duplicate_id: number }>();
    const ids = [...new Set((rows.results ?? []).map(row => Number(row.duplicate_id)))];
    if (ids.some(id => !Number.isSafeInteger(id) || id <= 0)) throw new Error('invalid_hidden_series_id');
    return ids;
  });
  const entry = { pending, invalidated: false };
  hiddenCache.set(env.DB, entry);
  try {
    const ids = await pending;
    // A local mutation during the read invalidates its result as well.
    if (entry.invalidated) return readAdminVisibility(env, true);
    return [...ids];
  } finally {
    if (hiddenCache.get(env.DB) === entry) hiddenCache.delete(env.DB);
  }
}

/**
 * Links copied from an older titles/frequency page can still contain a
 * series ID that was subsequently hidden by a confirmed closure merge.  The
 * normal list queries correctly hide that ID, but applying it as a strict
 * `s.id=?` filter makes the history page look empty.  Resolve only this
 * explicit navigation case to the durable merge target; never resurrect or
 * expose the hidden series in list queries.
 */
function numeric(search: URLSearchParams, key: string): number | undefined {
  const value = search.get(key);
  if (!value) return undefined;
  const n = Number(value);
  return /^\d+$/u.test(value) && Number.isSafeInteger(n) ? n : -1;
}

function seriesFilters(search: URLSearchParams, where: string[], binds: unknown[]) {
  const q = search.get('q');
  if (q) {
    where.push('(s.gameplay LIKE ? OR s.normalized_title LIKE ? OR s.sub_play LIKE ?)');
    binds.push(`%${q}%`, `%${q}%`, `%${q}%`);
  }
  for (const [key, field] of [['sourceId', 's.source_id'], ['columnId', 's.column_id'], ['seriesId', 's.id']] as const) {
    const value = numeric(search, key);
    if (value !== undefined) { where.push(`${field}=?`); binds.push(value); }
  }
  const category = search.get('ruleCategory');
  if (category) { where.push(`(${ruleCategorySql('s')})=?`); binds.push(category); }
  const completeness = search.get('completeness');
  if (completeness === 'complete') where.push('s.real_count=10 AND s.window_span=10');
  if (completeness === 'window') where.push('s.window_span=10');
  if (completeness === 'incomplete') where.push('s.real_count<10');
  if (completeness === 'gaps') where.push('s.gap_count>0');
  const recognition = search.get('recognitionStatus');
  if (recognition === 'recognized') where.push(`(${recognitionSql('s')})='recognized'`);
  if (recognition === 'pending') where.push(`(${recognitionSql('s')})='pending_review'`);
  if (recognition === 'pending_rule') where.push(`s.recognition_status='pending_review' AND NOT (${otherGameplaySql('s')}) AND s.reason LIKE '%规则%'`);
  if (recognition === 'unknown') where.push("s.gameplay='待识别'");
  if (recognition === 'conflict') where.push("s.recognition_status='conflict'");
  const issue = numeric(search, 'currentIssue');
  if (issue !== undefined) {
    where.push("EXISTS (SELECT 1 FROM article_organizer_records cr WHERE cr.series_id=s.id AND cr.issue_no=? AND cr.mark='prediction')");
    binds.push(issue);
  }
}

const seriesColumns = `s.id,s.source_id AS sourceId,s.column_id AS columnId,
  src.name AS sourceName,c.name AS columnName,s.current_article_id AS currentArticleId,
  s.raw_article_deleted AS rawArticleDeleted,s.normalized_title AS title,s.gameplay,
  s.sub_play AS subPlay,s.direction,${recognitionSql('s')} AS recognitionStatus,${ruleCategorySql('s')} AS ruleCategory,s.reason,
  s.window_span AS windowSpan,s.real_count AS realCount,s.gap_count AS gapCount,s.is_ready AS isReady`;
const seriesJoins = `JOIN sources src ON src.id=s.source_id JOIN source_columns c ON c.id=s.column_id`;

export async function readAdminSeriesMetadata(env: Database, ids: number[]): Promise<Row[]> {
  if (!ids.length) return [];
  const result = await env.DB.prepare(`SELECT ${seriesColumns} FROM article_organizer_series s ${seriesJoins}
    WHERE s.id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify([...new Set(ids)])).all<Row>();
  return result.results ?? [];
}

export async function readAdminScope(env: Database, hasClosure: Visibility): Promise<Row> {
  const row = await env.DB.prepare(`SELECT m.raw_materials AS rawMaterials,m.valid_text_materials AS validTextMaterials,
    m.excluded_image_materials AS excludedImageMaterials,m.excluded_comment_materials AS excludedCommentMaterials,
    m.id AS scopeId,s.* FROM (SELECT 1 AS id) base LEFT JOIN article_organizer_scope m ON m.id=base.id CROSS JOIN (
      SELECT COUNT(*) AS seriesCount,COUNT(DISTINCT CASE WHEN gameplay<>'待识别' THEN ${ruleCategorySql('s')} END) AS recognizedGameplayCount,
        SUM(CASE WHEN real_count=10 AND is_ready=1 THEN 1 ELSE 0 END) AS readySeriesCount,
        SUM(CASE WHEN window_span<10 THEN 1 ELSE 0 END) AS insufficientSeriesCount,
        SUM(CASE WHEN gameplay='待识别' THEN 1 ELSE 0 END) AS pendingRecognitionSeriesCount,
        SUM(CASE WHEN window_span=10 THEN 1 ELSE 0 END) AS windowCoveredSeriesCount,
        SUM(CASE WHEN real_count=10 THEN 1 ELSE 0 END) AS actualCompleteTenSeriesCount,
        SUM(CASE WHEN gap_count>0 THEN 1 ELSE 0 END) AS gapSeriesCount,
        SUM(CASE WHEN real_count=10 AND is_ready=1 THEN 1 ELSE 0 END) AS readyForStatisticsSeriesCount,
        SUM(CASE WHEN recognition_status='pending_review' AND NOT (${otherGameplaySql('s')}) AND reason LIKE '%规则%' THEN 1 ELSE 0 END) AS pendingRuleSeriesCount,
        SUM(CASE WHEN reason LIKE '%开奖%' THEN 1 ELSE 0 END) AS pendingDrawSeriesCount,
        SUM(CASE WHEN gameplay='待识别' THEN 1 ELSE 0 END) AS unknownSeriesCount
      FROM article_organizer_series s WHERE ${adminSeriesVisibility(hasClosure)}
    ) s`).first<Row>();
  if (!row || (row.scopeId == null && Number(row.seriesCount) !== 0)) throw new Error('article_organizer_scope_missing');
  return Object.fromEntries(Object.entries(row).filter(([key]) => key !== 'scopeId').map(([key, value]) => [key, Number(value ?? 0)]));
}

function finishPage(rows: Row[], page: OrganizerPage): Row[] {
  page.hasNext = rows.length > page.size;
  return rows.slice(0, page.size);
}

export async function readAdminSeriesPage(env: Database, search: URLSearchParams, hasClosure: Visibility, page: OrganizerPage): Promise<Row[]> {
  const where = [adminSeriesVisibility(hasClosure)];
  const binds: unknown[] = [];
  seriesFilters(search, where, binds);
  // Statistics are indexed by series_id. Only compute global aggregates when
  // the user explicitly requests a statistics filter.
  const statsFilter = ['hits', 'misses', 'gaps', 'hitRateMin', 'hitRateMax'].some(key => Boolean(search.get(key)));
  const ruleReady = organizerRuleImpactReadySql();
  if (statsFilter) where.push(ruleReady);
  // The displayed verification counts are defined only for recognized series.
  // Filtering must use the same population and record marks as the display.
  if (['hits', 'misses', 'hitRateMin', 'hitRateMax'].some(key => Boolean(search.get(key)))) {
    where.push("s.recognition_status='recognized'");
  }
  const stats = `SELECT series_id,
    SUM(CASE WHEN mark='observed' AND verification_status='verified_hit' THEN 1 ELSE 0 END) AS hits,
    SUM(CASE WHEN mark='observed' AND verification_status='verified_miss' THEN 1 ELSE 0 END) AS misses
    FROM article_organizer_records GROUP BY series_id`;
  const statJoin = statsFilter ? "LEFT JOIN stats rs ON rs.series_id=s.id AND s.recognition_status<>'conflict'" : '';
  for (const [key, expr, op] of [
    ['hits', 'COALESCE(rs.hits,0)', '='], ['misses', 'COALESCE(rs.misses,0)', '='],
    ['gaps', 's.gap_count', '='],
    ['hitRateMin', '100.0*rs.hits/NULLIF(rs.hits+rs.misses,0)', '>='],
    ['hitRateMax', '100.0*rs.hits/NULLIF(rs.hits+rs.misses,0)', '<='],
  ] as const) {
    const raw = search.get(key);
    if (!raw) continue;
    const value = Number(raw);
    if (!/^\d+(?:\.\d+)?$/u.test(raw) || !Number.isFinite(value) || (key.startsWith('hitRate') && value > 100)) {
      where.push('0=1'); continue;
    }
    where.push(`${expr}${op}?`); binds.push(value);
  }
  const sql = `WITH ${statsFilter ? `stats AS MATERIALIZED (${stats}),` : ''}
    page AS MATERIALIZED (SELECT s.id FROM article_organizer_series s ${statJoin}
      WHERE ${where.join(' AND ')} ORDER BY s.is_ready DESC,s.updated_at DESC,s.id DESC LIMIT ? OFFSET ?)
    SELECT ${seriesColumns},
      CASE WHEN ${ruleReady} AND s.recognition_status='recognized' THEN (SELECT COUNT(*) FROM article_organizer_records r WHERE r.series_id=s.id AND r.mark='observed' AND r.verification_status='verified_hit') END AS hitCount,
      CASE WHEN ${ruleReady} AND s.recognition_status='recognized' THEN (SELECT COUNT(*) FROM article_organizer_records r WHERE r.series_id=s.id AND r.mark='observed' AND r.verification_status='verified_miss') END AS missCount,
      s.gap_count AS historyGapCount
    FROM page p CROSS JOIN article_organizer_series s ON s.id=p.id ${seriesJoins}
    ORDER BY s.is_ready DESC,s.updated_at DESC,s.id DESC`;
  const result = await env.DB.prepare(sql).bind(...binds, page.size + 1, (page.page - 1) * page.size).all<Row>();
  return finishPage((result.results ?? []).map(row => {
    if (row.hitCount == null || row.missCount == null) return { ...row, hitRate: null };
    const hits = Number(row.hitCount), misses = Number(row.missCount);
    return { ...row, hitRate: hits + misses ? 100 * hits / (hits + misses) : null };
  }), page);
}

export async function readAdminRecordPage(env: Database, search: URLSearchParams, hasClosure: Visibility, page: OrganizerPage, tab: string): Promise<Row[]> {
  // A historical link can outlive a closure merge. Keep ordinary records,
  // titles and statistics hidden according to the current closure projection,
  // but allow an explicit history drill-down to read the requested series so
  // stale records remain reviewable instead of rendering an empty page.
  const directHistorySeries = tab === 'history' && search.get('seriesId') !== null;
  const where = [directHistorySeries ? '1=1' : adminSeriesVisibility(hasClosure)];
  const ruleReady = organizerRuleImpactReadySql();
  const statusSql = `CASE WHEN r.verification_status IN ('verified_hit','verified_miss')
    AND (r.mark<>'observed' OR NOT (${ruleReady}) OR s.recognition_status<>'recognized') THEN 'unverified' ELSE r.verification_status END`;
  const binds: unknown[] = [];
  seriesFilters(search, where, binds);
  if (tab === 'history' || tab === 'backfill') where.push("r.mark<>'prediction' AND r.verification_status<>'not_applicable'");
  if (tab === 'backfill') where.push("r.mark='missing'");
  for (const [key, field] of [
    ['issueNo', 'r.issue_no'], ['issueYear', 'r.issue_year'],
  ] as const) {
    const value = numeric(search, key);
    if (value !== undefined) { where.push(`${field}=?`); binds.push(value); }
  }
  for (const [key, field] of [
    ['issueKey', 'r.issue_key'], ['mark', 'r.mark'], ['missingKind', 'r.missing_kind'],
    ['verificationStatus', `(${statusSql})`],
  ] as const) {
    const value = search.get(key);
    if (value) { where.push(`${field}=?`); binds.push(value); }
  }
  const number = numeric(search, 'number');
  if (number !== undefined) {
    where.push('EXISTS (SELECT 1 FROM json_each(r.numbers_json) n WHERE CAST(n.value AS INTEGER)=?)');
    binds.push(number);
  }
  const timing = search.get('drawTiming');
  if (timing === 'unknown') where.push("EXISTS (SELECT 1 FROM article_organizer_draw_check_current dc WHERE dc.record_id=r.id AND dc.collection_timing NOT IN ('pre_draw','post_draw'))");
  else if (timing === 'pre_draw' || timing === 'post_draw') {
    where.push('EXISTS (SELECT 1 FROM article_organizer_draw_check_current dc WHERE dc.record_id=r.id AND dc.collection_timing=?)');
    binds.push(timing);
  }
  // Page the narrow IDs before joining checks. The view is never joined to
  // every historical record merely to render a page.
  const order = search.get('seriesId') ? 'r.issue_key DESC,r.id DESC' : 'r.id DESC';
  const sql = `WITH page AS MATERIALIZED (
    SELECT r.id FROM article_organizer_records r JOIN article_organizer_series s ON s.id=r.series_id
    WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ? OFFSET ?)
    SELECT r.id,r.series_id AS seriesId,r.issue_no AS issueNo,r.issue_key AS issueKey,
      r.issue_epoch AS issueEpoch,r.issue_year AS issueYear,r.mark,r.missing_kind AS missingKind,
      r.pick_text AS pickText,r.numbers_json AS numbersJson,r.source_label AS sourceLabel,
      ${statusSql} AS verificationStatus,CASE WHEN (${statusSql}) IN ('verified_hit','verified_miss') THEN r.verified_hit_count END AS verifiedHitCount,
      s.normalized_title AS title,s.gameplay,${ruleCategorySql('s')} AS ruleCategory,${recognitionSql('s')} AS recognitionStatus,s.sub_play AS subPlay,s.direction,
      c.name AS columnName,src.name AS sourceName
    FROM page p CROSS JOIN article_organizer_records r ON r.id=p.id
      CROSS JOIN article_organizer_series s ON s.id=r.series_id ${seriesJoins}
    ORDER BY ${order}`;
  const result = await env.DB.prepare(sql).bind(...binds, page.size + 1, (page.page - 1) * page.size).all<Row>();
  const rows = finishPage(result.results ?? [], page);
  if (!rows.length) return rows;
  // A LEFT JOIN to the current-check view causes SQLite to materialize the
  // entire view. A bounded lookup lets the view use its record primary key.
  const checks = await env.DB.prepare(`SELECT record_id AS recordId,check_status AS drawCheckStatus,
    hit_count AS drawCheckHitCount,expected_hit_count AS drawCheckExpectedHitCount,
    collection_timing AS drawCheckTiming,source_unverified AS drawCheckSourceUnverified
    FROM article_organizer_draw_check_current WHERE record_id IN (SELECT value FROM json_each(?)) AND ${ruleReady}`)
    .bind(JSON.stringify(rows.map(row => Number(row.id)))).all<Row>();
  const byId = new Map((checks.results ?? []).map(row => [Number(row.recordId), row]));
  return rows.map(row => ({ ...row, ...byId.get(Number(row.id)) }));
}

export async function readAdminEvidencePage(env: Database, search: URLSearchParams, hasClosure: Visibility, page: OrganizerPage): Promise<Row[]> {
  const where = [adminSeriesVisibility(hasClosure)];
  const binds: unknown[] = [];
  seriesFilters(search, where, binds);
  for (const [key, field] of [['recordId', 'e.record_id'], ['snapshotId', 'e.id'], ['articleId', 'e.article_id'], ['issueNo', 'e.issue_no'], ['issueYear', 'e.issue_year']] as const) {
    const value = numeric(search, key);
    if (value !== undefined) { where.push(`${field}=?`); binds.push(value); }
  }
  // Text is read only after an explicit snapshot selection.
  const fragment = search.get('snapshotId') ? ',e.body_fragment AS bodyFragment' : '';
  const order = search.get('recordId') ? 'e.captured_at DESC,e.id DESC' : 'e.id DESC';
  const result = await env.DB.prepare(`WITH page AS MATERIALIZED (
      SELECT e.id FROM article_organizer_evidence_snapshots e JOIN article_organizer_records r ON r.id=e.record_id
        AND r.issue_no=e.issue_no AND r.issue_key=e.issue_key
        AND (r.issue_year IS NULL OR e.issue_year IS NULL OR r.issue_year=e.issue_year)
        JOIN article_organizer_series s ON s.id=r.series_id
      WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ? OFFSET ?)
    SELECT e.id,e.record_id AS recordId,e.article_id AS articleId,
      e.issue_no AS issueNo,e.issue_key AS issueKey,e.raw_title AS rawTitle,e.evidence_hash AS evidenceHash,
      e.captured_at AS capturedAt,CASE WHEN e.raw_article_deleted=1 OR a.id IS NULL OR a.is_deleted=1
        THEN 1 ELSE 0 END AS rawArticleDeleted,
      s.id AS seriesId,s.normalized_title AS title,s.gameplay,${ruleCategorySql('s')} AS ruleCategory,${recognitionSql('s')} AS recognitionStatus,s.sub_play AS subPlay
      ${fragment}
    FROM page p CROSS JOIN article_organizer_evidence_snapshots e ON e.id=p.id
      CROSS JOIN article_organizer_records r ON r.id=e.record_id
      CROSS JOIN article_organizer_series s ON s.id=r.series_id LEFT JOIN articles a ON a.id=e.article_id
    ORDER BY ${order}`)
    .bind(...binds, page.size + 1, (page.page - 1) * page.size).all<Row>();
  return finishPage(result.results ?? [], page);
}
