import { describe, expect, it } from 'vitest';
import { extractFullTenPlusRecords } from '../src/full-ten-plus-extractor';

function article(bodyText: string, issueNo = 363) {
  return { issueNo, title: `${issueNo}期测试文章`, bodyText };
}

describe('full-ten-plus single article extractor', () => {
  it('extracts ten consecutive issue records and marks the article issue as prediction', () => {
    const body = Array.from({ length: 10 }, (_, index) => {
      const issue = 363 - index;
      return `${issue}期：六肖 01 02 03`;
    }).join('\n');

    const result = extractFullTenPlusRecords(article(body));

    expect(result.issueNos).toEqual([363, 362, 361, 360, 359, 358, 357, 356, 355, 354]);
    expect(result.records).toHaveLength(10);
    expect(result.records[0]).toMatchObject({ issueNo: 363, mark: 'prediction', bodyText: '六肖 01 02 03' });
    expect(result.records.slice(1).every((record) => record.mark === 'observed')).toBe(true);
    expect(result.isTenPlus).toBe(true);
  });

  it('keeps non-consecutive valid issues and never creates a missing issue', () => {
    const result = extractFullTenPlusRecords(article([
      '363期：正选 01 02',
      '361期：正选 03 04',
      '358期：正选 05 06',
      '356期：正选 07 08',
    ].join('\n')));

    expect(result.issueNos).toEqual([363, 361, 358, 356]);
    expect(result.issueNos).not.toContain(362);
    expect(result.issueNos).not.toContain(357);
    expect(result.records.every((record) => record.mark === 'observed' || record.mark === 'prediction')).toBe(true);
  });

  it('returns more than ten records instead of truncating the article', () => {
    const body = Array.from({ length: 12 }, (_, index) => `${363 - index}期：平码 ${String(index + 1).padStart(2, '0')}`).join('\n');

    const result = extractFullTenPlusRecords(article(body));

    expect(result.records).toHaveLength(12);
    expect(result.issueNos.at(-1)).toBe(352);
    expect(result.isTenPlus).toBe(true);
  });

  it('deduplicates repeated issue headings and prefers the substantive duplicate', () => {
    const result = extractFullTenPlusRecords(article([
      '363期：',
      '363期：六肖 01 02 03',
      '362期：参考第361期',
      '362期：六肖 04 05 06',
    ].join('\n')));

    expect(result.issueNos).toEqual([363, 362]);
    expect(result.duplicateIssueNos).toEqual([363, 362]);
    expect(result.records).toHaveLength(2);
    expect(result.records[0].bodyText).toBe('六肖 01 02 03');
    expect(result.records[1].bodyText).toBe('六肖 04 05 06');
  });

  it('rejects issue-only references, empty placeholders, and fake missing-issue blocks', () => {
    const result = extractFullTenPlusRecords(article([
      '363期：六肖 01 02 03',
      '362期：参考第361期',
      '361期：暂无资料',
      '360期：漏期',
      '359期：',
      '358期：正选 07 08',
    ].join('\n')));

    expect(result.issueNos).toEqual([363, 358]);
    expect(result.ignored).toEqual(expect.arrayContaining([
      expect.objectContaining({ issueNo: 362, reason: 'issue_reference_only' }),
      expect.objectContaining({ issueNo: 361, reason: 'placeholder' }),
      expect.objectContaining({ issueNo: 360, reason: 'placeholder' }),
      expect.objectContaining({ issueNo: 359, reason: 'empty_body' }),
    ]));
  });

  it('does not parse navigation text after the article body', () => {
    const result = extractFullTenPlusRecords(article([
      '363期：正选 01 02',
      '362期：正选 03 04',
      '下一篇：364期文章',
      '361期：不应被解析',
    ].join('\n')));

    expect(result.issueNos).toEqual([363, 362]);
    expect(result.ignored).toContainEqual(expect.objectContaining({ reason: 'navigation' }));
  });
});
