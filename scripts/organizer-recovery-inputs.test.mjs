import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { buildRecoveryPlan, guardedUpdateSql, loadVerifiedDump, buildConditionalQuery, createJsonlPlan, verifyJsonlPlan } from './organizer-recovery-inputs.mjs';

const articleColumns = [
  'id', 'lottery_id', 'source_id', 'category_id', 'archive_date', 'issue_no',
  'source_article_id', 'title', 'body_html', 'body_text', 'source_url',
  'published_at', 'collected_at', 'updated_at', 'content_hash', 'review_status',
  'is_prediction', 'is_deleted', 'source_column_id',
];
const inputColumns = [
  'article_id', 'source_id', 'column_id', 'issue_no', 'content_hash', 'series_key',
  'is_comment', 'is_pure_image', 'is_eligible', 'updated_checkpoint_at',
  'issue_key', 'issue_epoch', 'issue_year',
];

function makeDb() {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE articles (' + articleColumns.map((c, n) => c + (n === 0 ? ' INTEGER PRIMARY KEY' : '')).join(',') + ')');
  db.exec('CREATE TABLE article_organizer_inputs (' + inputColumns.map((c, n) => c + (n === 0 ? ' INTEGER PRIMARY KEY' : '')).join(',') + ')');
  const article = db.prepare('INSERT INTO articles VALUES (' + articleColumns.map(() => '?').join(',') + ')');
  const input = db.prepare('INSERT INTO article_organizer_inputs VALUES (' + inputColumns.map(() => '?').join(',') + ')');
  for (let id = 1; id <= 14; id++) {
    const issue = id === 14 ? 361 : 360;
    article.run(id, 'lottery', 4, null, null, issue, 'source-' + id, "Title's " + id,
      '<p>body</p>', 'line\ntext\0end', 'https://example.test/' + id, null, 'collected',
      'updated', 'hash-' + id, 'pending_review', 1, 0, 99);
    input.run(id, 4, 99, issue, 'hash-' + id, 'series-' + id, 0, 0, 1, 'checkpoint',
      id === 8 ? null : id === 10 ? '2026-360' : String(issue), null, null);
  }
  return db;
}

function makePair(t) {
  const backup = makeDb();
  const current = makeDb();
  t.after(() => { backup.close(); current.close(); });
  current.exec('UPDATE article_organizer_inputs SET issue_key=NULL WHERE article_id<>7');
  return { backup, current };
}

test('only unchanged inputs with matching live articles receive the backed up key', (t) => {
  const { backup, current } = makePair(t);
  current.exec("UPDATE articles SET is_deleted=1 WHERE id=2;" +
    'DELETE FROM article_organizer_inputs WHERE article_id=3;' +
    "UPDATE article_organizer_inputs SET series_key='changed' WHERE article_id=4;" +
    "UPDATE articles SET body_text='changed without a new hash' WHERE id=5;" +
    "UPDATE article_organizer_inputs SET issue_key='other' WHERE article_id=6;" +
    'DELETE FROM articles WHERE id=11;' +
    'UPDATE article_organizer_inputs SET issue_year=2026 WHERE article_id=12;' +
    'UPDATE articles SET source_column_id=NULL WHERE id=13;');
  backup.exec('UPDATE article_organizer_inputs SET source_id=8 WHERE article_id=9');
  current.exec('UPDATE article_organizer_inputs SET source_id=8 WHERE article_id=9');
  const plan = buildRecoveryPlan(backup, current);
  assert.deepEqual(plan.repairs.map((r) => [r.articleId, r.issueKey]), [[1, '360'], [14, '361']]);
  assert.deepEqual(Object.fromEntries(plan.skipped.map((r) => [r.articleId, r.reason])), {
    2: 'article_deleted', 3: 'input_missing', 4: 'input_changed', 5: 'article_changed',
    6: 'current_key_conflict', 7: 'already_restored', 8: 'backup_key_null',
    9: 'article_identity_mismatch', 10: 'outside_scope', 11: 'article_missing',
    12: 'input_changed', 13: 'article_identity_mismatch',
  });
});

test('conditional SQL changes only issue_key and is idempotent', (t) => {
  const { backup, current } = makePair(t);
  const plan = buildRecoveryPlan(backup, current);
  const before = current.prepare('SELECT * FROM article_organizer_inputs ORDER BY article_id').all();
  const articles = current.prepare('SELECT * FROM articles ORDER BY id').all();
  current.exec('BEGIN IMMEDIATE');
  for (const repair of plan.repairs) assert.equal(current.prepare(guardedUpdateSql(repair)).run().changes, 1);
  current.exec('COMMIT');
  const after = current.prepare('SELECT * FROM article_organizer_inputs ORDER BY article_id').all();
  const expected = before.map((row) => {
    const repair = plan.repairs.find((r) => r.articleId === row.article_id);
    return { ...row, issue_key: repair ? repair.issueKey : row.issue_key };
  });
  assert.deepEqual(after.map((row) => ({ ...row })), expected);
  assert.deepEqual(current.prepare('SELECT * FROM articles ORDER BY id').all(), articles);
  for (const repair of plan.repairs) assert.equal(current.prepare(guardedUpdateSql(repair)).run().changes, 0);
});

