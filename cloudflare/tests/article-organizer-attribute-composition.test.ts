import { describe, expect, it } from 'vitest';
import {
  ATTRIBUTE_COMPOSITION_RULES, buildDefaultRuleCatalog, buildManualRuleYearSnapshot,
  buildNumberAttributeRows, buildNumberAttributeSnapshot, buildVerificationAttributeRows,
  buildVerificationAttributeSnapshot, lotteryManagerBaselineAttributes, parseManualRuleYearSnapshot,
  type RuleCatalogEntry,
} from '../src/article-organizer-rule-library';

const reference = lotteryManagerBaselineAttributes(2026);
const context = { sourceKey: 'fixture-a', issueNo: 10, effectiveDate: '2026-01-10' };

function mapping(categoryKey: string, number: number, name: string, extra: Partial<RuleCatalogEntry> = {}): RuleCatalogEntry {
  return {
    ruleKey: `fixture.${categoryKey}.${number}`, categoryKey, number, name, kind: 'source_custom',
    verificationStatus: 'verified', isEnabled: true, version: 'fixture-v1', sourceReference: 'isolated test mapping',
    sourceKey: 'fixture-a', notes: '', effectiveYear: 2026, effectiveIssueFrom: 10, effectiveIssueTo: 20, ...extra,
  };
}

const base = reference.flatMap(row => ['波色', '大小'].map(category => mapping(category, row.number, row.values[category])));

