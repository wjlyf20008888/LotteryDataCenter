import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { organizeArticles } from '../src/article-organizer';

type Query = { sql: string; params: SQLInputValue[] };

// Use the production migrations and entry point so the plan check follows the
// actual D1 statement and bindings, including changes to the payload format.
function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  const directory = new URL('../migrations/', import.meta.url);
  for (const name of readdirSync(directory).filter(n => n.endsWith('.sql')).sort())
    sqlite.exec(readFileSync(new URL(name, directory), 'utf8'));
  const now = '2026-12-28T12:00:00.000Z';
  sqlite.prepare(`INSERT INTO sources(id,source_key,name,base_url,lottery_id,license_status,access_status,is_enabled,created_at,updated_at)
    VALUES(1,'plan-fixture','fixture','https://fixture.invalid','new_macau_mark_six','approved','allowed',1,?,?)`).run(now, now);
  sqlite.prepare(`INSERT INTO source_columns(id,source_id,column_key,name,list_url,rules_json,schedule_json,is_enabled,created_at,updated_at)
    VALUES(1,1,'plan-fixture','fixture','https://fixture.invalid','{}','{}',1,?,?)`).run(now, now);
  sqlite.prepare(`INSERT INTO collection_issue_state(lottery_id,issue_no,issue_epoch,latest_draw_issue,open_time,effective_at,observed_at,source,source_payload_hash,status,updated_at)
    VALUES('new_macau_mark_six',362,13,361,'2026-12-28 21:30:00',?,?,'https://macaumarksix.com/api/macaujc2.com','fixture','confirmed',?)`).run(now, now, now);
  sqlite.prepare("INSERT INTO archives(archive_date,lottery_id,updated_at) VALUES('2026-12-28','new_macau_mark_six',?)").run(now);
  const article = sqlite.prepare(`INSERT INTO articles(lottery_id,source_id,source_column_id,archive_date,issue_no,source_article_id,
    title,body_html,body_text,source_url,collected_at,updated_at,content_hash,review_status,is_prediction,is_deleted)
    VALUES('new_macau_mark_six',1,1,'2026-12-28',362,?,?, '',?,'https://fixture.invalid',?,?,?,'approved',1,0) RETURNING id`);
  const names = ['甲系列', '乙系列'];
  const ids = names.map(name => Number(article.get(name, '362期：' + name,
    '362期 ' + name + '：【3尾】开 ??\n361期 ' + name + '：【4尾】开 04 准', now, now, name + '-v1')!.id));
  const queries: Query[] = [];
  function execute(sql: string, params: SQLInputValue[]) {
    queries.push({ sql, params });
    const before = Number(sqlite.prepare('SELECT total_changes() n').get()!.n);
    const results = sqlite.prepare(sql).all(...params);
    const changes = Number(sqlite.prepare('SELECT total_changes() n').get()!.n) - before;
    return { success: true, results, meta: { changes, rows_read: 0, rows_written: changes, duration: 0 } };
  }
  class Statement {
    constructor(readonly sql: string, readonly params: SQLInputValue[] = []) {}
    bind(...params: SQLInputValue[]) { return new Statement(this.sql, params); }
    async all() { return execute(this.sql, this.params); }
    async run() { return execute(this.sql, this.params); }
    async first() { return execute(this.sql, this.params).results[0] ?? null; }
    async raw() { return execute(this.sql, this.params).results.map(Object.values); }
  }
  const db = { prepare: (sql: string) => new Statement(sql), async batch(statements: Statement[]) {
    sqlite.exec('SAVEPOINT batch');
    try {
      const results = statements.map(s => execute(s.sql, s.params));
      sqlite.exec('RELEASE batch');
      return results;
    } catch (error) { sqlite.exec('ROLLBACK TO batch; RELEASE batch'); throw error; }
  } } as unknown as D1Database;
  return { sqlite, env: { DB: db }, queries, ids, names };
}

afterEach(() => vi.unstubAllGlobals());

