import { reviewOrganizerDirectionLabel } from './organizer-direction-label';
import {
  canonicalGameplayName,
  evaluateOrganizerRuleValidity,
  hasCompleteVerifiedAttribute,
  hasVerifiedAttribute,
  isOrganizerRuleYear,
  normalizeAttributeValue,
  normalizeRuleText,
  numbersForVerifiedAttribute,
  resolveFixedAttribute,
  type NumberAttributeRow,
  type RuleCatalogEntry,
  type RuleValidityScope,
} from './article-organizer-rule-library';
import { isOtherIdentifiedGameplay, organizerRuleCategory } from './organizer-rule-category';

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
  /** The source contains an uncertainty marker or contradictory evidence. */
  evidenceUncertain?: boolean;
}

export interface OrganizerRuleEvidence {
  label: string;
  pickText: string;
  shape: OrganizerRuleShape;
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
const RECOGNIZED_GAMEPLAYS = new Set([
  '号码', '单双', '大小', '头数', '尾数', '合数', '合数单双', '生肖', '波色', '半波', '半半波',
  '波色大小', '大小单双', '家禽野兽', '前后肖', '号码段', '五行', '生肖号码组合',
]);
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
const ANNUAL_CATEGORIES = new Set(['生肖', '家禽野兽', '五行']);

function pendingMappingReason(category: string, rows: readonly NumberAttributeRow[], fallback?: string): string {
  const years = new Set(rows.map((row) => row.ruleYear).filter(isOrganizerRuleYear));
  const year = years.size === 1 ? [...years][0] : undefined;
  if (year != null && ANNUAL_CATEGORIES.has(category)) {
    return `${year}年${category}规则缺失或未完整核验`;
  }
  return fallback ?? PENDING_MAPPING_REASONS[category] ?? '规则映射尚未核验';
}
const ZODIAC = '鼠牛虎兔龙蛇马羊猴鸡狗猪';
const NUMBER_WORDS = '一二三四五六七八九十百两';

/** Only accept a literal zodiac + numbers pair. A slash can also separate
 * independent plays, so it cannot establish a combination by itself. */
function isZodiacNumberPair(text: string): boolean {
  const match = normalizeRuleText(text).match(new RegExp(
    `^([${ZODIAC}]{1,12})\\+(\\d{1,2}(?:[,，、.·]\\d{1,2})*)$`, 'u',
  ));
  if (!match || new Set(match[1]).size !== match[1].length) return false;
  const numbers = match[2].split(/[,，、.·]/u).map(Number);
  return numbers.every((number) => number >= 1 && number <= 49) && new Set(numbers).size === numbers.length;
}

function declaredPlayCount(text: string, unit: '肖' | '码'): number | undefined {
  const match = text.match(new RegExp(`([一二三四五六七八九十两0-9]+)${unit}`, 'u'))?.[1];
  if (!match) return undefined;
  if (/^\d+$/u.test(match)) return Number(match);
  const words = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十', '十一', '十二'];
  const count = words.indexOf(match.replace('两', '二'));
  return count < 0 ? NaN : count;
}

/** The backup contains compact lists such as 金木水 and 土,火,金。.
 * Require at least two distinct elements before inferring an unlabelled play. */
function isElementList(text: string): boolean {
  const value = normalizeRuleText(text).replace(/[。.]$/u, '');
  if (!/^[金木水火土]+(?:[,，、][金木水火土]+)*$/u.test(value)) return false;
  const elements = value.replace(/[,，、]/gu, '');
  return elements.length >= 2 && new Set(elements).size === elements.length;
}

/** The selected group can change each issue even when the series is 前后肖. */
function frontBackGroup(text: string): { group: string; animals: string[] } | undefined {
  const value = normalizeRuleText(text);
  const match = value.match(new RegExp(`^(前肖|后肖)\\+([${ZODIAC}]+)$`, 'u'));
  if (!match || new Set(match[2]).size !== match[2].length) return undefined;
  return { group: match[1], animals: [...match[2]] };
}

export function recognizeOrganizerRuleDirection(text: string): RuleRecognitionDirection {
  if (/不中/u.test(text)) return '不中';
  if (/杀|绝杀|杀号|不出|不取|不选|不入|不要|避开|禁|剔除|排除|干掉|砍/u.test(text)) return '排除';
  return '正选';
}

function countLabel(text: string, unit: string): string | undefined {
  const match = text.match(new RegExp(`([${NUMBER_WORDS}0-9]+)\\s*${unit}`, 'u'));
  return match?.[1] ? `${match[1]}${unit}` : undefined;
}

function stableSubPlay(gameplay: string, label: string, text: string): string {
  if (gameplay === '前后肖') {
    // A group selected in the prediction can change each issue. Keep the
    // series key generic unless the label itself identifies a fixed group.
    const source = /前肖|后肖|前后/u.test(label) ? label : /(?:前肖|后肖)\+/u.test(text) ? '' : text;
    const separate = source.replace(/前后生肖|前后肖/gu, '');
    const front = /前肖/u.test(separate);
    const back = /后肖/u.test(separate);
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
    const missed = label.match(/[一二三四五六七八九十0-9]+不中/u)?.[0];
    const combo = label.match(/[一二三四五六七八九十0-9]+中[一二三四五六七八九十0-9]+/u)?.[0];
    return missed ?? combo ?? countLabel(label, '码') ?? '号码';
  }
  return gameplay || '待识别';
}

function detectGameplay(text: string, pickText = ''): string {
  text = normalizeRuleText(text);
  const canonical = canonicalGameplayName(text);
  if (canonical !== text && RECOGNIZED_GAMEPLAYS.has(canonical)) return canonical;
  if (/大小单双|半单双/u.test(text)) return '大小单双';
  if (/半半波/u.test(text)) return '半半波';
  if (/半波/u.test(text)) return '半波';
  if (/波色大小|波大|波小/u.test(text)) return '波色大小';
  if (/前肖|后肖|前后肖|前后生肖/u.test(text)) return '前后肖';
  // These names require source-defined groupings and must not be treated as
  // individual zodiac animals merely because they contain 肖.
  if (/天肖|地肖|四季肖|春肖|夏肖|秋肖|冬肖/u.test(text)) return '待识别';
  if (/(?:生肖|肖)(?:号码|号|码|组合)|(?:号码|号码?)(?:生肖|肖)|肖码/u.test(text)) return '生肖号码组合';
  if (/号码段|特号段|特段|号段|分段|\d+(?:至|[-~—])\d+段|\d+段/u.test(text)) return '号码段';
  if (/五行|[金木水火土]行|行中特|金木水火土/u.test(text)) return '五行';
  if (/家禽|野兽/u.test(text)) return '家禽野兽';
  if (/合数单双|合[单双]/u.test(text)) return '合数单双';
  if (/合数|\d+合/u.test(text)) return '合数';
  if (/头数单双|头数|[一二三四五六七八九十0-9]+头/u.test(text)) return '头数';
  if (/尾数单双|尾数|特尾|[一二三四五六七八九十0-9]+尾/u.test(text)) return '尾数';
  if (/波色|红波|蓝波|绿波|[红蓝绿]波/u.test(text)) return '波色';
  if (/单双|单数|双数/u.test(text)) return '单双';
  if (/大小|[大小]数/u.test(text)) return '大小';
  if (/肖|生肖/u.test(text) || new RegExp(`^[${ZODIAC}]+$`, 'u').test(pickText)) return '生肖';
  if (/号码|平码|特码|特中码|中码|\d+码|[一二三四五六七八九十两0-9]+中[一二三四五六七八九十两0-9]+|[一二三四五六七八九十两0-9]+不中|中[一二三四五六七八九十0-9]/u.test(text) || /^\d/u.test(pickText)) return '号码';
  return '待识别';
}

function detectPickGameplay(text: string): string {
  if (isZodiacNumberPair(text)) return '生肖号码组合';
  if (isElementList(text)) return '五行';
  const tokens = text.split(/[，,、/+／|｜]+/u).filter(Boolean);
  if (tokens.length && tokens.every((token) => /^[红蓝绿]波?[大小][单双]$/u.test(token))) return '半半波';
  if (tokens.length && tokens.every((token) => /^[红蓝绿]波?[大小]$/u.test(token))) return '波色大小';
  if (tokens.length && tokens.every((token) => /^[红蓝绿]波?[单双]$/u.test(token))) return '半波';
  if (tokens.length && tokens.every((token) => /^[大小][单双]$/u.test(token))) return '大小单双';
  return detectGameplay(text, text);
}

function extractValues(pickText: string, gameplay: string): string[] {
  const text = pickText.normalize('NFKC').replace(/\s*\(\s*\?+\s*\)\s*$/u, '');
  if (gameplay === '前后肖') {
    const selected = frontBackGroup(text);
    if (selected) return [selected.group, ...selected.animals];
  }
  if (gameplay === '生肖号码组合' && isZodiacNumberPair(text)) return [normalizeRuleText(text)];
  if (gameplay === '五行' && isElementList(text)) {
    return [...normalizeRuleText(text).replace(/[,，、。.]/gu, '')];
  }
  if (gameplay === '波色') {
    const compact = normalizeRuleText(text).replace(/[，,、；;/+／|｜]/gu, '');
    if (/^(?:[红蓝绿]波?)+$/u.test(compact)) return [...compact.replace(/波/gu, '')].map(wave => wave + '波');
    const labelled = [...compact.matchAll(/(?:主|防|看好|推荐)[:：]([红蓝绿])波?[。.]?/gu)];
    if (labelled.length && labelled.map(match => match[0]).join('') === compact) return labelled.map(match => match[1] + '波');
  }
  // A combination or a range is a single piece of evidence until its semantics
  // are explicitly defined by the source.
  const separator = gameplay === '生肖号码组合' ? /[，,、；;|｜\s]+/u : /[，,、；;/+／|｜\s]+/u;
  const tokens = text.split(separator).map(normalizeRuleText).filter(Boolean);
  return tokens.flatMap((token) => {
    if (gameplay === '生肖' || gameplay === '前后肖') {
      if (new RegExp(`^[${ZODIAC}]+$`, 'u').test(token)) return [...token];
    }
    if (gameplay === '五行' && /^[金木水火土]+$/u.test(token)) return [...token];
    if (gameplay === '号码' && /^\d{1,2}(?:[.·]\d{1,2})+$/u.test(token)) return token.split(/[.·]/u);
    return [token];
  });
}

/**
 * A label is authoritative when the prediction text is a value of that
 * gameplay.  Numeric predictions are otherwise detected as 号码, which used
 * to turn “尾数: 3、8” and “合数: 3、7” into conflicts.  This check keeps the
 * gameplay shape stable while retaining the actual values as evidence.
 */
function predictionValuesMatchGameplay(gameplay: string, pickText: string): boolean {
  const values = extractValues(pickText, gameplay);
  if (!values.length) return false;
  switch (gameplay) {
    case '大小': return values.every((value) => /^[大小]$/u.test(value));
    case '单双': return values.every((value) => /^[单双]$/u.test(value));
    case '大小单双': return values.every((value) => /^[大小][单双]$/u.test(value));
    case '合数': return values.every((value) => {
      const match = value.match(/^(?:合)?(\d{1,2})(?:合)?$/u);
      return !!match && Number(match[1]) >= 1 && Number(match[1]) <= 13;
    });
    case '合数单双': return values.every((value) => /^(?:合(?:数)?)?[单双]$/u.test(value));
    // Sources commonly write "头数：3、4" / "尾数：3、8" without
    // repeating the unit after every value.  The label already owns the
    // attribute semantics, so accept the bare digit here; conversion still
    // goes through the verified fixed-attribute table below.
    case '头数': return values.every((value) => /^(?:0?[0-4](?:头)?(?:[单双])?)$/u.test(value));
    case '尾数': return values.every((value) => /^(?:0?[0-9](?:尾)?(?:[单双])?)$/u.test(value));
    case '号码': return parseNumberValues(values).length === values.length;
    case '波色': return values.every((value) => /^[红蓝绿]波?$/u.test(value));
    case '半波': return values.every((value) => /^[红蓝绿]波?[单双]$/u.test(value));
    case '波色大小': return values.every((value) => /^[红蓝绿]波?[大小]$/u.test(value));
    case '半半波': return values.every((value) => /^[红蓝绿]波?[大小][单双]$/u.test(value));
    case '生肖': return values.every((value) => new RegExp(`^[${ZODIAC}]+$`, 'u').test(value));
    case '五行': return values.every((value) => /^[金木水火土]+$/u.test(value));
    case '家禽野兽': return values.every((value) => /^(?:家禽|野兽)$/u.test(value));
    case '前后肖': return values.every((value) => new RegExp(`^[${ZODIAC}]+$`, 'u').test(value));
    default: return false;
  }
}

function statusForGameplay(gameplay: string, verifiedCategories: ReadonlySet<string>): { status: RuleRecognitionStatus; reason?: string } {
  if (gameplay === '待识别') return { status: 'unknown', reason: '未识别为受支持的玩法' };
  if (isOtherIdentifiedGameplay(gameplay)) return { status: 'recognized', reason: '其他已识别玩法，号码转换待确认' };
  if (FIXED_CATEGORIES.has(gameplay) || verifiedCategories.has(gameplay)) return { status: 'recognized' };
  return { status: 'pending_review', reason: PENDING_MAPPING_REASONS[gameplay] ?? '规则映射尚未核验' };
}

function isSeoLabel(label: string): boolean {
  const normalized = normalizeRuleText(label);
  return /心水|心经|救世|公式|攻特料|奉送|点将/u.test(normalized)
    || (normalized.length > 32 && /肖|码|波|尾|头|单双|大小/u.test(normalized));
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
  if (!pickText.trim()) {
    return { gameplay: '待识别', subPlay: '待识别', direction: '待核', status: 'unknown', values: [],
      stableKey: '待识别|待识别|待核', reason: '正文缺少预测值' };
  }
  const reviewedLabel = reviewOrganizerDirectionLabel(label, pickText, title);
  if (reviewedLabel?.directionOnly) return {
    gameplay: '待识别', subPlay: reviewedLabel.label, direction: reviewedLabel.direction,
    status: 'pending_review', values: [], stableKey: `待识别|${reviewedLabel.label}|${reviewedLabel.direction}`,
    reason: '方向已确认；组合玩法转换待核验',
  };
  if (reviewedLabel) label = reviewedLabel.label;
  const normalizedLabel = normalizeRuleText(label);
  const normalizedPick = normalizeRuleText(pickText).replace(/\(\?+\)$/u, '');
  // A title may contain unrelated search terms. Only a local label and the
  // prediction value can establish the gameplay and its direction.
  const pickGameplay = detectPickGameplay(normalizedPick);
  const specificPick = ['合数单双', '半半波', '半波', '波色大小', '前后肖', '生肖号码组合', '号码段', '大小单双'].includes(pickGameplay);
  const mixedLabels = /[\/／|｜；;]/u.test(label) && !/^家禽\s*[/／]\s*野兽$/u.test(label);
  const seoLabel = isSeoLabel(label);
  const pickIsZodiac = new RegExp(`^[${ZODIAC}]+$`, 'u').test(normalizedPick);
  // In source labels “三行仲/主一行” and “特码前后为” occur alongside
  // explicit element/group values. The value is required to disambiguate 行
  // and 前后 from unrelated prose.
  const elementValue = /^[金木水火土][金木水火土,，、]*[。.]?$/u.test(normalizedPick);
  const countedElementLabel = /[一二三四两1-5]行/u.test(normalizedLabel) && elementValue;
  const groupedZodiacValue = new RegExp(`^(?:前肖|后肖)\\+[${ZODIAC}]+$`, 'u').test(normalizedPick);
  const detectedLabelGameplay = mixedLabels || seoLabel ? '待识别'
    : countedElementLabel ? '五行'
    : /前后/u.test(normalizedLabel) && groupedZodiacValue ? '前后肖'
    : detectGameplay(normalizedLabel);
  // “五不中/六不中” can carry either numeric or zodiac evidence.  Let the
  // actual body value disambiguate it instead of hard-coding it as 号码.
  const labelGameplay = detectedLabelGameplay === '号码' && /不中/u.test(normalizedLabel) && pickIsZodiac
    ? '生肖' : detectedLabelGameplay;
  const labelGameplayCanonical = canonicalGameplayName(labelGameplay);
  const labelOwnsPrediction = labelGameplayCanonical !== '待识别'
    && predictionValuesMatchGameplay(labelGameplayCanonical, normalizedPick);
  // Explicit composite syntax in the value is more specific than a broad
  // label (例如 “大小” + “大单、小双”), while plain numeric/attribute values
  // remain owned by the label (例如 “尾数” + “3、8”).
  const detected = specificPick
    ? pickGameplay
    : labelOwnsPrediction || labelGameplay !== '待识别' ? labelGameplayCanonical : pickGameplay;
  const gameplay = canonicalGameplayName(detected);
  const direction = mixedLabels || seoLabel ? '待核' : recognizeOrganizerRuleDirection(normalizedLabel);
  const subPlay = stableSubPlay(gameplay, labelGameplay === '待识别' ? '' : normalizedLabel, normalizedPick);
  const values = extractValues(pickText, gameplay);
  const shapeStatus = statusForGameplay(gameplay, verifiedCategories);
  const compatible = labelOwnsPrediction || labelGameplay === pickGameplay || pickGameplay === '待识别'
    || (labelGameplay === '前后肖' && pickGameplay === '生肖')
    || (labelGameplay === '生肖' && pickGameplay === '生肖号码组合' && isZodiacNumberPair(normalizedPick))
    || (labelGameplay === '合数' && pickGameplay === '合数单双')
    || (labelGameplay === '波色' && ['半波', '波色大小', '半半波'].includes(pickGameplay))
    || /^\d{1,2}$/u.test(normalizedPick);
  const conflicting = labelGameplay !== '待识别' && !compatible;
  // 五行 is the category name and does not declare five selected values.
  const elementCount = gameplay === '五行' ? normalizedLabel.match(/([一二三四两1-5])行/u)?.[1] : undefined;
  const elementCounts: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4 };
  const expectedElements = elementCount ? elementCounts[elementCount] ?? Number(elementCount) : undefined;
  const elementCharacters = normalizedPick.replace(/[,，、。.]/gu, '');
  const duplicateElements = gameplay === '五行' && elementValue
    && new Set(elementCharacters).size !== elementCharacters.length;
  // Some source headings omit the play name. An element list can identify a
  // candidate family, but cannot prove the heading's intended rule on its own.
  const unlabelledElements = gameplay === '五行' && isElementList(normalizedPick) && labelGameplay !== '五行';
  const badElementCount = duplicateElements || expectedElements != null
    && (!elementValue || values.length !== expectedElements || new Set(values).size !== values.length);
  const malformedPair = new RegExp(`^[${ZODIAC}]+\\+`, 'u').test(normalizedPick) && !isZodiacNumberPair(normalizedPick);
  const selectedGroup = frontBackGroup(normalizedPick);
  const fixedGroup = normalizedLabel.replace(/前后生肖|前后肖/gu, '').match(/前肖|后肖/u)?.[0];
  const groupConflict = !!selectedGroup && !!fixedGroup && selectedGroup.group !== fixedGroup;
  const pair = gameplay === '生肖号码组合' && isZodiacNumberPair(normalizedPick)
    ? normalizedPick.split('+') : undefined;
  const animalCount = pair ? declaredPlayCount(normalizedLabel, '肖') : undefined;
  const numberCount = pair ? declaredPlayCount(normalizedLabel, '码') : undefined;
  const pairCountConflict = !!pair && ((animalCount != null && animalCount !== pair[0].length)
    || (numberCount != null && numberCount !== pair[1].split(/[,，、.·]/u).length));
  // Alternatives and mixed number/animal strings do not establish a number
  // list, even when the label or the first character suggests 号码.
  const invalidNumberValues = gameplay === '号码' && !parseNumberValues(values).length;
  const uncertain = /[?？]/u.test(pickText) || mixedLabels || seoLabel || conflicting || badElementCount || unlabelledElements || malformedPair || groupConflict || pairCountConflict || invalidNumberValues;
  // Keep the argument for API compatibility. Titles are never prediction evidence.
  void title;
  return {
    gameplay,
    subPlay,
    direction: gameplay === '待识别' ? '待核' : direction,
    status: uncertain && gameplay !== '待识别' ? 'pending_review' : shapeStatus.status,
    values,
    stableKey: `${gameplay}|${subPlay}|${gameplay === '待识别' ? '待核' : direction}`,
    reason: uncertain ? '预测值或标签存在歧义，需核验正文证据' : shapeStatus.reason,
    ...(uncertain ? { evidenceUncertain: true } : {}),
  };
}

