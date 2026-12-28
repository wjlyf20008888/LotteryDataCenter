import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildVerificationAttributeRows, lotteryManagerBaselineAttributes, LOTTERY_MANAGER_2026_REFERENCE, type RuleCatalogEntry } from '../src/article-organizer-rule-library';
import { createVerificationRuleFingerprint, createVerificationTimingFingerprint, resolveVerificationPlay, resolveVerificationTiming } from '../src/lottery-verification-rules';
import { toDrawRecord, verifyPrediction } from '../src/lottery-verification';
import type { VerificationTimingEvidence } from '../src/lottery-verification-model';

const hash = 'a'.repeat(64);
const evidence: VerificationTimingEvidence = {
  issueYear: 2026, issueNo: 361,
  capturedAt: '2026-12-27T20:59:59+08:00', drawAt: '2026-12-27T21:00:00+08:00',
  capturedContentSha256: hash, currentContentSha256: hash,
  captureEvidenceReference: 'snapshot:1', drawTimeReference: 'draw-schedule:1',
  captureEvidenceVerified: true, drawTimeVerified: true,
};
const play = (sourceLabel: string, gameplay = '号码', direction = '正选', subPlay = '') =>
  resolveVerificationPlay({ sourceLabel, gameplay, direction, subPlay });
const draw = toDrawRecord({ issueKey: '2026:361', issueYear: 2026, issueNo: 361,
  drawDate: '2026-12-27', status: 'confirmed', numbersJson: [1, 2, 3, 4, 5, 6, 49] });
const prediction = { issueYear: 2026, issueNo: 361, numbers: [49], direction: '正选' as const,
  drawScope: 'seventh' as const, recordStatus: 'observed' as const };

describe('verification scope and timing evidence', () => {
  it('requires an explicit, unambiguous scope and supported combination', () => {
    expect(play('特码出肖令', '生肖')).toEqual({ scope: 'seventh', requiredHitCount: 1 });
    expect(play('平码三中二', '号码')).toEqual({ scope: 'front_six', requiredHitCount: 2, selectionCount: 3 });
    expect(play('全七位杀码', '号码', '排除')).toEqual({ scope: 'all_7', requiredHitCount: 1 });
    for (const label of ['七码', '平码/特码', '平特肖', '特码号码组合', '平码四中二', '全七位特码']) {
      expect(play(label)).toBeUndefined();
    }
    expect(play('平码三中二', '号码', '排除')).toBeUndefined();
    expect(play('全七位', '待识别')).toBeUndefined();
  });

  it('compares timezone-aware instants and treats the cutoff as post-draw', () => {
    expect(resolveVerificationTiming(evidence)).toBe('pre_draw');
    expect(resolveVerificationTiming({ ...evidence, capturedAt: '2026-12-27T13:00:00Z' })).toBe('post_draw');
    expect(resolveVerificationTiming({ ...evidence, capturedAt: '2026-12-27T13:00:01Z' })).toBe('post_draw');
  });

  it('leaves incomplete, edited, invalid or unverified evidence unknown', () => {
    for (const change of [
      { capturedAt: '2026-12-27' }, { capturedAt: '2026-12-27T20:59:59' },
      { capturedAt: '2026-02-30T20:59:59+08:00' }, { capturedAt: '2026-12-27T24:00:00Z' },
      { capturedAt: '2026-12-27T20:59:59+14:30' }, { currentContentSha256: 'b'.repeat(64) },
      { captureEvidenceVerified: false }, { drawTimeVerified: false }, { drawTimeReference: '' }, { issueYear: undefined },
    ]) expect(resolveVerificationTiming({ ...evidence, ...change })).toBe('unknown');
    const result = verifyPrediction({ ...prediction, collectionTiming: 'pre_draw', timingEvidence: { ...evidence, currentContentSha256: 'b'.repeat(64) } }, draw);
    expect(result).toMatchObject({ checkStatus: 'verified_hit', collectionTiming: 'unknown', eligibleForRate: false });
    expect(verifyPrediction({ ...prediction, timingEvidence: evidence }, draw)).toMatchObject({ collectionTiming: 'pre_draw', eligibleForRate: true });
    expect(verifyPrediction({ ...prediction, timingEvidence: { ...evidence, issueNo: 360 } }, draw))
      .toMatchObject({ collectionTiming: 'unknown', eligibleForRate: false });
  });

  it('rejects impossible thresholds and selection counts instead of clamping', () => {
    for (const change of [{ requiredHitCount: 0 }, { requiredHitCount: 2 }, { requiredHitCount: 1.5 }, { selectionCount: 2 }]) {
      expect(verifyPrediction({ ...prediction, ...change }, draw).checkStatus).toBe('pending_verification');
    }
    expect(verifyPrediction({ ...prediction, ruleFingerprint: 'sha256:example' }, draw).ruleFingerprint).toBe('sha256:example');
    expect(verifyPrediction(prediction, { ...draw, specialNumber: 48 }).checkStatus).toBe('pending_verification');
    expect(verifyPrediction({ ...prediction, recordStatus: 'prediction', timingEvidence: evidence }, draw))
      .toMatchObject({ checkStatus: 'not_applicable', eligibleForRate: false });
  });
});

