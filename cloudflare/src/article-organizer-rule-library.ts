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
  { key: '五行', label: '年度五行', description: '按年份生效的五行映射' },
  { key: '其他', label: '其他已识别玩法', description: '保留前后肖、号码段、生肖与号码组合等细分标签，不自动转换号码' },
] as const;

export const NUMBER_ATTRIBUTE_COLUMNS = [
  '生肖', '波色', '单双', '大小', '家禽野兽', '头数', '尾数', '合数', '合数单双',
  '半波', '半半波', '波色大小', '大小单双', '五行',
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
  /** Optional explicit source scope. A reference URL alone does not identify a source. */
  sourceKey?: string;
  number?: number;
  usedSeriesCount?: number;
}

export interface NumberAttributeRow {
  number: number;
  values: Record<string, string>;
  statuses: Record<string, RuleCatalogStatus>;
  /** Verified issue identity year used to build this table, when available. */
  ruleYear?: number;
}

/** The reference fixture covers 2026 only. Its year is not an issue/date boundary. */
export const LOTTERY_MANAGER_2026_REFERENCE = {
  project: 'LotteryManager V6.1',
  year: 2026,
  enginePath: 'src/LotteryManager.V6_1.Domain/NumberAttributes.cs',
  engineSha256: '2D943FB47FA3981C66C9B335E52D241C81813D2CCA9BC2A89BFF95EDEDB6B2B1',
  fixturePath: 'fixtures/attributes_2026.csv',
  fixtureSha256: '567CDBF8335E9AACEBCFE399D472AB113776F50281288E49F9719465A605D3BC',
  defaultSmallMaximum: 24,
  /** The fixture does not establish an issue/date at which an annual mapping becomes effective. */
  annualBoundary: 'unverified',
} as const;

/** Exact provenance used by migration 0030. It is intentionally strict so a
 * generic URL or an unscoped source_custom row cannot become trusted merely
 * because it has the same category name. */
export const LOTTERY_MANAGER_2026_SOURCE_REFERENCE =
  `LotteryManager V6.1 read-only reference: NumberAttributes.cs + attributes_2026.csv (SHA-256 ${LOTTERY_MANAGER_2026_REFERENCE.engineSha256} / ${LOTTERY_MANAGER_2026_REFERENCE.fixtureSha256})`;

export interface RuleLibraryExportV1 {
  schema: 'lottery-data-center.rule-library.v1';
  activeYear: number;
  /** Annual selection is intentionally caller/admin supplied; no date rollover is inferred here. */
  yearSelection: 'manual';
  sourceKey: string | null;
  categories: readonly RuleCatalogCategory[];
  attributes: NumberAttributeRow[];
  attributeProvenance: NumberAttributeSnapshot['provenance'];
  provenance: {
    project: string;
    enginePath: string;
    engineSha256: string;
    fixturePath: string;
    fixtureSha256: string;
    annualBoundary: 'unverified';
  };
}

export const MANUAL_RULE_YEAR_CHANGE_REASON = '手动切换规则年度';
export const MANUAL_RULE_YEAR_RESTORE_REASON = '恢复年度规则配置';

export interface ManualRuleYearSelection {
  year: number;
  effectiveIssue: number;
  /** Calendar year of the first issue using this mapping; not the rule year. */
  effectiveIssueYear?: number;
  selectedAt: string;
  selectedBy: string;
  version: string;
  source: 'manual' | 'restored';
}

export interface ManualRuleYearSnapshot extends ManualRuleYearSelection {
  type: 'manual_rule_year_selection';
}

export function validateManualRuleYearSelection(year: number, effectiveIssue: number, effectiveIssueYear?: number): void {
  if (effectiveIssueYear !== undefined && !isOrganizerRuleYear(effectiveIssueYear)) throw new Error("生效开奖年度无效。");
  if (!isOrganizerRuleYear(year)) throw new Error('规则年度无效。');
  if (!Number.isSafeInteger(effectiveIssue) || effectiveIssue < 1 || effectiveIssue > 9999) throw new Error('规则生效期号无效。');
}

