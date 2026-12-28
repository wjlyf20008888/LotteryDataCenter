import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const directory = new URL('../migrations/', import.meta.url);
const files = readdirSync(directory).filter(f => /^\d{4}.*\.sql$/.test(f)).sort();
const next = '0037_draw_sequence_bounds.sql';
const sql = name => readFileSync(new URL(name, directory), 'utf8');
const dependencies = JSON.stringify([
  { issueId: 10, issueNo: 360 }, { issueId: 11, issueNo: 362 },
  { issueId: null, issueNo: 364 },
]);
const ids = db => db.prepare('SELECT record_id FROM draw_year_contexts ORDER BY record_id').all().map(r => r.record_id);
const bounds = db => db.prepare(`SELECT record_id,sequence_min_issue_no lo,sequence_max_issue_no hi
  FROM draw_year_contexts ORDER BY record_id`).all().map(r => [r.record_id,r.lo,r.hi]);
const changes = db => db.prepare('SELECT total_changes() n').get().n;

function fixture(apply = true) {
  const db = new DatabaseSync(':memory:');
  try {
    if (!files.includes('0036_draw_sequence_dependencies.sql') || !files.includes(next)) throw new Error('missing migration');
    for (const file of files.filter(f => Number(f.slice(0,4)) <= 36)) db.exec(sql(file));
    db.exec(`
      INSERT INTO sources(source_key,name,base_url,lottery_id,license_status,access_status,is_enabled,created_at,updated_at)
        VALUES('fixture','fixture','https://example.test','new_macau_mark_six','approved','allowed',1,'t','t');
      INSERT INTO source_columns(source_id,column_key,name,list_url,rules_json,schedule_json,is_enabled,created_at,updated_at)
        VALUES(1,'fixture','fixture','https://example.test','{}','{}',1,'t','t');
      INSERT INTO article_organizer_series(id,source_id,column_id,series_key,raw_title,normalized_title,gameplay,sub_play,direction,updated_at)
        VALUES(1,1,1,'fixture','test','test','game','game','正选','t');
      INSERT INTO issues(id,lottery_id,issue_year,issue_no,draw_date,numbers_json,status,created_at,updated_at)
        VALUES(10,'new_macau_mark_six',2025,360,'2025-12-01','[1,2,3,4,5,6,7]','confirmed','t','t'),
          (11,'new_macau_mark_six',2025,362,'2025-12-02','[1,2,3,4,5,6,8]','confirmed','t','t'),
          (12,'new_macau_mark_six',2025,365,'2025-12-03','[1,2,3,4,5,6,9]','confirmed','t','t');
      INSERT INTO draw_source_corroborations VALUES
        (10,'new_macau_mark_six',2025,360,'2025-12-01','[1,2,3,4,5,6,7]','https://example.test/a','public_corroboration','t');
    `);
    const record = db.prepare(`INSERT INTO article_organizer_records(id,series_id,issue_no,issue_key,mark,updated_at)
      VALUES(?,1,?,?,'observed','t')`);
    const context = db.prepare("INSERT INTO draw_year_contexts(record_id,issue_year,snapshot_ids,token) VALUES(?,2025,'[]','ready')");
    for (const [id,no] of [[1,360],[2,361],[3,365],[4,370]]) { record.run(id,no,String(no)); context.run(id); }
    const set = db.prepare('UPDATE draw_year_contexts SET sequence_dependencies=? WHERE record_id=?');
    set.run(dependencies,2);
    set.run('[{"issueId":12,"issueNo":365}]',3);
    set.run('[]',4);
    if (apply) db.exec(sql(next));
    return db;
  } catch (error) { db.close(); throw error; }
}

