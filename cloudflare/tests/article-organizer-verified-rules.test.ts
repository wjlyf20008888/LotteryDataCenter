import { describe, expect, it } from 'vitest';
import { classifyOrganizerPrediction, organizeArticleRecords } from '../src/article-organizer';
import { lotteryManagerBaselineAttributes, type NumberAttributeRow } from '../src/article-organizer-rule-library';

const baseline = lotteryManagerBaselineAttributes(2026);
function partial(category: string): NumberAttributeRow[] {
  return baseline.map(row => row.number === 25 ? row : {
    ...row, statuses: { ...row.statuses, [category]: 'pending_review' },
  });
}

describe('organizer verified rule boundaries', () => {
  it('does not apply one verified size row to other numbers', () => {
    const result = classifyOrganizerPrediction('大单', '大小单双', '资料', [], partial('大小')
      .map(row => ({ ...row, statuses: { ...row.statuses, 大小单双: 'pending_review' } })));
    expect(result.numbers).toEqual([]);
    expect(result.reason).toBeTruthy();
  });

  it('uses each number’s verified size and parity when the table is complete', () => {
    const rows = baseline.map(row => ({ ...row, statuses: { ...row.statuses, 大小单双: 'pending_review' as const } }));
    const result = classifyOrganizerPrediction('大单', '大小单双', '资料', [], rows);
    expect(result.numbers).toEqual(Array.from({ length: 49 }, (_, i) => i + 1).filter(n => n > 24 && n % 2 === 1));
    expect(result.numbers).not.toContain(1);
    expect(result.numbers).not.toContain(26);
  });

  it('does not fall back to legacy numbers when the shared shape is ambiguous', () => {
    const result = classifyOrganizerPrediction('大单', '大小/单双', '资料', [], baseline);
    expect(result.numbers).toEqual([]);
    expect(result.reason).toBeTruthy();
  });

  it('requires complete verified size and annual mappings', () => {
    const incompleteSize = partial('大小').map(row => ({ ...row, statuses: { ...row.statuses, 大小单双: 'pending_review' as const } }));
    expect(classifyOrganizerPrediction('小', '小', '资料', [], incompleteSize).numbers).toEqual([]);
    expect(classifyOrganizerPrediction('鼠', '一肖', '资料', [], partial('生肖')).numbers).toEqual([]);
    expect(classifyOrganizerPrediction('小', '小', '资料', [], baseline).numbers)
      .toEqual(Array.from({ length: 24 }, (_, i) => i + 1));
  });

  it('rejects contradictory verified size and composite evidence', () => {
    const conflicting = baseline.map(row => row.number === 25
      ? { ...row, values: { ...row.values, 大小单双: '小单' } } : row);
    const result = classifyOrganizerPrediction('大单', '大小单双', '资料', [], conflicting);
    expect(result.numbers).toEqual([]);
    expect(result.reason).toContain('冲突');
  });

  it('keeps uncertain body evidence out of materialized predictions', () => {
    const rows = organizeArticleRecords([{
      id: 1, sourceId: 1, columnId: 1, columnName: '栏目', issueNo: 362,
      title: '362期：大小单双', bodyText: '362期 大小/单双：【大单】开 ??', contentHash: 'fixture',
    }], 362);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every(row => !row.ready && row.records.every(record => record.numbers.length === 0))).toBe(true);
  });
});
