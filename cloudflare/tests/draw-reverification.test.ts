import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { LOTTERY_ID } from '../src/domain';
import { backfillProvenDrawIdentities, resolveReverificationPlay, reverifyAffectedDraws } from '../src/draw-reverification';

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  const directory = new URL('../migrations/', import.meta.url);
  const files = readdirSync(directory).filter((name) => name.endsWith('.sql') && Number(name.slice(0, 4)) <= 36).sort();
  if (!files.includes('0036_draw_sequence_dependencies.sql')) throw new Error('0036_missing');
  for (const file of files) sqlite.exec(readFileSync(new URL(file, directory), 'utf8'));
  sqlite.prepare(`INSERT INTO sources(id,source_key,name,base_url,lottery_id,created_at,updated_at)
    VALUES(1,'fixture','fixture','https://example.test',?,'t','t')`).run(LOTTERY_ID);
  sqlite.exec(`INSERT INTO source_columns(id,source_id,column_key,name,list_url,rules_json,schedule_json,created_at,updated_at)
    VALUES(1,1,'fixture','fixture','https://example.test','{}','{}','t','t')`);
  sqlite.prepare(`INSERT INTO articles(id,lottery_id,collected_at,updated_at,content_hash,source_id,body_text,source_article_id,title,source_url)
    VALUES(1,?,?,?,?,1,'2026年361期','article-1','2026年361期','https://example.test/1')`)
    .run(LOTTERY_ID, '2026-12-20T01:00:00Z', '2026-12-20T01:00:00Z', 'hash');
  let nextId = 0;
  function record(options: { year?: number | null; no?: number; label?: string; gameplay?: string; direction?: string; numbers?: number[]; mark?: string; article?: number | null; status?: string } = {}) {
    const id = ++nextId;
    const { year = 2026, no = 361, label = '特码', gameplay = '号码', direction = '正选', numbers = [49], mark = 'observed', article = 1, status = 'unverified' } = options;
    sqlite.prepare(`INSERT INTO article_organizer_series(id,source_id,column_id,series_key,raw_title,normalized_title,gameplay,sub_play,direction,recognition_status,updated_at)
      VALUES(?,1,1,?,'标题','标题',?,?,?,?,'series-version')`).run(id, 'fixture-' + id, gameplay, label, direction, 'recognized');
    sqlite.prepare(`INSERT INTO article_organizer_records(id,series_id,issue_key,issue_no,issue_year,mark,numbers_json,pick_text,source_label,evidence_json,verification_status,article_id,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, id, year === null ? String(no) : `${year}-${no}`, no, year, mark, JSON.stringify(numbers), 'pick', label, '{"evidenceArticleIds":[1]}', status, article, 'old');
    sqlite.prepare(`INSERT INTO article_organizer_evidence(record_id,article_id,raw_title,pick_text,numbers_json,direction,evidence_hash,created_at)
      VALUES(?,?,'标题',?,?,?,'original','t')`).run(id, article, 'pick', JSON.stringify(numbers), direction);
    if (year !== null) addSnapshot(id, year, '2027-01-01T00:00:00Z', id * 10);
    return id;
  }
  function addSnapshot(id: number, year: number, capturedAt: string, snapshotId: number) {
    sqlite.prepare(`INSERT INTO article_organizer_evidence_snapshots
      (id,record_id,source_id,column_id,issue_key,issue_no,issue_year,pick_text,numbers_json,direction,captured_at,raw_title,body_fragment,article_id,evidence_hash)
      SELECT ?,r.id,1,1,r.issue_key,r.issue_no,?,r.pick_text,r.numbers_json,s.direction,?,'',CAST(? AS INTEGER) || '年' || r.issue_no || '期',r.article_id,?
      FROM article_organizer_records r JOIN article_organizer_series s ON s.id=r.series_id WHERE r.id=?`)
      .run(snapshotId, year, capturedAt, year, 'snapshot-' + snapshotId, id);
  }
  function snapshot(id: number, year: number, capturedAt = '2026-12-20T01:00:00Z') {
    addSnapshot(id, year, capturedAt, id * 10 + 1);
  }
  function draw(year: number, no: number, numbers: unknown = [1, 2, 3, 4, 5, 6, 49], sourceVerified: number | null = 1) {
    sqlite.prepare(`INSERT INTO issues(lottery_id,issue_year,issue_no,draw_date,numbers_json,source_ref,updated_at,created_at,source_verified,status)
      VALUES(?,?,?,?,?,?,'draw-version','t',?,'source_reported')`)
      .run(LOTTERY_ID, year, no, `${year}-12-27`, JSON.stringify(numbers), 'source', sourceVerified);
  }
  let beforeBatch: (() => void) | undefined;
  let reads = 0;
  const writes: Array<{ sql: string; changes: number; rows: number }> = [];
  const db = {
    prepare(sql: string) {
      return { bind(...params: SQLInputValue[]) { return { sql, params, async all() {
        reads++; return { results: sqlite.prepare(sql).all(...params) };
      } }; } };
    },
    async batch(statements: Array<{ sql: string; params: SQLInputValue[] }>) {
      if (statements.some(({ sql }) => /(?:UPDATE article_organizer_records AS r|INSERT INTO article_organizer_draw_checks|DELETE FROM article_organizer_draw_checks)/u.test(sql))) beforeBatch?.();
      sqlite.exec('BEGIN');
      try {
        const result = statements.map(({ sql, params }) => {
          // D1 change metadata may include trigger writes. RETURNING only
          // contains rows affected directly by the statement.
          const before = Number(sqlite.prepare('SELECT total_changes() AS n').get()?.n);
          const results = sqlite.prepare(sql).all(...params);
          const changes = Number(sqlite.prepare('SELECT total_changes() AS n').get()?.n) - before;
          writes.push({ sql, changes, rows: results.length });
          return { success: true, results, meta: { changes } };
        });
        sqlite.exec('COMMIT');
        return result;
      } catch (error) { sqlite.exec('ROLLBACK'); throw error; }
    },
  } as unknown as Pick<D1Database, 'prepare' | 'batch'>;
  const result = (id: number) => sqlite.prepare('SELECT verification_status,verified_hit_count,evidence_json,issue_year FROM article_organizer_records WHERE id=?').get(id);
  return { sqlite, db, record, snapshot, addSnapshot, draw, result, writes, reads: () => reads, onBatch: (fn: () => void) => { beforeBatch = fn; } };
}

describe('affected draw reverification', () => {
  it('counts the returned record once even when a trigger adds changes', async () => {
    const f = fixture();
    try {
      const id = f.record();
      f.draw(2026, 361);
      f.sqlite.exec(`CREATE TABLE verification_audit (record_id INTEGER);
        CREATE TRIGGER audit_verification AFTER UPDATE OF verification_status ON article_organizer_records
        BEGIN INSERT INTO verification_audit VALUES(NEW.id),(NEW.id); END;`);
      expect(await reverifyAffectedDraws(f.db, [{ issueYear: 2026, issueNo: 361 }]))
        .toMatchObject({ updated: 1, concurrentChanges: 0 });
      expect(f.result(id)?.verification_status).toBe('verified_hit');
      const write = f.writes.find((w) => w.sql.includes('SET verification_status='));
      expect(write).toMatchObject({ rows: 1 });
      expect(write!.changes).toBeGreaterThan(1);
      expect(f.sqlite.prepare('SELECT count(*) AS n FROM verification_audit').get()?.n).toBe(2);
    } finally { f.sqlite.close(); }
  });

  it('limits sparse pages to exact record IDs, including year context writes', async () => {
    const f = fixture();
    try {
      const first = f.record();
      const outsidePage = f.record();
      const last = f.record();
      f.draw(2026, 361);
      const result = await reverifyAffectedDraws(f.db, [{ issueYear: 2026, issueNo: 361 }], {
        recordRange: { after: 0, through: last, ids: [first, last] },
      });
      expect(result.matchedRecords).toBe(2);
      expect(f.sqlite.prepare('SELECT count(*) AS n FROM draw_year_contexts WHERE record_id=?').get(outsidePage)?.n).toBe(0);
      expect(f.result(outsidePage)?.verification_status).toBe('unverified');
      await expect(reverifyAffectedDraws(f.db, [{ issueYear: 2026, issueNo: 361 }], {
        recordRange: { after: 0, through: last, ids: [first, first] },
      })).rejects.toThrow('invalid_draw_record_ids');
    } finally { f.sqlite.close(); }
  });
  it('uses only the unique matching issue section of the same source article for year context', async () => {
    const f = fixture();
    try {
      const good = f.record({ year: null });
      const neighboring = f.record({ year: null });
      const repeated = f.record({ year: null });
      const ids = [good, neighboring, repeated];
      for (const id of ids) {
        f.snapshot(id, 2026);
        f.sqlite.prepare("UPDATE article_organizer_records SET issue_key='361' WHERE id=?").run(id);
        f.sqlite.prepare("UPDATE article_organizer_evidence_snapshots SET issue_key='361',issue_year=NULL,raw_title='资料' WHERE record_id=?").run(id);
      }
      f.sqlite.prepare('UPDATE article_organizer_evidence_snapshots SET body_fragment=? WHERE record_id=?').run('pick-A', good);
      f.sqlite.prepare('UPDATE article_organizer_evidence_snapshots SET body_fragment=? WHERE record_id=?').run('pick-B', neighboring);
      f.sqlite.prepare('UPDATE article_organizer_evidence_snapshots SET body_fragment=? WHERE record_id=?').run('pick-C', repeated);
      f.sqlite.prepare('UPDATE articles SET body_text=? WHERE id=1').run('2026年361期:资料\npick-A\npick-C\npick-C\n362期:资料\npick-B');
      f.draw(2026, 361);
      expect(await reverifyAffectedDraws(f.db, [{ issueYear: 2026, issueNo: 361 }]))
        .toMatchObject({ identityBackfilled: 1, matchedRecords: 1, unresolvedLegacyRecords: 2, updated: 1 });
      expect(f.result(good)).toMatchObject({ issue_year: 2026, verification_status: 'verified_hit' });
      expect(f.result(neighboring)?.issue_year).toBeNull();
      expect(f.result(repeated)?.issue_year).toBeNull();
    } finally { f.sqlite.close(); }
  });

  it('uses a verified source time for same-day proof and keeps post-draw comparisons supplemental', async () => {
    const f = fixture();
    try {
      const before = f.record();
      f.sqlite.prepare(`INSERT INTO articles(id,lottery_id,collected_at,updated_at,content_hash,source_id,body_text,source_article_id,title,source_url) VALUES(2,?,?,?,?,1,?,'article-2','2026年361期','https://example.test/2')`)
        .run(LOTTERY_ID, '2026-12-27T14:00:00Z', '2026-12-27T14:00:00Z', 'hash-2', '2026年361期 pick');
      const after = f.record({ article: 2 });
      f.sqlite.prepare("UPDATE articles SET collected_at='2026-12-27T12:00:00Z',updated_at='2026-12-27T12:00:00Z',body_text='2026年361期 pick' WHERE id=1").run();
      f.sqlite.prepare("UPDATE article_organizer_evidence_snapshots SET body_fragment='2026年361期 pick' WHERE record_id IN (?,?)").run(before, after);
      f.draw(2026, 361);
      f.sqlite.prepare("UPDATE issues SET draw_time='2026-12-27T13:32:32Z',source_ref='https://macaumarksix.com/api/macaujc2.com'").run();
      expect(await reverifyAffectedDraws(f.db, [{ issueYear: 2026, issueNo: 361 }]))
        .toMatchObject({ updated: 1, supplementalUpdated: 1 });
      expect(f.result(before)?.verification_status).toBe('verified_hit');
      expect(f.result(after)?.verification_status).toBe('unverified');
      expect(f.sqlite.prepare('SELECT collection_timing FROM article_organizer_draw_checks WHERE record_id=?').get(after))
        .toMatchObject({ collection_timing: 'post_draw' });
    } finally { f.sqlite.close(); }
  });

  it('does not use an unverified or unknown-provenance time as pre-draw proof', async () => {
    for (const [verified, source] of [[0, 'https://macaumarksix.com/api/macaujc2.com'], [1, 'legacy:manual']] as const) {
      const f = fixture();
      try {
        const id = f.record();
        f.sqlite.prepare("UPDATE articles SET collected_at='2026-12-27T12:00:00Z',updated_at='2026-12-27T12:00:00Z',body_text='2026年361期 pick' WHERE id=1").run();
        f.sqlite.prepare("UPDATE article_organizer_evidence_snapshots SET body_fragment='2026年361期 pick' WHERE record_id=?").run(id);
        f.draw(2026, 361, [1,2,3,4,5,6,49], verified);
        f.sqlite.prepare('UPDATE issues SET draw_time=?,source_ref=?').run('2026-12-27T13:32:32Z', source);
        await reverifyAffectedDraws(f.db, [{ issueYear: 2026, issueNo: 361 }]);
        expect(f.result(id)?.verification_status).toBe('unverified');
      } finally { f.sqlite.close(); }
    }
  });

  it('backfills only a same-issue draw-date line matching the stored draw and exposes the current check', async () => {
    const f = fixture();
    try {
      const id = f.record({ year: null, article: null });
      f.snapshot(id, 2026, '2026-12-28T01:00:00Z');
      f.sqlite.prepare("UPDATE article_organizer_records SET issue_key='361' WHERE id=?").run(id);
      f.sqlite.prepare(`UPDATE article_organizer_evidence_snapshots SET issue_key='361',issue_year=NULL,
        body_fragment=? WHERE record_id=?`).run('361期:资料篇\n361期开奖时间2026年12月27 星期日）晚9:30开', id);
      f.draw(2026, 361);
      const issues = [{ issueYear: 2026, issueNo: 361 }];
      expect(await reverifyAffectedDraws(f.db, issues)).toMatchObject({ identityBackfilled: 1, supplementalUpdated: 1 });
      const visible = () => f.sqlite.prepare('SELECT * FROM article_organizer_draw_check_current WHERE record_id=?').get(id);
      expect(visible()).toMatchObject({ record_id: id, issue_year: 2026, check_status: 'verified_hit', collection_timing: 'unknown' });
      expect(f.sqlite.prepare('SELECT issue_key FROM article_organizer_evidence_snapshots WHERE record_id=?').get(id))
        .toMatchObject({ issue_key: '361' });
      f.sqlite.prepare("UPDATE article_organizer_records SET mark='conflict' WHERE id=?").run(id);
      expect(visible()).toBeUndefined();
    } finally { f.sqlite.close(); }
  });

  it('does not infer years from unrelated lines, mismatched dates or conflicting same-issue dates', async () => {
    const f = fixture();
    try {
      const fragments = [
        '361期:资料篇\n360期开奖时间2026年12月27 星期日',
        '361期:资料篇\n361期开奖时间2026年12月26 星期六',
        '361期:资料篇\n361期开奖时间2026年12月270 星期日',
        '361期:资料篇\n361期开奖时间2026年12月27 星期日\n361期开奖时间2026年12月26 星期六',
      ];
      const ids = fragments.map((fragment) => {
        const id = f.record({ year: null, article: null });
        f.snapshot(id, 2026);
        f.sqlite.prepare('UPDATE article_organizer_evidence_snapshots SET issue_year=NULL,body_fragment=? WHERE record_id=?').run(fragment, id);
        return id;
      });
      f.draw(2026, 361);
      expect(await reverifyAffectedDraws(f.db, [{ issueYear: 2026, issueNo: 361 }]))
        .toMatchObject({ identityBackfilled: 0, updated: 0, unresolvedLegacyRecords: 4 });
      for (const id of ids) expect(f.result(id)?.issue_year).toBeNull();
    } finally { f.sqlite.close(); }
  });

  it('persists proven year and canonical key without changing source snapshots', async () => {
    const f = fixture();
    try {
      const id = f.record({ year: null, article: null });
      f.snapshot(id, 2026);
      f.sqlite.prepare("UPDATE article_organizer_records SET issue_key='361' WHERE id=?").run(id);
      f.sqlite.prepare("UPDATE article_organizer_evidence_snapshots SET issue_key='361',issue_year=NULL WHERE record_id=?").run(id);
      f.draw(2026, 361);
      const issues = [{ issueYear: 2026, issueNo: 361 }];
      expect(await reverifyAffectedDraws(f.db, issues)).toMatchObject({ identityBackfilled: 1, identityCollisions: 0, updated: 1 });
      expect(f.sqlite.prepare('SELECT issue_year,issue_key,verification_status FROM article_organizer_records WHERE id=?').get(id))
        .toMatchObject({ issue_year: 2026, issue_key: '2026-361', verification_status: 'verified_hit' });
      expect(f.sqlite.prepare('SELECT issue_key,issue_year FROM article_organizer_evidence_snapshots WHERE record_id=?').get(id))
        .toMatchObject({ issue_key: '361', issue_year: null });
      expect(await reverifyAffectedDraws(f.db, issues)).toMatchObject({ identityBackfilled: 0, updated: 0, unchanged: 1 });
    } finally { f.sqlite.close(); }
  });

  it('refuses same-series collisions and rechecks evidence at write time', async () => {
    const f = fixture();
    try {
      const legacy = f.record({ year: null, article: null });
      f.snapshot(legacy, 2026);
      f.sqlite.prepare("UPDATE article_organizer_records SET issue_key='361' WHERE id=?").run(legacy);
      f.sqlite.prepare("UPDATE article_organizer_evidence_snapshots SET issue_key='361' WHERE record_id=?").run(legacy);
      const existing = f.record({ article: null });
      f.sqlite.prepare("UPDATE article_organizer_records SET series_id=?,issue_key='2026-361' WHERE id=?").run(legacy, existing);
      f.sqlite.prepare("UPDATE article_organizer_evidence_snapshots SET issue_key='2026-361' WHERE record_id=?").run(existing);
      f.draw(2026, 361);
      const issues = [{ issueYear: 2026, issueNo: 361 }];
      expect(await backfillProvenDrawIdentities(f.db, issues)).toMatchObject({ updated: 0, collisions: 1 });
      expect(await reverifyAffectedDraws(f.db, issues)).toMatchObject({ identityBackfilled: 0, identityCollisions: 1, updated: 0, skipped: 2 });
      expect(f.result(legacy)?.issue_year).toBeNull();
      f.sqlite.prepare('UPDATE article_organizer_records SET series_id=? WHERE id=?').run(existing, existing);
      f.onBatch(() => {
        f.sqlite.prepare("UPDATE article_organizer_evidence_snapshots SET body_fragment='361期' WHERE record_id=?").run(legacy);
      });
      expect(await backfillProvenDrawIdentities(f.db, issues)).toMatchObject({ updated: 0, concurrentChanges: 1 });
      expect(f.result(legacy)?.issue_year).toBeNull();
    } finally { f.sqlite.close(); }
  });

  it('requires source text to establish a year and rejects conflicting identity evidence', async () => {
    const f = fixture();
    try {
      const inferred = f.record();
      f.sqlite.prepare("UPDATE article_organizer_evidence_snapshots SET body_fragment='361期',raw_title='2026年资料' WHERE record_id=?").run(inferred);
      const conflicting = f.record({ year: null });
      f.snapshot(conflicting, 2026);
      f.addSnapshot(conflicting, 2025, '2026-12-20T00:00:00Z', conflicting * 10 + 2);
      const mismatchedKey = f.record({ year: null });
      f.snapshot(mismatchedKey, 2026);
      f.sqlite.prepare("UPDATE article_organizer_records SET issue_key='2025-361' WHERE id=?").run(mismatchedKey);
      f.sqlite.prepare("UPDATE article_organizer_evidence_snapshots SET issue_key='2025-361' WHERE record_id=?").run(mismatchedKey);
      const explicit = f.record({ year: null, article: null });
      f.snapshot(explicit, 2026);
      // A source header can establish the year even when the copied field is NULL.
      f.sqlite.prepare('UPDATE article_organizer_evidence_snapshots SET issue_year=NULL WHERE record_id=?').run(explicit);
      f.draw(2026, 361);
      expect(await reverifyAffectedDraws(f.db, [{ issueYear: 2026, issueNo: 361 }]))
        .toMatchObject({ matchedRecords: 1, updated: 1, unresolvedLegacyRecords: 3 });
      for (const id of [inferred, conflicting, mismatchedKey]) expect(f.result(id)?.verification_status).toBe('unverified');
      expect(f.result(explicit)).toMatchObject({ verification_status: 'verified_hit', issue_year: 2026 });
    } finally { f.sqlite.close(); }
  });

  it('does not use an undated snapshot or unrelated article as pre-draw proof', async () => {
    const f = fixture();
    try {
      const id = f.record();
      f.snapshot(id, 2026);
      f.sqlite.prepare("UPDATE article_organizer_evidence_snapshots SET body_fragment='361期',raw_title='',issue_year=NULL WHERE id=?").run(id * 10 + 1);
      f.sqlite.prepare("UPDATE articles SET body_text='different article' WHERE id=1").run();
      f.draw(2026, 361);
      expect(await reverifyAffectedDraws(f.db, [{ issueYear: 2026, issueNo: 361 }]))
        .toMatchObject({ updated: 0, supplementalUpdated: 1, unprovenTiming: 1 });
      expect(f.result(id)?.verification_status).toBe('unverified');
      expect(f.sqlite.prepare('SELECT collection_timing FROM article_organizer_draw_checks WHERE record_id=?').get(id))
        .toMatchObject({ collection_timing: 'unknown' });
    } finally { f.sqlite.close(); }
  });

  it('keeps cross-site agreement provisional and removes it on conflicting evidence', async () => {
    const f = fixture();
    try {
      const id = f.record();
      f.draw(2026, 361, [1, 2, 3, 4, 5, 6, 49], null);
      const drawId = Number(f.sqlite.prepare('SELECT id FROM draw_results').get()?.id);
      const insert = f.sqlite.prepare(`INSERT INTO draw_source_corroborations
        (issue_id,lottery_id,issue_year,issue_no,draw_date,numbers_json,evidence_url,evidence_kind,reviewed_at)
        VALUES(?,?,2026,361,'2026-12-27',?,?,'public_corroboration','2026-12-28T00:00:00Z')`);
      const numbers = '[1,2,3,4,5,6,49]';
      insert.run(drawId, LOTTERY_ID, numbers, 'https://one.test/361');
      const issues = [{ issueYear: 2026, issueNo: 361 }];
      expect(await reverifyAffectedDraws(f.db, issues)).toMatchObject({ updated: 0, unknownCorroborationIssues: 1, skipped: 1 });
      insert.run(drawId, LOTTERY_ID, numbers, 'https://two.test/361');
      expect(await reverifyAffectedDraws(f.db, issues)).toMatchObject({ updated: 0, provisionalUpdated: 1, corroboratedIssues: 1 });
      expect(f.result(id)?.verification_status).toBe('unverified');
      expect(f.sqlite.prepare('SELECT source_verified FROM draw_results').get()).toMatchObject({ source_verified: null });
      expect(f.sqlite.prepare('SELECT check_status,source_unverified,collection_timing FROM article_organizer_draw_checks').get())
        .toMatchObject({ check_status: 'provisional_hit', source_unverified: 1, collection_timing: 'pre_draw' });
      expect(await reverifyAffectedDraws(f.db, issues)).toMatchObject({ provisionalUnchanged: 1 });
      insert.run(drawId, LOTTERY_ID, '[1,2,3,4,5,49,6]', 'https://three.test/361');
      expect(await reverifyAffectedDraws(f.db, issues)).toMatchObject({ updated: 0, conflictingCorroborationIssues: 1, skipped: 1 });
      expect(f.sqlite.prepare('SELECT * FROM article_organizer_draw_checks').all()).toHaveLength(0);
      expect(f.result(id)?.verification_status).toBe('unverified');
    } finally { f.sqlite.close(); }
  });

  it('fences a provisional write if public evidence changes during the batch', async () => {
    const f = fixture();
    try {
      f.record();
      f.draw(2026, 361, [1, 2, 3, 4, 5, 6, 49], 0);
      f.onBatch(() => {
        f.sqlite.prepare(`INSERT INTO draw_source_corroborations
          SELECT id,lottery_id,issue_year,issue_no,draw_date,'[1,2,3,4,5,6,48]',
            'https://one.test/361','public_corroboration','2026-12-28T00:00:00Z' FROM draw_results`).run();
      });
      expect(await reverifyAffectedDraws(f.db, [{ issueYear: 2026, issueNo: 361 }]))
        .toMatchObject({ provisionalUpdated: 0, concurrentChanges: 1 });
      expect(f.sqlite.prepare('SELECT * FROM article_organizer_draw_checks').all()).toHaveLength(0);
    } finally { f.sqlite.close(); }
  });

  it('uses play scope, exclusion and combination thresholds', () => {
    const play = (sourceLabel: string, gameplay = '号码', direction = '正选') => resolveReverificationPlay({ sourceLabel, gameplay, direction, subPlay: '' });
    expect(play('特码')).toEqual({ scope: 'seventh', requiredHitCount: 1 });
    expect(play('平码')).toEqual({ scope: 'front_six', requiredHitCount: 1 });
    expect(play('平码三中二')).toEqual({ scope: 'front_six', requiredHitCount: 2, selectionCount: 3 });
    expect(play('三肖', '生肖', '排除')).toBeUndefined();
    expect(play('全七位杀码', '号码', '排除')).toEqual({ scope: 'all_7', requiredHitCount: 1 });
    expect(play('单双', '单双')).toBeUndefined();
    expect(play('平特肖', '生肖')).toBeUndefined();
    expect(play('生肖号码组合', '生肖号码组合')).toBeUndefined();
    expect(play('未知', '待识别')).toBeUndefined();
  });

  it('updates only affected year and issue, preserves evidence and is idempotent', async () => {
    const f = fixture();
    try {
      const special = f.record();
      const front = f.record({ label: '平码', numbers: [49] });
      const combo = f.record({ label: '平码三中二', gameplay: '平码组合', numbers: [1, 2, 49] });
      const exclude = f.record({ label: '全七位杀码', direction: '排除', numbers: [48] });
      const otherYear = f.record({ year: 2025 });
      const otherIssue = f.record({ no: 360 });
      f.draw(2026, 361); f.draw(2025, 361, [1, 2, 3, 4, 5, 6, 48]);
      const summary = await reverifyAffectedDraws(f.db, [{ issueYear: 2026, issueNo: 361 }]);
      expect(summary).toMatchObject({ matchedRecords: 4, updated: 4, skipped: 0 });
      expect(f.result(special)).toMatchObject({ verification_status: 'verified_hit', verified_hit_count: 1 });
      expect(f.result(front)).toMatchObject({ verification_status: 'verified_miss', verified_hit_count: 0 });
      expect(f.result(combo)).toMatchObject({ verification_status: 'verified_hit', verified_hit_count: 2 });
      expect(f.result(exclude)).toMatchObject({ verification_status: 'verified_hit', verified_hit_count: 0 });
      expect(f.result(otherYear)?.verification_status).toBe('unverified');
      expect(f.result(otherIssue)?.verification_status).toBe('unverified');
      expect(f.result(special)?.evidence_json).toBe('{"evidenceArticleIds":[1]}');
      expect(f.sqlite.prepare('SELECT evidence_hash FROM article_organizer_evidence WHERE record_id=?').get(special)?.evidence_hash).toBe('original');
      expect(await reverifyAffectedDraws(f.db, [{ issueYear: 2026, issueNo: 361 }])).toMatchObject({ updated: 0, unchanged: 4 });
    } finally { f.sqlite.close(); }
  });

  it('requires consistent explicit legacy year and pre-draw evidence', async () => {
    const f = fixture();
    try {
      const proven = f.record({ year: null, article: null }); f.snapshot(proven, 2026);
      const unknown = f.record({ year: null });
      const post = f.record({ article: null }); f.snapshot(post, 2026, '2026-12-28T00:00:00Z');
      const conflict = f.record({ mark: 'conflict' });
      f.draw(2026, 361);
      const result = await reverifyAffectedDraws(f.db, [{ issueYear: 2026, issueNo: 361 }]);
      expect(result).toMatchObject({ updated: 1, supplementalUpdated: 1, unresolvedLegacyRecords: 1, unprovenTiming: 1, skipped: 1 });
      expect(f.result(proven)).toMatchObject({ verification_status: 'verified_hit', issue_year: 2026 });
      for (const id of [unknown, post, conflict]) expect(f.result(id)?.verification_status).toBe('unverified');
      expect(f.sqlite.prepare('SELECT collection_timing,check_status FROM article_organizer_draw_checks WHERE record_id=?').get(post))
        .toMatchObject({ collection_timing: 'unknown', check_status: 'verified_hit' });
    } finally { f.sqlite.close(); }
  });

  it('does not overwrite a changed draw or record between read and write', async () => {
    const f = fixture();
    try {
      const id = f.record(); f.draw(2026, 361);
      f.onBatch(() => { f.sqlite.prepare('UPDATE issues SET numbers_json=? WHERE issue_year=2026').run('[1,2,3,4,5,6,48]'); });
      expect(await reverifyAffectedDraws(f.db, [{ issueYear: 2026, issueNo: 361 }])).toMatchObject({ updated: 0, concurrentChanges: 1 });
      expect(f.result(id)?.verification_status).toBe('unverified');
    } finally { f.sqlite.close(); }
  });

  it('stores post-draw and unknown checks separately and hides stale versions', async () => {
    const f = fixture();
    try {
      f.sqlite.prepare(`INSERT INTO articles(id,lottery_id,collected_at,updated_at,content_hash,source_id,source_article_id,title,source_url,body_text) VALUES(2,?,?,?,?,1,'article-2','2026年361期','https://example.test/2','2026年361期')`)
        .run(LOTTERY_ID, '2026-12-28T01:00:00Z', '2026-12-28T01:00:00Z', 'post-hash');
      const post = f.record({ article: 2 });
      const unknown = f.record({ article: null });
      f.draw(2026, 361);
      const issues = [{ issueYear: 2026, issueNo: 361 }];
      expect(await reverifyAffectedDraws(f.db, issues)).toMatchObject({ updated: 0, supplementalUpdated: 2, unprovenTiming: 2 });
      const current = (id: number) => f.sqlite.prepare('SELECT * FROM article_organizer_draw_check_current WHERE record_id=?').get(id);
      expect(current(post)).toMatchObject({ check_status: 'verified_hit', collection_timing: 'post_draw', hit_count: 1 });
      expect(current(unknown)).toMatchObject({ check_status: 'verified_hit', collection_timing: 'unknown' });
      for (const id of [post, unknown]) expect(f.result(id)?.verification_status).toBe('unverified');
      expect(await reverifyAffectedDraws(f.db, issues)).toMatchObject({ supplementalUpdated: 0, supplementalUnchanged: 2 });
      f.sqlite.prepare("UPDATE articles SET content_hash='changed' WHERE id=2").run();
      expect(current(post)).toBeUndefined();
      expect(current(unknown)).toBeDefined();
      expect(await reverifyAffectedDraws(f.db, issues)).toMatchObject({ supplementalUpdated: 1, supplementalUnchanged: 1 });
      expect(current(post)).toBeDefined();
      f.sqlite.prepare("UPDATE article_organizer_series SET updated_at='new-series' WHERE id=?").run(post);
      f.sqlite.prepare("UPDATE article_organizer_records SET updated_at='new-record' WHERE id=?").run(unknown);
      expect(current(post)).toBeUndefined(); expect(current(unknown)).toBeUndefined();
      await reverifyAffectedDraws(f.db, issues);
      f.sqlite.prepare("UPDATE issues SET updated_at='new-draw' WHERE issue_year=2026").run();
      expect(current(post)).toBeUndefined(); expect(current(unknown)).toBeUndefined();
    } finally { f.sqlite.close(); }
  });

  it('rejects a supplemental write if its source changes concurrently', async () => {
    const f = fixture();
    try {
      const id = f.record({ article: null }); f.draw(2026, 361);
      f.onBatch(() => { f.sqlite.prepare("UPDATE article_organizer_records SET evidence_json='{}' WHERE id=?").run(id); });
      expect(await reverifyAffectedDraws(f.db, [{ issueYear: 2026, issueNo: 361 }]))
        .toMatchObject({ supplementalUpdated: 0, concurrentChanges: 1 });
      expect(f.sqlite.prepare('SELECT * FROM article_organizer_draw_checks').all()).toHaveLength(0);
    } finally { f.sqlite.close(); }
  });

  it('stores only provisional comparisons for unverified sources and keeps unknown sources pending', async () => {
    const f = fixture();
    try {
      f.sqlite.prepare(`INSERT INTO articles(id,lottery_id,collected_at,updated_at,content_hash,source_id,source_article_id,title,source_url,body_text) VALUES(2,?,?,?,?,1,'article-2','2026年361期','https://example.test/2','2026年361期')`)
        .run(LOTTERY_ID, '2026-12-28T01:00:00Z', '2026-12-28T01:00:00Z', 'post-hash');
      const pre = f.record();
      const post = f.record({ article: 2 });
      const unknown = f.record({ article: null });
      f.draw(2026, 361, [1, 2, 3, 4, 5, 6, 49], 0);
      const issues = [{ issueYear: 2026, issueNo: 361 }];
      expect(await reverifyAffectedDraws(f.db, issues))
        .toMatchObject({ updated: 0, supplementalUpdated: 3, provisionalUpdated: 3, unverifiedDrawRecords: 3, skipped: 0 });
      for (const id of [pre, post, unknown]) expect(f.result(id)?.verification_status).toBe('unverified');
      const checks = f.sqlite.prepare('SELECT record_id,check_status,collection_timing,source_unverified FROM article_organizer_draw_check_current ORDER BY record_id').all();
      expect(checks).toEqual([
        { record_id: pre, check_status: 'provisional_hit', collection_timing: 'pre_draw', source_unverified: 1 },
        { record_id: post, check_status: 'provisional_hit', collection_timing: 'post_draw', source_unverified: 1 },
        { record_id: unknown, check_status: 'provisional_hit', collection_timing: 'unknown', source_unverified: 1 },
      ]);
      expect(await reverifyAffectedDraws(f.db, issues)).toMatchObject({ provisionalUpdated: 0, provisionalUnchanged: 3 });
      f.sqlite.prepare('UPDATE issues SET source_verified=NULL').run();
      expect(f.sqlite.prepare('SELECT * FROM article_organizer_draw_check_current').all()).toHaveLength(0);
      expect(await reverifyAffectedDraws(f.db, issues)).toMatchObject({ unverifiedDrawRecords: 3, updated: 0, supplementalUpdated: 0, skipped: 3 });
      f.sqlite.prepare('UPDATE issues SET source_verified=1').run();
      expect(await reverifyAffectedDraws(f.db, issues)).toMatchObject({ updated: 1, supplementalUpdated: 2, unverifiedDrawRecords: 0 });
      f.sqlite.prepare('UPDATE issues SET source_verified=0').run();
      expect(f.sqlite.prepare('SELECT * FROM article_organizer_draw_check_current').all()).toHaveLength(0);
    } finally { f.sqlite.close(); }
  });

  it('does not write when draw verification is revoked before the batch', async () => {
    const f = fixture();
    try {
      const id = f.record(); f.draw(2026, 361);
      f.onBatch(() => { f.sqlite.prepare('UPDATE issues SET source_verified=0').run(); });
      expect(await reverifyAffectedDraws(f.db, [{ issueYear: 2026, issueNo: 361 }]))
        .toMatchObject({ updated: 0, concurrentChanges: 1 });
      expect(f.result(id)?.verification_status).toBe('unverified');
    } finally { f.sqlite.close(); }
  });

  it('replaces supplemental display with the original result when pre-draw evidence is recovered', async () => {
    const f = fixture();
    try {
      const id = f.record({ article: null }); f.draw(2026, 361);
      const issues = [{ issueYear: 2026, issueNo: 361 }];
      expect(await reverifyAffectedDraws(f.db, issues)).toMatchObject({ supplementalUpdated: 1 });
      f.snapshot(id, 2026);
      expect(f.sqlite.prepare('SELECT * FROM article_organizer_draw_check_current WHERE record_id=?').get(id)).toBeUndefined();
      expect(await reverifyAffectedDraws(f.db, issues)).toMatchObject({ updated: 1, supplementalUpdated: 0 });
      expect(f.result(id)?.verification_status).toBe('verified_hit');
    } finally { f.sqlite.close(); }
  });

  it('skips invalid draws and unknown rules, validates input and avoids empty queries', async () => {
    const f = fixture();
    try {
      f.record(); f.record({ label: '特肖', gameplay: '生肖' }); f.draw(2026, 361, [1, 2, 3, 4, 5, 6, 6]);
      expect(await reverifyAffectedDraws(f.db, [])).toMatchObject({ requestedIssues: 0 });
      expect(f.reads()).toBe(0);
      await expect(reverifyAffectedDraws(f.db, [{ issueYear: 0, issueNo: 361 }])).rejects.toThrow('invalid_affected_draw_identity');
      expect(await reverifyAffectedDraws(f.db, [{ issueYear: 2026, issueNo: 361 }, { issueYear: 2026, issueNo: 361 }]))
        .toMatchObject({ requestedIssues: 1, updated: 0, skipped: 2 });
    } finally { f.sqlite.close(); }
  });
});
