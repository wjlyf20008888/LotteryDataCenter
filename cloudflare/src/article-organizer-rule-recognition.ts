import {
  canonicalGameplayName,
  hasCompleteVerifiedAttribute,
  hasVerifiedAttribute,
  normalizeRuleText,
  numbersForVerifiedAttribute,
  resolveFixedAttribute,
  type NumberAttributeRow,
  type RuleCatalogEntry,
} from './article-organizer-rule-library';

export type RuleRecognitionDirection = '正选' | '排除' | '不中' | '待核';
export type RuleRecognitionStatus = 'recognized' | 'pending_review' | 'unknown';

export interface OrganizerRuleShape {
  gameplay: string;
  subPlay: string;
  direction: RuleRecognitionDirection;
  status: RuleRecognitionStatus;
  /** Actual values are evidence, not part of the stable series key. */
  values: string[];
  stableKey: string;
  reason?: string;
}
export interface RuleShapeResolution {
  numbers: number[];
  status: 'resolved' | 'pending_review' | 'invalid';
  reason?: string;
}

export interface RuleImpactSummary {
  ruleKey: string;
  categoryKey: string;
  affectedStableKeys: string[];
  pendingStableKeys: string[];
}

const FIXED_CATEGORIES = new Set(['号码', '单双', '头数', '尾数', '合数', '合数单双']);
const PENDING_MAPPING_REASONS: Record<string, string> = {
  '前后肖': '前肖/后肖边界未核验',
  '号码段': '号码段映射规则未核验',
  '五行': '年度五行映射规则未核验',
  '生肖号码组合': '生肖与号码组合规则未核验',
  '生肖': '年度生肖映射未核验',
  '家禽野兽': '年度生肖家禽野兽映射未核验',
  '波色': '波色映射规则未核验',
  '大小': '号码大小边界未核验',
  '半波': '半波规则未核验',
  '半半波': '半半波规则未核验',
  '波色大小': '波色大小规则未核验',
  '大小单双': '大小单双规则未核验',
};
const ZODIAC = '鼠牛虎兔龙蛇马羊猴鸡狗猪';
const NUMBER_WORDS = '一二三四五六七八九十百两';

function directionForText(text: string): RuleRecognitionDirection {
  if (/不中/u.test(text)) return '不中';
  if (/杀|绝杀|杀号|不出|禁|剔除|排除|干掉|砍/u.test(text)) return '排除';
  return '正选';
}

function countLabel(text: string, unit: string): string | undefined {
  const match = text.match(new RegExp(`([${NUMBER_WORDS}0-9]+)\\s*${unit}`, 'u'));
  return match?.[1] ? `${match[1]}${unit}` : undefined;
}

function stableSubPlay(gameplay: string, label: string, text: string): string {
  if (gameplay === '前后肖') {
    const explicit = label.replace(/前后肖/gu, '');
    const source = /前肖|后肖/u.test(explicit) ? explicit : text.replace(/前后肖/gu, '');
    const front = /前肖/u.test(source);
    const back = /后肖/u.test(source);
    return front === back ? '前后肖' : front ? '前肖' : '后肖';
  }
  if (gameplay === '号码段') return '号码段';
  if (gameplay === '五行') return '五行';
  if (gameplay === '生肖号码组合') return '生肖号码组合';
  if (gameplay === '波色' || gameplay === '大小' || gameplay === '单双' || gameplay === '半波' || gameplay === '半半波' || gameplay === '波色大小' || gameplay === '大小单双' || gameplay === '家禽野兽') return gameplay;
  if (gameplay === '生肖') return countLabel(label, '肖') ?? '生肖';
  if (gameplay === '尾数') return countLabel(label, '尾') ?? '尾数';
  if (gameplay === '头数') return countLabel(label, '头') ?? '头数';
  if (gameplay === '合数') return '合数';
  if (gameplay === '合数单双') return '合数单双';
  if (gameplay === '号码') {
    const combo = label.match(/[一二三四五六七八九十0-9]+中[一二三四五六七八九十0-9]+/u)?.[0];
    return combo ?? countLabel(label, '码') ?? '号码';
  }
  return gameplay || '待识别';
}

