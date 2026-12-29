import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readOrganizerRuleCatalog, upsertOrganizerRuleValue } from '../src/article-organizer';
import { buildNumberAttributeRows } from '../src/article-organizer-rule-library';
import type { Env } from '../src/domain';

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  const migration = (name: string) => sqlite.exec(readFileSync(new URL('../migrations/' + name, import.meta.url), 'utf8'));
  sqlite.exec(`CREATE TABLE audit_logs(id INTEGER PRIMARY KEY,action TEXT NOT NULL,actor TEXT NOT NULL,
    target_type TEXT,target_id TEXT,detail_json TEXT,created_at TEXT NOT NULL)`);
  migration('0029_article_organizer_rule_library.sql');
  sqlite.exec(`UPDATE article_organizer_rule_catalog SET verification_status='verified',is_enabled=1
    WHERE rule_key IN ('builtin.前后肖','builtin.号码段','builtin.波色','builtin.生肖');`);
  const id = (key: string) => Number(sqlite.prepare('SELECT id FROM article_organizer_rule_catalog WHERE rule_key=?').get(key)?.id);
  const addCatalog = (key: string) => Number(sqlite.prepare(`INSERT INTO article_organizer_rule_catalog
    (rule_key,category_key,display_name,rule_kind,verification_status,is_enabled,created_at,updated_at)
    VALUES(?,'波色','来源波色','source_custom','verified',1,'now','now')`).run(key).lastInsertRowid);
  const addLegacy = sqlite.prepare(`INSERT INTO article_organizer_rule_values
    (rule_id,effective_year,number,value,verification_status,source_reference,created_at,updated_at)
    VALUES(?,2026,1,?,'verified','reference','2026-01-01','2026-01-01')`);
  addLegacy.run(id('builtin.前后肖'), '前肖');
  addLegacy.run(id('builtin.波色'), '红波');
  addLegacy.run(id('builtin.生肖'), '马');
  class Statement {
    constructor(readonly sql: string, readonly params: SQLInputValue[] = []) {}
    bind(...params: SQLInputValue[]) { return new Statement(this.sql, params); }
    async all() { return { results: sqlite.prepare(this.sql).all(...this.params) }; }
    async first() { return sqlite.prepare(this.sql).get(...this.params) ?? null; }
    async run() {
      const result = sqlite.prepare(this.sql).run(...this.params);
      return { success: true, meta: { changes: Number(result.changes) } };
    }
  }
  const DB = { prepare: (sql: string) => new Statement(sql), async batch(statements: Statement[]) {
    sqlite.exec('BEGIN');
    try {
      const results = statements.map(({ sql, params }) => {
        const rows = sqlite.prepare(sql).all(...params);
        const changes = Number(sqlite.prepare('SELECT changes() AS n').get()?.n);
        return { success: true, results: rows, meta: { changes } };
      });
      sqlite.exec('COMMIT');
      return results;
    } catch (error) { sqlite.exec('ROLLBACK'); throw error; }
  } } as unknown as Env['DB'];
  return { sqlite, migration, id, addCatalog, DB };
}

