import { ATTRIBUTE_COMPOSITION_RULES, canonicalGameplayName, RULE_LIBRARY_CATEGORIES } from './article-organizer-rule-library';
import { organizerGameplayDependsOnRule } from './article-organizer-rule-recognition';
import { organizerRuleCategory } from './organizer-rule-category';
import { prepareD1BoundStatement } from './d1-safe-batch';
import { assertOrganizerRuleTriggerMigration } from './organizer-rule-migration-guard';

/** Locators are resolved inside the mutation transaction. */
export type OrganizerRuleImpactLocator =
  | { kind: 'catalog_id'; id: number }
  | { kind: 'catalog_key'; ruleKey: string }
  | { kind: 'catalog_year'; ruleKey: string; year: number }
  | { kind: 'value_id'; id: number }
  | { kind: 'value_match'; ruleId: number; year?: number | null; number?: number | null;
      value: string; sourceKey?: string | null; issueFrom?: number | null; issueTo?: number | null;
      dateFrom?: string | null; dateTo?: string | null };

export type OrganizerRuleMutationImpact =
  | { operation: 'create'; after: OrganizerRuleImpactLocator; before?: OrganizerRuleImpactLocator }
  | { operation: 'update'; before: OrganizerRuleImpactLocator; after: OrganizerRuleImpactLocator }
  | { operation: 'delete'; before: OrganizerRuleImpactLocator; after?: never };

export type OrganizerTextRuleLocator =
  | { kind: 'text_id'; id: number }
  | { kind: 'text_match'; ruleType: string; pattern: string; replacement: string };
export type OrganizerTextRuleMutationImpact =
  | { operation: 'create'; after: OrganizerTextRuleLocator; before?: OrganizerTextRuleLocator }
  | { operation: 'update'; before: OrganizerTextRuleLocator; after: OrganizerTextRuleLocator }
  | { operation: 'delete'; before: OrganizerTextRuleLocator; after?: never };

type Query = { sql: string; params: unknown[] };
type Locator = OrganizerRuleImpactLocator | OrganizerTextRuleLocator;

/** A changed component also affects series using its composed attributes. */
function seriesDependsOnCategory(gameplay: string, category: string): boolean {
  const name = canonicalGameplayName(gameplay);
  if (organizerRuleCategory(name) === category) return true;
  const seen = new Set<string>();
  const depends = (attribute: string): boolean => {
    if (seen.has(attribute)) return false;
    seen.add(attribute);
    if (organizerGameplayDependsOnRule(attribute, category)) return true;
    const components = Object.prototype.hasOwnProperty.call(ATTRIBUTE_COMPOSITION_RULES, attribute)
      ? ATTRIBUTE_COMPOSITION_RULES[attribute] : [];
    return components.some(depends);
  };
  return depends(name);
}
const IMPACT = 'article_organizer_rule_impact';
const IGNORED = 'article_organizer_rule_ignored';
const GATE_ACTION = 'article_organizer_rule_gate_v1';
// Reserved negative audit ID. Normal audit rows use AUTOINCREMENT. This row is
// a mutable outbox projection; the positive-ID impact and progress rows remain
// append-only evidence. No schema change or action index is required.
export const ORGANIZER_RULE_GATE_ID = -74120261230;
const GATE = ORGANIZER_RULE_GATE_ID;

