import { readdir, readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getPlatformProxy, unstable_splitSqlQuery, type PlatformProxy } from 'wrangler';
import { shouldSyncLotteryDraws, syncLotteryDraws } from '../src/draw-sync';
import { LOTTERY_ID } from '../src/domain';
import { persistCurrentIssueState } from '../src/current-issue';
import { persistDrawResult } from '../src/draw-persistence';

// Synthetic fixtures exercise the orchestration against an isolated local D1.
function sample(no: number) {
  return {
    type: '8', expect: `2026${String(no).padStart(3, '0')}`,
    openTime: `2026-12-${String(no - 340).padStart(2, '0')} 21:30:00`,
    openCode: '01,02,03,04,05,06,49', verify: false,
  };
}

describe('draw synchronization', () => {
  let local: PlatformProxy<{ DB: D1Database }>;
  beforeAll(async () => {
    local = await getPlatformProxy<{ DB: D1Database }>({
      configPath: 'wrangler.collector-local.toml', persist: false, remoteBindings: false,
    });
    const files = (await readdir(new URL('../migrations/', import.meta.url))).filter((file) => file.endsWith('.sql')).sort();
    for (const file of files) {
      const sql = await readFile(new URL(`../migrations/${file}`, import.meta.url), 'utf8');
      await local.env.DB.batch(unstable_splitSqlQuery(sql).map((statement) => local.env.DB.prepare(statement)));
    }
  }, 60_000);
  afterAll(async () => { if (local) await local.dispose(); });

  it('reuses only the existing draw schedules', () => {
    expect(shouldSyncLotteryDraws('36 13 * * *')).toBe(true);
    expect(shouldSyncLotteryDraws('0 18 * * *')).toBe(true);
    expect(shouldSyncLotteryDraws('*/30 * * * *')).toBe(false);
  });

  it('stores only the recent ten, preserves source flags and is idempotent', async () => {
    const history = Array.from({ length: 12 }, (_, i) => sample(363 - i));
    const fetchImpl = vi.fn(async (url: RequestInfo | URL) => new Response(JSON.stringify(
      String(url).includes('/history/') ? { data: history } : [history[0]],
    )));
    const now = new Date('2026-12-24T15:00:00Z');
    const first = await syncLotteryDraws(local.env, now, { fetchImpl });
    expect(first).toMatchObject({ status: 'completed', inserted: 10, conflicts: 0 });
    const second = await syncLotteryDraws(local.env, now, { fetchImpl });
    expect(second).toMatchObject({ status: 'completed', inserted: 0, unchanged: 10 });
    const count = await local.env.DB.prepare('SELECT count(*) AS n FROM draw_results WHERE lottery_id=?').bind(LOTTERY_ID).first<{ n: number }>();
    expect(count?.n).toBe(10);
    const row = await local.env.DB.prepare('SELECT source_verified,numbers_json,draw_time FROM draw_results WHERE lottery_id=? AND issue_no=363').bind(LOTTERY_ID).first();
    expect(row).toMatchObject({ source_verified: 0, numbers_json: '[1,2,3,4,5,6,49]', draw_time: '2026-12-23T13:30:00.000Z' });
    const stored = await local.env.DB.prepare('SELECT status FROM issues WHERE lottery_id=? AND issue_no=363').bind(LOTTERY_ID).first();
    expect(stored).toMatchObject({ status: 'source_reported' });
    const mirror = await local.env.DB.prepare('SELECT count(*) AS n FROM issues WHERE lottery_id=?').bind(LOTTERY_ID).first<{ n: number }>();
    expect(mirror?.n).toBe(10);
  }, 30_000);

  it('keeps the stored draw and current issue unchanged on a D1 conflict', async () => {
    const seed = await persistDrawResult(local.env.DB, {
      lotteryId: LOTTERY_ID, issueYear: 2026, issueNo: 364, drawDate: '2026-12-24',
      drawTime: '2026-12-24T13:30:00.000Z', numbers: [1, 2, 3, 4, 5, 6, 49],
      source: 'test:isolated', sourceVerified: false,
    });
    expect(seed.status).toBe('inserted');
    const conflicting = { ...sample(364), openCode: '02,01,03,04,05,06,49' };
    const fetchImpl: typeof fetch = async () => new Response(JSON.stringify([conflicting]));
    const result = await syncLotteryDraws(local.env, new Date('2026-12-24T15:00:00Z'), { fetchImpl });
    expect(result).toMatchObject({ status: 'partial', conflicts: 1, inserted: 0 });
    const stored = await local.env.DB.prepare('SELECT numbers_json,source_ref FROM issues WHERE lottery_id=? AND issue_year=2026 AND issue_no=364')
      .bind(LOTTERY_ID).first();
    expect(stored).toMatchObject({ numbers_json: '[1,2,3,4,5,6,49]', source_ref: 'test:isolated' });
    const state = await local.env.DB.prepare('SELECT issue_no,latest_draw_issue FROM collection_issue_state WHERE lottery_id=?').bind(LOTTERY_ID).first();
    expect(state).toMatchObject({ issue_no: 364, latest_draw_issue: 363 });
  }, 30_000);

  it('advances across a verified Beijing year boundary and rejects stale prior-year observations', async () => {
    const resolve = (latestDrawIssue: number, openTime: string) => ({
      latestDrawIssue, targetIssue: latestDrawIssue + 1, openTime,
      latestDrawDate: openTime.slice(0, 10), resolvedAt: openTime,
      basis: 'next-scheduled-after-latest-draw' as const, source: 'test:isolated',
    });
    const old = await persistCurrentIssueState(local.env, resolve(365, '2026-12-31T13:30:00Z'));
    const next = await persistCurrentIssueState(local.env, resolve(1, '2027-01-02T13:30:00Z'));
    expect(next.targetIssue).toBe(2);
    expect(next.issueEpoch).toBe(old.issueEpoch + 1);
    const stale = await persistCurrentIssueState(local.env, resolve(366, '2026-12-31T13:30:00Z'));
    expect(stale.targetIssue).toBe(2);
    expect(stale.issueEpoch).toBe(next.issueEpoch);
  });
});
