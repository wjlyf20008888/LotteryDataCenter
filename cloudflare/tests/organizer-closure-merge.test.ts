import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
  planOrganizerClosureMerge, reviewOrganizerClosureCandidate, executeOrganizerClosureMerge, rollbackOrganizerClosureMerge,
} from '../src/organizer-closure-merge';
import { durableOrganizerClosureSql, visibleOrganizerSeries } from '../src/organizer-closure-visibility';

const migration = (name: string) => readFileSync(new URL('../migrations/' + name, import.meta.url), 'utf8');
function fixture() {
  const raw = new DatabaseSync(':memory:');
  raw.exec(`
    CREATE TABLE sources(id INTEGER PRIMARY KEY);
    CREATE TABLE source_columns(id INTEGER PRIMARY KEY);
    CREATE TABLE articles(id INTEGER PRIMARY KEY);
    CREATE TABLE article_organizer_inputs(article_id INTEGER PRIMARY KEY);
    INSERT INTO sources VALUES(1); INSERT INTO source_columns VALUES(2);
    INSERT INTO articles VALUES(11),(12),(13);
  `);
  raw.exec(migration('0024_article_organizer.sql'));
  const m25 = migration('0025_d1_resource_optimization.sql');
  raw.exec(m25.slice(m25.indexOf('CREATE TABLE IF NOT EXISTS article_organizer_frequency'),
    m25.indexOf('CREATE INDEX IF NOT EXISTS idx_article_organizer_frequency_order')));
  raw.exec(migration('0028_article_organizer_history.sql'));
  const m31 = migration('0031_draw_results_by_year.sql');
  raw.exec(m31.slice(m31.indexOf('CREATE TABLE article_organizer_draw_checks'),
    m31.indexOf('CREATE VIEW article_organizer_draw_check_current')));
  raw.exec(migration('0034_article_organizer_closure_merge.sql'));
  const series = raw.prepare(`INSERT INTO article_organizer_series
    (id,source_id,column_id,series_key,raw_title,normalized_title,gameplay,sub_play,direction,
      recognition_status,current_article_id,first_issue,last_issue,window_span,real_count,gap_count,is_ready,updated_at)
    VALUES(?,1,2,?,'挂牌','挂牌',?,?,'排除','recognized',11,353,362,10,2,8,0,'v1')`);
  series.run(1,'1|2|挂牌|生肖|排除','生肖','生肖·一肖');
  series.run(2,'1|2|挂牌|杀肖|排除','杀肖','杀肖·一肖');
  const record = raw.prepare(`INSERT INTO article_organizer_records
    (id,series_id,issue_no,issue_key,issue_epoch,issue_year,article_id,mark,missing_kind,
      numbers_json,pick_text,source_label,verification_status,evidence_json,updated_at)
    VALUES(?,?,?,?,?,?,?, ?,?,?,?,?,'unverified',?, 'r1')`);
  const add = (id: number, seriesId: number, issue: number, article: number | null, mark: string, pick: string, nums: string) =>
    record.run(id,seriesId,issue,'2026-' + issue,issue,2026,article,mark,
      mark === 'missing' ? 'not_collected' : null,nums,pick,mark === 'missing' ? '' : '杀一肖',
      JSON.stringify({ evidenceArticleIds: article === null ? [] : [article] }));
  add(101,1,362,11,'prediction','龙','[1,2]');
  add(102,2,362,11,'prediction','龙','[1,2]');
  add(103,1,361,null,'missing','','[]');
  add(104,2,361,12,'observed','马','[3,4]');
  add(105,2,360,13,'observed','羊','[4,5]');
  const evidence = raw.prepare(`INSERT INTO article_organizer_evidence
    (record_id,article_id,raw_title,pick_text,numbers_json,direction,evidence_hash,created_at)
    VALUES(?,?,'挂牌',?,?,'排除',?,'2026-01-01T00:00:00Z')`);
  const snapshot = raw.prepare(`INSERT INTO article_organizer_evidence_snapshots
    (record_id,source_id,column_id,issue_key,issue_no,issue_epoch,issue_year,article_id,raw_title,
      body_fragment,pick_text,numbers_json,direction,evidence_hash,captured_at)
    VALUES(?,1,2,?,?,?,2026,?,'挂牌','body',?,?,'排除',?,'2026-01-01T00:00:00Z')`);
  for (const [id,issue,article,pick,nums] of [
    [101,362,11,'龙','[1,2]'],[102,362,11,'龙','[1,2]'],
    [104,361,12,'马','[3,4]'],[105,360,13,'羊','[4,5]'],
  ] as const) {
    const h = 'hash-' + issue;
    evidence.run(id,article,pick,nums,h);
    snapshot.run(id,'2026-' + issue,issue,issue,article,pick,nums,h);
  }
  raw.prepare(`INSERT INTO article_organizer_frequency VALUES(1,'生肖','生肖·一肖','排除',9,1,'f1')`).run();
  let beforeBatch: (() => void) | undefined;
  const prepare = (sql: string, args: SQLInputValue[] = []): any => ({
    bind: (...values: SQLInputValue[]) => prepare(sql, values),
    first: async () => raw.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: raw.prepare(sql).all(...args) }),
    run: async () => ({ meta: raw.prepare(sql).run(...args) }),
    perform: () => raw.prepare(sql).run(...args),
  });
  const db = {
    prepare,
    batch: async (statements: ReturnType<typeof prepare>[]) => {
      const callback = beforeBatch; beforeBatch = undefined; callback?.();
      raw.exec('BEGIN IMMEDIATE');
      try {
        const results = statements.map(s => ({ meta: s.perform() }));
        raw.exec('COMMIT'); return results;
      } catch (error) { raw.exec('ROLLBACK'); throw error; }
    },
  } as unknown as D1Database;
  const state = () => Object.fromEntries([
    'article_organizer_series','article_organizer_records','article_organizer_evidence',
    'article_organizer_evidence_snapshots','article_organizer_frequency','article_organizer_draw_checks',
  ].map(table => [table,raw.prepare('SELECT * FROM ' + table + ' ORDER BY 1,2').all()]));
  return { raw, db, state, race: (f: () => void) => { beforeBatch = f; } };
}
const pair = { targetId: 1, duplicateId: 2 };
async function plan(db: D1Database) {
  const result = await planOrganizerClosureMerge(db,[pair]);
  expect(result.blocked).toEqual([]);
  expect(result.items).toHaveLength(1);
  return result.items[0];
}
describe('organizer closure merge', () => {
  it('reports structural identity separately from canonical gameplay aliases', async () => {
    const f = fixture();
    try {
      const safe = await reviewOrganizerClosureCandidate(f.db, pair);
      expect(safe.classification).toBe('safe_duplicate');
      expect(safe.identityComparison).toMatchObject({
        sameSource: true, sameColumn: true, sameNormalizedTitle: true,
        sameCanonicalGameplay: true, sameSubPlay: true, sameDirection: true,
      });

      f.raw.exec("UPDATE article_organizer_series SET sub_play='生肖·六肖' WHERE id=2");
      const differentSubPlay = await reviewOrganizerClosureCandidate(f.db, pair);
      expect(differentSubPlay).toMatchObject({ classification: 'different_identity', reason: 'identity_mismatch', canMerge: false });
      expect(differentSubPlay.identityComparison).toMatchObject({ sameCanonicalGameplay: true, sameSubPlay: false, sameDirection: true });

      f.raw.exec("UPDATE article_organizer_series SET sub_play='杀一肖',gameplay='波色' WHERE id=2");
      const differentGameplay = await reviewOrganizerClosureCandidate(f.db, pair);
      expect(differentGameplay.classification).toBe('different_identity');
      expect(differentGameplay.identityComparison).toMatchObject({ sameCanonicalGameplay: false, sameSubPlay: false });
    } finally { f.raw.close(); }
  });
  it('keeps same-identity content conflicts pending with a concrete reason', async () => {
    const f = fixture();
    try {
      f.raw.exec("UPDATE article_organizer_records SET pick_text='虎' WHERE id=102");
      const review = await reviewOrganizerClosureCandidate(f.db, pair);
      expect(review).toMatchObject({ classification: 'manual_pending_conflict', reviewStatus: 'manual_pending', canMerge: false, reason: 'record_value_conflict' });
      expect(review.identityComparison).toMatchObject({ sameCanonicalGameplay: true, sameSubPlay: true, sameDirection: true });
      expect(f.raw.prepare('SELECT count(*) AS count FROM article_organizer_closure_operations').get()).toMatchObject({ count: 0 });
      const planned = await planOrganizerClosureMerge(f.db, [pair]);
      expect(planned.items).toEqual([]);
      expect(planned.blocked).toEqual([{ ...pair, reason: 'record_value_conflict' }]);
    } finally { f.raw.close(); }
  });
  it('limits closure lookups to the requested records without hiding other identities', async () => {
    const f = fixture();
    try {
      await executeOrganizerClosureMerge(f.db, await plan(f.db));
      const scoped = (ids: number[]) => f.raw.prepare(durableOrganizerClosureSql(ids)).all().map(r => r.duplicate_id);
      expect(scoped([102])).toEqual([2]);
      expect(scoped([101])).toEqual([]);
      expect(scoped([])).toEqual([]);
      const seriesScoped = (ids: number[]) => f.raw.prepare(durableOrganizerClosureSql(undefined, ids)).all().map(r => r.duplicate_id);
      expect(seriesScoped([2])).toEqual([2]);
      expect(seriesScoped([1])).toEqual([]);
      expect(seriesScoped([])).toEqual([]);
      expect(() => durableOrganizerClosureSql(undefined, [0])).toThrow('invalid_closure_series_scope');
      expect(() => durableOrganizerClosureSql([0])).toThrow('invalid_closure_record_ids');
      f.raw.exec("UPDATE article_organizer_records SET pick_text='changed duplicate' WHERE id=102");
      expect(scoped([102])).toEqual([]);
      expect(seriesScoped([2])).toEqual([]);
      expect(f.raw.prepare(durableOrganizerClosureSql()).all().map(r => r.duplicate_id)).toEqual([]);
    } finally { f.raw.close(); }
  });
  it('backs up, fills gaps, copies history, retires the alias and reverses with stable original IDs', async () => {
    const f = fixture();
    try {
      const before = f.state(), p = await plan(f.db);
      expect(p).toMatchObject({ copiedRecords: 1, updatedRecords: 1, evidenceCount: 3, snapshotCount: 3 });
      const op = await executeOrganizerClosureMerge(f.db,p);
      expect(op).toMatchObject({ state: 'active', idempotent: false });
      expect(f.raw.prepare('SELECT duplicate_id,target_id,state FROM article_organizer_closure_hidden_series').get())
        .toMatchObject({ duplicate_id: 2, target_id: 1, state: 'active' });
      expect(f.raw.prepare(`SELECT s.id FROM article_organizer_series s WHERE ${visibleOrganizerSeries('s', true)} ORDER BY s.id`)
        .all().map(row => row.id)).toEqual([1]);
      expect(f.raw.prepare('SELECT id,mark FROM article_organizer_records WHERE series_id=1 AND issue_no=361').get())
        .toMatchObject({ id: 103, mark: 'observed' });
      expect(f.raw.prepare('SELECT count(*) n FROM article_organizer_records WHERE series_id=2').get()).toMatchObject({ n: 3 });
      // Only the current prediction contributes to the series frequency.
      const freq = JSON.parse(String(f.raw.prepare('SELECT frequency_json FROM article_organizer_series WHERE id=1').get()?.frequency_json));
      expect(freq.filter((x: {count: number}) => x.count > 0)).toEqual([{ number: 1, count: 1 }, { number: 2, count: 1 }]);
      expect(freq.find((x: {number: number}) => x.number === 4).count).toBe(0);
      expect(f.raw.prepare('SELECT number,count FROM article_organizer_frequency WHERE series_id=1 ORDER BY number').all())
        .toEqual([{ number: 1, count: 1 }, { number: 2, count: 1 }]);
      expect(await executeOrganizerClosureMerge(f.db,p)).toMatchObject({ operationId: op.operationId, idempotent: true });
      expect(await rollbackOrganizerClosureMerge(f.db,op)).toMatchObject({ state: 'rolled_back' });
      expect(f.state()).toEqual(before);
      expect(f.raw.prepare('SELECT count(*) n FROM article_organizer_closure_hidden_series').get()).toMatchObject({ n: 0 });
      expect(await rollbackOrganizerClosureMerge(f.db,op)).toMatchObject({ state: 'rolled_back', idempotent: true });
      expect((await plan(f.db)).planHash).not.toBe(p.planHash);
    } finally { f.raw.close(); }
  });
  it('rejects a changed record between planning and transaction without partial writes', async () => {
    const f = fixture();
    try {
      const p = await plan(f.db);
      f.race(() => f.raw.exec("UPDATE article_organizer_records SET pick_text='changed' WHERE id=105"));
      await expect(executeOrganizerClosureMerge(f.db,p)).rejects.toThrow();
      expect(f.raw.prepare('SELECT count(*) n FROM article_organizer_closure_operations').get()).toMatchObject({ n: 0 });
      expect(f.raw.prepare('SELECT count(*) n FROM article_organizer_records WHERE series_id=1').get()).toMatchObject({ n: 2 });
    } finally { f.raw.close(); }
  });
  it('keeps retirement on later target edits and refuses destructive rollback', async () => {
    const f = fixture();
    try {
      const p = await plan(f.db), op = await executeOrganizerClosureMerge(f.db,p);
      f.raw.exec("UPDATE article_organizer_records SET pick_text='newer' WHERE id=101");
      expect(f.raw.prepare('SELECT state FROM article_organizer_closure_hidden_series').get()).toMatchObject({ state: 'stale' });
      const visible = () => f.raw.prepare(`SELECT s.id FROM article_organizer_series s WHERE ${visibleOrganizerSeries('s', true)} ORDER BY s.id`)
        .all().map(row => row.id);
      expect(visible()).toEqual([1]);
      await expect(rollbackOrganizerClosureMerge(f.db,op)).rejects.toThrow('rollback_stale');
      expect(f.raw.prepare('SELECT pick_text FROM article_organizer_records WHERE id=101').get()).toMatchObject({ pick_text: 'newer' });
      expect((await planOrganizerClosureMerge(f.db,[pair])).blocked[0].reason).toBe('series_already_in_merge');
      f.raw.exec("UPDATE article_organizer_records SET pick_text='changed duplicate' WHERE id=102");
      expect(visible()).toEqual([1, 2]);
    } finally { f.raw.close(); }
  });
  it.each([
    ["UPDATE article_organizer_records SET pick_text='different' WHERE id=102", 'record_value_conflict'],
    ["UPDATE article_organizer_evidence_snapshots SET issue_year=NULL WHERE record_id=102", 'identity_or_evidence_unproven'],
    ["UPDATE article_organizer_series SET direction='正选' WHERE id=2", 'identity_mismatch'],
    ["INSERT INTO article_organizer_tombstones VALUES('1|2|挂牌|杀肖|排除',1,2,'now','admin','manual_delete')", 'tombstone_present'],
    ["UPDATE article_organizer_records SET mark='conflict' WHERE id=105", 'record_value_conflict'],
    ["UPDATE article_organizer_records SET pick_text='different' WHERE id=104", 'record_value_conflict'],
  ])('blocks unsafe evidence and identities: %s', async (change,reason) => {
    const f = fixture();
    try {
      f.raw.exec(change);
      const result = await planOrganizerClosureMerge(f.db,[pair]);
      expect(result.items).toEqual([]);
      expect(result.blocked[0].reason).toBe(reason);
    } finally { f.raw.close(); }
  });
  it('limits batches, disallows overlapping pairs and rejects unreviewed hashes', async () => {
    const f = fixture();
    try {
      await expect(planOrganizerClosureMerge(f.db,[])).rejects.toThrow('invalid_batch_size');
      await expect(planOrganizerClosureMerge(f.db,[pair,pair])).rejects.toThrow('overlapping_pairs');
      await expect(planOrganizerClosureMerge(f.db,[pair,pair,pair,pair])).rejects.toThrow('invalid_batch_size');
      await expect(executeOrganizerClosureMerge(f.db,{ ...pair,planHash: '0'.repeat(64) })).rejects.toThrow('plan_changed');
    } finally { f.raw.close(); }
  });
});

