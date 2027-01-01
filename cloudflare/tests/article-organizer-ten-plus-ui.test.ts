import { describe, expect, it } from 'vitest';
import { articleOrganizerContent } from '../src/admin-view';
import type { OrganizerData } from '../src/article-organizer';

describe('ten-plus archive page', () => {
  it('renders the independent article archive without the rolling-window filters', () => {
    const data: OrganizerData = {
      currentIssue: 364, lastRun: null, series: [], records: [], frequency: [], rules: [], currentPredictions: [], automaticEnabled: false,
      scopeStats: { rawMaterials: 0, validTextMaterials: 0, excludedImageMaterials: 0, excludedCommentMaterials: 0, recognizedGameplayCount: 0, seriesCount: 0, readySeriesCount: 0, insufficientSeriesCount: 0, pendingRecognitionSeriesCount: 0 },
      availableColumns: [{ id: 3, name: '预测栏目' }],
      tenPlusArchive: {
        dates: [{ archiveDate: '2026-12-30', issueNo: 364, count: 2 }, { archiveDate: '2026-12-29', issueNo: 363, count: 1 }], selectedDate: '2026-12-30', selectedIssue: 364, page: 1, pageSize: 50, hasNext: false,
        periodSummary: { total: 1, checked: 0, hits: 0, misses: 0, pending: 1 }, filteredSummary: { total: 1, checked: 0, hits: 0, misses: 0, pending: 1 },
        rows: [{ id: 1, articleKey: '2:source-11:2026-12-29:363', articleId: 11, sourceId: 2, columnId: 3, sourceArticleId: 'source-11', archiveDate: '2026-12-29', currentIssueNo: 363, currentIssueKey: '363', sourceName: '来源甲', columnName: '预测栏目', title: '363期历史资料', gameplay: '生肖', subPlay: '一肖', direction: '正选', recordCount: 12, issueNumbers: [363, 361, 358, 356, 355, 353, 350, 348, 345, 341, 339, 338], records: [], currentPredictionText: '三肖：鼠牛虎', contentHash: 'hash-1', verificationStatus: 'unverified' }],
      },
    };
    const html = articleOrganizerContent(data, 'csrf', 'full-ten', '', new URLSearchParams('tab=full-ten'));
    expect(html).toContain('十期及以上资料');
    expect(html).toContain('2026-12-30 · 第364期 · 2篇');
    expect(html).toContain('2026-12-29 · 第363期 · 1篇');
    expect(html).toContain('12期');
    expect(html).toContain('363、361、358');
    expect(html).toContain('查看原文');
    expect(html).not.toContain('window_span=10');
  });
});