test('changes after planning cannot be overwritten', (t) => {
  const { backup, current } = makePair(t);
  const plan = buildRecoveryPlan(backup, current);
  const first = guardedUpdateSql(plan.repairs.find((r) => r.articleId === 1));
  const last = guardedUpdateSql(plan.repairs.find((r) => r.articleId === 14));
  current.exec("UPDATE articles SET body_html='<p>new</p>' WHERE id=1;" +
    "UPDATE article_organizer_inputs SET updated_checkpoint_at='new' WHERE article_id=14");
  assert.equal(current.prepare(first).run().changes, 0);
  assert.equal(current.prepare(last).run().changes, 0);
  current.exec('UPDATE articles SET is_deleted=1 WHERE id=1');
  assert.equal(current.prepare(first).run().changes, 0);
  current.exec('DELETE FROM articles WHERE id=14');
  assert.equal(current.prepare(last).run().changes, 0);
});

test('rejects invalid pins and fabricated repair keys', (t) => {
  assert.throws(() => loadVerifiedDump(new URL('./organizer-recovery-inputs.mjs', import.meta.url), '0'.repeat(64)), /SHA-256 mismatch/);
  const { backup, current } = makePair(t);
  const repair = buildRecoveryPlan(backup, current).repairs[0];
  assert.throws(() => guardedUpdateSql({ ...repair, issueKey: '2026-360' }), /Invalid repair/);
});

test('bound queries match the guarded SQL and reject unreviewed JSONL', (t) => {
  const { backup, current } = makePair(t);
  const plan = buildRecoveryPlan(backup, current);
  const { manifest, rows } = createJsonlPlan(plan);
  assert.equal(manifest.parametersPerRow, 33);
  assert.equal(manifest.expectedChangesPerRow, 1);
  assert.equal(rows.length, 11);
  for (const row of rows) {
    const repair = plan.repairs.find((item) => item.articleId === row.articleId);
    const query = buildConditionalQuery(repair);
    assert.equal(row.sql, query.sql);
    assert.deepEqual(row.params, query.params);
    assert.equal(current.prepare(row.sql).run(...row.params).changes, 1);
    assert.equal(current.prepare(row.sql).run(...row.params).changes, 0);
  }
  const jsonl = [manifest, ...rows].map((row) => JSON.stringify(row)).join('\n') + '\n';
  assert.throws(() => verifyJsonlPlan(jsonl), /checksum mismatch/);
  assert.throws(() => verifyJsonlPlan(jsonl.replace(/\n/g, '\r\n')), /LF terminated/);
});

test('bound query rejects changes after planning', (t) => {
  const { backup, current } = makePair(t);
  const { sql, params } = buildConditionalQuery(buildRecoveryPlan(backup, current).repairs[0]);
  current.exec("UPDATE articles SET source_url='changed' WHERE id=1");
  assert.equal(current.prepare(sql).run(...params).changes, 0);
});

test('guarded SQL preserves text after NUL and rejects changes to that suffix', (t) => {
  const { backup, current } = makePair(t);
  const plan = buildRecoveryPlan(backup, current);
  const repair = plan.repairs.find((row) => row.articleId === 1);
  assert.ok(repair);
  assert.equal(repair.article.body_text, 'line\ntext\0end');
  const bound = buildConditionalQuery(repair);
  const literal = guardedUpdateSql(repair);
  current.exec('BEGIN');
  assert.equal(current.prepare(bound.sql).run(...bound.params).changes, 1);
  current.exec('ROLLBACK');
  current.exec('BEGIN');
  assert.equal(current.prepare(literal).run().changes, 1);
  current.exec('ROLLBACK');
  current.prepare('UPDATE articles SET body_text=? WHERE id=1').run('line\ntext\0changed');
  assert.equal(current.prepare(bound.sql).run(...bound.params).changes, 0);
  assert.equal(current.prepare(literal).run().changes, 0);
  assert.ok(!buildRecoveryPlan(backup, current).repairs.some((row) => row.articleId === 1));
});

test('rejects invalid UTF-8 text rather than generating a lossy guard', (t) => {
  const { backup, current } = makePair(t);
  current.exec("UPDATE articles SET body_text=CAST(X'616200ff' AS TEXT) WHERE id=1");
  assert.throws(() => buildRecoveryPlan(backup, current), /encoded data|encoding/i);
});
