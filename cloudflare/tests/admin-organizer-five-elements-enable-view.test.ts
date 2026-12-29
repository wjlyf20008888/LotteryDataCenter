import { describe, expect, it } from 'vitest';
import { articleOrganizerContent } from '../src/admin-view';
import type { OrganizerData } from '../src/article-organizer';

function fixture(year = 2026): OrganizerData {
  return {
    currentIssue: 362, lastRun: null, automaticEnabled: false, series: [], records: [], frequency: [],
    currentPredictions: [], rules: [], fiveElementsYear: year,
    ruleCatalog: [{ id: 10, ruleKey: 'builtin.五行', categoryKey: '五行', name: '年度五行', kind: 'annual',
      verificationStatus: 'pending_review', isEnabled: false, version: 'candidate', sourceReference: '历史候选', notes: '' }],
    ruleYearControl: { currentYear: 2026, explicit: false, candidates: [2026], history: [], version: 'manual' },
    query: { q: '', sourceId: '' },
    scopeStats: { rawMaterials: 0, validTextMaterials: 0, excludedImageMaterials: 0, excludedCommentMaterials: 0,
      recognizedGameplayCount: 0, seriesCount: 0, readySeriesCount: 0, insufficientSeriesCount: 0, pendingRecognitionSeriesCount: 0 },
  };
}

function panel(data: OrganizerData) {
  const html = articleOrganizerContent(data, 'csrf<&', 'rules');
  return html.match(/<section class="panel"><h2>五行规则<\/h2>[\s\S]*?<\/section>/)?.[0] ?? '';
}

describe('simple five-element year selection', () => {
  it.each([2026, 2027])('shows the selected year %s without requiring source or issue fields', year => {
    const html = panel(fixture(year));
    expect(html).toContain(`当前选择年度：<strong>${year}年`);
    expect(html).toContain(`<option value="${year}" selected>`);
    expect(html).toContain('name="csrf" value="csrf&lt;&amp;"');
    expect(html).toContain('启用所选年度');
    expect(html).not.toMatch(/name="(?:sourceKey|issueFrom|issueTo|sourceReference|confirmation)"/);
  });
  it('does not submit against a stale read cache', () => {
    const data = fixture();
    data.readCache = { stale: true, updatedAt: '2026-12-30T00:00:00Z' };
    expect(panel(data)).toContain('type="submit" disabled');
  });
});
