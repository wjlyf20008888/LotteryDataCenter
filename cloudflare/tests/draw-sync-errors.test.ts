import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchLatestDraw, type DrawFeedOptions } from '../src/draw-feed';
import { syncLotteryDraws } from '../src/draw-sync';
import { persistDrawResult } from '../src/draw-persistence';
import { persistCurrentIssueState } from '../src/current-issue';
import { recheckStoredDrawPage, recheckStoredDraws } from '../src/draw-recheck';
import type { Env } from '../src/domain';

vi.mock('../src/draw-persistence', () => ({ persistDrawResult: vi.fn() }));
vi.mock('../src/current-issue', () => ({ persistCurrentIssueState: vi.fn() }));
vi.mock('../src/draw-recheck', () => ({ recheckStoredDraws: vi.fn(), recheckStoredDrawPage: vi.fn() }));
vi.mock('../src/resource-monitor', () => ({
  createD1UsageTracker: (db: unknown) => ({ db, results: [], calls: 0 }),
  summarizeD1Usage: () => ({ rowsRead: 0, rowsWritten: 0 }),
  recordResourceUsage: async () => {},
}));

const fixtureUrl = 'https://user:fixtureUrl@example.test/private?token=fixtureUrl';
const row = {
  type: '8', expect: '2026363', openTime: '2026-12-23 21:30:00',
  openCode: '01,02,03,04,05,06,49', verify: false,
};
const now = new Date('2026-12-24T15:00:00Z');
const pendingRows: Array<{ issueYear: number; issueNo: number; candidates: number }> = [];
const env = { DB: { prepare: () => ({ bind: () => ({ all: async () => ({ results: pendingRows }) }) }) } } as unknown as Pick<Env, 'DB' | 'CURRENT_ISSUE_API_URL'>;
const json = (value: unknown) => new Response(JSON.stringify(value));
const options = (fetchImpl: typeof fetch): DrawFeedOptions => ({
  fetchImpl, latestUrl: fixtureUrl, historyUrl: 'https://example.test/history/{year}',
});
const healthy: typeof fetch = async (url) => json(String(url).includes('/history/') ? [row] : [row]);
const secretError = () => new Error(`D1 failed with credentials ${fixtureUrl}`);

beforeEach(() => {
  vi.resetAllMocks();
  pendingRows.length = 0;
  vi.mocked(persistDrawResult).mockResolvedValue({ status: 'inserted', issueKey: 'test' });
  vi.mocked(recheckStoredDraws).mockResolvedValue({
    checkedIssues: 1, skippedIssues: 0,
    requestedIssues: 1, matchedRecords: 0, updated: 0, unchanged: 0, skipped: 0,
    concurrentChanges: 0, unresolvedLegacyRecords: 0, identityBackfilled: 0, identityCollisions: 0, unprovenTiming: 0,
    unverifiedDrawRecords: 0, corroboratedIssues: 0, conflictingCorroborationIssues: 0, unknownCorroborationIssues: 0,
    supplementalUpdated: 0, supplementalUnchanged: 0,
    provisionalUpdated: 0, provisionalUnchanged: 0,
  });
});

