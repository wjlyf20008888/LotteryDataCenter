import { describe, expect, it } from 'vitest';
import { articleOrganizerContent } from '../src/admin-view';
import type { OrganizerData } from '../src/article-organizer';

function fixture(): OrganizerData {
  return {
    currentIssue: 364,
    frequencyIssue: 363,
    lastRun: null,
    automaticEnabled: false,
    series: [],
    records: [],
    frequency: [],
    currentPredictions: [],
    rules: [],
    ruleCatalog: [],
    numberAttributes: [],
    ruleYearControl: {
      currentYear: 2026,
      effectiveIssue: 364,
      explicit: true,
      version: 'manual-fixture',
      selectedAt: '2026-12-28T00:00:00.000Z',
      selectedBy: 'admin',
      candidates: [2026],
      history: [{
        id: 12,
        version: 'manual-fixture',
        year: 2026,
        effectiveIssue: 364,
        changedBy: 'admin',
        changedAt: '2026-12-28T00:00:00.000Z',
        changeReason: '手动切换规则年度',
      }],
    },
    scopeStats: {
      rawMaterials: 0,
      validTextMaterials: 0,
      excludedImageMaterials: 0,
      excludedCommentMaterials: 0,
      recognizedGameplayCount: 0,
      seriesCount: 0,
      readySeriesCount: 0,
      insufficientSeriesCount: 0,
      pendingRecognitionSeriesCount: 0,
    },
  };
}

describe('manual annual rule year admin view', () => {
  it('shows current year, candidates, effective issue, history and restore action', () => {
    const html = articleOrganizerContent(fixture(), 'csrf-token', 'rules');
    expect(html).toContain('手动年度规则切换');
    expect(html).toContain('当前生效年度');
    expect(html).toContain('2026年');
    expect(html).toContain('指定从第364期生效');
    expect(html).toContain('确认手动切换');
    expect(html).toContain('切换版本记录');
    expect(html).toContain('恢复配置');
    expect(html).toContain('action="/admin/article-organizer/rule-year"');
    expect(html).toContain('name="effectiveIssueYear"');
    expect(html).toContain('这是开奖日历年度，不是候选规则年度');
    expect(html).toContain('未配置的2027年度不会被创建');
    expect(html).toContain('不改写旧期记录');
  });
});