describe('verification rule provenance', () => {
  it('matches all 49 rows of the pinned LotteryManager 2026 CSV projection', () => {
    // Digest computed from the SHA-256-pinned attributes_2026.csv using the column order below.
    const projected = lotteryManagerBaselineAttributes(2026).map(({ number, values: v }) => [number, v.生肖,
      v.家禽野兽, v.波色, v.大小, v.单双, v.头数, v.尾数, v.合数, v.合数单双,
      v.半波, v.波色大小, v.半半波, v.大小单双]);
    expect(createHash('sha256').update(JSON.stringify(projected)).digest('hex'))
      .toBe('5deb9e37b9df3541909945ed7411fcfe0fbbfb8f9df09a25eb755f710a6d99e6');
    expect(LOTTERY_MANAGER_2026_REFERENCE.annualBoundary).toBe('unverified');
    expect(lotteryManagerBaselineAttributes(2027).every(row => row.statuses.生肖 === 'pending_review')).toBe(true);
  });

  it('requires explicit effective boundaries and complete mappings for verification', () => {
    const entries: RuleCatalogEntry[] = Array.from({ length: 49 }, (_, index) => ({
      ruleKey: `test.${index}`, categoryKey: '生肖', name: '马', kind: 'annual',
      verificationStatus: 'verified', isEnabled: true, version: 'v1', sourceReference: 'test fixture',
      notes: '', effectiveYear: 2027, number: index + 1,
    }));
    expect(buildVerificationAttributeRows(entries, 2027)[0].statuses.生肖).toBe('pending_review');
    const bounded = entries.map(entry => ({ ...entry, effectiveIssueFrom: 10, effectiveIssueTo: 20 }));
    expect(buildVerificationAttributeRows(bounded, 2027, { issue: 9 })[0].statuses.生肖).toBe('pending_review');
    expect(buildVerificationAttributeRows(bounded, 2027, { issue: 10 })[0].statuses.生肖).toBe('verified');
    expect(buildVerificationAttributeRows(bounded.slice(0, 48), 2027, { issue: 10 })[0].statuses.生肖).toBe('pending_review');
    expect(buildVerificationAttributeRows(bounded, 2027, { issue: 10, date: '2026-12-31' })[0].statuses.生肖).toBe('pending_review');
    expect(buildVerificationAttributeRows([], 2027)[0].statuses.单双).toBe('verified');
  });

  it('fingerprints effective rules and timing evidence deterministically', async () => {
    const rule: RuleCatalogEntry = { ruleKey: 'r', categoryKey: '生肖', name: '马', kind: 'annual',
      verificationStatus: 'verified', isEnabled: true, version: 'v1', sourceReference: 'fixture', notes: '', effectiveYear: 2026, number: 1 };
    const other = { ...rule, ruleKey: 's', number: 2 };
    const snapshot = { play: { scope: 'seventh' as const, requiredHitCount: 1 }, gameplay: '生肖', direction: '正选' as const,
      year: 2026, context: { issue: 10 }, catalog: [rule, other] };
    const original = await createVerificationRuleFingerprint(snapshot);
    expect(original).toMatch(/^sha256:[a-f\d]{64}$/u);
    expect(await createVerificationRuleFingerprint({ ...snapshot, catalog: [other, { ...rule, id: 99 }] })).toBe(original);
    expect(await createVerificationRuleFingerprint({ ...snapshot, catalog: [{ ...rule, version: 'v2' }, other] })).not.toBe(original);
    expect(await createVerificationRuleFingerprint({ ...snapshot, context: { issue: 11 } })).not.toBe(original);
    expect(await createVerificationRuleFingerprint({ ...snapshot, direction: '排除' })).not.toBe(original);
    expect(await createVerificationTimingFingerprint({ ...evidence })).toBe(await createVerificationTimingFingerprint(evidence));
    expect(await createVerificationTimingFingerprint({ ...evidence, drawAt: '2026-12-27T21:01:00+08:00' }))
      .not.toBe(await createVerificationTimingFingerprint(evidence));
  });
});
