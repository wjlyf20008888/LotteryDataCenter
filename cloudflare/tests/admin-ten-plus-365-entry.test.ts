import { describe, expect, it } from 'vitest';
import { parseTenPlusIssueSelection } from '../src/admin';
import { articleOrganizerContent } from '../src/admin-view';
import type { OrganizerData } from '../src/article-organizer';

function organizerFixture(): OrganizerData {
  return {
    // The live current issue may already be 366 while the selected archive is
    // still 365. The action must follow the archive identity, not this value.
    currentIssue: 366,
    lastRun: null,
    automaticEnabled: false,
    series: [], records: [], frequency: [], rules: [], currentPredictions: [],
    scopeStats: {
      rawMaterials: 0, validTextMaterials: 0, excludedImageMaterials: 0,
      excludedCommentMaterials: 0, recognizedGameplayCount: 0, seriesCount: 0,
      readySeriesCount: 0, insufficientSeriesCount: 0, pendingRecognitionSeriesCount: 0,
    },
    tenPlusArchive: {
      dates: [{ archiveDate: '2026-12-31', issueNo: 365, count: 1 }],
      selectedDate: '2026-12-31', selectedIssue: 365, page: 1, pageSize: 50, hasNext: false,
      periodSummary: { total: 1, checked: 0, hits: 0, misses: 0, pending: 1 },
      filteredSummary: { total: 1, checked: 0, hits: 0, misses: 0, pending: 1 },
      rows: [{
        id: 1, articleKey: 'article:1', articleId: 1, sourceId: 1, columnId: 1,
        sourceArticleId: '365-1', archiveDate: '2026-12-31', currentIssueNo: 365,
        currentIssueKey: '2026:365', sourceName: '来源', columnName: '栏目', title: '365期资料',
        gameplay: '号码', subPlay: '号码', direction: '正选', recordCount: 10,
        issueNumbers: [356, 357, 358, 359, 360, 361, 362, 363, 364, 365], records: [],
        currentPredictionText: '特码：01', contentHash: 'hash', verificationStatus: 'unverified',
      }],
    },
  };
}

describe('365 ten-plus admin entry identity', () => {
  it('requires a valid year, issue and archive date', () => {
    expect(parseTenPlusIssueSelection(new URLSearchParams('issueYear=2026&issueNo=365&archiveDate=2026-12-31')))
      .toEqual({ issueYear: 2026, issueNo: 365, archiveDate: '2026-12-31' });
    expect(parseTenPlusIssueSelection(new URLSearchParams('issueYear=2027&issueNo=1&archiveDate=2026-12-31'))).toBeNull();
    expect(parseTenPlusIssueSelection(new URLSearchParams('issueNo=365&archiveDate=2026-12-31'))).toBeNull();
  });

  it('binds every action to selected archive 2026:365, not live current issue 366', () => {
    const html = articleOrganizerContent(organizerFixture(), 'csrf', 'full-ten', '', new URLSearchParams('tab=full-ten'));
    expect(html).toContain('id="organizer-ten-plus-year"');
    expect(html).toContain('value="2026" id="organizer-ten-plus-year"');
    expect(html).toContain('value="365" id="organizer-ten-plus-issue"');
    expect(html).toContain('value="2026-12-31" id="organizer-ten-plus-date"');
    expect(html).not.toContain('value="366" id="organizer-ten-plus-issue"');
    for (const id of ['organizer-ten-plus-reprocess-issue', 'organizer-ten-plus-verify-issue']) {
      expect(html).toContain(`id="${id}" type="hidden" name="issueNo" value="365"`);
    }
    expect(html).toContain('id="organizer-ten-plus-verify-year" type="hidden" name="issueYear" value="2026"');
    expect(html).toContain('id="organizer-ten-plus-verify-date" type="hidden" name="archiveDate" value="2026-12-31"');
  });

  it('shows a bounded archive failure instead of an empty successful result', () => {
    const html = articleOrganizerContent(organizerFixture(), 'csrf', 'full-ten', '', new URLSearchParams(
      'tab=full-ten&issueYear=2026&issueNo=365&archiveDate=2026-12-31&tenPlusVerify=failed&tenPlusVerifyReason=ten_plus_archive_not_found',
    ));
    expect(html).toContain('本期核对未执行');
    expect(html).toContain('没有找到匹配年度、期号和归档日期');
    expect(html).toContain('role="alert"');
  });
});
