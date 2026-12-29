import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { durableOrganizerClosureSql } from '../src/organizer-closure-visibility';
import { adminClosureVisibilitySql, adminSeriesVisibility } from '../src/organizer-admin-queries';

const migration = (name: string) => readFileSync(new URL('../migrations/' + name, import.meta.url), 'utf8');

function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE sources(id INTEGER PRIMARY KEY); CREATE TABLE source_columns(id INTEGER PRIMARY KEY);
    CREATE TABLE articles(id INTEGER PRIMARY KEY); CREATE TABLE article_organizer_inputs(article_id INTEGER PRIMARY KEY);
    INSERT INTO sources VALUES(1); INSERT INTO source_columns VALUES(2); INSERT INTO articles VALUES(11);`);
  db.exec(migration('0024_article_organizer.sql'));
  const m25 = migration('0025_d1_resource_optimization.sql');
  db.exec(m25.slice(m25.indexOf('CREATE TABLE IF NOT EXISTS article_organizer_frequency'),
    m25.indexOf('CREATE INDEX IF NOT EXISTS idx_article_organizer_frequency_order')));
  db.exec(migration('0028_article_organizer_history.sql'));
  const m31 = migration('0031_draw_results_by_year.sql');
  db.exec(m31.slice(m31.indexOf('CREATE TABLE article_organizer_draw_checks'), m31.indexOf('CREATE VIEW article_organizer_draw_check_current')));
  db.exec(migration('0034_article_organizer_closure_merge.sql'));
  db.exec(`INSERT INTO article_organizer_series
    (id,source_id,column_id,series_key,raw_title,normalized_title,gameplay,sub_play,direction,recognition_status,updated_at)
    VALUES(1,1,2,'a','标题','标题','生肖','一肖','正选','recognized','v1'),
          (2,1,2,'b','标题','标题','生肖','一肖','正选','recognized','v1');
    INSERT INTO article_organizer_records(id,series_id,issue_no,issue_key,mark,updated_at)
    VALUES(20,2,362,'2026-362','observed','r1');
    INSERT INTO article_organizer_evidence(id,record_id,raw_title,direction,evidence_hash,created_at)
    VALUES(30,20,'标题','正选','hash','e1');
    INSERT INTO article_organizer_evidence_snapshots(id,record_id,source_id,column_id,issue_key,issue_no,raw_title,direction,evidence_hash,captured_at)
    VALUES(40,20,1,2,'2026-362',362,'标题','正选','hash','s1');
    INSERT INTO article_organizer_frequency VALUES(2,'生肖','一肖','正选',1,1,'f1');
    INSERT INTO article_organizer_draw_checks(record_id,lottery_id,issue_year,issue_no,draw_scope,check_status,
      hit_count,expected_hit_count,collection_timing,source_unverified,record_updated_at,series_updated_at,draw_updated_at,checked_at)
    VALUES(20,'lottery',2026,362,'all_7','verified_hit',1,1,'post_draw',0,'r1','v1','d1','c1');`);
  const tables = { series: 'article_organizer_series', records: 'article_organizer_records',
    evidence: 'article_organizer_evidence', snapshots: 'article_organizer_evidence_snapshots',
    frequency: 'article_organizer_frequency', checks: 'article_organizer_draw_checks' };
  const post = Object.fromEntries(Object.entries(tables).map(([key, table]) => [key, db.prepare(`SELECT * FROM ${table}`).all()]));
  db.prepare(`INSERT INTO article_organizer_closure_operations
    (operation_id,plan_hash,target_id,duplicate_id,state,backup_json,post_json,created_at)
    VALUES('op','hash',1,2,'stale','{}',?,'t1')`).run(JSON.stringify(post));
  return db;
}

describe('admin closure visibility', () => {
  it.each([
    ['', true],
    ["UPDATE article_organizer_closure_operations SET post_json=json_set(post_json,'$.records[0].id','20')", true],
    ["UPDATE article_organizer_closure_operations SET post_json=json_set(post_json,'$.frequency[0].number','1')", true],
    ["UPDATE article_organizer_series SET sub_play='二肖' WHERE id=1", false],
    ["UPDATE article_organizer_series SET reason='changed' WHERE id=2", false],
    ["UPDATE article_organizer_records SET pick_text='changed' WHERE id=20", false],
    ["UPDATE article_organizer_evidence SET raw_title='changed' WHERE id=30", false],
    ["UPDATE article_organizer_evidence_snapshots SET body_fragment='changed' WHERE id=40", false],
    ["UPDATE article_organizer_frequency SET count=2 WHERE series_id=2", false],
    ["UPDATE article_organizer_draw_checks SET hit_count=0 WHERE record_id=20", false],
    ["DELETE FROM article_organizer_evidence_snapshots WHERE id=40", false],
    ["INSERT INTO article_organizer_frequency VALUES(2,'生肖','一肖','正选',2,1,'f1')", false],
    ["UPDATE article_organizer_closure_operations SET state='active' WHERE operation_id='op'", true],
    ["UPDATE article_organizer_closure_operations SET state='rolled_back' WHERE operation_id='op'", false],
  ])('matches the durable comparison after %s', (change, hidden) => {
    const db = fixture();
    try {
      if (change) db.exec(change);
      const baseline = db.prepare(durableOrganizerClosureSql()).all();
      const optimized = db.prepare(adminClosureVisibilitySql()).all();
      expect(optimized).toEqual(baseline);
      expect(optimized.map(row => row.duplicate_id)).toEqual(hidden ? [2] : []);
      const visible = db.prepare(`SELECT s.id FROM article_organizer_series s WHERE ${adminSeriesVisibility(true)} ORDER BY s.id`).all();
      expect(visible.map(row => row.id)).toEqual(hidden ? [1] : [1, 2]);
    } finally { db.close(); }
  });
});
