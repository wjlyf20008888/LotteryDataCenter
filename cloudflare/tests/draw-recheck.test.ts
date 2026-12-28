import { readFile, readdir } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPlatformProxy, unstable_splitSqlQuery, type PlatformProxy } from 'wrangler';
import { LOTTERY_ID } from '../src/domain';
import { persistDrawResult } from '../src/draw-persistence';
import { recheckStoredDraws } from '../src/draw-recheck';
import { createD1UsageTracker } from '../src/resource-monitor';

describe('stored draw recheck checkpoints', () => {
  let local: PlatformProxy<{ DB: D1Database }>;
  beforeAll(async () => {
    local = await getPlatformProxy({ configPath: 'wrangler.collector-local.toml', persist: false, remoteBindings: false });
    for (const file of (await readdir(new URL('../migrations/', import.meta.url))).filter((f) => f.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(`../migrations/${file}`, import.meta.url), 'utf8');
      await local.env.DB.batch(unstable_splitSqlQuery(sql).map((s) => local.env.DB.prepare(s)));
    }
  }, 60_000);
  afterAll(async () => { if (local) await local.dispose(); });
  it('resumes after success and invalidates on new corroboration', async () => {
    const db = local.env.DB;
    const key = { issueYear: 2026, issueNo: 361 };
    await persistDrawResult(db, { ...key, lotteryId: LOTTERY_ID, drawDate: '2026-12-27',
      numbers: [5,31,24,6,17,12,30], source: 'test:draw', sourceVerified: false });
    expect(await recheckStoredDraws(db, [key])).toMatchObject({ checkedIssues: 1, skippedIssues: 0 });
    expect(await recheckStoredDraws(db, [key])).toMatchObject({ checkedIssues: 0, skippedIssues: 1 });
    await db.prepare(`INSERT INTO draw_source_corroborations
      SELECT id,lottery_id,issue_year,issue_no,draw_date,json(numbers_json),'https://example.test/361',
      'public_corroboration','2026-12-28T00:00:00.000Z' FROM issues WHERE lottery_id=? AND issue_year=? AND issue_no=?`)
      .bind(LOTTERY_ID, 2026, 361).run();
    expect(await recheckStoredDraws(db, [key])).toMatchObject({ checkedIssues: 1 });
    expect(await recheckStoredDraws(db, [key], true)).toMatchObject({ checkedIssues: 1 });
    await expect(recheckStoredDraws(db, Array(11).fill(key))).rejects.toThrow('invalid_draw_recheck_scope');
  }, 30_000);
  it('checks a ten-draw window without scanning or writing other identities', async () => {
    const db = local.env.DB;
    const keys = Array.from({ length: 10 }, (_, index) => ({ issueYear: 2026, issueNo: 350 + index }));
    for (const key of keys) await persistDrawResult(db, { ...key, lotteryId: LOTTERY_ID, drawDate: '2026-12-20',
      numbers: [1,2,3,4,5,6,49], source: 'test:draw', sourceVerified: false });
    const tracker = createD1UsageTracker(db);
    expect(await recheckStoredDraws(tracker.db, keys)).toMatchObject({ checkedIssues: 10 });
    expect(await recheckStoredDraws(tracker.db, keys)).toMatchObject({ skippedIssues: 10 });
  }, 30_000);

  it('does not overwrite an organizer invalidation that races a recheck', async () => {
    const db = local.env.DB;
    const key = { issueYear: 2026, issueNo: 349 };
    await persistDrawResult(db, { ...key, lotteryId: LOTTERY_ID, drawDate: '2026-12-19',
      numbers: [1,2,3,4,5,6,49], source: 'test:race', sourceVerified: false });
    await recheckStoredDraws(db, [key]);
    let batches = 0;
    const racing = {
      prepare: db.prepare.bind(db),
      batch: async (statements: D1PreparedStatement[]) => {
        if (++batches === 2) await db.prepare(`UPDATE draw_recheck_checkpoints SET draw_updated_at='organizer_invalidated',checked_at='organizer:race'
          WHERE issue_id=(SELECT id FROM issues WHERE lottery_id=? AND issue_year=? AND issue_no=?)`)
          .bind(LOTTERY_ID, key.issueYear, key.issueNo).run();
        return db.batch(statements);
      },
    } as Pick<D1Database, 'prepare' | 'batch'>;
    await expect(recheckStoredDraws(racing, [key], true)).rejects.toThrow('draw_recheck_checkpoint_changed');
    const checkpoint = await db.prepare(`SELECT checked_at FROM draw_recheck_checkpoints p JOIN issues d ON d.id=p.issue_id
      WHERE d.lottery_id=? AND d.issue_year=? AND d.issue_no=?`).bind(LOTTERY_ID, key.issueYear, key.issueNo).first<{checked_at: string}>();
    expect(checkpoint?.checked_at).toBe('organizer:race');
  }, 30_000);
});
