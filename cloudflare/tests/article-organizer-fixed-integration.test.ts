import { describe, expect, it } from 'vitest';
import { classifyOrganizerPrediction, organizeArticleRecords, readOrganizerRuleCatalog, type OrganizerArticle } from '../src/article-organizer';
import { buildDefaultRuleCatalog, buildNumberAttributeRows, lotteryManagerBaselineAttributes, type RuleCatalogEntry } from '../src/article-organizer-rule-library';

const catalog = buildDefaultRuleCatalog();
const change = (category: string, patch: Partial<RuleCatalogEntry>) => catalog.map(entry =>
  entry.categoryKey === category ? { ...entry, ...patch } : entry);
const article: OrganizerArticle = {
  id: 1, sourceId: 2, sourceKey: 'a', columnId: 3, columnName: '资料', issueNo: 20, issueYear: 2026,
  title: '20期：尾数', bodyText: '2026年20期 尾数：【3尾】开 ??', contentHash: 'fixture',
};

describe('organizer fixed catalog integration', () => {
  it('uses catalog state when classifying arithmetic and combined plays', () => {
    const cases = [
      ['单', '单双', '单双'], ['2头', '头数', '头数'], ['3尾', '尾数', '尾数'],
      ['3合', '合数', '合数'], ['合单', '合数单双', '合数单双'], ['3尾单', '尾数', '单双'],
      ['大单', '大小单双', '单双'],
    ];
    for (const [pick, label, category] of cases) {
      for (const patch of [{ isEnabled: false, verificationStatus: 'disabled' as const },
        { verificationStatus: 'pending_review' as const }]) {
        const rows = buildNumberAttributeRows([], 2026, { fixedCatalog: change(category, patch) });
        const result = classifyOrganizerPrediction(pick, label, '资料', [], rows);
        expect(result.numbers, `${pick} ${patch.verificationStatus}`).toEqual([]);
        expect(result.reason).toContain(category);
      }
      const rows = buildNumberAttributeRows([], 2026, { fixedCatalog: catalog });
      if (pick !== '大单') expect(classifyOrganizerPrediction(pick, label, '资料', [], rows).numbers.length).toBeGreaterThan(0);
    }
    expect(classifyOrganizerPrediction('3尾', '尾数', '资料').numbers).toEqual([]);
  });

  it('applies the catalog to materialized records without falling back when empty', () => {
    const run = (fixedCatalog: RuleCatalogEntry[]) => organizeArticleRecords([article], 20, [], new Map(), new Map(),
      lotteryManagerBaselineAttributes(2026), { entries: [], fixedCatalog, attributeYear: 2026 })[0];
    expect(run(catalog).records[0].numbers).toEqual([3, 13, 23, 33, 43]);
    expect(run(change('尾数', { isEnabled: false, verificationStatus: 'disabled' })).records[0].numbers).toEqual([]);
    expect(run([]).records[0].numbers).toEqual([]);
    expect(run([]).frequency.every(item => item.count === 0)).toBe(true);
  });

  it('uses source and issue bounds for each historical prediction', () => {
    const scoped = change('尾数', { effectiveYear: 2026, effectiveIssueFrom: 20, effectiveIssueTo: 21, sourceKey: 'a' });
    const run = (sourceKey: string) => organizeArticleRecords([{
      ...article, sourceKey, bodyText: '2026年20期 尾数：【3尾】开 ??\n2026年19期 尾数：【7尾】开 07',
    }], 20, [], new Map(), new Map(), [], { entries: [], fixedCatalog: scoped })[0];
    const result = run('a');
    expect(result.records.find(record => record.issueNo === 20)?.numbers).toEqual([3, 13, 23, 33, 43]);
    expect(result.records.find(record => record.issueNo === 19)?.numbers).toEqual([]);
    expect(run('b').records.every(record => record.numbers.length === 0)).toBe(true);
  });

  it('reads the actual catalog, including an empty catalog, into the attribute model', async () => {
    const read = async (rows: unknown[]) => {
      const db = { prepare: (sql: string) => ({ all: async () => ({ results:
        sql.includes('FROM article_organizer_rule_catalog ORDER') ? rows : [] }) }) };
      return readOrganizerRuleCatalog({ DB: db } as unknown as Parameters<typeof readOrganizerRuleCatalog>[0], 2026);
    };
    expect((await read([])).numberAttributes[0].statuses.尾数).toBe('pending_review');
    const disabled = await read([change('尾数', { isEnabled: false, verificationStatus: 'disabled' })
      .find(entry => entry.categoryKey === '尾数')]);
    expect(disabled.numberAttributes[0].statuses.尾数).toBe('disabled');
  });
});
