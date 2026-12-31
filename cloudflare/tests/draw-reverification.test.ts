import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { LOTTERY_ID } from '../src/domain';
import { backfillProvenDrawIdentities, resolveReverificationPlay, reverifyAffectedDraws } from '../src/draw-reverification';

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE sources(id INTEGER PRIMARY KEY,lottery_id TEXT);
    CREATE TABLE articles(id INTEGER PRIMARY KEY,lottery_id TEXT,collected_at TEXT,updated_at TEXT,content_hash TEXT,source_id INTEGER,
      source_column_id INTEGER,issue_no INTEGER,title TEXT,source_article_id TEXT,source_url TEXT,body_text TEXT DEFAULT '2026年361期');
    CREATE TABLE article_organizer_series(id INTEGER PRIMARY KEY,source_id INTEGER,column_id INTEGER,gameplay TEXT,sub_play TEXT,direction TEXT,normalized_title TEXT,recognition_status TEXT,updated_at TEXT);
    CREATE TABLE article_organizer_records(id INTEGER PRIMARY KEY,series_id INTEGER,issue_key TEXT,issue_no INTEGER,issue_year INTEGER,issue_epoch INTEGER,mark TEXT,numbers_json TEXT,pick_text TEXT,source_label TEXT,evidence_json TEXT,verification_status TEXT,verified_hit_count INTEGER,article_id INTEGER,updated_at TEXT);
    CREATE TABLE article_organizer_evidence_snapshots(id INTEGER PRIMARY KEY,record_id INTEGER,source_id INTEGER,column_id INTEGER,issue_key TEXT,issue_no INTEGER,issue_year INTEGER,issue_epoch INTEGER,pick_text TEXT,numbers_json TEXT,direction TEXT,captured_at TEXT,raw_title TEXT,body_fragment TEXT,article_id INTEGER);
    CREATE TABLE article_organizer_evidence(id INTEGER PRIMARY KEY,record_id INTEGER,payload TEXT);
    CREATE TABLE issues(id INTEGER PRIMARY KEY,lottery_id TEXT,issue_year INTEGER,issue_no INTEGER,draw_date TEXT,status TEXT,draw_time TEXT,source_verified INTEGER,numbers_json TEXT,source_ref TEXT,updated_at TEXT,source_id INTEGER,created_at TEXT);
    CREATE TABLE collection_issue_state(lottery_id TEXT PRIMARY KEY,issue_no INTEGER,latest_draw_issue INTEGER,
      open_time TEXT,observed_at TEXT,status TEXT,source TEXT);
    CREATE TABLE draw_results(id INTEGER PRIMARY KEY,lottery_id TEXT,issue_year INTEGER,issue_no INTEGER,draw_date TEXT,numbers_json TEXT,source_ref TEXT,updated_at TEXT,source_verified INTEGER,draw_time TEXT,UNIQUE(lottery_id,issue_year,issue_no));
  `);
  const migration = readFileSync(new URL('../migrations/0031_draw_results_by_year.sql', import.meta.url), 'utf8');
  const start = migration.indexOf('-- Derived results for records without proven pre-draw evidence.');
  if (start < 0) throw new Error('supplemental_migration_missing');
  sqlite.exec(migration.slice(start));
  sqlite.exec(readFileSync(new URL('../migrations/0032_draw_source_corroborations.sql', import.meta.url), 'utf8'));
  const contextMigration = readFileSync(new URL('../migrations/0035_draw_recheck_context_cache.sql', import.meta.url), 'utf8');
  const contextStart = contextMigration.indexOf('-- Source-context cache.');
  if (contextStart < 0) throw new Error('draw_context_migration_missing');
  sqlite.exec(contextMigration.slice(contextStart));
  sqlite.exec(readFileSync(new URL('../migrations/0036_draw_sequence_dependencies.sql', import.meta.url), 'utf8'));
  sqlite.exec(readFileSync(new URL('../migrations/0037_draw_sequence_bounds.sql', import.meta.url), 'utf8'));
  sqlite.exec(readFileSync(new URL('../migrations/0038_draw_year_evidence_cache.sql', import.meta.url), 'utf8'));
  sqlite.exec(readFileSync(new URL('../migrations/0039_draw_recheck_progress.sql', import.meta.url), 'utf8'));
  sqlite.prepare('INSERT INTO sources VALUES(1,?)').run(LOTTERY_ID);
  sqlite.prepare(`INSERT INTO articles(id,lottery_id,collected_at,updated_at,content_hash,source_id,title,source_column_id,source_article_id) VALUES(1,?,?,?,?,1,'fixture',1,'article-1')`).run(LOTTERY_ID, '2026-12-20T01:00:00Z', '2026-12-20T01:00:00Z', 'hash');
  let nextId = 0;
  function record(options: { year?: number | null; no?: number; label?: string; gameplay?: string; direction?: string; numbers?: number[]; mark?: string; article?: number | null; status?: string } = {}) {
    const id = ++nextId;
    const { year = 2026, no = 361, label = '特码', gameplay = '号码', direction = '正选', numbers = [49], mark = 'observed', article = 1, status = 'unverified' } = options;
    sqlite.prepare("INSERT INTO article_organizer_series VALUES(?,1,1,?,?,?,? ,?,'series-version')")
      .run(id, gameplay, label, direction, '标题', 'recognized');
    sqlite.prepare('INSERT INTO article_organizer_records VALUES(?,?,?,?,?,NULL,?,?,?,?,?,?,NULL,?,?)')
      .run(id, id, `key-${id}`, no, year, mark, JSON.stringify(numbers), 'pick', label, '{"evidenceArticleIds":[1]}', status, article, 'old');
    sqlite.prepare('INSERT INTO article_organizer_evidence VALUES(?,?,?)').run(id, id, 'original');
    // Stored issue_year alone can come from the archive date. Supply an
    // explicit source header for the records intended to have proven identity.
    if (year !== null) addSnapshot(id, year, '2027-01-01 00:00:00', id * 10);
    return id;
  }
  function addSnapshot(id: number, year: number, capturedAt: string, snapshotId: number) {
    sqlite.prepare(`INSERT INTO article_organizer_evidence_snapshots(id,record_id,source_id,column_id,issue_key,issue_no,issue_year,pick_text,numbers_json,direction,captured_at,raw_title,body_fragment,article_id)
      SELECT ?,r.id,1,1,r.issue_key,r.issue_no,?,r.pick_text,r.numbers_json,s.direction,?,'',CAST(? AS INTEGER) || '年' || r.issue_no || '期',r.article_id
      FROM article_organizer_records r JOIN article_organizer_series s ON s.id=r.series_id WHERE r.id=?`)
      .run(snapshotId, year, capturedAt, year, id);
  }
  function snapshot(id: number, year: number, capturedAt = '2026-12-20T01:00:00Z') {
    addSnapshot(id, year, capturedAt, id * 10 + 1);
  }
  function draw(year: number, no: number, numbers: unknown = [1, 2, 3, 4, 5, 6, 49], sourceVerified: number | null = 1) {
    const id = Number(sqlite.prepare('INSERT INTO issues(lottery_id,issue_year,issue_no) VALUES(?,?,?)').run(LOTTERY_ID, year, no).lastInsertRowid);
    sqlite.prepare('INSERT INTO draw_results(id,lottery_id,issue_year,issue_no,draw_date,numbers_json,source_ref,updated_at,source_verified) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(id, LOTTERY_ID, year, no, `${year}-12-27`, JSON.stringify(numbers), 'https://macaumarksix.com/api/macaujc2.com', 'draw-version', sourceVerified);
  }
  let beforeBatch: (() => void) | undefined;
  let reads = 0;
  let contextClaims = 0;
  const writes: Array<{ sql: string; params: SQLInputValue[]; changes: number; rows: number }> = [];

  const db = {
    prepare(sql: string) {
      return { bind(...params: SQLInputValue[]) { return { sql, params, async all() {
        reads++; return { results: sqlite.prepare(sql).all(...params) };
      } }; } };
    },
    async batch(statements: Array<{ sql: string; params: SQLInputValue[] }>) {
      contextClaims += statements.filter(({ sql }) => /INSERT INTO draw_year_contexts/u.test(sql)).length;
      if (statements.some(({ sql }) => /(?:UPDATE article_organizer_records AS r|INSERT INTO article_organizer_draw_pre_evidence|INSERT INTO article_organizer_draw_checks|DELETE FROM article_organizer_draw_checks)/u.test(sql))) beforeBatch?.();
      sqlite.exec('BEGIN');
      try {
        const results = statements.map(({ sql, params }) => {
          const before = Number(sqlite.prepare('SELECT total_changes() AS n').get()?.n);
          const results = sqlite.prepare(sql).all(...params);
          const changes = Number(sqlite.prepare('SELECT total_changes() AS n').get()?.n) - before;
          writes.push({ sql, params, changes, rows: results.length });
          return { success: true, results, meta: { changes } };
        });
        sqlite.exec('COMMIT');
        return results;
      } catch (error) { sqlite.exec('ROLLBACK'); throw error; }
    },
  } as unknown as Pick<D1Database, 'prepare' | 'batch'>;
  const result = (id: number) => sqlite.prepare('SELECT verification_status,verified_hit_count,evidence_json,issue_year FROM article_organizer_records WHERE id=?').get(id);
  return { sqlite, db, record, snapshot, addSnapshot, draw, result, writes, reads: () => reads, contextClaims: () => contextClaims,
    onBatch: (fn: () => void) => { beforeBatch = fn; } };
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


  function anchoredFixture() {
    const f = fixture();
    const id = f.record({ year: null, no: 361 });
    f.snapshot(id, 2026);
    f.sqlite.prepare("UPDATE article_organizer_records SET issue_key='361' WHERE id=?").run(id);
    f.sqlite.prepare(`UPDATE article_organizer_evidence_snapshots SET issue_key='361',issue_year=NULL,
      raw_title='',body_fragment='361期【pick】开 49 准' WHERE record_id=?`).run(id);
    f.sqlite.prepare(`UPDATE articles SET source_column_id=1,issue_no=362,title='362期 号码',source_article_id='article-1',
      body_text=?,collected_at='2026-12-28T01:00:00Z',updated_at='2026-12-28T01:00:00Z' WHERE id=1`)
      .run('362期: new\n361期【pick】开 49 准\n360期【other】开 17 准');
    f.draw(2026, 361, [1,2,3,4,5,6,49], 0);
    f.draw(2026, 360, [1,2,3,4,5,6,17], 0);
    f.sqlite.prepare("UPDATE draw_results SET draw_time='2026-12-27T13:32:32Z' WHERE issue_no=361").run();
    f.sqlite.prepare("UPDATE draw_results SET draw_date='2026-12-26',draw_time='2026-12-26T13:32:32Z' WHERE issue_no=360").run();
    f.sqlite.prepare(`INSERT INTO collection_issue_state VALUES(?,362,361,'2026-12-27T13:32:32Z',
      '2026-12-28T01:00:00Z','confirmed','https://macaumarksix.com/api/macaujc2.com')`).run(LOTTERY_ID);
    return { ...f, id };
  }
  it('invalidates sequence proof when its anchor or an adjacent draw changes', async () => {
    for (const change of [
      "UPDATE collection_issue_state SET status='stale'",
      "UPDATE draw_results", // The view is read-only, so mutate the underlying issue below.
    ]) {
      const f = anchoredFixture();
      try {
        expect(await backfillProvenDrawIdentities(f.db, [{ issueYear: 2026, issueNo: 361 }])).toMatchObject({ updated: 1 });
        if (change.startsWith('UPDATE draw_results')) {
          f.sqlite.prepare("UPDATE issues SET numbers_json='[1,2,3,4,5,6,18]' WHERE id IN (SELECT id FROM draw_results WHERE issue_no=360)").run();
        } else f.sqlite.exec(change);
        expect(f.sqlite.prepare('SELECT valid,revision FROM article_organizer_year_evidence_cache WHERE record_id=?').get(f.id), change)
          .toMatchObject({ valid: 0, revision: 1 });
      } finally { f.sqlite.close(); }
    }
  });
  it('does not publish or mark a sequence result after its cache was invalidated and rebuilt', async () => {
    const f = anchoredFixture();
    try {
      const { id } = f;
      let rebuilt = false;
      const racing = {
        prepare: f.db.prepare.bind(f.db),
        async batch(statements: D1PreparedStatement[]) {
          if (!rebuilt && statements.some((s) => (s as unknown as { sql: string }).sql.includes('UPDATE article_organizer_year_evidence_cache AS y'))) {
            rebuilt = true;
            f.sqlite.prepare('UPDATE article_organizer_year_evidence_cache SET valid=0,revision=revision+1 WHERE record_id=?').run(id);
            f.sqlite.prepare('UPDATE article_organizer_year_evidence_cache SET valid=1,sequence_checked=0 WHERE record_id=?').run(id);
          }
          return f.db.batch(statements);
        },
      } as Pick<D1Database, 'prepare' | 'batch'>;
      const issues = [{ issueYear: 2026, issueNo: 361 }];
      expect(await backfillProvenDrawIdentities(racing, issues)).toMatchObject({ updated: 0 });
      expect(rebuilt).toBe(true);
      expect(f.sqlite.prepare('SELECT resolved_year,sequence_checked,revision FROM article_organizer_year_evidence_cache WHERE record_id=?')
        .get(id)).toMatchObject({ resolved_year: null, sequence_checked: 0, revision: 1 });
      expect(await backfillProvenDrawIdentities(f.db, issues)).toMatchObject({ updated: 1 });
    } finally { f.sqlite.close(); }
  });
  it('uses the same source context for timing reads and write fences', async () => {
    const f = fixture();
    try {
      const id = f.record({ year: null, article: null });
      f.snapshot(id, 2026);
      f.sqlite.prepare("UPDATE article_organizer_records SET issue_key='361' WHERE id=?").run(id);
      f.sqlite.prepare(`UPDATE article_organizer_evidence_snapshots SET issue_key='361',issue_year=NULL,
        raw_title='',body_fragment='pick',article_id=1 WHERE record_id=?`).run(id);
      f.sqlite.prepare('UPDATE articles SET body_text=? WHERE id=1').run('2026年361期: pick');
      f.draw(2026, 361);
      expect(await reverifyAffectedDraws(f.db, [{ issueYear: 2026, issueNo: 361 }])).toMatchObject({ identityBackfilled: 1, updated: 1, concurrentChanges: 0 });
      expect(f.sqlite.prepare('SELECT source_kind,valid FROM article_organizer_draw_pre_evidence WHERE record_id=?').get(id))
        .toMatchObject({ source_kind: 'snapshot', valid: 1 });
    } finally { f.sqlite.close(); }
  });
  it('claims only the selected nonadjacent records in bounded context batches', async () => {
    const f = fixture();
    try {
      const all = Array.from({ length: 102 }, () => f.record());
      const selected = all.filter((_, index) => index % 2 === 0);
      f.draw(2026, 361);
      await reverifyAffectedDraws(f.db, [{ issueYear: 2026, issueNo: 361 }], { recordIds: selected });
      expect(f.contextClaims()).toBe(2);
      const cached = f.sqlite.prepare('SELECT record_id FROM draw_year_contexts ORDER BY record_id').all()
        .map((row) => row.record_id);
      expect(cached).toEqual(selected);
    } finally { f.sqlite.close(); }
  });
  it('limits sparse ranges to their exact IDs, including context writes', async () => {
    const f = fixture();
    try {
      const first = f.record(), outside = f.record(), last = f.record();
      f.draw(2026, 361);
      const issues = [{ issueYear: 2026, issueNo: 361 }];
      const result = await reverifyAffectedDraws(f.db, issues, { recordRange: { after: 0, through: last, ids: [first, last] } });
      expect(result.matchedRecords).toBe(2);
      expect(f.sqlite.prepare('SELECT count(*) AS n FROM draw_year_contexts WHERE record_id=?').get(outside)?.n).toBe(0);
      expect(f.result(outside)?.verification_status).toBe('unverified');
      await expect(reverifyAffectedDraws(f.db, issues, { recordRange: { after: 0, through: last, ids: [first, first] } }))
        .rejects.toThrow('invalid_draw_record_ids');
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

  it('uses a confirmed current issue and matching adjacent draws for legacy identity', async () => {
    const f = anchoredFixture();
    try {
      const issues = [{ issueYear: 2026, issueNo: 361 }];
      expect(await backfillProvenDrawIdentities(f.db, issues)).toMatchObject({ updated: 1 });
      expect(f.result(f.id)?.issue_year).toBe(2026);
    } finally { f.sqlite.close(); }
  });

  it('does not infer a year from a lone block or uncorroborated adjacent draw', async () => {
    const f = fixture();
    try {
      const id = f.record({ year: null }); f.snapshot(id, 2026);
      f.sqlite.prepare("UPDATE article_organizer_records SET issue_key='361' WHERE id=?").run(id);
      f.sqlite.prepare(`UPDATE article_organizer_evidence_snapshots SET issue_key='361',issue_year=NULL,
        raw_title='',body_fragment='361期: pick' WHERE record_id=?`).run(id);
      f.sqlite.prepare(`UPDATE articles SET source_column_id=1,issue_no=362,title='362期 号码',source_article_id='article-1',
        body_text=?,collected_at='2026-12-28T01:00:00Z' WHERE id=1`).run('362期: new\n361期: pick');
      f.draw(2026, 361, [1,2,3,4,5,6,49], 0); f.draw(2026, 360, [1,2,3,4,5,6,49], 0);
      expect(await backfillProvenDrawIdentities(f.db, [{ issueYear: 2026, issueNo: 361 }])).toMatchObject({ updated: 0 });
      expect(f.result(id)?.issue_year).toBeNull();
    } finally { f.sqlite.close(); }
  });

  it('anchors a block only to the immediately preceding year in the same original article', async () => {
    const f = fixture();
    try {
      const id = f.record({ year: null });
      f.snapshot(id, 2026);
      f.sqlite.prepare("UPDATE article_organizer_records SET issue_key='361' WHERE id=?").run(id);
      f.sqlite.prepare(`UPDATE article_organizer_evidence_snapshots SET issue_key='361',issue_year=NULL,
        raw_title='',body_fragment='361期: pick' WHERE record_id=?`).run(id);
      f.sqlite.prepare("UPDATE articles SET body_text=? WHERE id=1").run('2026年\n361期: pick');
      f.draw(2026, 361);
      const issues = [{ issueYear: 2026, issueNo: 361 }];
      expect(await reverifyAffectedDraws(f.db, issues)).toMatchObject({ identityBackfilled: 1, updated: 1 });
      expect(f.sqlite.prepare('SELECT source_kind,valid FROM article_organizer_draw_pre_evidence WHERE record_id=?').get(id))
        .toMatchObject({ source_kind: 'snapshot', valid: 1 });
    } finally { f.sqlite.close(); }
  });

  it('rejects a nearby year from another block, another article, or a repeated fragment', async () => {
    const f = fixture();
    try {
      const id = f.record({ year: null });
      f.snapshot(id, 2026);
      f.sqlite.prepare("UPDATE article_organizer_records SET issue_key='361' WHERE id=?").run(id);
      f.sqlite.prepare(`UPDATE article_organizer_evidence_snapshots SET issue_key='361',issue_year=NULL,
        raw_title='',body_fragment='361期: pick' WHERE record_id=?`).run(id);
      f.draw(2026, 361);
      const issues = [{ issueYear: 2026, issueNo: 361 }];
      for (const body of ['2026年\n360期: other\n361期: pick', '2026年\n361期: pick\n2025年\n361期: pick']) {
        f.sqlite.prepare('UPDATE articles SET body_text=? WHERE id=1').run(body);
        expect(await reverifyAffectedDraws(f.db, issues)).toMatchObject({ identityBackfilled: 0, updated: 0, unresolvedLegacyRecords: 1 });
      }
      f.sqlite.prepare('UPDATE articles SET body_text=? WHERE id=1').run('2026年\n361期: pick');
      f.sqlite.prepare('UPDATE article_organizer_evidence_snapshots SET article_id=999 WHERE record_id=?').run(id);
      expect(await reverifyAffectedDraws(f.db, issues)).toMatchObject({ identityBackfilled: 0, updated: 0, unresolvedLegacyRecords: 1 });
    } finally { f.sqlite.close(); }
  });

  it('uses an exact verified draw time and keeps unverified same-day timestamps uncertain', async () => {
    const f = fixture();
    try {
      const before = f.record({ article: null });
      const post = f.record({ article: 2 });
      f.sqlite.prepare('INSERT INTO articles(id,lottery_id,collected_at,updated_at,content_hash,source_id) VALUES(2,?,?,?,?,1)')
        .run(LOTTERY_ID, '2026-12-27T14:00:00Z', '2026-12-27T14:00:00Z', 'post');
      f.sqlite.prepare("UPDATE article_organizer_evidence_snapshots SET captured_at='2026-12-27T13:00:00Z' WHERE record_id=?").run(before);
      f.sqlite.prepare("UPDATE article_organizer_evidence_snapshots SET body_fragment='2026年361期' WHERE record_id=?").run(post);
      f.sqlite.prepare("UPDATE articles SET body_text='2026年361期' WHERE id=2").run();
      f.draw(2026, 361);
      f.sqlite.prepare("UPDATE draw_results SET draw_time='2026-12-27T13:30:00Z'").run();
      const issues = [{ issueYear: 2026, issueNo: 361 }];
      expect(await reverifyAffectedDraws(f.db, issues)).toMatchObject({ updated: 1, supplementalUpdated: 1 });
      expect(f.sqlite.prepare('SELECT collection_timing FROM article_organizer_draw_checks WHERE record_id=?').get(post))
        .toMatchObject({ collection_timing: 'post_draw' });
      f.sqlite.prepare('UPDATE draw_results SET source_verified=0').run();
      expect(await reverifyAffectedDraws(f.db, issues, { recordIds: [before] })).toMatchObject({ updated: 0 });
      expect(f.result(before)?.verification_status).toBe('unverified');
    } finally { f.sqlite.close(); }
  });

  it('withdraws only its own stale pre-draw result when the source proof disappears', async () => {
    const f = fixture();
    try {
      const managed = f.record({ article: null });
      const legacy = f.record({ article: null, status: 'verified_hit' });
      f.sqlite.prepare('UPDATE article_organizer_records SET verified_hit_count=1 WHERE id=?').run(legacy);
      f.sqlite.prepare("UPDATE article_organizer_evidence_snapshots SET captured_at='2026-12-20T01:00:00Z'").run();
      f.draw(2026, 361);
      const issues = [{ issueYear: 2026, issueNo: 361 }];
      await reverifyAffectedDraws(f.db, issues, { recordIds: [managed] });
      expect(f.result(managed)?.verification_status).toBe('verified_hit');
      f.sqlite.prepare('DELETE FROM article_organizer_evidence_snapshots WHERE record_id IN (?,?)').run(managed, legacy);
      await reverifyAffectedDraws(f.db, issues, { recordIds: [managed, legacy] });
      expect(f.result(managed)?.verification_status).toBe('unverified');
      expect(f.result(legacy)?.verification_status).toBe('verified_hit');
      expect(f.sqlite.prepare('SELECT valid FROM article_organizer_draw_pre_evidence WHERE record_id=?').get(managed))
        .toMatchObject({ valid: 0 });
    } finally { f.sqlite.close(); }
  });

  it('limits backfill and comparisons to explicit IDs and rejects oversized batches', async () => {
    const f = fixture();
    try {
      const selected = f.record({ year: null, article: null });
      const other = f.record({ year: null, article: null });
      f.snapshot(selected, 2026); f.snapshot(other, 2026); f.draw(2026, 361);
      const issues = [{ issueYear: 2026, issueNo: 361 }];
      const result = await reverifyAffectedDraws(f.db, issues, { recordIds: [selected, selected, 999] });
      expect(result.recordBatch).toEqual({ requestedIds: [selected, 999], processedIds: [selected],
        unresolvedIds: [], missingIds: [999], retryIds: [] });
      expect(f.result(other)?.issue_year).toBeNull();
      expect(f.sqlite.prepare('SELECT * FROM article_organizer_year_evidence_cache WHERE record_id=?').get(other)).toBeUndefined();
      expect(await backfillProvenDrawIdentities(f.db, issues, { recordIds: [] })).toMatchObject({ updated: 0 });
      await expect(reverifyAffectedDraws(f.db, issues, { recordIds: Array.from({ length: 101 }, (_, i) => i + 1) }))
        .rejects.toThrow('draw_reverification_record_batch_too_large');
      await expect(reverifyAffectedDraws(f.db, issues, { recordIds: [0] })).rejects.toThrow('invalid_draw_reverification_record_ids');
    } finally { f.sqlite.close(); }
  });

  it('caches ambiguous identities and invalidates them when snapshots or source text change', async () => {
    const f = fixture();
    try {
      const id = f.record({ year: null }); f.draw(2026, 361);
      const issues = [{ issueYear: 2026, issueNo: 361 }];
      expect((await reverifyAffectedDraws(f.db, issues, { recordIds: [id] })).recordBatch?.unresolvedIds).toEqual([id]);
      const cached = () => f.sqlite.prepare('SELECT valid,resolved_year FROM article_organizer_year_evidence_cache WHERE record_id=?').get(id);
      expect(cached()).toMatchObject({ valid: 1, resolved_year: null });
      f.snapshot(id, 2026);
      expect(cached()).toMatchObject({ valid: 0 });
      await reverifyAffectedDraws(f.db, issues, { recordIds: [id] });
      expect(cached()).toMatchObject({ valid: 1, resolved_year: 2026 });
      f.sqlite.prepare("UPDATE articles SET body_text='changed' WHERE id=1").run();
      // Backfill may detach the article in other workflows. This fixture retains it.
      expect(cached()).toMatchObject({ valid: 0 });
    } finally { f.sqlite.close(); }
  });

  it('anchors a year heading only to the immediately following unique source fragment', async () => {
    const f = fixture();
    try {
      const id = f.record({ year: null });
      f.snapshot(id, 2026);
      f.sqlite.prepare(`UPDATE article_organizer_evidence_snapshots SET issue_year=NULL,raw_title='',
        body_fragment='361期: pick' WHERE record_id=?`).run(id);
      f.sqlite.prepare('UPDATE articles SET body_text=? WHERE id=1').run('2025年\n361期: pick\nother');
      f.draw(2025, 361); f.draw(2026, 361);
      const issues = [{ issueYear: 2025, issueNo: 361 }, { issueYear: 2026, issueNo: 361 }];
      await reverifyAffectedDraws(f.db, issues, { recordIds: [id] });
      const cached = () => f.sqlite.prepare('SELECT resolved_year,valid FROM article_organizer_year_evidence_cache WHERE record_id=?').get(id);
      expect(cached()).toMatchObject({ resolved_year: 2025, valid: 1 });
      f.sqlite.prepare('UPDATE articles SET body_text=? WHERE id=1').run('2025年\nother\n361期: pick');
      expect(cached()).toMatchObject({ valid: 0 });
      expect((await reverifyAffectedDraws(f.db, issues, { recordIds: [id] })).recordBatch?.unresolvedIds).toEqual([id]);
    } finally { f.sqlite.close(); }
  });

  it('uses a verified draw time for same-day evidence and stores pre-draw proof separately', async () => {
    const f = fixture();
    try {
      const before = f.record({ article: null }); const after = f.record({ article: null });
      const uncertain = f.record({ article: null });
      f.snapshot(before, 2026, '2026-12-27T12:00:00Z');
      f.snapshot(after, 2026, '2026-12-27T14:00:00Z');
      f.snapshot(uncertain, 2026, '2026-12-27T13:00:00Z');
      f.draw(2026, 361);
      f.sqlite.prepare("UPDATE draw_results SET draw_time='2026-12-27T13:30:00Z'").run();
      const result = await reverifyAffectedDraws(f.db, [{ issueYear: 2026, issueNo: 361 }], { recordIds: [before, after, uncertain] });
      expect(result).toMatchObject({ updated: 2, supplementalUpdated: 1 });
      expect(f.sqlite.prepare('SELECT source_kind,valid FROM article_organizer_draw_pre_evidence WHERE record_id=?').get(before))
        .toMatchObject({ source_kind: 'snapshot', valid: 1 });
      expect(f.sqlite.prepare('SELECT collection_timing FROM article_organizer_draw_checks WHERE record_id=?').get(after))
        .toMatchObject({ collection_timing: 'unknown' });
      expect(f.sqlite.prepare('SELECT * FROM article_organizer_draw_pre_evidence WHERE record_id=?').get(after)).toBeUndefined();
    } finally { f.sqlite.close(); }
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
      expect(f.result(explicit)).toMatchObject({ verification_status: 'verified_hit', issue_year: null });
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
    expect(play('单双', '单双')).toEqual({ scope: 'seventh', requiredHitCount: 1 });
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
      expect(result).toMatchObject({ updated: 1, supplementalUpdated: 1, unresolvedLegacyRecords: 1, unprovenTiming: 1, skipped: 0 });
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
      f.sqlite.prepare('INSERT INTO articles(id,lottery_id,collected_at,updated_at,content_hash,source_id) VALUES(2,?,?,?,?,1)')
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

  it.each([1, 0])('blocks a supplemental write when matching pre-draw evidence arrives before the write (source_verified=%s)', async (verified) => {
    const f = fixture();
    try {
      const id = f.record({ article: null });
      f.draw(2026, 361, [1, 2, 3, 4, 5, 6, 49], verified);
      const issues = [{ issueYear: 2026, issueNo: 361 }];
      f.onBatch(() => {
        f.snapshot(id, 2026);
        // Keep the year fence valid to exercise the snapshot fence itself.
        f.sqlite.prepare('UPDATE article_organizer_year_evidence_cache SET valid=1,resolved_year=2026,sequence_checked=1 WHERE record_id=?').run(id);
      });
      const first = await reverifyAffectedDraws(f.db, issues);
      expect(first).toMatchObject({ updated: 0, supplementalUpdated: 0, concurrentChanges: 1 });
      expect(f.sqlite.prepare('SELECT * FROM article_organizer_draw_checks WHERE record_id=?').get(id)).toBeUndefined();
      expect(f.result(id)?.verification_status).toBe('unverified');
      const write = f.writes.find((w) => w.sql.includes('INSERT INTO article_organizer_draw_checks'));
      expect(write?.sql).toMatch(/pre_draw_snapshots AS MATERIALIZED/u);
      expect(write?.rows).toBe(0);

      f.onBatch(() => {});
      const second = await reverifyAffectedDraws(f.db, issues);
      if (verified === 1) {
        expect(second).toMatchObject({ updated: 1, supplementalUpdated: 0 });
        expect(f.result(id)?.verification_status).toBe('verified_hit');
      } else {
        expect(second).toMatchObject({ updated: 0, provisionalUpdated: 1 });
        expect(f.sqlite.prepare('SELECT collection_timing,check_status FROM article_organizer_draw_checks WHERE record_id=?').get(id))
          .toMatchObject({ collection_timing: 'pre_draw', check_status: 'provisional_hit' });
      }
    } finally { f.sqlite.close(); }
  });

  it.each([
    ['another source', 'source_id=2'],
    ['another column', 'column_id=2'],
    ['another issue', 'issue_no=360'],
    ['another year', 'issue_year=2025'],
    ['another key', "issue_key='other'"],
    ['another pick', "pick_text='other'"],
    ['other numbers', "numbers_json='[48]'"],
    ['another direction', "direction='排除'"],
    ['a post-draw timestamp', "captured_at='2026-12-28T01:00:00Z'"],
    ['an unzoned timestamp', "captured_at='2026-12-20 01:00:00'"],
  ])('allows the supplemental write when a late snapshot has %s', async (_name, change) => {
    const f = fixture();
    try {
      const id = f.record({ article: null });
      f.draw(2026, 361);
      f.onBatch(() => {
        f.snapshot(id, 2026);
        f.sqlite.prepare('UPDATE article_organizer_evidence_snapshots SET ' + change + ' WHERE id=?').run(id * 10 + 1);
        f.sqlite.prepare('UPDATE article_organizer_year_evidence_cache SET valid=1,resolved_year=2026,sequence_checked=1 WHERE record_id=?').run(id);
      });
      expect(await reverifyAffectedDraws(f.db, [{ issueYear: 2026, issueNo: 361 }]))
        .toMatchObject({ updated: 0, supplementalUpdated: 1, concurrentChanges: 0 });
      expect(f.sqlite.prepare('SELECT check_status,collection_timing FROM article_organizer_draw_checks WHERE record_id=?').get(id))
        .toMatchObject({ check_status: 'verified_hit', collection_timing: 'unknown' });
      expect(f.result(id)?.verification_status).toBe('unverified');
    } finally { f.sqlite.close(); }
  });

  // Python's SQLite exposes sqlite3_limit, which node:sqlite does not.
  // Opt in with DRAW_RECHECK_SQLITE_DEPTH=1 on Python 3.11 or newer.
  it.runIf(process.env.DRAW_RECHECK_SQLITE_DEPTH === '1')('executes the write fence with SQLite expression depth limited to 100', async () => {
    const replay = (f: ReturnType<typeof fixture>) => {
      const write = f.writes.find((w) => w.sql.includes('INSERT INTO article_organizer_draw_checks'));
      if (!write) throw new Error('missing_supplemental_write');
      const serializable = f.sqlite as DatabaseSync & { serialize(): Uint8Array };
      const input = JSON.stringify({ database: Buffer.from(serializable.serialize()).toString('base64'), sql: write.sql, params: write.params });
      const script = [
        'import base64, json, sqlite3, sys',
        'payload = json.load(sys.stdin.buffer)',
        "db = sqlite3.connect(':memory:')",
        "db.deserialize(base64.b64decode(payload['database']))",
        'db.setlimit(sqlite3.SQLITE_LIMIT_EXPR_DEPTH, 100)',
        "print(json.dumps(db.execute(payload['sql'], payload['params']).fetchall()))",
      ].join('\n');
      return JSON.parse(execFileSync('python', ['-c', script], { input, encoding: 'utf8' })) as number[][];
    };
    for (const late of [false, true]) {
      const f = fixture();
      try {
        const id = f.record({ article: null });
        f.draw(2026, 361);
        if (late) f.onBatch(() => {
          f.snapshot(id, 2026);
          f.sqlite.prepare('UPDATE article_organizer_year_evidence_cache SET valid=1,resolved_year=2026,sequence_checked=1 WHERE record_id=?').run(id);
        });
        await reverifyAffectedDraws(f.db, [{ issueYear: 2026, issueNo: 361 }]);
        expect(replay(f)).toEqual(late ? [] : [[id]]);
      } finally { f.sqlite.close(); }
    }
  });

  it('stores only provisional comparisons for unverified sources and keeps unknown sources pending', async () => {
    const f = fixture();
    try {
      f.sqlite.prepare('INSERT INTO articles(id,lottery_id,collected_at,updated_at,content_hash,source_id) VALUES(2,?,?,?,?,1)')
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
