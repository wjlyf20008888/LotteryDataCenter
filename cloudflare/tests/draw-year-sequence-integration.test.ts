import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { prepareDrawYearContexts } from '../src/draw-year-context';
import { backfillProvenDrawIdentities, resolveDrawCorroboration, resolveReverificationPlay } from '../src/draw-reverification';
import { LOTTERY_ID } from '../src/domain';

function fixture() {
  const sql = new DatabaseSync(':memory:');
  const dir = new URL('../migrations/', import.meta.url);
  const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  for (const required of ['0036_draw_sequence_dependencies.sql', '0037_draw_sequence_bounds.sql', '0038_draw_year_evidence_cache.sql', '0039_draw_recheck_progress.sql']) {
    if (!files.includes(required)) throw new Error(`missing_migration:${required}`);
  }
  try {
    for (const file of files) sql.exec(readFileSync(new URL(file, dir), 'utf8'));
    sql.exec(`
      INSERT INTO sources(id,source_key,name,base_url,lottery_id,created_at,updated_at)
        VALUES(1,'fixture','fixture','https://example.test','new_macau_mark_six','t','t');
      INSERT INTO source_columns(id,source_id,column_key,name,list_url,rules_json,schedule_json,created_at,updated_at)
        VALUES(1,1,'fixture','fixture','https://example.test','{}','{}','t','t');
      INSERT INTO article_organizer_series(id,source_id,column_id,series_key,raw_title,normalized_title,gameplay,sub_play,direction,updated_at)
        VALUES(1,1,1,'fixture','fixture','fixture','号码','','正选','t');
      INSERT INTO articles(id,source_id,lottery_id,source_article_id,title,body_text,source_url,collected_at,updated_at,content_hash)
        VALUES(1,1,'new_macau_mark_six','a','362期','362期 推荐甲 开 ??
361期 推荐乙 开 30
360期 推荐丙 开 17
359期 推荐丁 开 20','https://example.test/a','2026-12-28T04:03:34Z','t','hash');
      INSERT INTO article_organizer_records(id,series_id,issue_no,issue_key,article_id,mark,numbers_json,pick_text,source_label,updated_at)
        VALUES(1,1,362,'362',1,'observed','[49]','推荐甲','特码','t'),
              (2,1,362,'other',1,'observed','[49]','推荐甲','特码','t');
      INSERT INTO article_organizer_evidence_snapshots(record_id,source_id,column_id,issue_key,issue_no,article_id,raw_title,body_fragment,pick_text,numbers_json,direction,evidence_hash,captured_at)
        VALUES(1,1,1,'362',362,1,'362期','推荐甲','推荐甲','[49]','正选','a','t'),
              (2,1,1,'other',362,1,'362期','推荐甲','推荐甲','[49]','正选','b','t');
      INSERT INTO issues(id,lottery_id,issue_year,issue_no,draw_date,numbers_json,source_verified,status,created_at,updated_at)
        VALUES(1,'new_macau_mark_six',2026,361,'2026-12-27','[1,2,3,4,5,6,30]',0,'source_reported','t','t'),
              (2,'new_macau_mark_six',2026,360,'2026-12-26','[1,2,3,4,5,6,17]',0,'source_reported','t','t'),
              (3,'new_macau_mark_six',2026,359,'2026-12-25','[1,2,3,4,5,6,20]',0,'source_reported','t','t'),
              (4,'new_macau_mark_six',2026,362,NULL,NULL,NULL,'pending','t','t');
      INSERT INTO draw_source_corroborations(issue_id,lottery_id,issue_year,issue_no,draw_date,numbers_json,evidence_url,evidence_kind,reviewed_at)
        SELECT i.id,i.lottery_id,i.issue_year,i.issue_no,i.draw_date,i.numbers_json,h.url,'public_corroboration','2026-12-28T00:00:00Z'
        FROM issues i CROSS JOIN (SELECT 'https://a.example/result' AS url UNION ALL SELECT 'https://b.example/result') h
        WHERE i.id IN (1,2,3);
    `);
    let hook: (() => void) | undefined;
    let writes = 0;
    const db = {
      prepare(query: string) {
        return { bind(...params: SQLInputValue[]) { return { query, params, async all() {
          return { results: sql.prepare(query).all(...params) };
        } }; } };
      },
      async batch(statements: Array<{ query: string; params: SQLInputValue[] }>) {
        writes += statements.length;
        if (statements.some((s) => s.query.includes('UPDATE draw_year_contexts SET'))) hook?.();
        sql.exec('BEGIN');
        try {
          const result = statements.map((s) => {
            const before = Number(sql.prepare('SELECT total_changes() AS n').get()?.n);
            const results = sql.prepare(s.query).all(...s.params);
            const changes = Number(sql.prepare('SELECT total_changes() AS n').get()?.n) - before;
            return { success: true, results, meta: { changes } };

          });
          sql.exec('COMMIT');
          return result;
        } catch (e) { sql.exec('ROLLBACK'); throw e; }
      },
    } as unknown as Pick<D1Database, 'prepare' | 'batch'>;
    const run = () => prepareDrawYearContexts(db, [{ issueYear: 2026, issueNo: 362 }],
      { after: 0, through: 2, ids: [1] }, resolveDrawCorroboration);
    const context = () => sql.prepare('SELECT * FROM draw_year_contexts WHERE record_id=1').get();
    return { sql, db, run, context, writes: () => writes, onWrite: (fn: () => void) => { hook = fn; } };
  } catch (e) { sql.close(); throw e; }
}

