import { describe, expect, it } from 'vitest';
import { organizeArticleRecords, type OrganizerArticle, type OrganizerDrawResult } from '../src/article-organizer';

const article: OrganizerArticle = {
  id: 1, sourceId: 4, columnId: 28, columnName: '测试', issueNo: 356, issueYear: 2026,
  title: '平码尾数资料', contentHash: 'fixture', collectedAt: '2026-12-20T00:00:00Z', updatedAt: '2026-12-20T00:00:00Z',
  bodyText: '2026年第356期 平码尾数：【3尾】开 ??\n2026年第355期 平码尾数：【7尾】开 07 准',
};
const draw: OrganizerDrawResult = { regularNumbers: [7, 18, 22, 31, 40, 45], specialNumber: 49,
  allNumbers: [7, 18, 22, 31, 40, 45, 49], positioned: true, sourceVerified: true, drawDate: '2026-12-21' };
function historical(a = article, d = draw, key = '2026-355') {
  return organizeArticleRecords([a], 356, [], new Map([[key, d]]))[0].records.find((r) => r.issueNo === 355)!;
}

describe('organizer formal draw verification gate', () => {
  it('accepts verified, year-scoped draws with pre-draw evidence', () => {
    expect(historical()).toMatchObject({ verificationStatus: 'verified_hit', verifiedHitCount: 1 });
  });
  it('rejects unverified sources, mismatched years and missing or invalid dates', () => {
    for (const d of [{ ...draw, sourceVerified: false }, { ...draw, sourceVerified: undefined },
      { ...draw, drawDate: '2025-12-21' }, { ...draw, drawDate: '2026-02-30' }, { ...draw, drawDate: undefined }]) {
      expect(historical(article, d).verificationStatus).toBe('unverified');
      expect(historical(article, d).verifiedHitCount).toBeUndefined();
    }
    expect(historical(article, draw, '2025-355').verificationStatus).toBe('unverified');
  });
  it('rejects late edits, unzoned timestamps and unknown collection times', () => {
    for (const a of [{ ...article, updatedAt: '2026-12-21T01:00:00Z' },
      { ...article, collectedAt: '2026-12-20 10:00:00' }, { ...article, collectedAt: undefined }]) {
      expect(historical(a).verificationStatus).toBe('unverified');
    }
  });
});
