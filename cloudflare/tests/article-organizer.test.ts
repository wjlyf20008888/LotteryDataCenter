import { describe, expect, it } from 'vitest';
import { articleOrganizerContent } from '../src/admin-view';
import { buildCurrentNumberFrequency, type CurrentFrequencyRecord } from '../src/current-number-frequency';
import { buildOrganizerScopeStats, classifyOrganizerPrediction, hasEffectiveOrganizerText, isEligibleOrganizerArticle, normalizeOrganizerTitle, organizeArticleRecords, type OrganizerArticle, type OrganizerData } from '../src/article-organizer';

function article(id: number, issueNo: number, entries: Array<[number, string]>, columnId = 39, title = '【样例】平特一尾'): OrganizerArticle {
  const body = [
    `${issueNo}期：${title}`,
    ...entries.map(([entryIssue, pick]) => `${entryIssue}期 ${title}：【${pick}】开 ${entryIssue === issueNo ? '??' : '07'} 准`),
    '上一篇：无关导航内容',
    '下一篇：不应进入正文',
  ].join('\n');
  return { id, sourceId: 4, columnId, columnName: `栏目${columnId}`, issueNo, title: `${issueNo}期：${title}`, bodyText: body, contentHash: `hash-${id}` };
}

function withSourceYear(value: OrganizerArticle, year: number): OrganizerArticle {
  return { ...value, bodyText: value.bodyText.replace(/^(\d+期)/gmu, `${year}年$1`) };
}

function frequencyRecord(
  seriesId: number, issueNo: number, numbers: number[], direction = '正选', pickText = `号码 ${numbers.join('、')}`,
): CurrentFrequencyRecord {
  const recordId = seriesId * 1000 + issueNo;
  const articleId = recordId + 10000;
  const issueKey = `2026:${issueNo}`;
  const numbersJson = JSON.stringify(numbers);
  return {
    seriesId, sourceId: 1, columnId: 2, seriesKey: `series-${seriesId}`, seriesTitle: `系列${seriesId}`,
    gameplay: '平特尾', subPlay: '一尾', direction, isReady: 1, windowSpan: 10, realCount: 10,
    recognitionStatus: 'recognized', recordId, articleId, issueNo, issueKey, mark: 'prediction', pickText, numbersJson,
    evidence: [{ id: recordId, recordId, sourceId: 1, columnId: 2, issueNo, issueKey, articleId,
      direction, pickText, numbersJson }],
  };
}

