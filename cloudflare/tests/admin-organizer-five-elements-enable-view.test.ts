import { describe, expect, it } from 'vitest';
import { articleOrganizerContent } from '../src/admin-view';
import type { OrganizerData } from '../src/article-organizer';
import type { HistoricalFiveElementsValue } from '../src/historical-five-elements-import';
import type { RuleCatalogEntry } from '../src/article-organizer-rule-library';

const catalog: RuleCatalogEntry = {
  id: 10, ruleKey: 'builtin.五行', categoryKey: '五行', name: '年度五行', kind: 'annual',
  verificationStatus: 'pending_review', isEnabled: false, version: 'candidate',
  sourceReference: '历史候选', notes: '',
};

function fixture(): OrganizerData {
  return {
    currentIssue: 362, lastRun: null, automaticEnabled: false, series: [], records: [], frequency: [],
    currentPredictions: [], rules: [], ruleCatalog: [catalog, {
      ...catalog, id: 11, ruleKey: 'builtin.波色', categoryKey: '波色', name: '波色',
    }],
    ruleSources: [{ key: 'source-a', name: '来源 <甲>' }, { key: 'source-b', name: '来源乙' }],
    query: { q: '', sourceId: '', ruleYear: '2026' },
    ruleYearControl: { currentYear: 2026, effectiveIssue: 1, explicit: true, version: 'manual',
      candidates: [2026], history: [] },
    scopeStats: { rawMaterials: 0, validTextMaterials: 0, excludedImageMaterials: 0, excludedCommentMaterials: 0,
      recognizedGameplayCount: 0, seriesCount: 0, readySeriesCount: 0, insufficientSeriesCount: 0, pendingRecognitionSeriesCount: 0 },
  };
}

function candidates(): HistoricalFiveElementsValue[] {
  return Array.from({ length: 49 }, (_, index) => ({
    valueId: index + 1, ruleId: 10, year: 2026, number: index + 1,
    value: ['金', '木', '水', '火', '土'][index % 5], verificationStatus: 'pending_review',
    sourceReference: '历史候选', sourceKey: null, notes: '', issueFrom: null, issueTo: null,
    dateFrom: null, dateTo: null,
  }));
}

function activation(html: string): string {
  return html.match(/<section class="panel"><h2>2026年五行人工启用<\/h2>[\s\S]*?<\/section>/)?.[0] ?? '';
}

describe('five elements activation view', () => {
  it('requires explicit source, 2026 issue scope, evidence and confirmation', () => {
    const html = articleOrganizerContent(fixture(), 'csrf<&', 'rules', '', new URLSearchParams(), candidates());
    const section = activation(html);
    expect(section).toContain('待人工启用');
    expect(section).toContain('action="/admin/article-organizer/five-elements-enable"');
    expect(section).toContain('name="csrf" value="csrf&lt;&amp;"');
    expect(section).toContain('name="year" value="2026"');
    expect(section).toContain('<select name="sourceKey" required>');
    expect(section).toContain('value="source-a">来源 &lt;甲&gt;');
    expect(section).toMatch(/name="issueFrom"[^>]*required/);
    expect(section).toMatch(/name="issueTo"[^>]*>/);
    expect(section).toMatch(/name="sourceReference"[^>]*required/);
    expect(section).toContain('name="confirmation" value="CONFIRM_FIVE_ELEMENTS_2026" required');
    expect(section).toContain('等待增量整理处理');
    const fiveRow = html.match(/<tr><td>五行<\/td><td>年度五行[\s\S]*?<\/tr>/)?.[0] ?? '';
    expect(fiveRow).toContain('请使用2026年五行人工启用表单');
    expect(fiveRow).not.toContain('value="enable"');
    expect(html).toContain('name="action" value="enable"');
    const catalogSelector = html.match(/<select name="categoryKey">[\s\S]*?<\/select>/)?.[0] ?? '';
    expect(catalogSelector).toContain('value="波色"');
    expect(catalogSelector).not.toContain('value="五行"');
  });

  it('shows the saved scope and hides activation after verified enablement', () => {
    const data = fixture();
    data.ruleCatalog = [{ ...catalog, isEnabled: true, verificationStatus: 'verified' }];
    const values = candidates().map(value => ({ ...value, verificationStatus: 'verified' as const,
      sourceKey: 'source-a', issueFrom: 350, issueTo: 360, sourceReference: '核验 <记录>' }));
    const html = articleOrganizerContent(data, 'csrf', 'rules', '', new URLSearchParams(), values);
    const section = activation(html);
    expect(section).toContain('已启用（已核验配置）');
    expect(section).toContain('2026年第350期至第360期');
    expect(section).toContain('核验 &lt;记录&gt;');
    expect(section).not.toContain('five-elements-enable');
    const fiveRow = html.match(/<tr><td>五行<\/td><td>年度五行[\s\S]*?<\/tr>/)?.[0] ?? '';
    expect(fiveRow).toContain('name="action" value="disable"');
    expect(fiveRow).not.toContain('value="enable"');
    expect(fiveRow).not.toContain('catalogId=');
  });

  it('keeps incomplete, cached and other-year data from offering activation', () => {
    const data = fixture();
    const render = (values: HistoricalFiveElementsValue[]) =>
      activation(articleOrganizerContent(data, 'csrf', 'rules', '', new URLSearchParams(), values));
    expect(render(candidates().slice(1))).not.toContain('five-elements-enable');
    const duplicate = candidates(); duplicate[0] = { ...duplicate[0], number: 2 };
    expect(render(duplicate)).not.toContain('five-elements-enable');
    data.readCache = { stale: true, updatedAt: '2026-12-30T00:00:00Z' };
    expect(render(candidates())).toContain('请刷新后确认');
    expect(render(candidates())).not.toContain('five-elements-enable');
    data.readCache = undefined;
    data.query!.ruleYear = '2027';
    expect(render(candidates())).toContain('查看2026年五行');
    expect(render(candidates())).not.toContain('five-elements-enable');
  });

  it('does not describe mixed or unverified scopes as enabled', () => {
    const data = fixture();
    data.ruleCatalog = [{ ...catalog, isEnabled: true, verificationStatus: 'verified' }];
    const values = candidates().map(value => ({ ...value, verificationStatus: 'verified' as const,
      sourceKey: 'source-a', issueFrom: 350, sourceReference: '依据' }));
    values[0] = { ...values[0], sourceKey: 'source-b' };
    const section = activation(articleOrganizerContent(data, 'csrf', 'rules', '', new URLSearchParams(), values));
    expect(section).toContain('2026年适用范围待确认');
    expect(section).not.toContain('已启用（已核验配置）');
    data.ruleSources = [];
    const missingSource = activation(articleOrganizerContent(data, 'csrf', 'rules', '', new URLSearchParams(),
      values.map(value => ({ ...value, sourceKey: 'removed-source' }))));
    expect(missingSource).toContain('2026年适用范围待确认');
    expect(missingSource).not.toContain('five-elements-enable');
  });
});