function locatorQuery(locator: Locator, sourceColumn: boolean): Query {
  if (locator.kind === 'text_id' || locator.kind === 'text_match') {
    const base = `SELECT id,rule_type AS ruleType,gameplay,updated_at AS updatedAt
      FROM article_organizer_rules`;
    return locator.kind === 'text_id'
      ? { sql: `${base} WHERE id=?`, params: [locator.id] }
      : { sql: `${base} WHERE rule_type=? AND pattern=? AND replacement=?`,
          params: [locator.ruleType, locator.pattern, locator.replacement] };
  }
  const catalog = `SELECT id AS ruleId,category_key AS categoryKey,rule_kind AS ruleKind,
    updated_at AS catalogUpdatedAt FROM article_organizer_rule_catalog`;
  if (locator.kind === 'catalog_id') return { sql: `${catalog} WHERE id=?`, params: [locator.id] };
  if (locator.kind === 'catalog_key') return { sql: `${catalog} WHERE rule_key=?`, params: [locator.ruleKey] };
  if (locator.kind === 'catalog_year') return {
    sql: `${catalog} c WHERE c.rule_key=? AND EXISTS (SELECT 1 FROM article_organizer_rule_values v
      WHERE v.rule_id=c.id AND v.effective_year=?)`, params: [locator.ruleKey, locator.year],
  };
  if (!sourceColumn && locator.kind === 'value_match' && locator.sourceKey) {
    throw new Error('organizer_rule_source_schema_missing');
  }
  const source = sourceColumn ? 'v.source_key' : 'NULL';
  const base = `SELECT v.id AS valueId,c.id AS ruleId,c.category_key AS categoryKey,c.rule_kind AS ruleKind,
    v.effective_year AS effectiveYear,v.effective_issue_from AS effectiveIssueFrom,
    v.effective_issue_to AS effectiveIssueTo,v.effective_date_from AS effectiveDateFrom,
    v.effective_date_to AS effectiveDateTo,${source} AS sourceKey,v.value AS value,
    v.updated_at AS valueUpdatedAt,c.updated_at AS catalogUpdatedAt
    FROM article_organizer_rule_values v JOIN article_organizer_rule_catalog c ON c.id=v.rule_id`;
  if (locator.kind === 'value_id') return { sql: `${base} WHERE v.id=?`, params: [locator.id] };
  return { sql: `${base} WHERE v.rule_id=? AND v.effective_year IS ? AND v.number IS ?
    AND v.value=? AND ${source} IS ? AND v.effective_issue_from IS ? AND v.effective_issue_to IS ?
    AND v.effective_date_from IS ? AND v.effective_date_to IS ?`,
    params: [locator.ruleId, locator.year ?? null, locator.number ?? null, locator.value,
      locator.sourceKey ?? null, locator.issueFrom ?? null, locator.issueTo ?? null,
      locator.dateFrom ?? null, locator.dateTo ?? null] };
}

/** Catalog changes deliberately cover the whole category. Text rules can
 * reclassify any series, including previously unknown ones. Capture at most
 * one row per side even for a catalog containing many years of values. */
function scopeArray(locator: Locator | undefined, sourceColumn: boolean): Query {
  if (!locator) return { sql: "'[]'", params: [] };
  const q = locatorQuery(locator, sourceColumn);
  let scope: string;
  if (locator.kind === 'text_id' || locator.kind === 'text_match') {
    scope = `json_object('scopeType','catalog','ruleKind','fixed','categoryKey','*',
      'textRuleId',id,'ruleType',ruleType,'gameplay',gameplay,'updatedAt',updatedAt)`;
  } else if (locator.kind === 'catalog_id' || locator.kind === 'catalog_key' || locator.kind === 'catalog_year') {
    scope = `json_object('scopeType','catalog','ruleKind',ruleKind,'categoryKey',categoryKey,
      'ruleId',ruleId,'catalogUpdatedAt',catalogUpdatedAt)`;
  } else {
    scope = `json_object('scopeType','value','ruleKind',ruleKind,'categoryKey',categoryKey,
      'ruleId',ruleId,'valueId',valueId,'effectiveYear',effectiveYear,
      'effectiveIssueFrom',effectiveIssueFrom,'effectiveIssueTo',effectiveIssueTo,
      'effectiveDateFrom',effectiveDateFrom,'effectiveDateTo',effectiveDateTo,
      'sourceKey',sourceKey,'value',value,'valueUpdatedAt',valueUpdatedAt,'catalogUpdatedAt',catalogUpdatedAt)`;
  }
  return { sql: `(SELECT json_group_array(json(scope)) FROM
    (SELECT ${scope} AS scope FROM (${q.sql}) LIMIT 1))`, params: q.params };
}

/** Initialize by discovering existing outbox events, without rebuilding the
 * organizer. MAX(id) uses the audit primary key. Discovery is bounded below. */
