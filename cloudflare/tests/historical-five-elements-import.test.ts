import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { getHistoricalNaYinCandidate, HISTORICAL_NAYIN_PROVENANCE } from '../src/historical-nayin-candidates';
import { historicalFiveElementsConfirmation, importHistoricalFiveElementsCandidates,
  readHistoricalFiveElementsValues, type HistoricalFiveElementsYear } from '../src/historical-five-elements-import';
import type { Env } from '../src/domain';
import { setOrganizerRuleCatalogEnabled, upsertOrganizerRuleValue } from '../src/article-organizer';
import { activateOrganizerFiveElements } from '../src/organizer-five-elements-activation';

function fixture() {
  const raw = new DatabaseSync(':memory:');
  raw.exec(`CREATE TABLE audit_logs(id INTEGER PRIMARY KEY AUTOINCREMENT,action TEXT NOT NULL,actor TEXT NOT NULL,
    target_type TEXT,target_id TEXT,detail_json TEXT,created_at TEXT NOT NULL);`);
  for (const name of ['0029_article_organizer_rule_library.sql', '0033_article_organizer_rule_value_source_key.sql']) {
    raw.exec(readFileSync(new URL('../migrations/' + name, import.meta.url), 'utf8'));
  }
  let beforeBatch: (() => void) | undefined;
  class Statement {
    constructor(readonly sql: string, readonly args: SQLInputValue[] = []) {}
    bind(...args: SQLInputValue[]) { return new Statement(this.sql, args); }
    execute() {
      const statement = raw.prepare(this.sql);
      if (statement.columns().length) return { success: true, results: statement.all(...this.args), meta: { changes: 0 } };
      const meta = statement.run(...this.args);
      return { success: true, results: [], meta: { changes: Number(meta.changes) } };
    }
    async all() { return this.execute(); }
    async first() { return this.execute().results[0] ?? null; }
    async run() { return this.execute(); }
  }
  const DB = { prepare: (sql: string) => new Statement(sql), async batch(statements: Statement[]) {
    const hook = beforeBatch; beforeBatch = undefined; hook?.();
    raw.exec('BEGIN IMMEDIATE');
    try { const results = statements.map(statement => statement.execute()); raw.exec('COMMIT'); return results; }
    catch (error) { raw.exec('ROLLBACK'); throw error; }
  } } as unknown as Env['DB'];
  const rows = (sql: string) => raw.prepare(sql).all();
  return { raw, env: { DB }, rows, beforeBatch: (fn: () => void) => { beforeBatch = fn; } };
}

const input = (year: HistoricalFiveElementsYear) => ({ year, confirmation: historicalFiveElementsConfirmation(year), actor: 'admin-test' });

