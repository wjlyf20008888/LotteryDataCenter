import type { Env } from './domain';
import { prepareD1BoundStatement } from './d1-safe-batch';
import { mutateOrganizerRuleWithImpact } from './organizer-rule-impact';

export interface FiveElementsActivation {
  year: number;
  sourceKey: string;
  issueFrom: number;
  issueTo?: number;
  sourceReference: string;
  confirmation: string;
  actor: string;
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