export function prepareOrganizerRuleImpactGateInitialization(db: D1Database): D1PreparedStatement {
  return db.prepare(`INSERT INTO audit_logs(id,action,actor,target_type,target_id,detail_json,created_at)
    SELECT ${GATE},'${GATE_ACTION}','organizer','article_organizer_rule','gate-v1',
      json_object('version',1,'latest',COALESCE(MAX(id),0),'completed',0,'seriesCursor',0,
        'baselineRequired',CASE WHEN COALESCE(MAX(id),0)>0 THEN 1 ELSE 0 END,
        'legacyEventId',0,'legacyProbeId',0),strftime('%Y-%m-%dT%H:%M:%fZ','now')
    FROM audit_logs WHERE id>0
    ON CONFLICT(id) DO UPDATE SET action=CASE WHEN audit_logs.action='${GATE_ACTION}'
      AND audit_logs.target_type='article_organizer_rule' AND audit_logs.target_id='gate-v1'
      AND json_valid(audit_logs.detail_json) THEN audit_logs.action ELSE NULL END`);
}

const gateJson = `CASE WHEN json_valid(g.detail_json) THEN g.detail_json ELSE '{}' END`;
const gateIdentity = `g.id=${GATE} AND g.action='${GATE_ACTION}'
  AND g.target_type='article_organizer_rule' AND g.target_id='gate-v1'`;
const validGate = `json_extract(${gateJson},'$.version')=1
  AND json_type(${gateJson},'$.latest')='integer'
  AND json_type(${gateJson},'$.completed')='integer'
  AND json_type(${gateJson},'$.seriesCursor')='integer'
  AND json_type(${gateJson},'$.legacyEventId')='integer'
  AND json_type(${gateJson},'$.legacyProbeId')='integer'
  AND json_extract(${gateJson},'$.baselineRequired') IN (0,1)
  AND json_extract(${gateJson},'$.latest')>=json_extract(${gateJson},'$.completed')
  AND json_extract(${gateJson},'$.completed')>=0
  AND json_extract(${gateJson},'$.seriesCursor')>=0`;

/** Uncorrelated PK lookup. Apply to statistics/frequency SQL as well as the
 * rendered page. A missing gate preserves existing results until the first
 * mutation. Malformed and pending gates hide counts and rates as unknown. */
export function organizerRuleImpactReadySql(): string {
  return `(CASE WHEN EXISTS (SELECT 1 FROM audit_logs WHERE id=${GATE}) THEN
    EXISTS (SELECT 1 FROM audit_logs g WHERE ${gateIdentity} AND ${validGate}
    AND json_extract(${gateJson},'$.baselineRequired')=0
    AND json_extract(${gateJson},'$.latest')=json_extract(${gateJson},'$.completed')
    AND json_extract(${gateJson},'$.seriesCursor')=0
    AND json_extract(${gateJson},'$.legacyEventId')=0 AND json_extract(${gateJson},'$.legacyProbeId')=0)
    ELSE 1 END)`;
}

export interface OrganizerRuleImpactGate {
  version: 1;
  latest: number;
  completed: number;
  seriesCursor: number;
  baselineRequired: 0 | 1;
  legacyEventId: number;
  legacyProbeId: number;
}

export async function readOrganizerRuleImpactGate(db: D1Database): Promise<OrganizerRuleImpactGate | null> {
  const row = await db.prepare(`SELECT g.detail_json AS state FROM audit_logs g
    WHERE ${gateIdentity} AND ${validGate}`).first<{ state: string }>();
  if (!row) return null;
  const state = JSON.parse(row.state) as OrganizerRuleImpactGate;
  if (![state.latest, state.completed, state.seriesCursor, state.legacyEventId, state.legacyProbeId].every(n => Number.isSafeInteger(n) && n >= 0)
    || state.completed > state.latest || ![0, 1].includes(state.baselineRequired)) return null;
  return state;
}

function stateMatch(state: OrganizerRuleImpactGate): Query {
  validateState(state);
  return { sql: `SELECT 1 FROM audit_logs g WHERE ${gateIdentity} AND ${validGate}
    AND json_extract(${gateJson},'$.latest')=? AND json_extract(${gateJson},'$.completed')=?
    AND json_extract(${gateJson},'$.seriesCursor')=? AND json_extract(${gateJson},'$.baselineRequired')=?
    AND json_extract(${gateJson},'$.legacyEventId')=? AND json_extract(${gateJson},'$.legacyProbeId')=?`,
    params: [state.latest, state.completed, state.seriesCursor, state.baselineRequired, state.legacyEventId, state.legacyProbeId] };
}
function validateState(state: OrganizerRuleImpactGate): void {
  if (!state || state.version !== 1 || ![state.latest, state.completed, state.seriesCursor, state.legacyEventId, state.legacyProbeId]
    .every(n => Number.isSafeInteger(n) && n >= 0) || state.completed > state.latest
    || ![0, 1].includes(state.baselineRequired)) throw new Error('organizer_rule_gate_invalid');
}

