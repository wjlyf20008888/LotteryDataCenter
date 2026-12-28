import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { prepareDrawYearContexts } from '../src/draw-year-context';
import { resolveDrawCorroboration } from '../src/draw-reverification';

const lines = [
  '362期 推荐甲 开 ??',
  '361期 推荐乙 开 30',
  '360期 推荐丙 开 17',
  '359期 推荐丁 开 20',
  '358期 推荐戊 开 22',
];
const body = lines.join('\n');

function fixture(options: { body?: string; fragment?: string; no?: number; pick?: string } = {}) {
  const sql = new DatabaseSync(':memory:');
  try {
    const dir = new URL('../migrations/', import.meta.url);
    const files = readdirSync(dir).filter((file) => file.endsWith('.sql')).sort();
    for (const required of ['0036_draw_sequence_dependencies.sql', '0037_draw_sequence_bounds.sql', '0038_draw_year_evidence_cache.sql', '0039_draw_recheck_progress.sql']) {
      if (!files.includes(required)) throw new Error(`missing_migration:${required}`);
    }
    for (const file of files) sql.exec(readFileSync(new URL(file, dir), 'utf8'));
    sql.exec(`
      INSERT INTO sources(id,source_key,name,base_url,lottery_id,created_at,updated_at)
        VALUES(1,'fixture','fixture','https://example.test','new_macau_mark_six','t','t');
      INSERT INTO source_columns(id,source_id,column_key,name,list_url,rules_json,schedule_json,created_at,updated_at)
        VALUES(1,1,'fixture','fixture','https://example.test','{}','{}','t','t');
      INSERT INTO article_organizer_series(id,source_id,column_id,series_key,raw_title,normalized_title,gameplay,sub_play,direction,updated_at)
        VALUES(1,1,1,'fixture','fixture','fixture','号码','','正选','t');
      INSERT INTO issues(id,lottery_id,issue_year,issue_no,draw_date,numbers_json,source_verified,status,created_at,updated_at)
        VALUES(1,'new_macau_mark_six',2026,361,'2026-12-27','[1,2,3,4,5,6,30]',1,'confirmed','t','t'),
              (2,'new_macau_mark_six',2026,360,'2026-12-26','[1,2,3,4,5,6,17]',1,'confirmed','t','t'),
              (3,'new_macau_mark_six',2026,359,'2026-12-25','[1,2,3,4,5,6,20]',1,'confirmed','t','t'),
              (4,'new_macau_mark_six',2026,362,NULL,NULL,NULL,'pending','t','t'),
              (5,'new_macau_mark_six',2026,358,'2026-12-24','[1,2,3,4,5,6,22]',1,'confirmed','t','t');
    `);
    const no = options.no ?? 362;
    const pick = options.pick ?? '推荐甲';
    sql.prepare(`INSERT INTO articles(id,source_id,lottery_id,source_article_id,title,body_text,source_url,collected_at,updated_at,content_hash)
      VALUES(1,1,'new_macau_mark_six','a','362期',?,'https://example.test/a','2026-12-28T04:03:34Z','t','hash')`).run(options.body ?? body);
    sql.prepare(`INSERT INTO article_organizer_records(id,series_id,issue_no,issue_key,article_id,mark,numbers_json,pick_text,source_label,updated_at)
      VALUES(1,1,?,?,1,'observed','[49]',?,'特码','t')`).run(no, String(no), pick);
    sql.prepare(`INSERT INTO article_organizer_evidence_snapshots(id,record_id,source_id,column_id,issue_key,issue_no,article_id,raw_title,body_fragment,pick_text,numbers_json,direction,evidence_hash,captured_at)
      VALUES(41,1,1,1,?,?,1,'362期',?,?,'[49]','正选','a','t')`).run(String(no), no, options.fragment ?? lines.slice(0, 4).join('\n'), pick);
    const db = {
      prepare(query: string) {
        return { bind(...params: SQLInputValue[]) { return { query, params, async all() {
          return { results: sql.prepare(query).all(...params) };
        } }; } };
      },
      async batch(statements: Array<{ query: string; params: SQLInputValue[] }>) {
        sql.exec('BEGIN');
        try {
          const results = statements.map((s) => ({ success: true, results: sql.prepare(s.query).all(...s.params) }));
          sql.exec('COMMIT');
          return results;
        } catch (error) { sql.exec('ROLLBACK'); throw error; }
      },
    } as unknown as Pick<D1Database, 'prepare' | 'batch'>;
    const run = () => prepareDrawYearContexts(db, [{ issueYear: 2026, issueNo: no }], undefined, resolveDrawCorroboration);
    const context = () => sql.prepare('SELECT * FROM draw_year_contexts WHERE record_id=1').get();
    return { sql, run, context };
  } catch (error) { sql.close(); throw error; }
}

