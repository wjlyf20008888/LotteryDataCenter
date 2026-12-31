import { describe, expect, it } from 'vitest';
import { classifyOrganizerPrediction, type OrganizerRule } from '../src/article-organizer';
import { lotteryManagerBaselineAttributes } from '../src/article-organizer-rule-library';
import { resolveVerificationPlayDetailed } from '../src/lottery-verification-rules';
import { toDrawRecord, verifyPrediction } from '../src/lottery-verification';

const attributes = lotteryManagerBaselineAttributes(2026);

describe('organizer rule loading and prediction conversion chain', () => {
  it('passes enabled verified aliases into source classification', () => {
    const rules: OrganizerRule[] = [{
      ruleType: 'gameplay_alias',
      pattern: '三色提示',
      replacement: '波色',
      verificationStatus: 'verified',
    }];
    const result = classifyOrganizerPrediction('红', '三色提示', '资料', rules, attributes);
    expect(result).toMatchObject({ gameplay: '波色', direction: '正选' });
    expect(result.numbers).toEqual(attributes.filter(row => row.values.波色 === '红波').map(row => row.number));
  });

  it('converts bare head and tail values using the verified fixed attributes', () => {
    const head = classifyOrganizerPrediction('3、4', '头数', '资料', [], attributes);
    const tail = classifyOrganizerPrediction('3、8', '尾数', '资料', [], attributes);
    const paddedTail = classifyOrganizerPrediction('03、08', '尾数', '资料', [], attributes);
    expect(head).toMatchObject({ gameplay: '头数', subPlay: '头数', direction: '正选' });
    expect(head.numbers).toEqual([30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49]);
    expect(tail).toMatchObject({ gameplay: '尾数', subPlay: '尾数', direction: '正选' });
    expect(tail.numbers).toEqual([3, 8, 13, 18, 23, 28, 33, 38, 43, 48]);
    expect(paddedTail.numbers).toEqual(tail.numbers);
  });

  it('keeps converted attributes aligned with explicit front-six and seventh scopes', () => {
    const tail = classifyOrganizerPrediction('3、8', '平码尾数', '资料', [], attributes);
    const front = resolveVerificationPlayDetailed({
      gameplay: tail.gameplay, subPlay: tail.subPlay, sourceLabel: '平码尾数', direction: tail.direction,
      pickText: '3、8',
    });
    const special = resolveVerificationPlayDetailed({
      gameplay: tail.gameplay, subPlay: tail.subPlay, sourceLabel: '特码尾数', direction: tail.direction,
      pickText: '3、8',
    });
    expect(front.rule).toMatchObject({ scope: 'front_six' });
    expect(special.rule).toMatchObject({ scope: 'seventh' });

    const draw = toDrawRecord({ issueKey: '2026:363', issueNo: 363, issueYear: 2026, drawDate: '2026-12-30',
      status: 'confirmed', numbersJson: JSON.stringify([1, 3, 8, 9, 10, 11, 44]), identityReliable: true });
    expect(verifyPrediction({ issueKey: '2026:363', issueNo: 363, issueYear: 2026, numbers: tail.numbers,
      direction: '正选', drawScope: front.rule!.scope, recordStatus: 'observed' }, draw).checkStatus).toBe('verified_hit');
    expect(verifyPrediction({ issueKey: '2026:363', issueNo: 363, issueYear: 2026, numbers: tail.numbers,
      direction: '正选', drawScope: special.rule!.scope, recordStatus: 'observed' }, draw).checkStatus).toBe('verified_miss');
  });

  it('uses the same converted attributes for zodiac, head and wave scope evidence', () => {
    const cases = [
      ['马', '平码生肖', '生肖'],
      ['3', '平码头数', '头数'],
      ['红', '平码波色', '波色'],
    ] as const;
    for (const [pickText, sourceLabel, gameplay] of cases) {
      const classification = classifyOrganizerPrediction(pickText, sourceLabel, '资料', [], attributes);
      expect(classification.gameplay).toBe(gameplay);
      expect(classification.numbers.length).toBeGreaterThan(0);
      const resolution = resolveVerificationPlayDetailed({
        gameplay: classification.gameplay, subPlay: classification.subPlay,
        sourceLabel, direction: classification.direction, pickText,
      });
      expect(resolution.rule).toMatchObject({ scope: 'front_six' });
    }
  });
});
