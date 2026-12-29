/**
 * Historical NaYin candidates for preview only. The legacy algorithm and its
 * acceptance tables are recorded in HISTORICAL_NAYIN_PROVENANCE. Neither the
 * target source nor the effective issue/date boundary has been confirmed.
 */
export type NaYinElement = '金' | '木' | '水' | '火' | '土';

export const HISTORICAL_NAYIN_PROVENANCE = Object.freeze({
  project: 'LotteryManager V6.1',
  backup: 'net462-auto-balance-before-r37-20261221-174544',
  algorithmPath: 'src/LotteryManager.V6_1.Domain/NumberAttributes.cs',
  algorithmSha256: '56FFA78E6496324EF767669714764D6A0E9C624A5D59DB562FC9B0356B242337',
  acceptancePath: 'tests/LotteryManager.V6_1.Tests/SpecialPlayTests.cs',
  acceptanceSha256: 'D0AE1E55E3AC2930AE45730EDFF890A54BEDC73E2E4F5BA574B5ECA35B202217',
} as const);

// The order and the modulo calculation follow GetFiveElement in the hashed backup.
const NAYIN_CYCLE = [
  '金', '火', '木', '土', '金', '火', '水', '土', '金', '木',
  '水', '土', '火', '木', '水', '金', '火', '木', '土', '金',
  '火', '水', '土', '金', '木', '水', '土', '火', '木', '水',
] as const satisfies readonly NaYinElement[];

export interface HistoricalNaYinRow {
  readonly number: number;
  readonly element: NaYinElement;
}

export interface HistoricalNaYinCandidate {
  readonly year: number;
  readonly status: 'pending_review';
  readonly isEnabled: false;
  readonly targetSourceKey: null;
  readonly targetSourceStatus: 'unconfirmed';
  readonly effectiveBoundary: null;
  readonly effectiveBoundaryStatus: 'unconfirmed';
  readonly evidenceCoverage: 'legacy_acceptance_table' | 'legacy_algorithm_only';
  readonly provenance: typeof HISTORICAL_NAYIN_PROVENANCE;
  readonly rows: readonly HistoricalNaYinRow[];
}

/**
 * Reproduce the historical algorithm for a calendar year. The legacy function
 * accepts 1900–2200. Only 2026 and 2027 have explicit tables in the cited test.
 * The year does not establish the target source's effective issue or date.
 */
export function getHistoricalNaYinCandidate(year: number): HistoricalNaYinCandidate {
  if (!Number.isInteger(year) || year < 1900 || year > 2200) {
    throw new RangeError('历史纳音候选年份必须为 1900 至 2200 的整数');
  }

  const rows = Object.freeze(Array.from({ length: 49 }, (_, index) => {
    const number = index + 1;
    const cycleIndex = ((year - number + 1 - 1984) % 60 + 60) % 60;
    const element = NAYIN_CYCLE[Math.floor(cycleIndex / 2)];
    return Object.freeze({ number, element });
  }));

  return Object.freeze({
    year,
    status: 'pending_review',
    isEnabled: false,
    targetSourceKey: null,
    targetSourceStatus: 'unconfirmed',
    effectiveBoundary: null,
    effectiveBoundaryStatus: 'unconfirmed',
    evidenceCoverage: year === 2026 || year === 2027 ? 'legacy_acceptance_table' : 'legacy_algorithm_only',
    provenance: HISTORICAL_NAYIN_PROVENANCE,
    rows,
  });
}
