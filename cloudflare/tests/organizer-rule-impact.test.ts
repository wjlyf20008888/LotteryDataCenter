import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { getPlatformProxy, unstable_splitSqlQuery } from 'wrangler';
import { describe, expect, it, vi } from 'vitest';
import { organizeArticles, setOrganizerRuleCatalogEnabled } from '../src/article-organizer';
import type { Env } from '../src/domain';
import {
  mutateOrganizerRuleWithImpact, organizerRuleImpactReadySql, prepareOrganizerRuleImpactFence,
  prepareOrganizerRuleImpactProgress, readOrganizerRuleImpactGate, readOrganizerRuleImpactPage,
} from '../src/organizer-rule-impact';

function fixture() {
  const sql = new DatabaseSync(':memory:');
  const queries: string[] = [];
  sql.exec(`CREATE TABLE audit_logs(id INTEGER PRIMARY KEY AUTOINCREMENT,action TEXT NOT NULL,actor TEXT NOT NULL,target_type TEXT,target_id TEXT,detail_json TEXT,created_at TEXT NOT NULL);
    CREATE TABLE article_organizer_rule_catalog(id INTEGER PRIMARY KEY,rule_key TEXT,category_key TEXT,is_enabled INTEGER,rule_kind TEXT);
    CREATE TABLE article_organizer_rule_values(id INTEGER PRIMARY KEY,rule_id INTEGER,effective_year INTEGER,
      effective_issue_from INTEGER,effective_issue_to INTEGER,effective_date_from TEXT,effective_date_to TEXT,source_key TEXT,number INTEGER,value TEXT);
    CREATE TABLE sources(id INTEGER PRIMARY KEY,source_key TEXT);
    CREATE TABLE article_organizer_series(id INTEGER PRIMARY KEY,series_key TEXT,source_id INTEGER,gameplay TEXT,sub_play TEXT);
    CREATE TABLE article_organizer_records(id INTEGER PRIMARY KEY,series_id INTEGER,issue_year INTEGER,issue_no INTEGER,issue_key TEXT,pick_text TEXT,source_label TEXT);
    CREATE INDEX idx_article_organizer_records_series_issue ON article_organizer_records(series_id,issue_key);
    INSERT INTO sources VALUES(1,'a'),(2,'b'),(3,NULL);
    INSERT INTO article_organizer_rule_catalog VALUES(1,'zodiac','生肖',1,'annual'),(2,'element','五行',1,'annual'),(3,'tail','尾数',1,'fixed');
    INSERT INTO article_organizer_rule_values VALUES(1,1,2026,1,5,NULL,NULL,'a',1,'马'),(2,3,2027,2,4,NULL,NULL,'a',1,'第一段');
    INSERT INTO article_organizer_series VALUES
      (1,'horse',1,'生肖','生肖'),(2,'goat',1,'生肖','生肖'),(3,'other-source',2,'生肖','生肖'),
      (4,'front',1,'前后肖','前肖'),(5,'element',1,'五行','五行'),(6,'segment',1,'尾数','尾数'),
      (7,'unknown',3,'生肖','生肖'),(8,'legacy',1,'生肖','生肖'),(9,'late',1,'尾数','尾数');
    INSERT INTO article_organizer_records VALUES
      (1,1,2026,2,'2026-2','马','一肖'),(2,2,2027,2,'2027-2','羊','一肖'),
      (3,3,2027,2,'2027-2','马','一肖'),(4,4,2026,3,'2026-3','马','前肖'),
      (5,5,2027,2,'2027-2','金','五行'),(6,6,2027,3,'2027-3','第一段','号码段'),
      (9,9,2027,9,'2027-9','第一段','号码段');
    ALTER TABLE article_organizer_rule_catalog ADD COLUMN updated_at TEXT NOT NULL DEFAULT 'fixture';
    ALTER TABLE article_organizer_rule_values ADD COLUMN updated_at TEXT NOT NULL DEFAULT 'fixture';`);
  const db = {
    prepare(query: string) {
      queries.push(query);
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
  return { db, sql, queries, close: () => sql.close() };
}

async function drain(db: D1Database, limit = 2) {
  const pages = [];
  for (let i = 0; i < 100; i++) {
    const page = await readOrganizerRuleImpactPage(db, limit);
    if (page.kind === 'idle') return pages;
    expect(page.seriesIds.length).toBeLessThanOrEqual(limit);
    pages.push(page);
    await db.batch(prepareOrganizerRuleImpactProgress(db, page, 'test-run'));
  }
  throw new Error('impact pagination did not finish');
}

function eventDetails(sql: DatabaseSync) {
  return sql.prepare("SELECT detail_json AS detail FROM audit_logs WHERE action='article_organizer_rule_impact' ORDER BY id")
    .all().map(row => JSON.parse(String(row.detail)) as { before: Array<Record<string, unknown>>; after: Array<Record<string, unknown>> });
}

describe('durable organizer rule impacts', () => {
  it.each([
    ['波色', ['wave', 'half', 'quarter', 'wave-size']],
    ['单双', ['half', 'quarter', 'size-parity', 'parity', 'late', 'segment']],
    ['大小', ['quarter', 'wave-size', 'size-parity', 'size']],
    ['其他', ['front', 'zodiac-numbers']],
  ])('includes series depending on %s', async (category, expected) => {
    const f = fixture();
    try {
      f.sql.exec(`INSERT INTO article_organizer_series VALUES
        (10,'wave',1,'波色','波色'),(11,'half',1,'半波','半波'),(12,'quarter',1,'半半波','半半波'),
        (13,'wave-size',1,'波色大小','波色大小'),(14,'size-parity',1,'大小单双','大小单双'),
        (15,'parity',1,'单双','单双'),(16,'size',1,'大小','大小'),(17,'zodiac-numbers',1,'生肖号码组合','生肖号码组合')`);
      f.sql.prepare('UPDATE article_organizer_rule_catalog SET category_key=? WHERE id=3').run(category);
      await mutateOrganizerRuleWithImpact(f.db, f.db.prepare('UPDATE article_organizer_rule_catalog SET is_enabled=0 WHERE id=3'),
        { operation: 'update', before: { kind: 'catalog_id', id: 3 }, after: { kind: 'catalog_id', id: 3 } }, 'admin');
      expect((await drain(f.db)).flatMap(page => page.seriesKeys).sort()).toEqual([...expected].sort());
    } finally { f.close(); }
  });

  it('captures old and new scope in a local D1 batch without touching history', async () => {
    const platform = await getPlatformProxy({ configPath: fileURLToPath(new URL('../wrangler.admin-local.toml', import.meta.url)), persist: false, remoteBindings: false });
    const db = platform.env.DB as D1Database;
    try {
      await db.batch([
        db.prepare('CREATE TABLE audit_logs(id INTEGER PRIMARY KEY AUTOINCREMENT,action TEXT NOT NULL,actor TEXT NOT NULL,target_type TEXT,target_id TEXT,detail_json TEXT,created_at TEXT NOT NULL)'),
        db.prepare('CREATE TABLE article_organizer_rule_catalog(id INTEGER PRIMARY KEY,rule_key TEXT,category_key TEXT,rule_kind TEXT)'),
        db.prepare('CREATE TABLE article_organizer_rule_values(id INTEGER PRIMARY KEY,rule_id INTEGER,effective_year INTEGER,effective_issue_from INTEGER,effective_issue_to INTEGER,effective_date_from TEXT,effective_date_to TEXT,source_key TEXT,number INTEGER,value TEXT)'),
        db.prepare("INSERT INTO article_organizer_rule_catalog VALUES(1,'zodiac','生肖','annual')"),
        db.prepare("INSERT INTO article_organizer_rule_values VALUES(1,1,2026,NULL,NULL,NULL,NULL,'a',1,'马')"),
        db.prepare("ALTER TABLE article_organizer_rule_catalog ADD COLUMN updated_at TEXT NOT NULL DEFAULT 'fixture'"),
        db.prepare("ALTER TABLE article_organizer_rule_values ADD COLUMN updated_at TEXT NOT NULL DEFAULT 'fixture'"),
      ]);
      await mutateOrganizerRuleWithImpact(db, db.prepare("UPDATE article_organizer_rule_values SET effective_year=2027,source_key='b' WHERE id=1"),
        { operation: 'update', before: { kind: 'value_id', id: 1 }, after: { kind: 'value_id', id: 1 } }, 'admin');
      const row = await db.prepare("SELECT detail_json AS detail FROM audit_logs WHERE action='article_organizer_rule_impact'").first<{ detail: string }>();
      expect(JSON.parse(row!.detail)).toMatchObject({
        before: [{ effectiveYear: 2026, sourceKey: 'a', value: '马' }],
        after: [{ effectiveYear: 2027, sourceKey: 'b', value: '马' }],
      });
      expect(await db.prepare('SELECT ' + organizerRuleImpactReadySql() + ' AS ready').first()).toMatchObject({ ready: 0 });
    } finally { await platform.dispose(); }
  }, 30_000);

  it('pages conservatively by category and preserves a later mutation while a page is in flight', async () => {
    const f = fixture();
    try {
      await mutateOrganizerRuleWithImpact(f.db, f.db.prepare("UPDATE article_organizer_rule_values SET effective_year=2027,source_key='b' WHERE id=1"),
        { operation: 'update', before: { kind: 'value_id', id: 1 }, after: { kind: 'value_id', id: 1 } }, 'admin');
      expect(eventDetails(f.sql)[0]).toMatchObject({
        before: [{ effectiveYear: 2026, sourceKey: 'a' }], after: [{ effectiveYear: 2027, sourceKey: 'b' }],
      });
      const first = await readOrganizerRuleImpactPage(f.db, 2);
      expect(first.kind).toBe('series');
      expect(first.seriesIds).toEqual([1, 2]);
      expect(first.next.seriesCursor).toBe(2);
      await f.db.batch(prepareOrganizerRuleImpactProgress(f.db, first, 'run-1'));
      const stale = await readOrganizerRuleImpactPage(f.db, 2);
      await mutateOrganizerRuleWithImpact(f.db, f.db.prepare('UPDATE article_organizer_rule_catalog SET is_enabled=0 WHERE id=3'),
        { operation: 'update', before: { kind: 'catalog_id', id: 3 }, after: { kind: 'catalog_id', id: 3 } }, 'admin');
      await expect(f.db.batch(prepareOrganizerRuleImpactProgress(f.db, stale, 'stale'))).rejects.toThrow();
      const pages = await drain(f.db, 2);
      const ids = pages.flatMap(p => p.seriesIds);
      // A category page intentionally includes other years and sources.
      expect(ids).toEqual([3, 4, 7, 8, 6, 9]);
      expect(await f.db.prepare('SELECT ' + organizerRuleImpactReadySql() + ' AS ready').first()).toMatchObject({ ready: 1 });
      expect(await readOrganizerRuleImpactPage(f.db, 2)).toMatchObject({ kind: 'idle' });
      const reads = f.queries.filter(q => /SELECT id,series_key AS seriesKey/u.test(q));
      expect(reads.length).toBeGreaterThan(2);
      expect(reads.every(q => /WHERE id>\? ORDER BY id LIMIT \?/u.test(q))).toBe(true);
      expect(f.queries.filter(q => /FROM audit_logs WHERE id>\?/u.test(q)).every(q => /LIMIT 64/u.test(q))).toBe(true);
    } finally { f.close(); }
  });

  it('captures catalog category changes and deletion, including dependent composite categories', async () => {
    const f = fixture();
    try {
      await mutateOrganizerRuleWithImpact(f.db, f.db.prepare("UPDATE article_organizer_rule_catalog SET category_key='五行' WHERE id=1"),
        { operation: 'update', before: { kind: 'catalog_key', ruleKey: 'zodiac' }, after: { kind: 'catalog_id', id: 1 } }, 'admin');
      expect(eventDetails(f.sql)[0]).toMatchObject({ before: [{ categoryKey: '生肖' }], after: [{ categoryKey: '五行' }] });
      expect((await drain(f.db)).flatMap(p => p.seriesKeys).sort())
        .toEqual(['element', 'front', 'goat', 'horse', 'legacy', 'other-source', 'unknown']);
      await mutateOrganizerRuleWithImpact(f.db, f.db.prepare('DELETE FROM article_organizer_rule_values WHERE id=2'),
        { operation: 'delete', before: { kind: 'value_id', id: 2 } }, 'admin');
      expect(eventDetails(f.sql)[1]).toMatchObject({ before: [{ categoryKey: '尾数', effectiveYear: 2027 }], after: [] });
      expect((await drain(f.db)).flatMap(p => p.seriesKeys).sort()).toEqual(['late', 'segment']);
    } finally { f.close(); }
  });

  it('captures inserted values, skips conditional no-ops, and rolls back a missing post-write scope', async () => {
    const f = fixture();
    try {
      await mutateOrganizerRuleWithImpact(f.db, f.db.prepare("INSERT INTO article_organizer_rule_values VALUES(3,2,2027,1,3,NULL,NULL,NULL,1,'金','fixture')"),
        { operation: 'create', after: { kind: 'value_match', ruleId: 2, year: 2027, number: 1, value: '金', issueFrom: 1, issueTo: 3 } }, 'admin');
      expect(eventDetails(f.sql)[0]).toMatchObject({ after: [{ categoryKey: '五行', effectiveYear: 2027, effectiveIssueFrom: 1, effectiveIssueTo: 3 }] });
      const beforeNoop = await readOrganizerRuleImpactGate(f.db);
      await mutateOrganizerRuleWithImpact(f.db, f.db.prepare("UPDATE article_organizer_rule_values SET value='木' WHERE id=999"),
        { operation: 'update', before: { kind: 'value_id', id: 999 }, after: { kind: 'value_id', id: 999 } }, 'admin');
      expect(eventDetails(f.sql)).toHaveLength(1);
      expect(await readOrganizerRuleImpactGate(f.db)).toEqual(beforeNoop);
      expect(f.sql.prepare("SELECT count(*) AS n FROM audit_logs WHERE action='article_organizer_rule_ignored'").get()).toMatchObject({ n: 1 });
      const gate = await readOrganizerRuleImpactGate(f.db);
      await expect(mutateOrganizerRuleWithImpact(f.db, f.db.prepare("UPDATE article_organizer_rule_values SET value='木' WHERE id=3"),
        { operation: 'update', before: { kind: 'value_id', id: 3 }, after: { kind: 'value_id', id: 999 } }, 'admin')).rejects.toThrow();
      expect(f.sql.prepare('SELECT value FROM article_organizer_rule_values WHERE id=3').get()).toMatchObject({ value: '金' });
      expect(await readOrganizerRuleImpactGate(f.db)).toEqual(gate);
      expect((await drain(f.db)).flatMap(p => p.seriesKeys)).toEqual(['element']);
    } finally { f.close(); }
  });

  it('keeps unknown identities in the bounded scan and resumes across empty matches', async () => {
    const f = fixture();
    try {
      f.sql.exec("INSERT INTO article_organizer_records VALUES(8,8,NULL,2,'2','马','一肖'),(7,7,2027,2,'2027-2','马','一肖')");
      f.sql.exec(`WITH RECURSIVE n(i) AS (SELECT 10 UNION ALL SELECT i+1 FROM n WHERE i<650)
        INSERT INTO article_organizer_series SELECT i,'unrelated-'||i,1,'尾数','尾数' FROM n;
        INSERT INTO article_organizer_series VALUES(700,'far',1,'生肖','一肖');`);
      await mutateOrganizerRuleWithImpact(f.db, f.db.prepare("UPDATE article_organizer_rule_values SET value='羊' WHERE id=1"),
        { operation: 'update', before: { kind: 'value_id', id: 1 }, after: { kind: 'value_id', id: 1 } }, 'admin');
      const pages = await drain(f.db, 1);
      expect(pages.flatMap(p => p.seriesKeys).sort()).toEqual(['far', 'front', 'goat', 'horse', 'legacy', 'other-source', 'unknown']);
      expect(pages.some(p => p.kind === 'series' && p.seriesIds.length === 0 && p.next.seriesCursor > 0)).toBe(true);
      expect(pages.filter(p => p.kind === 'series').length).toBeLessThan(12);
      await expect(readOrganizerRuleImpactPage(f.db, 0)).rejects.toThrow();
      await expect(readOrganizerRuleImpactPage(f.db, 51)).rejects.toThrow();
    } finally { f.close(); }
  });

  it('bounds legacy audit discovery and skips only explicitly acknowledged events', async () => {
    const f = fixture();
    try {
      f.sql.exec("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<150) INSERT INTO audit_logs(action,actor,created_at) SELECT 'other','test','t' FROM n");
      const old = f.sql.prepare("INSERT INTO audit_logs(action,actor,detail_json,created_at) VALUES('article_organizer_rule_impact','admin',?,'t')")
        .run(JSON.stringify({ before: [], after: [{ scopeType: 'catalog', categoryKey: '五行' }] }));
      f.sql.prepare("INSERT INTO audit_logs(action,actor,target_id,created_at) VALUES('article_organizer_rule_impact_ack','organizer',?,'t')")
        .run(String(old.lastInsertRowid));
      await mutateOrganizerRuleWithImpact(f.db, f.db.prepare('UPDATE article_organizer_rule_catalog SET is_enabled=0 WHERE id=3'),
        { operation: 'update', before: { kind: 'catalog_id', id: 3 }, after: { kind: 'catalog_id', id: 3 } }, 'admin');
      expect(await readOrganizerRuleImpactGate(f.db)).toMatchObject({ baselineRequired: 1 });
      const pages = await drain(f.db, 2);
      expect(pages.filter(p => p.kind === 'scan').length).toBeGreaterThanOrEqual(3);
      expect(pages.flatMap(p => p.seriesKeys).sort()).toEqual(['late', 'segment']);
      expect(await readOrganizerRuleImpactGate(f.db)).toMatchObject({ baselineRequired: 0 });
      expect(f.queries.filter(q => /FROM audit_logs WHERE id>\?/u.test(q)).every(q => /LIMIT 64/u.test(q))).toBe(true);
    } finally { f.close(); }
  });

  it('conservatively includes all series for an unrecognized legacy category', async () => {
    const f = fixture();
    try {
      f.sql.exec("UPDATE article_organizer_rule_catalog SET category_key='号码段' WHERE id=3");
      await mutateOrganizerRuleWithImpact(f.db, f.db.prepare('UPDATE article_organizer_rule_catalog SET is_enabled=0 WHERE id=3'),
        { operation: 'update', before: { kind: 'catalog_id', id: 3 }, after: { kind: 'catalog_id', id: 3 } }, 'admin');
      expect((await drain(f.db)).flatMap(p => p.seriesIds)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    } finally { f.close(); }
  });

  it('fences stale result writes and defers proof invalidation to the selected page', async () => {
    const f = fixture();
    try {
      f.sql.exec("CREATE TABLE proofs(series_id INTEGER PRIMARY KEY,valid INTEGER); INSERT INTO proofs VALUES(1,1),(2,1),(4,1),(6,1)");
      await mutateOrganizerRuleWithImpact(f.db, f.db.prepare('UPDATE article_organizer_rule_catalog SET is_enabled=0 WHERE id=1'),
        { operation: 'update', before: { kind: 'catalog_id', id: 1 }, after: { kind: 'catalog_id', id: 1 } }, 'admin');
      expect(f.sql.prepare('SELECT valid FROM proofs ORDER BY series_id').all().map(r => r.valid)).toEqual([1, 1, 1, 1]);
      const page = await readOrganizerRuleImpactPage(f.db, 2);
      const resultWrite = f.db.prepare('UPDATE proofs SET valid=0 WHERE series_id IN (?,?)').bind(1, 2);
      await mutateOrganizerRuleWithImpact(f.db, f.db.prepare("UPDATE article_organizer_rule_values SET value='羊' WHERE id=1"),
        { operation: 'update', before: { kind: 'value_id', id: 1 }, after: { kind: 'value_id', id: 1 } }, 'admin');
      await expect(f.db.batch([prepareOrganizerRuleImpactFence(f.db, page.state, 'stale'), resultWrite,
        ...prepareOrganizerRuleImpactProgress(f.db, page, 'stale')])).rejects.toThrow();
      expect(f.sql.prepare('SELECT valid FROM proofs ORDER BY series_id').all().map(r => r.valid)).toEqual([1, 1, 1, 1]);
      const fresh = await readOrganizerRuleImpactPage(f.db, 2);
      expect(fresh.seriesIds).toEqual([1, 2]);
      // The fixture models the worker's atomic result-write + progress batch.
      await f.db.batch([prepareOrganizerRuleImpactFence(f.db, fresh.state, 'fresh'), resultWrite,
        ...prepareOrganizerRuleImpactProgress(f.db, fresh, 'fresh')]);
      expect(f.sql.prepare('SELECT valid FROM proofs ORDER BY series_id').all().map(r => r.valid)).toEqual([0, 0, 1, 1]);
      expect((await drain(f.db)).flatMap(p => p.seriesKeys)).toContain('front');
    } finally { f.close(); }
  });

  it('withdraws actual draw proofs only when the bounded organizer worker processes the affected series', async () => {
    const platform = await getPlatformProxy<Env>({ configPath: fileURLToPath(new URL('../wrangler.admin-local.toml', import.meta.url)), persist: false, remoteBindings: false });
    const env = { ...platform.env, CURRENT_ISSUE_API_URL: 'http://127.0.0.1:1/unavailable' };
    const db = env.DB;
    try {
      const dir = new URL('../migrations/', import.meta.url);
      for (const name of readdirSync(dir).filter(n => n.endsWith('.sql')).sort()) {
        await db.batch(unstable_splitSqlQuery(readFileSync(new URL(name, dir), 'utf8')).map(sql => db.prepare(sql)));
      }
      const now = new Date().toISOString();
      const source = await db.prepare("INSERT INTO sources(source_key,name,base_url,lottery_id,license_status,access_status,is_enabled,created_at,updated_at) VALUES('impact-fixture','fixture','https://example.test','new_macau_mark_six','approved','allowed',1,?,?) RETURNING id")
        .bind(now, now).first<{ id: number }>();
      const column = await db.prepare("INSERT INTO source_columns(source_id,column_key,name,list_url,rules_json,schedule_json,is_enabled,created_at,updated_at) VALUES(?,'impact','fixture','https://example.test','{}','{}',1,?,?) RETURNING id")
        .bind(source!.id, now, now).first<{ id: number }>();
      await db.prepare("INSERT INTO collection_issue_state(lottery_id,issue_no,issue_epoch,latest_draw_issue,open_time,effective_at,observed_at,source,source_payload_hash,status,updated_at) VALUES('new_macau_mark_six',356,1,355,?,?,?,'fixture','fixture','confirmed',?)")
        .bind('2026-12-27T13:32:32.000Z', now, now, now).run();
      await db.prepare("INSERT INTO archives(archive_date,lottery_id,updated_at) VALUES('2026-12-22','new_macau_mark_six',?)").bind(now).run();
      for (const [issue, title, pick] of [[356, '大小单双', '大单'], [355, '尾数', '3尾']] as const) {
        const body = issue + '期 ' + title + '：【' + pick + '】开 ??';
        await db.prepare("INSERT INTO articles(lottery_id,source_id,source_column_id,archive_date,issue_no,source_article_id,title,body_html,body_text,source_url,collected_at,updated_at,content_hash,review_status,is_prediction,is_deleted) VALUES('new_macau_mark_six',?,?, '2026-12-22',?,?,?,?,?,'https://example.test',?,?,?,'approved',1,0)")
          .bind(source!.id, column!.id, issue, title, issue + '期：' + title, body, body, now, now, title).run();
      }
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline fixture')));
      const rebuilt = await organizeArticles(env, 'reprocess');
      expect(rebuilt, JSON.stringify(rebuilt)).toMatchObject({ completed: true });
      const records = await db.prepare('SELECT r.id,s.gameplay FROM article_organizer_records r JOIN article_organizer_series s ON s.id=r.series_id ORDER BY r.id')
        .all<{ id: number; gameplay: string }>();
      expect(records.results.map(r => r.gameplay).sort()).toEqual(['大小单双', '尾数'].sort());
      await db.prepare("UPDATE article_organizer_records SET verification_status='verified_hit',verified_hit_count=1").run();
      await db.prepare("INSERT INTO article_organizer_draw_pre_evidence(record_id,issue_year,issue_no,source_kind,source_id,captured_at,draw_id,draw_date,draw_updated_at,record_updated_at,series_updated_at,verification_status,hit_count,valid) SELECT r.id,2026,r.issue_no,'snapshot',r.id,?,r.id,'2026-12-22','old',r.updated_at,s.updated_at,'verified_hit',1,1 FROM article_organizer_records r JOIN article_organizer_series s ON s.id=r.series_id")
        .bind(now).run();
      await db.prepare("INSERT INTO article_organizer_draw_checks(record_id,lottery_id,issue_year,issue_no,draw_scope,check_status,hit_count,expected_hit_count,collection_timing,source_unverified,record_updated_at,series_updated_at,draw_updated_at,checked_at,evidence_valid) SELECT r.id,'new_macau_mark_six',2026,r.issue_no,'seventh','provisional_hit',1,1,'post_draw',1,r.updated_at,s.updated_at,'old',?,1 FROM article_organizer_records r JOIN article_organizer_series s ON s.id=r.series_id")
        .bind(now).run();
      await db.prepare("INSERT INTO issues(lottery_id,issue_no,issue_year,created_at,updated_at) VALUES('new_macau_mark_six',355,2026,?,?),('new_macau_mark_six',356,2026,?,?)")
        .bind(now, now, now, now).run();
      await db.prepare("INSERT INTO draw_recheck_checkpoints(issue_id,draw_updated_at,corroboration_count,checked_at) SELECT id,'old',1,? FROM issues")
        .bind(now).run();
      const rule = await db.prepare("SELECT id FROM article_organizer_rule_catalog WHERE rule_key='builtin.大小'").first<{ id: number }>();
      await db.prepare("UPDATE article_organizer_rule_catalog SET is_enabled=1,verification_status='verified' WHERE id=?").bind(rule!.id).run();
      await setOrganizerRuleCatalogEnabled(env, rule!.id, false);
      expect((await db.prepare('SELECT valid FROM article_organizer_draw_pre_evidence ORDER BY record_id').all<{ valid: number }>()).results.map(r => r.valid)).toEqual([1, 1]);
      for (let i = 0; i < 20 && !(await db.prepare('SELECT ' + organizerRuleImpactReadySql() + ' AS ready').first<{ ready: number }>())?.ready; i++) {
        expect(await organizeArticles(env, 'rule_impact')).toMatchObject({ completed: true });
      }
      expect(await db.prepare('SELECT ' + organizerRuleImpactReadySql() + ' AS ready').first()).toMatchObject({ ready: 1 });
      const proofs = await db.prepare('SELECT s.gameplay,p.valid,c.evidence_valid FROM article_organizer_draw_pre_evidence p JOIN article_organizer_records r ON r.id=p.record_id JOIN article_organizer_series s ON s.id=r.series_id JOIN article_organizer_draw_checks c ON c.record_id=r.id')
        .all<{ gameplay: string; valid: number; evidence_valid: number }>();
      expect(proofs.results.find(r => r.gameplay === '大小单双')).toMatchObject({ valid: 0, evidence_valid: 0 });
      expect(proofs.results.find(r => r.gameplay === '尾数')).toMatchObject({ valid: 1, evidence_valid: 1 });
      const statuses = await db.prepare('SELECT s.gameplay,r.verification_status FROM article_organizer_records r JOIN article_organizer_series s ON s.id=r.series_id').all();
      expect(statuses.results).toEqual(expect.arrayContaining([
        { gameplay: '大小单双', verification_status: 'not_applicable' }, { gameplay: '尾数', verification_status: 'verified_hit' },
      ]));
      expect(await db.prepare("SELECT count(*) AS n FROM audit_logs WHERE action='article_organizer_rule_previous_draw'").first()).toMatchObject({ n: 1 });
      const checkpoints = await db.prepare('SELECT i.issue_no,c.draw_updated_at FROM issues i JOIN draw_recheck_checkpoints c ON c.issue_id=i.id ORDER BY i.issue_no').all();
      expect(checkpoints.results).toMatchObject([{ issue_no: 355, draw_updated_at: 'old' }, { issue_no: 356, draw_updated_at: 'organizer_invalidated' }]);
    } finally { vi.unstubAllGlobals(); await platform.dispose(); }
  }, 30_000);
});
