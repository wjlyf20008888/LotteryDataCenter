import { describe, expect, it } from 'vitest';
import {
  summarizeVerificationBatch,
  verifyPredictionWithSourceState,
  toDrawRecord,
} from '../src/lottery-verification';

const draw = toDrawRecord({
  issueKey: '2026:363',
  issueNo: 363,
  issueYear: 2026,
  drawDate: '2026-12-29',
  status: 'confirmed',
  numbersJson: [3, 18, 27, 31, 36, 42, 49],
});

const prediction = (drawScope: 'front_six' | 'seventh' | 'all_7', timing?: 'pre_draw' | 'post_draw' | 'unknown') => ({
  issueKey: '2026:363',
  issueNo: 363,
  issueYear: 2026,
  numbers: [49],
  direction: '正选' as const,
  drawScope,
  recordStatus: 'observed' as const,
  ...(timing ? { collectionTiming: timing } : {}),
});

describe('source and timing provenance for seven-number draw verification', () => {
  it('keeps front six, special and all-seven comparisons positional', () => {
    const front = verifyPredictionWithSourceState(prediction('front_six', 'pre_draw'), draw, { sourceVerified: 1, subjectKey: 'front' });
    const special = verifyPredictionWithSourceState(prediction('seventh', 'pre_draw'), draw, { sourceVerified: 1, subjectKey: 'special' });
    const all = verifyPredictionWithSourceState(prediction('all_7', 'pre_draw'), draw, { sourceVerified: 1, subjectKey: 'all' });

    expect(front).toMatchObject({ outcome: 'miss', evidenceTier: 'formal', checkedNumbers: [3, 18, 27, 31, 36, 42] });
    expect(special).toMatchObject({ outcome: 'hit', evidenceTier: 'formal', hitCount: 1, checkedNumbers: [49] });
    expect(all).toMatchObject({ outcome: 'hit', evidenceTier: 'formal', checkedNumbers: [3, 18, 27, 31, 36, 42, 49] });
  });

  it('does not block an objective comparison when source or timing is unproven', () => {
    const unverifiedSource = verifyPredictionWithSourceState(prediction('seventh', 'pre_draw'), draw, { sourceVerified: 0, subjectKey: 'source-0' });
    const unknownSource = verifyPredictionWithSourceState(prediction('seventh', 'pre_draw'), draw, { subjectKey: 'source-unknown' });
    const unknownTiming = verifyPredictionWithSourceState(prediction('seventh', 'unknown'), draw, { sourceVerified: 1, subjectKey: 'time-unknown' });

    expect(unverifiedSource).toMatchObject({ outcome: 'hit', evidenceTier: 'provisional', sourceState: 'unverified', sourceVerified: 0, eligibleForRate: false });
    expect(unknownSource).toMatchObject({ outcome: 'hit', evidenceTier: 'provisional', sourceState: 'unknown', sourceVerified: null, eligibleForRate: false });
    expect(unknownTiming).toMatchObject({ outcome: 'hit', evidenceTier: 'provisional', sourceState: 'verified', collectionTiming: 'unknown', eligibleForRate: false });
  });

  it('keeps formal and provisional hit/miss counts disjoint and idempotent', () => {
    const formalHit = verifyPredictionWithSourceState(prediction('seventh', 'pre_draw'), draw, { sourceVerified: 1, subjectKey: 'article-1' });
    const formalMiss = verifyPredictionWithSourceState({ ...prediction('front_six', 'pre_draw'), numbers: [49] }, draw, { sourceVerified: 1, subjectKey: 'article-2' });
    const provisionalHit = verifyPredictionWithSourceState(prediction('seventh', 'pre_draw'), draw, { sourceVerified: 0, subjectKey: 'article-3' });
    const provisionalMiss = verifyPredictionWithSourceState({ ...prediction('front_six', 'unknown'), numbers: [49] }, draw, { sourceVerified: 0, subjectKey: 'article-4' });
    const duplicateFormalHit = { ...formalHit };
    const pending = verifyPredictionWithSourceState({ ...prediction('seventh', 'pre_draw'), numbers: [] }, draw, { sourceVerified: 1, subjectKey: 'article-5' });

    const summary = summarizeVerificationBatch([formalHit, formalMiss, provisionalHit, provisionalMiss, duplicateFormalHit, pending]);
    expect(summary).toMatchObject({
      totalCount: 6,
      uniqueCount: 5,
      duplicateCount: 1,
      comparedCount: 4,
      formalCount: 2,
      provisionalCount: 2,
      formalHitCount: 1,
      formalMissCount: 1,
      provisionalHitCount: 1,
      provisionalMissCount: 1,
      objectiveHitCount: 2,
      objectiveMissCount: 2,
      sampleCount: 2,
      hitCount: 1,
      missCount: 1,
      pendingCount: 1,
      hitRate: 0.5,
    });
  });

  it('does not create a result from malformed or incomplete seven-number data', () => {
    const incomplete = toDrawRecord({
      issueKey: '2026:363', issueNo: 363, issueYear: 2026, drawDate: '2026-12-29',
      status: 'confirmed', numbersJson: [3, 18, 27, 31, 36, 42],
    });
    const result = verifyPredictionWithSourceState(prediction('seventh', 'pre_draw'), incomplete, { sourceVerified: 1, subjectKey: 'bad-draw' });
    expect(result).toMatchObject({ outcome: 'pending', evidenceTier: 'pending', drawStatus: 'unknown', eligibleForRate: false });
  });
});
