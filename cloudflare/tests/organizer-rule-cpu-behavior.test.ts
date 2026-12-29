import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { LOTTERY_ID, type Env } from '../src/domain';
import {
  readOrganizerRuleCatalog, restoreOrganizerManualRuleYear, setOrganizerManualRuleYear,
  setOrganizerRuleCatalogEnabled, setOrganizerRuleEnabled, upsertOrganizerRule,
  upsertOrganizerRuleCatalog, upsertOrganizerRuleValue,
} from '../src/article-organizer';
import { buildVerificationAttributeRows, numbersForVerifiedAttribute, type RuleCatalogEntry } from '../src/article-organizer-rule-library';
import { historicalFiveElementsConfirmation, importHistoricalFiveElementsCandidates, readHistoricalFiveElementsValues } from '../src/historical-five-elements-import';
import { getHistoricalNaYinCandidate } from '../src/historical-nayin-candidates';
import { activateOrganizerFiveElements, enableOrganizerFiveElementsForYear, readOrganizerFiveElementsYear } from '../src/organizer-five-elements-activation';
import { ORGANIZER_RULE_GATE_ID, organizerRuleImpactReadySql, prepareOrganizerRuleImpactGateInitialization } from '../src/organizer-rule-impact';

// Runs the real migrations and production entry points against an isolated
// SQLite database. Plans are collected only while an operation is in flight.
function fixture(history = 0) {
  const raw = new DatabaseSync(':memory:');
  // EXPLAIN must use a separate connection. Preparing plans on the DML
  // connection resets SQLite's changes() and alters production outbox logic.
  const planner = new DatabaseSync(':memory:');
  const dir = new URL('../migrations/', import.meta.url);
  for (const name of readdirSync(dir).filter(n => n.endsWith('.sql')).sort()) {
    const sql = readFileSync(new URL(name, dir), 'utf8');
    raw.exec(sql);
    planner.exec(sql);
  }
  raw.exec(`PRAGMA foreign_keys=OFF;
    INSERT INTO sources(id,source_key,name,base_url,created_at,updated_at)
      VALUES(1,'fixture-a','fixture','https://example.invalid','t','t');
    INSERT INTO source_columns(id,source_id,column_key,name,list_url,rules_json,created_at,updated_at)
      VALUES(1,1,'fixture-column','fixture','https://example.invalid','{}','t','t');`);
  raw.prepare("INSERT INTO issues(id,lottery_id,issue_no,issue_year,created_at,updated_at) VALUES(1,?,2,2026,'t','t')").run(LOTTERY_ID);
  if (history) {
    raw.exec('BEGIN');
    const series = raw.prepare(`INSERT INTO article_organizer_series
      (id,source_id,column_id,series_key,raw_title,normalized_title,gameplay,sub_play,direction,updated_at)
      VALUES(?,1,1,?,?,?,?,?,'正选','t')`);
    const record = raw.prepare(`INSERT INTO article_organizer_records
      (id,series_id,issue_no,issue_year,issue_key,mark,pick_text,source_label,numbers_json,updated_at)
      VALUES(?,?,?,2026,?,'observed',?,?,?,'t')`);
    for (let i = 1; i <= history; i++) {
      const game = i === 1 ? '生肖' : '尾数';
      series.run(i, 'series-' + i, 'title-' + i, 'title-' + i, game, game);
      record.run(i, i, 2, '2026-2', '马', game, '[1]');
    }
    raw.exec('COMMIT');
  }
  let auditing = false;
  const scans: string[] = [];
  let beforeBatch: (() => void) | undefined;
  function execute(sql: string, args: SQLInputValue[]) {
    if (auditing) {
      const plans = planner.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args);
      const names = ['article_organizer_series', 'article_organizer_records', 'articles', 'audit_logs',
        'article_organizer_evidence', 'article_organizer_evidence_snapshots'];
      const aliases: string[] = [];
      for (const [table, alias] of [['article_organizer_series', 's'], ['article_organizer_records', 'r'], ['articles', 'a'], ['audit_logs', 'g']]) {
        if (new RegExp('(?:FROM|JOIN|UPDATE)\\s+' + table + '\\s+(?:AS\\s+)?' + alias + '\\b', 'iu').test(sql)) aliases.push(alias);
      }
      for (const plan of plans) {
        const detail = String(plan.detail);
        if ([...names, ...aliases].some(name => new RegExp('^SCAN (?:TABLE )?' + name + '(?:\\s|$)', 'iu').test(detail))) {
          scans.push(detail + ' | ' + sql.replace(/\s+/gu, ' ').slice(0, 150));
        }
      }
    }
    const statement = raw.prepare(sql);
    if (statement.columns().length) {
      const results = statement.all(...args);
      return { success: true, results, meta: { changes: 0 } };
    }
    const result = statement.run(...args);
    return { success: true, results: [], meta: { changes: Number(result.changes) } };
  }
  class Statement {
    constructor(readonly sql: string, readonly args: SQLInputValue[] = []) {}
    bind(...args: SQLInputValue[]) { return new Statement(this.sql, args); }
    async all() { return execute(this.sql, this.args); }
    async first() { return execute(this.sql, this.args).results[0] ?? null; }
    async run() { return execute(this.sql, this.args); }
  }
  const DB = {
    prepare: (sql: string) => new Statement(sql),
    async batch(statements: Statement[]) {
      const hook = beforeBatch; beforeBatch = undefined; hook?.();
      raw.exec('BEGIN IMMEDIATE');
      try {
        const result = statements.map(s => execute(s.sql, s.args));
        raw.exec('COMMIT'); return result;
      } catch (error) { raw.exec('ROLLBACK'); throw error; }
    },
  } as unknown as Env['DB'];
  return {
    raw, env: { DB }, scans,
    close: () => { raw.close(); planner.close(); },
    audit: () => { scans.length = 0; auditing = true; },
    stop: () => { auditing = false; },
    beforeBatch: (hook: () => void) => { beforeBatch = hook; },
    catalogId: (key: string) => Number(raw.prepare('SELECT id FROM article_organizer_rule_catalog WHERE rule_key=?').get(key)?.id),
  };
}

