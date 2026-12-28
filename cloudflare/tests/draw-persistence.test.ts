import { readdir, readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPlatformProxy, unstable_splitSqlQuery, type PlatformProxy } from 'wrangler';
import { LOTTERY_ID } from '../src/domain';
import { persistDrawResult, type DrawPersistenceInput } from '../src/draw-persistence';
import { reverifyAffectedDraws } from '../src/draw-reverification';

const base: DrawPersistenceInput = {
  lotteryId: 'test_lottery', issueNo: 1, issueYear: 2026, drawDate: '2026-01-01',
  numbers: [1, 2, 3, 4, 5, 6, 49], source: 'test:feed',
};

describe('draw persistence with local D1', () => {
  let local: PlatformProxy<{ DB: D1Database }>;
  let db: D1Database;
  const migrate = async (name: string) => {
    const sql = await readFile(new URL(`../migrations/${name}`, import.meta.url), 'utf8');
    await db.batch(unstable_splitSqlQuery(sql).map((statement) => db.prepare(statement)));
  };
  const rows = async (sql: string, ...args: (string | number | null)[]) =>
    (await db.prepare(sql).bind(...args).all()).results;
  const legacy = (lottery: string, date: string | null, numbers: string) =>
    db.prepare(`INSERT INTO issues(lottery_id,issue_no,draw_date,numbers_json,status,created_at,updated_at)
      VALUES(?,1,?,?,'confirmed','old','old')`).bind(lottery, date, numbers).run();

  beforeAll(async () => {
    local = await getPlatformProxy<{ DB: D1Database }>({
      configPath: 'wrangler.collector-local.toml', persist: false, remoteBindings: false,
    });
    db = local.env.DB;
    const files = (await readdir(new URL('../migrations/', import.meta.url)))
      .filter((name) => name.endsWith('.sql')).sort();
    expect(files.filter((name) => name.startsWith('0031_'))).toEqual(['0031_draw_results_by_year.sql']);
    for (const file of files) {
      if (file === '0031_draw_results_by_year.sql') {
        await legacy('old_valid', '2025-01-01', '[1, 2, 3, 4, 5, 6, 49]');
        await legacy('old_unknown', null, 'not-json');
        await legacy('old_bad_date', '2026-02-30', '[1,2,3,4,5,6,49]');
        await legacy('old_bad_numbers', '2026-01-01', '[1,2,3,4,5,5,49]');
        const ids = await rows('SELECT id,lottery_id FROM issues ORDER BY id');
        await migrate(file);
        expect(await rows('SELECT id,lottery_id FROM issues ORDER BY id')).toEqual(ids);
      } else await migrate(file);
    }
  }, 60_000);
  afterAll(async () => { if (local) await local.dispose(); });

  it('uses the number index for the actual verifier candidate query', async () => {
    let candidateSql = '';
    const recording = {
      prepare(sql: string) {
        if (sql.includes('WITH candidates AS')) candidateSql = sql;
        return db.prepare(sql);
      },
      batch: db.batch.bind(db),
    } as unknown as Pick<D1Database, 'prepare' | 'batch'>;
    const keys = [{ issueYear: 2026, issueNo: 9876 }];
    await reverifyAffectedDraws(recording, keys);
    expect(candidateSql).toContain('r.issue_no IN');
    const plan = await rows(`EXPLAIN QUERY PLAN ${candidateSql}`,
      JSON.stringify(keys), LOTTERY_ID, JSON.stringify(keys), LOTTERY_ID);
    expect(JSON.stringify(plan)).toContain('idx_article_organizer_records_no_year');
    expect(JSON.stringify(plan)).toContain('issue_no=?');
    const steps = plan as Array<{ id: number; parent: number; detail: string }>;
    const candidates = steps.find((step) => step.detail === 'MATERIALIZE candidates');
    expect(candidates).toBeDefined();
    // The outer query scans the bounded materialized candidates. The base
    // records table inside the CTE must still use the issue-number index.
    expect(steps.some((step) => step.parent === candidates?.id
      && step.detail.includes('SEARCH r USING INDEX idx_article_organizer_records_no_year'))).toBe(true);
    expect(steps.some((step) => step.parent === candidates?.id && /^SCAN r(?:\s|$)/u.test(step.detail))).toBe(false);
  });

  it('preserves legacy IDs and unknown years and excludes invalid draws from the view', async () => {
    expect(await rows('SELECT issue_year,source_ref,source_verified FROM issues WHERE lottery_id=?', 'old_valid'))
      .toEqual([{ issue_year: 2025, source_ref: 'legacy:manual', source_verified: null }]);
    expect(await rows('SELECT issue_year,draw_date,numbers_json FROM issues WHERE lottery_id=?', 'old_unknown'))
      .toEqual([{ issue_year: null, draw_date: null, numbers_json: 'not-json' }]);
    expect(await rows('SELECT issue_year FROM issues WHERE lottery_id=?', 'old_bad_date')).toEqual([{ issue_year: null }]);
    expect(await rows("SELECT lottery_id FROM draw_results WHERE lottery_id IN ('old_unknown','old_bad_date','old_bad_numbers')")).toEqual([]);
    expect(await rows('SELECT source_verified FROM draw_results WHERE lottery_id=?', 'old_valid'))
      .toEqual([{ source_verified: null }]);
  });

  it('stores different years in issues without replacing the old row or its ID', async () => {
    expect(await persistDrawResult(db, base)).toEqual({ status: 'inserted', issueKey: 'test_lottery:2026:1' });
    const original = await rows('SELECT id,issue_year,draw_date,numbers_json FROM issues WHERE lottery_id=?', base.lotteryId);
    const next = { ...base, issueYear: 2027, drawDate: '2027-01-01', numbers: [7, 8, 9, 10, 11, 12, 13] };
    expect(await persistDrawResult(db, next)).toMatchObject({ status: 'inserted' });
    expect(await persistDrawResult(db, base)).toMatchObject({ status: 'unchanged' });
    expect(await rows('SELECT id,issue_year,draw_date,numbers_json FROM issues WHERE lottery_id=? AND issue_year=2026', base.lotteryId))
      .toEqual(original);
    expect(await rows('SELECT issue_year FROM draw_results WHERE lottery_id=? ORDER BY issue_year', base.lotteryId))
      .toEqual([{ issue_year: 2026 }, { issue_year: 2027 }]);
  });

  it('preserves unknown-year rows when inserting a known year', async () => {
    const original = await rows('SELECT id,issue_year,draw_date,numbers_json FROM issues WHERE lottery_id=?', 'old_unknown');
    await persistDrawResult(db, { ...base, lotteryId: 'old_unknown' });
    expect(await rows('SELECT id,issue_year,draw_date,numbers_json FROM issues WHERE lottery_id=? AND issue_year IS NULL', 'old_unknown'))
      .toEqual(original);
    expect(await rows('SELECT issue_year FROM draw_results WHERE lottery_id=?', 'old_unknown')).toEqual([{ issue_year: 2026 }]);
  });

  it('retains the upstream flag and source without promoting an unverified observation', async () => {
    const input = { ...base, lotteryId: 'source_flag_lottery' };
    await persistDrawResult(db, { ...input, sourceVerified: false });
    await persistDrawResult(db, { ...input, source: 'other:feed', sourceVerified: true });
    await persistDrawResult(db, { ...input, sourceVerified: true });
    expect(await rows('SELECT source_ref,source_verified FROM issues WHERE lottery_id=?', input.lotteryId))
      .toEqual([{ source_ref: input.source, source_verified: 0 }]);
    const missing = { ...base, lotteryId: 'missing_flag_lottery' };
    await persistDrawResult(db, missing);
    await persistDrawResult(db, { ...missing, source: 'other:feed', sourceVerified: true });
    expect(await rows('SELECT source_verified FROM issues WHERE lottery_id=?', missing.lotteryId))
      .toEqual([{ source_verified: null }]);
    await persistDrawResult(db, { ...missing, sourceVerified: true });
    expect(await rows('SELECT source_verified FROM issues WHERE lottery_id=?', missing.lotteryId))
      .toEqual([{ source_verified: 1 }]);
  });

  it('does not replace a confirmed draw on conflicting observations', async () => {
    const input = { ...base, lotteryId: 'conflict_lottery' };
    await persistDrawResult(db, input);
    expect(await persistDrawResult(db, { ...input, numbers: [1, 2, 3, 4, 5, 6, 48] }))
      .toMatchObject({ status: 'conflict' });
    expect(await rows('SELECT numbers_json FROM issues WHERE lottery_id=?', input.lotteryId))
      .toEqual([{ numbers_json: JSON.stringify(input.numbers) }]);
  });

  it('serializes competing confirmations and leaves the winning source intact', async () => {
    const input = { ...base, lotteryId: 'concurrent_lottery' };
    const results = await Promise.all([
      persistDrawResult(db, input),
      persistDrawResult(db, { ...input, numbers: [7, 8, 9, 10, 11, 12, 48], source: 'other:feed' }),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual(['conflict', 'inserted']);
    const stored = await rows('SELECT numbers_json,source_ref FROM issues WHERE lottery_id=?', input.lotteryId);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject(results[0].status === 'inserted'
      ? { numbers_json: JSON.stringify(input.numbers), source_ref: input.source }
      : { numbers_json: '[7,8,9,10,11,12,48]', source_ref: 'other:feed' });
  });

  it('rejects the old conflict target and accepts the year scoped manual import', async () => {
    await expect(db.prepare(`INSERT INTO issues(lottery_id,issue_no,draw_date,status,created_at,updated_at)
      VALUES('manual',1,'2026-01-01','confirmed','now','now') ON CONFLICT(lottery_id,issue_no) DO NOTHING`).run()).rejects.toThrow();
    const manual = (year: number) => db.prepare(`INSERT INTO issues(lottery_id,issue_year,issue_no,draw_date,numbers_json,status,source_ref,created_at,updated_at)
      VALUES('manual',?,1,?,'[1,2,3,4,5,6,49]','confirmed','manual','now','now')
      ON CONFLICT(lottery_id,issue_year,issue_no) DO NOTHING`).bind(year, `${year}-01-01`).run();
    await manual(2027);
    await manual(2026);
    await manual(2026);
    expect(await rows("SELECT issue_year FROM issues WHERE lottery_id='manual' ORDER BY issue_year"))
      .toEqual([{ issue_year: 2026 }, { issue_year: 2027 }]);
  });

  it('rejects invalid dates, identities and numbers before writing', async () => {
    for (const invalid of [
      { ...base, drawDate: '2026-02-30' }, { ...base, issueYear: 2025 },
      { ...base, issueNo: 0 }, { ...base, numbers: [1, 2, 3, 4, 5, 6, 6] },
      { ...base, numbers: [1, 2, 3, 4, 5, 6, 50] }, { ...base, source: '' },
      { ...base, sourceVerified: 'false' as unknown as boolean },
    ]) await expect(persistDrawResult(db, invalid)).rejects.toThrow('invalid_draw_result');
  });
});
