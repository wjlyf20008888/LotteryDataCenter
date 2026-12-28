import { describe, expect, it } from 'vitest';
import { articleOrganizerContent, filterOrganizerRecordRows, resourceMonitorContent } from '../src/admin-view';
import type { OrganizerData } from '../src/article-organizer';
import type { ResourceUsageSnapshot } from '../src/resource-monitor';

function organizerData(): OrganizerData {
  return {
    currentIssue: 356, lastRun: null, automaticEnabled: false, series: [{ id: 7 }],
    records: [
      { seriesId: 7, issueNo: 354, issueYear: 2026, mark: 'observed', verificationStatus: 'unverified',
        drawCheckStatus: 'provisional_hit', drawCheckTiming: 'pre_draw', drawCheckSourceUnverified: 1 },
      { seriesId: 7, issueNo: 353, issueYear: 2026, mark: 'observed', verificationStatus: 'unverified',
        drawCheckStatus: 'verified_miss', drawCheckTiming: 'post_draw', drawCheckSourceUnverified: 0 },
      { seriesId: 7, issueNo: 352, issueYear: 2026, mark: 'observed', verificationStatus: 'unverified',
        drawCheckStatus: 'provisional_miss', drawCheckSourceUnverified: null },
      { seriesId: 7, issueNo: 351, issueYear: 2026, mark: 'missing', missingKind: 'collection_failure',
        sourceName: '<来源>', columnName: '栏目', title: '<标题>' },
    ],
    frequency: [], currentPredictions: [], rules: [], availableColumns: [{ id: 2, name: '栏目' }],
    scopeStats: { rawMaterials: 0, validTextMaterials: 0, excludedImageMaterials: 0,
      excludedCommentMaterials: 0, recognizedGameplayCount: 0, seriesCount: 0, readySeriesCount: 0,
      insufficientSeriesCount: 0, pendingRecognitionSeriesCount: 0 },
  } as unknown as OrganizerData;
}

describe('history, backfill and resource progress', () => {
  it('separates timing and does not turn missing source verification into a verified source', () => {
    const data = organizerData();
    const html = articleOrganizerContent(data, 'csrf', 'history');
    expect(html).toContain('开奖前 1 条，事后 1 条，未确认 1 条');
    expect(html).toContain('开奖来源核验状态未确认');
    expect(filterOrganizerRecordRows(data, 'history', new URLSearchParams('drawTiming=unknown'))).toHaveLength(1);
    expect(filterOrganizerRecordRows(data, 'history', new URLSearchParams('drawTiming=post_draw'))).toHaveLength(1);
  });

  it('shows actual missing reasons and snapshot progress with protected continuation forms', () => {
    const html = articleOrganizerContent(organizerData(), 'csrf', 'backfill', '', new URLSearchParams(
      'tab=backfill&snapshotBackfill=1&status=partial&attempted=8&inserted=3&existingSnapshots=20&unavailableRecords=2&pending=unknown&rowsRead=100&rowsWritten=3&runId=test'));
    expect(html).toContain('采集失败或未完成');
    expect(html).toContain('&lt;来源&gt;');
    expect(html).toContain('部分完成，仍需续跑');
    expect(html).toContain('剩余 未确认 条');
    expect(html).toContain('name="csrf" value="csrf"');
    expect(html).toContain('name="returnTab" value="backfill"');
    expect(html).toContain('不会补采缺失期');
  });

  it('shows verified enabled rule counts and preserves the edited scope', () => {
    const data = organizerData();
    data.rules = [{ id: 4, ruleScope: '波色', ruleType: 'gameplay_alias', verificationStatus: 'pending_review', isEnabled: 1 }];
    data.query = { ruleId: '4' } as NonNullable<OrganizerData['query']>;
    const html = articleOrganizerContent(data, 'csrf', 'rules');
    expect(html).toContain('已核验启用数');
    expect(html).toContain('含待核验规则');
    expect(html).toContain('<option value="波色" selected>');
    expect(html).toContain('玩法同义词');
  });

  it('shows last recorded usage and distinguishes partial progress', () => {
    const snapshot: ResourceUsageSnapshot = {
      available: true, today: { rowsRead: 9, rowsWritten: 2, queryCount: 1 },
      hourly: [], recent: [], operations: [],
      lastEvent: { operation: 'lottery.draw.recheck', status: 'partial', rowsRead: 9, rowsWritten: 2,
        queryCount: 1, startedAt: 'start', finishedAt: 'end',
        detailJson: JSON.stringify({ checkedIssues: 2, processedRecords: 5, remainingIssues: 8, hasMore: true }) },
      official: { available: false, latest: null, history: [], message: '未导入' },
    };
    const html = resourceMonitorContent(snapshot);
    expect(html).toContain('最近业务资源记录');
    expect(html).toContain('部分完成');
    expect(html).toContain('处理记录数 5');
    expect(html).toContain('剩余期数 8');
    expect(html).toContain('仍有后续批次');
  });
});