/** Pair independently labelled body predictions only when their boundaries align.
 * Slash-separated titles alone never produce multiple plays.
 */
export function recognizeOrganizerRuleEvidence(
  label: string, pickText: string, title = '', verifiedCategories: ReadonlySet<string> = new Set(),
): OrganizerRuleEvidence[] {
  const labels = label.split(/\s*[/／|｜；;]\s*/u).map((part) => part.trim()).filter(Boolean);
  const picks = pickText.split(/\s*[；;\r\n]+\s*/u).map((part) => part.trim()).filter(Boolean);
  const knownLabels = labels.map((part) => detectGameplay(normalizeRuleText(part)) !== '待识别' || /不中/u.test(part));
  const localLabels = labels.every((part, index) => !isSeoLabel(part) && part.length <= 32
    && (knownLabels[index] || /^(?:[鼠牛虎兔龙蛇马羊猴鸡狗猪]+|\d{1,2}(?:[、,，]\d{1,2})*)$/u.test(normalizeRuleText(picks[index] ?? '').replace(/\(\?+\)$/u, ''))));
  // Matching separator counts alone do not establish a pairing. Require each
  // value to have the syntax of its own label, including any declared count.
  const validPair = (part: string, pick: string): boolean => {
    const value = normalizeRuleText(pick).replace(/\s*\(\?+\)$/u, '');
    const tokens = value.split(/[，,、/／|｜]+/u).filter(Boolean);
    if (/[?？]/u.test(value)) return false;
    const detected = detectGameplay(normalizeRuleText(part));
    const compactZodiac = value.replace(/[，,、.·—–-]/gu, '');
    const gameplay = /不中/u.test(part) && new RegExp(`^[${ZODIAC}]+$`, 'u').test(compactZodiac)
      ? '生肖' : detected;
    const count = normalizeRuleText(part).match(/([一二三四五六七八九十两\d]+)(肖|码)/u);
    const countValue = count ? (/^\d+$/u.test(count[1]) ? Number(count[1])
      : ['零','一','二','三','四','五','六','七','八','九','十','十一','十二'].indexOf(count[1].replace('两','二'))) : undefined;
    if (gameplay === '生肖') {
      const compact = value.replace(/[，,、.·—–-]/gu, '');
      return !!compact && new RegExp(`^[${ZODIAC}]+$`, 'u').test(compact)
        && new Set(compact).size === compact.length && (countValue === undefined || countValue === compact.length);
    }
    if (gameplay === '号码') {
      if (!/^\d{1,2}(?:[，,、.·—–-]+\d{1,2})*$/u.test(value)) return false;
      const numbers = value.split(/[，,、.·—–-]+/u).map(Number);
      return numbers.every((number) => number >= 1 && number <= 49)
        && new Set(numbers).size === numbers.length && (countValue === undefined || countValue === numbers.length);
    }
    if (gameplay === '尾数' || gameplay === '头数') {
      const unit = gameplay === '尾数' ? '尾' : '头';
      const limit = gameplay === '尾数' ? 9 : 4;
      return value.split(/[，,、/／|｜]+/u).filter(Boolean).every((token) => {
        const match = token.match(new RegExp(`^(\\d)(?:${unit})?(?:[单双])?$`, 'u'));
        return !!match && Number(match[1]) <= limit;
      });
    }
    if (gameplay === '合数') {
      return value.split(/[，,、/／|｜]+/u).filter(Boolean).every((token) => {
        const match = token.match(/^(?:合)?(\d{1,2})(?:合)?$/u);
        return !!match && Number(match[1]) >= 1 && Number(match[1]) <= 13;
      });
    }
    if (gameplay === '合数单双') return tokens.every((token) => /^(?:合(?:数)?)?[单双]$/u.test(token));
    if (gameplay === '半波') return tokens.every((token) => /^[红蓝绿]波?[单双]$/u.test(token));
    if (gameplay === '波色大小') return tokens.every((token) => /^[红蓝绿]波?[大小]$/u.test(token));
    if (gameplay === '半半波') return tokens.every((token) => /^[红蓝绿]波?[大小][单双]$/u.test(token));
    if (gameplay === '家禽野兽') return tokens.every((token) => /^(?:家禽|野兽)$/u.test(token));
    if (gameplay === '前后肖') {
      return tokens.every((token) => /^(?:前肖|后肖)?[鼠牛虎兔龙蛇马羊猴鸡狗猪]+$/u.test(token));
    }
    if (!tokens.length) return false;
    if (gameplay === '大小单双') return tokens.every((token) => /^[大小][单双]$/u.test(token));
    if (gameplay === '单双') return tokens.every((token) => /^[单双]$/u.test(token));
    if (gameplay === '大小') return tokens.every((token) => /^[大小]$/u.test(token));
    if (gameplay === '波色') return tokens.every((token) => /^[红蓝绿]波?$/u.test(token));
    if (gameplay === '五行') return tokens.every((token) => /^[金木水火土]+$/u.test(token));
    return false;
  };
  const distinctLabels = new Set(labels.map(normalizeRuleText)).size === labels.length;
  if (labels.length < 2 || picks.length < 2 || labels.length !== picks.length || !localLabels
    || !knownLabels.every(Boolean) || !distinctLabels || !labels.every((part, index) => validPair(part, picks[index]))) {
    return [{ label, pickText, shape: recognizeOrganizerRuleShape(label, pickText, title, verifiedCategories) }];
  }
  return labels.map((localLabel, index) => {
    const shape = recognizeOrganizerRuleShape(localLabel, picks[index], '', verifiedCategories);
    if (!knownLabels[index]) {
      // Preserve the paired evidence while leaving an opaque label's direction unconfirmed.
      return { label: localLabel, pickText: picks[index], shape: { ...shape, direction: '待核', status: 'pending_review',
        stableKey: `${shape.gameplay}|${shape.subPlay}|待核`, evidenceUncertain: true, reason: '正文标签方向未核验' } };
    }
    return { label: localLabel, pickText: picks[index], shape };
  });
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
  const predicates: Array<(number: number) => boolean> = [];
  for (const value of values) {
    if (category === '单双' || category === '合数单双') {
      const match = value.match(category === '单双' ? /^([单双])(?:数)?$/u : /^(?:合(?:数)?)?([单双])$/u);
      if (!match) return [];
      predicates.push((number) => resolveFixedAttribute(category, number) === match[1]);
      continue;
    }
    if (category === '合数') {
      const match = value.match(/^(?:合)?(\d{1,2})(?:合)?$/u);
      if (!match || Number(match[1]) < 1 || Number(match[1]) > 13) return [];
      predicates.push((number) => resolveFixedAttribute(category, number) === String(Number(match[1])));
      continue;
    }
    const unit = category === '头数' ? '头' : '尾';
    const match = value.match(new RegExp(`^0?(\\d)(?:${unit})?([单双])?$`, 'u'));
    if (!match || Number(match[1]) > (category === '头数' ? 4 : 9)) return [];
    predicates.push((number) => resolveFixedAttribute(category, number) === match[1]
      && (!match[2] || resolveFixedAttribute('单双', number) === match[2]));
  }
  return Array.from({ length: 49 }, (_, index) => index + 1)
    .filter((number) => predicates.some((predicate) => predicate(number)));
}

