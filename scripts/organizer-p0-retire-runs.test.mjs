import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { retireStaleRunsStatement, staleRuns } from './organizer-p0-retire-runs.mjs';

test('only the two reviewed superseded legacy runs can be retired', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE article_organizer_runs(run_id TEXT PRIMARY KEY,mode TEXT,status TEXT,current_issue INTEGER,started_at TEXT,finished_at TEXT,error TEXT)');
    const insert = db.prepare('INSERT INTO article_organizer_runs VALUES(?,?,?,?,?,?,?)');
    for (const [id, time] of staleRuns) insert.run(id, 'manual', 'running', 356, time, null, null);
    insert.run('later', 'manual', 'completed', 361, '2026-12-27T00:00:00.000Z', '2026-12-27T00:01:00.000Z', null);
    insert.run('other', 'manual', 'running', 362, '2026-12-28T00:00:00.000Z', null, null);
    const { sql, params } = retireStaleRunsStatement('2026-12-28T07:00:00.000Z');
    assert.equal(db.prepare(sql).run(...params).changes, 0);
    db.exec("DELETE FROM article_organizer_runs WHERE run_id='other'");
    assert.equal(db.prepare(sql).run(...params).changes, 2);
    assert.equal(db.prepare(sql).run(...params).changes, 0);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM article_organizer_runs WHERE status='failed' AND error='legacy_run_retired_after_verified_expiry'").get().n, 2);
  } finally { db.close(); }
});
