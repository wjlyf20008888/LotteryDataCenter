import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchLatestDraw, type DrawFeedOptions } from '../src/draw-feed';
import { syncLotteryDraws } from '../src/draw-sync';
import { persistDrawResult } from '../src/draw-persistence';
import { persistCurrentIssueState } from '../src/current-issue';
import { recheckStoredDraws } from '../src/draw-recheck';
import type { Env } from '../src/domain';

vi.mock('../src/draw-persistence', () => ({ persistDrawResult: vi.fn() }));
vi.mock('../src/current-issue', () => ({ persistCurrentIssueState: vi.fn() }));
vi.mock('../src/draw-recheck', () => ({ recheckStoredDraws: vi.fn() }));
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
const env = { DB: {} } as Pick<Env, 'DB' | 'CURRENT_ISSUE_API_URL'>;
const json = (value: unknown) => new Response(JSON.stringify(value));
const options = (fetchImpl: typeof fetch): DrawFeedOptions => ({
  fetchImpl, latestUrl: fixtureUrl, historyUrl: 'https://example.test/history/{year}',
});
const healthy: typeof fetch = async (url) => json(String(url).includes('/history/') ? [row] : [row]);
const secretError = () => new Error(`D1 failed with credentials ${fixtureUrl}`);

beforeEach(() => {
  vi.resetAllMocks();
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
    [persistDrawResult, 'draw_sync_db_draw'],
    [persistCurrentIssueState, 'draw_sync_db_current_issue'],
    [recheckStoredDraws, 'draw_sync_db_reverification'],
  ])('reports the failed database stage without exposing the database error', async (operation, code) => {
    vi.mocked(operation).mockRejectedValue(secretError());
    await expect(syncLotteryDraws(env, now, options(healthy))).rejects.toThrow(new RegExp(`^${code}$`));
  });
});
