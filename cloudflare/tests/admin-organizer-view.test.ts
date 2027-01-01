import { describe, expect, it } from 'vitest';
import { articleOrganizerContent, filterOrganizerRecordRows, filterOrganizerSeriesStatistics, issuesContent } from '../src/admin-view';
import type { OrganizerData } from '../src/article-organizer';
import { buildCurrentNumberFrequency, type CurrentFrequencyRecord } from '../src/current-number-frequency';

function fixture(): OrganizerData {
  return {
    currentIssue: 356, frequencyIssue: 355, lastRun: null, automaticEnabled: false,
    series: [
      { id: 7, sourceName: '来源甲', columnName: '栏目甲', title: '<标题>', gameplay: '尾数', subPlay: '七尾',
        direction: '正选', isReady: 1, realCount: 10, windowSpan: 10, recognitionStatus: 'recognized',
        hitCount: 2, missCount: 1, historyGapCount: 2, hitRate: 200 / 3 },
      { id: 8, sourceName: '来源乙', columnName: '栏目乙', title: '系列乙', gameplay: '尾数', subPlay: '七尾',
        direction: '正选', isReady: 0, realCount: 9, windowSpan: 10, recognitionStatus: 'recognized',
        hitCount: 0, missCount: 0, historyGapCount: 1, hitRate: null },
    ],
    records: [
      { seriesId: 7, issueNo: 354, issueYear: 2026, issueKey: '2026:354', mark: 'observed',
        verificationStatus: 'verified_hit', verifiedHitCount: 1, numbersJson: '[7]', pickText: '七尾',
        drawCheckStatus: 'provisional_hit', drawCheckTiming: 'post_draw', drawCheckSourceUnverified: 1,
        drawCheckHitCount: 1, drawCheckExpectedHitCount: 1 },
      { seriesId: 7, issueNo: 353, issueYear: 2026, mark: 'missing', missingKind: 'source_omission',
        verificationStatus: 'unverified', numbersJson: '[]' },
      { seriesId: 7, issueNo: 355, issueYear: 2026, mark: 'prediction',
        verificationStatus: 'not_applicable', numbersJson: '[7]' },
      { seriesId: 8, issueNo: 354, issueYear: 2025, mark: 'observed',
        verificationStatus: 'verified_miss', numbersJson: '[8]' },
    ],
    frequency: [], currentPredictions: [], rules: [],
    scopeStats: { rawMaterials: 4, validTextMaterials: 4, excludedImageMaterials: 0, excludedCommentMaterials: 0,
      recognizedGameplayCount: 1, seriesCount: 2, readySeriesCount: 1, insufficientSeriesCount: 1, pendingRecognitionSeriesCount: 0 },
  };
}

