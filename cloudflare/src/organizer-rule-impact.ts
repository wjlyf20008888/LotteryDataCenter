import { canonicalGameplayName, evaluateOrganizerRuleValidity, isOrganizerRuleYear, resolveOrganizerAnnualIdentity, RULE_LIBRARY_CATEGORIES } from './article-organizer-rule-library';
import {
  organizerGameplayDependsOnRule, recognizeOrganizerRuleShape, selectRuleAffectedOrganizerSeriesKeys,
  type OrganizerRuleChangeScope, type OrganizerRuleImpactRecord,
} from './article-organizer-rule-recognition';
import { prepareD1BoundStatement } from './d1-safe-batch';
import { LOTTERY_ID } from './domain';
import { parseDrawNumbersJson } from './lottery-verification';
import { hasOrganizerClosureView, visibleOrganizerSeries } from './organizer-closure-visibility';

/** Locators describe the row before and after a mutation. A value insert uses
 * its complete new identity because its generated ID is not known yet. */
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

type Query = { sql: string; params: unknown[] };

function locatorQuery(locator: OrganizerRuleImpactLocator, sourceColumn = true): Query {
  if (!sourceColumn && locator.kind === 'value_match' && locator.sourceKey) throw new Error('organizer_rule_source_schema_missing');
  const columns = `v.id AS valueId,c.id AS ruleId,v.updated_at AS valueUpdatedAt,c.updated_at AS catalogUpdatedAt,
    c.category_key AS categoryKey,c.rule_kind AS ruleKind,v.effective_year AS effectiveYear,
    v.effective_issue_from AS effectiveIssueFrom,v.effective_issue_to AS effectiveIssueTo,
    v.effective_date_from AS effectiveDateFrom,v.effective_date_to AS effectiveDateTo,
    ${sourceColumn ? 'v.source_key' : 'NULL'} AS sourceKey,v.value AS value`;
  const base = `SELECT ${columns} FROM article_organizer_rule_values v
    JOIN article_organizer_rule_catalog c ON c.id=v.rule_id`;
  switch (locator.kind) {
    case 'catalog_id': return { sql: `${base} WHERE c.id=?`, params: [locator.id] };
    case 'catalog_key': return { sql: `${base} WHERE c.rule_key=?`, params: [locator.ruleKey] };
    case 'catalog_year': return { sql: `${base} WHERE c.rule_key=? AND v.effective_year=?`, params: [locator.ruleKey, locator.year] };
    case 'value_id': return { sql: `${base} WHERE v.id=?`, params: [locator.id] };
    case 'value_match': return { sql: `${base} WHERE v.rule_id=? AND v.effective_year IS ? AND v.number IS ?
      AND v.value=? AND ${sourceColumn ? 'v.source_key' : 'NULL'} IS ? AND v.effective_issue_from IS ? AND v.effective_issue_to IS ?
      AND v.effective_date_from IS ? AND v.effective_date_to IS ?`,
      params: [locator.ruleId, locator.year ?? null, locator.number ?? null, locator.value,
        locator.sourceKey ?? null, locator.issueFrom ?? null, locator.issueTo ?? null,
        locator.dateFrom ?? null, locator.dateTo ?? null] };
  }
}

function locatorExists(locator: OrganizerRuleImpactLocator, sourceColumn: boolean): Query {
  if (locator.kind === 'catalog_id') return { sql: 'SELECT 1 FROM article_organizer_rule_catalog WHERE id=?', params: [locator.id] };
  if (locator.kind === 'catalog_key') return { sql: 'SELECT 1 FROM article_organizer_rule_catalog WHERE rule_key=?', params: [locator.ruleKey] };
  return locatorQuery(locator, sourceColumn);
}