describe('article organizer rules', () => {
  it('normalizes issue prefixes without changing the meaningful title', () => {
    expect(normalizeOrganizerTitle('2026年第356期：平特一尾【已更新】')).toBe('平特一尾');
  });

  it('recognizes selected, excluded and pending gameplay separately', () => {
    expect(classifyOrganizerPrediction('3尾', '平特一尾', '标题').direction).toBe('正选');
    expect(classifyOrganizerPrediction('4尾', '绝杀一尾', '绝杀一尾').direction).toBe('排除');
    expect(classifyOrganizerPrediction('01,02,03', '五不中', '五不中').direction).toBe('不中');
    expect(classifyOrganizerPrediction('春夏', '混合属性', '混合属性').direction).toBe('待核');
  });

  it('recognizes multi-gameplay article sections as separate series', () => {
    const mixed = article(20, 356, [[356, '大单,小双,小单'], [355, '大单,小双,小单']], 39, '【综合资料】');
    const head = article(21, 356, [[356, '0头,1头,4头'], [355, '0头,1头,4头']], 39, '【三头仲特】');
    const results = organizeArticleRecords([mixed, head], 356);
    expect(results.some((row) => row.gameplay === '大小单双')).toBe(true);
    expect(results.some((row) => row.gameplay === '头数')).toBe(true);
    expect(results.every((row) => row.records[0]?.mark === 'prediction')).toBe(true);
  });

  it('names identifiable but unmapped gameplay without fabricating number mappings', () => {
    expect(classifyOrganizerPrediction('5段', '绝杀特号段', '标题').gameplay).toBe('号码段');
    expect(classifyOrganizerPrediction('03合', '九宫杀合', '标题').gameplay).toBe('合数');
    expect(classifyOrganizerPrediction('金,木,火', '三行中特', '标题').gameplay).toBe('五行');
    expect(classifyOrganizerPrediction('5段', '绝杀特号段', '标题').numbers).toEqual([]);
  });

  it('counts each complete current series once per number and direction in the gameplay summary', () => {
    const first = frequencyRecord(7, 356, [1, 11, 21]);
    const second = frequencyRecord(8, 356, [1, 11]);
    const incomplete = { ...frequencyRecord(9, 356, [31]), realCount: 9 };
    const excluded = frequencyRecord(10, 356, [1], '排除');
    const previous = frequencyRecord(11, 355, [31]);
    const currentFrequency = buildCurrentNumberFrequency([first, first, second, incomplete, excluded, previous], 356, '2026:356');
    expect(currentFrequency.status).toBe('ok');
    expect(currentFrequency.series.map((row) => row.seriesId).sort((a, b) => a - b)).toEqual([7, 8, 10]);
    expect(currentFrequency.totals.find((row) => row.number === 1)?.count).toBe(3);
    expect(currentFrequency.totals.find((row) => row.number === 11)?.count).toBe(2);
    expect(currentFrequency.totals.find((row) => row.number === 21)?.count).toBe(1);
    expect(currentFrequency.totals.find((row) => row.number === 31)?.count).toBe(0);
    expect(currentFrequency.groups.find((group) => group.direction === '正选')?.numbers
      .find((row) => row.number === 1)).toMatchObject({ count: 2, seriesIds: [7, 8] });
    const data = {
      currentIssue: 356,
      frequencyIssue: 356,
      currentFrequency,
      lastRun: null,
      series: [
        { id: 7, sourceName: '来源', columnName: '栏目', title: '系列标题', gameplay: '平特尾', subPlay: '一尾', direction: '正选', isReady: 1, currentArticleId: 20, windowSpan: 10, realCount: 10, gapCount: 0, recognitionStatus: 'recognized', reason: null, frequencyJson: '[]' },
        { id: 8, sourceName: '来源', columnName: '栏目', title: '系列标题二', gameplay: '平特尾', subPlay: '一尾', direction: '正选', isReady: 1, currentArticleId: 21, windowSpan: 10, realCount: 10, gapCount: 0, recognitionStatus: 'recognized', reason: null, frequencyJson: '[]' },
      ],
      records: [],
      frequency: currentFrequency.entries.map((entry) => ({ ...entry })),
      rules: [],
      currentPredictions: [],
      automaticEnabled: false,
      scopeStats: { rawMaterials: 1, validTextMaterials: 1, excludedImageMaterials: 0, excludedCommentMaterials: 0, recognizedGameplayCount: 1, seriesCount: 1, readySeriesCount: 1, insufficientSeriesCount: 0, pendingRecognitionSeriesCount: 0 },
    } as OrganizerData;
    const html = articleOrganizerContent(data, 'csrf-fixture', 'frequency');
    expect(html).toContain('玩法号码汇总');
    expect(html).toContain('2次：');
    expect(html).toContain('1次：');
    expect(html).toContain('<td>排除</td>');
    expect(html).toContain('issueNo=356');
    expect(html).not.toContain('issueNo=355');
    expect(html).toContain('01');
    expect(html).toContain('11');
    expect(html).toContain('21');
    expect(html).toContain('seriesId=7');
  });

  it('shows the latest organized issue when the control-plane issue has not been organized yet', () => {
    const previous = { ...frequencyRecord(7, 355, [7, 17, 27, 37, 47], '正选', '7尾'), gameplay: '尾数' };
    const currentFrequency = buildCurrentNumberFrequency([previous], 355, '2026:355');
    const data = {
      currentIssue: 356,
      frequencyIssue: 355,
      currentFrequency,
      lastRun: null,
      series: [{ id: 7, sourceName: '来源', columnName: '栏目', title: '系列标题', gameplay: '尾数', subPlay: '一尾', direction: '正选', isReady: 1, currentArticleId: 20, windowSpan: 10, realCount: 10, gapCount: 0, recognitionStatus: 'recognized', reason: null, frequencyJson: '[]' }],
      records: [],
      frequency: currentFrequency.entries.map((entry) => ({ ...entry })),
      rules: [],
      currentPredictions: [{ seriesId: 7, issueNo: 355, pickText: '7尾', numbersJson: '[7,17,27,37,47]' }],
      automaticEnabled: false,
      scopeStats: { rawMaterials: 1, validTextMaterials: 1, excludedImageMaterials: 0, excludedCommentMaterials: 0, recognizedGameplayCount: 1, seriesCount: 1, readySeriesCount: 1, insufficientSeriesCount: 0, pendingRecognitionSeriesCount: 0 },
    } as OrganizerData;
    const html = articleOrganizerContent(data, 'csrf-fixture', 'frequency');
    expect(html).toContain('当前有效期为第356期');
    expect(html).toContain('最近已完成整理的第355期');
    expect(html).toContain('号码次数（第355期）');
    expect(html).toContain('7尾');
  });

  it('keeps a ten-issue window, records missing periods, and excludes the current prediction from verification', () => {
    const current = article(1, 356, [[356, '3尾'], [355, '7尾']]);
    const prior = article(2, 355, [[355, '7尾'], [353, '4尾'], [346, '9尾']]);
    const [result] = organizeArticleRecords([current, prior, current, prior], 356);
    expect(result.windowSpan).toBe(10);
    expect(result.realCount).toBe(3);
    expect(result.gapCount).toBe(7);
    expect(result.ready).toBe(false);
    expect(result.records[0].mark).toBe('prediction');
    expect(result.records[0].verificationStatus).toBe('not_applicable');
    expect(result.records[2].mark).toBe('missing');
    expect(result.records[2].missingKind).toBe('not_collected');
    expect(result.records[0].numbers).toEqual([3, 13, 23, 33, 43]);
  });

  it('does not backfill periods before a series first appears', () => {
    const current = article(1, 356, [[356, '3尾'], [355, '7尾']]);
    const [result] = organizeArticleRecords([current], 356);
    expect(result.windowSpan).toBe(2);
    expect(result.records.map((record) => record.issueNo)).toEqual([356, 355]);
    expect(result.records.every((record) => record.mark !== 'missing')).toBe(true);
  });

  it('does not create a synthetic current record when the effective issue has not been published yet', () => {
    const latestPublished = article(1, 356, [[356, '3尾'], [355, '7尾']]);
    const [result] = organizeArticleRecords([latestPublished], 357);
    expect(result).toBeTruthy();
    expect(result.records.some((record) => record.issueNo === 357)).toBe(false);
    expect(result.records[0].issueNo).toBe(356);
    expect(result.records[0].mark).not.toBe('prediction');
    expect(result.ready).toBe(false);
  });

  it('keeps the previous calendar year in the ten-issue identity', () => {
    const crossYear: OrganizerArticle = {
      id: 90, sourceId: 4, columnId: 39, columnName: '跨年栏目', issueNo: 1, issueYear: 2026,
      title: '2026年第1期：平特一尾', contentHash: 'cross-year', bodyText: [
        '2026年第1期：平特一尾',
        '2026年第1期 平特一尾：【3尾】开 ??',
        '2025年第52期 平特一尾：【7尾】开 07 准',
        '2025年第51期 平特一尾：【8尾】开 08 准',
      ].join('\n'),
    };
    const [result] = organizeArticleRecords([crossYear], 1);
    expect(result.records.map((record) => record.issueKey)).toEqual(['2026-1', '2025-52', '2025-51']);
    expect(result.windowSpan).toBe(3);
  });

  it('keeps collection failure and source omission as different missing evidence', () => {
    const current = article(1, 356, [[356, '3尾'], [355, '7尾'], [346, '9尾']]);
    const statuses = new Map<string, 'failed' | 'completed'>([
      ['4|39|354', 'failed'],
      ['4|39|353', 'completed'],
    ]);
    const [result] = organizeArticleRecords([current], 356, [], new Map(), statuses);
    expect(result.records[2].missingKind).toBe('collection_failure');
    expect(result.records[3].missingKind).toBe('source_omission');
  });

  it('does not merge same titles from different source columns', () => {
    const first = article(1, 356, [[356, '3尾']], 39);
    const second = article(2, 356, [[356, '3尾']], 40);
    expect(organizeArticleRecords([first, second], 356)).toHaveLength(2);
  });

  it('uses stable source-column-title-gameplay grouping instead of prediction values', () => {
    const first = article(1, 356, [[356, '3尾'], [355, '7尾']], 39, '【同系列资料】');
    const second = article(2, 355, [[355, '8尾'], [354, '4尾']], 39, '【同系列资料】');
    const results = organizeArticleRecords([first, second], 356);
    expect(results).toHaveLength(1);
    expect(results[0].gameplay).toBe('尾数');
    expect(results[0].records.find((record) => record.issueNo === 355)?.mark).toBe('conflict');
    expect(results[0].records.find((record) => record.issueNo === 355)?.evidenceArticleIds).toEqual([1, 2]);
  });

  it('marks historical records against confirmed draw numbers', () => {
    const current = { ...withSourceYear(article(1, 356, [[356, '3尾'], [355, '7尾']], 39, '平码尾数'), 2026),
      collectedAt: '2026-12-20T00:00:00Z', updatedAt: '2026-12-20T00:00:00Z' };
    const draws = new Map([['2026-355', { regularNumbers: [7, 18, 22, 31, 40, 45], specialNumber: 49,
      allNumbers: [7, 18, 22, 31, 40, 45, 49], positioned: true, sourceVerified: true, drawDate: '2026-12-21' }]]);
    const [result] = organizeArticleRecords([current], 356, [], draws);
    expect(result.records[1].verificationStatus).toBe('verified_hit');
    expect(result.records[1].verifiedHitCount).toBe(1);
  });

  it('applies exclusion direction as a no-hit condition and preserves conflicts', () => {
    const excluded = { ...withSourceYear(article(2, 356, [[356, '4尾'], [355, '4尾']], 39, '绝杀平码一尾'), 2026),
      collectedAt: '2026-12-20T00:00:00Z', updatedAt: '2026-12-20T00:00:00Z' };
    const draws = new Map([['2026-355', { regularNumbers: [1, 2, 3, 5, 6, 8], specialNumber: 49,
      allNumbers: [1, 2, 3, 5, 6, 8, 49], positioned: true, sourceVerified: true, drawDate: '2026-12-21' }]]);
    const [result] = organizeArticleRecords([excluded], 356, [], draws);
    expect(result.records[1].verificationStatus).toBe('verified_hit');
    expect(result.records[1].verifiedHitCount).toBe(0);

    const conflicting = article(3, 356, [[356, '3尾'], [355, '7尾']], 39, '【同系列资料】');
    const conflictingAgain = article(4, 355, [[355, '8尾'], [354, '4尾']], 39, '【同系列资料】');
    const [conflictResult] = organizeArticleRecords([conflicting, conflictingAgain], 356, [], new Map([[355, [7, 18, 22, 31, 40, 45, 49]]]));
    expect(conflictResult.records.find((record) => record.issueNo === 355)?.verificationStatus).toBe('conflict');
  });

  it('does not count retrospective text as a verified pre-draw prediction', () => {
    const current = { ...article(7, 356, [[356, '3尾'], [355, '7尾']], 39, '尾数'),
      collectedAt: '2026-12-22T00:00:00Z', updatedAt: '2026-12-22T00:00:00Z' };
    const draws = new Map([[355, { regularNumbers: [7, 18, 22, 31, 40, 45], specialNumber: 49,
      allNumbers: [7, 18, 22, 31, 40, 45, 49], positioned: true, drawDate: '2026-12-21' }]]);
    expect(organizeArticleRecords([current], 356, [], draws)[0].records[1].verificationStatus).toBe('unverified');
  });

  it('does not guess a draw scope for positioned 平特肖/平特尾 predictions', () => {
    const current = article(1, 356, [[356, '3尾'], [355, '7尾']], 39, '【样例】平特一尾');
    const draws = new Map([[355, {
      regularNumbers: [1, 2, 3, 4, 5, 6], specialNumber: 47,
      allNumbers: [1, 2, 3, 4, 5, 6, 47], positioned: true,
    }]]);
    const [result] = organizeArticleRecords([current], 356, [], draws);
    expect(result.records[1].verificationStatus).toBe('unverified');
    expect(result.records[1].verifiedHitCount).toBeUndefined();
  });

  it('keeps current prediction numbers out of historical frequency counts', () => {
    const current = article(1, 356, [[356, '3尾'], [355, '7尾']]);
    const [result] = organizeArticleRecords([current], 356);
    expect(result.records[0]).toMatchObject({ mark: 'prediction', numbers: [3, 13, 23, 33, 43] });
    expect(result.frequency.find((item) => item.number === 3)).toMatchObject({ count: 0 });
    expect(result.frequency.find((item) => item.number === 7)).toMatchObject({ count: 1 });
  });

  it('excludes a pure image article using column metadata and title-only body text', () => {
    const image: OrganizerArticle = {
      id: 10, sourceId: 4, columnId: 108, columnName: '玄机图库', columnKey: 'amzc-gallery-89',
      issueNo: 356, title: '356期特码王', bodyText: '356期特码王', bodyHtml: '<p>356期特码王</p><img src="image.jpg">', contentHash: 'image',
    };
    expect(hasEffectiveOrganizerText(image)).toBe(false);
    expect(isEligibleOrganizerArticle(image)).toBe(false);
  });

  it('keeps mixed image/text material when the body has valid gameplay text', () => {
    const mixed: OrganizerArticle = {
      id: 11, sourceId: 4, columnId: 108, columnName: '玄机图库', columnKey: 'amzc-gallery-89',
      issueNo: 356, title: '356期资料', bodyText: '356期资料\n平特一尾：【3尾】开 ??', bodyHtml: '<p>平特一尾：【3尾】</p><img src="image.jpg">', contentHash: 'mixed',
    };
    expect(hasEffectiveOrganizerText(mixed)).toBe(true);
    expect(isEligibleOrganizerArticle(mixed)).toBe(true);
  });

  it('does not count pure image or comment rows as pending recognition', () => {
    const image: OrganizerArticle = {
      id: 12, sourceId: 4, columnId: 108, columnName: '玄机图库', columnKey: 'amzc-gallery-89', issueNo: 356,
      title: '356期图片', bodyText: '356期图片', contentHash: 'image-2',
    };
    const comment: OrganizerArticle = {
      id: 13, sourceId: 3, columnId: 22, columnName: '多说评论', columnKey: '多说评论', categoryKind: 'comment', issueNo: 356,
      title: '评论', bodyText: '评论正文', contentHash: 'comment',
    };
    const stats = buildOrganizerScopeStats([image, comment], [{ gameplay: '待识别', isReady: 0, windowSpan: 1 }]);
    expect(stats.rawMaterials).toBe(1);
    expect(stats.validTextMaterials).toBe(0);
    expect(stats.excludedImageMaterials).toBe(1);
    expect(stats.pendingRecognitionSeriesCount).toBe(1);
  });

  it('renders rule categories and the complete organizer filter contract', () => {
    const data = {
      currentIssue: 356,
      lastRun: null,
      series: [{ id: 7, sourceName: '来源', columnName: '栏目', title: '系列标题', gameplay: '平特尾', subPlay: '一尾', direction: '正选', isReady: 1, currentArticleId: 20, windowSpan: 10, realCount: 10, gapCount: 0, hitCount: 6, missCount: 3, hitRate: 66.7, recognitionStatus: 'recognized', reason: null, frequencyJson: '[]' }],
      records: [], frequency: [], rules: [], currentPredictions: [], automaticEnabled: false,
      availableColumns: [{ id: 39, name: '栏目' }],
      query: { q: '', sourceId: '', columnId: '', completeness: '', hits: '', misses: '', gaps: '', hitRateMin: '', hitRateMax: '', currentIssue: '' },
      scopeStats: { rawMaterials: 1, validTextMaterials: 1, excludedImageMaterials: 0, excludedCommentMaterials: 0, recognizedGameplayCount: 1, seriesCount: 1, readySeriesCount: 1, insufficientSeriesCount: 0, pendingRecognitionSeriesCount: 0 },
    } as OrganizerData;
    const rulesHtml = articleOrganizerContent(data, 'csrf-fixture', 'rules');
    expect(rulesHtml).toContain('生肖及年份映射');
    expect(rulesHtml).toContain('待核对（未配置）');
    expect(rulesHtml).toContain('核验状态');
    const overviewHtml = articleOrganizerContent(data, 'csrf-fixture', 'overview');
    expect(overviewHtml).toContain('命中率下限');
    expect(overviewHtml).toContain('完整度');
    expect(overviewHtml).toContain('命中');
    expect(overviewHtml).toContain('66.7%');

    const noSampleHtml = articleOrganizerContent({ ...data, series: [{ ...data.series[0], hitCount: 0, missCount: 0, hitRate: null }] }, 'csrf-fixture', 'overview');
    expect(noSampleHtml).toContain('待核验');
    expect(noSampleHtml).not.toContain('0.0%');
  });
});
