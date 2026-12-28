import { describe, expect, it, vi } from 'vitest';
import { fetchDrawHistory, fetchLatestDraw, parseDrawFeed, parseDrawFeedRecord, readHistoricalDraws, readLatestDraw } from '../src/draw-feed';

const row = {
  expect: '2025123', openTime: '2025-05-03 21:32:32', type: '8',
  openCode: '37,30,49,16,09,12,45', verify: false,
};

function response(payload: unknown): typeof fetch {
  return vi.fn(async () => new Response(JSON.stringify(payload), {
    headers: { 'content-type': 'application/json' },
  }));
}

describe('Macau draw feed', () => {
  it('maps the LotteryManager fixture without sorting the seven positions', () => {
    expect(parseDrawFeedRecord(row)).toMatchObject({
      issueYear: 2025, issueNo: 123, issueKey: 'new_macau_mark_six:2025:123',
      openTime: '2025-05-03T13:32:32.000Z', drawDate: '2025-05-03',
      orderedNumbers: [37, 30, 49, 16, 9, 12, 45], frontSix: [37, 30, 49, 16, 9, 12],
      specialNumber: 45, drawStatus: 'confirmed', positioned: true, identityReliable: true,
      verified: false, sourceVerified: false,
    });
  });

  it.each([
    [{ expect: '123' }, 'invalid_issue'],
    [{ expect: '2025000' }, 'invalid_issue'],
    [{ expect: '2024123' }, 'issue_year_mismatch'],
    [{ openTime: '2025-02-30 21:32:32' }, 'invalid_time'],
    [{ openTime: '2025-05-03 24:00:00' }, 'invalid_time'],
    [{ openTime: '2025-05-03 21:32:32 garbage' }, 'invalid_time'],
    [{ type: '7' }, 'invalid_type'],
    [{ openCode: '1,2,3,4,5,6,6' }, 'invalid_numbers'],
    [{ openCode: '1,2,3,4,5,6,50' }, 'invalid_numbers'],
    [{ openCode: '0,2,3,4,5,6,7' }, 'invalid_numbers'],
    [{ openCode: '1,2,3,4,5,6,7.0' }, 'invalid_numbers'],
    [{ openCode: '1,2,3,4,5,,6,7' }, 'invalid_numbers'],
    [{ openCode: '1,2,3,4,5,6' }, 'invalid_numbers'],
  ])('rejects malformed source data %j', (change, reason) => {
    expect(() => parseDrawFeedRecord({ ...row, ...change })).toThrow(`draw_feed_${reason}`);
  });

  it('reads latest and preserves the endpoint as provenance', async () => {
    const fetchImpl = response({ data: [row] });
    const result = await fetchLatestDraw({ fetchImpl, latestUrl: 'https://example.test/latest' });
    expect(result.source).toBe('https://example.test/latest');
    expect(fetchImpl).toHaveBeenCalledWith('https://example.test/latest', expect.objectContaining({ method: 'GET' }));
  });

  it('bounds one year of history and sorts by issue descending', async () => {
    const fetchImpl = response([row, { ...row, expect: '2025125' }, { ...row, expect: '2025124' }]);
    const result = await fetchDrawHistory(2025, { fetchImpl, historyUrl: 'https://example.test/{year}', limit: 2 });
    expect(result.map((item) => item.issueNo)).toEqual([125, 124]);
    expect(result[0].source).toBe('https://example.test/2025');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('rejects duplicate issues and history without the requested year', async () => {
    await expect(fetchDrawHistory(2025, { fetchImpl: response([row, row]) })).rejects.toThrow('duplicate_issue');
    await expect(fetchDrawHistory(2024, { fetchImpl: response([row]) })).rejects.toThrow('history_year_mismatch');
  });

  it('filters mixed history by issue year before sorting and limiting', async () => {
    const previous = [362, 363, 364, 365].map((issue) => ({ ...row, expect: `2025${issue}`, openTime: 'invalid' }));
    const current = [1, 2, 3].map((issue) => ({ ...row, expect: `2026${String(issue).padStart(3, '0')}`, openTime: '2026-01-03 21:32:32' }));
    const draws = await fetchDrawHistory(2026, { fetchImpl: response({ result: true, data: [...previous, ...current] }), limit: 2 });
    expect(draws.map((draw) => draw.issueNo)).toEqual([3, 2]);
    expect(draws.every((draw) => draw.issueYear === 2026)).toBe(true);
    await expect(fetchDrawHistory(2026, { fetchImpl: response([...previous]) })).rejects.toThrow('history_year_mismatch');
    await expect(fetchDrawHistory(2026, { fetchImpl: response([{ ...current[0], openCode: '1,2,3' }]) })).rejects.toThrow('invalid_numbers');
  });

  it('validates bounds and templates before requesting', async () => {
    const fetchImpl = response([]);
    await expect(fetchDrawHistory(2025.5, { fetchImpl })).rejects.toThrow('invalid_year');
    await expect(fetchDrawHistory(2025, { fetchImpl, limit: 501 })).rejects.toThrow('invalid_limit');
    await expect(fetchDrawHistory(2025, { fetchImpl, historyUrl: 'https://example.test/' })).rejects.toThrow('invalid_history_url');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('surfaces HTTP, malformed response and empty latest failures', async () => {
    const badHttp: typeof fetch = async () => new Response(null, { status: 503 });
    await expect(fetchLatestDraw({ fetchImpl: badHttp })).rejects.toThrow('http_503');
    await expect(fetchLatestDraw({ fetchImpl: response({ error: 'bad' }) })).rejects.toThrow('invalid_response');
    await expect(fetchLatestDraw({ fetchImpl: response([]) })).rejects.toThrow('empty_response');
    await expect(fetchDrawHistory(2025, { fetchImpl: response([]) })).rejects.toThrow('history_year_mismatch');
  });

  it('exposes the reader contract and accepts the observed history wrapper', async () => {
    const fetchImpl = response({ result: true, code: 200, data: [row] });
    const history = await readHistoricalDraws(2025, {
      fetchImpl, historyUrlTemplate: 'https://example.test/{year}', limit: 1,
    });
    expect(history[0]).toMatchObject({ source: 'https://example.test/2025', sourceVerified: false });
    expect(await readLatestDraw({ fetchImpl })).toMatchObject({ issueYear: 2025, issueNo: 123 });
    expect(parseDrawFeed([row], { expectedYear: 2025, source: 'fixture' })[0].source).toBe('fixture');
  });

  it('rejects an upstream error even when data is present and retains unknown verification', () => {
    expect(() => parseDrawFeed({ result: false, data: [row] })).toThrow('upstream_error');
    expect(parseDrawFeed([{ ...row, verify: undefined }])[0].sourceVerified).toBeNull();
    expect(() => parseDrawFeed([row, { ...row, openCode: '1,2,3' }], { limit: 1 })).toThrow('invalid_numbers');
  });
});