export function buildManualRuleYearSnapshot(input: ManualRuleYearSelection): ManualRuleYearSnapshot {
  validateManualRuleYearSelection(input.year, input.effectiveIssue, input.effectiveIssueYear);
  return { type: 'manual_rule_year_selection', ...input };
}

export function parseManualRuleYearSnapshot(value: unknown): ManualRuleYearSnapshot | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  const year = Number(row.year);
  const effectiveIssue = Number(row.effectiveIssue);
  if (row.type !== 'manual_rule_year_selection' || !Number.isSafeInteger(year) || !Number.isSafeInteger(effectiveIssue)) return undefined;
  const effectiveIssueYear = row.effectiveIssueYear === undefined ? undefined : Number(row.effectiveIssueYear);
  try { validateManualRuleYearSelection(year, effectiveIssue, effectiveIssueYear); } catch { return undefined; }
  const selectedAt = typeof row.selectedAt === 'string' ? row.selectedAt : '';
  const selectedBy = typeof row.selectedBy === 'string' ? row.selectedBy : '';
  const version = typeof row.version === 'string' ? row.version : '';
  if (!selectedAt || !selectedBy || !version) return undefined;
  return {
    type: 'manual_rule_year_selection', year, effectiveIssue, selectedAt, selectedBy, version,
    ...(effectiveIssueYear === undefined ? {} : { effectiveIssueYear }),
    source: row.source === 'restored' ? 'restored' : 'manual',
  };
}

export interface RuleEffectiveContext {
  issue?: number;
  /** Beijing calendar date in YYYY-MM-DD form, supplied by the caller. */
  date?: string;
  sourceKey?: string;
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
    .replace(/[號數獸紅藍綠後雞]/g, (char) => '号数兽红蓝绿后鸡'['號數獸紅藍綠後雞'.indexOf(char)] ?? char)
    .replace(/[龍馬雞豬]/g, (char) => '龙马鸡猪'['龍馬雞豬'.indexOf(char)] ?? char)
    .replace(/\s+/g, '')
    .trim();
}

/** The caller must supply identity fields from a verified source or ledger.
 * Archive dates and the current calendar year do not establish an issue year.
 */
export interface OrganizerAnnualIdentityInput {
  issueNo: number;
  issueYear?: number | null;
  issueEpoch?: number | null;
  issueKey?: string | null;
}

export type OrganizerAnnualIdentity =
  | { status: 'resolved'; issueNo: number; issueYear: number; issueKey: string; issueEpoch?: number }
  | { status: 'pending_review'; observedKey?: string; reason: string };

export function isOrganizerRuleYear(year: unknown): year is number {
  return typeof year === 'number' && Number.isSafeInteger(year) && year >= 1900 && year <= 2200;
}

/** Resolve only canonical annual keys. Preserve ambiguous keys for review. */
export function resolveOrganizerAnnualIdentity(input: OrganizerAnnualIdentityInput): OrganizerAnnualIdentity {
  const observedKey = input.issueKey?.trim() || undefined;
  const pending = (reason: string): OrganizerAnnualIdentity => ({ status: 'pending_review', observedKey, reason });
  if (!Number.isSafeInteger(input.issueNo) || input.issueNo < 1) return pending('期号无效');
  if (input.issueYear != null && !isOrganizerRuleYear(input.issueYear)) return pending('年度无效');
  if (input.issueEpoch != null && (!Number.isSafeInteger(input.issueEpoch) || input.issueEpoch < 0)) return pending('期号世代无效');
  const annual = observedKey?.match(/^(\d{4})-([1-9]\d*)$/u);
  if (observedKey && !annual) return pending('期号键无法确认年度');
  if (annual && (Number(annual[2]) !== input.issueNo || !isOrganizerRuleYear(Number(annual[1])))) return pending('期号键与期号不一致');
  const keyYear = annual ? Number(annual[1]) : undefined;
  if (keyYear != null && input.issueYear != null && keyYear !== input.issueYear) return pending('期号键与年度不一致');
  const year = input.issueYear ?? keyYear;
  if (year == null) return pending('年度身份未确认');
  return { status: 'resolved', issueNo: input.issueNo, issueYear: year, issueKey: `${year}-${input.issueNo}`, issueEpoch: input.issueEpoch ?? undefined };
}