describe('source-scoped rule values', () => {
  it('reads pre-0033 values safely and preserves them through the additive migration', async () => {
    const { sqlite, migration, DB } = fixture();
    try {
      const before = sqlite.prepare('SELECT * FROM article_organizer_rule_values ORDER BY id').all();
      const legacy = await readOrganizerRuleCatalog({ DB }, 2026);
      expect(legacy.numberAttributes[0].values['生肖']).toBe('马');
      expect(legacy.numberAttributes[0].values['前后肖']).toBeUndefined();
      expect(legacy.numberAttributes[0].values['波色']).toBe('待核验');
      const applyOnce = () => {
        const columns = sqlite.prepare('PRAGMA table_info(article_organizer_rule_values)').all();
        if (columns.some((column) => column.name === 'source_key')) return false;
        migration('0033_article_organizer_rule_value_source_key.sql');
        return true;
      };
      expect(applyOnce()).toBe(true);
      expect(applyOnce()).toBe(false);
      const after = sqlite.prepare('SELECT * FROM article_organizer_rule_values ORDER BY id').all();
      expect(after).toEqual(before.map((row) => ({ ...row, source_key: null })));
      const migrated = await readOrganizerRuleCatalog({ DB }, 2026);
      expect(migrated.numberAttributes).toEqual(legacy.numberAttributes);
    } finally { sqlite.close(); }
  });

  it('keeps sources in independent rule IDs when all legacy unique-key bounds are filled', async () => {
    const { sqlite, migration, id, addCatalog, DB } = fixture();
    try {
      migration('0033_article_organizer_rule_value_source_key.sql');
      const ruleId = addCatalog('source-a.波色');
      const input = { ruleId, year: 2026, number: 2, value: '红波', issueFrom: 1, issueTo: 100,
        dateFrom: '2026-01-01', dateTo: '2026-12-31', verificationStatus: 'verified' as const,
        sourceReference: 'reference', notes: '', sourceKey: 'source-a' };
      await upsertOrganizerRuleValue({ DB }, input);
      await expect(upsertOrganizerRuleValue({ DB }, { ...input, sourceKey: 'source-b' })).rejects.toThrow('独立规则目录');
      const second = addCatalog('source-b.波色');
      await upsertOrganizerRuleValue({ DB }, { ...input, ruleId: second, sourceKey: 'source-b', value: '蓝波' });
      const rows = sqlite.prepare(`SELECT rule_id,source_key,value FROM article_organizer_rule_values
        WHERE rule_id IN (?,?) ORDER BY rule_id`).all(ruleId, second);
      expect(rows.map((row) => row.source_key)).toEqual(['source-a', 'source-b']);
      expect(rows.map((row) => row.value)).toEqual(['红波', '蓝波']);
      const { entries } = await readOrganizerRuleCatalog({ DB }, 2026);
      const attributes = (sourceKey?: string, issue?: number, date?: string) =>
        buildNumberAttributeRows(entries, 2026, { sourceKey, issue, date })[1];
      expect(attributes('source-a', 1, '2026-01-01').values.波色).toBe('红波');
      expect(attributes('source-b', 100, '2026-12-31').values.波色).toBe('蓝波');
      expect(attributes('source-c', 1, '2026-01-01').statuses.波色).toBe('pending_review');
      expect(attributes('source-a', 101, '2026-01-01').statuses.波色).toBe('pending_review');
      expect(attributes('source-a', 1, '2025-12-31').statuses.波色).toBe('pending_review');
      expect(attributes('source-a').statuses.波色).toBe('pending_review');
    } finally { sqlite.close(); }
  });

  it('persists and updates source keys and applies verified values only to the matching source', async () => {
    const { sqlite, migration, id, addCatalog, DB } = fixture();
    try {
      migration('0033_article_organizer_rule_value_source_key.sql');
      const input = { ruleId: addCatalog('source-a.波色'), year: 2026, number: 2, value: '红波',
        verificationStatus: 'verified' as const, sourceReference: 'reference', notes: '' };
      for (const retired of ['builtin.前后肖', 'builtin.号码段']) {
        await expect(upsertOrganizerRuleValue({ DB }, { ...input, ruleId: id(retired), sourceKey: 'source-a' }))
          .rejects.toThrow('历史类别已停用');
      }
      await expect(upsertOrganizerRuleValue({ DB }, input)).rejects.toThrow('来源标识');
      await upsertOrganizerRuleValue({ DB }, { ...input, sourceKey: ' Source-A ' });
      const row = sqlite.prepare('SELECT id,source_key FROM article_organizer_rule_values WHERE rule_id=?').get(input.ruleId)!;
      expect(row.source_key).toBe('source-a');
      await upsertOrganizerRuleValue({ DB }, { ...input, id: Number(row.id), sourceKey: 'source-b', value: '蓝波' });
      const { entries } = await readOrganizerRuleCatalog({ DB }, 2026);
      const attributes = (sourceKey?: string) => buildNumberAttributeRows(entries, 2026, { sourceKey });
      expect(attributes('source-b')[1].values['波色']).toBe('蓝波');
      expect(attributes('source-a')[1].values['波色']).toBe('待核验');
      expect(attributes()[1].values['波色']).toBe('待核验');
      expect(attributes('source-b')[0].values['前后肖']).toBeUndefined();
      expect(attributes('source-b')[0].values['波色']).toBe('待核验');
      expect(attributes('source-b')[0].values['生肖']).toBe('马');
    } finally { sqlite.close(); }
  });
});
