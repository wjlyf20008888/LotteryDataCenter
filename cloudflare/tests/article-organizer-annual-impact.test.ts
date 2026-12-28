import { describe, expect, it } from 'vitest';
import {
  buildNumberAttributeRows, evaluateOrganizerRuleValidity, type RuleCatalogEntry,
} from '../src/article-organizer-rule-library';
import {
  recognizeOrganizerRuleShape, resolveOrganizerRuleShape, selectRuleAffectedOrganizerSeriesKeys,
  type OrganizerRuleChangeScope, type OrganizerRuleImpactRecord,
} from '../src/article-organizer-rule-recognition';

function mapping(categoryKey: string, year: number, number: number, name: string): RuleCatalogEntry {
  return { ruleKey: `fixture.${categoryKey}`, categoryKey, kind: 'annual', name, number,
    effectiveYear: year, verificationStatus: 'verified', isEnabled: true,
    version: 'fixture', sourceReference: 'local test fixture', notes: '' };
}

describe('annual rule validity and targeted impact', () => {
  it('reports a missing year without borrowing another year or inventing mappings', () => {
    const old = Array.from({ length: 49 }, (_, i) => mapping('生肖', 2026, i + 1, '马'));
    const shape = recognizeOrganizerRuleShape('一肖', '马');
    expect(resolveOrganizerRuleShape(shape, buildNumberAttributeRows(old, 2026)).numbers).toHaveLength(49);
    const next = buildNumberAttributeRows(old, 2027);
    expect(next[0]).toMatchObject({ ruleYear: 2027, statuses: { 生肖: 'pending_review', 单双: 'verified' } });
    expect(resolveOrganizerRuleShape(shape, next)).toEqual({
      numbers: [], status: 'pending_review', reason: '2027年生肖规则缺失或未完整核验',
    });
    expect(resolveOrganizerRuleShape(recognizeOrganizerRuleShape('单双', '单'), next).status).toBe('resolved');
    expect(resolveOrganizerRuleShape(shape, buildNumberAttributeRows([...old, mapping('生肖', 2027, 1, '羊')], 2027)).status)
      .toBe('pending_review');
  });

  it('applies verified values only inside their year, source and inclusive bounds', () => {
    const scope = { categoryKey: '号码段', effectiveYear: 2027, sourceKey: 'a',
      effectiveIssueFrom: 2, effectiveIssueTo: 5, effectiveDateFrom: '2027-01-03', effectiveDateTo: '2027-01-09' };
    const ctx = { sourceKey: 'a', issueNo: 2, effectiveDate: '2027-01-03' };
    expect(evaluateOrganizerRuleValidity(scope, 2027, ctx)).toBe('yes');
    expect(evaluateOrganizerRuleValidity(scope, 2027, { ...ctx, issueNo: 5, effectiveDate: '2027-01-09' })).toBe('yes');
    expect(evaluateOrganizerRuleValidity(scope, 2026, ctx)).toBe('no');
    expect(evaluateOrganizerRuleValidity(scope, 2027, { ...ctx, sourceKey: 'b' })).toBe('no');
    expect(evaluateOrganizerRuleValidity(scope, 2027, { ...ctx, issueNo: 6 })).toBe('no');
    expect(evaluateOrganizerRuleValidity(scope, 2027, { ...ctx, effectiveDate: '2027-02-30' })).toBe('unknown');
    expect(evaluateOrganizerRuleValidity(scope, 2027, { sourceKey: 'a', issueNo: 2 })).toBe('unknown');
    const entry = { ...mapping('号码段', 2027, 1, '第一段'), ...scope, kind: 'source_custom' as const };
    expect(buildNumberAttributeRows([entry], 2027, ctx)[0].values.号码段).toBe('第一段');
    expect(buildNumberAttributeRows([entry], 2027, { ...ctx, issueNo: 6 })[0].values.号码段).toBe('待核验');
  });

  it('selects actual series keys for both old and new scopes, including historical records', () => {
    const records: OrganizerRuleImpactRecord[] = [
      { seriesKey: 'a|生肖|正选', gameplay: '生肖', issueYear: 2027, issueNo: 2, sourceKey: 'a' },
      { seriesKey: 'a|前后肖|正选', gameplay: '前后肖', issueYear: 2027, issueNo: 3, sourceKey: 'a' },
      { seriesKey: 'a|五行|正选', gameplay: '五行', issueYear: 2027, issueNo: 3, sourceKey: 'a' },
      { seriesKey: 'old|生肖|正选', gameplay: '生肖', issueYear: 2026, issueNo: 2, sourceKey: 'a' },
      { seriesKey: 'b|生肖|正选', gameplay: '生肖', issueYear: 2027, issueNo: 2, sourceKey: 'b' },
      { seriesKey: 'outside|生肖|正选', gameplay: '生肖', issueYear: 2027, issueNo: 9, sourceKey: 'a' },
      { seriesKey: 'unknown|生肖|正选', gameplay: '生肖', issueNo: 2, sourceKey: 'a' },
    ];
    const changes: OrganizerRuleChangeScope[] = [
      { scopeType: 'value', categoryKey: '生肖', effectiveYear: 2027, sourceKey: 'a', effectiveIssueFrom: 1, effectiveIssueTo: 4 },
      { scopeType: 'value', categoryKey: '五行', effectiveYear: 2026 },
    ];
    expect(selectRuleAffectedOrganizerSeriesKeys(changes, records)).toEqual(['a|前后肖|正选', 'a|生肖|正选']);
    expect(selectRuleAffectedOrganizerSeriesKeys([...changes, { scopeType: 'value', categoryKey: '生肖', effectiveYear: 2026 }], records))
      .toEqual(['a|前后肖|正选', 'a|生肖|正选', 'old|生肖|正选']);
    expect(selectRuleAffectedOrganizerSeriesKeys([{ scopeType: 'value', categoryKey: '生肖' }], records)).toEqual([]);
    expect(selectRuleAffectedOrganizerSeriesKeys([{ scopeType: 'catalog', categoryKey: '五行' }], records)).toEqual(['a|五行|正选']);
  });

  it('keeps a series if any record is in range and does not broaden to its title peers', () => {
    const change: OrganizerRuleChangeScope = { scopeType: 'value', categoryKey: '号码段', effectiveYear: 2027,
      sourceKey: 'a', effectiveIssueFrom: 2, effectiveIssueTo: 4, effectiveDateFrom: '2027-01-01' };
    const records: OrganizerRuleImpactRecord[] = [
      { seriesKey: 'same|号码段|正选', gameplay: '号码段', sourceKey: 'a', issueYear: 2027, issueNo: 7 },
      { seriesKey: 'same|号码段|正选', gameplay: '号码段', sourceKey: 'a', issueYear: 2027, issueNo: 3 },
      { seriesKey: 'same|尾数|正选', gameplay: '尾数', sourceKey: 'a', issueYear: 2027, issueNo: 3 },
      { seriesKey: 'other|号码段|正选', gameplay: '号码段', sourceKey: 'b', issueYear: 2027, issueNo: 3 },
    ];
    expect(selectRuleAffectedOrganizerSeriesKeys([change], records)).toEqual(['same|号码段|正选']);
  });

  it('limits value edits to predictions using either the old or the new mapping', () => {
    const records: OrganizerRuleImpactRecord[] = [
      { seriesKey: 'horse', gameplay: '生肖', issueYear: 2027, values: ['马'] },
      { seriesKey: 'goat', gameplay: '生肖', issueYear: 2027, values: ['羊'] },
      { seriesKey: 'monkey', gameplay: '生肖', issueYear: 2027, values: ['猴'] },
      { seriesKey: 'front-horse', gameplay: '前后肖', issueYear: 2027, subPlay: '前肖', values: ['马'] },
      { seriesKey: 'back-monkey', gameplay: '前后肖', issueYear: 2027, subPlay: '后肖', values: ['猴'] },
      { seriesKey: 'unknown', gameplay: '生肖', issueYear: 2027 },
    ];
    const changes: OrganizerRuleChangeScope[] = ['马', '羊'].map((value) => ({
      scopeType: 'value', categoryKey: '生肖', effectiveYear: 2027, value,
    }));
    expect(selectRuleAffectedOrganizerSeriesKeys(changes, records)).toEqual(['front-horse', 'goat', 'horse', 'unknown']);
    expect(selectRuleAffectedOrganizerSeriesKeys([
      { scopeType: 'value', categoryKey: '前后肖', effectiveYear: 2027, sourceKey: 'a', value: '前肖' },
    ], records.map((record) => ({ ...record, sourceKey: 'a' })))).toEqual(['front-horse']);
  });
});
