import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const directory = new URL('../migrations/', import.meta.url);
const migration = (name) => readFileSync(new URL(name, directory), 'utf8');
const next = '0036_draw_sequence_dependencies.sql';

function fixture(applyNext = true) {
  const db = new DatabaseSync(':memory:');
  try {
    const files = readdirSync(directory).filter(name => name.endsWith('.sql') && Number.isInteger(Number(name.slice(0,4)))).sort();
    if (!files.includes('0035_draw_recheck_context_cache.sql') || !files.includes(next))
      throw new Error('Required migrations missing');
    for (const file of files.filter(name => Number(name.slice(0, 4)) < 36)) db.exec(migration(file));
    db.exec(`
      INSERT INTO sources(source_key,name,base_url,lottery_id,license_status,access_status,is_enabled,created_at,updated_at)
        VALUES('fixture','fixture','https://example.test','new_macau_mark_six','approved','allowed',1,'t','t');
      INSERT INTO source_columns(source_id,column_key,name,list_url,rules_json,schedule_json,is_enabled,created_at,updated_at)
        VALUES(1,'fixture','fixture','https://example.test','{}','{}',1,'t','t');
      INSERT INTO article_organizer_series(id,source_id,column_id,series_key,raw_title,normalized_title,gameplay,sub_play,direction,updated_at)
        VALUES(1,1,1,'1|1|test|game|正选','test','test','game','game','正选','t');
      INSERT INTO issues(id,lottery_id,issue_year,issue_no,draw_date,numbers_json,status,created_at,updated_at)
        VALUES(10,'new_macau_mark_six',2025,360,'2025-12-01','[1,2,3,4,5,6,7]','confirmed','t','t'),
          (11,'new_macau_mark_six',2025,361,'2025-12-02','[1,2,3,4,5,6,8]','confirmed','t','t'),
          (12,'new_macau_mark_six',2025,362,'2025-12-03','[1,2,3,4,5,6,9]','confirmed','t','t'),
          (13,'new_macau_mark_six',2025,363,'2025-12-04','[1,2,3,4,5,6,10]','confirmed','t','t');
      INSERT INTO draw_source_corroborations(issue_id,lottery_id,issue_year,issue_no,draw_date,numbers_json,evidence_url,evidence_kind,reviewed_at)
        VALUES(10,'new_macau_mark_six',2025,360,'2025-12-01','[1,2,3,4,5,6,7]','https://example.test/a','public_corroboration','t');
    `);
    const insert = db.prepare(`INSERT INTO article_organizer_records(id,series_id,issue_no,issue_key,mark,updated_at)
      VALUES(?,1,?,?,'observed','t')`);
    for (let i = 1; i <= 6; i++) insert.run(i, 350 + i, String(350 + i));
    const context = db.prepare("INSERT INTO draw_year_contexts(record_id,issue_year,snapshot_ids,token) VALUES(?,2025,'[]','ready')");
    for (let i = 1; i <= 6; i++) context.run(i);
    if (applyNext) {
      db.exec(migration(next));
      const set = db.prepare('UPDATE draw_year_contexts SET sequence_dependencies=? WHERE record_id=?');
      set.run(JSON.stringify([{ issueId: 10, issueNo: 360 }, { issueId: 11, issueNo: 361 }]), 2);
      set.run(JSON.stringify([{ issueId: 12, issueNo: 362 }]), 3);
      set.run(JSON.stringify([{ issueId: 13, issueNo: 363 }]), 4);
      set.run('[]', 6);
    }
    return db;
  } catch (error) { db.close(); throw error; }
}
const contexts = (db) => db.prepare('SELECT record_id FROM draw_year_contexts ORDER BY record_id').all().map(r => r.record_id);
const deps = (db) => db.prepare('SELECT record_id,issue_id,issue_no FROM draw_year_context_dependencies ORDER BY record_id,issue_id').all()
  .map(r => [r.record_id,r.issue_id,r.issue_no]);

