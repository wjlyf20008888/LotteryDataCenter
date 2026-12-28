import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { getPlatformProxy } from 'wrangler';
import { describe, expect, it } from 'vitest';
import {
  mutateOrganizerRuleWithImpact, prepareOrganizerRuleImpactAcknowledgement, readPendingOrganizerRuleImpact,
} from '../src/organizer-rule-impact';

function fixture() {
  const sql = new DatabaseSync(':memory:');
  sql.exec(`CREATE TABLE audit_logs(id INTEGER PRIMARY KEY,action TEXT NOT NULL,actor TEXT NOT NULL,target_type TEXT,target_id TEXT,detail_json TEXT,created_at TEXT NOT NULL);
    CREATE TABLE article_organizer_rule_catalog(id INTEGER PRIMARY KEY,rule_key TEXT,category_key TEXT,is_enabled INTEGER,rule_kind TEXT);
    CREATE TABLE article_organizer_rule_values(id INTEGER PRIMARY KEY,rule_id INTEGER,effective_year INTEGER,
      effective_issue_from INTEGER,effective_issue_to INTEGER,effective_date_from TEXT,effective_date_to TEXT,source_key TEXT,number INTEGER,value TEXT);
    CREATE TABLE sources(id INTEGER PRIMARY KEY,source_key TEXT);
    CREATE TABLE article_organizer_series(id INTEGER PRIMARY KEY,series_key TEXT,source_id INTEGER,gameplay TEXT,sub_play TEXT);
    CREATE TABLE article_organizer_records(id INTEGER PRIMARY KEY,series_id INTEGER,issue_year INTEGER,issue_no INTEGER,issue_key TEXT,pick_text TEXT,source_label TEXT);
    CREATE INDEX idx_article_organizer_records_series_issue ON article_organizer_records(series_id,issue_key);
    INSERT INTO sources VALUES(1,'a'),(2,'b'),(3,NULL);
    INSERT INTO article_organizer_rule_catalog VALUES(1,'zodiac','生肖',1,'annual'),(2,'element','五行',1,'annual'),(3,'segment','号码段',1,'source_custom');
    INSERT INTO article_organizer_rule_values VALUES(1,1,2026,1,5,NULL,NULL,'a',1,'马'),(2,3,2027,2,4,NULL,NULL,'a',1,'第一段');
    INSERT INTO article_organizer_series VALUES
      (1,'horse',1,'生肖','生肖'),(2,'goat',1,'生肖','生肖'),(3,'other-source',2,'生肖','生肖'),
      (4,'front',1,'前后肖','前肖'),(5,'element',1,'五行','五行'),(6,'segment',1,'号码段','号码段'),
      (7,'unknown',3,'生肖','生肖'),(8,'legacy',1,'生肖','生肖'),(9,'late',1,'号码段','号码段');
    INSERT INTO article_organizer_records VALUES
      (1,1,2026,2,'2026-2','马','一肖'),(2,2,2027,2,'2027-2','羊','一肖'),
      (3,3,2027,2,'2027-2','马','一肖'),(4,4,2026,3,'2026-3','马','前肖'),
      (5,5,2027,2,'2027-2','金','五行'),(6,6,2027,3,'2027-3','第一段','号码段'),
      (9,9,2027,9,'2027-9','第一段','号码段');
    ALTER TABLE article_organizer_rule_catalog ADD COLUMN updated_at TEXT NOT NULL DEFAULT 'fixture';
    ALTER TABLE article_organizer_rule_values ADD COLUMN updated_at TEXT NOT NULL DEFAULT 'fixture';`);
  const db = {
    prepare(query: string) {
      return { query, params: [] as SQLInputValue[], bind(...params: SQLInputValue[]) { return { query, params,
        async first() { return sql.prepare(query).get(...params) ?? null; },
        async all() { return { success: true, results: sql.prepare(query).all(...params) }; } }; },
        async first() { return sql.prepare(query).get() ?? null; },
        async all() { return { success: true, results: sql.prepare(query).all() }; } };
    },
    async batch(statements: Array<{ query: string; params: SQLInputValue[] }>) {
      sql.exec('BEGIN');
      try {
        const result = statements.map(({ query, params }) => {
          const r = sql.prepare(query).run(...params);
          return { success: true, meta: { changes: Number(r.changes) } };
        });
        sql.exec('COMMIT');
        return result;
      } catch (e) { sql.exec('ROLLBACK'); throw e; }
    },
  } as unknown as D1Database;
  return { db, sql, close: () => sql.close() };
}

