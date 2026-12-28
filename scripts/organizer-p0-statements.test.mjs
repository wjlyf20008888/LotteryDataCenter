import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { SNAPSHOT_COLUMNS, snapshotStatements, inputStatements } from './organizer-p0-statements.mjs';

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE article_organizer_runs(status,started_at);
    CREATE TABLE article_organizer_tombstones(series_key);
    CREATE TABLE article_organizer_series(id PRIMARY KEY,source_id,column_id,series_key,updated_at);
    CREATE TABLE article_organizer_records(id PRIMARY KEY,series_id,issue_key,issue_no,issue_epoch,issue_year,updated_at);
    CREATE TABLE article_organizer_evidence(id PRIMARY KEY,record_id,article_id,evidence_hash);
    CREATE TABLE sources(id PRIMARY KEY,source_key);
    CREATE TABLE source_columns(id PRIMARY KEY,source_id,column_key);
    CREATE TABLE articles(id PRIMARY KEY,source_id,source_column_id,source_article_id,source_url,content_hash,updated_at,is_deleted,issue_no);
    CREATE TABLE article_organizer_inputs(article_id PRIMARY KEY,source_id,column_id,issue_no,content_hash,series_key,
      is_comment,is_pure_image,is_eligible,updated_checkpoint_at,issue_key,issue_epoch,issue_year);
    CREATE TABLE article_organizer_evidence_snapshots(${SNAPSHOT_COLUMNS.map((c) => c + (c === 'id' ? ' PRIMARY KEY' : '')).join(',')});
    INSERT INTO sources VALUES(1,'source');
    INSERT INTO source_columns VALUES(2,1,'column');
    INSERT INTO articles VALUES(3,1,2,'raw',NULL,'hash','article-time',0,360);
    INSERT INTO article_organizer_series VALUES(4,1,2,'series','series-time');
    INSERT INTO article_organizer_records VALUES(5,4,'360',360,NULL,NULL,'record-time');
    INSERT INTO article_organizer_evidence VALUES(6,5,3,'hash');
    INSERT INTO article_organizer_inputs VALUES(3,1,2,360,'hash','series',0,0,1,'checkpoint',NULL,NULL,NULL);
  `);
  const s = {
    id: 7, record_id: 5, source_id: 1, column_id: 2, issue_key: '360', issue_no: 360,
    issue_epoch: null, issue_year: null, article_id: 3, source_article_id: 'raw', source_url: null,
    author: null, raw_title: "Title's", body_fragment: 'line\nbody', pick_text: '', numbers_json: '[]',
    direction: '待核', evidence_hash: 'hash', raw_article_deleted: 0, captured_at: 'captured',
  };
  const snapshot = { s, g: { series_id: 4, series_key: 'series', series_updated_at: 'series-time',
    record_updated_at: 'record-time', evidence_id: 6, source_article_id: 'raw', source_url: null,
    content_hash: 'hash', article_updated_at: 'article-time', source_key: 'source', column_key: 'column' } };
  const input = { id: 3, issue_key: '360', source_id: 1, column_id: 2, issue_no: 360, content_hash: 'hash',
    series_key: 'series', is_comment: 0, is_pure_image: 0, is_eligible: 1, updated_checkpoint_at: 'checkpoint',
    issue_epoch: null, issue_year: null, source_article_id: 'raw', source_url: null, article_updated_at: 'article-time' };
  return { db, snapshot, input };
}

function execute(db, statements) {
  const changed = Number(db.prepare(statements[0].sql).run(...statements[0].params).changes);
  const matched = Number(db.prepare(statements[1].sql).get(...statements[1].params).matched);
  return { changed, matched };
}

test('guarded snapshot insert and input update match once and replay without changes', (t) => {
  const { db, snapshot, input } = fixture(t);
  for (const statements of [snapshotStatements([snapshot]), inputStatements([input])]) {
    assert.deepEqual(execute(db, statements), { changed: 1, matched: 1 });
    assert.deepEqual(execute(db, statements), { changed: 0, matched: 1 });
  }
});

test('changed raw identity rejects both guarded writes and match checks', (t) => {
  const { db, snapshot, input } = fixture(t);
  db.exec("UPDATE articles SET updated_at='changed' WHERE id=3");
  for (const statements of [snapshotStatements([snapshot]), inputStatements([input])]) {
    assert.deepEqual(execute(db, statements), { changed: 0, matched: 0 });
  }
});