describe('historical five elements explicit import', () => {
  it('commits the import and audit in a local Miniflare D1 batch', async () => {
    const mf = new Miniflare(convertV4MiniflareOptions({ modules: true,
      script: 'export default {fetch(){return new Response("local")}}', d1Databases: { DB: 'historical-five-elements-test' } }));
    try {
      const DB = await mf.getD1Database('DB');
      await DB.prepare('CREATE TABLE audit_logs(id INTEGER PRIMARY KEY AUTOINCREMENT,action TEXT NOT NULL,actor TEXT NOT NULL,target_type TEXT,target_id TEXT,detail_json TEXT,created_at TEXT NOT NULL)').run();
      for (const name of ['0029_article_organizer_rule_library.sql', '0033_article_organizer_rule_value_source_key.sql']) {
        const sql = readFileSync(new URL('../migrations/' + name, import.meta.url), 'utf8').replace(/^\s*--.*$/gmu, '');
        const statements = sql.split(/;\s*(?:\r?\n|$)/u).map(s => s.trim()).filter(Boolean);
        await DB.batch(statements.map(s => DB.prepare(s)));
      }
      const env = { DB } as unknown as Pick<Env, 'DB'>;
      const result = await importHistoricalFiveElementsCandidates(env, input(2027));
      expect(result.inserted).toBe(49);
      expect(await readHistoricalFiveElementsValues(env, 2027)).toHaveLength(49);
      expect(await DB.prepare("SELECT is_enabled,verification_status FROM article_organizer_rule_catalog WHERE rule_key='builtin.五行'").first())
        .toMatchObject({ is_enabled: 0, verification_status: 'pending_review' });
      expect(await DB.prepare("SELECT count(*) AS n FROM audit_logs WHERE action='article_organizer_rule_impact'").first()).toMatchObject({ n: 1 });
      await expect(importHistoricalFiveElementsCandidates(env, input(2027))).rejects.toThrow('已有值');
      await importHistoricalFiveElementsCandidates(env, input(2026));
      expect(await readHistoricalFiveElementsValues(env, 2026)).toHaveLength(49);
      expect(await DB.prepare("SELECT count(*) AS n FROM audit_logs WHERE action='article_organizer_rule_impact'").first()).toMatchObject({ n: 2 });
    } finally { await mf.dispose(); }
  }, 30_000);

  it.each([2026, 2027] as const)('imports exactly the %i table as pending with version and audit', async year => {
    const f = fixture();
    try {
      const result = await importHistoricalFiveElementsCandidates(f.env, input(year));
      expect(result).toMatchObject({ year, inserted: 49 });
      const values = await readHistoricalFiveElementsValues(f.env, year);
      expect(values.map(v => ({ number: v.number, element: v.value }))).toEqual(getHistoricalNaYinCandidate(year).rows);
      expect(values.every(v => v.valueId > 0 && v.verificationStatus === 'pending_review' && v.sourceKey === null
        && v.issueFrom === null && v.dateFrom === null && v.sourceReference.includes(HISTORICAL_NAYIN_PROVENANCE.acceptanceSha256)
        && v.sourceReference.includes(HISTORICAL_NAYIN_PROVENANCE.algorithmSha256))).toBe(true);
      expect(f.rows("SELECT verification_status,is_enabled,version FROM article_organizer_rule_catalog WHERE rule_key='builtin.五行'")[0])
        .toMatchObject({ verification_status: 'pending_review', is_enabled: 0, version: result.version });
      const version = f.rows('SELECT * FROM article_organizer_rule_versions')[0];
      expect(version).toMatchObject({ version: result.version, changed_by: 'admin-test' });
      const candidate = JSON.parse(String(version.snapshot_json)).historicalCandidate;
      expect(candidate).toMatchObject({ year, status: 'pending_review', isEnabled: false,
        targetSourceKey: null, effectiveBoundary: null, rows: getHistoricalNaYinCandidate(year).rows });
      const audit = f.rows("SELECT * FROM audit_logs WHERE action='article_organizer_rule_impact'")[0];
      expect(audit).toMatchObject({ actor: 'admin-test' });
      expect(JSON.parse(String(audit.detail_json))).toMatchObject({ before: [], after: expect.arrayContaining([
        expect.objectContaining({ scopeType: 'catalog', categoryKey: '五行', ruleKind: 'annual' }),
      ]) });
      expect(JSON.parse(String(audit.detail_json)).after).toHaveLength(1);
      await expect(importHistoricalFiveElementsCandidates(f.env, input(year))).rejects.toThrow('已有值');
      const other = year === 2026 ? 2027 : 2026;
      await importHistoricalFiveElementsCandidates(f.env, input(other));
      expect(await readHistoricalFiveElementsValues(f.env, year)).toEqual(values);
      expect(await readHistoricalFiveElementsValues(f.env, other)).toHaveLength(49);
      const impacts = f.rows("SELECT detail_json FROM audit_logs WHERE action='article_organizer_rule_impact' ORDER BY id");
      expect(impacts).toHaveLength(2);
      expect(JSON.parse(String(impacts[1].detail_json)).after).toMatchObject([
        { scopeType: 'catalog', categoryKey: '五行', ruleKind: 'annual' },
      ]);
      const otherVersion = f.raw.prepare('SELECT snapshot_json FROM article_organizer_rule_versions WHERE version=?')
        .get(f.raw.prepare("SELECT version FROM article_organizer_rule_catalog WHERE rule_key='builtin.五行'").get()!.version);
      expect(JSON.parse(String(otherVersion?.snapshot_json)).historicalCandidate)
        .toMatchObject({ year: other, rows: getHistoricalNaYinCandidate(other).rows });
    } finally { f.raw.close(); }
  });

  it('requires the exact year confirmation and an actor', async () => {
    const f = fixture();
    try {
      await expect(importHistoricalFiveElementsCandidates(f.env, { ...input(2026), confirmation: input(2027).confirmation })).rejects.toThrow('显式确认');
      await expect(importHistoricalFiveElementsCandidates(f.env, { ...input(2026), actor: ' ' })).rejects.toThrow('管理员身份');
      await expect(importHistoricalFiveElementsCandidates(f.env, { ...input(2026), year: 2028 as HistoricalFiveElementsYear })).rejects.toThrow('2026');
      expect(f.rows('SELECT * FROM article_organizer_rule_values')).toHaveLength(0);
      expect(f.rows('SELECT * FROM audit_logs')).toHaveLength(0);
    } finally { f.raw.close(); }
  });

  it.each(["is_enabled=1", "verification_status='verified'", "rule_kind='fixed'", "category_key='其他'"])(
    'rejects unsuitable catalog %s', async change => {
      const f = fixture();
      try {
        f.raw.exec(`UPDATE article_organizer_rule_catalog SET ${change} WHERE rule_key='builtin.五行'`);
        await expect(importHistoricalFiveElementsCandidates(f.env, input(2026))).rejects.toThrow('禁用待核');
        expect(f.rows('SELECT * FROM article_organizer_rule_values')).toHaveLength(0);
      } finally { f.raw.close(); }
    });

  it('rechecks emptiness inside the transaction and preserves a concurrent value', async () => {
    const f = fixture();
    try {
      f.beforeBatch(() => f.raw.exec(`INSERT INTO article_organizer_rule_values
        (rule_id,effective_year,number,value,verification_status,created_at,updated_at)
        SELECT id,2026,1,'木','pending_review','t','t' FROM article_organizer_rule_catalog WHERE rule_key='builtin.五行'`));
      await expect(importHistoricalFiveElementsCandidates(f.env, input(2026))).rejects.toThrow('状态已变化');
      expect(f.rows('SELECT value FROM article_organizer_rule_values')).toEqual([{ value: '木' }]);
      expect(f.rows('SELECT * FROM article_organizer_rule_versions')).toHaveLength(0);
      expect(f.rows("SELECT * FROM audit_logs WHERE action='article_organizer_rule_impact'")).toHaveLength(0);
    } finally { f.raw.close(); }
  });

  it.each([
    "value='木'", "verification_status='verified'", "source_reference='manual'", "notes='manual'",
    "source_key='source'", 'effective_issue_from=1', "effective_date_from='2026-01-01'", "updated_at='manual'",
  ])('rejects the other year after a manual change to %s', async change => {
    const f = fixture();
    try {
      await importHistoricalFiveElementsCandidates(f.env, input(2026));
      f.raw.exec(`UPDATE article_organizer_rule_values SET ${change} WHERE number=1`);
      const before = f.rows('SELECT * FROM article_organizer_rule_values ORDER BY id');
      await expect(importHistoricalFiveElementsCandidates(f.env, input(2027))).rejects.toThrow('完整未修改候选');
      expect(f.rows('SELECT * FROM article_organizer_rule_values ORDER BY id')).toEqual(before);
      expect(f.rows('SELECT * FROM article_organizer_rule_versions')).toHaveLength(1);
    } finally { f.raw.close(); }
  });

  it('rejects a partial or untracked other year and rechecks it at write time', async () => {
    const f = fixture();
    try {
      await importHistoricalFiveElementsCandidates(f.env, input(2026));
      f.beforeBatch(() => f.raw.exec("UPDATE article_organizer_rule_values SET notes='manual' WHERE number=1"));
      await expect(importHistoricalFiveElementsCandidates(f.env, input(2027))).rejects.toThrow('状态已变化');
      expect(await readHistoricalFiveElementsValues(f.env, 2027)).toHaveLength(0);
      f.raw.exec('DELETE FROM article_organizer_rule_values WHERE number=2');
      await expect(importHistoricalFiveElementsCandidates(f.env, input(2027))).rejects.toThrow('完整未修改候选');
    } finally { f.raw.close(); }
  });

  it('serializes simultaneous imports by selected year', async () => {
    const f = fixture();
    try {
      const results = await Promise.allSettled([2026, 2026, 2027].map(year =>
        importHistoricalFiveElementsCandidates(f.env, input(year as HistoricalFiveElementsYear))));
      expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(2);
      expect(await readHistoricalFiveElementsValues(f.env, 2026)).toHaveLength(49);
      expect(await readHistoricalFiveElementsValues(f.env, 2027)).toHaveLength(49);
    } finally { f.raw.close(); }
  });

  it('rolls back values, catalog version and impact if version storage fails', async () => {
    const f = fixture();
    try {
      f.raw.exec("CREATE TRIGGER fail_version BEFORE INSERT ON article_organizer_rule_versions BEGIN SELECT RAISE(ABORT,'version failed'); END");
      await expect(importHistoricalFiveElementsCandidates(f.env, input(2026))).rejects.toThrow('version failed');
      expect(f.rows('SELECT * FROM article_organizer_rule_values')).toHaveLength(0);
      expect(f.rows('SELECT * FROM audit_logs')).toHaveLength(0);
      expect(f.rows("SELECT version FROM article_organizer_rule_catalog WHERE rule_key='builtin.五行'")[0]).toMatchObject({ version: 'v1' });
    } finally { f.raw.close(); }
  });

  it('keeps the existing value ID available for later manual review and catalog enable', async () => {
    const f = fixture();
    try {
      f.raw.exec("CREATE TABLE sources(id INTEGER PRIMARY KEY,source_key TEXT NOT NULL); INSERT INTO sources VALUES(1,'confirmed-source')");
      await importHistoricalFiveElementsCandidates(f.env, input(2026));
      const [value] = await readHistoricalFiveElementsValues(f.env, 2026);
      await upsertOrganizerRuleValue(f.env, { id: value.valueId, ruleId: value.ruleId, year: value.year,
        number: value.number ?? undefined, value: value.value, verificationStatus: 'verified',
        sourceKey: 'confirmed-source', issueFrom: 1, sourceReference: '管理员核验的来源原表', notes: value.notes });
      const [reviewed] = await readHistoricalFiveElementsValues(f.env, 2026);
      expect(reviewed).toMatchObject({ valueId: value.valueId, verificationStatus: 'verified', sourceKey: 'confirmed-source', issueFrom: 1 });
      expect(f.rows("SELECT is_enabled FROM article_organizer_rule_catalog WHERE rule_key='builtin.五行'")[0]).toMatchObject({ is_enabled: 0 });
      await expect(setOrganizerRuleCatalogEnabled(f.env, value.ruleId, true, 'admin-test')).rejects.toThrow('人工确认');
      expect(f.rows("SELECT * FROM article_organizer_rule_values WHERE verification_status='pending_review'")).toHaveLength(48);
      await activateOrganizerFiveElements(f.env, { year: 2026, sourceKey: 'confirmed-source', issueFrom: 1,
        sourceReference: '管理员核验的来源原表', confirmation: 'CONFIRM_FIVE_ELEMENTS_2026', actor: 'admin-test' });
      expect(f.rows("SELECT is_enabled,verification_status FROM article_organizer_rule_catalog WHERE rule_key='builtin.五行'")[0])
        .toMatchObject({ is_enabled: 1, verification_status: 'verified' });
      expect(f.rows("SELECT * FROM article_organizer_rule_values WHERE verification_status='verified' AND source_key='confirmed-source' AND effective_issue_from=1")).toHaveLength(49);
    } finally { f.raw.close(); }
  });
});
