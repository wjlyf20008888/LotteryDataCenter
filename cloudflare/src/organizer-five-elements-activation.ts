import type { Env } from './domain';
import { prepareD1BoundStatement } from './d1-safe-batch';
import { mutateOrganizerRuleWithImpact } from './organizer-rule-impact';
import { getHistoricalNaYinCandidate, HISTORICAL_NAYIN_PROVENANCE } from './historical-nayin-candidates';

export interface FiveElementsActivation {
  year: number;
  sourceKey: string;
  issueFrom: number;
  issueTo?: number;
  sourceReference: string;
  confirmation: string;
  actor: string;
}

export async function readOrganizerFiveElementsYear(env: Pick<Env, 'DB'>): Promise<number> {
  const row = await env.DB.prepare(`SELECT json_extract(CASE WHEN json_valid(v.snapshot_json) THEN v.snapshot_json ELSE '{}' END,'$.year') AS year
    FROM article_organizer_rule_versions v JOIN article_organizer_rule_catalog c ON c.id=v.rule_id
    WHERE c.rule_key='builtin.五行' AND v.change_reason='管理员选择五行年度' ORDER BY v.id DESC LIMIT 1`)
    .first<{ year: number }>();
  return row?.year === 2027 ? 2027 : 2026;
}

/** The administrator selects a rule year explicitly. A year-wide selection
 * applies to all sources in that year; it never changes another year's rows. */