describe('local D1 closure merge', () => {
  it('executes and rolls back with the actual D1 batch implementation', async () => {
    const { getPlatformProxy, unstable_splitSqlQuery } = await import('wrangler');
    const { fileURLToPath } = await import('node:url');
    const platform = await getPlatformProxy<{ DB: D1Database }>({
      configPath: fileURLToPath(new URL('../wrangler.admin-local.toml', import.meta.url)),
      persist: false, remoteBindings: false,
    });
    const f = fixture(), db = platform.env.DB;
    try {
      const apply = async (sql: string) => {
        const statements = unstable_splitSqlQuery(sql);
        if (!statements.length) throw new Error('empty migration');
        await db.batch(statements.map(s => db.prepare(s)));
      };
      await apply(`CREATE TABLE sources(id INTEGER PRIMARY KEY);
        CREATE TABLE source_columns(id INTEGER PRIMARY KEY);
        CREATE TABLE articles(id INTEGER PRIMARY KEY);
        CREATE TABLE article_organizer_inputs(article_id INTEGER PRIMARY KEY);
        INSERT INTO sources VALUES(1); INSERT INTO source_columns VALUES(2);
        INSERT INTO articles VALUES(11),(12),(13);`);
      await apply(migration('0024_article_organizer.sql'));
      const m25 = migration('0025_d1_resource_optimization.sql');
      await apply(m25.slice(m25.indexOf('CREATE TABLE IF NOT EXISTS article_organizer_frequency'),
        m25.indexOf('CREATE INDEX IF NOT EXISTS idx_article_organizer_frequency_order')));
      await apply(migration('0028_article_organizer_history.sql'));
      const m31 = migration('0031_draw_results_by_year.sql');
      await apply(m31.slice(m31.indexOf('CREATE TABLE article_organizer_draw_checks'),
        m31.indexOf('CREATE VIEW article_organizer_draw_check_current')));
      await apply(migration('0034_article_organizer_closure_merge.sql'));
      for (const table of ['article_organizer_series','article_organizer_records','article_organizer_evidence',
        'article_organizer_evidence_snapshots','article_organizer_frequency']) {
        const rows = f.raw.prepare('SELECT * FROM ' + table).all();
        for (const row of rows) {
          const names = Object.keys(row);
          await db.prepare('INSERT INTO ' + table + '(' + names.join(',') + ') VALUES('
            + names.map(() => '?').join(',') + ')').bind(...Object.values(row)).run();
        }
      }
      const before = (await db.prepare('SELECT * FROM article_organizer_records ORDER BY id').all()).results;
      const p = await plan(db);
      const op = await executeOrganizerClosureMerge(db,p);
      expect(op.state).toBe('active');
      expect((await db.prepare('SELECT duplicate_id FROM article_organizer_closure_hidden_series').all()).results)
        .toEqual([{ duplicate_id: 2 }]);
      await rollbackOrganizerClosureMerge(db,op);
      expect((await db.prepare('SELECT * FROM article_organizer_records ORDER BY id').all()).results).toEqual(before);
    } finally { f.raw.close(); await platform.dispose(); }
  }, 60000);
});

