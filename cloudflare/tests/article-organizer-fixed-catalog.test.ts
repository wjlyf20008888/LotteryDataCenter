import { describe, expect, it } from 'vitest';
import {
  buildDefaultRuleCatalog, buildNumberAttributeRows, buildVerificationAttributeRows,
  type RuleCatalogEntry, type RuleAttributeContext,
} from '../src/article-organizer-rule-library';

const fixed = (extra: Partial<RuleCatalogEntry> = {}): RuleCatalogEntry => ({
  ruleKey: 'fixed.parity', categoryKey: '单双', name: '号码单双', kind: 'fixed',
  verificationStatus: 'verified', isEnabled: true, version: 'v1',
  sourceReference: '01-49 integer parity', notes: '', ...extra,
});

const builders = [buildNumberAttributeRows, buildVerificationAttributeRows];

describe('fixed attribute catalog controls', () => {
  for (const build of builders) {
    it(`${build.name} honors explicit enable and disable states`, () => {
      const enabled = fixed();
      const disabled = fixed({ isEnabled: false, verificationStatus: 'disabled' });
      const row = (catalog: RuleCatalogEntry[]) => build([], 2026, { fixedCatalog: catalog })[0];
      expect(row([enabled])).toMatchObject({ values: { 单双: '单' }, statuses: { 单双: 'verified' } });
      expect(row([disabled])).toMatchObject({ values: { 单双: '待核验' }, statuses: { 单双: 'disabled' } });
      expect(row([fixed({ verificationStatus: 'pending_review' })]).statuses.单双).toBe('pending_review');
      expect(row([fixed({ sourceReference: ' ' })]).statuses.单双).toBe('pending_review');
      expect(row([]).statuses.单双).toBe('pending_review');
      expect(build([disabled], 2026)[0].statuses.单双).toBe('disabled');
      expect(row([enabled, disabled]).statuses.单双).toBe('pending_review');
    });

    it(`${build.name} applies only the matching historical scope`, () => {
      const catalog = [
        fixed({ effectiveYear: 2026, effectiveIssueFrom: 10, effectiveIssueTo: 20,
          effectiveDateFrom: '2026-01-10', effectiveDateTo: '2026-01-20', sourceKey: 'a' }),
        fixed({ ruleKey: 'fixed.parity.next', effectiveYear: 2027, effectiveIssueFrom: 1,
          isEnabled: false, verificationStatus: 'disabled' }),
      ];
      const status = (year: number, context: RuleAttributeContext) =>
        build([], year, { ...context, fixedCatalog: catalog })[0].statuses.单双;
      const context = { sourceKey: 'a', issue: 10, date: '2026-01-10' };
      expect(status(2026, context)).toBe('verified');
      expect(status(2026, { ...context, issue: 20, date: '2026-01-20' })).toBe('verified');
      expect(status(2026, { ...context, issue: 9 })).toBe('pending_review');
      expect(status(2026, { ...context, date: '2026-01-21' })).toBe('pending_review');
      expect(status(2026, { ...context, sourceKey: 'b' })).toBe('pending_review');
      expect(status(2026, { issue: 10, date: '2026-01-10' })).toBe('pending_review');
      expect(status(2026, { sourceKey: 'a', issue: 10 })).toBe('pending_review');
      expect(status(2027, { issue: 1 })).toBe('disabled');
      expect(status(2025, {})).toBe('pending_review');
    });
  }

  it('keeps built-in arithmetic available for legacy callers and respects an authoritative catalog', () => {
    expect(buildNumberAttributeRows([], 2027)[48]).toMatchObject({
      values: { 单双: '单', 头数: '4', 尾数: '9', 合数: '13' },
      statuses: { 单双: 'verified', 头数: 'verified', 尾数: 'verified', 合数: 'verified' },
    });
    const catalog = buildDefaultRuleCatalog().map((entry) => entry.categoryKey === '尾数'
      ? { ...entry, isEnabled: false, verificationStatus: 'disabled' as const } : entry);
    const rows = buildNumberAttributeRows([], 2027, { fixedCatalog: catalog });
    expect(rows[0].statuses.尾数).toBe('disabled');
    expect(rows[0].statuses.头数).toBe('verified');
    expect(rows[0].statuses.生肖).toBe('pending_review');
  });

  it('does not promote mappings lacking provenance or a strict effective start', () => {
    const entry: RuleCatalogEntry = {
      ...fixed(), ruleKey: 'annual.zodiac', categoryKey: '生肖', kind: 'annual',
      name: '马', number: 1, effectiveYear: 2026,
    };
    expect(buildVerificationAttributeRows([entry], 2026)[0].statuses.生肖).toBe('pending_review');
    expect(buildNumberAttributeRows([{ ...entry, sourceReference: '' }], 2026)[0].statuses.生肖).toBe('pending_review');
    expect(buildNumberAttributeRows([{ ...entry, isEnabled: false }], 2026)[0].statuses.生肖).toBe('pending_review');
  });

  it('treats equivalent spellings alike and requires a source for scoped conflicts', () => {
    const wave: RuleCatalogEntry = { ...fixed(), ruleKey: 'wave', categoryKey: '波色', kind: 'annual',
      effectiveYear: 2026, number: 1, name: '红' };
    const same = { ...wave, ruleKey: 'wave.2', name: '红波' };
    expect(buildNumberAttributeRows([wave, same], 2026)[0]).toMatchObject({
      values: { 波色: '红波' }, statuses: { 波色: 'verified' },
    });
    const scoped = { ...wave, ruleKey: 'wave.scoped', sourceKey: 'a', name: '蓝波' };
    expect(buildNumberAttributeRows([wave, scoped], 2026)[0].statuses.波色).toBe('pending_review');
    expect(buildNumberAttributeRows([wave, scoped], 2026, { sourceKey: 'b' })[0].values.波色).toBe('红波');
    expect(buildNumberAttributeRows([wave, scoped], 2026, { sourceKey: 'a' })[0].statuses.波色).toBe('pending_review');
  });
});
