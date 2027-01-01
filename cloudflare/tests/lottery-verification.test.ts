import { describe, expect, it } from 'vitest';
import { parseDrawNumbersJson, parseIssueIdentity, summarizeHistory, toDrawRecord, verifyPrediction } from '../src/lottery-verification';

const draw = (numbersJson: unknown = [1, 2, 3, 4, 5, 6, 49]) => toDrawRecord({ issueKey: '2026:361', issueNo: 361, issueYear: 2026, drawDate: '2026-12-27', status: 'confirmed', numbersJson });

describe('lottery verification draw parsing', () => {
  it('preserves the original seven-number order and separates front six/special', () => {
    const parsed = parseDrawNumbersJson('["03","18","27","31","36","42","49"]');
    expect(parsed).toMatchObject({ status: 'confirmed', positioned: true, frontSix: [3, 18, 27, 31, 36, 42], specialNumber: 49 });
    expect(parsed.orderedNumbers).toEqual([3, 18, 27, 31, 36, 42, 49]);
  });

  it('rejects duplicates and does not silently shift the special number', () => {
    const parsed = parseDrawNumbersJson([1, 2, 3, 4, 5, 5, 49]);
    expect(parsed.status).toBe('invalid');
    expect(parsed.positioned).toBe(false);
  });

  it('requires explicit positions for an object payload', () => {
    expect(parseDrawNumbersJson({ numbers: [1, 2, 3, 4, 5, 6, 49] })).toMatchObject({ status: 'unknown', positioned: false });
    expect(parseDrawNumbersJson({ regularNumbers: [1, 2, 3, 4, 5, 6], specialNumber: 49 })).toMatchObject({ status: 'confirmed', positioned: true });
  });

  it('accepts strict operator text but never extracts numbers from prose', () => {
    expect(parseDrawNumbersJson('01,02,03,04,05,06+49')).toMatchObject({ status: 'confirmed', positioned: true, frontSix: [1, 2, 3, 4, 5, 6], specialNumber: 49 });
    expect(parseDrawNumbersJson('开奖参考：01、02、03、04、05、06、49')).toMatchObject({ status: 'unknown', positioned: false });
    expect(parseDrawNumbersJson('01,02,03,04,05,06,50').status).toBe('invalid');
  });

  it('keeps a drawNumbers-only object unpositioned', () => {
    expect(parseDrawNumbersJson({ drawNumbers: [1, 2, 3, 4, 5, 6, 49] })).toMatchObject({ status: 'unknown', positioned: false });
  });
});
describe('lottery verification rules', () => {
  it('resolves a missing prediction year from the year-scoped archive key', () => {
    const draw365 = toDrawRecord({
      issueKey: 'new_macau_mark_six:2026:365', issueNo: 365, issueYear: 2026,
      drawDate: '2026-12-31T13:30:00.000Z', status: 'confirmed', numbersJson: [1, 2, 3, 4, 5, 6, 49],
    });
    const result = verifyPrediction({ issueKey: '2026:365', issueNo: 365, numbers: [49], direction: '正选', drawScope: 'seventh', recordStatus: 'observed', collectionTiming: 'pre_draw' }, draw365);
    expect(draw365).toMatchObject({ issueYear: 2026, identityReliable: true });
    expect(result).toMatchObject({ issueYear: 2026, checkStatus: 'verified_hit' });
  });

  it('supports the next-year issue reset without mixing the previous year', () => {
    expect(parseIssueIdentity('new_macau_mark_six:2027:001')).toEqual({ issueYear: 2027, issueNo: 1 });
    const draw2027 = toDrawRecord({
      issueKey: 'new_macau_mark_six:2027:001', issueNo: 1,
      drawDate: '2027-01-02', status: 'confirmed', numbersJson: [1, 2, 3, 4, 5, 6, 49],
    });
    const nextYear = verifyPrediction({ issueKey: '2027-001', issueNo: 1, numbers: [49], direction: '正选', drawScope: 'seventh', recordStatus: 'observed', collectionTiming: 'pre_draw' }, draw2027);
    const previousYear = verifyPrediction({ issueKey: '2026-001', issueNo: 1, issueYear: 2026, numbers: [49], direction: '正选', drawScope: 'seventh', recordStatus: 'observed', collectionTiming: 'pre_draw' }, draw2027);
    expect(draw2027).toMatchObject({ issueYear: 2027, identityReliable: true });
    expect(nextYear).toMatchObject({ issueYear: 2027, checkStatus: 'verified_hit' });
    expect(previousYear).toMatchObject({ checkStatus: 'pending_verification' });
    expect(previousYear.verificationReason).toContain('不是同一期');
  });

  it('requires a matching year and a valid dated draw even when a key is supplied', () => {
    const prediction = { issueNo: 361, numbers: [49], direction: '正选' as const,
      drawScope: 'seventh' as const, recordStatus: 'observed' as const, collectionTiming: 'pre_draw' as const };
    expect(verifyPrediction(prediction, draw()).checkStatus).toBe('pending_verification');
    for (const input of [
      { issueKey: '2026:361', issueNo: 361 },
      { issueKey: '2026:361', issueNo: 361, issueYear: 2026, drawDate: '2026-02-30' },
      { issueKey: '2026:361', issueNo: 361, issueYear: 2026, drawDate: '2025-12-27' },
      { issueKey: '2025:361', issueNo: 361, issueYear: 2026, drawDate: '2026-12-27' },
    ]) {
      const untrusted = toDrawRecord({ ...input, status: 'confirmed', numbersJson: [1, 2, 3, 4, 5, 6, 49], identityReliable: true });
      expect(untrusted.identityReliable).toBe(false);
      expect(verifyPrediction({ ...prediction, issueYear: 2026 }, untrusted).checkStatus).toBe('pending_verification');
    }
    expect(verifyPrediction({ ...prediction, issueYear: 2026, issueKey: '2025:361' }, draw()).checkStatus).toBe('pending_verification');
  });

  it('checks a front-six prediction only against the front six', () => {
    const result = verifyPrediction({ issueYear: 2026, issueNo: 361, numbers: [49], direction: '正选', drawScope: 'front_six', recordStatus: 'observed', collectionTiming: 'pre_draw' }, draw());
    expect(result.checkStatus).toBe('verified_miss');
    expect(result.checkedNumbers).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('checks a special-number prediction only against the seventh number', () => {
    const result = verifyPrediction({ issueYear: 2026, issueNo: 361, numbers: [49], direction: '正选', drawScope: 'seventh', recordStatus: 'observed', collectionTiming: 'pre_draw' }, draw());
    expect(result.checkStatus).toBe('verified_hit');
    expect(result.hitCount).toBe(1);
  });

  it('supports all-seven scope explicitly', () => {
    const result = verifyPrediction({ issueYear: 2026, issueNo: 361, numbers: [49], direction: '正选', drawScope: 'all_7', recordStatus: 'observed', collectionTiming: 'pre_draw' }, draw());
    expect(result.checkStatus).toBe('verified_hit');
  });

  it('treats exclusion and no-hit predictions inversely', () => {
    const exclusionHit = verifyPrediction({ issueYear: 2026, issueNo: 361, numbers: [49], direction: '排除', drawScope: 'seventh', recordStatus: 'observed', collectionTiming: 'pre_draw' }, draw());
    const exclusionMiss = verifyPrediction({ issueYear: 2026, issueNo: 361, numbers: [48], direction: '不中', drawScope: 'seventh', recordStatus: 'observed', collectionTiming: 'pre_draw' }, draw());
    expect(exclusionHit.checkStatus).toBe('verified_miss');
    expect(exclusionMiss.checkStatus).toBe('verified_hit');
  });

  it('uses the required hit count for combination predictions', () => {
    const result = verifyPrediction({ issueYear: 2026, issueNo: 361, numbers: [1, 2, 48], direction: '正选', drawScope: 'all_7', recordStatus: 'observed', requiredHitCount: 2, collectionTiming: 'pre_draw' }, draw());
    expect(result.hitCount).toBe(2);
    expect(result.checkStatus).toBe('verified_hit');
  });

  it('keeps conflict, gap and not-drawn states out of the hit rate', () => {
    const results = [
      verifyPrediction({ issueYear: 2026, issueNo: 361, numbers: [1], direction: '正选', drawScope: 'front_six', recordStatus: 'observed', collectionTiming: 'pre_draw' }, draw()),
      verifyPrediction({ issueYear: 2026, issueNo: 360, numbers: [1], direction: '正选', drawScope: 'front_six', recordStatus: 'observed', collectionTiming: 'post_draw' }, draw()),
      verifyPrediction({ issueYear: 2026, issueNo: 359, numbers: [1], direction: '正选', drawScope: 'front_six', recordStatus: 'gap', missingKind: 'source_omission', collectionTiming: 'pre_draw' }, draw()),
      verifyPrediction({ issueYear: 2026, issueNo: 358, numbers: [1], direction: '正选', drawScope: 'front_six', recordStatus: 'observed', conflict: true, collectionTiming: 'pre_draw' }, draw()),
      verifyPrediction({ issueYear: 2026, issueNo: 357, numbers: [1], direction: '正选', drawScope: 'front_six', recordStatus: 'observed', collectionTiming: 'pre_draw' }, toDrawRecord({ issueKey: '2026:357', issueNo: 357, status: 'not_drawn', numbersJson: null })),
    ];
    const stats = summarizeHistory(results);
    expect(results[3].checkStatus).toBe('conflict');
    expect(stats).toMatchObject({ sampleCount: 1, hitCount: 1, missCount: 0, pendingCount: 2, conflictCount: 1, postDrawCount: 1, hitRate: 1 });
  });

  it('does not show a false zero percent when there are no eligible samples', () => {
    const result = summarizeHistory([verifyPrediction({ issueYear: 2026, issueNo: 361, numbers: [], direction: '待核', drawScope: 'front_six', recordStatus: 'observed' }, draw())]);
    expect(result.sampleCount).toBe(0);
    expect(result.hitRate).toBeNull();
  });

  it('rejects a draw from a different issue instead of cross-verifying', () => {
    const result = verifyPrediction({ issueYear: 2026, issueNo: 360, issueKey: '2026:360', numbers: [49], direction: '正选', drawScope: 'seventh', recordStatus: 'observed', collectionTiming: 'pre_draw' }, draw());
    expect(result.checkStatus).toBe('pending_verification');
    expect(result.verificationReason).toContain('不是同一期');
  });

  it('does not count unknown collection timing in the hit rate', () => {
    const result = verifyPrediction({ issueYear: 2026, issueNo: 361, numbers: [49], direction: '正选', drawScope: 'seventh', recordStatus: 'observed' }, draw());
    expect(result.checkStatus).toBe('verified_hit');
    expect(result.eligibleForRate).toBe(false);
    expect(summarizeHistory([result]).hitRate).toBeNull();
  });

  it('rejects duplicate or out-of-range prediction numbers', () => {
    const duplicate = verifyPrediction({ issueYear: 2026, issueNo: 361, numbers: [49, 49], direction: '正选', drawScope: 'seventh', recordStatus: 'observed', collectionTiming: 'pre_draw' }, draw());
    const outOfRange = verifyPrediction({ issueYear: 2026, issueNo: 361, numbers: [50], direction: '正选', drawScope: 'seventh', recordStatus: 'observed', collectionTiming: 'pre_draw' }, draw());
    expect(duplicate.checkStatus).toBe('pending_verification');
    expect(outOfRange.checkStatus).toBe('pending_verification');
  });

  it('rejects confirmed draws without a reliable identity', () => {
    const untrusted = toDrawRecord({ issueKey: 'unknown:361', issueNo: 361, status: 'confirmed', numbersJson: [1, 2, 3, 4, 5, 6, 49] });
    const result = verifyPrediction({ issueYear: 2026, issueNo: 361, numbers: [49], direction: '正选', drawScope: 'seventh', recordStatus: 'observed', collectionTiming: 'pre_draw' }, untrusted);
    expect(result.checkStatus).toBe('pending_verification');
    expect(result.verificationReason).toContain('可靠');
  });
});
