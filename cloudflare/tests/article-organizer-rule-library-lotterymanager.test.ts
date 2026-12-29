import { describe, expect, it } from 'vitest';
import {
  buildNumberAttributeRows,
  buildRuleLibraryExport,
  LOTTERY_MANAGER_2026_REFERENCE,
  LOTTERY_MANAGER_2026_SOURCE_REFERENCE,
  normalizeAttributeValue,
  type RuleCatalogEntry,
} from '../src/article-organizer-rule-library';

const value = (overrides: Partial<RuleCatalogEntry> = {}): RuleCatalogEntry => ({
  ruleKey: 'value.0030', categoryKey: '波色', name: '红波', kind: 'source_custom',
  verificationStatus: 'verified', isEnabled: true, version: 'value',
  sourceReference: LOTTERY_MANAGER_2026_SOURCE_REFERENCE, notes: '',
  effectiveYear: 2026, number: 1, ...overrides,
});

describe('LotteryManager 2026 rule-library contract', () => {
  it('pins the 0030 provenance instead of treating D1 values as anonymous seed data', () => {
    expect(LOTTERY_MANAGER_2026_SOURCE_REFERENCE).toContain('NumberAttributes.cs');
    expect(LOTTERY_MANAGER_2026_SOURCE_REFERENCE).toContain(LOTTERY_MANAGER_2026_REFERENCE.engineSha256);
    expect(LOTTERY_MANAGER_2026_SOURCE_REFERENCE).toContain(LOTTERY_MANAGER_2026_REFERENCE.fixtureSha256);
  });

  it('uses verified 0030 values while preserving 0033 source-key filtering', () => {
    const unscoped = buildNumberAttributeRows([value()], 2026);
    expect(unscoped[0].values.波色).toBe('红波');
    expect(unscoped[0].statuses.波色).toBe('verified');

    const scoped = value({ sourceKey: 'macau', ruleKey: 'value.0030.macau' });
    expect(buildNumberAttributeRows([scoped], 2026, { sourceKey: 'other' })[0].statuses.波色).toBe('pending_review');
    expect(buildNumberAttributeRows([scoped], 2026, { sourceKey: 'macau' })[0].values.波色).toBe('红波');

    const disabled = value({ isEnabled: false });
    expect(buildNumberAttributeRows([disabled], 2026)[0].statuses.波色).toBe('pending_review');
  });

  it('does not let an unscoped source-defined category bypass the source gate', () => {
    const entry = value({ categoryKey: '号码段', name: '01至09段' });
    const rows = buildNumberAttributeRows([entry], 2026);
    expect(rows[0].values.号码段).toBe('待核验');
    expect(rows[0].statuses.号码段).toBe('pending_review');
  });

  it('canonicalizes NumberAttributes 合单/合双 without changing the internal fixed-rule API', () => {
    expect(normalizeAttributeValue('合数单双', '合单')).toBe('单');
    expect(normalizeAttributeValue('合数单双', '合双')).toBe('双');
    expect(normalizeAttributeValue('合数单双', '单')).toBe('单');
  });

  it('exports a manually selected year and never infers a 2027 mapping from 2026 values', () => {
    const export2026 = buildRuleLibraryExport([value()], 2026);
    expect(export2026).toMatchObject({
      schema: 'lottery-data-center.rule-library.v1', activeYear: 2026, yearSelection: 'manual', sourceKey: null,
    });
    expect(export2026.attributes[0].values.波色).toBe('红波');
    expect(export2026.attributeProvenance[0].attributes.波色).toMatchObject({ status: 'verified', method: 'catalog' });

    const export2027 = buildRuleLibraryExport([value()], 2027);
    expect(export2027.activeYear).toBe(2027);
    expect(export2027.attributes[0].values.波色).toBe('待核验');
    expect(export2027.attributes[0].statuses.波色).toBe('pending_review');
    expect(export2027.provenance.annualBoundary).toBe('unverified');
  });
});
