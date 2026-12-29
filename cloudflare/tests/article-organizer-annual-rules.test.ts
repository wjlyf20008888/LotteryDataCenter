import { describe, expect, it } from 'vitest';
import {
  buildNumberAttributeRows, canonicalGameplayName, projectLotteryManagerZodiac,
  resolveOrganizerAnnualIdentity, type RuleCatalogEntry,
} from '../src/article-organizer-rule-library';
import { recognizeOrganizerRuleShape, resolveOrganizerRuleShape } from '../src/article-organizer-rule-recognition';

function rule(categoryKey: string, number: number, name: string, extra: Partial<RuleCatalogEntry> = {}): RuleCatalogEntry {
  return {
    ruleKey: `${categoryKey}.${number}`, categoryKey, name, number,
    kind: 'annual', verificationStatus: 'verified', isEnabled: true,
    version: 'fixture', sourceReference: 'isolated fixture', notes: '', effectiveYear: 2026, ...extra,
  };
}

describe('annual identity and scoped rules', () => {
  it('keeps repeated issue numbers distinct across years and rejects conflicting or unknown keys', () => {
    expect(resolveOrganizerAnnualIdentity({ issueNo: 1, issueYear: 2026 })).toMatchObject({ status: 'resolved', issueKey: '2026-1' });
    expect(resolveOrganizerAnnualIdentity({ issueNo: 1, issueKey: '2027-1' })).toMatchObject({ status: 'resolved', issueYear: 2027, issueKey: '2027-1' });
    for (const input of [
      { issueNo: 1 }, { issueNo: 1, issueEpoch: 3 }, { issueNo: 1, issueKey: '' },
      { issueNo: 1, issueKey: '1', issueYear: 2026 },
      { issueNo: 1, issueKey: '2026-1', issueYear: 2027 },
      { issueNo: 1, issueKey: '2026-2' }, { issueNo: 0, issueYear: 2026 },
      { issueNo: 1, issueYear: 0 }, { issueNo: 1, issueYear: 2026, issueEpoch: -1 },
    ]) expect(resolveOrganizerAnnualIdentity(input).status).toBe('pending_review');
    expect(resolveOrganizerAnnualIdentity({ issueNo: 1, issueKey: 'legacy:1' })).toMatchObject({ observedKey: 'legacy:1' });
  });

  it('does not project the 2026 reference into 2027 or use conflicting verified rows', () => {
    expect(projectLotteryManagerZodiac(2026).rows[0].zodiac).toBe('马');
    expect(projectLotteryManagerZodiac(2027)).toMatchObject({ confirmed: false });
    const a = rule('生肖', 1, '马');
    const b = rule('生肖', 1, '羊');
    expect(buildNumberAttributeRows([a], 2027)[0].statuses.生肖).toBe('pending_review');
    expect(buildNumberAttributeRows([{ ...a, sourceReference: ' ' }], 2026)[0].statuses.生肖).toBe('pending_review');
    for (const entries of [[a, b], [b, a]]) {
      expect(buildNumberAttributeRows(entries, 2026)[0]).toMatchObject({ values: { 生肖: '待核验' }, statuses: { 生肖: 'pending_review' } });
    }
    expect(canonicalGameplayName('constructor')).toBe('constructor');
  });

  it('requires matching source, issue and date for scoped definitions', () => {
    const entry = rule('五行', 1, '金', {
      kind: 'source_custom', sourceKey: 'source-a', effectiveIssueFrom: 1, effectiveIssueTo: 10,
      effectiveDateFrom: '2026-01-01', effectiveDateTo: '2026-01-31',
    });
    const context = { sourceKey: 'source-a', issueNo: 10, effectiveDate: '2026-01-31' };
    expect(buildNumberAttributeRows([entry], 2026, context)[0].values.五行).toBe('金');
    for (const other of [
      {}, { ...context, sourceKey: 'source-b' }, { ...context, issueNo: 11 },
      { ...context, effectiveDate: '2026-02-01' }, { ...context, effectiveDate: '2026-02-30' },
    ]) expect(buildNumberAttributeRows([entry], 2026, other)[0].statuses.五行).toBe('pending_review');
  });

  it('requires complete verified mappings and every requested value', () => {
    const five = recognizeOrganizerRuleShape('五行', '金、木');
    const entries = Array.from({ length: 49 }, (_, i) => rule('五行', i + 1, i === 0 ? '金' : '木'));
    expect(resolveOrganizerRuleShape(five, buildNumberAttributeRows(entries.slice(1), 2026)).status).toBe('pending_review');
    expect(resolveOrganizerRuleShape(five, buildNumberAttributeRows(entries, 2026)).numbers).toHaveLength(49);
    const missing = recognizeOrganizerRuleShape('五行', '金、火');
    expect(resolveOrganizerRuleShape(missing, buildNumberAttributeRows(entries, 2026)).status).toBe('pending_review');
    expect(resolveOrganizerRuleShape(recognizeOrganizerRuleShape('合数', '3合、99合')).status).toBe('invalid');
  });

  it('does not convert retired plays even when legacy mappings claim to be verified', () => {
    const entries: RuleCatalogEntry[] = [];
    for (const row of projectLotteryManagerZodiac(2026).rows) {
      entries.push(rule('生肖', row.number, row.zodiac));
      entries.push(rule('前后肖', row.number, row.number % 2 ? '前肖' : '后肖', { sourceKey: 'a', kind: 'source_custom' }));
      entries.push(rule('号码段', row.number, row.number <= 9 ? '第一段' : '第二段', { sourceKey: 'a', kind: 'source_custom' }));
    }
    const rows = buildNumberAttributeRows(entries, 2026, { sourceKey: 'a' });
    expect(resolveOrganizerRuleShape(recognizeOrganizerRuleShape('一肖', '马'), rows).numbers).toEqual([1, 13, 25, 37, 49]);
    expect(rows[0].values).not.toHaveProperty('前后肖');
    expect(rows[0].values).not.toHaveProperty('号码段');
    // Even a caller supplying old verified columns cannot enable these conversions.
    const legacyRows = rows.map(row => ({ ...row,
      values: { ...row.values, 前后肖: '前肖', 号码段: '第一段', 生肖号码组合: '马+07' },
      statuses: { ...row.statuses, 前后肖: 'verified' as const, 号码段: 'verified' as const, 生肖号码组合: 'verified' as const },
    }));
    for (const [label, value] of [['前肖', '马'], ['后肖', '马'], ['号码段', '第一段'], ['生肖号码组合', '马+07']]) {
      expect(resolveOrganizerRuleShape(recognizeOrganizerRuleShape(label, value), legacyRows))
        .toMatchObject({ status: 'pending_review', numbers: [] });
    }
    expect(recognizeOrganizerRuleShape('五行', '金', '生肖号码资料').gameplay).toBe('五行');
    expect(recognizeOrganizerRuleShape('前后肖', '马').subPlay).toBe('前后肖');
  });
});