/** Resolve each size/parity token against the same number's verified size.
 * A complete explicit composite table may also supply the size boundary.
 */
export function resolveOrganizerSizeParityValues(
  values: readonly string[], rows: readonly NumberAttributeRow[],
): RuleShapeResolution {
  if (!values.length || values.some((value) => !/^[大小][单双]$/u.test(value))) {
    return { numbers: [], status: 'invalid', reason: '大小单双属性值格式不正确' };
  }
  const completeSize = hasCompleteVerifiedAttribute(rows, '大小');
  const completeComposite = hasCompleteVerifiedAttribute(rows, '大小单双');
  if (!completeSize && !completeComposite) {
    return { numbers: [], status: 'pending_review', reason: '号码大小边界未完整核验' };
  }
  const byNumber = new Map<number, string>();
  for (const row of rows) {
    if (!Number.isSafeInteger(row.number) || row.number < 1 || row.number > 49) continue;
    const parity = resolveFixedAttribute('单双', row.number)!;
    const size = row.statuses['大小'] === 'verified' ? row.values['大小'] : undefined;
    const composite = row.statuses['大小单双'] === 'verified' ? row.values['大小单双'] : undefined;
    if ((size != null && !/^[大小]$/u.test(size))
      || (composite != null && (!/^[大小][单双]$/u.test(composite) || !composite.endsWith(parity)))
      || (size != null && composite != null && composite !== size + parity)) {
      return { numbers: [], status: 'pending_review', reason: '大小单双规则证据冲突' };
    }
    const value = completeSize && size ? size + parity : composite;
    if (value) byNumber.set(row.number, value);
  }
  if (byNumber.size !== 49) return { numbers: [], status: 'pending_review', reason: '号码大小边界未完整核验' };
  const selected = new Set(values);
  return { numbers: [...byNumber].filter(([, value]) => selected.has(value)).map(([number]) => number).sort((a, b) => a - b),
    status: 'resolved' };
}

