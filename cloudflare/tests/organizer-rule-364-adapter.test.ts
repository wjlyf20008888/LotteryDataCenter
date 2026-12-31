import { describe, expect, it } from 'vitest';
import { classifyOrganizerPrediction, type OrganizerRule } from '../src/article-organizer';
import {
  lotteryManagerBaselineAttributes,
  verifiedOrganizerRuleCategories,
  type NumberAttributeRow,
} from '../src/article-organizer-rule-library';
import { recognizeOrganizerRuleDirection, recognizeOrganizerRuleShape } from '../src/article-organizer-rule-recognition';

const enabledRules: OrganizerRule[] = [{
  ruleType: 'gameplay_alias',
  pattern: '三色提示',
  replacement: '波色',
  verificationStatus: 'verified',
}];

function attributesFor364Body(): NumberAttributeRow[] {
  return lotteryManagerBaselineAttributes(2026).map((row) => ({
    ...row,
    values: { ...row.values, 五行: ['金', '木', '水', '火', '土'][(row.number - 1) % 5] },
    statuses: { ...row.statuses, 五行: 'verified' },
  }));
}

describe('364期正文规则转换适配', () => {
  it('only exposes complete verified mappings as active conversion categories', () => {
    const baseline = lotteryManagerBaselineAttributes(2026);
    const active = verifiedOrganizerRuleCategories(baseline);
    expect(active).toContain('生肖');
    expect(active).toContain('半波');
    expect(active).not.toContain('五行');

    const complete = verifiedOrganizerRuleCategories(attributesFor364Body());
    expect(complete).toContain('五行');
    expect(complete.size).toBeGreaterThan(0);
  });

  it.each([
    ['一肖', '马', '生肖'],
    ['头数', '3、4', '头数'],
    ['尾数', '3、8', '尾数'],
    ['三色提示', '红', '波色'],
    ['单双', '单', '单双'],
    ['大小', '大', '大小'],
    ['半波', '红单', '半波'],
    ['五行', '金、木', '五行'],
  ] as const)('converts %s from a current-body value with the loaded rule set', (label, pickText, gameplay) => {
    const result = classifyOrganizerPrediction(pickText, label, '364期当期正文', enabledRules, attributesFor364Body());
    expect(result).toMatchObject({ gameplay, direction: '正选' });
    expect(result.numbers.length).toBeGreaterThan(0);
    expect(result.reason).toBeUndefined();
  });

  it.each([
    ['正选生肖', '马', '正选'],
    ['排除生肖', '马', '排除'],
    ['杀尾数', '3、8', '排除'],
    ['禁波色', '红', '排除'],
    ['不中单双', '单', '不中'],
  ] as const)('keeps %s direction separate from gameplay', (label, pickText, direction) => {
    const result = classifyOrganizerPrediction(pickText, label, '364期当期正文', enabledRules, attributesFor364Body());
    expect(result.direction).toBe(direction);
    expect(result.numbers.length).toBeGreaterThan(0);
    expect(recognizeOrganizerRuleShape(label, pickText).direction).toBe(direction);
  });

  it('recognizes the direction vocabulary without requiring a gameplay alias', () => {
    expect(recognizeOrganizerRuleDirection('正选')).toBe('正选');
    expect(recognizeOrganizerRuleDirection('排除')).toBe('排除');
    expect(recognizeOrganizerRuleDirection('杀')).toBe('排除');
    expect(recognizeOrganizerRuleDirection('禁')).toBe('排除');
    expect(recognizeOrganizerRuleDirection('不中')).toBe('不中');
  });
});