describe('number attribute composition and provenance', () => {
  it('derives the four combinations from verified components for all 49 numbers', () => {
    const snapshot = buildVerificationAttributeSnapshot(base, 2026, context);
    expect(snapshot.rows).toEqual(buildVerificationAttributeRows(base, 2026, context));
    for (const row of snapshot.rows) {
      for (const category of Object.keys(ATTRIBUTE_COMPOSITION_RULES)) {
        expect(row.values[category]).toBe(reference[row.number - 1].values[category]);
        expect(row.statuses[category]).toBe('verified');
        expect(snapshot.provenance[row.number - 1].attributes[category]).toMatchObject({
          status: 'verified', method: 'composition', dependencies: ATTRIBUTE_COMPOSITION_RULES[category],
        });
      }
    }
    expect(snapshot.provenance[0].attributes.波色.rules).toMatchObject([{
      ruleKey: 'fixture.波色.1', version: 'fixture-v1', sourceReference: 'isolated test mapping',
      sourceKey: 'fixture-a', effectiveYear: 2026, effectiveIssueFrom: 10, effectiveIssueTo: 20,
    }]);
    expect(snapshot.provenance[0].attributes.单双.method).toBe('arithmetic');
    expect(buildNumberAttributeSnapshot(base, 2026, context).rows).toEqual(buildNumberAttributeRows(base, 2026, context));
  });

  it('does not derive outside the source, year, issue or date scope', () => {
    for (const [year, other] of [
      [2027, context], [2026, { ...context, sourceKey: 'fixture-b' }],
      [2026, { ...context, issueNo: 9 }], [2026, { ...context, issueNo: 21 }],
      [2026, { ...context, effectiveDate: '2026-02-30' }],
    ] as const) {
      const snapshot = buildVerificationAttributeSnapshot(base, year, other);
      expect(snapshot.rows[0].statuses.半半波).toBe('pending_review');
      expect(snapshot.provenance[0].attributes.半半波.method).toBe('unresolved');
    }
    const bounded = base.map(entry => ({ ...entry, effectiveDateFrom: '2026-01-10' }));
    expect(buildVerificationAttributeRows(bounded, 2026, { ...context, effectiveDate: '2026-01-09' })[0].statuses.半波)
      .toBe('pending_review');
    expect(buildVerificationAttributeRows(bounded, 2026, { ...context, effectiveDate: '2025-12-31' })[0].statuses.半波)
      .toBe('pending_review');
  });

  it('requires complete verified components in a verification snapshot', () => {
    const incomplete = base.filter(entry => !(entry.categoryKey === '波色' && entry.number === 49));
    const snapshot = buildVerificationAttributeSnapshot(incomplete, 2026, context);
    expect(snapshot.rows.every(row => row.statuses.半波 === 'pending_review')).toBe(true);
    expect(snapshot.provenance[0].attributes.半波).toMatchObject({
      status: 'pending_review', method: 'unresolved', reason: '号码属性映射未完整核验',
    });
    expect(snapshot.rows.every(row => row.statuses.大小单双 === 'verified')).toBe(true);
    const unbounded = base.map(entry => ({ ...entry, effectiveIssueFrom: undefined }));
    expect(buildVerificationAttributeRows(unbounded, 2026, context)[0].statuses.半波).toBe('pending_review');
  });

  it('keeps conflicting and explicitly pending direct values unresolved', () => {
    const conflicting = mapping('半波', 1, '蓝双');
    const snapshot = buildNumberAttributeSnapshot([...base, conflicting], 2026, context);
    expect(snapshot.rows[0].statuses.半波).toBe('pending_review');
    expect(snapshot.provenance[0].attributes.半波).toMatchObject({
      method: 'unresolved', reason: '直接映射与基础属性派生结果冲突',
    });
    const pending = { ...conflicting, verificationStatus: 'pending_review' as const };
    expect(buildNumberAttributeRows([...base, pending], 2026, context)[0].statuses.半波).toBe('pending_review');
    const unbounded = { ...conflicting, effectiveIssueFrom: undefined, effectiveIssueTo: undefined };
    expect(buildVerificationAttributeRows([...base, unbounded], 2026, context)[0].statuses.半波).toBe('pending_review');
    const matching = { ...conflicting, name: '红波单' };
    expect(buildNumberAttributeSnapshot([...base, matching], 2026, context).provenance[0].attributes.半波.method).toBe('catalog');
  });

  it('rejects malformed verified components even when a direct combination is present', () => {
    const malformed = base.map(entry => entry.categoryKey === '波色' && entry.number === 1 ? { ...entry, name: '紫波' } : entry);
    const snapshot = buildNumberAttributeSnapshot([...malformed, mapping('半波', 1, '红单')], 2026, context);
    expect(snapshot.rows[0].statuses.半波).toBe('pending_review');
    expect(snapshot.provenance[0].attributes.半波).toMatchObject({ method: 'unresolved', reason: '组合依赖属性格式不正确' });
    expect(snapshot.provenance[0].attributes.波色.rules[0]).toMatchObject({ verificationStatus: 'verified', isEnabled: true });
  });

  it('honors catalog controls and preserves explicit annual selection', () => {
    const catalog = buildDefaultRuleCatalog();
    const enabled = catalog.map(entry => entry.categoryKey === '半波'
      ? { ...entry, verificationStatus: 'verified' as const, isEnabled: true, sourceReference: 'fixture composition contract' } : entry);
    const rows = (fixedCatalog: RuleCatalogEntry[]) => buildNumberAttributeRows(base, 2026, { ...context, fixedCatalog });
    expect(rows(catalog)[0].statuses.半波).toBe('disabled');
    expect(rows(enabled)[0]).toMatchObject({ values: { 半波: '红单' }, statuses: { 半波: 'verified' } });
    const selection = { year: 2027, effectiveIssue: 1, selectedAt: '2026-12-29T00:00:00Z',
      selectedBy: 'admin', version: 'manual-v1', source: 'manual' as const };
    expect(parseManualRuleYearSnapshot(buildManualRuleYearSnapshot(selection))).toEqual({
      type: 'manual_rule_year_selection', ...selection,
    });
    expect(buildNumberAttributeRows(base, 2027, { ...context, effectiveDate: undefined })[0].statuses.生肖).toBe('pending_review');
  });
});