export async function enableOrganizerFiveElementsForYear(
  env: Pick<Env, 'DB'>, input: { year: number; actor: string },
): Promise<string> {
  const { year } = input;
  const actor = input.actor.trim();
  if ((year !== 2026 && year !== 2027) || !actor || actor.length > 120) throw new Error('请选择有效的五行规则年度。');
  const candidate = getHistoricalNaYinCandidate(year);
  if (candidate.evidenceCoverage !== 'legacy_acceptance_table') throw new Error('该年度没有已保存的历史映射依据。');
  const catalog = await env.DB.prepare("SELECT id,version,updated_at AS updatedAt FROM article_organizer_rule_catalog WHERE rule_key='builtin.五行' AND category_key='五行' AND rule_kind='annual'")
    .first<{ id: number; version: string; updatedAt: string }>();
  if (!catalog) throw new Error('五行规则目录不存在。');
  const snapshotSql = `SELECT json_group_array(json(item)) AS snapshot FROM (
    SELECT json_object('id',id,'number',number,'value',value,'status',verification_status,'source',source_key,
      'reference',source_reference,'from',effective_issue_from,'to',effective_issue_to,
      'dateFrom',effective_date_from,'dateTo',effective_date_to,'updatedAt',updated_at) AS item
    FROM article_organizer_rule_values WHERE rule_id=? AND effective_year=? ORDER BY number,id)`;
  const previous = await prepareD1BoundStatement(env.DB, snapshotSql, [catalog.id, year]).first<{ snapshot: string }>();
  const rows = JSON.parse(previous?.snapshot ?? '[]') as Array<{
    number: number; value: string; status: string; reference: string | null;
    source: string | null; from: number | null; to: number | null; dateFrom: string | null; dateTo: string | null;
  }>;
  if (rows.length && (rows.length !== 49 || new Set(rows.map(row => row.number)).size !== 49
    || rows.some(row => !Number.isSafeInteger(row.number) || row.number < 1 || row.number > 49 || !/^[金木水火土]$/u.test(row.value)))) {
    throw new Error('该年度五行映射不完整或存在重复，请先修复映射。');
  }
  const isHistorical = rows.every((row, index) => row.number === candidate.rows[index].number && row.value === candidate.rows[index].element);
  const isConfirmed = (row: typeof rows[number]) => row.status === 'verified' && !!row.reference?.trim();
  if (!isHistorical && !rows.every(isConfirmed)) {
    throw new Error('与历史候选不同的五行映射须先逐条核验并填写人工依据。');
  }
  const now = new Date().toISOString();
  const version = 'manual-' + crypto.randomUUID().replaceAll('-', '');
  const prefix = `管理员选择 ${year} 年五行规则；`;
  const historicalReference = `${prefix}历史依据：${HISTORICAL_NAYIN_PROVENANCE.algorithmPath} SHA-256 ${HISTORICAL_NAYIN_PROVENANCE.algorithmSha256}`;
  const reference = !isHistorical || rows.some(row => isConfirmed(row) && !row.reference?.startsWith(historicalReference))
    ? `${prefix}人工依据见各号码已核验的来源。${isHistorical ? ' 未核验候选采用历史依据。' : ''}` : historicalReference;
  // Seed only an absent year from the historical table.
  const insert = prepareD1BoundStatement(env.DB, `INSERT INTO article_organizer_rule_values
    (rule_id,effective_year,number,value,verification_status,source_reference,notes,source_key,created_at,updated_at)
    SELECT ?,?,json_extract(j.value,'$.number'),json_extract(j.value,'$.element'),'pending_review',?,'管理员选择年度规则',NULL,?,?
    FROM json_each(?) j WHERE NOT EXISTS (SELECT 1 FROM article_organizer_rule_values WHERE rule_id=? AND effective_year=?)
      AND EXISTS (SELECT 1 FROM article_organizer_rule_catalog WHERE id=? AND version=? AND updated_at=?)
    RETURNING number`, [catalog.id, year, historicalReference, now, now, JSON.stringify(candidate.rows),
    catalog.id, year, catalog.id, catalog.version, catalog.updatedAt]);
  // Use the initial snapshot for an existing mapping and the exact inserted
  // timestamp for a newly seeded one. The version row below fences failure.
  const confirmed = `(verification_status='verified' AND length(trim(COALESCE(source_reference,'')))>0)`;
  const update = prepareD1BoundStatement(env.DB, `UPDATE article_organizer_rule_values SET verification_status='verified',
    source_key=CASE WHEN ${confirmed} THEN source_key ELSE NULL END,
    source_reference=CASE WHEN ${confirmed} THEN CASE WHEN substr(source_reference,1,length(?))=? THEN source_reference
      ELSE ? || '人工依据：' || source_reference END ELSE ? END,
    effective_issue_from=CASE WHEN ${confirmed} THEN effective_issue_from ELSE NULL END,
    effective_issue_to=CASE WHEN ${confirmed} THEN effective_issue_to ELSE NULL END,
    effective_date_from=CASE WHEN ${confirmed} THEN effective_date_from ELSE NULL END,
    effective_date_to=CASE WHEN ${confirmed} THEN effective_date_to ELSE NULL END,updated_at=?
    WHERE rule_id=? AND effective_year=? AND EXISTS (
      SELECT 1 FROM article_organizer_rule_catalog WHERE id=? AND version=? AND updated_at=?)
    AND ((?=1 AND (${snapshotSql})=?) OR (?=0 AND
      (SELECT count(*) FROM article_organizer_rule_values WHERE rule_id=? AND effective_year=? AND updated_at=?)=49))
    RETURNING number`, [prefix, prefix, prefix, historicalReference, now, catalog.id, year, catalog.id, catalog.version, catalog.updatedAt,
    rows.length ? 1 : 0, catalog.id, year, previous?.snapshot ?? '[]', rows.length ? 1 : 0, catalog.id, year, now]);
  const activate = prepareD1BoundStatement(env.DB, `UPDATE article_organizer_rule_catalog SET verification_status='verified',
    is_enabled=1,version=?,source_reference=?,updated_at=? WHERE id=? AND version=? AND updated_at=?
    AND (SELECT count(*) FROM article_organizer_rule_values WHERE rule_id=? AND effective_year=?
      AND verification_status='verified' AND updated_at=?)=49`,
  [version, reference, now, catalog.id, catalog.version, catalog.updatedAt, catalog.id, year, now]);
  const hasScope = rows.some(row => isConfirmed(row) && [row.source, row.from, row.to, row.dateFrom, row.dateTo]
    .some(value => value != null));
  const snapshot = JSON.stringify({ year, scope: hasScope ? 'preserved_value_scopes' : 'all_sources_full_year', previousVersion: catalog.version,
    previousValues: rows, sourceReference: reference });
  const saveVersion = prepareD1BoundStatement(env.DB, `INSERT INTO article_organizer_rule_versions
    (rule_id,version,snapshot_json,changed_by,changed_at,change_reason)
    SELECT CASE WHEN version=? THEN id ELSE NULL END,?,?,?,?,'管理员选择五行年度'
    FROM article_organizer_rule_catalog WHERE id=?`, [version, version, snapshot, actor, now, catalog.id]);
  const result = await mutateOrganizerRuleWithImpact(env.DB, rows.length ? update : insert,
    { operation: 'update', before: { kind: 'catalog_year', ruleKey: 'builtin.五行', year },
      after: { kind: 'catalog_year', ruleKey: 'builtin.五行', year } }, actor, now, false,
    rows.length ? [activate, saveVersion] : [update, activate, saveVersion]);
  // insert must precede update for an absent year, so that all statements
  // participate in one guarded D1 transaction.
  if (result.results?.length !== 49) throw new Error('五行规则已变更，请刷新后重试。');
  return version;
}

/** Explicitly confirm the applicability of the existing 2026 values. No
 * historical articles, records or derived frequencies are modified here. */