/** Resolve values only when the supplied rows are explicitly verified. */
export function resolveOrganizerRuleShape(shape: OrganizerRuleShape, rows: readonly NumberAttributeRow[] = []): RuleShapeResolution {
  if (shape.evidenceUncertain || shape.direction === '待核') {
    return { numbers: [], status: shape.evidenceUncertain ? 'pending_review' : 'invalid', reason: shape.reason ?? '预测证据尚未确认' };
  }
  if (shape.status === 'unknown') return { numbers: [], status: 'invalid', reason: shape.reason ?? '玩法未知' };
  if (isOtherIdentifiedGameplay(shape.gameplay) || shape.gameplay === '其他') {
    return { numbers: [], status: 'pending_review', reason: '其他已识别玩法缺少独立核验的号码转换依据' };
  }
  if (shape.gameplay === '号码') {
    const numbers = parseNumberValues(shape.values);
    return numbers.length ? { numbers, status: 'resolved' } : { numbers: [], status: 'invalid', reason: '号码为空、越界或格式不正确' };
  }
  if (shape.gameplay === '大小单双') return resolveOrganizerSizeParityValues(shape.values, rows);
  const fixed = resolveFixedValues(shape.gameplay, shape.values);
  if (fixed !== undefined) return fixed.length
    ? { numbers: fixed, status: 'resolved' }
    : { numbers: [], status: 'invalid', reason: '属性值为空、越界或格式不正确' };
  // Composite zodiac/number operators require their own verified definition.
  if (shape.gameplay === '生肖号码组合') {
    return { numbers: [], status: 'pending_review', reason: PENDING_MAPPING_REASONS[shape.gameplay] };
  }
  if (['五行', '前后肖', '号码段'].includes(shape.gameplay) && !hasCompleteVerifiedAttribute(rows, shape.gameplay)) {
    return { numbers: [], status: 'pending_review', reason: pendingMappingReason(shape.gameplay, rows, shape.reason) };
  }
  if (!hasVerifiedAttribute(rows, shape.gameplay)) {
    return { numbers: [], status: 'pending_review', reason: pendingMappingReason(shape.gameplay, rows, shape.reason) };
  }
  if (ANNUAL_CATEGORIES.has(shape.gameplay) && !hasCompleteVerifiedAttribute(rows, shape.gameplay)) {
    return { numbers: [], status: 'pending_review', reason: pendingMappingReason(shape.gameplay, rows, shape.reason) };
  }
  if (shape.gameplay === '前后肖' && (shape.subPlay === '前肖' || shape.subPlay === '后肖')
    && shape.values.length && shape.values.every((value) => new RegExp(`^[${ZODIAC}]$`, 'u').test(value))) {
    const group = numbersForVerifiedAttribute(rows, '前后肖', shape.subPlay);
    const zodiacs = shape.values.map((value) => numbersForVerifiedAttribute(rows, '生肖', value));
    if (!hasCompleteVerifiedAttribute(rows, '生肖') || !group || zodiacs.some((numbers) => !numbers)) {
      return { numbers: [], status: 'pending_review', reason: pendingMappingReason('生肖', rows, '前肖/后肖边界或年度生肖映射未核验') };
    }
    const selected = new Set(zodiacs.flatMap((numbers) => numbers ?? []));
    const numbers = group.filter((number) => selected.has(number));
    return numbers.length ? { numbers, status: 'resolved' } : { numbers: [], status: 'pending_review', reason: '前肖/后肖与生肖交集未核验' };
  }
  if (shape.gameplay === '前后肖' && !['前肖', '后肖'].includes(shape.subPlay)) {
    return { numbers: [], status: 'pending_review', reason: PENDING_MAPPING_REASONS[shape.gameplay] };
  }
  // Every requested value needs evidence. A partial match must remain pending.
  const matches = shape.values.map((value) => numbersForVerifiedAttribute(rows, shape.gameplay, normalizeAttributeValue(shape.gameplay, value)));
  if (matches.some((match) => !match)) {
    return { numbers: [], status: 'pending_review', reason: pendingMappingReason(shape.gameplay, rows, '规则值尚未在已核验号码属性表中找到') };
  }
  const numbers = [...new Set(matches.flatMap((match) => match ?? []))].sort((a, b) => a - b);
  return numbers.length ? { numbers, status: 'resolved' } : { numbers: [], status: 'pending_review', reason: '规则值尚未在已核验号码属性表中找到' };
}

