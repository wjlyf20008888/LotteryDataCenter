import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { LOTTERY_ID } from '../src/domain';
import { resolveReverificationPlay, reverifyAffectedDraws } from '../src/draw-reverification';

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE sources(id INTEGER PRIMARY KEY,lottery_id TEXT);
    CREATE TABLE articles(id INTEGER PRIMARY KEY,lottery_id TEXT,collected_at TEXT,updated_at TEXT,content_hash TEXT,source_id INTEGER);
    CREATE TABLE article_organizer_series(id INTEGER PRIMARY KEY,source_id INTEGER,column_id INTEGER,gameplay TEXT,sub_play TEXT,direction TEXT,normalized_title TEXT,recognition_status TEXT,updated_at TEXT);
    CREATE TABLE article_organizer_records(id INTEGER PRIMARY KEY,series_id INTEGER,issue_key TEXT,issue_no INTEGER,issue_year INTEGER,issue_epoch INTEGER,mark TEXT,numbers_json TEXT,pick_text TEXT,source_label TEXT,evidence_json TEXT,verification_status TEXT,verified_hit_count INTEGER,article_id INTEGER,updated_at TEXT);
    CREATE TABLE article_organizer_evidence_snapshots(id INTEGER PRIMARY KEY,record_id INTEGER,source_id INTEGER,column_id INTEGER,issue_key TEXT,issue_no INTEGER,issue_year INTEGER,pick_text TEXT,numbers_json TEXT,direction TEXT,captured_at TEXT);
    CREATE TABLE article_organizer_evidence(id INTEGER PRIMARY KEY,record_id INTEGER,payload TEXT);
    CREATE TABLE draw_results(lottery_id TEXT,issue_year INTEGER,issue_no INTEGER,draw_date TEXT,numbers_json TEXT,source_ref TEXT,updated_at TEXT,source_verified INTEGER,PRIMARY KEY(lottery_id,issue_year,issue_no));
  `);
  const migration = readFileSync(new URL('../migrations/0031_draw_results_by_year.sql', import.meta.url), 'utf8');
  const start = migration.indexOf('-- Derived results for records without proven pre-draw evidence.');
  if (start < 0) throw new Error('supplemental_migration_missing');
  sqlite.exec(migration.slice(start));
  sqlite.prepare('INSERT INTO sources VALUES(1,?)').run(LOTTERY_ID);
  sqlite.prepare('INSERT INTO articles VALUES(1,?,?,?,?,1)').run(LOTTERY_ID, '2026-12-20T01:00:00Z', '2026-12-20T01:00:00Z', 'hash');
  let nextId = 0;
  function record(options: { year?: number | null; no?: number; label?: string; gameplay?: string; direction?: string; numbers?: number[]; mark?: string; article?: number | null; status?: string } = {}) {
    const id = ++nextId;
    const { year = 2026, no = 361, label = '特码', gameplay = '号码', direction = '正选', numbers = [49], mark = 'observed', article = 1, status = 'unverified' } = options;
    sqlite.prepare("INSERT INTO article_organizer_series VALUES(?,1,1,?,?,?,? ,?,'series-version')")
      .run(id, gameplay, label, direction, '标题', 'recognized');
    sqlite.prepare('INSERT INTO article_organizer_records VALUES(?,?,?,?,?,NULL,?,?,?,?,?,?,NULL,?,?)')
      .run(id, id, `key-${id}`, no, year, mark, JSON.stringify(numbers), 'pick', label, '{"evidenceArticleIds":[1]}', status, article, 'old');
    sqlite.prepare('INSERT INTO article_organizer_evidence VALUES(?,?,?)').run(id, id, 'original');
    return id;
  }
  function snapshot(id: number, year: number, capturedAt = '2026-12-20T01:00:00Z') {
    sqlite.prepare(`INSERT INTO article_organizer_evidence_snapshots
      SELECT ?,r.id,1,1,r.issue_key,r.issue_no,?,r.pick_text,r.numbers_json,s.direction,?
      FROM article_organizer_records r JOIN article_organizer_series s ON s.id=r.series_id WHERE r.id=?`)
      .run(id, year, capturedAt, id);
  }
  function draw(year: number, no: number, numbers: unknown = [1, 2, 3, 4, 5, 6, 49], sourceVerified: number | null = 1) {
    sqlite.prepare('INSERT INTO draw_results VALUES(?,?,?,?,?,?,?,?)')
      .run(LOTTERY_ID, year, no, `${year}-12-27`, JSON.stringify(numbers), 'source', 'draw-version', sourceVerified);
  }
  let beforeBatch: (() => void) | undefined;
  let reads = 0;
  const db = {
    prepare(sql: string) {
      return { bind(...params: SQLInputValue[]) { return { sql, params, async all() {
        reads++; return { results: sqlite.prepare(sql).all(...params) };
      } }; } };
    },
    async batch(statements: Array<{ sql: string; params: SQLInputValue[] }>) {
      beforeBatch?.();
      return statements.map(({ sql, params }) => ({ success: true, meta: { changes: Number(sqlite.prepare(sql).run(...params).changes) } }));
    },
  } as unknown as Pick<D1Database, 'prepare' | 'batch'>;
  const result = (id: number) => sqlite.prepare('SELECT verification_status,verified_hit_count,evidence_json,issue_year FROM article_organizer_records WHERE id=?').get(id);
  return { sqlite, db, record, snapshot, draw, result, reads: () => reads, onBatch: (fn: () => void) => { beforeBatch = fn; } };
}

describe('affected draw reverification', () => {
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
      expect(f.sqlite.prepare('SELECT payload FROM article_organizer_evidence WHERE record_id=?').get(special)?.payload).toBe('original');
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
      expect(f.result(proven)).toMatchObject({ verification_status: 'verified_hit', issue_year: null });
      for (const id of [unknown, post, conflict]) expect(f.result(id)?.verification_status).toBe('unverified');
      expect(f.sqlite.prepare('SELECT collection_timing,check_status FROM article_organizer_draw_checks WHERE record_id=?').get(post))
        .toMatchObject({ collection_timing: 'unknown', check_status: 'verified_hit' });
    } finally { f.sqlite.close(); }
  });

  it('does not overwrite a changed draw or record between read and write', async () => {
    const f = fixture();
    try {
      const id = f.record(); f.draw(2026, 361);
      f.onBatch(() => { f.sqlite.prepare('UPDATE draw_results SET numbers_json=? WHERE issue_year=2026').run('[1,2,3,4,5,6,48]'); });
      expect(await reverifyAffectedDraws(f.db, [{ issueYear: 2026, issueNo: 361 }])).toMatchObject({ updated: 0, concurrentChanges: 1 });
      expect(f.result(id)?.verification_status).toBe('unverified');
    } finally { f.sqlite.close(); }
  });

  it('stores post-draw and unknown checks separately and hides stale versions', async () => {
    const f = fixture();
    try {
      f.sqlite.prepare('INSERT INTO articles VALUES(2,?,?,?,?,1)')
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
      f.sqlite.prepare("UPDATE draw_results SET updated_at='new-draw' WHERE issue_year=2026").run();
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
      f.sqlite.prepare('INSERT INTO articles VALUES(2,?,?,?,?,1)')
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
      f.sqlite.prepare('UPDATE draw_results SET source_verified=NULL').run();
      expect(f.sqlite.prepare('SELECT * FROM article_organizer_draw_check_current').all()).toHaveLength(0);
      expect(await reverifyAffectedDraws(f.db, issues)).toMatchObject({ unverifiedDrawRecords: 3, updated: 0, supplementalUpdated: 0, skipped: 3 });
      f.sqlite.prepare('UPDATE draw_results SET source_verified=1').run();
      expect(await reverifyAffectedDraws(f.db, issues)).toMatchObject({ updated: 1, supplementalUpdated: 2, unverifiedDrawRecords: 0 });
      f.sqlite.prepare('UPDATE draw_results SET source_verified=0').run();
      expect(f.sqlite.prepare('SELECT * FROM article_organizer_draw_check_current').all()).toHaveLength(0);
    } finally { f.sqlite.close(); }
  });

  it('does not write when draw verification is revoked before the batch', async () => {
    const f = fixture();
    try {
      const id = f.record(); f.draw(2026, 361);
      f.onBatch(() => { f.sqlite.prepare('UPDATE draw_results SET source_verified=0').run(); });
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
