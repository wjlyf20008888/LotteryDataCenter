/**
 * Shared article-organizer rule catalog.
 *
 * The catalog deliberately separates mathematically fixed attributes from
 * yearly/source-defined mappings.  A pending mapping is never used to turn a
 * prediction into verified numbers; it is exposed as "待核验" instead.
 */

export type RuleCatalogKind = 'fixed' | 'annual' | 'source_custom';
export type RuleCatalogStatus = 'pending_review' | 'verified' | 'disabled';

export interface RuleCatalogCategory {
  key: string;
  label: string;
  description: string;
}

export const RULE_LIBRARY_CATEGORIES: readonly RuleCatalogCategory[] = [
  { key: '生肖', label: '生肖及年份映射', description: '生肖与年份、号码的映射关系' },
  { key: '波色', label: '波色', description: '红波、蓝波、绿波及其号码映射' },
  { key: '单双', label: '号码单双', description: '号码奇偶属性' },
  { key: '大小', label: '号码大小', description: '号码大小属性及边界' },
  { key: '家禽野兽', label: '家禽野兽', description: '生肖的家禽、野兽分组' },
  { key: '头数', label: '头数', description: '号码十位头数及相关玩法' },
  { key: '尾数', label: '尾数', description: '号码个位尾数及相关玩法' },
  { key: '合数', label: '合数', description: '号码各位数字求和' },
  { key: '合数单双', label: '合数单双', description: '合数的奇偶属性' },
  { key: '半波', label: '半波', description: '半波及半波组合' },
  { key: '半半波', label: '半半波', description: '半半波细分属性' },
  { key: '波色大小', label: '波色大小', description: '波色与大小组合属性' },
  { key: '大小单双', label: '大小单双', description: '大小与单双组合属性' },
  { key: '前后肖', label: '前肖后肖', description: '前肖、后肖及来源自定义边界' },
  { key: '号码段', label: '号码段', description: '来源定义的号码分段' },
  { key: '五行', label: '年度五行', description: '按年份生效的五行映射' },
  { key: '生肖号码组合', label: '生肖与号码组合', description: '生肖和号码组合玩法' },
  { key: '其他', label: '其他已识别玩法', description: '无法归入基础类别的已识别玩法' },
] as const;

export const NUMBER_ATTRIBUTE_COLUMNS = [
  '生肖', '波色', '单双', '大小', '家禽野兽', '头数', '尾数', '合数', '合数单双',
  '半波', '半半波', '波色大小', '大小单双', '前后肖', '号码段', '五行',
] as const;

export interface RuleCatalogEntry {
  id?: number;
  ruleKey: string;
  categoryKey: string;
  name: string;
  kind: RuleCatalogKind;
  verificationStatus: RuleCatalogStatus;
  isEnabled: boolean;
  version: string;
  sourceReference: string;
  notes: string;
  effectiveYear?: number;
  effectiveIssueFrom?: number;
  effectiveIssueTo?: number;
  effectiveDateFrom?: string;
  effectiveDateTo?: string;
  number?: number;
  usedSeriesCount?: number;
}

export interface NumberAttributeRow {
  number: number;
  values: Record<string, string>;
  statuses: Record<string, RuleCatalogStatus>;
}

/** Normalize rule labels while preserving separators that carry value boundaries. */
export function normalizeRuleText(value: string): string {
  return value.normalize('NFKC')
    .replace(/[碼玛瑪]/g, '码')
    .replace(/殺/g, '杀')
    .replace(/俏/g, '肖')
    .replace(/頭/g, '头')
    .replace(/單/g, '单')
    .replace(/雙/g, '双')
    .replace(/[龍馬雞豬]/g, (char) => '龙马鸡猪'['龍馬雞豬'.indexOf(char)] ?? char)
    .replace(/\s+/g, '')
    .trim();
}

/** LotteryManager NumberAttributeEngine projection. Only the 2026 baseline
 * is confirmed by that project. Dates and issue boundaries require source review. */
