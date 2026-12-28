import { describe, expect, it, vi } from 'vitest';
import { parseManualDrawImport, readDrawsWithFallback, readRecentConfirmedDraws, readRecentDraws } from '../src/lottery-draw-source';

function fakeDb(rows: unknown[], shouldFail = false) {
  let sql = '';
  let binds: unknown[] = [];
  return {
    db: {
      prepare(value: string) {
        sql = value;
        return {
          bind(...values: unknown[]) {
            binds = values;
            return { all: async <T>() => { if (shouldFail) throw new Error('upstream reset'); return { results: rows as T[] }; } };
          },
        };
      },
    },
    get sql() { return sql; },
    get binds() { return binds; },
  };
}

describe('lottery draw source adapter', () => {
  it('reads a bounded confirmed window and preserves ascending issue order', async () => {
    const fixture = fakeDb([
      { issueNo: 361, drawDate: '2026-12-27', numbersJson: [1, 2, 3, 4, 5, 6, 49], status: 'confirmed' },
      { issueNo: 360, drawDate: '2026-12-26', numbersJson: { regularNumbers: [7, 8, 9, 10, 11, 12], specialNumber: 13 }, status: 'confirmed' },
    ]);
    const result = await readRecentConfirmedDraws(fixture.db, 'new_macau_mark_six', 10);
    expect(fixture.sql).toContain("status='confirmed'");
    expect(fixture.binds).toEqual(['new_macau_mark_six', 10]);
    expect(result.records.map((row) => row.issueNo)).toEqual([360, 361]);
    expect(result.source).toBe('d1');
    expect(result.records[1].identityReliable).toBe(true);
    expect(result.records[0].specialNumber).toBe(13);
    expect(result.records[1].frontSix).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('does not infer positions from a numbers-only object and counts invalid rows', async () => {
    const fixture = fakeDb([
      { issueNo: 360, drawDate: null, numbersJson: { numbers: [1, 2, 3, 4, 5, 6, 49] }, status: 'confirmed' },
      { issueNo: 359, drawDate: '2026-12-25', numbersJson: [1, 2, 3, 4, 5, 5, 49], status: 'confirmed' },
    ]);
    const result = await readRecentConfirmedDraws(fixture.db, 'new_macau_mark_six');
    expect(result.unpositionedRows).toBe(1);
    expect(result.invalidRows).toBe(1);
    expect(result.records.find((row) => row.issueNo === 360)?.issueYear).toBeUndefined();
    expect(result.records.find((row) => row.issueNo === 359)?.drawStatus).toBe('invalid');
  });

  it('keeps not-drawn and invalid statuses available to the verifier', async () => {
    const fixture = fakeDb([
      { issueNo: 361, drawDate: '2026-12-27', numbersJson: null, status: 'not_drawn' },
      { issueNo: 360, drawDate: '2026-12-26', numbersJson: [1, 2, 3, 4, 5, 5, 49], status: 'confirmed' },
    ]);
    const result = await readRecentDraws(fixture.db, 'new_macau_mark_six', 10);
    expect(result.records.map((record) => record.drawStatus)).toEqual(['invalid', 'not_drawn']);
    expect(result.invalidRows).toBe(1);
  });

  it('uses an explicitly configured fallback after a D1 failure', async () => {
    const fixture = fakeDb([], true);
    const read = vi.fn(async () => ({ rows: [{ issueNo: 361, issueYear: 2026, drawDate: '2026-12-27', numbersJson: '01 02 03 04 05 06 49', status: 'confirmed' }], errors: [] }));
    const result = await readDrawsWithFallback(fixture.db, 'new_macau_mark_six', { fallback: { name: 'operator-import', read } });
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ reason: 'd1_error' }));
    expect(result).toMatchObject({ source: 'manual', fallbackUsed: true });
    expect(result.records[0]).toMatchObject({ issueNo: 361, drawStatus: 'confirmed', specialNumber: 49 });
    expect(result.errors).toContain('D1开奖查询失败');
  });

  it('parses JSON and CSV operator imports without fabricating invalid rows', () => {
    const json = parseManualDrawImport(JSON.stringify({ draws: [
      { issueNo: 361, issueYear: 2026, drawDate: '2026-12-27', numbersJson: [1, 2, 3, 4, 5, 6, 49], status: 'confirmed' },
      { issueNo: 'bad', numbersJson: [1, 2, 3, 4, 5, 6, 49] },
    ] }));
    expect(json.rows).toHaveLength(1);
    expect(json.errors).toEqual(['第2条缺少有效期号']);
    const csv = parseManualDrawImport('issue_no,issue_year,draw_date,numbers_json,status\n361,2026,2026-12-27,"01,02,03,04,05,06,49",confirmed');
    expect(csv.errors).toEqual([]);
    expect(csv.rows[0]).toMatchObject({ issueNo: '361', issueYear: '2026', drawDate: '2026-12-27' });
  });
});
