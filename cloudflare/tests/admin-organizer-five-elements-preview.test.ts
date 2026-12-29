import { describe, expect, it } from 'vitest';
import { articleOrganizerContent } from '../src/admin-view';
import { getHistoricalNaYinCandidate } from '../src/historical-nayin-candidates';
import type { OrganizerData } from '../src/article-organizer';

function fixture(year?: string): OrganizerData {
  return {
    currentIssue: 364, lastRun: null, automaticEnabled: false, series: [], records: [], frequency: [],
    currentPredictions: [], rules: [], ruleCatalog: [],
    numberAttributes: [{ number: 1, values: {}, statuses: { '五行': 'pending_review' } }],
    query: { q: '', sourceId: '', ruleYear: year },
    ruleYearControl: { currentYear: 2026, effectiveIssue: 364, explicit: true, version: 'manual',
      candidates: [2026], history: [] },
    scopeStats: { rawMaterials: 0, validTextMaterials: 0, excludedImageMaterials: 0, excludedCommentMaterials: 0,
      recognizedGameplayCount: 0, seriesCount: 0, readySeriesCount: 0, insufficientSeriesCount: 0, pendingRecognitionSeriesCount: 0 },
  };
}

function preview(html: string): string {
  return html.match(/<h2>历史五行候选预览<\/h2>[\s\S]*?<\/section>/)?.[0] ?? '';
}

describe('historical five elements preview', () => {
  it.each([2026, 2027] as const)('renders the %i reference as pending with explicit import', year => {
    const html = articleOrganizerContent(fixture(String(year)), 'csrf', 'rules');
    const section = preview(html);
    const reference = getHistoricalNaYinCandidate(year);
    expect(section).toContain(`${year} 年历史候选仅供参考`);
    expect(section).toContain('启用年度可在五行规则中选择');
    expect(section).toContain('action="/admin/article-organizer/five-elements-import"');
    expect(section).toContain(`value="IMPORT_HISTORICAL_FIVE_ELEMENTS_${year}" required`);
    expect(section).toContain('name="csrf"');
    expect(section).not.toMatch(/name="isEnabled"/i);
    const groups = [...section.matchAll(/<tr><td>(金|木|水|火|土)<\/td><td>(.*?)<\/td><\/tr>/g)];
    expect(groups).toHaveLength(5);
    const rendered = groups.flatMap(([, element, numbers]) => numbers.split('、').filter(value => value !== '—')
      .map(value => ({ number: Number(value), element }))).sort((a, b) => a.number - b.number);
    expect(rendered).toHaveLength(49);
    expect(rendered).toEqual([...reference.rows].sort((a, b) => a.number - b.number));
    expect(section).toContain(reference.provenance.algorithmSha256);
    expect(section).toContain('旧版验收表与算法');
    expect(html).toContain('action="/admin/article-organizer/rule-year"');
    const annualForm = html.match(/<form[^>]*action="\/admin\/article-organizer\/rule-year"[^>]*>[\s\S]*?<\/form>/)?.[0] ?? '';
    expect(annualForm).toContain('value="2026"');
    expect(annualForm).not.toContain('value="2027"');
    expect(html).toContain('待核验');
  });

  it('shows saved values and an explicit per-number review editor without reimport', () => {
    const values = [{ valueId: 2, ruleId: 1, year: 2026 as const, number: 1, value: '金',
      verificationStatus: 'pending_review' as const, sourceReference: 'historical reference',
      sourceKey: null, notes: '', issueFrom: null, issueTo: null, dateFrom: null, dateTo: null }];
    const section = preview(articleOrganizerContent(fixture('2026'), 'csrf', 'rules', '',
      new URLSearchParams('fiveValueId=2'), values));
    expect(section).toContain('已保存的本年度五行配置');
    expect(section).toContain('name="valueId" value="2"');
    expect(section).toContain('action="/admin/article-organizer/rule-value"');
    expect(section).not.toContain('five-elements-import');
  });

  it('does not present unconfirmed years without an acceptance table', () => {
    expect(preview(articleOrganizerContent(fixture('2028'), 'csrf', 'rules'))).toContain('暂无历史候选');
    expect(preview(articleOrganizerContent(fixture('2201'), 'csrf', 'rules'))).toContain('暂无历史候选');
    expect(preview(articleOrganizerContent(fixture('2026'), 'csrf', 'titles'))).toBe('');
  });
});
