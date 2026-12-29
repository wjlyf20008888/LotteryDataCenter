import { describe, expect, it } from 'vitest';
import { NUMBER_ATTRIBUTE_COLUMNS, RULE_LIBRARY_CATEGORIES, lotteryManagerBaselineAttributes } from '../src/article-organizer-rule-library';
import { recognizeOrganizerRuleShape, resolveOrganizerRuleShape } from '../src/article-organizer-rule-recognition';
import { isOtherIdentifiedGameplay, organizerRuleCategory } from '../src/organizer-rule-category';
import { resolveVerificationPlay } from '../src/lottery-verification-rules';
import { organizeArticleRecords, type OrganizerArticle } from '../src/article-organizer';

describe('retired independent rule categories', () => {
  it('exposes 15 categories and removes only the retired attribute columns', () => {
    expect(RULE_LIBRARY_CATEGORIES).toHaveLength(15);
    expect(NUMBER_ATTRIBUTE_COLUMNS).not.toContain('前后肖');
    expect(NUMBER_ATTRIBUTE_COLUMNS).not.toContain('号码段');
    for (const key of ['前后肖', '号码段', '生肖号码组合']) {
      expect(isOtherIdentifiedGameplay(key)).toBe(true);
      expect(organizerRuleCategory(key)).toBe('其他');
      expect(RULE_LIBRARY_CATEGORIES.some(category => category.key === key)).toBe(false);
    }
  });
  it.each([['前肖', '鼠'], ['号码段', '01至10段'], ['生肖号码组合', '鼠+03']])(
    'keeps %s identified without inventing conversion or verification', (label, pick) => {
      const shape = recognizeOrganizerRuleShape(label, pick);
      expect(isOtherIdentifiedGameplay(shape.gameplay)).toBe(true);
      expect(shape.status).toBe('recognized');
      expect(resolveOrganizerRuleShape(shape, lotteryManagerBaselineAttributes(2026)).numbers).toEqual([]);
      expect(resolveVerificationPlay({ gameplay: shape.gameplay, subPlay: '全七位', sourceLabel: label, direction: '正选' })).toBeUndefined();
    },
  );
  it('does not merge distinct original play identities into one series', () => {
    const article = (id: number, label: string, pick: string): OrganizerArticle => ({
      id, sourceId: 1, columnId: 1, columnName: '资料', title: '同题资料', issueNo: 361,
      bodyText: `361期：${label}【${pick}】开 ??`, contentHash: `test-${id}`,
    });
    const series = organizeArticleRecords([article(1, '前肖', '鼠'), article(2, '号码段', '01至10段')], 361);
    expect(new Set(series.map(row => row.gameplay))).toEqual(new Set(['前后肖', '号码段']));
    expect(series.every(row => !row.ready && row.frequency.every(item => item.count === 0))).toBe(true);
  });
});
