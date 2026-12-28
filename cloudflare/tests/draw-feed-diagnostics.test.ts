import { describe, expect, it, vi } from 'vitest';
import { probeDrawFeeds } from '../src/draw-feed-diagnostics';

const row = {
  expect: '2026123', type: '8', openTime: '2026-05-03 21:32:32',
  openCode: '37,30,49,16,09,12,45', verify: true,
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe('read-only draw feed diagnostics', () => {
  it('probes both feeds independently and returns only validated identities', async () => {
    const fetchImpl: typeof fetch = vi.fn(async (url, init) => {
      expect(init?.method).toBe('GET');
      return String(url).includes('history.')
        ? json({ result: true, data: [row, { ...row, expect: '2026122' }] })
        : json([row]);
    });
    const result = await probeDrawFeeds({ year: 2026, fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(result.historyYear).toBe(2026);
    expect(result.latest).toEqual({
      status: 'ok', httpStatus: 200, errorCode: null, recordCount: 1,
      latestIssue: { issueYear: 2026, issueNo: 123, issueKey: 'new_macau_mark_six:2026:123', sourceVerified: true },
    });
    expect(result.history).toMatchObject({ status: 'ok', httpStatus: 200, recordCount: 2, latestIssue: { issueNo: 123 } });
    expect(JSON.stringify(result)).not.toContain(row.openCode);
    expect(JSON.stringify(result)).not.toContain('https://');
  });

  it('uses the trusted latest endpoint override without returning it', async () => {
    const fetchImpl: typeof fetch = vi.fn(async () => json([row]));
    const latestUrl = 'https://configured.example.test/latest?private=secret';
    const result = await probeDrawFeeds({ year: 2026, latestUrl, fetchImpl });
    expect(fetchImpl).toHaveBeenCalledWith(latestUrl, expect.objectContaining({ method: 'GET' }));
    expect(result.latest.status).toBe('ok');
    expect(JSON.stringify(result)).not.toContain('secret');
    expect(JSON.stringify(result)).not.toContain('configured.example');
  });
  it('reports HTTP failure and parse failure separately without exposing response bodies', async () => {
    const fetchImpl: typeof fetch = async (url) => String(url).includes('history.')
      ? new Response('secret invalid JSON', { status: 200 })
      : new Response('secret denied', { status: 403 });
    const result = await probeDrawFeeds({ year: 2026, fetchImpl });
    expect(result.latest).toMatchObject({ status: 'http_error', httpStatus: 403, errorCode: 'draw_feed_http_403', latestIssue: null });
    expect(result.history).toMatchObject({ status: 'parse_error', httpStatus: 200, errorCode: 'draw_feed_json', latestIssue: null });
    expect(JSON.stringify(result)).not.toContain('secret');
  });

  it('continues the other probe after a network exception and sanitizes its message', async () => {
    const fetchImpl: typeof fetch = async (url) => {
      if (!String(url).includes('history.')) throw new Error('secret credential or URL');
      return json([row]);
    };
    const result = await probeDrawFeeds({ year: 2026, fetchImpl });
    expect(result.latest).toMatchObject({ status: 'fetch_error', httpStatus: null, errorCode: 'draw_feed_network' });
    expect(result.history.status).toBe('ok');
    expect(JSON.stringify(result)).not.toContain('secret');
  });

  it('distinguishes timeout from invalid source data', async () => {
    const fetchImpl: typeof fetch = async (url, init) => {
      if (String(url).includes('history.')) return json([{ ...row, openCode: '1,2,3' }]);
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('private timeout detail')), { once: true });
      });
    };
    const result = await probeDrawFeeds({ year: 2026, timeoutMs: 15, fetchImpl });
    expect(result.latest).toMatchObject({ status: 'timeout', errorCode: 'draw_feed_timeout', httpStatus: null });
    expect(result.history).toMatchObject({ status: 'parse_error', errorCode: 'draw_feed_invalid_numbers', httpStatus: 200 });
  });

  it('does not suppress latest when the requested history year is invalid', async () => {
    const fetchImpl: typeof fetch = vi.fn(async () => json([row]));
    const result = await probeDrawFeeds({ year: 1999, fetchImpl });
    expect(result.latest.status).toBe('ok');
    expect(result.history).toMatchObject({ status: 'config_error', errorCode: 'draw_feed_invalid_year', httpStatus: null });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});