/** Return only series keys whose gameplay is affected by a rule change. */
export function summarizeRuleImpact(rule: Pick<RuleCatalogEntry, 'ruleKey' | 'categoryKey'>, shapes: readonly OrganizerRuleShape[]): RuleImpactSummary {
  const categoryKey = organizerRuleCategory(canonicalGameplayName(rule.categoryKey));
  const affected = new Set<string>();
  const pending = new Set<string>();
  for (const shape of shapes) {
    if (organizerRuleCategory(shape.gameplay) !== categoryKey) continue;
    if (shape.status === 'pending_review') pending.add(shape.stableKey);
    else if (shape.status === 'recognized') affected.add(shape.stableKey);
  }
  return { ruleKey: rule.ruleKey, categoryKey, affectedStableKeys: [...affected].sort(), pendingStableKeys: [...pending].sort() };
}

/** Include both the old and new scope when editing a value or catalog entry.
 * A catalog change can affect all of its values. A value without an identified
 * year cannot be used by the number-attribute builder. */
export type OrganizerRuleChangeScope = RuleValidityScope & {
  scopeType: 'catalog' | 'value';
  /** Old or new mapped value for a value change, when known. */
  value?: string;
};

/** Supply one row per relevant record, including historical records. The key
 * must be the materialized series_key, never a title-only grouping key. */