async function mutate(db: D1Database, statement: D1PreparedStatement,
  impact: { before?: Locator; after?: Locator }, actor: string, now: string,
  afterMutation: readonly D1PreparedStatement[],
  explicitScopes?: { before: unknown[]; after: unknown[] }): Promise<D1Result> {
  await assertOrganizerRuleTriggerMigration(db);
  const columns = await db.prepare('PRAGMA table_info(article_organizer_rule_values)').all<{ name: string }>();
  const sourceColumn = (columns.results ?? []).some(c => c.name === 'source_key');
  const before = explicitScopes ? { sql: 'json(?)', params: [JSON.stringify(explicitScopes.before)] }
    : scopeArray(impact.before, sourceColumn);
  const after = explicitScopes ? { sql: 'json(?)', params: [JSON.stringify(explicitScopes.after)] }
    : scopeArray(impact.after, sourceColumn);
  const expected = impact.after ? locatorQuery(impact.after, sourceColumn) : undefined;
  const capture = prepareD1BoundStatement(db, `INSERT INTO audit_logs(action,actor,target_type,target_id,detail_json,created_at)
    VALUES('article_organizer_rule_capture',?,'article_organizer_rule',?,${before.sql},?)`,
    [actor, crypto.randomUUID(), ...before.params, now]);
  // last_insert_rowid() refers to capture, inside the same D1 batch. No
  // historical tables are read or written. Every attempt advances the gate,
  // including a no-op, which is later consumed as an ignored event.
  const mark = db.prepare(`UPDATE audit_logs SET detail_json=json_set(detail_json,
    '$.previousLatest',json_extract(detail_json,'$.latest'),'$.latest',last_insert_rowid())
    WHERE id=${GATE} AND action='${GATE_ACTION}'`);
  const finish = prepareD1BoundStatement(db, `UPDATE audit_logs SET
    action=CASE WHEN changes()=0 THEN '${IGNORED}'
      ${expected ? `WHEN NOT EXISTS (${expected.sql}) THEN NULL` : ''}
      ELSE '${IMPACT}' END,
    detail_json=json_object('before',json(detail_json),'after',json(${after.sql}))
    WHERE id=(SELECT json_extract(detail_json,'$.latest') FROM audit_logs WHERE id=${GATE})
      AND action='article_organizer_rule_capture'`,
    [...(expected?.params ?? []), ...after.params]);
  const settle = db.prepare(`UPDATE audit_logs AS g SET detail_json=json_remove(json_set(g.detail_json,'$.latest',
    CASE WHEN (SELECT action FROM audit_logs WHERE id=json_extract(g.detail_json,'$.latest'))='${IGNORED}'
      THEN json_extract(g.detail_json,'$.previousLatest') ELSE json_extract(g.detail_json,'$.latest') END),'$.previousLatest')
    WHERE g.id=${GATE}`);
  const result = await db.batch([prepareOrganizerRuleImpactGateInitialization(db), capture, mark,
    statement, finish, settle, ...afterMutation]);
  if (result.some(item => !item.success)) throw new Error('organizer_rule_impact_mutation_failed');
  return result[3];
}

/** Atomic mutation + small outbox event. The deprecated invalidateDraw
 * argument is ignored. Consumers must use the gate and bounded worker API. */
export function mutateOrganizerRuleWithImpact(db: D1Database, statement: D1PreparedStatement,
  impact: OrganizerRuleMutationImpact, actor: string, now = new Date().toISOString(),
  _invalidateDraw = false, afterMutation: readonly D1PreparedStatement[] = []): Promise<D1Result> {
  return mutate(db, statement, impact, actor, now, afterMutation);
}

/** Text aliases may change the identity of previously unknown series.
 * Their catalog/fixed '*' scope conservatively covers every series. */
export function mutateOrganizerTextRuleWithImpact(db: D1Database, statement: D1PreparedStatement,
  impact: OrganizerTextRuleMutationImpact, actor: string, now = new Date().toISOString(),
  afterMutation: readonly D1PreparedStatement[] = []): Promise<D1Result> {
  return mutate(db, statement, impact, actor, now, afterMutation);
}