describe('0036 draw sequence dependencies', () => {
  it('preserves preexisting contexts and business data during migration', () => {
    const db = fixture(false);
    try {
      const before = db.prepare('SELECT * FROM issues ORDER BY id').all();
      db.exec(migration(next));
      expect(contexts(db)).toEqual([1,2,3,4,5,6]);
      expect(deps(db)).toEqual([]);
      expect(db.prepare('SELECT count(*) n FROM draw_year_contexts WHERE sequence_dependencies IS NULL').get().n).toBe(6);
      expect(db.prepare('SELECT * FROM issues ORDER BY id').all()).toEqual(before);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally { db.close(); }
  });
  it.each([
    ["UPDATE issues SET numbers_json='[1,2,3,4,5,6,11]' WHERE id=10", [1,3,4,5,6]],
    ["DELETE FROM issues WHERE id=11", [1,3,4,5,6]],
    ["INSERT INTO issues(id,lottery_id,issue_year,issue_no,status,created_at,updated_at) VALUES(14,'new_macau_mark_six',2026,360,'pending','t','t')", [1,3,4,5,6]],
    ["UPDATE issues SET issue_no=362,issue_year=2026 WHERE id=10", [1,4,5,6]],
    ["UPDATE issues SET lottery_id='other' WHERE id=12", [1,2,4,5,6]],
    ["INSERT INTO draw_source_corroborations VALUES(12,'new_macau_mark_six',2025,362,'2025-12-03','[1,2,3,4,5,6,9]','https://example.test/b','public_corroboration','t')", [1,2,4,5,6]],
    ["UPDATE draw_source_corroborations SET reviewed_at='later' WHERE issue_id=10", [1,3,4,5,6]],
    ["DELETE FROM draw_source_corroborations WHERE issue_id=10", [1,3,4,5,6]],
    ["UPDATE draw_source_corroborations SET issue_id=12,issue_no=362,draw_date='2025-12-03' WHERE issue_id=10", [1,4,5,6]],
  ])('invalidates indexed dependencies safely for %s', (sql, expected) => {
    const db = fixture();
    try {
      db.exec(sql);
      expect(contexts(db)).toEqual(expected);
      expect(deps(db).every(([record]) => expected.includes(record))).toBe(true);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally { db.close(); }
  });
  it('reindexes changed dependencies and rejects malformed or duplicate entries atomically', () => {
    const db = fixture();
    try {
      const update = db.prepare('UPDATE draw_year_contexts SET sequence_dependencies=? WHERE record_id=2');
      const before = deps(db);
      for (const bad of ['not-json','{}','[null]','["x"]','[{"issueId":0,"issueNo":1}]',
        '[{"issueId":1,"issueNo":10000}]','[{"issueId":"10","issueNo":360}]',
        '[{"issueId":10,"issueNo":360},{"issueId":10,"issueNo":361}]']) {
        expect(() => update.run(bad)).toThrow();
        expect(deps(db)).toEqual(before);
      }
      expect(() => update.run('[{"issueId":999,"issueNo":360}]')).toThrow('draw_sequence_dependency_not_found');
      expect(() => update.run('[{"issueId":10,"issueNo":361}]')).toThrow('draw_sequence_dependency_not_found');
      expect(deps(db)).toEqual(before);
      update.run('[{"issueId":13,"issueNo":363}]');
      expect(deps(db)).toEqual([[2,13,363],[3,12,362],[4,13,363]]);
      db.exec("UPDATE issues SET updated_at='later' WHERE id=10");
      expect(contexts(db)).toContain(2);
      db.exec("UPDATE issues SET updated_at='later' WHERE id=13");
      expect(contexts(db)).toEqual([1,3,5,6]);
      expect(deps(db)).toEqual([[3,12,362]]);
    } finally { db.close(); }
  });
  it('rolls back invalidation and dependency indexes with the business write', () => {
    const db = fixture();
    try {
      const before = deps(db);
      db.exec("BEGIN; UPDATE issues SET draw_date='2025-12-09' WHERE id=10;");
      expect(contexts(db)).not.toContain(2);
      db.exec('ROLLBACK');
      expect(contexts(db)).toEqual([1,2,3,4,5,6]);
      expect(deps(db)).toEqual(before);
      expect(db.prepare('SELECT draw_date FROM issues WHERE id=10').get().draw_date).toBe('2025-12-01');
    } finally { db.close(); }
  });
  it('rolls back the migration itself without modifying prior schema or caches', () => {
    const db = fixture(false);
    try {
      db.exec('BEGIN');
      db.exec(migration(next));
      db.exec('ROLLBACK');
      expect(db.prepare('PRAGMA table_info(draw_year_contexts)').all().some(r => r.name === 'sequence_dependencies')).toBe(false);
      expect(contexts(db)).toEqual([1,2,3,4,5,6]);
      expect(db.prepare("SELECT count(*) n FROM sqlite_master WHERE type='trigger' AND name='draw_context_issue_insert'").get().n).toBe(1);
    } finally { db.close(); }
  });
  it('uses covering indexes for both invalidation paths', () => {
    const db = fixture();
    try {
      const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT record_id FROM draw_year_context_dependencies WHERE issue_id=?
        UNION SELECT record_id FROM draw_year_context_dependencies WHERE issue_no=?`).all(10,360).map(r => r.detail).join(' ');
      expect(plan).toContain('idx_draw_year_context_dependencies_issue_id');
      expect(plan).toContain('idx_draw_year_context_dependencies_issue_no');
    } finally { db.close(); }
  });
});

describe('0035 legacy NULL context invalidation', () => {
  it.each([
    ["INSERT INTO issues(id,lottery_id,issue_year,issue_no,status,created_at,updated_at) VALUES(14,'new_macau_mark_six',2026,360,'pending','t','t')"],
    ["UPDATE issues SET draw_date='2025-12-09' WHERE id=10"],
    ["DELETE FROM issues WHERE id=10"],
    ["UPDATE issues SET issue_no=364 WHERE id=10"],
  ])('invalidates only matching legacy issue numbers for %s', (sql) => {
    const db = fixture();
    try {
      db.exec(`UPDATE article_organizer_records SET issue_no=360,issue_key='legacy-360' WHERE id=1;
        INSERT INTO draw_year_contexts(record_id,issue_year,snapshot_ids,token) VALUES(1,2025,'[]','ready');`);
      db.exec(sql);
      expect(contexts(db)).not.toContain(1);
      expect(contexts(db)).toContain(5);
      expect(contexts(db)).toContain(6);
    } finally { db.close(); }
  });
});

describe('indexed negative dependencies', () => {
  it('validates null IDs and invalidates on a new same-number issue, with transactional rollback', () => {
    const db = fixture();
    try {
      const set = db.prepare('UPDATE draw_year_contexts SET sequence_dependencies=? WHERE record_id=5');
      set.run('[{"issueId":null,"issueNo":777},{"issueId":10,"issueNo":360}]');
      expect(deps(db)).toContainEqual([5,null,777]);
      for (const bad of ['[{"issueNo":777}]','[{"issueId":null,"issueNo":0}]',
        '[{"issueId":null,"issueNo":777},{"issueId":null,"issueNo":777}]']) {
        expect(() => set.run(bad)).toThrow();
      }
      db.exec("BEGIN; INSERT INTO issues(id,lottery_id,issue_year,issue_no,status,created_at,updated_at) VALUES(99,'new_macau_mark_six',2026,777,'pending','t','t')");
      expect(contexts(db)).not.toContain(5);
      db.exec('ROLLBACK');
      expect(contexts(db)).toContain(5);
      expect(deps(db)).toContainEqual([5,null,777]);
      db.exec("INSERT INTO issues(id,lottery_id,issue_year,issue_no,status,created_at,updated_at) VALUES(99,'new_macau_mark_six',2026,777,'pending','t','t')");
      expect(contexts(db)).not.toContain(5);
    } finally { db.close(); }
  });
  it('preserves contexts on no-op updates and invalidates on actual proof-field changes', () => {
    const db = fixture();
    try {
      db.exec('UPDATE issues SET numbers_json=numbers_json,source_verified=source_verified,updated_at=updated_at WHERE id=10');
      db.exec('UPDATE draw_source_corroborations SET reviewed_at=reviewed_at,numbers_json=numbers_json WHERE issue_id=10');
      expect(contexts(db)).toContain(2);
      db.exec("UPDATE draw_source_corroborations SET reviewed_at='2026-12-28T00:00:00Z' WHERE issue_id=10");
      expect(contexts(db)).not.toContain(2);
    } finally { db.close(); }
  });
  it.each([
    "UPDATE issues SET source_verified=1 WHERE id=10",
    "UPDATE issues SET numbers_json='[1,2,3,4,5,6,11]' WHERE id=10",
    "UPDATE issues SET source_ref='new-source' WHERE id=10",
    "UPDATE issues SET status='pending' WHERE id=10",
    "UPDATE issues SET draw_time='2025-12-01T12:00:00Z' WHERE id=10",
    "UPDATE issues SET updated_at='later' WHERE id=10",
  ])('invalidates changed proof inputs for %s', (sql) => {
    const db = fixture();
    try { db.exec(sql); expect(contexts(db)).not.toContain(2); }
    finally { db.close(); }
  });
});
