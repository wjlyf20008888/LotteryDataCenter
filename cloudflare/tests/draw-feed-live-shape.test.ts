import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { fetchDrawHistory, fetchLatestDraw, parseDrawFeedRecord } from '../src/draw-feed';

// Reduced public responses observed on 2026-12-28. Latest was fetched through
// the local proxy; history was fetched directly. Only fields used here are kept.
function fixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')) as unknown;
}

function mockFeed(payload: unknown): typeof fetch {
  return vi.fn(async () => new Response(JSON.stringify(payload), {
    headers: { 'content-type': 'application/json' },
  }));
}

describe('observed Macau draw feed shapes (offline)', () => {
  it('reads the latest array and retains the upstream false flag and position order', async () => {
    const fetchImpl = mockFeed(fixture('draw-feed-live-latest.json'));
    const draw = await fetchLatestDraw({ fetchImpl });
    expect(draw).toMatchObject({
      issueYear: 2026, issueNo: 361, issueKey: 'new_macau_mark_six:2026:361',
      openTime: '2026-12-27T13:32:32.000Z', drawDate: '2026-12-27',
      orderedNumbers: [5, 31, 24, 6, 17, 12, 30], verified: false,
      source: 'https://macaumarksix.com/api/macaujc2.com',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('reads history from the data envelope with a bounded result', async () => {
    const fetchImpl = mockFeed(fixture('draw-feed-live-history-2025.json'));
    const draws = await fetchDrawHistory(2025, { fetchImpl, limit: 1 });
    expect(draws).toHaveLength(1);
    expect(draws[0]).toMatchObject({
      issueYear: 2025, issueNo: 365, drawDate: '2025-12-31',
      orderedNumbers: [49, 20, 29, 33, 10, 16, 26], verified: false,
      source: 'https://history.macaumarksix.com/history/macaujc2/y/2025',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('does not treat a source flag as true merely because it is present', () => {
    const payload = fixture('draw-feed-live-latest.json') as Record<string, unknown>[];
    expect(parseDrawFeedRecord(payload[0]).verified).toBe(false);
    expect(parseDrawFeedRecord({ ...payload[0], verify: 'false' }).verified).toBe(false);
    expect(parseDrawFeedRecord({ ...payload[0], verify: true }).verified).toBe(true);
  });

  it('rejects a history response for the wrong year', async () => {
    const fetchImpl = mockFeed(fixture('draw-feed-live-history-2025.json'));
    await expect(fetchDrawHistory(2026, { fetchImpl })).rejects.toThrow('history_year_mismatch');
  });

  it('keeps only the requested year when the observed history window crosses New Year', async () => {
    const fetchImpl = mockFeed(fixture('draw-feed-live-history-boundary-2026.json'));
    const draws = await fetchDrawHistory(2026, { fetchImpl, limit: 500 });
    expect(draws.map((draw) => draw.issueKey)).toEqual(['new_macau_mark_six:2026:361']);
  });
});