describe('sanitized draw feed diagnostics', () => {
  it('returns partial and a cursor when a draw exceeds the verification budget', async () => {
    const { checkedIssues: _checked, skippedIssues: _skipped, ...summary } = await recheckStoredDraws(env.DB, []);
    vi.mocked(recheckStoredDraws).mockClear();
    pendingRows.push({ issueYear: 2026, issueNo: 363, candidates: 11 });
    vi.mocked(recheckStoredDrawPage).mockResolvedValue({ summary, hasMore: true, retry: false, nextAfterRecordId: 42 });
    const result = await syncLotteryDraws(env, now, options(healthy));
    expect(result).toMatchObject({ status: 'partial', recheckContinuation: { issueYear: 2026, issueNo: 363, afterRecordId: 42 }, errors: ['draw_recheck_pending'] });
    expect(recheckStoredDrawPage).toHaveBeenCalledTimes(1);
    expect(recheckStoredDraws).not.toHaveBeenCalled();
  });

  it('uses Workers-compatible manual redirects and rejects redirect responses', async () => {
    const redirect: typeof fetch = async (_url, init) => {
      expect(init?.redirect).toBe('manual');
      return new Response(null, { status: 302, headers: { location: 'https://example.test/other' } });
    };
    await expect(fetchLatestDraw(options(redirect))).rejects.toThrow(/^draw_feed_http_302$/);
  });

  it('distinguishes network, timeout and malformed JSON without leaking details', async () => {
    const network: typeof fetch = async () => { throw secretError(); };
    const timeout: typeof fetch = async (_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(secretError()), { once: true });
    });
    const malformed: typeof fetch = async () => new Response(`not json ${fixtureUrl}`);
    await expect(fetchLatestDraw(options(network))).rejects.toThrow(/^draw_feed_network$/);
    await expect(fetchLatestDraw({ ...options(timeout), timeoutMs: 5 })).rejects.toThrow(/^draw_feed_timeout$/);
    await expect(fetchLatestDraw(options(malformed))).rejects.toThrow(/^draw_feed_json$/);
    const platformTimeout: typeof fetch = async () => {
      throw new TypeError(`connection failed ${fixtureUrl}`, { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } });
    };
    await expect(fetchLatestDraw(options(platformTimeout))).rejects.toThrow(/^draw_feed_timeout$/);
  });

  it('sanitizes stream failures as network errors', async () => {
    const broken: typeof fetch = async () => new Response(new ReadableStream({
      start(controller) { controller.error(secretError()); },
    }));
    await expect(fetchLatestDraw(options(broken))).rejects.toThrow(/^draw_feed_network$/);
  });

  it('reports both stages when latest and history fail', async () => {
    const fetchImpl: typeof fetch = async (url) => {
      if (String(url).includes('/history/')) return new Response(`bad json ${fixtureUrl}`);
      throw secretError();
    };
    await expect(syncLotteryDraws(env, now, options(fetchImpl)))
      .rejects.toThrow(/^draw_sync_latest_network__history_json$/);
    expect(persistDrawResult).not.toHaveBeenCalled();
  });

  it('keeps a failed latest or history stage in partial results', async () => {
    const fallback: typeof fetch = async (url) => {
      if (String(url).includes('/history/')) return json([row]);
      throw secretError();
    };
    expect(await syncLotteryDraws(env, now, options(fallback)))
      .toMatchObject({ status: 'partial', errors: ['draw_sync_latest_network'] });
    const historyFailure: typeof fetch = async (url) => {
      if (String(url).includes('/history/')) return new Response(`bad json ${fixtureUrl}`);
      return json([row]);
    };
    expect(await syncLotteryDraws(env, now, options(historyFailure)))
      .toMatchObject({ status: 'partial', errors: ['draw_sync_history_json'] });
  });

  it.each([
    { ...row, openCode: '02,01,03,04,05,06,49' },
    { ...row, openTime: '2026-12-22 21:30:00' },
  ])('quarantines a latest draw that disagrees with history', async (conflicting) => {
    const previous = { ...row, expect: '2026362', openTime: '2026-12-22 20:30:00' };
    const fetchImpl: typeof fetch = async (url) => json(String(url).includes('/history/') ? [conflicting, previous] : [row]);
    const result = await syncLotteryDraws(env, now, options(fetchImpl));
    expect(result).toMatchObject({ status: 'partial', errors: ['draw_feed_conflicting_sources'], inserted: 1 });
    expect(persistDrawResult).toHaveBeenCalledTimes(1);
    expect(persistDrawResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ issueNo: 362 }));
    expect(persistCurrentIssueState).not.toHaveBeenCalled();
    expect(recheckStoredDraws).toHaveBeenCalledWith(expect.anything(), [{ issueNo: 362, issueYear: 2026 }]);
  });

  it('does not advance the current issue when the stored latest draw conflicts', async () => {
    vi.mocked(persistDrawResult).mockResolvedValue({ status: 'conflict', issueKey: 'test' });
    const result = await syncLotteryDraws(env, now, options(healthy));
    expect(result).toMatchObject({ status: 'partial', conflicts: 1 });
    expect(persistCurrentIssueState).not.toHaveBeenCalled();
    expect(recheckStoredDraws).toHaveBeenCalledWith(expect.anything(), []);
  });

  it('does not advance from a stale latest endpoint when history is ahead', async () => {
    const newer = { ...row, expect: '2026364', openTime: '2026-12-24 21:30:00' };
    const fetchImpl: typeof fetch = async (url) => json(String(url).includes('/history/') ? [newer, row] : [row]);
    const result = await syncLotteryDraws(env, now, options(fetchImpl));
    expect(result).toMatchObject({ status: 'partial', errors: ['draw_feed_latest_stale'], inserted: 1 });
    expect(persistCurrentIssueState).not.toHaveBeenCalled();
    expect(recheckStoredDraws).toHaveBeenCalledWith(expect.anything(), [{ issueNo: 363, issueYear: 2026 }]);
  });

  it('includes the previous year in the recent window at the year boundary', async () => {
    const latest = { ...row, expect: '2027001', openTime: '2027-01-02 21:30:00' };
    const previous = { ...row, expect: '2026365', openTime: '2026-12-31 21:30:00' };
    const fetchImpl = vi.fn(async (url: RequestInfo | URL) => {
      const path = String(url);
      return json(path.includes('/history/2026') ? [previous] : [latest]);
    });
    const result = await syncLotteryDraws(env, new Date('2027-01-02T15:00:00Z'), options(fetchImpl));
    expect(result).toMatchObject({ status: 'completed', latestIssue: 'new_macau_mark_six:2027:1', inserted: 2 });
    expect(fetchImpl).toHaveBeenCalledWith('https://example.test/history/2026', expect.anything());
    expect(recheckStoredDraws).toHaveBeenCalledWith(expect.anything(), [
      { issueNo: 1, issueYear: 2027 }, { issueNo: 365, issueYear: 2026 },
    ]);
    expect(persistCurrentIssueState).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ targetIssue: 2 }));
  });

  it.each([
    [persistDrawResult, 'draw_sync_db_draw'],
    [persistCurrentIssueState, 'draw_sync_db_current_issue'],
    [recheckStoredDraws, 'draw_sync_db_reverification'],
  ])('reports the failed database stage without exposing the database error', async (operation, code) => {
    vi.mocked(operation).mockRejectedValue(secretError());
    await expect(syncLotteryDraws(env, now, options(healthy))).rejects.toThrow(new RegExp(`^${code}$`));
  });
});
