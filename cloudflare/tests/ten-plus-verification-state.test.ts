import { describe, expect, it } from 'vitest';
import {
  encodeTenPlusVerificationStatus,
  formatTenPlusVerificationStatus,
  parseTenPlusVerificationStatus,
  summarizeTenPlusVerificationStatuses,
} from '../src/ten-plus-verification-state';

describe('ten-plus verification state persistence contract', () => {
  it('keeps formal and provisional outcomes separate without duplicating hit/miss counts', () => {
    const summary = summarizeTenPlusVerificationStatuses([
      'verified_hit|pre_draw|正式证据',
      'verified_miss|pre_draw|正式证据',
      'provisional_hit|unknown|采集时点未确认',
      'provisional_miss|post_draw|开奖后取得',
      'pending_verification|unknown|玩法范围缺失',
    ]);

    expect(summary).toEqual({
      scanned: 5, formal: 2, formalHits: 1, formalMisses: 1,
      provisional: 2, provisionalHits: 1, provisionalMisses: 1,
      checked: 4, hits: 2, misses: 2, pending: 1, unknown: 0,
      accounted: 5, completionRate: 80, partitionComplete: true,
    });
    expect(summary.checked + summary.pending).toBe(summary.scanned);
    expect(summary.hits + summary.misses).toBe(summary.checked);
  });

  it('preserves the concrete reason and normalizes the persisted token', () => {
    const encoded = encodeTenPlusVerificationStatus({
      status: 'verified_miss', timing: 'unknown', reason: '平码范围未确认|不要覆盖', sourceVerified: 0,
    });
    expect(encoded).toBe('provisional_miss|unknown|平码范围未确认／不要覆盖');
    expect(parseTenPlusVerificationStatus(encoded)).toMatchObject({
      bucket: 'provisional_miss', provisional: true, reason: '平码范围未确认／不要覆盖',
    });
    expect(formatTenPlusVerificationStatus('pending_verification|unknown|玩法范围缺失'))
      .toContain('玩法范围缺失');
  });

  it('treats an empty or legacy status as one pending bucket', () => {
    const summary = summarizeTenPlusVerificationStatuses([null, '', 'unverified']);
    expect(summary).toMatchObject({ scanned: 3, pending: 3, checked: 0, accounted: 3, partitionComplete: true });
  });
});
