import { describe, expect, it } from 'vitest';
import { articleOrganizerContent } from '../src/admin-view';
import { NUMBER_ATTRIBUTE_COLUMNS, RULE_LIBRARY_CATEGORIES, type RuleCatalogEntry } from '../src/article-organizer-rule-library';
import type { OrganizerData } from '../src/article-organizer';

function fixture(): OrganizerData {
  const catalog = (id: number, categoryKey: string): RuleCatalogEntry => ({
    id, categoryKey, ruleKey: `rule.${id}`, name: `规则${id}`, kind: 'source_custom',
    verificationStatus: 'pending_review', isEnabled: false, version: 'v1', sourceReference: '', notes: '',
  });
  return {
    currentIssue: 364, lastRun: null, automaticEnabled: false, series: [], records: [],
    frequency: [], currentPredictions: [],
    rules: [{ id: 8, ruleScope: '前后肖', ruleType: 'gameplay_alias', pattern: '旧匹配', isEnabled: 1 }],
    ruleCatalog: [catalog(1, '生肖'), catalog(2, '号码段'), catalog(3, '其他')],
    numberAttributes: [{ number: 1, values: { '生肖': '马', '前后肖': '旧值', '号码段': '旧段' }, statuses: { '生肖': 'verified' } }],
    ruleSources: [{ key: 'source-a', name: '来源甲' }],
    query: { q: '', sourceId: '', ruleYear: '2026', ruleSource: 'source-a' },
    scopeStats: { rawMaterials: 0, validTextMaterials: 0, excludedImageMaterials: 0, excludedCommentMaterials: 0,
      recognizedGameplayCount: 0, seriesCount: 0, readySeriesCount: 0, insufficientSeriesCount: 0, pendingRecognitionSeriesCount: 0 },
  };
}

describe('organizer rule catalog view', () => {
  it('renders the shared categories and number columns while retaining legacy entries as history', () => {
    const html = articleOrganizerContent(fixture(), 'csrf', 'rules');
    const categoryTable = html.match(/<h2>统一玩法规则库<\/h2>[\s\S]*?<\/table>/)?.[0] ?? '';
    expect(RULE_LIBRARY_CATEGORIES).toHaveLength(15);
    expect(categoryTable.match(/<tr>/g)).toHaveLength(16);
    for (const category of RULE_LIBRARY_CATEGORIES) expect(categoryTable).toContain(category.label);
    expect(categoryTable).not.toContain('<td>前后肖</td>');

    const numberTable = html.match(/<h2>01–49 号码属性总表<\/h2>[\s\S]*?<\/table>/)?.[0] ?? '';
    const headers = [...numberTable.matchAll(/<th>(.*?)<\/th>/g)].map(match => match[1]);
    expect(headers).toEqual(['号码', ...NUMBER_ATTRIBUTE_COLUMNS]);
    expect(numberTable).not.toContain('旧值');
    expect(numberTable).not.toContain('旧段');
    expect(html).toContain('历史/其他（号码段）');
    expect(html).toContain('历史/其他（前后肖）');

    const options = [...html.matchAll(/<select name="(?:categoryKey|ruleScope|ruleId)"[^>]*>([\s\S]*?)<\/select>/g)].map(match => match[1]).join('');
    expect(options).not.toContain('前后肖');
    expect(options).not.toContain('号码段');
    expect(options).not.toContain('rule.2');
    expect(options).not.toContain('rule.3');
    expect(options).toContain('rule.1');
    expect(html).toContain('name="ruleSource"');
    expect(html).toContain('name="ruleYear"');
    expect(html).toContain('玩法识别与开奖核对定义');
    expect(html).toContain('手动年度规则切换');
  });

  it('keeps the paginated titles and cache notice from the read model', () => {
    const data = fixture();
    data.pagination = { page: 2, size: 25, hasNext: true };
    data.readCache = { stale: true, updatedAt: '2026-12-29T00:00:00Z' };
    const html = articleOrganizerContent(data, 'csrf', 'titles', '', new URLSearchParams('tab=titles&q=测试&page=2'));
    expect(html).toContain('数据库繁忙');
    expect(html).toContain('第 2 页，每页 25 条');
    expect(html).toContain('上一页');
    expect(html).toContain('下一页');
    expect(html).toContain('page=3');
  });

  it('selects the other category and displays each original gameplay and subplay separately', () => {
    const data = fixture();
    data.series = [
      { id: 1, title: '同题', ruleCategory: '其他', gameplay: '前后肖', subPlay: '前肖' },
      { id: 2, title: '同题', ruleCategory: '其他', gameplay: '号码段', subPlay: '第一段' },
      { id: 3, title: '同题', ruleCategory: '其他', gameplay: '生肖号码组合', subPlay: '生肖加号码' },
    ];
    data.pagination = { page: 1, size: 25, hasNext: true };
    const html = articleOrganizerContent(data, 'csrf', 'titles', '', new URLSearchParams('tab=titles&ruleCategory=其他'));
    expect(html).toContain('<option value="其他" selected>');
    expect(html).toContain('<th>原玩法</th><th>细分标签</th>');
    expect(html).toContain('<td>其他</td><td>前后肖</td><td>前肖</td>');
    expect(html).toContain('<td>其他</td><td>号码段</td><td>第一段</td>');
    expect(html).toContain('<td>其他</td><td>生肖号码组合</td><td>生肖加号码</td>');
    expect(html).toContain('ruleCategory=%E5%85%B6%E4%BB%96');
    expect(html.match(/form="organizer-delete-form"/g)).toHaveLength(3);
  });
});
