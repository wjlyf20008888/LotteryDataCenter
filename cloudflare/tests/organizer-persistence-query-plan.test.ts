import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Use the actual migration schema and trigger. The proposed trigger is installed
// only in this private in-memory database; migration files remain immutable.
function migrated(beforeOptimization = false) {
  const db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: false });
  try {
    const dir = new URL('../migrations/', import.meta.url);
    for (const name of readdirSync(dir).filter(n => n.endsWith('.sql')).sort()) {
      if (beforeOptimization && name === '0043_optimize_series_draw_invalidation.sql') continue;
      db.exec(readFileSync(new URL(name, dir), 'utf8'));
    }
    db.exec('PRAGMA foreign_keys=ON');
    return db;
  } catch (error) { db.close(); throw error; }
}

function plan(db: DatabaseSync, sql: string, ...args: SQLInputValue[]) {
  return db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args).map(row => String(row.detail));
}

function seriesTrigger(db: DatabaseSync) {
  const row = db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name='draw_cache_series_update'").get();
  if (!row?.sql) throw new Error('missing draw_cache_series_update');
  const sql = String(row.sql);
  const match = /WHERE issue_id IN \(\s*([\s\S]*?)\s*\);\s*END\s*$/iu.exec(sql);
  if (!match) throw new Error('unexpected draw_cache_series_update shape');
  const original = match[1];
  const proposed = `SELECT d.id FROM article_organizer_records r CROSS JOIN issues d
    ON d.lottery_id='new_macau_mark_six' AND d.issue_no=r.issue_no
      AND (r.issue_year IS NULL OR d.issue_year=r.issue_year)
    WHERE r.series_id=NEW.id`;
  return { sql, original, proposed };
}

function seed(db: DatabaseSync) {
  db.exec(`INSERT INTO sources(id,source_key,name,base_url,lottery_id,license_status,access_status,is_enabled,created_at,updated_at)
    VALUES(1,'plan-fixture','fixture','https://fixture.invalid','new_macau_mark_six','approved','allowed',1,'old','old');
    INSERT INTO source_columns(id,source_id,column_key,name,list_url,rules_json,schedule_json,is_enabled,created_at,updated_at)
    VALUES(1,1,'plan-fixture','fixture','https://fixture.invalid','{}','{}',1,'old','old');`);
  const series = db.prepare(`INSERT INTO article_organizer_series
    (id,source_id,column_id,series_key,raw_title,normalized_title,gameplay,sub_play,direction,updated_at)
    VALUES(?,1,1,?,'title','title','号码','特码','正选','old')`);
  for (const id of [1, 2, 3]) series.run(id, 'series-' + id);
  const issue = db.prepare(`INSERT INTO issues(lottery_id,issue_year,issue_no,created_at,updated_at)
    VALUES(?,?,?,'old','old') RETURNING id`);
  const ids: number[] = [];
  for (const [lottery, year, no] of [
    ['new_macau_mark_six', 2026, 361], ['new_macau_mark_six', 2025, 361],
    ['new_macau_mark_six', null, 361], ['new_macau_mark_six', 2026, 362],
    ['new_macau_mark_six', 2025, 362], ['other', 2026, 361],
    ['new_macau_mark_six', 2026, 363], ['new_macau_mark_six', 2026, 364],
  ] as const) ids.push(Number(issue.get(lottery, year, no)!.id));
  const record = db.prepare(`INSERT INTO article_organizer_records
    (series_id,issue_no,issue_key,issue_year,mark,updated_at) VALUES(?,?,?,?,'observed','old')`);
  record.run(1, 361, '2026-361', 2026);
  record.run(1, 361, 'duplicate-361', 2026);
  record.run(1, 362, 'legacy-362', null);
  record.run(2, 363, '2026-363', 2026);
  // Insert checkpoints last: other migrated triggers may invalidate them.
  const checkpoint = db.prepare(`INSERT OR REPLACE INTO draw_recheck_checkpoints
    (issue_id,draw_updated_at,corroboration_count,corroboration_updated_at,checked_at)
    VALUES(?,'old',2,'corroboration','old')`);
  for (const id of ids) checkpoint.run(id);
  return ids;
}