export function projectLotteryManagerZodiac(year: number): {
  confirmed: boolean; rows: Array<{ number: number; zodiac: string; animalKind: string }>;
} {
  if (!Number.isInteger(year) || year < 1900 || year > 2200) throw new RangeError('年份超出范围');
  if (year !== 2026) {
    return {
      confirmed: false,
      rows: Array.from({ length: 49 }, (_, i) => ({ number: i + 1, zodiac: '待核验', animalKind: '待核验' })),
    };
  }
  const cycle = [...'鼠牛虎兔龙蛇马羊猴鸡狗猪'];
  const domestic = new Set([...'牛马羊鸡狗猪']);
  const mod = (n: number) => ((n % 12) + 12) % 12;
  return {
    confirmed: year === 2026,
    rows: Array.from({ length: 49 }, (_, i) => {
      const zodiac = cycle[mod(6 + year - 2026 - i)];
      return { number: i + 1, zodiac, animalKind: domestic.has(zodiac) ? '家禽' : '野兽' };
    }),
  };
}

/** Read-only reference projection for comparison and integration. No database writes. */
export function lotteryManagerBaselineAttributes(year: number): NumberAttributeRow[] {
  const zodiac = projectLotteryManagerZodiac(year);
  if (!zodiac.confirmed) return buildNumberAttributeRows([], year);
  const red = new Set([1, 2, 7, 8, 12, 13, 18, 19, 23, 24, 29, 30, 34, 35, 40, 45, 46]);
  const blue = new Set([3, 4, 9, 10, 14, 15, 20, 25, 26, 31, 36, 37, 41, 42, 47, 48]);
  return zodiac.rows.map(({ number, zodiac: animal, animalKind }) => {
    const wave = red.has(number) ? '红' : blue.has(number) ? '蓝' : '绿';
    const size = number <= 24 ? '小' : '大';
    const parity = number % 2 ? '单' : '双';
    const values: Record<string, string> = {
      生肖: animal, 家禽野兽: animalKind, 波色: `${wave}波`, 大小: size, 单双: parity,
      头数: String(Math.floor(number / 10)), 尾数: String(number % 10),
      合数: String(Math.floor(number / 10) + number % 10),
      合数单双: resolveFixedAttribute('合数单双', number)!, 半波: wave + parity,
      波色大小: wave + size, 半半波: wave + size + parity, 大小单双: size + parity,
    };
    const statuses = Object.fromEntries(Object.keys(values).map(key => [key, zodiac.confirmed ? 'verified' : 'pending_review'])) as Record<string, RuleCatalogStatus>;
    return { number, values, statuses };
  });
}

/**
 * Resolve an article value only from an enabled, verified rule row.  An empty
 * result is different from an unresolved result: callers must keep unresolved
 * values in the pending-review state instead of falling back to hidden maps.
 */
export function numbersForVerifiedAttribute(rows: readonly NumberAttributeRow[], category: string, value: string): number[] | undefined {
  const matches = rows
    .filter((row) => row.statuses[category] === 'verified' && row.values[category] === value)
    .map((row) => row.number)
    .filter((number) => Number.isInteger(number) && number >= 1 && number <= 49);
  return matches.length ? [...new Set(matches)].sort((a, b) => a - b) : undefined;
}

export function hasVerifiedAttribute(rows: readonly NumberAttributeRow[], category: string): boolean {
  return rows.some((row) => row.statuses[category] === 'verified');
}

export function isVerifiedRule(rule: { verificationStatus?: string; isEnabled?: boolean }): boolean {
  return rule.isEnabled !== false && rule.verificationStatus === 'verified';
}

/**
 * These are arithmetic transformations of an integer in the 01–49 range.
 * They do not depend on a calendar year or a source's local definition.
 */
export function resolveFixedAttribute(column: string, number: number): string | undefined {
  if (column === '单双') return number % 2 === 0 ? '双' : '单';
  if (column === '头数') return String(Math.floor(number / 10));
  if (column === '尾数') return String(number % 10);
  if (column === '合数') return String(Math.floor(number / 10) + (number % 10));
  if (column === '合数单双') {
    const sum = Math.floor(number / 10) + (number % 10);
    return sum % 2 === 0 ? '双' : '单';
  }
  return undefined;
}

