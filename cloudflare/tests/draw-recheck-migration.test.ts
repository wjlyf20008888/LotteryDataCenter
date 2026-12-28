import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { LOTTERY_ID } from '../src/domain';

function fixture() {
  const db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: false });
  const dir = new URL('../migrations/', import.meta.url);
  for (const name of readdirSync(dir).filter((n) => n.endsWith('.sql')).sort())
    db.exec(readFileSync(new URL(name, dir), 'utf8'));
  db.exec('PRAGMA foreign_keys=ON');
  db.prepare(`INSERT INTO sources(id,source_key,name,base_url,lottery_id,created_at,updated_at)
    VALUES(1,'fixture','fixture','https://example.test',?,'t','t')`).run(LOTTERY_ID);
  db.exec(`INSERT INTO source_columns(id,source_id,column_key,name,list_url,rules_json,created_at,updated_at)
    VALUES(1,1,'fixture','fixture','https://example.test','{}','t','t');
    INSERT INTO article_organizer_series
      (id,source_id,column_id,series_key,raw_title,normalized_title,gameplay,sub_play,direction,recognition_status,updated_at)
    VALUES(1,1,1,'fixture','fixture','fixture','号码','特码','正选','recognized','t');`);
  const addIssue = db.prepare(`INSERT INTO issues
    (id,lottery_id,issue_year,issue_no,draw_date,numbers_json,source_ref,source_verified,status,created_at,updated_at)
    VALUES(?,?,?,?,?,'[1,2,3,4,5,6,49]','fixture',1,'confirmed','t','t')`);
  const addRecord = db.prepare(`INSERT INTO article_organizer_records
    (id,series_id,issue_no,issue_key,issue_year,mark,numbers_json,pick_text,source_label,updated_at)
    VALUES(?,1,?,?,?,'observed','[49]','49','特码','t')`);
  const addContext = db.prepare("INSERT INTO draw_year_contexts(record_id,issue_year,snapshot_ids,token) VALUES(?,2026,'[]','ready')");
  const addCache = db.prepare(`INSERT INTO article_organizer_year_evidence_cache
    (record_id,issue_no,resolved_year,valid,sequence_checked) VALUES(?,?,2026,1,1)`);
  const addCheckpoint = db.prepare(`INSERT INTO draw_recheck_checkpoints
    VALUES(?,'t',0,NULL,?)`);
  for (let no = 358; no <= 362; no++) addIssue.run(no, LOTTERY_ID, 2026, no, '2026-12-10');
  addIssue.run(900, 'other_lottery', 2026, 360, '2026-12-10');
  for (let no = 358; no <= 362; no++) {
    addRecord.run(no, no, `2026-${no}`, 2026);
    addContext.run(no);
    addCache.run(no, no);
    addCheckpoint.run(no, `original-${no}`);
  }
  addCheckpoint.run(900, 'other');
  const cache = (id: number) => db.prepare(`SELECT valid,revision,sequence_checked FROM article_organizer_year_evidence_cache
    WHERE record_id=?`).get(id);
  const checkpoint = (id: number) => db.prepare('SELECT checked_at FROM draw_recheck_checkpoints WHERE issue_id=?').get(id)?.checked_at;
  return { db, cache, checkpoint };
}

