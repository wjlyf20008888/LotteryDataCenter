import { describe, expect, it } from 'vitest';
import {
  classifyOrganizerPrediction,
  organizeArticleRecords,
  type OrganizerArticle,
} from '../src/article-organizer';
import { lotteryManagerBaselineAttributes } from '../src/article-organizer-rule-library';

const attributes = lotteryManagerBaselineAttributes(2026);

function sourceArticle(bodyText: string, title = '364期 鬼谷子信息中心⑨宫杀合：【07合】 开 ?? 准'): OrganizerArticle {
  return {
    id: 1,
    sourceId: 4,
    columnId: 39,
    columnName: '资料',
    issueNo: 364,
    issueYear: 2026,
    title,
    bodyText,
    contentHash: 'parser-regression',
  };
}

describe('364 article organizer parser regressions', () => {
  it('normalizes padded sums while retaining the source display token and exclusion direction', () => {
    const result = classifyOrganizerPrediction('07合', '九宫杀合', '文章标题', [], attributes);

    expect(result).toMatchObject({ gameplay: '合数', subPlay: '07合', direction: '排除' });
    expect(result.numbers).toEqual(expect.arrayContaining([16, 25, 34, 43]));
    expect(result.numbers).toContain(7);
    expect(result.reason).toBeUndefined();
  });

  it('accepts multiple padded sums and the sum parity forms', () => {
    const multi = classifyOrganizerPrediction('01合、03合', '杀合数', '文章标题', [], attributes);
    expect(multi.gameplay).toBe('合数');
    expect(multi.subPlay).toBe('01合/03合');
    expect(multi.direction).toBe('排除');
    expect(multi.numbers).toEqual(expect.arrayContaining([1, 3, 10, 12, 21, 30]));

    expect(classifyOrganizerPrediction('合单', '合数单双', '文章标题', [], attributes).gameplay).toBe('合数单双');
    expect(classifyOrganizerPrediction('合双', '杀合数', '文章标题', [], attributes).direction).toBe('排除');
  });

  it('normalizes padded head, tail and head/tail parity values', () => {
    expect(classifyOrganizerPrediction('01头', '头数', '文章标题', [], attributes).numbers)
      .toEqual(expect.arrayContaining([10, 11, 12, 13, 14, 15, 16, 17, 18, 19]));
    expect(classifyOrganizerPrediction('07尾', '尾数', '文章标题', [], attributes).numbers)
      .toEqual(expect.arrayContaining([7, 17, 27, 37, 47]));
    expect(classifyOrganizerPrediction('01头单', '头数', '文章标题', [], attributes).numbers)
      .toEqual(expect.arrayContaining([11, 13, 15, 17, 19]));
  });

  it('uses the body issue block as current evidence and never the duplicated title', () => {
    const title = '364期 鬼谷子信息中心⑨宫杀合：【07合】 开 ?? 准';
    const article = sourceArticle([
      title,
      '364期 九宫杀合：【07合】 开 ?? 准',
      '363期 鬼谷子信息中心⑨宫杀合：【03合】 开 12 准',
      '玩法：待识别',
    ].join('\n'), title);
    const [series] = organizeArticleRecords([article], 364, [], new Map(), new Map(), attributes, { attributeYear: 2026 });
    const current = series.records.find((record) => record.issueNo === 364);

    expect(series.gameplay).toBe('合数');
    expect(series.direction).toBe('排除');
    expect(current?.pickText).toBe('07合');
    expect(current?.sourceLabel).not.toContain('鬼谷子信息中心');
    expect(current?.numbers).toEqual(expect.arrayContaining([16, 25, 34, 43]));
  });

  it('does not turn an archive status or title-only article into prediction evidence', () => {
    const statusOnly = sourceArticle('364期：待识别\n玩法：待核\n上一篇：无');
    const [series] = organizeArticleRecords([statusOnly], 364, [], new Map(), new Map(), attributes, { attributeYear: 2026 });

    expect(series.records[0]?.pickText).toBe('');
    expect(series.records[0]?.sourceLabel).toBe('');
    expect(series.records[0]?.numbers).toEqual([]);
    expect(series.gameplay).toBe('待识别');
  });
});