describe('organizer admin view', () => {
  it('filters history by exact identity, status, timing and number', () => {
    const data = fixture();
    const search = new URLSearchParams('tab=history&issueNo=354&issueYear=2026&number=7&drawTiming=post_draw&verificationStatus=verified_hit');
    expect(filterOrganizerRecordRows(data, 'history', search)).toHaveLength(1);
    expect(filterOrganizerRecordRows(data, 'history', new URLSearchParams('issueNo=354&issueYear=2025'))).toHaveLength(1);
    expect(filterOrganizerRecordRows(data, 'history', new URLSearchParams('issueNo=invalid'))).toHaveLength(0);
    expect(filterOrganizerRecordRows(data, 'history', new URLSearchParams())).toHaveLength(3);
    const html = articleOrganizerContent(data, 'csrf', 'history', '', search);
    expect(html).toContain('核对命中');
    expect(html).toContain('事后核对');
    expect(html).toContain('开奖来源未核验');
    expect(html).toContain('不计历史命中率');
    expect(html).toContain('公开网页交叉核对不代表官方认证');
    expect(html).toContain('value="post_draw" selected');
  });

  it('filters numeric statistics without treating unknown rates as zero', () => {
    const { series } = fixture();
    expect(filterOrganizerSeriesStatistics(series, new URLSearchParams('hits=2&misses=1&gaps=2&hitRateMin=66.5&hitRateMax=67'))).toEqual([series[0]]);
    expect(filterOrganizerSeriesStatistics(series, new URLSearchParams('hitRateMax=0'))).toEqual([]);
    expect(filterOrganizerSeriesStatistics(series, new URLSearchParams('hits=bad'))).toEqual([]);
  });

  it('shows accepted current evidence once per series with exact drill-down identity', () => {
    const row: CurrentFrequencyRecord = { seriesId: 7, sourceId: 1, columnId: 2, seriesKey: 'series-7', seriesTitle: '<标题>',
      gameplay: '尾数', subPlay: '七尾', direction: '正选', isReady: 1, windowSpan: 10, realCount: 10,
      recognitionStatus: 'recognized', recordId: 11, articleId: 21, issueNo: 355, issueKey: '2026:355',
      mark: 'prediction', pickText: '七尾', numbersJson: '[7,17]',
      evidence: [{ id: 31, recordId: 11, sourceId: 1, columnId: 2, issueNo: 355, issueKey: '2026:355',
        articleId: 21, direction: '正选', pickText: '七尾', numbersJson: '[7,17]' }] };
    const currentFrequency = buildCurrentNumberFrequency([row, row], 355, '2026:355');
    const data = { ...fixture(), currentFrequency };
    const html = articleOrganizerContent(data, 'csrf', 'frequency');
    expect(html).toContain('最近已完成整理的第355期');
    expect(html).toContain('1次：');
    expect(html).toContain('证据 ID 31');
    expect(html).toContain('issueKey=2026%3A355');
    expect(html).toContain('&lt;标题&gt;');
    expect(html).not.toContain('<标题>');
    expect(html).toContain('<details class="number-count">');
  });

  it('distinguishes source flags from public evidence and rejects unsafe links', () => {
    const html = issuesContent([
      { issueNo: '2026-355', sourceVerified: 0, publicEvidenceAvailable: 1, publicEvidenceStatus: 'corroborated',
        publicEvidenceJson: JSON.stringify([{ url: 'https://example.test/a', reviewedAt: '2026-12-28' },
          { url: 'javascript:alert(1)' }]) },
      { issueNo: '2026-354', sourceVerified: null, publicEvidenceAvailable: 1, publicEvidenceStatus: 'conflict' },
    ], 'csrf');
    expect(html).toContain('来源标记未核验');
    expect(html).toContain('公开网页交叉核对一致');
    expect(html).toContain('公开网页交叉核对冲突');
    expect(html).toContain('不代表官方认证');
    expect(html).toContain('https://example.test/a');
    expect(html).not.toContain('javascript:');
  });

  it('renders read-only conflict review and keeps execution behind a reviewed plan', () => {
    const html = articleOrganizerContent(fixture(), 'csrf', 'settings');
    expect(html).toContain('只读核验证据');
    expect(html).toContain('人工待审');
    expect(html).toContain('生成合并预览');
    expect(html).toContain('执行已通过预览的合并');
  });

  it('exposes separate pending-rule and truly-unrecognized series filters', () => {
    const html = articleOrganizerContent(fixture(), 'csrf', 'titles');
    expect(html).toContain('name="recognitionStatus"');
    expect(html).toContain('value="pending_rule"');
    expect(html).toContain('待规则核验');
    expect(html).toContain('真正待识别');
  });

  it('keeps archive date navigation independent from the active article filters', () => {
    const data = {
      ...fixture(),
      tenPlusArchive: {
        dates: [
          { archiveDate: '2026-12-31', issueNo: 365, count: 12 },
          { archiveDate: '2026-12-30', issueNo: 364, count: 11 },
        ],
        rows: [], selectedDate: '2026-12-31', selectedIssue: 365, page: 1, pageSize: 50, hasNext: false,
        filteredSummary: { total: 0, checked: 0, hits: 0, misses: 0, pending: 0 },
        periodSummary: { total: 12, checked: 0, hits: 0, misses: 0, pending: 12 },
      },
    } as never;
    const html = articleOrganizerContent(data, 'csrf', 'full-ten', '', new URLSearchParams('tab=full-ten&gameplay=生肖&verificationFilter=checked&directionFilter=positive&page=3'));
    expect(html).toContain('2026-12-30');
    expect(html).toContain('第364期');
    expect(html).toContain('href="/admin/article-organizer?tab=full-ten&amp;archiveDate=2026-12-30&amp;issueNo=364"');
    expect(html).not.toContain('href="/admin/article-organizer?tab=full-ten&amp;gameplay=生肖');
  });
});
