import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { loadDump, planSnapshotRecovery, sqliteReader } from '../../scripts/organizer-recovery-snapshots.mjs';

const snapshotColumns = [
  'id', 'record_id', 'source_id', 'column_id', 'issue_key', 'issue_no', 'issue_epoch', 'issue_year',
  'article_id', 'source_article_id', 'source_url', 'author', 'raw_title', 'body_fragment',
  'pick_text', 'numbers_json', 'direction', 'evidence_hash', 'raw_article_deleted', 'captured_at',
];
function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE sources(id INTEGER PRIMARY KEY, source_key TEXT NOT NULL UNIQUE);
    CREATE TABLE source_columns(id INTEGER PRIMARY KEY, source_id INTEGER, column_key TEXT, UNIQUE(source_id,column_key));
    CREATE TABLE articles(id INTEGER PRIMARY KEY, source_id INTEGER, source_column_id INTEGER,
      source_article_id TEXT, source_url TEXT, is_deleted INTEGER NOT NULL);
    CREATE TABLE article_organizer_series(id INTEGER PRIMARY KEY, source_id INTEGER, column_id INTEGER,
      series_key TEXT, raw_title TEXT);
    CREATE TABLE article_organizer_records(id INTEGER PRIMARY KEY, series_id INTEGER, issue_key TEXT,
      issue_no INTEGER, issue_epoch INTEGER, issue_year INTEGER, pick_text TEXT, UNIQUE(series_id,issue_key));
    CREATE TABLE article_organizer_evidence(id INTEGER PRIMARY KEY, record_id INTEGER, article_id INTEGER,
      evidence_hash TEXT, pick_text TEXT, UNIQUE(record_id,article_id,evidence_hash));
    CREATE TABLE article_organizer_tombstones(series_key TEXT PRIMARY KEY);
    CREATE TABLE article_organizer_evidence_snapshots(
      id INTEGER PRIMARY KEY, record_id INTEGER NOT NULL REFERENCES article_organizer_records(id),
      source_id INTEGER NOT NULL, column_id INTEGER NOT NULL, issue_key TEXT NOT NULL, issue_no INTEGER NOT NULL,
      issue_epoch INTEGER, issue_year INTEGER, article_id INTEGER, source_article_id TEXT, source_url TEXT,
      author TEXT, raw_title TEXT NOT NULL, body_fragment TEXT NOT NULL, pick_text TEXT NOT NULL,
      numbers_json TEXT NOT NULL, direction TEXT NOT NULL, evidence_hash TEXT NOT NULL,
      raw_article_deleted INTEGER NOT NULL CHECK(raw_article_deleted IN (0,1)), captured_at TEXT NOT NULL,
      UNIQUE(record_id,evidence_hash));
    INSERT INTO sources VALUES(1,'source');
    INSERT INTO source_columns VALUES(2,1,'column');
    INSERT INTO article_organizer_series VALUES(3,1,2,'series','title');
  `);
  for (let i = 1; i <= 5; i++) {
    db.prepare('INSERT INTO articles VALUES(?,1,2,?,?,0)').run(i + 20, 'article-' + i, 'https://example.test/' + i);
    db.prepare('INSERT INTO article_organizer_records VALUES(?,3,?,?,7,2026,?)').run(i + 10, String(i), i, 'record');
    db.prepare('INSERT INTO article_organizer_evidence VALUES(?,?,?,?,?)').run(i + 30, i + 10, i + 20, 'hash-' + i, 'evidence');
    db.prepare(`INSERT INTO article_organizer_evidence_snapshots VALUES(${snapshotColumns.map(() => '?').join(',')})`)
      .run(i + 40, i + 10, 1, 2, String(i), i, 7, 2026, i + 20, 'article-' + i,
        'https://example.test/' + i, null, "title ' ;", 'body\nfragment', 'historical pick',
        '[1,2]', 'direction', 'hash-' + i, 0, '2026-12-01');
  }
  return db;
}
function pair(fn) {
  const backup = fixture(), current = fixture();
  current.exec('DELETE FROM article_organizer_evidence_snapshots');
  try { return fn(backup, current); } finally { backup.close(); current.close(); }
}
const plan = (b, c, options) => planSnapshotRecovery(sqliteReader(b), sqliteReader(c), options);
const execute = (db, row) => db.prepare(row.sql).run(...row.params);

describe('offline organizer snapshot recovery', () => {
  it('exposes validated rows and parent identities without generating SQL', () => pair((b, c) => {
    const p = plan(b, c, { includeSql: false, batchSize: 2 });
    expect(p).toMatchObject({ mode: 'dry-run', selected: 5, pending: 5, existing: 0, completedBatchCount: 0 });
    expect(p.batches.map((x) => x.count)).toEqual([2, 2, 1]);
    expect(p.batches[0].rows).toBeUndefined();
    expect(p.batches[0].items[0].snapshot).toMatchObject({ id: 41, pick_text: 'historical pick' });
    expect(p.batches[0].items[0].parents.map((x) => x.table)).toContain('article_organizer_evidence');
    expect(p.batches[0].items[0].parents.every((x) => /^[a-f0-9]{64}$/.test(x.sha256))).toBe(true);
    expect(plan(b, c, { batchSize: 2 }).planSha256).toBe(p.planSha256);
    expect(c.prepare('SELECT COUNT(*) AS n FROM article_organizer_evidence_snapshots').get().n).toBe(0);
  }));

  it('preserves exact values and verifies checkpoint prefixes on a fresh state', () => pair((b, c) => {
    const p = plan(b, c, { batchSize: 2 });
    for (const row of p.batches[0].rows) expect(execute(c, row).changes).toBe(1);
    for (const row of p.batches[0].rows) expect(execute(c, row).changes).toBe(0);
    const resumed = plan(b, c, { batchSize: 2, checkpoint: {
      version: 1, planSha256: p.planSha256, completedBatchCount: 1,
      checkpointSha256: p.batches[0].checkpointSha256,
    } });
    expect(resumed).toMatchObject({ existing: 2, pending: 3, completedBatchCount: 1 });
    expect(() => plan(b, c, { batchSize: 2, checkpoint: {
      version: 1, planSha256: p.planSha256, completedBatchCount: 2,
      checkpointSha256: p.batches[1].checkpointSha256,
    } })).toThrow(/Checkpoint/);
    for (const batch of p.batches.slice(1)) for (const row of batch.rows) execute(c, row);
    expect(c.prepare('SELECT * FROM article_organizer_evidence_snapshots ORDER BY id').all())
      .toEqual(b.prepare('SELECT * FROM article_organizer_evidence_snapshots ORDER BY id').all());
  }));

  it.each([
    ["UPDATE article_organizer_series SET raw_title='changed'", /hash mismatch/],
    ["UPDATE article_organizer_records SET pick_text='changed' WHERE id=11", /hash mismatch/],
    ["UPDATE article_organizer_evidence SET pick_text='changed' WHERE id=31", /hash mismatch/],
    ["INSERT INTO article_organizer_tombstones VALUES('series')", /tombstone/],
    ["UPDATE articles SET is_deleted=1 WHERE id=21", /mismatch/],
    ["INSERT INTO article_organizer_series VALUES(4,1,2,'series','duplicate')", /Current series key/],
    ["INSERT INTO article_organizer_evidence VALUES(99,11,99,'hash-1','duplicate')", /Current evidence key/],
  ])('blocks changed or ambiguous parents %s', (change, error) => {
    pair((b, c) => { c.exec(change); expect(() => plan(b, c)).toThrow(error); });
  });

  it('fails the prepared write if a parent, tombstone or snapshot changes after planning', () => pair((b, c) => {
    const row = plan(b, c).batches[0].rows[0];
    c.exec("UPDATE article_organizer_records SET pick_text='changed' WHERE id=11");
    expect(() => execute(c, row)).toThrow();
    c.exec("UPDATE article_organizer_records SET pick_text='record' WHERE id=11");
    c.exec("INSERT INTO article_organizer_tombstones VALUES('series')");
    expect(() => execute(c, row)).toThrow();
    c.exec('DELETE FROM article_organizer_tombstones');
    execute(c, row);
    c.exec("UPDATE article_organizer_evidence_snapshots SET pick_text='collision' WHERE id=41");
    expect(() => execute(c, row)).toThrow();
    expect(() => plan(b, c)).toThrow(/hash mismatch/);
  }));

  it('preserves explicitly deleted historical evidence without recreating articles', () => pair((b, c) => {
    for (const db of [b, c]) {
      db.exec('UPDATE article_organizer_evidence SET article_id=NULL WHERE id=31; DELETE FROM articles WHERE id=21');
    }
    b.exec('UPDATE article_organizer_evidence_snapshots SET raw_article_deleted=1 WHERE id=41');
    const p = plan(b, c, { recordIds: [11] });
    expect(p).toMatchObject({ selected: 1, deletedSnapshots: 1 });
    expect(execute(c, p.batches[0].rows[0]).changes).toBe(1);
    expect(c.prepare('SELECT COUNT(*) AS n FROM articles WHERE id=21').get().n).toBe(0);
  }));

  it('rejects invalid scope and unsafe dump statements', () => pair((b, c) => {
    expect(() => plan(b, c, { recordIds: [999] })).toThrow(/No backup snapshots/);
    expect(() => plan(b, c, { batchSize: 5 })).toThrow(/batchSize/);
    expect(() => loadDump("ATTACH DATABASE 'other.db' AS other;")).toThrow(/Unsupported/);
    expect(() => loadDump("CREATE TABLE sources(id INTEGER); INSERT INTO sources(id) VALUES(load_extension('x'));")).toThrow();
  }));
});