function addVerifiedZodiacYear(f: ReturnType<typeof fixture>, year: number) {
  const ruleId = f.catalogId('builtin.生肖');
  f.raw.prepare("UPDATE article_organizer_rule_catalog SET verification_status='verified',is_enabled=1 WHERE id=?").run(ruleId);
  const insert = f.raw.prepare(`INSERT INTO article_organizer_rule_values
    (rule_id,effective_year,number,value,verification_status,source_reference,created_at,updated_at)
    VALUES(?,?,?,?,'verified','fixture reference','t','t')`);
  for (let n = 1; n <= 49; n++) insert.run(ruleId, year, n, '马');
}

const activation = {
  year: 2026, sourceKey: 'fixture-a', issueFrom: 10, issueTo: 20,
  sourceReference: '管理员核对的来源原表', confirmation: 'CONFIRM_FIVE_ELEMENTS_2026', actor: 'admin-test',
};
const importFive = (f: ReturnType<typeof fixture>) => importHistoricalFiveElementsCandidates(f.env, {
  year: 2026, confirmation: historicalFiveElementsConfirmation(2026), actor: 'admin-test',
});

describe('rule mutations avoid full historical table scans', () => {
  it('detects full scans of both named and aliased historical tables', async () => {
    const f = fixture(250);
    try {
      f.audit();
      await f.env.DB.prepare('SELECT DISTINCT gameplay FROM article_organizer_series').all();
      await f.env.DB.prepare('SELECT r.id FROM article_organizer_records r').all();
      f.stop();
      expect(f.scans).toHaveLength(2);
    } finally { f.close(); }
  });

  it.each(['legacy-enable', 'legacy-edit', 'catalog-disable', 'catalog-enable', 'catalog-edit',
    'value-create', 'value-edit', 'year-switch', 'year-restore'] as const)('%s', async operation => {
    const f = fixture(250);
    try {
      const parity = f.catalogId('builtin.单双');
      const zodiac = f.catalogId('builtin.生肖');
      const five = f.catalogId('builtin.五行');
      if (operation.startsWith('legacy')) {
        await upsertOrganizerRule(f.env, { ruleType: 'title_alias', pattern: 'old', replacement: 'new' });
      }
      const legacyId = Number(f.raw.prepare("SELECT id FROM article_organizer_rules WHERE pattern='old'").get()?.id ?? 0);
      if (operation === 'catalog-enable') {
        f.raw.prepare("UPDATE article_organizer_rule_catalog SET is_enabled=0,verification_status='disabled' WHERE id=?").run(parity);
      }
      if (operation === 'value-edit') {
        f.raw.prepare(`INSERT INTO article_organizer_rule_values
          (id,rule_id,effective_year,number,value,verification_status,source_reference,created_at,updated_at)
          VALUES(9000,?,2026,1,'金','pending_review','fixture','t','t')`).run(five);
      }
      let restoreId = 0;
      if (operation === 'year-switch' || operation === 'year-restore') {
        addVerifiedZodiacYear(f, 2027);
        if (operation === 'year-restore') {
          const first = await setOrganizerManualRuleYear(f.env, { year: 2026, effectiveIssue: 10, actor: 'admin' });
          restoreId = first.history[0].id;
          await setOrganizerManualRuleYear(f.env, { year: 2027, effectiveIssue: 1, actor: 'admin' });
        }
      }
      const impactCount = () => Number(f.raw.prepare("SELECT count(*) AS n FROM audit_logs WHERE action='article_organizer_rule_impact'").get()?.n);
      const previousImpacts = impactCount();
      await prepareOrganizerRuleImpactGateInitialization(f.env.DB).run();
      // Simulate a reconciled baseline, including when setup created prior events.
      f.raw.prepare(`UPDATE audit_logs SET detail_json=json_set(detail_json,
        '$.completed',json_extract(detail_json,'$.latest'),'$.baselineRequired',0,'$.seriesCursor',0) WHERE id=?`)
        .run(ORGANIZER_RULE_GATE_ID);
      const ready = () => Number(f.raw.prepare(`SELECT ${organizerRuleImpactReadySql()} AS ready`).get()?.ready);
      expect(ready()).toBe(1);
      f.audit();
      switch (operation) {
        case 'legacy-enable':
          await setOrganizerRuleEnabled(f.env, legacyId, false); break;
        case 'legacy-edit':
          await upsertOrganizerRule(f.env, { id: legacyId, ruleType: 'title_alias', pattern: 'old', replacement: 'edited' }); break;
        case 'catalog-disable':
          await setOrganizerRuleCatalogEnabled(f.env, parity, false, 'admin'); break;
        case 'catalog-enable':
          await setOrganizerRuleCatalogEnabled(f.env, parity, true, 'admin'); break;
        case 'catalog-edit': {
          const entry: RuleCatalogEntry = { id: parity, ruleKey: 'builtin.单双', categoryKey: '单双',
            name: '号码单双', kind: 'fixed', verificationStatus: 'verified', isEnabled: true,
            version: 'test-edit', sourceReference: 'arithmetic fixture', notes: 'edited' };
          await upsertOrganizerRuleCatalog(f.env, entry, 'admin'); break;
        }
        case 'value-create':
          await upsertOrganizerRuleValue(f.env, { ruleId: five, year: 2026, number: 1, value: '金',
            verificationStatus: 'pending_review', sourceReference: 'fixture', notes: '' }); break;
        case 'value-edit':
          await upsertOrganizerRuleValue(f.env, { id: 9000, ruleId: five, year: 2026, number: 1, value: '木',
            verificationStatus: 'pending_review', sourceReference: 'fixture', notes: '' }); break;
        case 'year-switch': {
          const control = await setOrganizerManualRuleYear(f.env, { year: 2027, effectiveIssue: 1, actor: 'admin' });
          expect(control.currentYear).toBe(2027); break;
        }
        case 'year-restore': {
          const control = await restoreOrganizerManualRuleYear(f.env, restoreId, 'admin');
          expect(control).toMatchObject({ currentYear: 2026, effectiveIssue: 10 }); break;
        }
      }
      f.stop();
      expect(f.scans, '执行计划出现历史表全扫描').toEqual([]);
      expect(impactCount(), '变更后应持久化待处理范围').toBe(previousImpacts + 1);
      expect(ready(), '有待处理变更时不得继续展示已完成的历史统计').toBe(0);
      const event = f.raw.prepare("SELECT detail_json FROM audit_logs WHERE action='article_organizer_rule_impact' ORDER BY id DESC LIMIT 1").get();
      const impact = JSON.parse(String(event?.detail_json)) as { before: unknown[]; after: unknown[] };
      expect(impact.before.length + impact.after.length).toBeGreaterThan(0);
      expect(f.raw.prepare('SELECT count(*) AS n FROM article_organizer_records').get()).toMatchObject({ n: 250 });
      if (operation === 'legacy-enable') {
        expect(f.raw.prepare('SELECT is_enabled FROM article_organizer_rules WHERE id=?').get(legacyId)).toMatchObject({ is_enabled: 0 });
      } else if (operation === 'legacy-edit') {
        expect(f.raw.prepare('SELECT replacement FROM article_organizer_rules WHERE id=?').get(legacyId)).toMatchObject({ replacement: 'edited' });
      } else if (operation === 'catalog-disable' || operation === 'catalog-enable') {
        expect(f.raw.prepare('SELECT is_enabled FROM article_organizer_rule_catalog WHERE id=?').get(parity))
          .toMatchObject({ is_enabled: operation === 'catalog-enable' ? 1 : 0 });
      } else if (operation === 'catalog-edit') {
        const version = String(f.raw.prepare('SELECT version FROM article_organizer_rule_catalog WHERE id=?').get(parity)?.version);
        expect(version).toMatch(/^test-ed-/);
        expect(f.raw.prepare('SELECT version FROM article_organizer_rule_versions WHERE rule_id=? AND version=?').get(parity, version))
          .toMatchObject({ version });
      } else if (operation === 'value-create' || operation === 'value-edit') {
        expect(f.raw.prepare('SELECT value FROM article_organizer_rule_values WHERE rule_id=? AND effective_year=2026 AND number=1').get(five))
          .toMatchObject({ value: operation === 'value-create' ? '金' : '木' });
      }
    } finally { f.close(); }
  });
});