export async function activateOrganizerFiveElements(env: Pick<Env, 'DB'>, input: FiveElementsActivation): Promise<string> {
  const source = input.sourceKey.trim().toLowerCase();
  const reference = input.sourceReference.trim();
  const actor = input.actor.trim();
  if (input.year !== 2026 || input.confirmation !== 'CONFIRM_FIVE_ELEMENTS_2026'
    || !/^[a-z0-9_-]{1,80}$/.test(source) || reference.length < 4 || reference.length > 1000
    || !actor || actor.length > 120 || !Number.isSafeInteger(input.issueFrom) || input.issueFrom < 1 || input.issueFrom > 9999
    || (input.issueTo != null && (!Number.isSafeInteger(input.issueTo) || input.issueTo < input.issueFrom || input.issueTo > 9999))) {
    throw new Error('请确认2026年五行映射的适用来源、起始期号及可追溯依据。');
  }
  const catalog = await env.DB.prepare("SELECT id,version,updated_at AS updatedAt FROM article_organizer_rule_catalog WHERE rule_key='builtin.五行' AND category_key='五行' AND rule_kind='annual'")
    .first<{ id: number; version: string; updatedAt: string }>();
  const sourceRow = await env.DB.prepare('SELECT id FROM sources WHERE source_key=?').bind(source).first<{ id: number }>();
  if (!catalog || !sourceRow) throw new Error('五行目录或指定来源不存在。');
  // Ordered, bounded by the unique rule/year/number identity. The same
  // expression is checked again inside the transaction to fence concurrent edits.
  const valuesSql = `SELECT json_group_array(json(item)) AS snapshot FROM (
    SELECT json_object('number',number,'value',value,'status',verification_status,'source',source_key,
      'reference',source_reference,'from',effective_issue_from,'to',effective_issue_to,
      'dateFrom',effective_date_from,'dateTo',effective_date_to,'updatedAt',updated_at) AS item
    FROM article_organizer_rule_values WHERE rule_id=? AND effective_year=2026 ORDER BY number)`;
  const previous = await prepareD1BoundStatement(env.DB, valuesSql, [catalog.id]).first<{ snapshot: string }>();
  let values: Array<{ number: number; value: string }> = [];
  try { values = JSON.parse(previous?.snapshot ?? '[]'); } catch { throw new Error('五行映射内容无效。'); }
  if (values.length !== 49 || new Set(values.map(v => v.number)).size !== 49
    || values.some(v => !Number.isSafeInteger(v.number) || v.number < 1 || v.number > 49 || !/^[金木水火土]$/u.test(v.value))) {
    throw new Error('五行映射必须包含01至49各一条有效属性。');
  }
  const now = new Date().toISOString();
  const version = 'manual-' + crypto.randomUUID().replaceAll('-', '');
  const update = prepareD1BoundStatement(env.DB, `UPDATE article_organizer_rule_values SET
    verification_status='verified',source_key=?,source_reference=?,effective_issue_from=?,effective_issue_to=?,
    effective_date_from=NULL,effective_date_to=NULL,updated_at=?
    WHERE rule_id=? AND effective_year=2026 AND EXISTS (
      SELECT 1 FROM article_organizer_rule_catalog c WHERE c.id=? AND c.version=? AND c.updated_at=?
        AND c.rule_key='builtin.五行' AND c.category_key='五行' AND c.rule_kind='annual')
      AND (${valuesSql})=?
    RETURNING number`, [source, reference, input.issueFrom, input.issueTo ?? null, now, catalog.id,
      catalog.id, catalog.version, catalog.updatedAt, catalog.id, previous!.snapshot]);
  const activate = prepareD1BoundStatement(env.DB, `UPDATE article_organizer_rule_catalog SET
    verification_status='verified',is_enabled=1,version=?,source_reference=?,updated_at=?
    WHERE id=? AND (SELECT count(*) FROM article_organizer_rule_values WHERE rule_id=? AND effective_year=2026
      AND verification_status='verified' AND source_key=? AND updated_at=? AND source_reference=?)=49`,
    [version, reference, now, catalog.id, catalog.id, source, now, reference]);
  const snapshot = JSON.stringify({ year: 2026, sourceKey: source, issueFrom: input.issueFrom,
    issueTo: input.issueTo ?? null, sourceReference: reference, previousVersion: catalog.version, previousValues: values });
  const saveVersion = prepareD1BoundStatement(env.DB, `INSERT INTO article_organizer_rule_versions
    (rule_id,version,snapshot_json,changed_by,changed_at,change_reason)
    SELECT id,?,?,?,?,'人工确认启用2026五行' FROM article_organizer_rule_catalog WHERE id=? AND version=?`,
    [version, snapshot, actor, now, catalog.id, version]);
  const result = await mutateOrganizerRuleWithImpact(env.DB, update,
    { operation: 'update', before: { kind: 'catalog_year', ruleKey: 'builtin.五行', year: 2026 },
      after: { kind: 'catalog_year', ruleKey: 'builtin.五行', year: 2026 } }, actor, now, false, [activate, saveVersion]);
  if (result.results?.length !== 49) throw new Error('五行配置已变更，请刷新后重新确认。');
  return version;
}