function scopeArray(locator?: OrganizerRuleImpactLocator, sourceColumn = true): Query {
  if (!locator) return { sql: "'[]'", params: [] };
  const query = locatorQuery(locator, sourceColumn);
  if (locator.kind === 'catalog_id' || locator.kind === 'catalog_key') {
    const match = locator.kind === 'catalog_id' ? 'id=?' : 'rule_key=?';
    const id = locator.kind === 'catalog_id' ? locator.id : locator.ruleKey;
    // Fixed formulas are year-independent. An empty annual/custom catalog is
    // retained as unresolved rather than silently losing its change.
    return { sql: `(SELECT json_group_array(json(scope)) FROM (
      SELECT json_object('scopeType','value','categoryKey',categoryKey,'ruleKind',ruleKind,
        'valueId',valueId,'ruleId',ruleId,'valueUpdatedAt',valueUpdatedAt,'catalogUpdatedAt',catalogUpdatedAt,
        'effectiveYear',effectiveYear,'effectiveIssueFrom',effectiveIssueFrom,'effectiveIssueTo',effectiveIssueTo,
        'effectiveDateFrom',effectiveDateFrom,'effectiveDateTo',effectiveDateTo,'sourceKey',sourceKey,'value',value) AS scope
        FROM (${query.sql})
      UNION ALL SELECT json_object('scopeType','catalog','categoryKey',c.category_key,'ruleKind',c.rule_kind,
        'ruleId',c.id,'catalogUpdatedAt',c.updated_at)
        FROM article_organizer_rule_catalog c WHERE c.${match} AND (c.rule_kind='fixed' OR NOT EXISTS
          (SELECT 1 FROM article_organizer_rule_values v WHERE v.rule_id=c.id))
    ))`, params: [...query.params, id] };
  }
  return { sql: `(SELECT json_group_array(json_object('scopeType','value','categoryKey',categoryKey,'ruleKind',ruleKind,
    'valueId',valueId,'ruleId',ruleId,'valueUpdatedAt',valueUpdatedAt,'catalogUpdatedAt',catalogUpdatedAt,
    'effectiveYear',effectiveYear,'effectiveIssueFrom',effectiveIssueFrom,'effectiveIssueTo',effectiveIssueTo,
    'effectiveDateFrom',effectiveDateFrom,'effectiveDateTo',effectiveDateTo,'sourceKey',sourceKey,'value',value))
    FROM (${query.sql}))`, params: query.params };
}

/** Execute the mutation and capture both scopes in one D1 transaction.
 * The audit entry is a durable outbox. Failed conditional writes are ignored.
 * A missing expected post-write row aborts the batch through action NOT NULL. */
