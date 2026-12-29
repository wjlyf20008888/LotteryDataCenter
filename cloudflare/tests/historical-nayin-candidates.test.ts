import { describe, expect, it } from 'vitest';
import { getHistoricalNaYinCandidate, HISTORICAL_NAYIN_PROVENANCE, type NaYinElement } from '../src/historical-nayin-candidates';

// Explicit tables in the hashed SpecialPlayTests.cs, lines 11–27.
const acceptance: Record<2026 | 2027, Record<NaYinElement, readonly number[]>> = {
  2026: {
    金: [4, 5, 12, 13, 26, 27, 34, 35, 42, 43],
    木: [8, 9, 16, 17, 24, 25, 38, 39, 46, 47],
    水: [1, 14, 15, 22, 23, 30, 31, 44, 45],
    火: [2, 3, 10, 11, 18, 19, 32, 33, 40, 41, 48, 49],
    土: [6, 7, 20, 21, 28, 29, 36, 37],
  },
  2027: {
    金: [5, 6, 13, 14, 27, 28, 35, 36, 43, 44],
    木: [9, 10, 17, 18, 25, 26, 39, 40, 47, 48],
    水: [1, 2, 15, 16, 23, 24, 31, 32, 45, 46],
    火: [3, 4, 11, 12, 19, 20, 33, 34, 41, 42, 49],
    土: [7, 8, 21, 22, 29, 30, 37, 38],
  },
};

describe('historical NaYin preview candidates', () => {
  it.each([2026, 2027] as const)('matches every number in the %i legacy acceptance table', year => {
    const candidate = getHistoricalNaYinCandidate(year);
    expect(candidate.evidenceCoverage).toBe('legacy_acceptance_table');
    expect(candidate.rows.map(row => row.number)).toEqual(Array.from({ length: 49 }, (_, i) => i + 1));
    for (const element of Object.keys(acceptance[year]) as NaYinElement[]) {
      expect(candidate.rows.filter(row => row.element === element).map(row => row.number)).toEqual(acceptance[year][element]);
    }
  });

  it('keeps every preview pending, disabled and without confirmed source or boundary', () => {
    for (const year of [1900, 2025, 2026, 2027, 2200]) {
      const candidate = getHistoricalNaYinCandidate(year);
      expect(candidate).toMatchObject({
        year, status: 'pending_review', isEnabled: false,
        targetSourceKey: null, targetSourceStatus: 'unconfirmed',
        effectiveBoundary: null, effectiveBoundaryStatus: 'unconfirmed',
      });
      expect(candidate.evidenceCoverage).toBe(year === 2026 || year === 2027 ? 'legacy_acceptance_table' : 'legacy_algorithm_only');
    }
  });

  it('pins both historical source hashes and returns immutable previews', () => {
    expect(HISTORICAL_NAYIN_PROVENANCE.algorithmSha256).toBe('56FFA78E6496324EF767669714764D6A0E9C624A5D59DB562FC9B0356B242337');
    expect(HISTORICAL_NAYIN_PROVENANCE.acceptanceSha256).toBe('D0AE1E55E3AC2930AE45730EDFF890A54BEDC73E2E4F5BA574B5ECA35B202217');
    const candidate = getHistoricalNaYinCandidate(2026);
    expect(Object.isFrozen(candidate)).toBe(true);
    expect(Object.isFrozen(candidate.rows)).toBe(true);
    expect(candidate.rows.every(Object.isFrozen)).toBe(true);
    expect(Object.isFrozen(candidate.provenance)).toBe(true);
    expect(getHistoricalNaYinCandidate(2026)).toEqual(candidate);
  });

  it('preserves the legacy sixty year cycle and validates the input range', () => {
    expect(getHistoricalNaYinCandidate(1900).rows).toEqual(getHistoricalNaYinCandidate(1960).rows);
    expect(getHistoricalNaYinCandidate(2140).rows).toEqual(getHistoricalNaYinCandidate(2200).rows);
    for (const year of [1899, 2201, 2026.5, NaN, Infinity, -Infinity, '2026' as unknown as number]) {
      expect(() => getHistoricalNaYinCandidate(year)).toThrow(RangeError);
    }
  });
});
