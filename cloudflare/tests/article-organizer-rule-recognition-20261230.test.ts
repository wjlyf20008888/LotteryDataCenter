import { describe, expect, it } from 'vitest';
import { lotteryManagerBaselineAttributes, projectLotteryManagerZodiac } from '../src/article-organizer-rule-library';
import { recognizeOrganizerRuleShape, resolveOrganizerRuleShape } from '../src/article-organizer-rule-recognition';

describe('recognition from the 2026-12-30 local evidence', () => {
  it.each([
    ['362期 赛玛会提供:《三行必中》 :', '土,火,金', '正选'],
    ['362期 白姐必中三行 :', '水,土,木', '正选'],
    ['362期 鬼谷子信息中心杀1行 :', '水', '排除'],
    ['362期 馬會原创绝杀一行 :', '水', '排除'],
    ['362期 大刀皇二行 :', '金,木', '正选'],
    ['五行', '木火土。', '正选'],
  ])('recognizes the element label %s without supplying an annual mapping', (label, pick, direction) => {
    const shape = recognizeOrganizerRuleShape(label, pick);
    expect(shape).toMatchObject({ gameplay: '五行', subPlay: '五行', direction, status: 'pending_review' });
    expect(resolveOrganizerRuleShape(shape)).toMatchObject({ status: 'pending_review', numbers: [] });
  });

  it('does not interpret the category name 五行 as a five-value count', () => {
    const shape = recognizeOrganizerRuleShape('五行', '木火土。', '', new Set(['五行']));
    expect(shape).toMatchObject({ status: 'recognized', values: ['木', '火', '土'] });
    for (const [label, pick] of [['主一行', '金,土'], ['三行', '金,金,木'], ['三行', '金,木,火诗']]) {
      expect(recognizeOrganizerRuleShape(label, pick, '', new Set(['五行'])).status).toBe('pending_review');
    }
    expect(recognizeOrganizerRuleShape('致富宝典提供', '火,土,水', '', new Set(['五行'])))
      .toMatchObject({ gameplay: '五行', status: 'pending_review', evidenceUncertain: true });
  });

  it('keeps the selected front/back group in evidence without changing a generic series key', () => {
    const front = recognizeOrganizerRuleShape('362期 白小姐必中前后肖 :', '前肖 + 猪鸡');
    const back = recognizeOrganizerRuleShape('362期 白小姐必中前后肖 :', '后肖 + 蛇牛');
    expect(front).toMatchObject({ gameplay: '前后肖', subPlay: '前后肖', values: ['前肖', '猪', '鸡'] });
    expect(back).toMatchObject({ gameplay: '前后肖', subPlay: '前后肖', values: ['后肖', '蛇', '牛'] });
    expect(front.stableKey).toBe(back.stableKey);
    expect(resolveOrganizerRuleShape(front)).toMatchObject({ status: 'pending_review', numbers: [] });
    const fixedFront = recognizeOrganizerRuleShape('前肖', '前肖+猪鸡');
    const fixedBack = recognizeOrganizerRuleShape('后肖', '后肖+蛇牛');
    expect(fixedFront.stableKey).not.toBe(fixedBack.stableKey);
    expect(recognizeOrganizerRuleShape('前肖', '后肖+蛇牛')).toMatchObject({
      status: 'pending_review', evidenceUncertain: true,
    });
  });

  it.each([
    ['362期 内幕2肖 :', '虎羊+45,40,04,18,42,16,11,10'],
    ['362期 二俏8碼 :', '虎猴+42,30,01,25,49,34,32,13'],
    ['362期 金牌猛料 :', '狗鸡+11,15,05,28,14,36,19,01'],
  ])('keeps the explicit zodiac and number pair from %s together', (label, pick) => {
    const shape = recognizeOrganizerRuleShape(label, pick);
    expect(shape).toMatchObject({ gameplay: '生肖号码组合', values: [pick] });
    expect(resolveOrganizerRuleShape(shape)).toMatchObject({ status: 'pending_review', numbers: [] });
  });

  it('does not turn ambiguous separators, invalid pairs, or source names into conversions', () => {
    expect(recognizeOrganizerRuleShape('', '虎/01').gameplay).not.toBe('生肖号码组合');
    expect(recognizeOrganizerRuleShape('生肖', '虎+50')).toMatchObject({ status: 'pending_review', evidenceUncertain: true });
    expect(recognizeOrganizerRuleShape('生肖', '虎虎+01')).toMatchObject({ status: 'pending_review', evidenceUncertain: true });
    expect(recognizeOrganizerRuleShape('买什么开什么', '地肖').gameplay).toBe('待识别');
    expect(recognizeOrganizerRuleShape('特码特段', '02——25').gameplay).toBe('号码段');
    for (const label of ['三肖', '二俏3碼']) {
      expect(recognizeOrganizerRuleShape(label, '虎羊+01,02')).toMatchObject({
        gameplay: '生肖号码组合', status: 'pending_review', evidenceUncertain: true,
      });
    }
    for (const pick of ['27鸡', '10或13', '02或08']) {
      expect(recognizeOrganizerRuleShape('劲爆龙风码', pick)).toMatchObject({
        status: 'pending_review', evidenceUncertain: true,
      });
      expect(resolveOrganizerRuleShape(recognizeOrganizerRuleShape('劲爆龙风码', pick)).numbers).toEqual([]);
    }
  });

  it('uses only explicitly supplied annual attributes and leaves an unconfigured year pending', () => {
    const shape = recognizeOrganizerRuleShape('一肖', '马');
    expect(resolveOrganizerRuleShape(shape, lotteryManagerBaselineAttributes(2026)))
      .toMatchObject({ status: 'resolved', numbers: [1, 13, 25, 37, 49] });
    expect(projectLotteryManagerZodiac(2027).confirmed).toBe(false);
    expect(resolveOrganizerRuleShape(shape, lotteryManagerBaselineAttributes(2027)))
      .toMatchObject({ status: 'pending_review', numbers: [] });
  });
});
