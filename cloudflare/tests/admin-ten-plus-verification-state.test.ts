import { describe, expect, it } from 'vitest';
import { articleOrganizerContent } from '../src/admin-view';
import type { OrganizerData } from '../src/article-organizer';

function data(): OrganizerData {
  return {
    currentIssue: 363, lastRun: null, series: [], records: [], frequency: [], rules: [], currentPredictions: [], automaticEnabled: false,
    scopeStats: { rawMaterials: 0, validTextMaterials: 0, excludedImageMaterials: 0, excludedCommentMaterials: 0, recognizedGameplayCount: 0, seriesCount: 0, readySeriesCount: 0, insufficientSeriesCount: 0, pendingRecognitionSeriesCount: 0 },
    availableColumns: [],
    tenPlusArchive: {
      dates: [{ archiveDate: '2026-12-29', issueNo: 363, count: 3 }], selectedDate: '2026-12-29', selectedIssue: 363, page: 1, pageSize: 50, hasNext: false,
      rows: [
        { id: 1, articleKey: 'a1', articleId: 1, sourceId: 1, columnId: 1, sourceArticleId: 'a1', archiveDate: '2026-12-29', currentIssueNo: 363, currentIssueKey: '2026:363', sourceName: '来源', columnName: '栏目', title: '正式命中', gameplay: '号码', subPlay: '号码', direction: '正选', recordCount: 10, issueNumbers: [363], records: [], currentPredictionText: '特码：01', contentHash: 'h1', verificationStatus: 'verified_hit|pre_draw|1/1 命中' },
        { id: 2, articleKey: 'a2', articleId: 2, sourceId: 1, columnId: 1, sourceArticleId: 'a2', archiveDate: '2026-12-29', currentIssueNo: 363, currentIssueKey: '2026:363', sourceName: '来源', columnName: '栏目', title: '暂核未中', gameplay: '号码', subPlay: '号码', direction: '正选', recordCount: 10, issueNumbers: [363], records: [], currentPredictionText: '特码：02', contentHash: 'h2', verificationStatus: 'provisional_miss|unknown|采集时点未确认' },
        { id: 3, articleKey: 'a3', articleId: 3, sourceId: 1, columnId: 1, sourceArticleId: 'a3', archiveDate: '2026-12-29', currentIssueNo: 363, currentIssueKey: '2026:363', sourceName: '来源', columnName: '栏目', title: '待核验', gameplay: '号码', subPlay: '号码', direction: '正选', recordCount: 10, issueNumbers: [363], records: [], currentPredictionText: '特码：03', contentHash: 'h3', verificationStatus: 'pending_verification|unknown|玩法范围缺失' },
      ],
    },
  };
}

describe('ten-plus verification page state', () => {
  it('uses the selected archive issue and keeps every action in sync', () => {
    const html = articleOrganizerContent({ ...data(), currentIssue: 364 }, 'csrf', 'full-ten', '', new URLSearchParams('tab=full-ten'));

    expect(html).toContain('name="issueNo" min="1" required value="363" id="organizer-ten-plus-issue"');
    expect(html).toContain('id="organizer-ten-plus-reprocess-issue" type="hidden" name="issueNo" value="363"');
    expect(html).toContain('id="organizer-ten-plus-verify-issue" type="hidden" name="issueNo" value="363"');
    expect(html).toContain("source.addEventListener('input',sync)");
    expect(html).toContain("form.addEventListener('submit',sync)");
  });

  it('renders the persisted reason and mutually exclusive page summary', () => {
    const html = articleOrganizerContent(data(), 'csrf', 'full-ten', '', new URLSearchParams('tab=full-ten&issueNo=363'));
    expect(html).toContain('正式核验·命中');
    expect(html).toContain('暂核·未中');
    expect(html).toContain('玩法范围缺失');
    expect(html).toContain('本期核对统计：总数 3，已核对 2，命中 1，未中 1，待核验 1，完成率 66.7%');
    expect(html).toContain('正式 1（命中 1、未中 0）');
    expect(html).toContain('暂核 1（命中 0、未中 1）');
    expect(html).toContain('待核验 1');
    expect(html).toContain('分桶互斥：是');
  });

  it('keeps the verification summary visible for an empty selected issue', () => {
    const empty = data();
    empty.tenPlusArchive = { ...empty.tenPlusArchive!, rows: [] };
    const html = articleOrganizerContent(empty, 'csrf', 'full-ten', '', new URLSearchParams('tab=full-ten&issueNo=364'));

    expect(html).toContain('本期核对统计：总数 0，已核对 0，命中 0，未中 0，待核验 0，完成率 未确认');
    expect(html).toContain('分桶互斥：是');
  });
});