function valueLookup(entries: readonly RuleCatalogEntry[]): Map<string, RuleCatalogEntry> {
  const map = new Map<string, RuleCatalogEntry>();
  for (const entry of entries) {
    if (!entry.isEnabled || entry.effectiveYear == null) continue;
    if (entry.number != null) map.set(`${entry.categoryKey}|${entry.effectiveYear}|${entry.number}`, entry);
  }
  return map;
}

/** Build the 01–49 table without inventing annual or source-specific values. */
export function buildNumberAttributeRows(entries: readonly RuleCatalogEntry[] = [], year?: number): NumberAttributeRow[] {
  const lookup = valueLookup(entries);
  return Array.from({ length: 49 }, (_, index) => {
    const number = index + 1;
    const values: Record<string, string> = {};
    const statuses: Record<string, RuleCatalogStatus> = {};
    for (const column of NUMBER_ATTRIBUTE_COLUMNS) {
      const fixed = resolveFixedAttribute(column, number);
      if (fixed !== undefined) {
        values[column] = fixed;
        statuses[column] = 'verified';
        continue;
      }
      const entry = year == null ? undefined : lookup.get(`${column}|${year}|${number}`);
      values[column] = entry?.verificationStatus === 'verified' ? entry.name : '待核验';
      statuses[column] = entry?.verificationStatus === 'verified' ? 'verified' : 'pending_review';
    }
    return { number, values, statuses };
  });
}

export function buildDefaultRuleCatalog(): RuleCatalogEntry[] {
  const rows: RuleCatalogEntry[] = [];
  for (const category of RULE_LIBRARY_CATEGORIES) {
    const fixed = ['单双', '头数', '尾数', '合数', '合数单双'].includes(category.key);
    rows.push({
      ruleKey: `builtin.${category.key}`,
      categoryKey: category.key,
      name: category.label,
      kind: fixed ? 'fixed' : category.key === '生肖' || category.key === '五行' ? 'annual' : 'source_custom',
      verificationStatus: fixed ? 'verified' : 'pending_review',
      isEnabled: fixed,
      version: 'v1',
      sourceReference: fixed ? '01–49 算术属性公式' : '尚未录入经过核验的规则来源',
      notes: fixed ? '由号码本身计算，不依赖年份或来源。' : '未有可靠映射前不得用于派生号码。',
    });
  }
  return rows;
}

export function canonicalGameplayName(gameplay: string): string {
  const value = normalizeRuleText(gameplay).replace(/[·・]/g, '');
  const aliases: Record<string, string> = {
    '平特肖': '生肖', '平肖': '生肖', '正肖': '生肖', '一肖': '生肖', '杀肖': '生肖', '杀一肖': '生肖', '生肖加码': '生肖',
    '平特尾': '尾数', '平尾': '尾数', '正尾': '尾数', '特尾': '尾数', '一尾': '尾数', '杀尾': '尾数', '杀一尾': '尾数',
    '杀头数': '头数', '头数单双': '头数',
    '杀码': '号码', '号码直列': '号码', '平码直列': '号码', '平码组合': '号码', '不中': '号码',
    '号段': '号码段', '特段': '号码段', '号码分段': '号码段', '杀号码段': '号码段',
    '杀合数': '合数', '杀单双': '单双', '杀大小': '大小',
    '杀码波色': '波色', '单波': '波色', '双波': '波色', '杀五行': '五行', '五行组合': '五行', '五行单双': '五行',
    '杀前后肖': '前后肖', '前肖': '前后肖', '后肖': '前后肖',
    '杀家禽野兽': '家禽野兽', '生肖组合': '生肖号码组合', '生肖号码': '生肖号码组合', '肖码组合': '生肖号码组合',
    '大小单双': '大小单双', '半单双': '大小单双',
  };
  return aliases[value] ?? value;
}