describe('0037 sequence bounds migration', () => {
  it('backfills bounds without changing business data or legacy JSON and removes the auxiliary table', () => {
    const db = fixture(false);
    try {
      const tables = ['issues','draw_source_corroborations','article_organizer_records','draw_year_contexts'];
      const before = tables.map(t => db.prepare(`SELECT * FROM ${t} ORDER BY 1`).all());
      db.exec(sql(next));
      expect(bounds(db)).toEqual([[1,null,null],[2,360,364],[3,365,365],[4,null,null]]);
      for (let i=0; i<3; i++) expect(db.prepare(`SELECT * FROM ${tables[i]} ORDER BY 1`).all()).toEqual(before[i]);
      expect(db.prepare(`SELECT record_id,issue_year,snapshot_ids,token,sequence_dependencies
        FROM draw_year_contexts ORDER BY record_id`).all()).toEqual(before[3]);
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name='draw_year_context_dependencies'").all()).toEqual([]);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally { db.close(); }
  });

  it.each([
    ["UPDATE issues SET numbers_json='[1,2,3,4,5,6,11]' WHERE id=10", [3,4]],
    ["DELETE FROM issues WHERE id=11", [1,3,4]],
    ["INSERT INTO issues(id,lottery_id,issue_year,issue_no,status,created_at,updated_at) VALUES(13,'new_macau_mark_six',2026,364,'pending','t','t')", [1,3,4]],
    ["UPDATE issues SET issue_no=369 WHERE id=11", [1,3,4]],
    ["UPDATE issues SET issue_no=361 WHERE id=12", [1,4]],
    ["INSERT INTO draw_source_corroborations VALUES(11,'new_macau_mark_six',2025,362,'2025-12-02','[1,2,3,4,5,6,8]','https://example.test/b','public_corroboration','t')", [1,3,4]],
    ["INSERT INTO draw_source_corroborations VALUES(10,'new_macau_mark_six',2025,360,'2025-12-01','[1,2,3,4,5,6,7]','https://example.test/b','public_corroboration','t')", [3,4]],
    ["UPDATE draw_source_corroborations SET reviewed_at='later' WHERE issue_id=10", [3,4]],
    ["DELETE FROM draw_source_corroborations WHERE issue_id=10", [3,4]],
    ["UPDATE draw_source_corroborations SET issue_id=12,issue_no=365 WHERE issue_id=10", [4]],
    ["UPDATE issues SET updated_at='later' WHERE id=12", [1,2,4]],
    ["UPDATE issues SET draw_date='2025-12-04' WHERE id=11", [1,3,4]],
  ])('invalidates inclusive ranges and legacy records for %s', (statement, expected) => {
    const db = fixture();
    try { db.exec(statement); expect(ids(db)).toEqual(expected); }
    finally { db.close(); }
  });

  it('invalidates gaps conservatively, including missing numbers and mismatched corroboration IDs', () => {
    const db = fixture();
    try {
      db.exec("INSERT INTO draw_source_corroborations VALUES(12,'new_macau_mark_six',2025,361,'2025-12-03','[1,2,3,4,5,6,9]','https://example.test/gap','public_corroboration','t')");
      expect(ids(db)).toEqual([1,4]); // 361 lies inside record 2, 365 belongs to record 3.
    } finally { db.close(); }
  });

  it('maintains bounds for old-worker inserts, updates, NULLs and invalid JSON', () => {
    const db = fixture();
    try {
      db.exec("INSERT INTO article_organizer_records(id,series_id,issue_no,issue_key,mark,updated_at) VALUES(5,1,371,'371','observed','t')");
      db.prepare("INSERT INTO draw_year_contexts(record_id,issue_year,snapshot_ids,token,sequence_dependencies) VALUES(5,2025,'[]','ready',?)").run(dependencies);
      expect(bounds(db).at(-1)).toEqual([5,360,364]);
      const set = db.prepare('UPDATE draw_year_contexts SET sequence_dependencies=? WHERE record_id=5');
      set.run('[{"issueId":12,"issueNo":365}]');
      expect(bounds(db).at(-1)).toEqual([5,365,365]);
      expect(() => set.run('[{"issueId":999,"issueNo":365}]')).toThrow('draw_sequence_dependency_not_found');
      expect(() => set.run('[null]')).toThrow();
      expect(bounds(db).at(-1)).toEqual([5,365,365]);
      set.run(null);
      expect(bounds(db).at(-1)).toEqual([5,null,null]);
    } finally { db.close(); }
  });

  it('preserves caches on no-op writes and rolls back invalidation with the source change', () => {
    const db = fixture();
    try {
      db.exec(`UPDATE issues SET numbers_json=numbers_json,updated_at=updated_at WHERE id=10;
        UPDATE draw_source_corroborations SET reviewed_at=reviewed_at WHERE issue_id=10;`);
      const start = changes(db);
      db.prepare('UPDATE draw_year_contexts SET sequence_dependencies=? WHERE record_id=2').run(dependencies);
      expect(changes(db)-start).toBe(1);
      expect(ids(db)).toEqual([1,2,3,4]);
      db.exec("BEGIN; UPDATE issues SET updated_at='later' WHERE id=10;");
      expect(ids(db)).toEqual([3,4]);
      db.exec('ROLLBACK');
      expect(ids(db)).toEqual([1,2,3,4]);
      expect(bounds(db)[1]).toEqual([2,360,364]);
    } finally { db.close(); }
  });

  it('uses a bounds index and rolls back the migration atomically', () => {
    const db = fixture(false);
    try {
      db.exec('BEGIN');
      db.exec(sql(next));
      const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT record_id FROM draw_year_contexts
        WHERE sequence_min_issue_no<=? AND sequence_max_issue_no>=?`).all(361,361).map(r => r.detail).join(' ');
      expect(plan).toContain('idx_draw_year_context_sequence_bounds');
      db.exec('ROLLBACK');
      expect(db.prepare('PRAGMA table_info(draw_year_contexts)').all().some(r => r.name==='sequence_min_issue_no')).toBe(false);
      expect(db.prepare('SELECT count(*) n FROM draw_year_context_dependencies').get().n).toBe(4);
      expect(ids(db)).toEqual([1,2,3,4]);
    } finally { db.close(); }
  });

  it('substantially reduces total_changes for 100 contexts with 77 dependencies each', () => {
    function measure(bounded) {
      const db = fixture(bounded);
      try {
        const issue = db.prepare(`INSERT INTO issues(id,lottery_id,issue_year,issue_no,status,created_at,updated_at)
          VALUES(?,'new_macau_mark_six',2026,?,'pending','t','t')`);
        const record = db.prepare(`INSERT INTO article_organizer_records(id,series_id,issue_no,issue_key,mark,updated_at)
          VALUES(?,1,?,?,'observed','t')`);
        const context = db.prepare("INSERT INTO draw_year_contexts(record_id,snapshot_ids,token) VALUES(?,'[]','checking')");
        const set = db.prepare("UPDATE draw_year_contexts SET sequence_dependencies=?,token='ready' WHERE record_id=?");
        const deps = [];
        for (let i=0;i<77;i++) { issue.run(1000+i,400+i); deps.push({issueId:1000+i,issueNo:400+i}); }
        for (let i=0;i<100;i++) { record.run(100+i,400+i,String(400+i)); context.run(100+i); }
        const start = changes(db);
        const payload = JSON.stringify(deps);
        for (let i=0;i<100;i++) set.run(payload,100+i);
        return changes(db)-start;
      } finally { db.close(); }
    }
    const oldWrites = measure(false), newWrites = measure(true);
    expect(oldWrites).toBe(7800);
    expect(newWrites).toBe(200);
    expect(newWrites).toBeLessThan(oldWrites / 20);
  });
});
