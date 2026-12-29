import { describe, expect, it } from 'vitest';
import { articleOrganizerContent } from '../src/admin-view';
import type { OrganizerData } from '../src/article-organizer';
import type { OrganizerRuleImpactGate } from '../src/organizer-rule-impact';

const data: OrganizerData = {
  currentIssue: 362, lastRun: null, automaticEnabled: false, series: [], records: [], frequency: [],
  currentPredictions: [], rules: [], ruleCatalog: [],
  query: { q: '', sourceId: '' },
  scopeStats: { rawMaterials: 0, validTextMaterials: 0, excludedImageMaterials: 0, excludedCommentMaterials: 0,
    recognizedGameplayCount: 0, seriesCount: 0, readySeriesCount: 0, insufficientSeriesCount: 0, pendingRecognitionSeriesCount: 0 },
};

const gate: OrganizerRuleImpactGate = {
  version: 1, latest: 900, completed: 810, seriesCursor: 45,
  baselineRequired: 1, legacyEventId: 820, legacyProbeId: 840,
};

function render(impactGate?: OrganizerRuleImpactGate | null, tab = 'rules'): string {
  return articleOrganizerContent(data, 'csrf<&', tab, '', new URLSearchParams(), [], impactGate);
}

function section(html: string): string {
  return html.match(/<section class="panel"><h2>规则变更增量处理<\/h2>[\s\S]*?<\/section>/)?.[0] ?? '';
}

describe('rule impact batch view', () => {
  it('offers only the protected single-batch action and shows durable positions', () => {
    const html = section(render(gate));
    expect(html).toContain('有待处理的规则变更');
    expect(html).toContain('已处理至 #810，当前 #900');
    expect(html).toContain('系列扫描游标</dt><dd>#45');
    expect(html).toContain('变更 #820，审计游标 #840');
    expect(html).toContain('历史基线复核</dt><dd>待处理');
    expect(html).toContain('method="post" action="/admin/article-organizer/rule-impact/run"');
    expect(html).toContain('name="csrf" value="csrf&lt;&amp;"');
    expect(html).toContain('执行下一批');
    expect(html).toContain('每次只执行一个有界批次');
    expect(html).not.toContain('name="limit"');
    expect(html).not.toContain('/admin/article-organizer/run');
  });

  it('distinguishes uninitialized, unread and idle states', () => {
    expect(section(render(null))).toContain('初始化并执行一批');
    const unread = section(render());
    expect(unread).toContain('进度未读取');
    expect(unread).not.toContain('rule-impact/run');
    const idle = section(render({ ...gate, completed: gate.latest, seriesCursor: 0,
      baselineRequired: 0, legacyEventId: 0, legacyProbeId: 0 }));
    expect(idle).toContain('当前无待处理规则变更');
    expect(idle).toMatch(/<button[^>]* disabled>/);
  });

  it('keeps the action on the rules page', () => {
    expect(section(render(gate, 'settings'))).toBe('');
    expect(render(gate, 'settings')).not.toContain('/admin/article-organizer/rule-impact/run');
  });

  it('announces a failed batch as an alert and escapes its message', () => {
    const html = articleOrganizerContent(data, 'csrf', 'rules', '失败 <busy>',
      new URLSearchParams({ impactRun: 'failed' }), [], gate);
    expect(html).toContain('<p class="notice" role="alert">失败 &lt;busy&gt;</p>');
  });
});
