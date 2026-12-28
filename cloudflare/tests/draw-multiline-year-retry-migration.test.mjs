import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const directory = new URL('../migrations/', import.meta.url);
const migration = '0040_multiline_year_context_retry.sql';
const readMigration = (name) => readFileSync(new URL(name, directory), 'utf8');

function fixture() {
  const db = new DatabaseSync(':memory:');
  try {
    const files = readdirSync(directory).filter((f) => /^\d{4}.*\.sql$/.test(f)).sort();
    for (const name of ['0038_draw_year_evidence_cache.sql', '0039_draw_recheck_progress.sql', migration]) {
      if (!files.includes(name)) throw new Error(`missing_migration:${name}`);
    }
    for (const file of files.filter((f) => Number(f.slice(0, 4)) < 40)) db.exec(readMigration(file));
    db.exec(`
      INSERT INTO sources(id,source_key,name,base_url,lottery_id,created_at,updated_at)
        VALUES(1,'fixture','fixture','https://example.test','new_macau_mark_six','t','t');
      INSERT INTO source_columns(id,source_id,column_key,name,list_url,rules_json,schedule_json,created_at,updated_at)
        VALUES(1,1,'fixture','fixture','https://example.test','{}','{}','t','t');
      INSERT INTO article_organizer_series(id,source_id,column_id,series_key,raw_title,normalized_title,gameplay,sub_play,direction,recognition_status,updated_at)
        VALUES(1,1,1,'recognized','recognized','recognized','号码','','正选','recognized','t'),
              (2,1,1,'pending','pending','pending','号码','','正选','pending_review','t');
      INSERT INTO articles(id,source_id,lottery_id,source_article_id,title,body_text,source_url,collected_at,updated_at,content_hash)
        VALUES(1,1,'new_macau_mark_six','a','标题','原文','https://example.test/a','2026-12-28T00:00:00Z','t','hash');
    `);
    const record = db.prepare(`INSERT INTO article_organizer_records(id,series_id,issue_no,issue_key,article_id,mark,updated_at)
      VALUES(?,?,?, ?,1,?,'t')`);
    const snapshot = db.prepare(`INSERT INTO article_organizer_evidence_snapshots(record_id,source_id,column_id,issue_key,issue_no,article_id,raw_title,body_fragment,pick_text,numbers_json,direction,evidence_hash,captured_at)
      VALUES(?,1,?,?,?,1,'标题',?,'推荐','[49]','正选','a','t')`);
    const issue = db.prepare(`INSERT INTO issues(id,lottery_id,issue_year,issue_no,draw_date,numbers_json,source_verified,status,created_at,updated_at)
      VALUES(?,'new_macau_mark_six',2026,?,'2026-12-27','[1,2,3,4,5,6,7]',1,'confirmed','t','t')`);
    for (let id = 1; id <= 9; id++) {
      const no = 350 + id;
      record.run(id, id === 6 ? 2 : 1, no, String(no), 'observed');
      snapshot.run(id, id === 8 ? 99 : 1, String(no), no, id === 2 ? '单行' : `${no}期 推荐\n上一期 开 07`);
      if (id !== 7) issue.run(id, no);
    }
    const context = db.prepare(`INSERT INTO draw_year_contexts(record_id,issue_year,snapshot_ids,token,sequence_dependencies)
      VALUES(?,?,'[]',?,'[]')`);
    const cache = db.prepare(`INSERT INTO article_organizer_year_evidence_cache(record_id,issue_no,resolved_year,valid,sequence_checked,revision)
      VALUES(?,?,?,1,1,7)`);
    for (let id = 1; id <= 9; id++) {
      const year = id === 3 ? 2026 : id === 4 ? -1 : null;
      context.run(id, year, id === 5 ? 'checking:old' : 'ready');
      cache.run(id, 350 + id, year === -1 ? null : year);
    }
    // An existing queue entry must retain its ownership and reason while its
    // stale negative context is made eligible for another check.
    db.exec(`INSERT INTO draw_recheck_pending_records(record_id,issue_no,queued_at,reason,queue_token,lease_owner,lease_until)
      VALUES(9,359,'old','other_reason','existing-token','worker',123);`);
    return db;
  } catch (error) { db.close(); throw error; }
}