function detectGameplay(text: string, pickText: string): string {
  if (/大小单双|半单双/u.test(text)) return '大小单双';
  if (/半半波/u.test(text)) return '半半波';
  if (/半波/u.test(text)) return '半波';
  if (/波色大小|波大|波小/u.test(text)) return '波色大小';
  if (/前肖|后肖|前后肖/u.test(text)) return '前后肖';
  if (/(?:生肖|肖).*(?:号|码)|(?:号|码).*(?:生肖|肖)|肖码|生肖组合/u.test(text)) return '生肖号码组合';
  if (/号码段|特段|号段|分段|\d+段/u.test(text)) return '号码段';
  if (/五行|金木水火土/u.test(text)) return '五行';
  if (/家禽|野兽/u.test(text)) return '家禽野兽';
  if (/合数单双|合[单双]/u.test(text)) return '合数单双';
  if (/合数|\d+合/u.test(text)) return '合数';
  if (/头数|[一二三四五六七八九十0-9]+头/u.test(text)) return '头数';
  if (/尾数|特尾|[一二三四五六七八九十0-9]+尾/u.test(text)) return '尾数';
  if (/波色|红波|蓝波|绿波|[红蓝绿]波/u.test(text)) return '波色';
  if (/单双|单数|双数/u.test(text)) return '单双';
  if (/大小/u.test(text)) return '大小';
  if (/肖|生肖/u.test(text) || new RegExp(`^[${ZODIAC}]+$`, 'u').test(pickText)) return '生肖';
  if (/号码|平码|特码|\d+码|中[一二三四五六七八九十0-9]/u.test(text) || /^\d/u.test(pickText)) return '号码';
  return '待识别';
}

function extractValues(pickText: string): string[] {
  return normalizeRuleText(pickText)
    .split(/[，,、/+／|｜\s]+/u)
    .map((value) => value.trim())
    .filter(Boolean);
}

function statusForGameplay(gameplay: string, verifiedCategories: ReadonlySet<string>): { status: RuleRecognitionStatus; reason?: string } {
  if (gameplay === '待识别') return { status: 'unknown', reason: '未识别为受支持的玩法' };
  if (FIXED_CATEGORIES.has(gameplay) || verifiedCategories.has(gameplay)) return { status: 'recognized' };
  return { status: 'pending_review', reason: PENDING_MAPPING_REASONS[gameplay] ?? '规则映射尚未核验' };
}

/**
 * Recognize the stable shape of a prediction without putting its changing
 * values into the series key.  A recognized shape may still be pending if its
 * mapping (for example 2027 五行 or 前肖边界) has no verified rule row.
 */
export function recognizeOrganizerRuleShape(
  label: string,
  pickText: string,
  title = '',
  verifiedCategories: ReadonlySet<string> = new Set(),
): OrganizerRuleShape {
  const normalizedLabel = normalizeRuleText(label);
  const normalizedPick = normalizeRuleText(pickText);
  const normalizedText = normalizeRuleText(`${title}${label}${pickText}`);
  // Prefer the prediction label to incidental references in an article title.
  const labelGameplay = detectGameplay(normalizedLabel, '');
  const gameplay = canonicalGameplayName(labelGameplay === '待识别' ? detectGameplay(normalizedText, normalizedPick) : labelGameplay);
  const direction = directionForText(normalizedText);
  const subPlay = stableSubPlay(gameplay, normalizedLabel || normalizedText, normalizedText);
  const values = extractValues(pickText);
  const shapeStatus = statusForGameplay(gameplay, verifiedCategories);
  return {
    gameplay,
    subPlay,
    direction,
    status: direction === '待核' ? 'unknown' : shapeStatus.status,
    values,
    stableKey: `${gameplay}|${subPlay}|${direction}`,
    reason: shapeStatus.reason,
  };
}

function parseNumberValues(values: readonly string[]): number[] {
  const output = new Set<number>();
  for (const value of values) {
    if (!/^\d{1,2}$/u.test(value)) return [];
    const number = Number(value);
    if (number < 1 || number > 49) return [];
    output.add(number);
  }
  return [...output].sort((a, b) => a - b);
}

function resolveFixedValues(category: string, values: readonly string[]): number[] | undefined {
  if (!['单双', '头数', '尾数', '合数', '合数单双'].includes(category)) return undefined;
  if (!values.length) return [];
  const numbers = Array.from({ length: 49 }, (_, index) => index + 1);
  const matches = values.map((value) => numbers.filter((number) => {
      if (category === '单双') return resolveFixedAttribute(category, number) === value;
      if (category === '头数') return value.replace(/头$/u, '') === resolveFixedAttribute(category, number);
      if (category === '尾数') return value.replace(/尾$/u, '') === resolveFixedAttribute(category, number);
      if (category === '合数') return value.replace(/合$/u, '') === resolveFixedAttribute(category, number);
      return value.replace(/^合/u, '') === resolveFixedAttribute(category, number);
    }));
  return matches.some((match) => !match.length) ? [] : [...new Set(matches.flat())].sort((a, b) => a - b);
}

