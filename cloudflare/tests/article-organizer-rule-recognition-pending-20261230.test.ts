import { describe, expect, it } from 'vitest';
import { buildNumberAttributeRows, type RuleCatalogEntry } from '../src/article-organizer-rule-library';
import { recognizeOrganizerRuleShape, resolveOrganizerRuleShape } from '../src/article-organizer-rule-recognition';

// Examples from the local 2026-12-29 sample audit. No live data is required.
describe('pending-series recognition from local evidence', () => {
  it('keeps explicit zodiac-number pairs separate from zodiac and numbers', () => {
    const pair = recognizeOrganizerRuleShape('362期 曾氏两肖 :', '鼠狗+48,39,11,32,17,42,47,20');
    expect(pair).toMatchObject({
      gameplay: '生肖号码组合', subPlay: '生肖号码组合',
      values: ['鼠狗+48,39,11,32,17,42,47,20'],
    });
    expect(pair.stableKey).not.toBe(recognizeOrganizerRuleShape('两肖', '鼠狗').stableKey);
    expect(pair.stableKey).not.toBe(recognizeOrganizerRuleShape('号码', '48,39').stableKey);
    expect(resolveOrganizerRuleShape(pair)).toMatchObject({ status: 'pending_review', numbers: [] });
    for (const invalid of ['鼠狗+50', '鼠狗+01,01', '鼠鼠+01', '鼠狗+01或02']) {
      expect(recognizeOrganizerRuleShape('两肖', invalid).evidenceUncertain, invalid).toBe(true);
    }
  });

  it('checks declared counts independently on both sides of a pair', () => {
    expect(recognizeOrganizerRuleShape('二肖2码', '虎猴+01,02').evidenceUncertain).toBeUndefined();
    for (const label of ['三肖2码', '二肖3码']) {
      expect(recognizeOrganizerRuleShape(label, '虎猴+01,02'))
        .toMatchObject({ status: 'pending_review', evidenceUncertain: true });
    }
  });

  it('uses only explicitly supplied annual mappings and never rolls them forward', () => {
    const entries: RuleCatalogEntry[] = Array.from({ length: 49 }, (_, i) => ({
      ruleKey: `fixture.${i + 1}`, categoryKey: '五行', name: i === 0 ? '金' : '木',
      number: i + 1, kind: 'annual', verificationStatus: 'verified', isEnabled: true,
      version: 'test', sourceReference: 'isolated test fixture', notes: '', effectiveYear: 2026,
    }));
    const shape = recognizeOrganizerRuleShape('一行', '金');
    expect(resolveOrganizerRuleShape(shape, buildNumberAttributeRows(entries, 2026)))
      .toMatchObject({ status: 'resolved', numbers: [1] });
    expect(resolveOrganizerRuleShape(shape, buildNumberAttributeRows(entries, 2027)))
      .toMatchObject({ status: 'pending_review', numbers: [] });
  });
});
