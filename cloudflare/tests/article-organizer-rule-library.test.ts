import { describe, expect, it } from 'vitest';
import { classifyOrganizerPrediction, normalizeOrganizerTitle } from '../src/article-organizer';
import { buildDefaultRuleCatalog, buildNumberAttributeRows, canonicalGameplayName, RULE_LIBRARY_CATEGORIES, resolveFixedAttribute, projectLotteryManagerZodiac, lotteryManagerBaselineAttributes, LOTTERY_MANAGER_2026_REFERENCE, type RuleCatalogEntry } from '../src/article-organizer-rule-library';
import { recognizeOrganizerRuleEvidence, recognizeOrganizerRuleShape, resolveOrganizerRuleShape, resolveOrganizerSizeParityValues, summarizeRuleImpact } from '../src/article-organizer-rule-recognition';

describe('article organizer unified rule library', () => {
  it('declares the complete rule catalog without treating pending mappings as active', () => {
    expect(RULE_LIBRARY_CATEGORIES.length).toBe(15);
    const defaults = buildDefaultRuleCatalog();
    expect(defaults).toHaveLength(15);
    for (const retired of ['前后肖', '号码段', '生肖号码组合']) {
      expect(defaults.some(row => row.categoryKey === retired)).toBe(false);
    }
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

  it('derives current prediction numbers from complete verified 2026 attribute rows', () => {
    const reference = lotteryManagerBaselineAttributes(2026);
    const categories = ['生肖', '波色', '大小'] as const;
    const entries: RuleCatalogEntry[] = reference.flatMap((row) => categories.map((category) => ({
      ruleKey: `fixture.${category}.${row.number}`, categoryKey: category, name: row.values[category],
      kind: category === '生肖' ? 'annual' : 'source_custom', verificationStatus: 'verified',
      isEnabled: true, version: '2026-v1', sourceReference: 'isolated reference fixture',
      notes: '', effectiveYear: 2026, number: row.number,
    })));
    const rows = buildNumberAttributeRows(entries, 2026);
    expect(classifyOrganizerPrediction('马', '一肖', '资料标题', [], rows).numbers)
      .toEqual(reference.filter((row) => row.values.生肖 === '马').map((row) => row.number));
    expect(classifyOrganizerPrediction('红波', '两波中特', '资料标题', [], rows).numbers)
      .toEqual(reference.filter((row) => row.values.波色 === '红波').map((row) => row.number));
    expect(classifyOrganizerPrediction('小', '小', '资料标题', [], rows).numbers)
      .toEqual(reference.filter((row) => row.values.大小 === '小').map((row) => row.number));
    expect(classifyOrganizerPrediction('马', '一肖', '资料标题', [], buildNumberAttributeRows(entries.slice(3), 2026)).numbers).toEqual([]);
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
    expect(canonicalGameplayName('前肖')).toBe('前后肖');
    expect(canonicalGameplayName('生肖组合')).toBe('生肖号码组合');
    expect(canonicalGameplayName('半单双')).toBe('大小单双');
    expect(canonicalGameplayName('杀三尾')).toBe('尾数');
    expect(canonicalGameplayName('三行中特')).toBe('五行');
    expect(canonicalGameplayName('五不中')).toBe('号码');
  });

  it('recognizes fixed 合数单双 values without treating them as unknown gameplay', () => {
    const fixedCatalog = buildDefaultRuleCatalog().filter(entry => entry.kind === 'fixed');
    const rows = buildNumberAttributeRows([], 2026, { fixedCatalog });
    const result = classifyOrganizerPrediction('合单', '精选合数', '361期合数单双', [], rows);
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
    expect(result.reason).toContain('号码转换待确认');
  });

  it('projects the reference zodiac cycle without confirming 2027', () => {
    const baseline = projectLotteryManagerZodiac(2026);
    expect(baseline.confirmed).toBe(true);
    expect(baseline.rows).toHaveLength(49);
    expect(baseline.rows[0].zodiac).toBe('马');
    expect(baseline.rows[48].zodiac).toBe('马');
    const candidate = projectLotteryManagerZodiac(2027);
    expect(candidate.confirmed).toBe(false);
    expect(candidate.rows[0].zodiac).toBe('待核验');
    expect(lotteryManagerBaselineAttributes(2027)[0].values.生肖).toBe('待核验');
    expect(lotteryManagerBaselineAttributes(2027)[0].statuses.生肖).toBe('pending_review');
  });

  it('keeps changing prediction values out of the stable rule key', () => {
    const first = recognizeOrganizerRuleShape('尾数', '3尾', '某资料 第361期');
    const second = recognizeOrganizerRuleShape('尾数', '8尾', '某资料 第362期');
    expect(first).toMatchObject({ gameplay: '尾数', subPlay: '尾数', direction: '正选', status: 'recognized' });
    expect(second.stableKey).toBe(first.stableKey);
    expect(first.values).toEqual(['3尾']);
    expect(second.values).toEqual(['8尾']);
  });

  it('recognizes retired shapes without converting them and keeps unverified annual values pending', () => {
    const excludedTail = recognizeOrganizerRuleShape('杀一尾', '狗', '某资料');
    const segment = recognizeOrganizerRuleShape('必杀特段', '01至09段', '某资料');
    const fiveElements = recognizeOrganizerRuleShape('五行', '金、木', '某资料');
    const combination = recognizeOrganizerRuleShape('生肖号码组合', '鼠+07', '某资料');
    expect(excludedTail).toMatchObject({ gameplay: '尾数', subPlay: '一尾', direction: '排除', status: 'pending_review' });
    expect(resolveOrganizerRuleShape(excludedTail).status).toBe('pending_review');
    expect(segment).toMatchObject({ gameplay: '号码段', subPlay: '号码段', direction: '排除', status: 'recognized' });
    expect(fiveElements).toMatchObject({ gameplay: '五行', subPlay: '五行', status: 'pending_review' });
    expect(combination).toMatchObject({ gameplay: '生肖号码组合', subPlay: '生肖号码组合', status: 'recognized' });
    expect(resolveOrganizerRuleShape(segment)).toMatchObject({ numbers: [], status: 'pending_review' });
    expect(resolveOrganizerRuleShape(combination)).toMatchObject({ numbers: [], status: 'pending_review' });
    expect(segment.stableKey).not.toContain('01');
    expect(combination.stableKey).not.toContain('鼠');
  });

  it('resolves fixed attributes and refuses unresolved mappings', () => {
    const fixed = recognizeOrganizerRuleShape('合数', '3合', '某资料');
    const fixedResolution = resolveOrganizerRuleShape(fixed);
    expect(fixedResolution.status).toBe('resolved');
    expect(fixedResolution.numbers).toEqual([3, 12, 21, 30]);
    const pending = recognizeOrganizerRuleShape('前肖', '鼠', '某资料');
    expect(resolveOrganizerRuleShape(pending).status).toBe('pending_review');
  });

  it('limits rule changes to matching stable shapes and reports pending shapes', () => {
    const shapes = [
      recognizeOrganizerRuleShape('前肖', '鼠', 'A'),
      recognizeOrganizerRuleShape('五行', '金', 'B'),
      recognizeOrganizerRuleShape('平码', '01、02', 'C'),
    ];
    const impact = summarizeRuleImpact({ ruleKey: 'builtin.五行', categoryKey: '五行' }, shapes);
    expect(impact).toMatchObject({ ruleKey: 'builtin.五行', categoryKey: '五行' });
    expect(impact.pendingStableKeys).toEqual(['五行|五行|正选']);
    expect(impact.affectedStableKeys).toEqual([]);
  });

  it('does not apply pending title aliases to stable title grouping', () => {
    const pending = { ruleType: 'title_alias' as const, pattern: '旧名称', replacement: '新名称', verificationStatus: 'pending_review' as const };
    const verified = { ...pending, verificationStatus: 'verified' as const };
    expect(normalizeOrganizerTitle('旧名称 第356期', [pending])).toContain('旧名称');
    expect(normalizeOrganizerTitle('第356期：旧名称', [verified])).toBe('新名称');
  });

  it('pins the reference provenance and the 2026 boundary values', () => {
    expect(LOTTERY_MANAGER_2026_REFERENCE).toMatchObject({
      year: 2026,
      engineSha256: '2D943FB47FA3981C66C9B335E52D241C81813D2CCA9BC2A89BFF95EDEDB6B2B1',
      fixtureSha256: '567CDBF8335E9AACEBCFE399D472AB113776F50281288E49F9719465A605D3BC',
    });
    const rows = lotteryManagerBaselineAttributes(2026);
    expect(rows[0].values).toMatchObject({ 生肖: '马', 家禽野兽: '家禽', 波色: '红波', 大小: '小', 半半波: '红小单' });
    expect(rows[23].values).toMatchObject({ 生肖: '羊', 波色: '红波', 大小: '小', 半半波: '红小双' });
    expect(rows[24].values).toMatchObject({ 生肖: '马', 波色: '蓝波', 大小: '大', 大小单双: '大单' });
    expect(rows[48].values).toMatchObject({ 生肖: '马', 波色: '绿波', 合数: '13', 半波: '绿单' });
    for (const year of [1900, 2025, 2027, 2200]) {
      expect(projectLotteryManagerZodiac(year).confirmed).toBe(false);
      expect(lotteryManagerBaselineAttributes(year).every((row) => row.statuses.生肖 === 'pending_review')).toBe(true);
    }
    expect(() => projectLotteryManagerZodiac(2026.5)).toThrow(RangeError);
  });

  it('requires provenance, the exact year and applicable issue/date bounds', () => {
    const entry: RuleCatalogEntry = {
      ruleKey: 'fixture', categoryKey: '生肖', name: '马', kind: 'annual', verificationStatus: 'verified',
      isEnabled: true, version: 'v1', sourceReference: 'test fixture', notes: '', effectiveYear: 2026, number: 1,
      effectiveIssueFrom: 10, effectiveIssueTo: 20, effectiveDateFrom: '2026-01-10', effectiveDateTo: '2026-02-10',
    };
    const row = (year?: number, issue?: number, date?: string) => buildNumberAttributeRows([entry], year, { issue, date })[0];
    expect(row(2026).statuses.生肖).toBe('pending_review');
    expect(row(2026, 10, '2026-01-10').values.生肖).toBe('马');
    expect(row(2026, 20, '2026-02-10').statuses.生肖).toBe('verified');
    expect(row(2026, 21, '2026-02-10').statuses.生肖).toBe('pending_review');
    expect(row(2026, 10, '2026-02-30').statuses.生肖).toBe('pending_review');
    expect(row(2027, 10, '2026-01-10').statuses.生肖).toBe('pending_review');
    expect(buildNumberAttributeRows([{ ...entry, sourceReference: '' }], 2026, { issue: 10, date: '2026-01-10' })[0].statuses.生肖).toBe('pending_review');
  });

  it('does not select conflicting or unscoped fallback values by row order', () => {
    const entry: RuleCatalogEntry = {
      ruleKey: 'fixture', categoryKey: '生肖', name: '马', kind: 'annual', verificationStatus: 'verified',
      isEnabled: true, version: 'v1', sourceReference: 'test fixture', notes: '', effectiveYear: 2026, number: 1,
    };
    const conflict = { ...entry, name: '蛇' };
    const scoped = { ...conflict, effectiveIssueFrom: 10 };
    for (const entries of [[entry, conflict], [conflict, entry], [entry, scoped], [scoped, entry]]) {
      expect(buildNumberAttributeRows(entries, 2026)[0].statuses.生肖).toBe('pending_review');
    }
    expect(buildNumberAttributeRows([entry, scoped], 2026, { issue: 9 })[0].values.生肖).toBe('马');
    expect(buildNumberAttributeRows([entry, scoped], 2026, { issue: 10 })[0].statuses.生肖).toBe('pending_review');
  });

  it('recognizes compound picks without joining unrelated title and label text', () => {
    expect(recognizeOrganizerRuleShape('两波中特', '紅波單、藍雙', '生肖号码段')).toMatchObject({ gameplay: '半波', status: 'pending_review' });
    expect(recognizeOrganizerRuleShape('精选', '红小单、蓝大双', '资料')).toMatchObject({ gameplay: '半半波' });
    expect(recognizeOrganizerRuleShape('精选', '大单、小双', '资料')).toMatchObject({ gameplay: '大小单双' });
    expect(recognizeOrganizerRuleShape('三行中特', '金木火', '资料')).toMatchObject({ gameplay: '五行', values: ['金', '木', '火'] });
    expect(recognizeOrganizerRuleShape('平特肖', '鼠牛', '号码段资料')).toMatchObject({ gameplay: '生肖', values: ['鼠', '牛'] });
    expect(recognizeOrganizerRuleShape('混合属性', '春夏', '资料')).toMatchObject({ gameplay: '待识别', direction: '待核', status: 'unknown' });
    expect(recognizeOrganizerRuleShape('前后肖', '马', '资料')).toMatchObject({ gameplay: '前后肖', subPlay: '前后肖' });
  });

  it('resolves fixed head/tail parity and rejects invalid values', () => {
    const head = recognizeOrganizerRuleShape('头数单双', '2头单', '资料');
    expect(resolveOrganizerRuleShape(head)).toEqual({ numbers: [21, 23, 25, 27, 29], status: 'resolved' });
    const tail = recognizeOrganizerRuleShape('尾数', '3尾双', '资料');
    expect(resolveOrganizerRuleShape(tail).status).toBe('invalid');
    expect(resolveOrganizerRuleShape(recognizeOrganizerRuleShape('合数单双', '合单', '资料')).numbers).toContain(10);
    expect(resolveOrganizerRuleShape(recognizeOrganizerRuleShape('尾数', '3尾、12尾', '资料')).status).toBe('invalid');
    expect(resolveOrganizerRuleShape(recognizeOrganizerRuleShape('号码', '01.18.49', '资料')).numbers).toEqual([1, 18, 49]);
  });

  it('requires all requested source values and uses only explicitly verified groups', () => {
    const rows = lotteryManagerBaselineAttributes(2026);
    const wave = recognizeOrganizerRuleShape('半波', '红波单、蓝双', '资料');
    expect(resolveOrganizerRuleShape(wave, rows).numbers).toEqual(rows.filter((row) => ['红单', '蓝双'].includes(row.values.半波)).map((row) => row.number));
    const missing = recognizeOrganizerRuleShape('波色', '红波、紫波', '资料');
    expect(resolveOrganizerRuleShape(missing, rows)).toMatchObject({ numbers: [], status: 'pending_review' });
  });

  it('never converts retired categories even when supplied with verified-looking rows', () => {
    const rows = lotteryManagerBaselineAttributes(2026).map(row => ({
      ...row,
      values: { ...row.values, 前后肖: '前肖', 号码段: '第一段', 生肖号码组合: '鼠+07' },
      statuses: { ...row.statuses, 前后肖: 'verified' as const, 号码段: 'verified' as const, 生肖号码组合: 'verified' as const },
    }));
    for (const [label, pick] of [['前肖', '马、蛇'], ['必杀特段', '01至09段'], ['生肖号码组合', '鼠+07']]) {
      const shape = recognizeOrganizerRuleShape(label, pick, '资料');
      expect(resolveOrganizerRuleShape(shape, rows)).toMatchObject({ numbers: [], status: 'pending_review' });
    }
  });

  it('ignores SEO title terms when determining the body gameplay and direction', () => {
    const seo = '攻特料/六合心经/平码生肖点将/挂牌绝杀/黄大仙心水救世';
    const shape = recognizeOrganizerRuleShape('特码出肖令', '马', seo);
    expect(shape).toMatchObject({ gameplay: '生肖', subPlay: '生肖', direction: '正选' });
    expect(recognizeOrganizerRuleShape('特码尾数令', '3尾', seo)).toMatchObject({ gameplay: '尾数', direction: '正选' });
    expect(recognizeOrganizerRuleShape('', '', seo)).toMatchObject({ gameplay: '待识别', direction: '待核' });
    const opaque = recognizeOrganizerRuleEvidence('葡京三码区 / 葡京密码公式 / 平码奉送 / 六合心经', '01；02；03；04', seo);
    expect(opaque).toHaveLength(1);
    expect(opaque[0].shape).toMatchObject({ direction: '待核', status: 'pending_review' });
    expect(resolveOrganizerRuleShape(opaque[0].shape).status).toBe('pending_review');
  });

  it('pairs independent body labels and predictions without merging their directions', () => {
    const evidence = recognizeOrganizerRuleEvidence(
      '特码杀肖令 / 特码出肖令 / 五不中 / 特必出生肖',
      '马；牛鼠龙猪狗；蛇 虎 牛 兔 羊（？）；兔 虎 狗 羊 蛇 猪 牛',
      '攻特料/六合心经/挂牌绝杀',
    );
    expect(evidence).toHaveLength(4);
    expect(evidence.map((item) => item.shape.direction)).toEqual(['排除', '正选', '不中', '正选']);
    expect(evidence.map((item) => item.shape.gameplay)).toEqual(['生肖', '生肖', '生肖', '生肖']);
    expect(evidence[1].shape.values).toEqual(['牛', '鼠', '龙', '猪', '狗']);
    expect(evidence[2].shape.status).toBe('pending_review');
    expect(resolveOrganizerRuleShape(evidence[2].shape, lotteryManagerBaselineAttributes(2026)).status).toBe('pending_review');
    expect(evidence[3].shape.values).toEqual(['兔', '虎', '狗', '羊', '蛇', '猪', '牛']);
  });

  it('keeps mixed tail and number labels separate and refuses unmatched boundaries', () => {
    const evidence = recognizeOrganizerRuleEvidence('特码尾数令 / 特中码令', '3尾；01、18', '挂牌绝杀');
    expect(evidence.map((item) => item.shape.gameplay)).toEqual(['尾数', '号码']);
    expect(evidence.map((item) => item.shape.direction)).toEqual(['正选', '正选']);
    expect(resolveOrganizerRuleShape(evidence[0].shape).numbers).toEqual([3, 13, 23, 33, 43]);
    expect(resolveOrganizerRuleShape(evidence[1].shape).numbers).toEqual([1, 18]);
    const unmatched = recognizeOrganizerRuleEvidence('特码杀肖令 / 特码出肖令', '马；牛；鼠');
    expect(unmatched).toHaveLength(1);
    expect(unmatched[0].shape.direction).toBe('待核');
    expect(resolveOrganizerRuleShape(unmatched[0].shape).status).toBe('pending_review');
  });
});

describe('verified size and parity combinations', () => {
  it('matches each number against its own size and parity', () => {
    const rows = lotteryManagerBaselineAttributes(2026).map((row) => ({
      ...row, statuses: { ...row.statuses, 大小单双: 'pending_review' as const },
    }));
    const result = resolveOrganizerSizeParityValues(['大单', '小单', '小双'], rows);
    expect(result.status).toBe('resolved');
    expect(result.numbers).toEqual(Array.from({ length: 49 }, (_, i) => i + 1)
      .filter((n) => n <= 24 || n % 2 === 1));
    expect(result.numbers).not.toContain(26);
    expect(resolveOrganizerRuleShape(recognizeOrganizerRuleShape('三个半单双', '大单、小单、小双'), rows)).toEqual(result);
  });

  it('keeps incomplete or conflicting mappings pending', () => {
    const rows = lotteryManagerBaselineAttributes(2026);
    expect(resolveOrganizerSizeParityValues(['大单'], rows.slice(1)).status).toBe('pending_review');
    const conflicting = rows.map((row) => row.number === 26
      ? { ...row, values: { ...row.values, 大小单双: '小双' } } : row);
    expect(resolveOrganizerSizeParityValues(['小双'], conflicting)).toMatchObject({ status: 'pending_review', numbers: [] });
    expect(resolveOrganizerSizeParityValues(['大单', '未知'], rows).status).toBe('invalid');
  });
});