describe('0037/0038 evidence invalidation and recheck progress', () => {
  it('upgrades a populated 0036 database without rerunning or replacing its dependency indexes', () => {
    const db = new DatabaseSync(':memory:');
    const dir = new URL('../migrations/', import.meta.url);
    try {
      const files = readdirSync(dir).filter(name => name.endsWith('.sql')).sort();
      const baseline = '0036_draw_sequence_dependencies.sql';
      expect(files).toContain(baseline);
      for (const name of files.filter(name => name <= baseline)) db.exec(readFileSync(new URL(name, dir), 'utf8'));
      db.exec(`INSERT INTO sources(id,source_key,name,base_url,lottery_id,created_at,updated_at)
        VALUES(1,'fixture','fixture','https://example.test','new_macau_mark_six','t','t');
        INSERT INTO source_columns(id,source_id,column_key,name,list_url,rules_json,created_at,updated_at)
        VALUES(1,1,'fixture','fixture','https://example.test','{}','t','t');
        INSERT INTO article_organizer_series(id,source_id,column_id,series_key,raw_title,normalized_title,gameplay,sub_play,direction,updated_at)
        VALUES(1,1,1,'fixture','fixture','fixture','号码','号码','正选','t');
        INSERT INTO article_organizer_records(id,series_id,issue_no,issue_key,mark,numbers_json,pick_text,source_label,updated_at)
        VALUES(1,1,360,'360','observed','[49]','49','号码','t');
        INSERT INTO issues(id,lottery_id,issue_year,issue_no,created_at,updated_at)
        VALUES(1,'new_macau_mark_six',2026,360,'t','t');
        INSERT INTO draw_year_contexts(record_id,issue_year,snapshot_ids,token,sequence_dependencies)
        VALUES(1,2026,'[]','ready','[{"issueId":1,"issueNo":360}]');`);
      const before = db.prepare('SELECT * FROM draw_year_context_dependencies').all();
      for (const name of ['0037_draw_year_evidence_cache.sql', '0038_draw_recheck_progress.sql']) {
        expect(files).toContain(name);
        db.exec(readFileSync(new URL(name, dir), 'utf8'));
      }
      expect(db.prepare('SELECT * FROM draw_year_context_dependencies').all()).toEqual(before);
      expect(db.prepare('SELECT token FROM draw_year_contexts WHERE record_id=1').get()).toMatchObject({ token: 'ready' });
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name='draw_context_issue_update'").get()).toBeUndefined();
      db.exec("UPDATE issues SET draw_date='2026-12-10' WHERE id=1");
      expect(db.prepare('SELECT * FROM draw_year_context_dependencies').all()).toEqual([]);
      expect(db.prepare('SELECT * FROM draw_year_contexts').all()).toEqual([]);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally { db.close(); }
  });

  it('preserves established proofs on observation refresh and retries only newly eligible unresolved records', () => {
    const f = fixture();
    try {
      f.db.exec(`INSERT INTO collection_issue_state
        (lottery_id,issue_no,issue_epoch,latest_draw_issue,open_time,effective_at,observed_at,source,status,updated_at)
        VALUES('new_macau_mark_six',363,1,362,'2026-12-12T20:00:00Z','t','2026-12-12T12:00:00Z','https://macaumarksix.com/api/macaujc2.com','confirmed','t');
        INSERT INTO articles(id,lottery_id,source_id,source_column_id,source_article_id,title,source_url,collected_at,updated_at,content_hash)
        VALUES(1,'new_macau_mark_six',1,1,'a','a','https://example.test/a','2026-12-12T12:03:00Z','2026-12-12T12:05:00Z','a'),
              (2,'new_macau_mark_six',1,1,'b','b','https://example.test/b','2026-12-12T11:00:00Z','2026-12-12T11:01:00Z','b');
        UPDATE article_organizer_records SET article_id=1 WHERE id IN (359,360);
        UPDATE article_organizer_records SET article_id=2 WHERE id=361;
        UPDATE article_organizer_year_evidence_cache SET valid=1,revision=0,resolved_year=2026,sequence_checked=1;
        UPDATE article_organizer_year_evidence_cache SET resolved_year=NULL WHERE record_id IN (359,361);
        UPDATE draw_recheck_checkpoints SET checked_at='reset' WHERE issue_id BETWEEN 358 AND 362;
        UPDATE collection_issue_state SET observed_at='2026-12-12T12:01:00Z';`);
      for (const no of [358,359,360,361,362]) expect(f.cache(no)).toMatchObject({ valid: 1, revision: 0 });
      f.db.exec("UPDATE collection_issue_state SET observed_at='2026-12-12T12:06:00Z'");
      expect(f.cache(359)).toMatchObject({ valid: 0, revision: 1 });
      expect(f.checkpoint(359)).toMatch(/^inputs:/);
      for (const no of [358,360,361,362]) {
        expect(f.cache(no)).toMatchObject({ valid: 1, revision: 0 });
        expect(f.checkpoint(no)).toBe('reset');
      }
      f.db.exec("UPDATE collection_issue_state SET observed_at='2026-12-12T12:07:00Z'");
      expect(f.cache(360)).toMatchObject({ valid: 1, revision: 0 });
      expect(f.checkpoint(360)).toBe('reset');
    } finally { f.db.close(); }
  });

  it('still fences identity, opening time, status and invalid or regressing observations', () => {
    const changes = ["issue_no=364", "latest_draw_issue=361", "open_time='2026-12-12T21:00:00Z'",
      "status='stale'", "source='other'", "observed_at='2026-12-12T11:00:00Z'", "observed_at='invalid'"];
    for (const change of changes) {
      const f = fixture();
      try {
        f.db.exec(`INSERT INTO collection_issue_state
          (lottery_id,issue_no,issue_epoch,latest_draw_issue,open_time,effective_at,observed_at,source,status,updated_at)
          VALUES('new_macau_mark_six',363,1,362,'2026-12-12T20:00:00Z','t','2026-12-12T12:00:00Z','https://macaumarksix.com/api/macaujc2.com','confirmed','t');
          UPDATE article_organizer_year_evidence_cache SET valid=1,revision=0;
          UPDATE draw_recheck_checkpoints SET checked_at='reset' WHERE issue_id BETWEEN 358 AND 362;
          UPDATE collection_issue_state SET ${change};`);
        expect(f.cache(360), change).toMatchObject({ valid: 0, revision: 1 });
        expect(f.checkpoint(360), change).toMatch(/^inputs:/);
      } finally { f.db.close(); }
    }
  });

  it('fences anchored sequences on state and non-adjacent draw changes', () => {
    const f = fixture();
    try {
      f.db.exec(`INSERT INTO collection_issue_state
        (lottery_id,issue_no,issue_epoch,latest_draw_issue,open_time,effective_at,observed_at,source,status,updated_at)
        VALUES('new_macau_mark_six',363,1,362,'t','t','t','https://macaumarksix.com/api/macaujc2.com','confirmed','t');`);
      expect(f.cache(358)?.valid).toBe(0);
      expect(f.checkpoint(358)).toMatch(/^inputs:/);
      f.db.exec(`UPDATE article_organizer_year_evidence_cache SET valid=1;
        UPDATE draw_recheck_checkpoints SET checked_at='reset' WHERE issue_id BETWEEN 358 AND 362;
        UPDATE collection_issue_state SET observed_at=observed_at;
        UPDATE issues SET draw_time=draw_time WHERE id=362;`);
      expect(f.cache(358)?.valid).toBe(1);
      expect(f.checkpoint(358)).toBe('reset');
      f.db.exec("UPDATE issues SET draw_time='2026-12-10T20:00:00+08:00' WHERE id=362");
      expect(f.cache(358)?.valid).toBe(0);
      expect(f.checkpoint(358)).toMatch(/^inputs:/);
      f.db.exec('UPDATE article_organizer_year_evidence_cache SET valid=1 WHERE record_id=358; DELETE FROM collection_issue_state');
      expect(f.cache(358)?.valid).toBe(0);
      expect(f.checkpoint(900)).toBe('other');
    } finally { f.db.close(); }
  });

  it('invalidates changed and deleted contexts once and fences stale cache writers', () => {
    const f = fixture();
    try {
      f.db.exec("UPDATE draw_year_contexts SET token=token,snapshot_ids=snapshot_ids WHERE record_id=360");
      expect(f.cache(360)).toMatchObject({ valid: 1, revision: 0 });
      f.db.exec("UPDATE draw_year_contexts SET snapshot_ids='[1]' WHERE record_id=360");
      expect(f.cache(360)).toMatchObject({ valid: 0, revision: 1 });
      f.db.exec("UPDATE article_organizer_year_evidence_cache SET valid=1,sequence_checked=0 WHERE record_id=360");
      const stale = f.db.prepare(`UPDATE article_organizer_year_evidence_cache SET resolved_year=2025,sequence_checked=1
        WHERE record_id=360 AND valid=1 AND revision=0`).run();
      expect(stale.changes).toBe(0);
      f.db.exec('DELETE FROM draw_year_contexts WHERE record_id=360');
      expect(f.cache(360)).toMatchObject({ valid: 0, revision: 2 });
      expect(f.cache(359)).toMatchObject({ valid: 1, revision: 0 });
    } finally { f.db.close(); }
  });

  it('invalidates only the actual neighboring issue range and fences first-time progress', () => {
    const f = fixture();
    try {
      f.db.exec(`DELETE FROM draw_recheck_checkpoints WHERE issue_id=359;
        INSERT INTO draw_recheck_progress
          (issue_id,issue_no,generation,upper_id,draw_updated_at,corroboration_count,checkpoint_at,lease_owner)
        VALUES(359,359,'generation',10,'t',0,NULL,'worker');`);
      f.db.exec("UPDATE issues SET draw_date=draw_date,updated_at=updated_at WHERE id=360");
      expect(f.cache(360)).toMatchObject({ valid: 1, revision: 0 });
      expect(f.checkpoint(360)).toBe('original-360');
      expect(f.checkpoint(359)).toBeUndefined();
      f.db.exec("UPDATE issues SET draw_date='2026-12-11' WHERE id=900");
      // 0036 conservatively invalidates legacy NULL-dependency contexts by issue number.
      expect(f.cache(360)).toMatchObject({ valid: 0, revision: 1 });
      f.db.exec('UPDATE article_organizer_year_evidence_cache SET valid=1,revision=0 WHERE record_id=360');
      expect(f.checkpoint(360)).toBe('original-360');
      const otherCheckpoint = f.checkpoint(900);
      expect(otherCheckpoint).toMatch(/^inputs:/);
      f.db.exec("UPDATE issues SET draw_date='2026-12-11' WHERE id=360");
      for (const no of [359, 360, 361]) {
        expect(f.cache(no)).toMatchObject({ valid: 0, revision: 1 });
        expect(f.checkpoint(no)).toMatch(/^inputs:/);
      }
      for (const no of [358, 362]) {
        expect(f.cache(no)).toMatchObject({ valid: 1, revision: 0 });
        expect(f.checkpoint(no)).toBe(`original-${no}`);
      }
      expect(f.checkpoint(900)).toBe(otherCheckpoint);
    } finally { f.db.close(); }
  });

  it('uses the parent draw identity for corroboration insert, update and delete', () => {
    const f = fixture();
    try {
      f.db.exec(`INSERT INTO draw_source_corroborations
        VALUES(360,'other_lottery',2026,999,'2026-12-10','[1,2,3,4,5,6,49]',
          'https://example.test','public_corroboration','t');`);
      for (const no of [359, 360, 361]) expect(f.cache(no)).toMatchObject({ valid: 0, revision: 1 });
      expect(f.cache(358)).toMatchObject({ valid: 1, revision: 0 });
      expect(f.checkpoint(362)).toBe('original-362');
      f.db.exec("UPDATE article_organizer_year_evidence_cache SET valid=1 WHERE record_id IN (359,360,361)");
      const before = f.checkpoint(360);
      f.db.exec("UPDATE draw_source_corroborations SET reviewed_at=reviewed_at WHERE issue_id=360");
      expect(f.cache(360)).toMatchObject({ valid: 1, revision: 1 });
      expect(f.checkpoint(360)).toBe(before);
      f.db.exec("UPDATE draw_source_corroborations SET issue_id=362 WHERE issue_id=360");
      for (const no of [359, 360, 361, 362]) expect(f.cache(no)?.valid).toBe(0);
      f.db.exec("UPDATE article_organizer_year_evidence_cache SET valid=1 WHERE record_id IN (361,362)");
      f.db.exec("DELETE FROM draw_source_corroborations WHERE issue_id=362");
      for (const no of [361, 362]) expect(f.cache(no)?.valid).toBe(0);
      expect(f.checkpoint(900)).toBe('other');
    } finally { f.db.close(); }
  });

  it('fences legacy source identity changes even when source_ref is null', () => {
    const f = fixture();
    try {
      f.db.exec('UPDATE issues SET source_ref=NULL WHERE id=360');
      f.db.exec('UPDATE article_organizer_year_evidence_cache SET valid=1 WHERE record_id IN (359,360,361)');
      f.db.exec('UPDATE issues SET source_id=1 WHERE id=360');
      for (const no of [359, 360, 361]) expect(f.cache(no)).toMatchObject({ valid: 0, revision: 2 });
      expect(f.cache(358)).toMatchObject({ valid: 1, revision: 0 });
    } finally { f.db.close(); }
  });
});