describe('organizer series bulk update plan', () => {
  it('updates selected series by primary key without scanning unrelated series', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    const f = fixture();
    try {
      const initial = await organizeArticles(f.env, 'manual');
      expect(initial.completed, initial.error).toBe(true);
      const selected = f.sqlite.prepare('SELECT id,raw_title FROM article_organizer_series ORDER BY id').all();
      expect(selected).toHaveLength(2);
      f.queries.length = 0;
      const change = f.sqlite.prepare('UPDATE articles SET body_text=?,content_hash=? WHERE id=?');
      for (let i = 0; i < f.ids.length; i++) {
        const name = f.names[i];
        change.run('362期 ' + name + '：【5尾】开 ??\n361期 ' + name + '：【6尾】开 06 准', name + '-v2', f.ids[i]);
      }
      const updated = await organizeArticles(f.env, 'manual');
      expect(updated.completed, updated.error).toBe(true);
      const writes = f.queries.filter(q => /^\s*UPDATE\s+article_organizer_series\s+AS\s+s\s+SET\b/iu.test(q.sql)
        && /\braw_title\s*=/iu.test(q.sql));
      expect(writes.length).toBeGreaterThan(0);

      // Add unrelated rows after the real update, so the same SQL is planned
      // against a large table without making organizer discovery part of this test.
      const insert = f.sqlite.prepare(`INSERT INTO article_organizer_series(source_id,column_id,series_key,raw_title,normalized_title,gameplay,sub_play,direction,updated_at)
        VALUES(1,1,?,?,?,'尾数','尾数','正选','untouched')`);
      f.sqlite.exec('BEGIN');
      for (let i = 0; i < 6000; i++) insert.run('unrelated-' + i, 'untouched-' + i, 'untouched-' + i);
      f.sqlite.exec('COMMIT');
      const before = f.sqlite.prepare("SELECT count(*) n FROM article_organizer_series WHERE updated_at='untouched'").get();
      expect(before).toMatchObject({ n: 6000 });
      const expectedTitles = f.sqlite.prepare('SELECT id,raw_title FROM article_organizer_series WHERE id IN (?,?) ORDER BY id')
        .all(Number(selected[0].id), Number(selected[1].id));
      f.sqlite.prepare("UPDATE article_organizer_series SET raw_title='before replay' WHERE id IN (?,?)")
        .run(Number(selected[0].id), Number(selected[1].id));
      for (const { sql, params } of writes) {
        const plan = f.sqlite.prepare('EXPLAIN QUERY PLAN ' + sql).all(...params).map(row => String(row.detail));
        expect(plan.join('\n')).toMatch(/SEARCH s USING INTEGER PRIMARY KEY \(rowid=\?\)/iu);
        expect(plan.join('\n')).not.toMatch(/\bSCAN (?:TABLE )?s(?:\s|$)/iu);
        // A scalar lookup of the natural key for each JSON row can add
        // significant reads even if the outer UPDATE itself uses the rowid.
        expect(plan.join('\n')).not.toMatch(/\b(?:CORRELATED )?SCALAR SUBQUERY\b/iu);
        const result = f.sqlite.prepare(sql).run(...params);
        expect(Number(result.changes)).toBeGreaterThan(0);
      }
      expect(f.sqlite.prepare('SELECT id,raw_title FROM article_organizer_series WHERE id IN (?,?) ORDER BY id')
        .all(Number(selected[0].id), Number(selected[1].id))).toEqual(expectedTitles);
      expect(f.sqlite.prepare("SELECT count(*) n FROM article_organizer_series WHERE updated_at='untouched' AND raw_title LIKE 'untouched-%'").get())
        .toMatchObject({ n: 6000 });
      for (const row of selected) expect(f.sqlite.prepare('SELECT id FROM article_organizer_series WHERE id=?').get(row.id)).toBeTruthy();
    } finally { f.sqlite.close(); }
  }, 30_000);

  it('verifies the direct ID binding and detects a non-sargable target predicate', () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      sqlite.exec('CREATE TABLE article_organizer_series(id INTEGER PRIMARY KEY,raw_title TEXT,updated_at TEXT)');
      sqlite.exec(`WITH RECURSIVE n(id) AS (VALUES(1) UNION ALL SELECT id+1 FROM n WHERE id<6000)
        INSERT INTO article_organizer_series SELECT id,'old-'||id,'old' FROM n`);
      const payload = JSON.stringify([[2,'甲','new'],[5999,'乙','new'],[9000,'missing','new']]);
      const sql = `UPDATE article_organizer_series AS s SET raw_title=json_extract(j.value,'$[1]'),
        updated_at=json_extract(j.value,'$[2]') FROM json_each(?) AS j
        WHERE s.id=CAST(json_extract(j.value,'$[0]') AS INTEGER)`;
      const explain = (statement: string) => sqlite.prepare('EXPLAIN QUERY PLAN ' + statement)
        .all(payload).map(row => String(row.detail)).join('\n');
      expect(explain(sql)).toMatch(/SEARCH s USING INTEGER PRIMARY KEY \(rowid=\?\)/iu);
      expect(explain(sql)).not.toMatch(/\bSCAN (?:TABLE )?s(?:\s|$)/iu);
      const bad = sql.replace('s.id=CAST', '(s.id+0)=CAST');
      expect(explain(bad)).toMatch(/\bSCAN (?:TABLE )?s(?:\s|$)/iu);
      expect(Number(sqlite.prepare(sql).run(payload).changes)).toBe(2);
      expect(sqlite.prepare('SELECT id,raw_title,updated_at FROM article_organizer_series WHERE id IN (2,5999) ORDER BY id').all())
        .toEqual([{ id: 2, raw_title: '甲', updated_at: 'new' }, { id: 5999, raw_title: '乙', updated_at: 'new' }]);
      expect(sqlite.prepare("SELECT count(*) n FROM article_organizer_series WHERE updated_at='old'").get()).toMatchObject({ n: 5998 });
    } finally { sqlite.close(); }
  });
});