describe('durable organizer rule impacts', () => {
  it('captures and commits the outbox in a local D1 batch', async () => {
    const platform = await getPlatformProxy({ configPath: fileURLToPath(new URL('../wrangler.admin-local.toml', import.meta.url)), persist: false, remoteBindings: false });
    const db = platform.env.DB as D1Database;
    try {
      await db.batch([
        db.prepare('CREATE TABLE audit_logs(id INTEGER PRIMARY KEY,action TEXT NOT NULL,actor TEXT NOT NULL,target_type TEXT,target_id TEXT,detail_json TEXT,created_at TEXT NOT NULL)'),
        db.prepare('CREATE TABLE article_organizer_rule_catalog(id INTEGER PRIMARY KEY,rule_key TEXT,category_key TEXT,rule_kind TEXT)'),
        db.prepare('CREATE TABLE article_organizer_rule_values(id INTEGER PRIMARY KEY,rule_id INTEGER,effective_year INTEGER,effective_issue_from INTEGER,effective_issue_to INTEGER,effective_date_from TEXT,effective_date_to TEXT,source_key TEXT,number INTEGER,value TEXT)'),
        db.prepare("INSERT INTO article_organizer_rule_catalog VALUES(1,'zodiac','生肖','annual')"),
        db.prepare("INSERT INTO article_organizer_rule_values VALUES(1,1,2026,NULL,NULL,NULL,NULL,NULL,1,'马')"),
        db.prepare("ALTER TABLE article_organizer_rule_catalog ADD COLUMN updated_at TEXT NOT NULL DEFAULT 'fixture'"),
        db.prepare("ALTER TABLE article_organizer_rule_values ADD COLUMN updated_at TEXT NOT NULL DEFAULT 'fixture'"),
      ]);
      await mutateOrganizerRuleWithImpact(db, db.prepare("UPDATE article_organizer_rule_values SET effective_year=2027 WHERE id=1"),
        { operation: 'update', before: { kind: 'value_id', id: 1 }, after: { kind: 'value_id', id: 1 } }, 'admin');
      const row = await db.prepare("SELECT action,detail_json AS detail FROM audit_logs").first<{ action: string; detail: string }>();
      expect(row?.action).toBe('article_organizer_rule_impact');
      expect(JSON.parse(row!.detail)).toMatchObject({ before: [{ effectiveYear: 2026 }], after: [{ effectiveYear: 2027 }] });
    } finally { await platform.dispose(); }
  }, 30_000);

  it('captures old and new year/source/value on update and acknowledges only consumed events', async () => {
    const f = fixture();
    try {
      await mutateOrganizerRuleWithImpact(f.db, f.db.prepare(`UPDATE article_organizer_rule_values
        SET effective_year=2027,source_key='b',value='马' WHERE id=1`),
      { operation: 'update', before: { kind: 'value_id', id: 1 }, after: { kind: 'value_id', id: 1 } }, 'admin');
      const first = await readPendingOrganizerRuleImpact(f.db);
      expect(first.seriesKeys).toEqual(['front', 'horse', 'other-source']);
      expect(first.eventIds).toHaveLength(1);
      await mutateOrganizerRuleWithImpact(f.db, f.db.prepare('UPDATE article_organizer_rule_catalog SET is_enabled=0 WHERE id=3'),
        { operation: 'update', before: { kind: 'catalog_id', id: 3 }, after: { kind: 'catalog_id', id: 3 } }, 'admin');
      const ack = prepareOrganizerRuleImpactAcknowledgement(f.db, first.eventIds, 'run-1');
      await f.db.batch([ack]);
      const next = await readPendingOrganizerRuleImpact(f.db);
      expect(next.seriesKeys).toEqual(['segment']);
      expect(next.eventIds).toHaveLength(1);
      await f.db.batch([prepareOrganizerRuleImpactAcknowledgement(f.db, next.eventIds, 'run-2')]);
      expect(await readPendingOrganizerRuleImpact(f.db)).toEqual({ eventIds: [], unresolvedEventIds: [], lastEventId: 0, seriesKeys: [] });
    } finally { f.close(); }
  });

  it('captures catalog category changes and deletion without invalidating unrelated years or sources', async () => {
    const f = fixture();
    try {
      await mutateOrganizerRuleWithImpact(f.db, f.db.prepare("UPDATE article_organizer_rule_catalog SET category_key='五行' WHERE id=1"),
        { operation: 'update', before: { kind: 'catalog_key', ruleKey: 'zodiac' }, after: { kind: 'catalog_id', id: 1 } }, 'admin');
      const update = await readPendingOrganizerRuleImpact(f.db);
      expect(update.seriesKeys).toEqual(['front', 'horse']);
      await f.db.batch([prepareOrganizerRuleImpactAcknowledgement(f.db, update.eventIds, 'run')]);
      await mutateOrganizerRuleWithImpact(f.db, f.db.prepare('DELETE FROM article_organizer_rule_values WHERE id=2'),
        { operation: 'delete', before: { kind: 'value_id', id: 2 } }, 'admin');
      expect((await readPendingOrganizerRuleImpact(f.db)).seriesKeys).toEqual(['segment']);
    } finally { f.close(); }
  });

  it('captures inserted values, ignores conditional no-ops and rolls back missing post-write scopes', async () => {
    const f = fixture();
    try {
      await mutateOrganizerRuleWithImpact(f.db, f.db.prepare("INSERT INTO article_organizer_rule_values(id,rule_id,effective_year,effective_issue_from,effective_issue_to,effective_date_from,effective_date_to,source_key,number,value) VALUES(3,2,2027,1,3,NULL,NULL,NULL,1,'金')"),
        { operation: 'create', after: { kind: 'value_match', ruleId: 2, year: 2027, number: 1, value: '金', issueFrom: 1, issueTo: 3 } }, 'admin');
      expect((await readPendingOrganizerRuleImpact(f.db)).seriesKeys).toEqual(['element']);
      await mutateOrganizerRuleWithImpact(f.db, f.db.prepare('UPDATE article_organizer_rule_values SET value=\'木\' WHERE id=999'),
        { operation: 'update', before: { kind: 'value_id', id: 999 }, after: { kind: 'value_id', id: 999 } }, 'admin');
      expect((await readPendingOrganizerRuleImpact(f.db)).eventIds).toHaveLength(1);
      await expect(mutateOrganizerRuleWithImpact(f.db, f.db.prepare("UPDATE article_organizer_rule_values SET value='木' WHERE id=3"),
        { operation: 'update', before: { kind: 'value_id', id: 3 }, after: { kind: 'value_id', id: 999 } }, 'admin')).rejects.toThrow();
      expect(f.sql.prepare('SELECT value FROM article_organizer_rule_values WHERE id=3').get()).toMatchObject({ value: '金' });
    } finally { f.close(); }
  });

  it('keeps missing rule or record identities pending and can page past them', async () => {
    const f = fixture();
    try {
      f.sql.exec("INSERT INTO article_organizer_records VALUES(8,8,NULL,2,'2','马','一肖'),(7,7,2027,2,'2027-2','马','一肖')");
      await mutateOrganizerRuleWithImpact(f.db, f.db.prepare("UPDATE article_organizer_rule_values SET value='羊' WHERE id=1"),
        { operation: 'update', before: { kind: 'value_id', id: 1 }, after: { kind: 'value_id', id: 1 } }, 'admin');
      await mutateOrganizerRuleWithImpact(f.db, f.db.prepare("INSERT INTO article_organizer_rule_values(id,rule_id,effective_year,effective_issue_from,effective_issue_to,effective_date_from,effective_date_to,source_key,number,value) VALUES(3,3,NULL,NULL,NULL,NULL,NULL,NULL,1,'第一段')"),
        { operation: 'create', after: { kind: 'value_match', ruleId: 3, value: '第一段', number: 1 } }, 'admin');
      const first = await readPendingOrganizerRuleImpact(f.db, 1);
      expect(first.eventIds).toEqual([]);
      expect(first.unresolvedEventIds).toHaveLength(1);
      expect(first.seriesKeys).toEqual(['front', 'horse', 'legacy']);
      const next = await readPendingOrganizerRuleImpact(f.db, 1, first.lastEventId);
      expect(next.eventIds).toEqual([]);
      expect(next.unresolvedEventIds).toHaveLength(1);
      await f.db.batch([prepareOrganizerRuleImpactAcknowledgement(f.db, first.eventIds, 'run')]);
      expect((await readPendingOrganizerRuleImpact(f.db, 1)).unresolvedEventIds).toEqual(first.unresolvedEventIds);
    } finally { f.close(); }
  });
});