const rows = (db, table) => db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all();
const changes = (db) => db.prepare('SELECT total_changes() n').get().n;

describe('0040 multiline year context retry', () => {
  it('invalidates and queues only eligible negative contexts while preserving business data', () => {
    const db = fixture();
    try {
      const business = ['sources', 'source_columns', 'articles', 'article_organizer_series',
        'article_organizer_records', 'article_organizer_evidence_snapshots', 'issues'];
      const before = business.map((table) => rows(db, table));
      const existing = rows(db, 'draw_recheck_pending_records')[0];
      db.exec(readMigration(migration));
      expect(business.map((table) => rows(db, table))).toEqual(before);
      const contexts = rows(db, 'draw_year_contexts');
      expect(contexts.map((r) => [r.record_id, r.issue_year, r.token, r.sequence_dependencies])).toEqual([
        [1,null,'ready',null], [2,null,'ready','[]'], [3,2026,'ready','[]'], [4,-1,'ready','[]'],
        [5,null,'checking:old','[]'], [6,null,'ready','[]'], [7,null,'ready','[]'], [8,null,'ready','[]'], [9,null,'ready',null],
      ]);
      expect(rows(db, 'article_organizer_year_evidence_cache').map((r) => [r.record_id, r.valid, r.sequence_checked, r.revision])).toEqual([
        [1,0,0,8], [2,1,1,7], [3,1,1,7], [4,1,1,7], [5,1,1,7], [6,1,1,7], [7,1,1,7], [8,1,1,7], [9,0,0,8],
      ]);
      const queue = rows(db, 'draw_recheck_pending_records');
      expect(queue.map((r) => [r.record_id, r.issue_no, r.state])).toEqual([[1,351,'pending'],[9,359,'pending']]);
      expect(queue[0].reason).toBe('multiline_year_context_retry');
      expect(queue[1]).toEqual(existing);
      expect(rows(db, 'draw_recheck_queue_counts').map((r) => [r.issue_no, r.pending_count, r.failed_count]))
        .toEqual([[351,1,0],[359,1,0]]);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally { db.close(); }
  });

  it('can be rerun without changing caches, queue leases, counts or resolved contexts', () => {
    const db = fixture();
    try {
      db.exec(readMigration(migration));
      const tables = ['draw_year_contexts', 'article_organizer_year_evidence_cache', 'draw_recheck_pending_records', 'draw_recheck_queue_counts'];
      const before = tables.map((table) => rows(db, table));
      const count = changes(db);
      db.exec(readMigration(migration));
      expect(tables.map((table) => rows(db, table))).toEqual(before);
      expect(changes(db)).toBe(count);
      db.exec(`UPDATE draw_year_contexts SET issue_year=2026 WHERE record_id=1;
        DELETE FROM draw_recheck_pending_records WHERE record_id=1;`);
      const resolved = tables.map((table) => rows(db, table));
      db.exec(readMigration(migration));
      expect(tables.map((table) => rows(db, table))).toEqual(resolved);
    } finally { db.close(); }
  });

  it('does not invalidate a single-line context merely because its queue reason matches', () => {
    const db = fixture();
    try {
      db.exec(`INSERT INTO draw_recheck_pending_records(record_id,issue_no,queued_at,reason,queue_token)
        VALUES(2,352,'old','multiline_year_context_retry','single-line-token');`);
      const context = db.prepare('SELECT * FROM draw_year_contexts WHERE record_id=2').get();
      const cache = db.prepare('SELECT * FROM article_organizer_year_evidence_cache WHERE record_id=2').get();
      const queue = db.prepare('SELECT * FROM draw_recheck_pending_records WHERE record_id=2').get();
      db.exec(readMigration(migration));
      expect(db.prepare('SELECT * FROM draw_year_contexts WHERE record_id=2').get()).toEqual(context);
      expect(db.prepare('SELECT * FROM article_organizer_year_evidence_cache WHERE record_id=2').get()).toEqual(cache);
      expect(db.prepare('SELECT * FROM draw_recheck_pending_records WHERE record_id=2').get()).toEqual(queue);
    } finally { db.close(); }
  });
});