/** For rule-year controls and other rule changes without a row locator.
 * Include both old and new scopes. Use catalog/fixed '*' if either scope is
 * uncertain. The caller must establish the old scope in the same transaction
 * or conservatively use '*'. A conditional no-op produces an ignored event. */
export interface OrganizerRuleOutboxScope {
  scopeType: 'catalog' | 'value';
  ruleKind: 'fixed' | 'annual' | 'source_custom';
  categoryKey: string;
  effectiveYear?: number | null;
  [key: string]: unknown;
}
export function mutateOrganizerScopedRuleWithImpact(db: D1Database, statement: D1PreparedStatement,
  scopes: { before: OrganizerRuleOutboxScope[]; after: OrganizerRuleOutboxScope[] }, actor: string,
  now = new Date().toISOString(), afterMutation: readonly D1PreparedStatement[] = []): Promise<D1Result> {
  if (!scopes.before.length && !scopes.after.length) throw new Error('organizer_rule_impact_scope_empty');
  return mutate(db, statement, {}, actor, now, afterMutation, scopes);
}

export interface OrganizerRuleImpactPage {
  kind: 'idle' | 'scan' | 'series';
  state: OrganizerRuleImpactGate;
  eventId: number | null;
  seriesKeys: string[];
  seriesIds: number[];
  /** Proposed next durable state. Persist only after this page's work succeeds. */
  next: OrganizerRuleImpactGate;
}

/** One bounded page per call. No acknowledgement or writes occur here.
 * Scan at most 64 audit rows and 250 series identities by primary key.
 * Rebuild at most limit matching series per batch.
 * Scope matching is deliberately conservative and ignores year/source bounds. */