export async function mutateOrganizerRuleWithImpact(
  db: D1Database, statement: D1PreparedStatement, impact: OrganizerRuleMutationImpact,
  actor: string, now = new Date().toISOString(), invalidateDraw = false,
  afterMutation: readonly D1PreparedStatement[] = [],
): Promise<D1Result> {
  const token = crypto.randomUUID();
  const columns = await db.prepare('PRAGMA table_info(article_organizer_rule_values)').all<{ name: string }>();
  const sourceColumn = (columns.results ?? []).some((column) => column.name === 'source_key');
  const before = scopeArray(impact.before, sourceColumn);
  const after = scopeArray(impact.after, sourceColumn);
  const expected = impact.after ? locatorExists(impact.after, sourceColumn) : undefined;
  const capture = prepareD1BoundStatement(db, `INSERT INTO audit_logs(action,actor,target_type,target_id,detail_json,created_at)
    VALUES('article_organizer_rule_capture',?,'article_organizer_rule',?,${before.sql},?)`,
  [actor, token, ...before.params, now]);
  // changes() refers to the immediately preceding mutation in the same batch.
  const finish = prepareD1BoundStatement(db, `UPDATE audit_logs SET
    action=CASE WHEN changes()=0 THEN 'article_organizer_rule_ignored'
      ${expected ? `WHEN NOT EXISTS (${expected.sql}) THEN NULL` : ''}
      ELSE 'article_organizer_rule_impact' END,
    detail_json=json_object('before',json(detail_json),'after',json(${after.sql}))
    WHERE action='article_organizer_rule_capture' AND target_id=?`,
  [...(expected?.params ?? []), ...after.params, token]);
  const drawInvalidations: D1PreparedStatement[] = [];
  if (invalidateDraw) {
    // Match stored aliases and composite dependencies using the same predicate as
    // the organizer's pending-impact reader.
    const games = await db.prepare('SELECT DISTINCT gameplay FROM article_organizer_series').all<{ gameplay: string }>();
    const dependencies = (games.results ?? []).flatMap(({ gameplay }) => RULE_LIBRARY_CATEGORIES
      .filter(({ key }) => organizerGameplayDependsOnRule(gameplay, key)).map(({ key }) => [gameplay, key]));
    const matched = `WITH event AS (
      SELECT detail_json FROM audit_logs WHERE action='article_organizer_rule_impact' AND target_id=?
    ), scopes AS (
      SELECT j.value AS scope FROM event,json_each(event.detail_json,'$.before') j
      UNION ALL SELECT j.value FROM event,json_each(event.detail_json,'$.after') j
    ), matched AS (
    SELECT DISTINCT r.id AS record_id,d.id AS issue_id FROM scopes
      JOIN json_each(?) dep ON json_extract(dep.value,'$[1]')=json_extract(scope,'$.categoryKey')
      JOIN article_organizer_series s ON s.gameplay=json_extract(dep.value,'$[0]')
      JOIN article_organizer_records r ON r.series_id=s.id
      LEFT JOIN sources src ON src.id=s.source_id
      JOIN issues d ON d.issue_no=r.issue_no AND (r.issue_year IS NULL OR d.issue_year=r.issue_year)
    WHERE d.lottery_id=? AND d.issue_year BETWEEN 2000 AND 2100
      AND (json_extract(scope,'$.effectiveYear') IS NULL OR d.issue_year=json_extract(scope,'$.effectiveYear'))
      AND (json_extract(scope,'$.sourceKey') IS NULL OR src.source_key IS NULL OR src.source_key=json_extract(scope,'$.sourceKey'))
      AND (json_extract(scope,'$.effectiveIssueFrom') IS NULL OR r.issue_no>=json_extract(scope,'$.effectiveIssueFrom'))
      AND (json_extract(scope,'$.effectiveIssueTo') IS NULL OR r.issue_no<=json_extract(scope,'$.effectiveIssueTo'))
      AND (d.draw_date IS NULL OR json_extract(scope,'$.effectiveDateFrom') IS NULL OR d.draw_date>=json_extract(scope,'$.effectiveDateFrom'))
      AND (d.draw_date IS NULL OR json_extract(scope,'$.effectiveDateTo') IS NULL OR d.draw_date<=json_extract(scope,'$.effectiveDateTo'))
    )`;
    const matchParams = [token, JSON.stringify(dependencies), LOTTERY_ID];
    const evidence = await db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='article_organizer_draw_pre_evidence'").first();
    if (evidence) {
      // Withdraw only the exact result owned by the verifier. Changing the
      // record timestamp also fences writes from an already-running verifier.
      const owned = `EXISTS (SELECT 1 FROM article_organizer_draw_pre_evidence p
        WHERE p.record_id=r.id AND p.valid=1 AND p.record_updated_at=r.updated_at
          AND p.verification_status=r.verification_status AND p.hit_count=r.verified_hit_count)`;
      drawInvalidations.push(prepareD1BoundStatement(db, `${matched}
        UPDATE article_organizer_records AS r SET
          verification_status=CASE WHEN ${owned} THEN 'unverified' ELSE verification_status END,
          verified_hit_count=CASE WHEN ${owned} THEN NULL ELSE verified_hit_count END,
          updated_at=CASE WHEN updated_at=? THEN strftime('%Y-%m-%dT%H:%M:%fZ',?,'+0.001 seconds') ELSE ? END
        WHERE r.id IN (SELECT record_id FROM matched)`, [...matchParams, now, now, now]));
      drawInvalidations.push(prepareD1BoundStatement(db, `${matched}
        UPDATE article_organizer_draw_pre_evidence SET valid=0 WHERE record_id IN (SELECT record_id FROM matched)`, matchParams));
      drawInvalidations.push(prepareD1BoundStatement(db, `${matched}
        UPDATE article_organizer_draw_checks SET evidence_valid=0 WHERE record_id IN (SELECT record_id FROM matched)`, matchParams));
    }
    drawInvalidations.push(prepareD1BoundStatement(db, `${matched}
    INSERT INTO draw_recheck_checkpoints(issue_id,draw_updated_at,corroboration_count,corroboration_updated_at,checked_at)
    SELECT DISTINCT issue_id,'organizer_invalidated',0,NULL,? FROM matched WHERE 1
    ON CONFLICT(issue_id) DO UPDATE SET draw_updated_at=excluded.draw_updated_at,
      corroboration_count=excluded.corroboration_count,corroboration_updated_at=NULL,checked_at=excluded.checked_at`,
    [...matchParams, 'organizer:' + token]));
  }
  const result = await db.batch([capture, statement, finish, ...drawInvalidations, ...afterMutation]);
  if (result.some((item) => !item.success)) throw new Error('organizer_rule_impact_mutation_failed');
  return result[1];
}