describe('rule mutation failure protection', () => {
  it('does not create another version when enabling an already enabled rule', async () => {
    const f = fixture(250);
    try {
      const id = f.catalogId('builtin.单双');
      await setOrganizerRuleCatalogEnabled(f.env, id, true);
      const catalog = f.raw.prepare('SELECT * FROM article_organizer_rule_catalog WHERE id=?').get(id);
      const versions = () => f.raw.prepare('SELECT * FROM article_organizer_rule_versions WHERE rule_id=? ORDER BY id').all(id);
      const before = versions();
      f.audit();
      await setOrganizerRuleCatalogEnabled(f.env, id, true);
      f.stop();
      expect(f.scans).toEqual([]);
      expect(f.raw.prepare('SELECT * FROM article_organizer_rule_catalog WHERE id=?').get(id)).toEqual(catalog);
      expect(versions()).toEqual(before);
    } finally { f.close(); }
  });

  it('rolls back the catalog and outbox if version persistence fails', async () => {
    const f = fixture(250);
    try {
      const id = f.catalogId('builtin.单双');
      await setOrganizerRuleCatalogEnabled(f.env, id, true);
      const catalog = f.raw.prepare('SELECT * FROM article_organizer_rule_catalog WHERE id=?').get(id);
      const audit = f.raw.prepare('SELECT * FROM audit_logs ORDER BY id').all();
      f.raw.exec("CREATE TRIGGER reject_catalog_version BEFORE INSERT ON article_organizer_rule_versions BEGIN SELECT RAISE(ABORT,'version failure'); END");
      f.audit();
      await expect(setOrganizerRuleCatalogEnabled(f.env, id, false)).rejects.toThrow('version failure');
      f.stop();
      expect(f.scans).toEqual([]);
      expect(f.raw.prepare('SELECT * FROM article_organizer_rule_catalog WHERE id=?').get(id)).toEqual(catalog);
      expect(f.raw.prepare('SELECT * FROM audit_logs ORDER BY id').all()).toEqual(audit);
    } finally { f.close(); }
  });
});

