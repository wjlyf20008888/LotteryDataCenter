import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { afterEach, describe, expect, it } from 'vitest';
import type { Env } from '../src/domain';
import { reviewLegacyOrganizerRules } from '../src/organizer-legacy-rule-review';

const databases: DatabaseSync[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

const schema = `
    CREATE TABLE articles(id INTEGER PRIMARY KEY,source_id INTEGER,source_column_id INTEGER,category_id INTEGER,issue_no INTEGER,
      is_prediction INTEGER,is_deleted INTEGER,content_hash TEXT,updated_at TEXT);
    CREATE TABLE article_organizer_series(id INTEGER PRIMARY KEY,source_id INTEGER,column_id INTEGER,
      series_key TEXT,raw_title TEXT,normalized_title TEXT,gameplay TEXT,sub_play TEXT,direction TEXT,
      recognition_status TEXT,reason TEXT,current_article_id INTEGER,first_issue INTEGER,last_issue INTEGER,
      window_span INTEGER,real_count INTEGER,gap_count INTEGER,is_ready INTEGER,frequency_json TEXT,
      raw_article_deleted INTEGER,updated_at TEXT);
    CREATE TABLE article_organizer_records(id INTEGER PRIMARY KEY,series_id INTEGER,issue_no INTEGER,
      issue_key TEXT,issue_epoch INTEGER,issue_year INTEGER,article_id INTEGER,mark TEXT,missing_kind TEXT,
      numbers_json TEXT,pick_text TEXT,source_label TEXT,verification_status TEXT,verified_hit_count INTEGER,
      evidence_json TEXT,updated_at TEXT);
    CREATE TABLE article_organizer_frequency(series_id INTEGER,number INTEGER,count INTEGER);
    CREATE TABLE audit_logs(id INTEGER PRIMARY KEY,action TEXT NOT NULL,actor TEXT NOT NULL,
      target_type TEXT,target_id TEXT,detail_json TEXT,created_at TEXT);
  `;

function fixture(withClosure = true) {
  const db = new DatabaseSync(':memory:');
  databases.push(db);
  db.exec(schema);
  if (withClosure) db.exec(`CREATE TABLE article_organizer_closure_operations(target_id INTEGER,duplicate_id INTEGER,state TEXT);
    CREATE VIEW article_organizer_closure_hidden_series AS SELECT duplicate_id FROM article_organizer_closure_operations
      WHERE state IN ('active','stale');`);
  const add = (id: number, gameplay = '前后肖', pick = '前肖+鼠牛', label = '前后肖') => {
    const reason = gameplay === '前后肖' ? '前后肖规则未核验'
      : gameplay === '号码段' ? '号码段映射规则未核验' : '生肖与号码组合规则未核验';
    db.prepare('INSERT INTO articles VALUES(?,1,2,NULL,10,1,0,?,?)').run(id, `hash-${id}`, 'v1');
    db.prepare(`INSERT INTO article_organizer_series VALUES(?,1,2,?, '标题','标题',?,'子类','正选',
      'pending_review',?,?,1,10,10,1,9,0,'[]',0,'v1')`).run(id, `key-${id}`, gameplay, reason, id);
    db.prepare(`INSERT INTO article_organizer_records VALUES(?,?,10,'2026-10',NULL,2026,?,'prediction',NULL,
      '[]',?,?,'unverified',NULL,'{}','v1')`).run(id, id, id, pick, label);
  };
  let beforeBatch: (() => void) | undefined;
  class Statement {
    constructor(readonly sql: string, readonly args: SQLInputValue[] = []) {}
    bind(...args: SQLInputValue[]) { return new Statement(this.sql, args); }
    execute() {
      const stmt = db.prepare(this.sql);
      if (stmt.columns().length) return { success: true, results: stmt.all(...this.args), meta: { changes: 0 } };
      const meta = stmt.run(...this.args);
      return { success: true, results: [], meta: { changes: Number(meta.changes) } };
    }
    async all() { return this.execute(); }
    async first() { return this.execute().results[0] ?? null; }
  }
  const DB = { prepare: (sql: string) => new Statement(sql), async batch(statements: Statement[]) {
    const hook = beforeBatch; beforeBatch = undefined; hook?.();
    db.exec('BEGIN IMMEDIATE');
    try { const results = statements.map(s => s.execute()); db.exec('COMMIT'); return results; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  } } as unknown as Env['DB'];
  const rows = (sql: string) => db.prepare(sql).all();
  return { db, env: { DB }, add, rows, beforeBatch: (fn: () => void) => { beforeBatch = fn; } };
}

describe('legacy organizer rule review', () => {
  it('commits the CAS and audit together in local D1', async () => {
    const mf = new Miniflare(convertV4MiniflareOptions({ modules: true,
      script: 'export default {fetch(){return new Response("local")}}', d1Databases: { DB: 'legacy-review-test' } }));
    try {
      const DB = await mf.getD1Database('DB');
      const statements = schema.split(';').map(sql => sql.trim()).filter(Boolean).map(sql => DB.prepare(sql));
      await DB.batch(statements);
      await DB.batch([
        DB.prepare("INSERT INTO articles VALUES(1,1,2,NULL,10,1,0,'hash','v1')"),
        DB.prepare(`INSERT INTO article_organizer_series VALUES(1,1,2,'key','标题','标题','号码段','子类','正选',
          'pending_review','号码段映射规则未核验',1,1,10,10,1,9,0,'[]',0,'v1')`),
        DB.prepare(`INSERT INTO article_organizer_records VALUES(1,1,10,'2026-10',NULL,2026,1,'prediction',NULL,
          '[]','01-10段','号码段','unverified',NULL,'{}','v1')`),
      ]);
      const env = { DB } as unknown as Pick<Env, 'DB'>;
      expect((await reviewLegacyOrganizerRules(env)).updated).toBe(1);
      expect((await reviewLegacyOrganizerRules(env)).updated).toBe(0);
      expect(await DB.prepare('SELECT target_id FROM audit_logs').all()).toMatchObject({ results: [{ target_id: '1' }] });
    } finally { await mf.dispose(); }
  }, 30_000);

  it('corrects only identified series, preserves history, and does not audit twice', async () => {
    const f = fixture();
    f.add(1); f.add(2, '号码段', '01-10段', '号码段'); f.add(3, '生肖号码组合', '鼠+01,13', '生肖号码组合');
    const records = f.rows('SELECT * FROM article_organizer_records ORDER BY id');
    expect(await reviewLegacyOrganizerRules(f.env, { actor: 'reviewer' })).toEqual({
      scanned: 3, updated: 3, skipped: 0, nextCursor: null, hasMore: false,
    });
    expect(f.rows('SELECT * FROM article_organizer_records ORDER BY id')).toEqual(records);
    expect(f.rows('SELECT recognition_status,is_ready,frequency_json FROM article_organizer_series'))
      .toEqual(Array(3).fill({ recognition_status: 'recognized', is_ready: 0, frequency_json: '[]' }));
    expect(f.rows('SELECT actor,target_id FROM audit_logs ORDER BY id'))
      .toEqual([1, 2, 3].map(id => ({ actor: 'reviewer', target_id: String(id) })));
    expect((await reviewLegacyOrganizerRules(f.env)).updated).toBe(0);
    expect(f.rows('SELECT * FROM audit_logs')).toHaveLength(3);
  });

  it('pages over skipped evidence and rejects conflicts, nonempty numbers and frequency', async () => {
    const f = fixture(false);
    for (let id = 1; id <= 9; id++) f.add(id);
    f.db.exec(`UPDATE article_organizer_records SET pick_text='前肖+鼠?' WHERE id=1;
      UPDATE article_organizer_series SET direction='排除' WHERE id=2;
      UPDATE article_organizer_records SET numbers_json='[1]' WHERE id=3;
      UPDATE article_organizer_series SET frequency_json='[{"number":1,"count":1}]' WHERE id=4;
      INSERT INTO article_organizer_frequency VALUES(5,1,1);
      UPDATE article_organizer_series SET reason='同一期文章内容冲突' WHERE id=6;
      UPDATE article_organizer_series SET is_ready=1 WHERE id=7;
      UPDATE article_organizer_records SET mark='conflict' WHERE id=8;
      UPDATE articles SET is_deleted=1 WHERE id=9;`);
    const first = await reviewLegacyOrganizerRules(f.env, { limit: 3 });
    expect(first).toEqual({ scanned: 3, updated: 0, skipped: 3, nextCursor: 3, hasMore: true });
    const second = await reviewLegacyOrganizerRules(f.env, { afterSeriesId: first.nextCursor!, limit: 3 });
    expect(second).toEqual({ scanned: 3, updated: 0, skipped: 3, nextCursor: 8, hasMore: true });
    const last = await reviewLegacyOrganizerRules(f.env, { afterSeriesId: second.nextCursor!, limit: 3 });
    expect(last).toEqual({ scanned: 1, updated: 0, skipped: 1, nextCursor: null, hasMore: false });
    expect(f.rows('SELECT * FROM audit_logs')).toHaveLength(0);
  });

  it('rechecks record, article, series and frequency changes before writing', async () => {
    const f = fixture();
    for (let id = 1; id <= 5; id++) f.add(id);
    f.beforeBatch(() => f.db.exec(`UPDATE article_organizer_records SET pick_text='后肖+鼠牛' WHERE id=1;
      UPDATE articles SET source_column_id=99 WHERE id=2;
      UPDATE article_organizer_series SET updated_at='v2' WHERE id=3;
      INSERT INTO article_organizer_frequency VALUES(4,1,1);`));
    expect(await reviewLegacyOrganizerRules(f.env)).toEqual({
      scanned: 5, updated: 1, skipped: 4, nextCursor: null, hasMore: false,
    });
    expect(f.rows('SELECT target_id FROM audit_logs')).toEqual([{ target_id: '5' }]);
  });

  it('keeps labels with malformed or ambiguous values pending', async () => {
    const f = fixture();
    f.add(1, '前后肖', '鼠牛', '前后肖');
    f.add(2, '号码段', '随意文字', '号码段');
    f.add(3, '号码段', '99-01段', '号码段');
    f.add(4, '生肖号码组合', '鼠+01,01', '生肖号码组合');
    f.add(5, '号码段', '01-10段', '号码段');
    f.db.exec("UPDATE article_organizer_records SET verification_status='conflict' WHERE id=5");
    expect(await reviewLegacyOrganizerRules(f.env)).toEqual({
      scanned: 5, updated: 0, skipped: 5, nextCursor: null, hasMore: false,
    });
    expect(f.rows('SELECT * FROM audit_logs')).toHaveLength(0);
  });

  it('protects hidden series and open closure operations, including a concurrent merge', async () => {
    const f = fixture();
    for (let id = 1; id <= 4; id++) f.add(id);
    f.db.exec(`INSERT INTO article_organizer_closure_operations VALUES(9,1,'active'),(2,8,'stale');`);
    f.beforeBatch(() => f.db.exec(`INSERT INTO article_organizer_closure_operations VALUES(3,7,'preparing');`));
    expect(await reviewLegacyOrganizerRules(f.env)).toEqual({
      scanned: 3, updated: 1, skipped: 2, nextCursor: null, hasMore: false,
    });
    expect(f.rows('SELECT target_id FROM audit_logs')).toEqual([{ target_id: '4' }]);
  });

  it('rolls back status changes when the audit fails', async () => {
    const f = fixture(); f.add(1); f.add(2);
    f.db.exec(`CREATE TRIGGER fail_audit BEFORE INSERT ON audit_logs BEGIN SELECT RAISE(ABORT,'audit failed'); END;`);
    await expect(reviewLegacyOrganizerRules(f.env)).rejects.toThrow('audit failed');
    expect(f.rows("SELECT id FROM article_organizer_series WHERE recognition_status='pending_review'"))
      .toEqual([{ id: 1 }, { id: 2 }]);
    expect(f.rows('SELECT * FROM audit_logs')).toHaveLength(0);
  });

  it('rejects invalid options and caps page size', async () => {
    const f = fixture();
    await expect(reviewLegacyOrganizerRules(f.env, { afterSeriesId: -1 })).rejects.toThrow(RangeError);
    await expect(reviewLegacyOrganizerRules(f.env, { limit: 0 })).rejects.toThrow(RangeError);
    await expect(reviewLegacyOrganizerRules(f.env, { actor: ' ' })).rejects.toThrow(RangeError);
    expect(await reviewLegacyOrganizerRules(f.env, { limit: 999 })).toEqual({
      scanned: 0, updated: 0, skipped: 0, nextCursor: null, hasMore: false,
    });
    for (let id = 1; id <= 201; id++) f.add(id);
    expect(await reviewLegacyOrganizerRules(f.env, { limit: 999 })).toEqual({
      scanned: 200, updated: 200, skipped: 0, nextCursor: 200, hasMore: true,
    });
    expect(await reviewLegacyOrganizerRules(f.env, { afterSeriesId: 200 })).toEqual({
      scanned: 1, updated: 1, skipped: 0, nextCursor: null, hasMore: false,
    });
  });
});