/** Normalize spelling of the same attribute without supplying a number mapping. */
export function normalizeAttributeValue(category: string, value: string): string {
  const normalized = normalizeRuleText(value);
  if (category === '波色' && /^[红蓝绿]$/u.test(normalized)) return `${normalized}波`;
  if (category === '合数单双') {
    const match = normalized.match(/^合(?:数)?([单双])$/u);
    if (match) return match[1];
  }
  if (['半波', '半半波', '波色大小'].includes(category) && /^[红蓝绿]波/u.test(normalized)) {
    return normalized.replace('波', '');
  }
  return normalized;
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

/** Read-only reference projection. Its verified status describes the 2026 fixture, not a source's effective dates. */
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

/** Stable read/UI export. The caller must pass the manually selected year. */
export function buildRuleLibraryExport(
  entries: readonly RuleCatalogEntry[], activeYear: number, context: RuleAttributeContext = {},
): RuleLibraryExportV1 {
  if (!isOrganizerRuleYear(activeYear)) throw new RangeError('规则年度无效。');
  const snapshot = buildNumberAttributeSnapshot(entries, activeYear, context);
  return {
    schema: 'lottery-data-center.rule-library.v1',
    activeYear,
    yearSelection: 'manual',
    sourceKey: context.sourceKey?.trim() || null,
    categories: RULE_LIBRARY_CATEGORIES,
    attributes: snapshot.rows,
    attributeProvenance: snapshot.provenance,
    provenance: { ...LOTTERY_MANAGER_2026_REFERENCE },
  };
}

/**
 * Resolve an article value only from an enabled, verified rule row.  An empty
 * result is different from an unresolved result: callers must keep unresolved
 * values in the pending-review state instead of falling back to hidden maps.
 */
export function numbersForVerifiedAttribute(rows: readonly NumberAttributeRow[], category: string, value: string): number[] | undefined {
  const normalized = normalizeAttributeValue(category, value);
  if (!normalized || normalized === '待核验') return undefined;
  const matches = rows
    .filter((row) => row.statuses[category] === 'verified' && typeof row.values[category] === 'string'
      && normalizeAttributeValue(category, row.values[category]) === normalized)
    .map((row) => row.number)
    .filter((number) => Number.isInteger(number) && number >= 1 && number <= 49);
  return matches.length ? [...new Set(matches)].sort((a, b) => a - b) : undefined;
}

export function hasVerifiedAttribute(rows: readonly NumberAttributeRow[], category: string): boolean {
  return rows.some((row) => Number.isSafeInteger(row.number) && row.number >= 1 && row.number <= 49 &&
    row.statuses[category] === 'verified' && !!row.values[category]?.trim() && row.values[category] !== '待核验');
}

/** A partial table cannot establish the complete set of numbers for a rule. */
export function hasCompleteVerifiedAttribute(rows: readonly NumberAttributeRow[], category: string): boolean {
  const values = new Map<number, string>();
  for (const row of rows) {
    const value = row.values[category]?.trim();
    if (!Number.isSafeInteger(row.number) || row.number < 1 || row.number > 49 ||
        row.statuses[category] !== 'verified' || !value || value === '待核验') continue;
    if (values.has(row.number) && values.get(row.number) !== value) return false;
    values.set(row.number, value);
  }
  return values.size === 49;
}

/**
 * Return the number-attribute categories that are actually usable by article
 * conversion.  A category is active only when every 01–49 row has one
 * non-placeholder, verified value.  Keeping this decision in the rule
 * library prevents recognizers from silently treating an empty or partial
 * rule set as an enabled mapping.
 */
export function verifiedOrganizerRuleCategories(rows: readonly NumberAttributeRow[]): ReadonlySet<string> {
  return new Set(NUMBER_ATTRIBUTE_COLUMNS.filter((category) => hasCompleteVerifiedAttribute(rows, category)));
}

export function isVerifiedRule(rule: { verificationStatus?: string; isEnabled?: boolean }): boolean {
  return rule.isEnabled !== false && rule.verificationStatus === 'verified';
}

/**
 * These are arithmetic transformations of an integer in the 01–49 range.
 * They do not depend on a calendar year or a source's local definition.
 */
export function resolveFixedAttribute(column: string, number: number): string | undefined {
  if (!Number.isSafeInteger(number) || number < 1 || number > 49) return undefined;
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

export interface RuleEvaluationContext extends RuleEffectiveContext {
  issueNo?: number;
  /** Explicit calendar draw year, independent of the effective mapping year. */
  issueYear?: number;
  /** Calendar date in YYYY-MM-DD form, from the source's effective date. */
  effectiveDate?: string;
  sourceKey?: string;
}

function validDate(value: string | undefined): value is string {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const date = new Date(value + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export type RuleApplicability = 'yes' | 'no' | 'unknown';

export type RuleValidityScope = Pick<RuleCatalogEntry,
  'categoryKey' | 'effectiveYear' | 'effectiveIssueFrom' | 'effectiveIssueTo' |
  'effectiveDateFrom' | 'effectiveDateTo' | 'sourceKey'>;

function appliesToContext(entry: RuleValidityScope, context: RuleEvaluationContext): RuleApplicability {
  // These definitions vary by source. An unscoped row cannot establish one.
  if (['前后肖', '号码段'].includes(entry.categoryKey) && !entry.sourceKey?.trim()) return 'no';
  let unknown = false;
  if (entry.sourceKey != null) {
    if (!entry.sourceKey.trim() || !context.sourceKey?.trim()) unknown = true;
    else if (entry.sourceKey !== context.sourceKey) return 'no';
  }
  const issue = context.issueNo ?? context.issue;
  const date = context.effectiveDate ?? context.date;
  const from = entry.effectiveIssueFrom;
  const to = entry.effectiveIssueTo;
  if (from != null || to != null) {
    if ((from != null && (!Number.isSafeInteger(from) || from < 1)) || (to != null && (!Number.isSafeInteger(to) || to < 1)) || (from != null && to != null && from > to)) return 'unknown';
    if (!Number.isSafeInteger(issue) || Number(issue) < 1 || Number(issue) > 9999) unknown = true;
    else if ((from != null && Number(issue) < from) || (to != null && Number(issue) > to)) return 'no';
  }
  const dateFrom = entry.effectiveDateFrom;
  const dateTo = entry.effectiveDateTo;
  if (dateFrom != null || dateTo != null) {
    if ((dateFrom != null && !validDate(dateFrom)) || (dateTo != null && !validDate(dateTo)) || (dateFrom != null && dateTo != null && dateFrom > dateTo)) return 'unknown';
    if (!validDate(date)) unknown = true;
    else if ((dateFrom != null && date < dateFrom) || (dateTo != null && date > dateTo)) return 'no';
  }
  return unknown ? 'unknown' : 'yes';
}

/** Match an identified issue against a rule's declared validity. Unknown means
 * the evidence is insufficient to apply the rule. It can still require a
 * targeted recheck when a rule changes. */
export function evaluateOrganizerRuleValidity(
  entry: RuleValidityScope, year: number | null | undefined, context: RuleEvaluationContext = {},
): RuleApplicability {
  if (!isOrganizerRuleYear(year)) return 'unknown';
  if (entry.effectiveYear != null) {
    if (!isOrganizerRuleYear(entry.effectiveYear)) return 'unknown';
    if (entry.effectiveYear !== year) return 'no';
  }
  const date = context.effectiveDate ?? context.date;
  if (context.issueYear !== undefined && !isOrganizerRuleYear(context.issueYear)) return 'unknown';
  if (date != null && (!validDate(date) || Number(date.slice(0, 4)) !== (context.issueYear ?? year))) return 'unknown';
  return appliesToContext(entry, context);
}

function valueLookup(entries: readonly RuleCatalogEntry[], context: RuleEvaluationContext): Map<string, string | null> {
  const map = new Map<string, string | null>();
  for (const entry of entries) {
    if (!isVerifiedRule(entry) || !isOrganizerRuleYear(entry.effectiveYear) ||
        !Number.isSafeInteger(entry.number) || Number(entry.number) < 1 || Number(entry.number) > 49 ||
        !entry.sourceReference.trim() || !entry.version?.trim() || !entry.name.trim() || entry.name.trim() === '待核验') continue;
    const key = `${entry.categoryKey}|${entry.effectiveYear}|${entry.number}`;
    const applicability = evaluateOrganizerRuleValidity(entry, entry.effectiveYear, context);
    if (applicability === 'no') continue;
    if (applicability === 'unknown') { map.set(key, null); continue; }
    const value = normalizeAttributeValue(entry.categoryKey, entry.name);
    // Conflicting verified values are ambiguous, independent of input order.
    if (!map.has(key)) map.set(key, value);
    else if (map.get(key) !== value) map.set(key, null);
  }
  return map;
}

/** An explicitly supplied fixed catalog is authoritative, including an empty one.
 * Without a catalog, the legacy arithmetic-only API remains available.
 */
export interface RuleAttributeContext extends RuleEvaluationContext {
  fixedCatalog?: readonly RuleCatalogEntry[];
}

const FIXED_ATTRIBUTE_CATEGORIES = new Set(['单双', '头数', '尾数', '合数', '合数单双']);

/** The component order matches LotteryManager's NumberAttributeEngine. */
export const ATTRIBUTE_COMPOSITION_RULES: Readonly<Record<string, readonly string[]>> = {
  半波: ['波色', '单双'],
  波色大小: ['波色', '大小'],
  半半波: ['波色', '大小', '单双'],
  大小单双: ['大小', '单双'],
};

function composeAttribute(category: string, values: Record<string, string>, statuses: Record<string, RuleCatalogStatus>): string | undefined {
  const components = ATTRIBUTE_COMPOSITION_RULES[category];
  if (!components || components.some(key => statuses[key] !== 'verified')) return undefined;
  const wave = values['波色']?.match(/^([红蓝绿])(?:波)?$/u)?.[1];
  const size = /^[大小]$/u.test(values['大小'] ?? '') ? values['大小'] : undefined;
  const parity = /^[单双]$/u.test(values['单双'] ?? '') ? values['单双'] : undefined;
  if (components.includes('波色') && !wave || components.includes('大小') && !size || components.includes('单双') && !parity) return undefined;
  return components.map(key => key === '波色' ? wave : key === '大小' ? size : parity).join('');
}

function attributeCatalogStatus(
  category: string, entries: readonly RuleCatalogEntry[], year: number | undefined, context: RuleAttributeContext,
  composition = false,
): RuleCatalogStatus {
  const definitions = (context.fixedCatalog ?? entries).filter((entry) =>
    (composition || entry.kind === 'fixed') && entry.number == null && entry.categoryKey === category);
  if (!definitions.length) return context.fixedCatalog === undefined ? 'verified' : 'pending_review';
  let enabled = false, disabled = false, uncertain = false;
  for (const entry of definitions) {
    const scoped = entry.effectiveYear != null || entry.effectiveIssueFrom != null || entry.effectiveIssueTo != null
      || entry.effectiveDateFrom != null || entry.effectiveDateTo != null || entry.sourceKey != null;
    if (entry.sourceKey != null && context.sourceKey != null && entry.sourceKey !== context.sourceKey) continue;
    const missingSource = entry.sourceKey != null && (!entry.sourceKey.trim() || !context.sourceKey?.trim());
    const applicability = scoped ? evaluateOrganizerRuleValidity(entry, year,
      missingSource ? { ...context, sourceKey: entry.sourceKey } : context) : 'yes';
    if (applicability === 'no') continue;
    if (applicability === 'unknown' || missingSource) { uncertain = true; continue; }
    if (isVerifiedRule(entry) && !!entry.sourceReference.trim() && !!entry.version.trim()) enabled = true;
    else if (!entry.isEnabled || entry.verificationStatus === 'disabled') disabled = true;
    else uncertain = true;
  }
  if (uncertain || enabled && disabled) return 'pending_review';
  if (enabled) return 'verified';
  return disabled ? 'disabled' : 'pending_review';
}

export interface AttributeRuleReference {
  ruleKey: string;
  kind: RuleCatalogKind;
  verificationStatus: RuleCatalogStatus;
  isEnabled: boolean;
  version: string;
  sourceReference: string;
  sourceKey?: string;
  effectiveYear?: number;
  effectiveIssueFrom?: number;
  effectiveIssueTo?: number;
  effectiveDateFrom?: string;
  effectiveDateTo?: string;
}

export interface AttributeProvenance {
  status: RuleCatalogStatus;
  method: 'arithmetic' | 'catalog' | 'composition' | 'unresolved';
  reason: string;
  dependencies: readonly string[];
  rules: AttributeRuleReference[];
}

export interface NumberAttributeSnapshot {
  year?: number;
  rows: NumberAttributeRow[];
  provenance: Array<{ number: number; attributes: Record<string, AttributeProvenance> }>;
}

function ruleReferences(entries: readonly RuleCatalogEntry[]): AttributeRuleReference[] {
  const refs = entries.map(({ ruleKey, kind, verificationStatus, isEnabled, version, sourceReference, sourceKey, effectiveYear, effectiveIssueFrom,
    effectiveIssueTo, effectiveDateFrom, effectiveDateTo }) => ({ ruleKey, kind, verificationStatus, isEnabled, version, sourceReference, sourceKey,
    effectiveYear, effectiveIssueFrom, effectiveIssueTo, effectiveDateFrom, effectiveDateTo }));
  return [...new Map(refs.map(ref => [JSON.stringify(ref), ref])).entries()]
    .sort(([a], [b]) => a.localeCompare(b)).map(([, ref]) => ref);
}

function indexAttributeRules(entries: readonly RuleCatalogEntry[], year: number | undefined, context: RuleAttributeContext): Map<string, RuleCatalogEntry[]> {
  const index = new Map<string, RuleCatalogEntry[]>();
  for (const entry of entries) {
    if (evaluateOrganizerRuleValidity(entry, year, context) === 'no') continue;
    const key = `${entry.categoryKey}|${entry.number ?? 'definition'}`;
    const group = index.get(key) ?? [];
    group.push(entry);
    index.set(key, group);
  }
  return index;
}

function buildAttributeData(entries: readonly RuleCatalogEntry[], year: number | undefined, context: RuleAttributeContext,
  collectProvenance: boolean): NumberAttributeSnapshot {
  const date = context.effectiveDate ?? context.date;
  const validContext = (context.issueYear === undefined || isOrganizerRuleYear(context.issueYear))
    && (date == null || (validDate(date) && Number(date.slice(0, 4)) === (context.issueYear ?? year)));
  const lookup = valueLookup(validContext && isOrganizerRuleYear(year) ? entries : [], context);
  const fixedStatuses = new Map([...FIXED_ATTRIBUTE_CATEGORIES].map((category) =>
    [category, attributeCatalogStatus(category, entries, year, context)] as const));
  const compositionStatuses = new Map(Object.keys(ATTRIBUTE_COMPOSITION_RULES).map(category =>
    [category, attributeCatalogStatus(category, entries, year, context, true)] as const));
  const compositionDefinitions = new Set((context.fixedCatalog ?? entries)
    .filter(entry => entry.number == null).map(entry => entry.categoryKey));
  const ruleIndex = indexAttributeRules(entries, year, context);
  const definitionIndex = context.fixedCatalog ? indexAttributeRules(context.fixedCatalog, year, context) : ruleIndex;
  const provenance: NumberAttributeSnapshot['provenance'] = [];
  const rows = Array.from({ length: 49 }, (_, index) => {
    const number = index + 1;
    const values: Record<string, string> = {};
    const statuses: Record<string, RuleCatalogStatus> = {};
    const attributes: Record<string, AttributeProvenance> = {};
    for (const column of NUMBER_ATTRIBUTE_COLUMNS) {
      const fixed = resolveFixedAttribute(column, number);
      if (fixed !== undefined) {
        const status = fixedStatuses.get(column) ?? 'pending_review';
        values[column] = status === 'verified' ? fixed : '待核验';
        statuses[column] = status;
        if (collectProvenance) {
          const rules = (definitionIndex.get(`${column}|definition`) ?? []).filter(entry => entry.kind === 'fixed');
          attributes[column] = { status, method: status === 'verified' ? 'arithmetic' : 'unresolved',
            reason: status === 'verified' ? '号码算术公式' : '固定规则未启用或适用范围未确认',
            dependencies: [], rules: ruleReferences(rules) };
        }
        continue;
      }
      const value = isOrganizerRuleYear(year) ? lookup.get(`${column}|${year}|${number}`) : undefined;
      values[column] = value ?? '待核验';
      statuses[column] = value != null ? 'verified' : 'pending_review';
      const dependencies = ATTRIBUTE_COMPOSITION_RULES[column];
      const composed = validContext && dependencies && compositionStatuses.get(column) === 'verified'
        ? composeAttribute(column, values, statuses) : undefined;
      let method: AttributeProvenance['method'] = value != null ? 'catalog' : 'unresolved';
      let reason = value != null ? '已核验号码属性' : '缺少适用且已核验的号码属性';
      if (dependencies) {
        const directRules = ruleIndex.get(`${column}|${number}`) ?? [];
        // An explicit but unresolved value must not be replaced by a derived value.
        const hasDirect = directRules.length > 0;
        const catalogStatus = compositionStatuses.get(column);
        const dependenciesReady = dependencies.every(key => statuses[key] === 'verified');
        if (!dependenciesReady) {
          // 0030 contains direct combination values, but they are only valid
          // while every NumberAttributes dependency remains enabled and
          // non-conflicting. Never let a stale direct value bypass a disabled
          // or pending base attribute.
          values[column] = '待核验'; statuses[column] = 'pending_review';
          method = 'unresolved'; reason = '组合依赖属性未启用或存在冲突';
        } else if (validContext && compositionStatuses.get(column) === 'verified' && composed == null) {
          values[column] = '待核验'; statuses[column] = 'pending_review';
          method = 'unresolved'; reason = '组合依赖属性格式不正确';
        } else if (compositionDefinitions.has(column) && catalogStatus !== 'verified') {
          values[column] = '待核验'; statuses[column] = catalogStatus === 'disabled' ? 'disabled' : 'pending_review';
          method = 'unresolved'; reason = '组合规则未启用或适用范围未确认';
        } else if (composed != null && value != null && normalizeAttributeValue(column, value) !== composed) {
          values[column] = '待核验'; statuses[column] = 'pending_review';
          method = 'unresolved'; reason = '直接映射与基础属性派生结果冲突';
        } else if (composed != null && value == null && !hasDirect) {
          values[column] = composed; statuses[column] = 'verified';
          method = 'composition'; reason = '由已核验基础属性组合派生';
        } else if (value == null && compositionStatuses.get(column) === 'disabled') {
          statuses[column] = 'disabled'; reason = '组合规则已停用';
        } else if (value == null && hasDirect) reason = '直接映射未核验或存在冲突';
      }
      if (collectProvenance) {
        const direct = ruleIndex.get(`${column}|${number}`) ?? [];
        const definitions = definitionIndex.get(`${column}|definition`) ?? [];
        attributes[column] = { status: statuses[column], method, reason, dependencies: dependencies ?? [],
          rules: ruleReferences([...direct, ...definitions]) };
      }
    }
    if (collectProvenance) provenance.push({ number, attributes });
    return { number, values, statuses, ...(isOrganizerRuleYear(year) ? { ruleYear: year } : {}) };
  });
  return { ...(isOrganizerRuleYear(year) ? { year } : {}), rows, provenance };
}

/** Build the 01–49 table without inventing annual or source-specific values. */
export function buildNumberAttributeRows(entries: readonly RuleCatalogEntry[] = [], year?: number, context: RuleAttributeContext = {}): NumberAttributeRow[] {
  return buildAttributeData(entries, year, context, false).rows;
}

/** Read-only explanation of the same decisions used by the number table. */
export function buildNumberAttributeSnapshot(entries: readonly RuleCatalogEntry[] = [], year?: number, context: RuleAttributeContext = {}): NumberAttributeSnapshot {
  return buildAttributeData(entries, year, context, true);
}

function verificationEntries(entries: readonly RuleCatalogEntry[], year: number | undefined, context: RuleAttributeContext): readonly RuleCatalogEntry[] {
  const issue = context.issueNo ?? context.issue;
  const date = context.effectiveDate ?? context.date;
  const validIdentity = Number.isSafeInteger(year) && year! >= 2000 && year! <= 2100
    && (issue == null || (Number.isSafeInteger(issue) && issue >= 1 && issue <= 9999))
    && (context.issueYear === undefined || isOrganizerRuleYear(context.issueYear))
    && (date == null || (validDate(date) && Number(date.slice(0, 4)) === (context.issueYear ?? year)));
  return entries.map(entry => entry.number == null
    || validIdentity && entry.categoryKey === '五行' && entry.effectiveYear === year
      && entry.version?.startsWith('manual-') && entry.sourceReference.startsWith('管理员选择 ')
    || validIdentity && entry.version?.trim() && (entry.effectiveIssueFrom != null || entry.effectiveDateFrom != null)
    ? entry : { ...entry, verificationStatus: 'pending_review' as const });
}

function requireCompleteAttributes(snapshot: NumberAttributeSnapshot): NumberAttributeSnapshot {
  const { rows } = snapshot;
  // A partial table cannot establish the complete set of numbers for a value.
  for (const category of NUMBER_ATTRIBUTE_COLUMNS) {
    if (rows.every(row => row.statuses[category] === 'verified')) continue;
    if (rows.every(row => row.statuses[category] === 'disabled')) continue;
    for (const [index, row] of rows.entries()) {
      row.values[category] = '待核验';
      row.statuses[category] = 'pending_review';
      const trace = snapshot.provenance[index]?.attributes[category];
      if (trace) {
        trace.status = 'pending_review'; trace.method = 'unresolved';
        trace.reason = '号码属性映射未完整核验';
      }
    }
  }
  return snapshot;
}

/** A year alone cannot establish an annual mapping's effective boundary. */
export function buildVerificationAttributeRows(entries: readonly RuleCatalogEntry[], year?: number, context: RuleAttributeContext = {}): NumberAttributeRow[] {
  return requireCompleteAttributes(buildAttributeData(verificationEntries(entries, year, context), year, context, false)).rows;
}

/** The verification table with the same completeness checks and per-value evidence. */
export function buildVerificationAttributeSnapshot(entries: readonly RuleCatalogEntry[], year?: number, context: RuleAttributeContext = {}): NumberAttributeSnapshot {
  return requireCompleteAttributes(buildAttributeData(verificationEntries(entries, year, context), year, context, true));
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
    '家禽/野兽': '家禽野兽', '家禽野兽': '家禽野兽', '合单': '合数单双', '合双': '合数单双',
    '合数单': '合数单双', '合数双': '合数单双', '杀合单': '合数单双', '杀合双': '合数单双',
  };
  if (Object.prototype.hasOwnProperty.call(aliases, value)) return aliases[value];
  const count = '[一二三四五六七八九十两0-9]+';
  if (new RegExp(`^(?:杀|平特|平|正)?${count}肖$`, 'u').test(value)) return '生肖';
  if (new RegExp(`^(?:杀|平特|平|正)?${count}尾$`, 'u').test(value)) return '尾数';
  if (new RegExp(`^(?:杀|平特|平|正)?${count}头$`, 'u').test(value)) return '头数';
  if (new RegExp(`^${count}行(?:中特|中|特)?$`, 'u').test(value)) return '五行';
  if (new RegExp(`^(?:${count}不中|${count}中${count}|(?:杀|平|平码)?${count}码)$`, 'u').test(value)) return '号码';
  return value;
}