describe('legacy closure evidence', () => {
  it('retains unknown years and current frequency, and restores the earliest snapshot on rollback', async () => {
    const f = fixture();
    try {
      f.raw.exec(`
        DELETE FROM article_organizer_records WHERE id=104;
        UPDATE article_organizer_records SET issue_no=100,issue_key='100',issue_epoch=NULL,issue_year=NULL WHERE id=105;
        UPDATE article_organizer_evidence_snapshots SET issue_no=100,issue_key='100',issue_epoch=NULL,issue_year=NULL WHERE record_id=105;
        UPDATE article_organizer_records SET issue_year=NULL,issue_epoch=NULL WHERE id IN (101,102);
        UPDATE article_organizer_evidence_snapshots SET issue_year=NULL,issue_epoch=NULL WHERE record_id IN (101,102);
        UPDATE article_organizer_evidence_snapshots SET captured_at='2025-12-01T00:00:00Z' WHERE record_id=102;
      `);
      const before = f.state(), p = await plan(f.db);
      const op = await executeOrganizerClosureMerge(f.db,p);
      expect(f.raw.prepare('SELECT issue_year FROM article_organizer_records WHERE series_id=1 AND issue_no=100').get())
        .toMatchObject({ issue_year: null });
      expect(f.raw.prepare('SELECT captured_at FROM article_organizer_evidence_snapshots WHERE record_id=101').get())
        .toMatchObject({ captured_at: '2025-12-01T00:00:00Z' });
      expect(f.raw.prepare('SELECT number,count FROM article_organizer_frequency WHERE series_id=1').all())
        .toEqual([{ number: 9, count: 1 }]);
      await rollbackOrganizerClosureMerge(f.db,op);
      expect(f.state()).toEqual(before);
    } finally { f.raw.close(); }
  });
  it('keeps the source visible if its target has been removed', async () => {
    const f = fixture();
    try {
      const op = await executeOrganizerClosureMerge(f.db,await plan(f.db));
      f.raw.exec('DELETE FROM article_organizer_series WHERE id=1');
      expect(f.raw.prepare('SELECT count(*) n FROM article_organizer_closure_hidden_series').get()).toMatchObject({ n: 0 });
      await expect(rollbackOrganizerClosureMerge(f.db,op)).rejects.toThrow('rollback_stale');
    } finally { f.raw.close(); }
  });
  it('refuses to combine unknown years under different issue keys', async () => {
    const f = fixture();
    try {
      f.raw.exec("UPDATE article_organizer_records SET issue_key='legacy-362',issue_year=NULL WHERE id=102");
      // The changed record no longer matches its snapshot, which also prevents identity proof.
      const result = await planOrganizerClosureMerge(f.db,[pair]);
      expect(result.items).toEqual([]);
      expect(result.blocked).toHaveLength(1);
    } finally { f.raw.close(); }
  });
});