export async function readOrganizerRuleImpactPage(db: D1Database, limit = 25): Promise<OrganizerRuleImpactPage> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new RangeError('organizer_rule_impact_limit');
  const state = await readOrganizerRuleImpactGate(db);
  if (!state) throw new Error('organizer_rule_gate_missing');
  const base = { state, next: { ...state }, eventId: null, seriesKeys: [], seriesIds: [] };
  if (state.completed === state.latest) {
    if (state.seriesCursor || state.legacyEventId || state.legacyProbeId) throw new Error('organizer_rule_gate_invalid');
    if (state.baselineRequired) return { ...base, kind: 'scan', next: { ...state, baselineRequired: 0 } };
    return { ...base, kind: 'idle' };
  }
  type Event = { id: number; action: string; targetId: string | null; detail: string };
  const readAuditPage = async (after: number): Promise<Event[]> => {
    const result = await prepareD1BoundStatement(db, `SELECT id,action,target_id AS targetId,detail_json AS detail
      FROM audit_logs WHERE id>? AND id<=? ORDER BY id LIMIT 64`, [after, state.latest]).all<Event>();
    return result.results ?? [];
  };
  const advance = (completed: number): OrganizerRuleImpactGate => ({ ...state, completed, seriesCursor: 0,
    legacyEventId: 0, legacyProbeId: 0, baselineRequired: completed === state.latest ? 0 : state.baselineRequired });
  let event: Event | undefined;
  if (state.legacyEventId) {
    if (!state.baselineRequired || state.legacyEventId <= state.completed || state.legacyProbeId < state.legacyEventId) {
      throw new Error('organizer_rule_gate_invalid');
    }
    if (state.legacyProbeId < state.latest) {
      // Old versions acknowledged events in audit rows without an action
      // index. Probe at most 64 rows per call and persist the cursor.
      const probe = await readAuditPage(state.legacyProbeId);
      if (probe.some(row => row.action === 'article_organizer_rule_impact_ack' && row.targetId === String(state.legacyEventId))) {
        return { ...base, kind: 'scan', eventId: state.legacyEventId, next: advance(state.legacyEventId) };
      }
      const legacyProbeId = probe.at(-1)?.id ?? state.latest;
      return { ...base, kind: 'scan', eventId: state.legacyEventId, next: { ...state, legacyProbeId } };
    }
    event = await db.prepare('SELECT id,action,target_id AS targetId,detail_json AS detail FROM audit_logs WHERE id=?')
      .bind(state.legacyEventId).first<Event>() ?? undefined;
    if (!event || event.action !== IMPACT) throw new Error('organizer_rule_impact_event_missing');
  } else {
    const rows = await readAuditPage(state.completed);
    event = rows.find(row => row.action === IMPACT || row.action === IGNORED);
    if (!event) {
      if (state.seriesCursor) throw new Error('organizer_rule_impact_event_missing');
      const completed = rows.at(-1)?.id ?? state.latest;
      return { ...base, kind: 'scan', next: advance(completed) };
    }
    if (state.baselineRequired && event.action === IMPACT) {
      return { ...base, kind: 'scan', eventId: event.id,
        next: { ...state, legacyEventId: event.id, legacyProbeId: event.id } };
    }
  }
  if (event.action === IGNORED) {
    if (state.seriesCursor) throw new Error('organizer_rule_gate_invalid');
    return { ...base, kind: 'scan', eventId: event.id, next: advance(event.id) };
  }
  let detail: { before?: unknown; after?: unknown; legacyUntracked?: number };
  try { detail = JSON.parse(event.detail); } catch { throw new Error('organizer_rule_impact_invalid'); }
  if (!detail || !Array.isArray(detail.before) || !Array.isArray(detail.after)) {
    throw new Error('organizer_rule_impact_invalid');
  }
  const scopes: Array<{ scopeType?: string; ruleKind?: string; categoryKey?: string }> = [...detail.before, ...detail.after];
  const known = new Set(RULE_LIBRARY_CATEGORIES.map(c => canonicalGameplayName(c.key)));
  const broad = Boolean(detail.legacyUntracked) || !scopes.length || scopes.some(s =>
    !s || !['catalog', 'value'].includes(s.scopeType ?? '') || typeof s.categoryKey !== 'string' || !s.categoryKey
      || !known.has(canonicalGameplayName(s.categoryKey)));
  const categories = scopes.flatMap(s => typeof s?.categoryKey === 'string' ? [canonicalGameplayName(s.categoryKey)] : []);
  const scanLimit = 250;
  const page = await prepareD1BoundStatement(db, `SELECT id,series_key AS seriesKey,gameplay
    FROM article_organizer_series WHERE id>? ORDER BY id LIMIT ?`, [state.seriesCursor, scanLimit + 1])
    .all<{ id: number; seriesKey: string; gameplay: string }>();
  const series = page.results ?? [];
  const consumed = series.slice(0, scanLimit);
  const matches = consumed.filter(s => broad || ['待识别', '其他'].includes(s.gameplay)
    || categories.some(category => seriesDependsOnCategory(s.gameplay, category)));
  const affected = matches.slice(0, limit);
  // Never advance past an affected series that was not included in this batch.
  const hasUnprocessedMatches = matches.length > limit;
  const more = hasUnprocessedMatches || series.length > scanLimit;
  const cursor = hasUnprocessedMatches ? affected[affected.length - 1].id : consumed[consumed.length - 1]?.id;
  const next = more ? { ...state, seriesCursor: cursor! }
    : advance(event.id);
  return { kind: 'series', state, next, eventId: event.id,
    seriesKeys: [...new Set(affected.map(s => s.seriesKey))], seriesIds: affected.map(s => s.id) };
}

/** Fence any organizer result write against the rule generation used to
 * compute it. A failed guard violates audit_logs.action NOT NULL and rolls
 * back the entire D1 batch. Call in the same batch as the result writes. */
export function prepareOrganizerRuleImpactFence(db: D1Database, state: OrganizerRuleImpactGate | null,
  runId: string, now = new Date().toISOString()): D1PreparedStatement {
  if (state) validateState(state);
  if (!runId.trim()) throw new Error('organizer_rule_impact_run_id');
  if (!state) return prepareD1BoundStatement(db, `INSERT INTO audit_logs(action,actor,target_type,target_id,detail_json,created_at)
    SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM audit_logs WHERE id=${GATE}) THEN 'article_organizer_rule_fence' ELSE NULL END,
      'organizer','article_organizer_rule',?,'{}',?`, [runId, now]);
  return prepareD1BoundStatement(db, `INSERT INTO audit_logs(action,actor,target_type,target_id,detail_json,created_at)
    SELECT CASE WHEN EXISTS (SELECT 1 FROM audit_logs g WHERE ${gateIdentity} AND ${validGate}
      AND json_extract(${gateJson},'$.latest')=?) THEN 'article_organizer_rule_fence' ELSE NULL END,
      'organizer','article_organizer_rule',?,json_object('latest',?),?`,
    [state.latest, runId, state.latest, now]);
}