describe('draw sequence integration on migrated SQLite', () => {
  it('publishes the returned context even when triggers add changes', async () => {
    const f = fixture();
    try {
      f.sql.exec(`CREATE TABLE context_audit (record_id INTEGER);
        CREATE TRIGGER audit_context_claim AFTER INSERT ON draw_year_contexts
        BEGIN INSERT INTO context_audit VALUES(NEW.record_id),(NEW.record_id); END;
        CREATE TRIGGER audit_context_update AFTER UPDATE ON draw_year_contexts
        BEGIN INSERT INTO context_audit VALUES(NEW.record_id),(NEW.record_id); END;`);
      await f.run();
      expect(f.context()).toMatchObject({ token: 'ready', issue_year: 2026 });
      expect(Number(f.sql.prepare('SELECT count(*) AS n FROM context_audit').get()?.n)).toBeGreaterThanOrEqual(4);
    } finally { f.sql.close(); }
  });

  it('rechecks legacy NULL dependencies and bounds every same-number ID, including the pending target', async () => {
    const f = fixture();
    try {
      f.sql.exec("INSERT INTO draw_year_contexts(record_id,issue_year,snapshot_ids,token) VALUES(1,2025,'[]','ready')");
      await f.run();
      expect(f.context()?.issue_year).toBe(2026);
      expect(f.context()?.token).toBe('ready');
      const deps = f.sql.prepare(`SELECT json_extract(j.value,'$.issueId') AS issue_id,json_extract(j.value,'$.issueNo') AS issue_no FROM draw_year_contexts c,json_each(c.sequence_dependencies) j WHERE c.record_id=1 ORDER BY issue_id`).all();
      expect(deps.map((d) => [d.issue_id, d.issue_no])).toEqual([[1,361],[2,360],[3,359],[4,362]]);
      expect(f.sql.prepare('SELECT count(*) n FROM draw_year_contexts WHERE record_id=2').get()?.n).toBe(0);
      f.sql.exec("INSERT INTO issues(id,lottery_id,issue_year,issue_no,status,created_at,updated_at) VALUES(5,'new_macau_mark_six',2025,362,'pending','t','t')");
      expect(f.context()).toBeUndefined();
      expect(f.sql.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally { f.sql.close(); }
  });
  it.each([
    "UPDATE issues SET numbers_json='[1,2,3,4,5,6,31]' WHERE id=1",
    "UPDATE draw_source_corroborations SET reviewed_at='2026-12-28T01:00:00Z' WHERE issue_id=1",
    "INSERT INTO issues(id,lottery_id,issue_year,issue_no,status,created_at,updated_at) VALUES(5,'new_macau_mark_six',2025,362,'pending','t','t')",
    "UPDATE articles SET collected_at='2026-12-29T00:00:00Z' WHERE id=1",
    "DELETE FROM draw_year_contexts WHERE record_id=1",
  ])('rejects stale publication after %s', async (change) => {
    const f = fixture();
    try {
      f.onWrite(() => f.sql.exec(change));
      await expect(f.run()).rejects.toThrow('draw_year_context_changed');
      expect(f.context()?.token).not.toBe('ready');
    } finally { f.sql.close(); }
  });
  it('requires independently corroborated or source-verified draws and an exact unique matching pick', async () => {
    for (const change of [
      "DELETE FROM draw_source_corroborations WHERE issue_id=1 AND evidence_url LIKE '%b.example%'",
      "UPDATE article_organizer_evidence_snapshots SET pick_text='不同' WHERE record_id=1",
      "UPDATE articles SET body_text=body_text || char(10) || '推荐甲' WHERE id=1",
    ]) {
      const f = fixture();
      try {
        f.sql.exec(change);
        await f.run();
        expect(f.context()).toMatchObject({ token: 'ready', issue_year: null });
      } finally { f.sql.close(); }
    }
  });
  it('checks 100 candidates without snapshots once and performs no writes on repeat', async () => {
    const f = fixture();
    try {
      f.sql.exec('DELETE FROM article_organizer_evidence_snapshots');
      const insert = f.sql.prepare("INSERT INTO article_organizer_records(id,series_id,issue_no,issue_key,article_id,mark,numbers_json,pick_text,updated_at) VALUES(?,1,362,?,1,'observed','[49]','推荐甲','t')");
      for (let id = 3; id <= 100; id++) insert.run(id, 'legacy-' + id);
      const run = () => prepareDrawYearContexts(f.db, [{ issueYear: 2026, issueNo: 362 }], undefined, resolveDrawCorroboration);
      await run();
      expect(f.sql.prepare("SELECT count(*) n FROM draw_year_contexts WHERE token='ready' AND issue_year IS NULL").get()?.n).toBe(100);
      const writes = f.writes();
      expect(writes).toBeGreaterThan(0);
      await run();
      expect(f.writes()).toBe(writes);
    } finally { f.sql.close(); }
  });
  it('fences negative publication if the source changes after the read', async () => {
    const f = fixture();
    try {
      f.sql.exec('DELETE FROM article_organizer_evidence_snapshots WHERE record_id=1');
      f.onWrite(() => f.sql.exec("UPDATE articles SET title='changed' WHERE id=1"));
      await expect(f.run()).rejects.toThrow('draw_year_context_changed');
      expect(f.context()?.token).not.toBe('ready');
    } finally { f.sql.close(); }
  });
  it('preserves a proven cache when the record is canonicalized', async () => {
    const f = fixture();
    try {
      f.sql.exec("DELETE FROM article_organizer_records WHERE id=2; UPDATE issues SET draw_date='2026-12-28',numbers_json='[1,2,3,4,5,6,49]',source_verified=1,status='confirmed' WHERE id=4");
      const result = await backfillProvenDrawIdentities(f.db, [{ issueYear: 2026, issueNo: 362 }], { after: 0, through: 2, ids: [1] });
      expect(result.updated).toBe(1);
      expect(f.sql.prepare('SELECT issue_key,issue_year FROM article_organizer_records WHERE id=1').get()).toMatchObject({ issue_key: '2026-362', issue_year: 2026 });
      expect(f.context()?.token).toBe('ready');
    } finally { f.sql.close(); }
  });
  it('caches a missing target by issue number and retries after insertion', async () => {
    const f = fixture();
    try {
      f.sql.exec('DELETE FROM issues WHERE id=4');
      await f.run();
      expect(f.context()).toMatchObject({ token: 'ready', issue_year: null });
      expect(f.sql.prepare(`SELECT json_extract(j.value,'$.issueId') AS issue_id,json_extract(j.value,'$.issueNo') AS issue_no FROM draw_year_contexts c,json_each(c.sequence_dependencies) j WHERE c.record_id=1 AND json_extract(j.value,'$.issueNo')=362`).get())
        .toMatchObject({ issue_id: null, issue_no: 362 });
      const writes = f.writes();
      await f.run();
      expect(f.writes()).toBe(writes);
      f.sql.exec("INSERT INTO issues(id,lottery_id,issue_year,issue_no,status,created_at,updated_at) VALUES(4,'new_macau_mark_six',2026,362,'pending','t','t')");
      expect(f.context()).toBeUndefined();
      await f.run();
      expect(f.context()).toMatchObject({ token: 'ready', issue_year: 2026 });
    } finally { f.sql.close(); }
  });
  it('caches candidates without snapshots and invalidates on article changes or new evidence', async () => {
    for (const change of [
      "UPDATE articles SET body_text=body_text || char(10) || '358期 新内容' WHERE id=1",
      "UPDATE articles SET title='新标题' WHERE id=1",
      "UPDATE articles SET collected_at='2026-12-29T00:00:00Z' WHERE id=1",
      "INSERT INTO article_organizer_evidence_snapshots(record_id,source_id,column_id,issue_key,issue_no,article_id,raw_title,body_fragment,pick_text,numbers_json,direction,evidence_hash,captured_at) VALUES(1,1,1,'362',362,1,'362期','推荐甲','推荐甲','[49]','正选','new','t')",
    ]) {
      const f = fixture();
      try {
        f.sql.exec('DELETE FROM article_organizer_evidence_snapshots WHERE record_id=1');
        await f.run();
        expect(f.context()).toMatchObject({ token: 'ready', issue_year: null });
        expect(f.sql.prepare(`SELECT json_extract(j.value,'$.issueNo') AS issue_no FROM draw_year_contexts c,json_each(c.sequence_dependencies) j WHERE c.record_id=1 ORDER BY issue_no`).all().map((r) => r.issue_no))
          .toEqual([359,360,361,362]);
        const writes = f.writes();
        await f.run();
        expect(f.writes()).toBe(writes);
        f.sql.exec(change);
        expect(f.context()).toBeUndefined();
      } finally { f.sql.close(); }
    }
  });
});

describe('historical rule safety', () => {
  it('keeps annual and source-defined mappings pending even with an explicit scope', () => {
    for (const gameplay of ['生肖','五行','家禽野兽','前后肖','号码段','生肖号码组合','波色','未知玩法']) {
      expect(resolveReverificationPlay({ gameplay, subPlay: '', sourceLabel: '特码', direction: '正选' })).toBeUndefined();
    }
    for (const pickText of ['鼠','金','火']) {
      expect(resolveReverificationPlay({ gameplay: '号码', subPlay: '', sourceLabel: '特码', direction: '正选', pickText })).toBeUndefined();
    }
    expect(resolveReverificationPlay({ gameplay: '号码', subPlay: '', sourceLabel: '特码', direction: '正选' }))
      .toEqual({ scope: 'seventh', requiredHitCount: 1 });
    expect(resolveReverificationPlay({ gameplay: '平码直列', subPlay: '', sourceLabel: '平码', direction: '正选' }))
      .toEqual({ scope: 'front_six', requiredHitCount: 1 });
  });
});
