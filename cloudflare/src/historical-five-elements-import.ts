import type { Env } from './domain';
import { getHistoricalNaYinCandidate, HISTORICAL_NAYIN_PROVENANCE } from './historical-nayin-candidates';
import { prepareD1BoundStatement } from './d1-safe-batch';
import { mutateOrganizerRuleWithImpact } from './organizer-rule-impact';

export type HistoricalFiveElementsYear = 2026 | 2027;
export interface HistoricalFiveElementsImportInput {
  year: HistoricalFiveElementsYear;
  confirmation: string;
  actor: string;
}
export interface HistoricalFiveElementsImportResult {
  year: HistoricalFiveElementsYear;
  inserted: 49;
  version: string;
}
export interface HistoricalFiveElementsValue {
  valueId: number;
  ruleId: number;
  year: HistoricalFiveElementsYear;
  number: number | null;
  value: string;
  verificationStatus: 'pending_review' | 'verified' | 'disabled';
  sourceReference: string;
  sourceKey: string | null;
  notes: string;
  issueFrom: number | null;
  issueTo: number | null;
  dateFrom: string | null;
  dateTo: string | null;
}

export function historicalFiveElementsConfirmation(year: number): string {
  if (year !== 2026 && year !== 2027) throw new Error('仅支持 2026 或 2027 历史五行验收表。');
  return `IMPORT_HISTORICAL_FIVE_ELEMENTS_${year}`;
}

function historicalSourceReference(year: HistoricalFiveElementsYear): string {
  const p = HISTORICAL_NAYIN_PROVENANCE;
  return `LotteryManager V6.1 historical acceptance ${year}; ${p.algorithmPath} SHA-256 ${p.algorithmSha256}; `
    + `${p.acceptancePath} SHA-256 ${p.acceptanceSha256}`;
}

const NOTE_SUFFIX = '。目标来源及生效期号和日期未确认，须人工核验。';

/** Allow an empty catalog or exactly the untouched import of the other year.
 * The same predicate is used for the preliminary read and the atomic insert. */
function eligibility(year: HistoricalFiveElementsYear) {
  const other = year === 2026 ? 2027 : 2026;
  const sql = `SELECT c.id FROM article_organizer_rule_catalog c
    WHERE c.rule_key='builtin.五行' AND c.category_key='五行' AND c.rule_kind='annual'
      AND c.verification_status='pending_review' AND c.is_enabled=0
      AND NOT EXISTS (SELECT 1 FROM article_organizer_rule_values v WHERE v.rule_id=c.id AND v.effective_year=?)
      AND (NOT EXISTS (SELECT 1 FROM article_organizer_rule_values v WHERE v.rule_id=c.id)
        OR EXISTS (SELECT 1 FROM article_organizer_rule_versions rv
          WHERE rv.rule_id=c.id AND rv.version=c.version AND c.version GLOB ?
            AND length(c.version)=39 AND substr(c.version,12) NOT GLOB '*[^0-9a-f]*'
            AND rv.change_reason='导入历史五行待核候选'
            AND json_extract(CASE WHEN json_valid(rv.snapshot_json) THEN rv.snapshot_json ELSE '{}' END,
              '$.historicalCandidate.year')=?
            AND json_extract(CASE WHEN json_valid(rv.snapshot_json) THEN rv.snapshot_json ELSE '{}' END,
              '$.historicalCandidate.sourceReference')=?
            AND (SELECT count(*) FROM article_organizer_rule_values v WHERE v.rule_id=c.id)=49
            AND NOT EXISTS (SELECT 1 FROM article_organizer_rule_values v WHERE v.rule_id=c.id AND (
              v.effective_year IS NOT ? OR v.verification_status IS NOT 'pending_review'
              OR v.source_reference IS NOT ? OR v.notes IS NOT ('历史候选 '||c.version||?)
              OR v.source_key IS NOT NULL OR v.effective_issue_from IS NOT NULL OR v.effective_issue_to IS NOT NULL
              OR v.effective_date_from IS NOT NULL OR v.effective_date_to IS NOT NULL
              OR v.created_at IS NOT rv.changed_at OR v.updated_at IS NOT rv.changed_at
              OR NOT EXISTS (SELECT 1 FROM json_each(?) j
                WHERE json_extract(j.value,'$.number')=v.number AND json_extract(j.value,'$.element')=v.value)
            ))
            AND (SELECT count(DISTINCT v.number) FROM article_organizer_rule_values v WHERE v.rule_id=c.id)=49
        ))`;
  const reference = historicalSourceReference(other);
  return { sql, params: [year, `nayin-${other}-*`, other, reference, other, reference, NOTE_SUFFIX,
    JSON.stringify(getHistoricalNaYinCandidate(other).rows)] };
}

/** Read the IDs needed by the existing rule-value editor. This includes
 * manually reviewed rows so the editor can reopen them after a save. */