const IMPACT_ACTION = 'article_organizer_rule_impact';
const ACK_ACTION = 'article_organizer_rule_impact_ack';

/** Import pre-outbox writes made by older versions. Their current scope is
 * known, but the previous scope is not recoverable. Keep these events pending
 * for review and only recheck their known, bounded scope. */
export async function captureLegacyOrganizerRuleImpacts(db: D1Database, since: string): Promise<void> {
  const schema = await db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='article_organizer_rule_values'").first();
  if (!schema) return;
  const columns = await db.prepare('PRAGMA table_info(article_organizer_rule_values)').all<{ name: string }>();
  const sourceColumn = (columns.results ?? []).some((column) => column.name === 'source_key') ? 'v.source_key' : 'NULL';
  const sql = `INSERT INTO audit_logs(action,actor,target_type,target_id,detail_json,created_at)
    SELECT 'article_organizer_rule_impact','organizer','article_organizer_rule',
      'legacy-value:' || v.id || ':' || v.updated_at || ':' || c.updated_at,
      json_object('legacyUntracked',1,'before',json('[]'),'after',json_array(json_object(
        'scopeType','value','categoryKey',c.category_key,'ruleKind',c.rule_kind,'effectiveYear',v.effective_year,
        'effectiveIssueFrom',v.effective_issue_from,'effectiveIssueTo',v.effective_issue_to,
        'effectiveDateFrom',v.effective_date_from,'effectiveDateTo',v.effective_date_to,
        'sourceKey',${sourceColumn},'value',''))),strftime('%Y-%m-%dT%H:%M:%fZ','now')
    FROM article_organizer_rule_values v JOIN article_organizer_rule_catalog c ON c.id=v.rule_id
    WHERE (julianday(v.updated_at)>=julianday(?) OR julianday(c.updated_at)>=julianday(?))
      AND NOT EXISTS (SELECT 1 FROM audit_logs e WHERE e.action='article_organizer_rule_impact'
        AND (e.target_id='legacy-value:' || v.id || ':' || v.updated_at || ':' || c.updated_at
          OR EXISTS (SELECT 1 FROM json_each(e.detail_json,'$.after') j WHERE
            json_extract(j.value,'$.valueId')=v.id AND json_extract(j.value,'$.valueUpdatedAt')=v.updated_at
            AND json_extract(j.value,'$.catalogUpdatedAt')=c.updated_at)))`;
  const result = await prepareD1BoundStatement(db, sql, [since, since]).run();
  if (!result.success) throw new Error('organizer_legacy_rule_impact_capture_failed');
}

type CapturedScope = OrganizerRuleChangeScope & { ruleKind: string };

function parseScopes(json: string): CapturedScope[] {
  const data: unknown = JSON.parse(json);
  if (!data || typeof data !== 'object') throw new Error('organizer_rule_impact_invalid');
  const { before, after } = data as { before?: unknown; after?: unknown };
  if (!Array.isArray(before) || !Array.isArray(after)) throw new Error('organizer_rule_impact_invalid');
  return [...before, ...after].map((scope: unknown) => {
    if (!scope || typeof scope !== 'object') throw new Error('organizer_rule_impact_invalid');
    const s = scope as CapturedScope;
    if (!['value', 'catalog'].includes(s.scopeType) || typeof s.categoryKey !== 'string'
      || (s.scopeType === 'value' && typeof s.value !== 'string')
      || !['fixed', 'annual', 'source_custom'].includes(s.ruleKind)) {
      throw new Error('organizer_rule_impact_invalid');
    }
    return s;
  });
}

export interface PendingOrganizerRuleImpact {
  /** Only these IDs may be acknowledged after successful persistence. */
  eventIds: number[];
  /** Remain pending for review when a scope or matching record is unresolved. */
  unresolvedEventIds: number[];
  lastEventId: number;
  seriesKeys: string[];
}

/** Read a bounded number of unacknowledged events. All matching historical
 * records are examined in keyset pages; no event is acknowledged here. */