/** Resolve values only when the supplied rows are explicitly verified. */
export function resolveOrganizerRuleShape(shape: OrganizerRuleShape, rows: readonly NumberAttributeRow[] = []): RuleShapeResolution {
  if (shape.status === 'unknown') return { numbers: [], status: 'invalid', reason: shape.reason ?? '玩法未知' };
  if (shape.gameplay === '号码') {
    const numbers = parseNumberValues(shape.values);
    return numbers.length ? { numbers, status: 'resolved' } : { numbers: [], status: 'invalid', reason: '号码为空、越界或格式不正确' };
  }
  const fixed = resolveFixedValues(shape.gameplay, shape.values);
  if (fixed !== undefined) return fixed.length
    ? { numbers: fixed, status: 'resolved' }
    : { numbers: [], status: 'invalid', reason: '属性值为空或无效' };
  // A zodiac-number combination needs its own verified relation and operator.
  // Independent zodiac and number rows do not establish that relation.
  if (shape.gameplay === '生肖号码组合') {
    return { numbers: [], status: 'pending_review', reason: PENDING_MAPPING_REASONS[shape.gameplay] };
  }
  if (['五行', '前后肖', '号码段'].includes(shape.gameplay) && !hasCompleteVerifiedAttribute(rows, shape.gameplay)) {
    return { numbers: [], status: 'pending_review', reason: shape.reason ?? PENDING_MAPPING_REASONS[shape.gameplay] };
  }
  if (shape.gameplay === '前后肖') {
    const group = shape.subPlay;
    if (!['前肖', '后肖'].includes(group) || !hasCompleteVerifiedAttribute(rows, '生肖') || !shape.values.length) {
      return { numbers: [], status: 'pending_review', reason: PENDING_MAPPING_REASONS[shape.gameplay] };
    }
    const groups = shape.values.map((value) => rows.filter((row) =>
      Number.isSafeInteger(row.number) && row.number >= 1 && row.number <= 49 &&
      row.statuses.前后肖 === 'verified' && row.statuses.生肖 === 'verified' &&
      row.values.前后肖 === group && (value === group || row.values.生肖 === value)).map((row) => row.number));
    if (groups.some((groupNumbers) => !groupNumbers.length)) {
      return { numbers: [], status: 'pending_review', reason: PENDING_MAPPING_REASONS[shape.gameplay] };
    }
    return { numbers: [...new Set(groups.flat())].sort((a, b) => a - b), status: 'resolved' };
  }
  if (!hasVerifiedAttribute(rows, shape.gameplay)) {
    return { numbers: [], status: 'pending_review', reason: shape.reason ?? PENDING_MAPPING_REASONS[shape.gameplay] ?? '规则映射尚未核验' };
  }
  const matches = shape.values.map((value) => numbersForVerifiedAttribute(rows, shape.gameplay, value));
  if (matches.some((match) => !match)) {
    return { numbers: [], status: 'pending_review', reason: '规则值尚未在已核验号码属性表中找到' };
  }
  const numbers = [...new Set(matches.flatMap((match) => match ?? []))].sort((a, b) => a - b);
  return numbers.length ? { numbers, status: 'resolved' } : { numbers: [], status: 'pending_review', reason: '规则值尚未在已核验号码属性表中找到' };
}

/** Return only series keys whose gameplay is affected by a rule change. */
export function summarizeRuleImpact(rule: Pick<RuleCatalogEntry, 'ruleKey' | 'categoryKey'>, shapes: readonly OrganizerRuleShape[]): RuleImpactSummary {
  const categoryKey = canonicalGameplayName(rule.categoryKey);
  const affected = new Set<string>();
  const pending = new Set<string>();
  for (const shape of shapes) {
    if (shape.gameplay !== categoryKey) continue;
    if (shape.status === 'pending_review') pending.add(shape.stableKey);
    else if (shape.status === 'recognized') affected.add(shape.stableKey);
  }
  return { ruleKey: rule.ruleKey, categoryKey, affectedStableKeys: [...affected].sort(), pendingStableKeys: [...pending].sort() };
}