/** Append only after the exact page has been rebuilt, stale draw evidence
 * withdrawn/rechecked, and frequency refreshed. Include in the SAME atomic
 * batch as those writes. No separate acknowledgement is safe. */
export function prepareOrganizerRuleImpactProgress(db: D1Database, page: OrganizerRuleImpactPage,
  runId: string, now = new Date().toISOString()): D1PreparedStatement[] {
  if (!['scan', 'series'].includes(page.kind) || !runId.trim()) throw new Error('organizer_rule_progress_invalid');
  validateState(page.next);
  if (page.next.latest !== page.state.latest || page.next.completed < page.state.completed
    || JSON.stringify(page.next) === JSON.stringify(page.state)
    || (page.next.baselineRequired < page.state.baselineRequired &&
      (page.next.completed !== page.next.latest || page.next.seriesCursor || page.next.legacyEventId || page.next.legacyProbeId))
    || page.next.baselineRequired > page.state.baselineRequired) {
    throw new Error('organizer_rule_progress_invalid');
  }
  const match = stateMatch(page.state);
  const guard = prepareD1BoundStatement(db, `INSERT INTO audit_logs(action,actor,target_type,target_id,detail_json,created_at)
    SELECT CASE WHEN EXISTS (${match.sql}) THEN 'article_organizer_rule_impact_progress' ELSE NULL END,
      'organizer','article_organizer_rule',?,json_object('eventId',?,'next',json(?)),?`,
    [...match.params, runId, page.eventId, JSON.stringify(page.next), now]);
  const advance = prepareD1BoundStatement(db, `UPDATE audit_logs SET detail_json=?
    WHERE id=${GATE} AND action='${GATE_ACTION}'`, [JSON.stringify(page.next)]);
  return [guard, advance];
}

/** Only a fully verified baseline under the captured rule generation may
 * open a missing/legacy gate. The caller must prove all materialized results
 * and draw evidence/frequency were reconciled, including legacy rows. */
export function prepareOrganizerRuleImpactBaselineAcknowledgement(db: D1Database, state: OrganizerRuleImpactGate,
  runId: string, now = new Date().toISOString()): D1PreparedStatement[] {
  if (state.baselineRequired !== 1 || !runId.trim()) throw new Error('organizer_rule_baseline_invalid');
  const match = stateMatch(state);
  const guard = prepareD1BoundStatement(db, `INSERT INTO audit_logs(action,actor,target_type,target_id,detail_json,created_at)
    SELECT CASE WHEN EXISTS (${match.sql}) THEN 'article_organizer_rule_baseline_verified' ELSE NULL END,
      'organizer','article_organizer_rule',?,json_object('latest',?),?`, [...match.params, runId, state.latest, now]);
  const next = { ...state, completed: state.latest, seriesCursor: 0, baselineRequired: 0 };
  return [guard, prepareD1BoundStatement(db, `UPDATE audit_logs SET detail_json=? WHERE id=${GATE}`,
    [JSON.stringify(next)])];
}

// Fail closed for old consumers. They must switch to readOrganizerRuleImpactPage
// and commit progress with the page's result writes. No unbounded scans remain.
export async function captureLegacyOrganizerRuleImpacts(_db: D1Database, _since: string): Promise<void> {
  throw new Error('organizer_rule_baseline_required');
}
export interface PendingOrganizerRuleImpact {
  eventIds: number[]; unresolvedEventIds: number[]; lastEventId: number; seriesKeys: string[];
}
export async function readPendingOrganizerRuleImpact(_db: D1Database, _limit = 16, _afterEventId = 0): Promise<PendingOrganizerRuleImpact> {
  throw new Error('organizer_rule_bounded_runner_required');
}
export function prepareOrganizerRuleImpactAcknowledgement(_db: D1Database, eventIds: readonly number[],
  _runId: string, _now?: string): D1PreparedStatement {
  if (eventIds.length) throw new Error('organizer_rule_bounded_runner_required');
  throw new Error('organizer_rule_bounded_runner_required');
}
