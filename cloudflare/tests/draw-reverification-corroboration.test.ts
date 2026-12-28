import { describe, expect, it } from 'vitest';
import { resolveDrawCorroboration } from '../src/draw-reverification';
import { LOTTERY_ID } from '../src/domain';

const draw = {
  lotteryId: LOTTERY_ID, issueYear: 2026, issueNo: 361, drawDate: '2026-12-27',
  numbersJson: '[5,31,24,6,17,12,30]',
};
const evidence = (url: string) => ({
  ...draw, url, kind: 'public_corroboration', reviewedAt: '2026-12-28T00:00:00Z',
});
const first = evidence('https://1386668.com/history/361');
const second = evidence('https://711kj.cc/lottery/XOMLHC?panel=history');

describe('public draw corroboration', () => {
  it('requires two distinct sites and preserves ordered positions', () => {
    expect(resolveDrawCorroboration(draw, [])).toBe('unknown');
    expect(resolveDrawCorroboration(draw, [first])).toBe('unknown');
    expect(resolveDrawCorroboration(draw, [first, evidence('https://www.1386668.com/history/361')])).toBe('unknown');
    expect(resolveDrawCorroboration(draw, [first, second])).toBe('corroborated');
    expect(resolveDrawCorroboration(draw, [first, { ...second, numbersJson: '[5,31,24,6,17,30,12]' }])).toBe('conflict');
  });

  it('rejects mismatched identity and dates even when the numbers agree', () => {
    for (const mismatch of [
      { lotteryId: 'other' }, { issueYear: 2025 }, { issueNo: 360 }, { drawDate: '2026-12-26' },
    ]) {
      expect(resolveDrawCorroboration(draw, [first, { ...second, ...mismatch }])).toBe('conflict');
    }
    expect(resolveDrawCorroboration({ ...draw, drawDate: '2026-02-30' }, [first, second])).toBe('unknown');
    expect(resolveDrawCorroboration({ ...draw, issueYear: 2025 }, [first, second])).toBe('unknown');
  });

  it('keeps malformed, unreviewed and excessive evidence unknown', () => {
    for (const invalid of [
      { numbersJson: '[1,1,2,3,4,5,6]' }, { url: 'http://711kj.cc/361' },
      { url: 'https://user:pass@711kj.cc/361' }, { kind: 'official' },
      { reviewedAt: '2026-02-30T00:00:00Z' }, { reviewedAt: '2026-12-28 00:00:00' },
    ]) {
      expect(resolveDrawCorroboration(draw, [first, { ...second, ...invalid }])).toBe('unknown');
    }
    expect(resolveDrawCorroboration(draw, Array(17).fill(first))).toBe('unknown');
  });
});