describe('multi-issue retained snapshots in draw year context', () => {
  it.each([
    { no: 362, pick: '推荐甲', fragment: lines.slice(0, 4).join('\n') },
    { no: 360, pick: '推荐丙', fragment: lines.slice(2).join('\n') },
    { no: 359, pick: '推荐丁', fragment: lines.slice(3).join('\n') },
  ])('proves issue $no from its own first snapshot line and retains the snapshot ID', async (options) => {
    const f = fixture(options);
    try {
      await f.run();
      expect(f.context()).toMatchObject({ token: 'ready', issue_year: 2026 });
      expect(JSON.parse(String(f.context()?.snapshot_ids))).toEqual([41]);
      const dependencies = JSON.parse(String(f.context()?.sequence_dependencies)) as Array<{ issueNo: number; issueId: number | null }>;
      expect(dependencies.some((d) => d.issueNo === options.no)).toBe(true);
      expect(dependencies.some((d) => d.issueNo === 361)).toBe(true);
      await f.run();
      expect(JSON.parse(String(f.context()?.snapshot_ids))).toEqual([41]);
    } finally { f.sql.close(); }
  });

  it('uses the target line for explicit year evidence when the sequence is unavailable', async () => {
    const explicit = body.replace('362期', '2026年第362期');
    const f = fixture({ body: explicit, fragment: explicit.split('\n').slice(0, 4).join('\r\n') });
    try {
      // The retained fragment must match the article byte for byte.
      f.sql.prepare('UPDATE articles SET body_text=? WHERE id=1').run(explicit.replaceAll('\n', '\r\n'));
      f.sql.exec('UPDATE issues SET source_verified=0 WHERE issue_no IN (359,360,361,358)');
      await f.run();
      expect(f.context()).toMatchObject({ token: 'ready', issue_year: 2026 });
      expect(JSON.parse(String(f.context()?.snapshot_ids))).toEqual([41]);
    } finally { f.sql.close(); }
  });

  it('uses the unique exact first line and checks the original article when later snapshot lines are normalized', async () => {
    const fragment = [lines[0], '361期　推荐乙　开：30', '360期 推荐丙 开：17', '359期 推荐丁 开：20'].join('\r\n');
    const f = fixture({ fragment });
    try {
      await f.run();
      expect(f.context()).toMatchObject({ token: 'ready', issue_year: 2026 });
      expect(JSON.parse(String(f.context()?.snapshot_ids))).toEqual([41]);
      expect(JSON.parse(String(f.context()?.sequence_dependencies))).toEqual(expect.arrayContaining([
        { issueId: 1, issueNo: 361 }, { issueId: 2, issueNo: 360 }, { issueId: 3, issueNo: 359 },
      ]));
    } finally { f.sql.close(); }

    const conflict = fixture({ fragment, body: body.replace('开 17', '开 18') });
    try {
      await conflict.run();
      expect(conflict.context()).toMatchObject({ token: 'ready', issue_year: null });
      expect(JSON.parse(String(conflict.context()?.snapshot_ids))).toEqual([]);
    } finally { conflict.sql.close(); }
  });

  it.each([
    { name: 'the full snapshot occurs twice', body: `${body}\n\n${lines.slice(0, 4).join('\n')}` },
    { name: 'the target line occurs twice even though the full snapshot is unique', body: `${body}\n\n${lines[0]}` },
    { name: 'the historical result disagrees', body: body.replace('开 17', '开 18'), fragment: lines.slice(0, 4).join('\n').replace('开 17', '开 18') },
    { name: 'the target line is absent from the article', body: body.replace(`${lines[0]}\n`, '') },
  ])('does not prove a year when $name', async (options) => {
    const f = fixture(options);
    try {
      await f.run();
      expect(f.context()).toMatchObject({ token: 'ready', issue_year: null });
      expect(JSON.parse(String(f.context()?.snapshot_ids))).toEqual([]);
    } finally { f.sql.close(); }
  });

  it('does not assign a pick from a later issue to the first issue', async () => {
    const f = fixture({ pick: '推荐乙', fragment: lines.slice(0, 4).join('\n') });
    try {
      await f.run();
      expect(f.context()).toMatchObject({ token: 'ready', issue_year: null });
      expect(JSON.parse(String(f.context()?.snapshot_ids))).toEqual([]);
    } finally { f.sql.close(); }
  });

  it('does not use a snapshot headed by another issue for the target', async () => {
    const f = fixture({ no: 360, pick: '推荐丙', fragment: lines.slice(1).join('\n') });
    try {
      await f.run();
      expect(f.context()).toMatchObject({ token: 'ready', issue_year: null });
    } finally { f.sql.close(); }
  });

  it('keeps conflicting explicit snapshots as a contradiction with their original IDs', async () => {
    const first = ['2026年第362期 推荐甲 开 ??', lines[1]].join('\n');
    const second = ['2025年第362期 推荐甲 开 ??', lines[1]].join('\n');
    const f = fixture({ body: `${first}\n\n${second}`, fragment: first });
    try {
      f.sql.prepare(`INSERT INTO article_organizer_evidence_snapshots(id,record_id,source_id,column_id,issue_key,issue_no,article_id,raw_title,body_fragment,pick_text,numbers_json,direction,evidence_hash,captured_at)
        VALUES(42,1,1,1,'362',362,1,'362期',?,'推荐甲','[49]','正选','b','t')`).run(second);
      await f.run();
      expect(f.context()).toMatchObject({ token: 'ready', issue_year: -1 });
      expect(JSON.parse(String(f.context()?.snapshot_ids))).toEqual([41, 42]);
    } finally { f.sql.close(); }
  });

  it('rejects the same historical sequence in two years', async () => {
    const f = fixture();
    try {
      f.sql.exec(`INSERT INTO issues(id,lottery_id,issue_year,issue_no,draw_date,numbers_json,source_verified,status,created_at,updated_at)
        SELECT id+10,lottery_id,2025,issue_no,replace(draw_date,'2026','2025'),numbers_json,1,status,'t','t'
        FROM issues WHERE issue_year=2026 AND issue_no IN (359,360,361)`);
      await f.run();
      expect(f.context()).toMatchObject({ token: 'ready', issue_year: null });
    } finally { f.sql.close(); }
  });
});