export async function readPendingOrganizerRuleImpact(db: D1Database, limit = 16, afterEventId = 0): Promise<PendingOrganizerRuleImpact> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new RangeError('organizer_rule_impact_limit');
  if (!Number.isSafeInteger(afterEventId) || afterEventId < 0) throw new RangeError('organizer_rule_impact_cursor');
  const events = await prepareD1BoundStatement(db, `SELECT e.id,e.detail_json AS detailJson FROM audit_logs e
    WHERE e.action=? AND e.id>? AND NOT EXISTS (SELECT 1 FROM audit_logs a WHERE a.action=? AND a.target_id=CAST(e.id AS TEXT))
    ORDER BY e.id LIMIT ?`, [IMPACT_ACTION, afterEventId, ACK_ACTION, limit]).all<{ id: number; detailJson: string }>();
  const rows = events.results ?? [];
  const unresolved = new Set<number>();
  const changes = rows.flatMap((event) => {
    if ((JSON.parse(event.detailJson) as { legacyUntracked?: number }).legacyUntracked) unresolved.add(event.id);
    return parseScopes(event.detailJson).flatMap((scope) => {
    if (!(scope.scopeType === 'catalog' && scope.ruleKind === 'fixed') && !isOrganizerRuleYear(scope.effectiveYear)
      || ((scope.ruleKind === 'source_custom'
      || ['前后肖', '号码段'].includes(scope.categoryKey)) && !scope.sourceKey?.trim())) {
      unresolved.add(event.id);
      return [];
    }
      return [{ eventId: event.id, scope }];
    });
  });
  const result = (seriesKeys: string[]): PendingOrganizerRuleImpact => ({
    eventIds: rows.filter((event) => !unresolved.has(event.id)).map((event) => event.id),
    unresolvedEventIds: [...unresolved].sort((a, b) => a - b),
    lastEventId: rows.at(-1)?.id ?? afterEventId, seriesKeys,
  });
  if (!changes.length) return result([]);

  const categories = new Set(changes.map(({ scope }) => canonicalGameplayName(scope.categoryKey)));
  const closure = await hasOrganizerClosureView(db);
  const visibility = visibleOrganizerSeries('s', closure);
  const existing = await db.prepare(`SELECT DISTINCT s.gameplay FROM article_organizer_series s WHERE ${visibility}`).all<{ gameplay: string }>();
  const games = (existing.results ?? []).map((row) => row.gameplay)
    .filter((game) => [...categories].some((category) => organizerGameplayDependsOnRule(game, category)));
  const years = [...new Set(changes.map(({ scope }) => scope.effectiveYear).filter(isOrganizerRuleYear))];
  const allYears = changes.some(({ scope }) => scope.scopeType === 'catalog' && scope.ruleKind === 'fixed');
  if (!games.length || (!years.length && !allYears)) return result([]);

  // Match the organizer's verified, latest-12 draw-date context. Missing dates
  // remain unresolved for date-bounded changes.
  const dates = new Map<string, string>();
  if (changes.some(({ scope }) => scope.effectiveDateFrom || scope.effectiveDateTo)) {
    const draws = await prepareD1BoundStatement(db, `SELECT issue_year AS year,issue_no AS issueNo,
      draw_date AS drawDate,numbers_json AS numbersJson FROM draw_results
      WHERE lottery_id=? AND source_verified=1 ORDER BY draw_date DESC LIMIT 12`, [LOTTERY_ID])
      .all<{ year: number; issueNo: number; drawDate: string; numbersJson: string }>();
    for (const draw of draws.results ?? []) {
      const parsed = parseDrawNumbersJson(draw.numbersJson);
      if (parsed.status === 'confirmed' && parsed.frontSix && parsed.specialNumber !== undefined) {
        dates.set(`${draw.year}-${draw.issueNo}`, draw.drawDate);
      }
    }
  }

  let cursor = 0;
  const keys = new Set<string>();
  for (;;) {
    const page = await prepareD1BoundStatement(db, `SELECT r.id,s.series_key AS seriesKey,s.gameplay,s.sub_play AS subPlay,
      r.issue_year AS issueYear,r.issue_no AS issueNo,r.issue_key AS issueKey,r.pick_text AS pickText,
      r.source_label AS sourceLabel,src.source_key AS sourceKey
      FROM article_organizer_series s CROSS JOIN article_organizer_records r INDEXED BY idx_article_organizer_records_series_issue
      LEFT JOIN sources src ON src.id=s.source_id
      WHERE r.series_id=s.id AND r.id>? AND ${visibility} AND s.gameplay IN (SELECT value FROM json_each(?))
      AND (?=1 OR r.issue_year IS NULL OR r.issue_year IN (SELECT value FROM json_each(?))
        OR r.issue_key IS NOT (CAST(r.issue_year AS TEXT) || '-' || CAST(r.issue_no AS TEXT)))
      ORDER BY r.id LIMIT 500`, [cursor, JSON.stringify(games), allYears ? 1 : 0, JSON.stringify(years)]).all<{
        id: number; seriesKey: string; gameplay: string; subPlay: string; issueYear: number | null;
        issueNo: number; issueKey: string; pickText: string; sourceLabel: string; sourceKey: string | null;
      }>();
    const records = page.results ?? [];
    if (!records.length) break;
    const candidates: OrganizerRuleImpactRecord[] = records.map((row) => {
      const identity = resolveOrganizerAnnualIdentity({ issueNo: row.issueNo, issueYear: row.issueYear, issueKey: row.issueKey });
      const shape = recognizeOrganizerRuleShape(row.sourceLabel, row.pickText);
      // Only exclude by value when extraction is unambiguous for these alphabets.
      const gameplay = canonicalGameplayName(row.gameplay);
      const pattern = gameplay === '生肖' || gameplay === '前后肖' ? /^[鼠牛虎兔龙蛇马羊猴鸡狗猪]$/u
        : gameplay === '五行' ? /^[金木水火土]$/u : undefined;
      const values = pattern && !shape.evidenceUncertain && shape.gameplay === gameplay
        && shape.values.length && shape.values.every((value) => pattern.test(value)) ? shape.values : undefined;
      return { seriesKey: row.seriesKey, gameplay: row.gameplay, subPlay: row.subPlay,
        issueYear: identity.status === 'resolved' ? identity.issueYear : undefined,
        issueNo: row.issueNo, sourceKey: row.sourceKey, values,
        effectiveDate: identity.status === 'resolved' ? dates.get(identity.issueKey) : undefined };
    });
    for (const candidate of candidates) {
      // Missing identity cannot establish applicability. Retain a potentially
      // affected series for rechecking without assigning either identity to it.
      // Known years and sources still have to match the changed scope.
      for (const { eventId, scope: change } of changes) {
        const possible = { ...candidate,
          issueYear: candidate.issueYear ?? change.effectiveYear,
          sourceKey: candidate.sourceKey?.trim() ? candidate.sourceKey : change.sourceKey,
        };
        const matched = selectRuleAffectedOrganizerSeriesKeys([change], [possible]);
        if (matched.length && ((change.scopeType !== 'catalog' && candidate.issueYear == null)
          || (change.sourceKey != null && !candidate.sourceKey?.trim())
          || (change.scopeType !== 'catalog' && evaluateOrganizerRuleValidity(change, candidate.issueYear, {
            issueNo: candidate.issueNo ?? undefined, sourceKey: candidate.sourceKey ?? undefined,
            effectiveDate: candidate.effectiveDate ?? undefined,
          }) === 'unknown'))) unresolved.add(eventId);
        for (const key of matched) keys.add(key);
      }
    }
    const next = records[records.length - 1].id;
    if (!Number.isSafeInteger(next) || next <= cursor) throw new Error('organizer_rule_impact_cursor');
    cursor = next;
    if (records.length < 500) break;
  }
  return result([...keys].sort());
}

/** Append acknowledgements in the same transaction that persists all selected
 * series. Never acknowledge a partially processed or failed run. */
export function prepareOrganizerRuleImpactAcknowledgement(
  db: D1Database, eventIds: readonly number[], runId: string, now = new Date().toISOString(),
): D1PreparedStatement {
  if (eventIds.some((id) => !Number.isSafeInteger(id) || id < 1) || !runId.trim()) throw new Error('organizer_rule_impact_ack_invalid');
  return prepareD1BoundStatement(db, `INSERT INTO audit_logs(action,actor,target_type,target_id,detail_json,created_at)
    SELECT ?,'organizer','article_organizer_rule',CAST(e.id AS TEXT),json_object('runId',?),?
    FROM audit_logs e WHERE e.action=? AND e.id IN (SELECT value FROM json_each(?))
      AND NOT EXISTS (SELECT 1 FROM audit_logs a WHERE a.action=? AND a.target_id=CAST(e.id AS TEXT))`,
  [ACK_ACTION, runId, now, IMPACT_ACTION, JSON.stringify([...new Set(eventIds)]), ACK_ACTION]);
}