export async function readHistoricalFiveElementsValues(
  env: Pick<Env, 'DB'>, year: HistoricalFiveElementsYear,
): Promise<HistoricalFiveElementsValue[]> {
  historicalFiveElementsConfirmation(year);
  const result = await env.DB.prepare(`SELECT v.id AS valueId,v.rule_id AS ruleId,v.effective_year AS year,
    v.number,v.value,v.verification_status AS verificationStatus,v.source_reference AS sourceReference,
    v.source_key AS sourceKey,v.notes,v.effective_issue_from AS issueFrom,v.effective_issue_to AS issueTo,
    v.effective_date_from AS dateFrom,v.effective_date_to AS dateTo
    FROM article_organizer_rule_values v JOIN article_organizer_rule_catalog c ON c.id=v.rule_id
    WHERE c.rule_key='builtin.五行' AND c.rule_kind='annual' AND v.effective_year=?
    ORDER BY v.number,v.id`).bind(year).all<HistoricalFiveElementsValue>();
  return result.results ?? [];
}

/** The caller must authenticate the administrator and validate CSRF. One
 * explicit confirmation imports one year. No source or effective boundary is
 * inferred from the historical acceptance table. */
export async function importHistoricalFiveElementsCandidates(
  env: Pick<Env, 'DB'>, input: HistoricalFiveElementsImportInput,
): Promise<HistoricalFiveElementsImportResult> {
  const confirmation = historicalFiveElementsConfirmation(input.year);
  if (input.confirmation !== confirmation) throw new Error('请显式确认所选年度的历史五行候选导入。');
  const actor = typeof input.actor === 'string' ? input.actor.trim() : '';
  if (!actor || actor.length > 120) throw new Error('缺少有效的管理员身份。');
  const gate = eligibility(input.year);
  const catalog = await prepareD1BoundStatement(env.DB, gate.sql, gate.params).first<{ id: number }>();
  if (!catalog) throw new Error('builtin.五行 必须处于禁用待核状态，所选年度不得已有值，其他年度仅允许本机制的完整未修改候选。');

  const candidate = getHistoricalNaYinCandidate(input.year);
  if (candidate.evidenceCoverage !== 'legacy_acceptance_table' || candidate.rows.length !== 49) {
    throw new Error('历史五行验收表无效。');
  }
  const now = new Date().toISOString();
  // Keep the version within the existing catalog editor's 40 character limit.
  const version = `nayin-${input.year}-${crypto.randomUUID().replaceAll('-', '').slice(0, 28)}`;
  const provenance = HISTORICAL_NAYIN_PROVENANCE;
  const sourceReference = historicalSourceReference(input.year);
  const note = `历史候选 ${version}${NOTE_SUFFIX}`;
  const rows = JSON.stringify(candidate.rows);
  // Recheck the selected year and the other year's provenance in the write
  // transaction before inserting any rows.
  const insert = prepareD1BoundStatement(env.DB, `WITH eligible AS MATERIALIZED (
    ${gate.sql} AND c.id=?)
    INSERT INTO article_organizer_rule_values(rule_id,effective_year,number,value,verification_status,
      source_reference,notes,source_key,created_at,updated_at)
    SELECT eligible.id,?,json_extract(j.value,'$.number'),json_extract(j.value,'$.element'),'pending_review',?,?,NULL,?,?
    FROM eligible CROSS JOIN json_each(?) j RETURNING number`, [...gate.params, catalog.id, input.year, sourceReference, note, now, now, rows]);

  const updateVersion = prepareD1BoundStatement(env.DB, `UPDATE article_organizer_rule_catalog SET version=?,updated_at=?
    WHERE id=? AND rule_key='builtin.五行' AND rule_kind='annual' AND verification_status='pending_review' AND is_enabled=0
      AND (SELECT count(*) FROM article_organizer_rule_values WHERE rule_id=? AND notes=?)=49`,
  [version, now, catalog.id, catalog.id, note]);
  // The NOT NULL rule_id rejects the entire batch if the version update did
  // not happen after a successful insert. With no inserted rows this is a no-op.
  const saveVersion = prepareD1BoundStatement(env.DB, `INSERT INTO article_organizer_rule_versions
    (rule_id,version,snapshot_json,changed_by,changed_at,change_reason)
    SELECT CASE WHEN c.version=? THEN c.id ELSE NULL END,?,
      json_object('ruleKey',c.rule_key,'categoryKey',c.category_key,'name',c.display_name,'kind',c.rule_kind,
        'verificationStatus',c.verification_status,'isEnabled',c.is_enabled,'version',c.version,
        'sourceReference',c.source_reference,'notes',c.notes,'historicalCandidate',json(?)),?,?,?
    FROM article_organizer_rule_catalog c WHERE c.id=? AND EXISTS (
      SELECT 1 FROM article_organizer_rule_values v WHERE v.rule_id=c.id AND v.notes=?)`,
  [version, version, JSON.stringify({ year: input.year, status: 'pending_review', isEnabled: false,
    targetSourceKey: null, effectiveBoundary: null, provenance, sourceReference, rows: candidate.rows }),
  actor, now, '导入历史五行待核候选', catalog.id, note]);

  // Pending values do not change an active mapping. The shared rule impact
  // mechanism records the change, and the version is saved in the same batch.
  const result = await mutateOrganizerRuleWithImpact(env.DB, insert,
    { operation: 'create', after: { kind: 'catalog_year', ruleKey: 'builtin.五行', year: input.year } },
    actor, now, false, [updateVersion, saveVersion]);
  // D1 can report meta.changes=0 for a WITH ... INSERT even after committing
  // the rows. RETURNING is the statement's authoritative inserted-row result.
  if (result.results?.length !== 49) throw new Error('五行目录状态已变化或所选年度已有值，导入已拒绝。');
  return { year: input.year, inserted: 49, version };
}