describe('manual five-element activation', () => {
  it('rejects an unconfirmed mapping that differs from the historical table', async () => {
    const f = fixture(250);
    try {
      await importFive(f);
      const original = getHistoricalNaYinCandidate(2026).rows[0].element;
      const replacement = original === '金' ? '木' : '金';
      f.raw.prepare('UPDATE article_organizer_rule_values SET value=? WHERE rule_id=? AND effective_year=2026 AND number=1')
        .run(replacement, f.catalogId('builtin.五行'));
      const before = f.raw.prepare('SELECT * FROM article_organizer_rule_values ORDER BY id').all();
      const audit = f.raw.prepare('SELECT * FROM audit_logs ORDER BY id').all();
      await expect(enableOrganizerFiveElementsForYear(f.env, { year: 2026, actor: 'admin-test' })).rejects.toThrow('逐条核验');
      expect(f.raw.prepare('SELECT * FROM article_organizer_rule_values ORDER BY id').all()).toEqual(before);
      expect(f.raw.prepare('SELECT * FROM audit_logs ORDER BY id').all()).toEqual(audit);
    } finally { f.close(); }
  });

  it.each([false, true])('enables a confirmed manual mapping while preserving its scope (scoped=%s)', async scoped => {
    const f = fixture();
    try {
      await importFive(f);
      const ruleId = f.catalogId('builtin.五行');
      f.raw.prepare(`UPDATE article_organizer_rule_values SET verification_status='verified',source_reference='人工原表',
        source_key=?,effective_issue_from=?,effective_issue_to=? WHERE rule_id=? AND effective_year=2026`)
        .run(scoped ? 'fixture-a' : null, scoped ? 10 : null, scoped ? 20 : null, ruleId);
      const first = f.raw.prepare('SELECT id,value FROM article_organizer_rule_values WHERE rule_id=? AND effective_year=2026 AND number=1')
        .get(ruleId)!;
      const value = first.value === '金' ? '木' : '金';
      await upsertOrganizerRuleValue(f.env, { id: Number(first.id), ruleId, year: 2026, number: 1, value,
        verificationStatus: 'verified', sourceReference: '人工核对原表', notes: '',
        sourceKey: scoped ? 'fixture-a' : undefined, issueFrom: scoped ? 10 : undefined, issueTo: scoped ? 20 : undefined });
      const before = await readHistoricalFiveElementsValues(f.env, 2026);
      await enableOrganizerFiveElementsForYear(f.env, { year: 2026, actor: 'admin-test' });
      const after = await readHistoricalFiveElementsValues(f.env, 2026);
      expect(after.map(r => [r.value, r.sourceKey, r.issueFrom, r.issueTo, r.dateFrom, r.dateTo]))
        .toEqual(before.map(r => [r.value, r.sourceKey, r.issueFrom, r.issueTo, r.dateFrom, r.dateTo]));
      expect(after[0].sourceReference).toContain('人工核对原表');
      expect(after.every(r => r.verificationStatus === 'verified')).toBe(true);
      const catalog = await readOrganizerRuleCatalog(f.env, 2026, scoped ? 'fixture-a' : undefined);
      const context = scoped ? { sourceKey: 'fixture-a', issue: 10 } : {};
      const rows = buildVerificationAttributeRows(catalog.entries, 2026, context);
      expect(rows.map(r => r.values.五行)).toEqual(after.map(r => r.value));
      if (scoped) expect(buildVerificationAttributeRows(catalog.entries, 2026, { sourceKey: 'other', issue: 10 })
        .every(r => r.statuses.五行 === 'pending_review')).toBe(true);
      const version = f.raw.prepare("SELECT snapshot_json FROM article_organizer_rule_versions WHERE change_reason='管理员选择五行年度' ORDER BY id DESC LIMIT 1").get();
      expect(JSON.parse(String(version?.snapshot_json)).sourceReference).toContain('人工依据');
    } finally { f.close(); }
  });

  it('enables a selected year without source or issue input and preserves earlier years', async () => {
    const f = fixture(250);
    try {
      await importFive(f);
      f.audit();
      await enableOrganizerFiveElementsForYear(f.env, { year: 2026, actor: 'admin-test' });
      expect(await readOrganizerFiveElementsYear(f.env)).toBe(2026);
      const first = await readHistoricalFiveElementsValues(f.env, 2026);
      expect(first).toHaveLength(49);
      expect(first.every(row => row.verificationStatus === 'verified' && row.sourceKey === null && row.issueFrom === null)).toBe(true);
      const catalog = await readOrganizerRuleCatalog(f.env, 2026);
      expect(buildVerificationAttributeRows(catalog.entries, 2026).map(row => row.values.五行))
        .toEqual(getHistoricalNaYinCandidate(2026).rows.map(row => row.element));
      await enableOrganizerFiveElementsForYear(f.env, { year: 2027, actor: 'admin-test' });
      expect(await readOrganizerFiveElementsYear(f.env)).toBe(2027);
      expect(await readHistoricalFiveElementsValues(f.env, 2026)).toEqual(first);
      const next = await readOrganizerRuleCatalog(f.env, 2027);
      expect(buildVerificationAttributeRows(next.entries, 2027).map(row => row.values.五行))
        .toEqual(getHistoricalNaYinCandidate(2027).rows.map(row => row.element));
      await enableOrganizerFiveElementsForYear(f.env, { year: 2027, actor: 'admin-test' });
      expect(await readHistoricalFiveElementsValues(f.env, 2027)).toHaveLength(49);
      f.stop();
      expect(f.scans).toEqual([]);
    } finally { f.close(); }
  });

  it('rejects unsupported years and rolls back a failed activation', async () => {
    const f = fixture();
    try {
      await expect(enableOrganizerFiveElementsForYear(f.env, { year: 2028, actor: 'admin-test' })).rejects.toThrow();
      f.raw.exec("CREATE TRIGGER reject_simple_five BEFORE INSERT ON article_organizer_rule_versions BEGIN SELECT RAISE(ABORT,'version failure'); END");
      await expect(enableOrganizerFiveElementsForYear(f.env, { year: 2027, actor: 'admin-test' })).rejects.toThrow();
      expect(await readHistoricalFiveElementsValues(f.env, 2027)).toHaveLength(0);
      expect(await readOrganizerFiveElementsYear(f.env)).toBe(2026);
    } finally { f.close(); }
  });
  it('uses the complete confirmed mapping only for the declared source and issue range', async () => {
    const f = fixture(250);
    try {
      f.audit();
      await importFive(f);
      const before = await readOrganizerRuleCatalog(f.env, 2026, 'fixture-a');
      expect(buildVerificationAttributeRows(before.entries, 2026, { sourceKey: 'fixture-a', issue: 10 })
        .every(r => r.statuses.五行 === 'pending_review')).toBe(true);
      const version = await activateOrganizerFiveElements(f.env, activation);
      f.stop();
      expect(f.scans, '导入和人工确认不得扫描历史表').toEqual([]);
      expect(version).toMatch(/^manual-/);
      const values = await readHistoricalFiveElementsValues(f.env, 2026);
      expect(values).toHaveLength(49);
      expect(values.every(v => v.verificationStatus === 'verified' && v.sourceKey === 'fixture-a'
        && v.issueFrom === 10 && v.issueTo === 20)).toBe(true);
      const catalog = await readOrganizerRuleCatalog(f.env, 2026, 'fixture-a');
      const rows = buildVerificationAttributeRows(catalog.entries, 2026, { sourceKey: 'fixture-a', issue: 10 });
      expect(rows.map(r => ({ number: r.number, element: r.values.五行 }))).toEqual(getHistoricalNaYinCandidate(2026).rows);
      expect(rows.every(r => r.statuses.五行 === 'verified')).toBe(true);
      expect(numbersForVerifiedAttribute(rows, '五行', '金')).toEqual(
        getHistoricalNaYinCandidate(2026).rows.filter(r => r.element === '金').map(r => r.number));
      for (const context of [{ sourceKey: 'other', issue: 10 }, { sourceKey: 'fixture-a', issue: 9 },
        { sourceKey: 'fixture-a', issue: 21 }, { sourceKey: 'fixture-a' }]) {
        const scoped = buildVerificationAttributeRows(catalog.entries, 2026, context);
        expect(scoped.every(r => r.statuses.五行 === 'pending_review')).toBe(true);
        expect(numbersForVerifiedAttribute(scoped, '五行', '金')).toBeUndefined();
      }
      expect(buildVerificationAttributeRows(catalog.entries, 2027, { sourceKey: 'fixture-a', issue: 10 })
        .every(r => r.statuses.五行 === 'pending_review')).toBe(true);
    } finally { f.close(); }
  });

  it.each([
    { confirmation: '' }, { year: 2027 }, { sourceKey: 'missing-source' }, { issueFrom: 0 },
    { issueTo: 9 }, { sourceReference: '' }, { actor: '' },
  ])('rejects invalid confirmation or scope %j without enabling', async change => {
    const f = fixture();
    try {
      await importFive(f);
      await expect(activateOrganizerFiveElements(f.env, { ...activation, ...change })).rejects.toThrow();
      expect(f.raw.prepare("SELECT is_enabled,verification_status FROM article_organizer_rule_catalog WHERE rule_key='builtin.五行'").get())
        .toMatchObject({ is_enabled: 0, verification_status: 'pending_review' });
      expect((await readHistoricalFiveElementsValues(f.env, 2026)).every(v => v.verificationStatus === 'pending_review')).toBe(true);
    } finally { f.close(); }
  });

  it('rejects incomplete mappings and concurrent changes without partial activation', async () => {
    const f = fixture();
    try {
      await importFive(f);
      f.beforeBatch(() => f.raw.exec("UPDATE article_organizer_rule_values SET value='木' WHERE number=1"));
      await expect(activateOrganizerFiveElements(f.env, activation)).rejects.toThrow();
      expect(f.raw.prepare("SELECT is_enabled FROM article_organizer_rule_catalog WHERE rule_key='builtin.五行'").get()).toMatchObject({ is_enabled: 0 });
      expect((await readHistoricalFiveElementsValues(f.env, 2026)).every(v => v.verificationStatus === 'pending_review')).toBe(true);
      f.raw.exec('DELETE FROM article_organizer_rule_values WHERE number=49');
      await expect(activateOrganizerFiveElements(f.env, activation)).rejects.toThrow();
      expect(await readHistoricalFiveElementsValues(f.env, 2026)).toHaveLength(48);
    } finally { f.close(); }
  });

  it('requires the dedicated confirmation instead of the generic enable entry point', async () => {
    const f = fixture();
    try {
      await importFive(f);
      await expect(setOrganizerRuleCatalogEnabled(f.env, f.catalogId('builtin.五行'), true)).rejects.toThrow('人工确认');
      await expect(upsertOrganizerRuleCatalog(f.env, {
        id: f.catalogId('builtin.五行'), ruleKey: 'builtin.五行', categoryKey: '五行',
        name: '年度五行', kind: 'annual', verificationStatus: 'verified', isEnabled: true,
        version: 'bypass', sourceReference: 'fixture', notes: '',
      })).rejects.toThrow('人工确认');
      expect(f.raw.prepare("SELECT is_enabled FROM article_organizer_rule_catalog WHERE rule_key='builtin.五行'").get()).toMatchObject({ is_enabled: 0 });
    } finally { f.close(); }
  });

  it('rolls back all 49 values and the catalog when version persistence fails', async () => {
    const f = fixture();
    try {
      await importFive(f);
      const original = await readHistoricalFiveElementsValues(f.env, 2026);
      const catalog = f.raw.prepare("SELECT * FROM article_organizer_rule_catalog WHERE rule_key='builtin.五行'").get();
      const auditCount = f.raw.prepare('SELECT count(*) AS n FROM audit_logs').get();
      f.raw.exec("CREATE TRIGGER reject_five_version BEFORE INSERT ON article_organizer_rule_versions BEGIN SELECT RAISE(ABORT,'version failure'); END");
      await expect(activateOrganizerFiveElements(f.env, activation)).rejects.toThrow('version failure');
      expect(await readHistoricalFiveElementsValues(f.env, 2026)).toEqual(original);
      expect(f.raw.prepare("SELECT * FROM article_organizer_rule_catalog WHERE rule_key='builtin.五行'").get()).toEqual(catalog);
      expect(f.raw.prepare('SELECT count(*) AS n FROM audit_logs').get()).toEqual(auditCount);
    } finally { f.close(); }
  });
});