export interface OrganizerRuleImpactRecord {
  seriesKey: string;
  gameplay: string;
  issueYear?: number | null;
  issueNo?: number | null;
  sourceKey?: string | null;
  effectiveDate?: string | null;
  /** Verified extraction of the prediction values, when available. Omit when
   * the evidence cannot safely exclude a match. */
  values?: readonly string[];
  subPlay?: string;
}

/** Include the underlying columns used by composite predictions. */
export function organizerGameplayDependsOnRule(gameplay: string, category: string): boolean {
  gameplay = canonicalGameplayName(gameplay);
  category = canonicalGameplayName(category);
  if (gameplay === category) return true;
  // Front/back zodiac uses both the source group and the annual zodiac table.
  if (category === '生肖' && gameplay === '前后肖') return true;
  if (category === '单双' && ['大小单双', '头数', '尾数'].includes(gameplay)) return true;
  return category === '大小' && gameplay === '大小单双';
}

/** Select the exact series whose records could use either side of a change.
 * Unknown issue/date bounds are retained only when the known scope does not
 * exclude the record, so a missing prerequisite can be checked again safely. */
export function selectRuleAffectedOrganizerSeriesKeys(
  changes: readonly OrganizerRuleChangeScope[], records: readonly OrganizerRuleImpactRecord[],
): string[] {
  const keys = new Set<string>();
  for (const record of records) {
    if (!record.seriesKey) continue;
    const gameplay = canonicalGameplayName(record.gameplay);
    for (const change of changes) {
      const category = canonicalGameplayName(change.categoryKey);
      if (!organizerGameplayDependsOnRule(gameplay, category)) continue;
      if ((gameplay === category || category === '生肖' && gameplay === '前后肖')
        && change.scopeType === 'value' && change.value?.trim()) {
        const wanted = normalizeAttributeValue(category, change.value);
        const selected = category === '前后肖'
          ? (['前肖', '后肖'].includes(record.subPlay ?? '') ? [record.subPlay!] : undefined)
          : record.values;
        if (selected?.length && !selected.some((value) => normalizeAttributeValue(category, value) === wanted)) continue;
      }
      if (change.sourceKey != null && (!change.sourceKey.trim() || change.sourceKey !== record.sourceKey)) continue;
      if (change.scopeType === 'value' && !isOrganizerRuleYear(change.effectiveYear)) continue;
      if (change.effectiveYear != null && (!isOrganizerRuleYear(change.effectiveYear) || record.issueYear !== change.effectiveYear)) continue;
      const applicability = evaluateOrganizerRuleValidity(change, record.issueYear, {
        issueNo: record.issueNo ?? undefined,
        effectiveDate: record.effectiveDate ?? undefined,
        sourceKey: record.sourceKey ?? undefined,
      });
      if (applicability === 'no') continue;
      keys.add(record.seriesKey);
      break;
    }
  }
  return [...keys].sort();
}