function invalidatedByUpdate(db: DatabaseSync, seriesId: number) {
  db.exec('SAVEPOINT trial');
  try {
    db.prepare("UPDATE article_organizer_series SET updated_at='new' WHERE id=?").run(seriesId);
    return db.prepare(`SELECT issue_id,draw_updated_at,corroboration_count,corroboration_updated_at,
      CASE WHEN checked_at='old' THEN 'old' WHEN checked_at LIKE 'inputs:%' THEN 'invalidated' ELSE checked_at END AS timing
      FROM draw_recheck_checkpoints ORDER BY issue_id`).all();
  } finally { db.exec('ROLLBACK TO trial; RELEASE trial'); }
}

describe('organizer persistence query plans', () => {
  it('compares the migrated series trigger with a record driven replacement', () => {
    const db = migrated(true);
    try {
      const ids = seed(db);
      const { sql, original } = seriesTrigger(db);
      const oldPlan = plan(db, original.replaceAll('NEW.id', '?'), 1);
      expect(oldPlan.join('\n')).toMatch(/SEARCH d USING .*\(lottery_id=\?\)/u);
      const before = [1, 2, 3].map(id => invalidatedByUpdate(db, id));
      const migration = new URL('../migrations/0043_optimize_series_draw_invalidation.sql', import.meta.url);
      db.exec(readFileSync(migration, 'utf8'));
      const { sql: newSql, original: proposed, proposed: expected } = seriesTrigger(db);
      expect(proposed.replace(/\s+/gu, ' ').trim()).toBe(expected.replace(/\s+/gu, ' ').trim());
      const newPlan = plan(db, proposed.replaceAll('NEW.id', '?'), 1);
      expect(newPlan.join('\n')).toMatch(/SEARCH r USING .*\(series_id=\?\)/u);
      expect(newPlan.join('\n')).toMatch(/SEARCH d USING .*\(lottery_id=\? AND issue_no=\?\)/u);
      const updatePlan = (trigger: string, selector: string) => plan(db,
        trigger.slice(trigger.indexOf('UPDATE draw_recheck_checkpoints'), trigger.indexOf(';', trigger.indexOf('UPDATE draw_recheck_checkpoints')))
          .replace(selector, selector.replaceAll('NEW.id', '?')), 1);
      const oldUpdatePlan = updatePlan(sql, original);
      const newUpdatePlan = updatePlan(newSql, proposed);
      expect(newUpdatePlan.join('\n')).toMatch(/SEARCH draw_recheck_checkpoints USING INTEGER PRIMARY KEY \(rowid=\?\)/u);
      expect(newUpdatePlan.join('\n')).toMatch(/SEARCH r USING .*\(series_id=\?\)/u);
      console.info('series trigger before:', oldPlan, 'after:', newPlan);
      console.info('checkpoint update before:', oldUpdatePlan, 'after:', newUpdatePlan);
      const after = [1, 2, 3].map(id => invalidatedByUpdate(db, id));
      expect(after).toEqual(before);
      expect(after[0].filter(row => row.draw_updated_at === 'inputs_invalidated').map(row => row.issue_id))
        .toEqual([ids[0], ids[3], ids[4]]);
      expect(after[1].filter(row => row.draw_updated_at === 'inputs_invalidated').map(row => row.issue_id))
        .toEqual([ids[6]]);
      expect(after[2].every(row => row.draw_updated_at === 'old')).toBe(true);
    } finally { db.close(); }
  });

  it('checks the bounded organizer writes against the migrated indexes', () => {
    const db = migrated();
    try {
      seed(db);
      // Representative SQL shapes from the persistence batch. The run guard
      // retains the invalid status CHECK failure used to abort the transaction.
      const quarantine = `UPDATE article_organizer_series AS s SET recognition_status='conflict',is_ready=0,
        reason='结构冲突',updated_at=json_extract(j.value,'$[1]') FROM json_each(?) j
        WHERE s.id=json_extract(j.value,'$[0]')`;
      const run = `UPDATE article_organizer_runs SET status='invalid' WHERE run_id IN
        (SELECT json_extract(j.value,'$[1]') FROM json_each(?) j WHERE NOT EXISTS
          (SELECT 1 FROM article_organizer_records r WHERE r.id=json_extract(j.value,'$[0]')))`;
      const seriesId = `CASE WHEN json_type(j.value,'$[0]')='integer' THEN json_extract(j.value,'$[0]')
        ELSE (SELECT s.id FROM article_organizer_series s WHERE s.source_id=json_extract(j.value,'$[0][0]')
          AND s.column_id=json_extract(j.value,'$[0][1]') AND s.series_key=json_extract(j.value,'$[0][2]') ORDER BY s.id LIMIT 1) END`;
      const frequency = `DELETE FROM article_organizer_frequency WHERE (series_id,number) IN
        (SELECT ${seriesId},json_extract(j.value,'$[1]') FROM json_each(?) j)`;
      const keyedFrequency = frequency + ` AND series_id IN (SELECT ${seriesId} FROM json_each(?) j)`;
      expect(plan(db, quarantine, '[[1,"now"]]').join('\n')).toMatch(/SEARCH s USING INTEGER PRIMARY KEY \(rowid=\?\)/u);
      expect(plan(db, run, '[[1,"run"]]').join('\n')).toMatch(/SEARCH article_organizer_runs USING (?:COVERING )?INDEX .*\(run_id=\?\)/u);
      const completion = `UPDATE article_organizer_runs SET status='completed',current_issue=?,finished_at=?
        WHERE run_id=? AND status='running'`;
      const completionPlan = plan(db, completion, 362, 'now', 'run').join('\n');
      expect(completionPlan).toMatch(/SEARCH article_organizer_runs USING INDEX .*\(run_id=\?\)/u);
      console.info('quarantine:', plan(db, quarantine, '[[1,"now"]]'), 'run guard:',
        plan(db, run, '[[1,"run"]]'), 'completion:', completionPlan);
      db.prepare(quarantine).run('[[1,"now"]]');
      expect(db.prepare('SELECT id,recognition_status,is_ready FROM article_organizer_series ORDER BY id').all())
        .toEqual([{ id: 1, recognition_status: 'conflict', is_ready: 0 },
          { id: 2, recognition_status: 'recognized', is_ready: 0 },
          { id: 3, recognition_status: 'recognized', is_ready: 0 }]);
      db.prepare(`INSERT INTO article_organizer_runs(run_id,mode,status,started_at) VALUES('run','manual','running','old')`).run();
      expect(() => db.prepare(run).run('[[1,"run"]]')).not.toThrow();
      expect(() => db.prepare(run).run('[[999,"run"]]')).toThrow(/CHECK constraint failed/iu);
      expect(Number(db.prepare(completion).run(362, 'now', 'run').changes)).toBe(1);
      expect(Number(db.prepare(completion).run(362, 'now', 'run').changes)).toBe(0);

      const insertFrequency = db.prepare(`INSERT INTO article_organizer_frequency
        (series_id,gameplay,sub_play,direction,number,count,updated_at) VALUES(?,'号码','特码','正选',?,1,'old')`);
      for (const [id, n] of [[1,7],[1,8],[2,7],[2,8]]) insertFrequency.run(id, n);
      const keyedPlan = plan(db, keyedFrequency, '[[1,7]]', '[[1,7]]').join('\n');
      const originalPlan = plan(db, frequency, '[[1,7]]').join('\n');
      expect(keyedPlan).toMatch(/SEARCH article_organizer_frequency USING .*\(series_id=\?(?: AND number=\?)?\)/u);
      console.info('frequency delete original:', originalPlan, 'with series filter:', keyedPlan);
      // The extra series constraint must not remove any target pair.
      const payload = '[[1,7],[[1,1,"series-2"],8],[1,7],[999,9]]';
      const originalIds = db.prepare(frequency.replace('DELETE FROM article_organizer_frequency WHERE',
        'SELECT series_id,number FROM article_organizer_frequency WHERE')).all(payload);
      const keyedIds = db.prepare(keyedFrequency.replace('DELETE FROM article_organizer_frequency WHERE',
        'SELECT series_id,number FROM article_organizer_frequency WHERE')).all(payload, payload);
      expect(keyedIds).toEqual(originalIds);
      expect(originalIds).toEqual([{ series_id: 1, number: 7 }, { series_id: 2, number: 8 }]);
      expect(Number(db.prepare(frequency).run(payload).changes)).toBe(2);
      expect(db.prepare('SELECT series_id,number FROM article_organizer_frequency ORDER BY series_id,number').all())
        .toEqual([{ series_id: 1, number: 8 }, { series_id: 2, number: 7 }]);
    } finally { db.close(); }
  });
});
