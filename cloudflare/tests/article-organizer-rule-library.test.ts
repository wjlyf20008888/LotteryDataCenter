import { describe, expect, it } from 'vitest';
import { classifyOrganizerPrediction, normalizeOrganizerTitle } from '../src/article-organizer';
import { buildDefaultRuleCatalog, buildNumberAttributeRows, canonicalGameplayName, RULE_LIBRARY_CATEGORIES, resolveFixedAttribute, type RuleCatalogEntry } from '../src/article-organizer-rule-library';

describe('article organizer unified rule library', () => {
  it('declares the complete rule catalog without treating pending mappings as active', () => {
    expect(RULE_LIBRARY_CATEGORIES.length).toBe(18);
    const defaults = buildDefaultRuleCatalog();
    expect(defaults).toHaveLength(18);
    expect(defaults.find((row) => row.categoryKey === '单双')).toMatchObject({ verificationStatus: 'verified', isEnabled: true });
    expect(defaults.find((row) => row.categoryKey === '生肖')).toMatchObject({ verificationStatus: 'pending_review', isEnabled: false });
  });

  it('builds arithmetic attributes and leaves annual/source attributes pending', () => {
    const [first, last] = buildNumberAttributeRows([], 2026).filter((row) => row.number === 1 || row.number === 49);
    expect(first.values).toMatchObject({ 单双: '单', 头数: '0', 尾数: '1', 合数: '1', 合数单双: '单' });
    expect(first.statuses.单双).toBe('verified');
    expect(first.values.生肖).toBe('待核验');
    expect(first.statuses.生肖).toBe('pending_review');
    expect(last.values).toMatchObject({ 头数: '4', 尾数: '9' });
    expect(resolveFixedAttribute('尾数', 49)).toBe('9');
  });

  it('uses a verified annual value only when the rule library provides one', () => {
    const entry: RuleCatalogEntry = {
      ruleKey: 'value.zodiac.2026.1', categoryKey: '生肖', name: '马', kind: 'annual', verificationStatus: 'verified',
      isEnabled: true, version: '2026-v1', sourceReference: 'isolated verified fixture', notes: '', effectiveYear: 2026, number: 1,
    };
    const [row] = buildNumberAttributeRows([entry], 2026);
    expect(row.values.生肖).toBe('马');
    expect(row.statuses.生肖).toBe('verified');
  });

  it('derives current prediction numbers from the verified 2026 attribute rows', () => {
    const entries: RuleCatalogEntry[] = [
      { ruleKey: 'value.zodiac', categoryKey: '生肖', name: '马', kind: 'annual', verificationStatus: 'verified', isEnabled: true, version: '2026-v1', sourceReference: 'fixture', notes: '', effectiveYear: 2026, number: 1 },
      { ruleKey: 'value.wave', categoryKey: '波色', name: '红波', kind: 'source_custom', verificationStatus: 'verified', isEnabled: true, version: '2026-v1', sourceReference: 'fixture', notes: '', effectiveYear: 2026, number: 1 },
      { ruleKey: 'value.size', categoryKey: '大小', name: '小', kind: 'source_custom', verificationStatus: 'verified', isEnabled: true, version: '2026-v1', sourceReference: 'fixture', notes: '', effectiveYear: 2026, number: 1 },
    ];
    const rows = buildNumberAttributeRows(entries, 2026);
    expect(classifyOrganizerPrediction('马', '一肖', '资料标题', [], rows).numbers).toEqual([1]);
    expect(classifyOrganizerPrediction('红波', '两波中特', '资料标题', [], rows).numbers).toEqual([1]);
    expect(classifyOrganizerPrediction('小', '小', '资料标题', [], rows).numbers).toEqual([1]);
  });

  it('does not use the former modulo-12 zodiac or poultry fallback', () => {
    const zodiac = classifyOrganizerPrediction('鼠', '一肖', '资料标题');
    const poultry = classifyOrganizerPrediction('家禽', '家禽', '资料标题');
    expect(zodiac).toMatchObject({ gameplay: '生肖', direction: '正选', numbers: [] });
    expect(zodiac.reason).toContain('年度生肖映射');
    expect(poultry).toMatchObject({ gameplay: '家禽野兽', numbers: [] });
    expect(poultry.reason).toContain('年度生肖');
  });

  it('keeps direction separate from the canonical main gameplay', () => {
    const excluded = classifyOrganizerPrediction('01,02,03', '绝杀六码', '资料标题');
    expect(excluded).toMatchObject({ gameplay: '号码', direction: '排除' });
    expect(canonicalGameplayName('杀码')).toBe('号码');
    expect(canonicalGameplayName('杀号码段')).toBe('号码段');
  });

  it('recognizes fixed 合数单双 values without treating them as unknown gameplay', () => {
    const result = classifyOrganizerPrediction('合单', '精选合数', '361期合数单双');
    expect(result).toMatchObject({ gameplay: '合数单双', subPlay: '合单', direction: '正选' });
    expect(result.reason).toBeUndefined();
    expect(result.numbers).toEqual(expect.arrayContaining([1, 3, 5, 7, 9]));
    expect(result.numbers).not.toContain(2);
  });

  it('keeps Chinese-separated numeric predictions as individual numbers', () => {
    const result = classifyOrganizerPrediction('03、18、27', '平码三中三', '361期平码三中三');
    expect(result).toMatchObject({ gameplay: '号码', subPlay: '三中三', direction: '正选' });
    expect(result.numbers).toEqual([3, 18, 27]);
    expect(result.reason).toBeUndefined();
  });

  it('recognizes a range-valued number-segment prediction as pending, not unknown', () => {
    const result = classifyOrganizerPrediction('01至09段', '必杀特段', '361期必杀特段');
    expect(result).toMatchObject({ gameplay: '号码段', subPlay: '01至09段', direction: '排除', numbers: [] });
    expect(result.reason).toContain('号码段映射');
  });

  it('does not apply pending title aliases to stable title grouping', () => {
    const pending = { ruleType: 'title_alias' as const, pattern: '旧名称', replacement: '新名称', verificationStatus: 'pending_review' as const };
    const verified = { ...pending, verificationStatus: 'verified' as const };
    expect(normalizeOrganizerTitle('旧名称 第356期', [pending])).toContain('旧名称');
    expect(normalizeOrganizerTitle('第356期：旧名称', [verified])).toBe('新名称');
  });
});
