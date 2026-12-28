import { LOTTERY_ID, nowIso, type Env } from './domain';
import { readEffectiveCurrentIssue } from './current-issue';
import { resolveReverificationPlay } from './draw-reverification';
import { createD1UsageTracker, recordResourceUsage, summarizeD1Usage } from './resource-monitor';
import { parseDrawNumbersJson } from './lottery-verification';
import { D1_MAX_PARAMS, D1_SAFE_BATCH_SIZE, prepareD1BoundStatement, safeParameterChunks } from './d1-safe-batch';
import {
  buildDefaultRuleCatalog,
  buildNumberAttributeRows,
  canonicalGameplayName,
  hasVerifiedAttribute,
  isVerifiedRule,
  numbersForVerifiedAttribute,
  resolveFixedAttribute,
  RULE_LIBRARY_CATEGORIES,
  type NumberAttributeRow,
  type RuleCatalogEntry,
} from './article-organizer-rule-library';
import {
  recognizeOrganizerRuleShape,
  resolveOrganizerRuleShape,
} from './article-organizer-rule-recognition';

const NUMBERS = Array.from({ length: 49 }, (_, index) => index + 1);
const CHINESE_DIGITS = '零一二三四五六七八九';
// Bump this whenever the materialized organizer contract changes. A manual
// run after an upgrade must rebuild the affected result instead of returning
// the previous run as an unchanged no-op.
const ORGANIZER_ALGORITHM_VERSION = 'organizer-v6-unified-verified-attributes-current-frequency';

export type OrganizerDirection = '正选' | '排除' | '不中' | '待核';
export type OrganizerRecognitionStatus = 'recognized' | 'pending_review' | 'conflict';
export type OrganizerRuleVerificationStatus = 'pending_review' | 'verified' | 'disabled';

export const ORGANIZER_RULE_CATEGORIES = RULE_LIBRARY_CATEGORIES;

export interface OrganizerArticle {
  id: number;
  sourceId: number;
  columnId: number;
  columnName: string;
  columnKey?: string;
  categoryKind?: string;
  issueNo: number;
  title: string;
  bodyText: string;
  bodyHtml?: string;
  contentHash: string;
  /** Reserved for sources that expose an author; current articles may omit it. */
  author?: string;
  /** Optional issue identity supplied by a source or the archive date. */
  issueKey?: string;
  issueEpoch?: number;
  issueYear?: number;
  sourceArticleId?: string;
  sourceUrl?: string;
  collectedAt?: string;
  updatedAt?: string;
}

export interface OrganizerRule {
  id?: number;
  ruleType: 'gameplay_alias' | 'title_alias';
  ruleScope?: string;
  verificationStatus?: OrganizerRuleVerificationStatus;
  pattern: string;
  replacement: string;
  gameplay?: string;
}

export interface OrganizerIssueRecord {
  issueNo: number;
  issueKey?: string;
  issueEpoch?: number;
  issueYear?: number;
  articleId?: number;
  mark: 'prediction' | 'observed' | 'missing' | 'unverified' | 'conflict';
  missingKind?: 'not_collected' | 'collection_failure' | 'source_omission';
  pickText: string;
  numbers: number[];
  sourceLabel: string;
  verificationStatus: 'not_applicable' | 'verified_hit' | 'verified_miss' | 'unverified' | 'conflict';
  verifiedHitCount?: number;
  evidenceArticleIds: number[];
}

export interface OrganizerSeriesResult {
  sourceId: number;
  columnId: number;
  columnName: string;
  seriesKey: string;
  rawTitle: string;
  normalizedTitle: string;
  gameplay: string;
  subPlay: string;
  direction: OrganizerDirection;
  recognitionStatus: OrganizerRecognitionStatus;
  reason?: string;
  currentArticleId?: number;
  windowSpan: number;
  realCount: number;
  gapCount: number;
  ready: boolean;
  frequency: Array<{ number: number; count: number }>;
  records: OrganizerIssueRecord[];
}

export interface OrganizerRunResult {
  runId: string;
  currentIssue: number;
  articleCount: number;
  seriesCount: number;
  completed: boolean;
  error?: string;
  changeSummary?: Record<string, number>;
  rowsRead?: number;
  rowsWritten?: number;
  queryCount?: number;
  durationMs?: number;
}

export type OrganizerCollectionStatus = 'queued' | 'running' | 'partial' | 'failed' | 'completed' | 'succeeded' | 'no_update' | 'cancelled' | 'retry_wait' | 'unknown';

export interface OrganizerData {
  currentIssue: number | undefined;
  /** The issue represented by the materialized frequency read model. It may
   * lag behind currentIssue when a new issue has not been organized yet. */
  frequencyIssue?: number;
  lastRun: Record<string, unknown> | null;
  series: Array<Record<string, unknown>>;
  records: Array<Record<string, unknown>>;
  frequency: Array<Record<string, unknown>>;
  rules: Array<Record<string, unknown>>;
  ruleCatalog?: RuleCatalogEntry[];
  numberAttributes?: NumberAttributeRow[];
  currentPredictions: Array<Record<string, unknown>>;
  query?: {
    q: string;
    sourceId: string;
    columnId?: string;
    completeness?: string;
    hits?: string;
    misses?: string;
    gaps?: string;
    hitRateMin?: string;
    hitRateMax?: string;
    currentIssue?: string;
    number?: string;
    seriesId?: string;
    ruleId?: string;
    ruleScope?: string;
    ruleType?: string;
    pattern?: string;
    replacement?: string;
    gameplay?: string;
    verificationStatus?: string;
    ruleYear?: string;
    catalogId?: string;
  };
  availableColumns?: Array<{ id: number; name: string }>;
  automaticEnabled: boolean;
  scopeStats: OrganizerScopeStats;
  message?: string;
}

export interface OrganizerScopeStats {
  rawMaterials: number;
  validTextMaterials: number;
  excludedImageMaterials: number;
  excludedCommentMaterials: number;
  recognizedGameplayCount: number;
  seriesCount: number;
  readySeriesCount: number;
  insufficientSeriesCount: number;
  pendingRecognitionSeriesCount: number;
  windowCoveredSeriesCount?: number;
  actualCompleteTenSeriesCount?: number;
  gapSeriesCount?: number;
  readyForStatisticsSeriesCount?: number;
  pendingRuleSeriesCount?: number;
  pendingDrawSeriesCount?: number;
  unknownSeriesCount?: number;
}

function clean(value: string): string {
  return value.normalize('NFKC')
    .replace(/[碼玛瑪]/g, '码').replace(/殺/g, '杀').replace(/俏/g, '肖')
    .replace(/頭/g, '头').replace(/單/g, '单').replace(/雙/g, '双')
    .replace(/[龍馬雞豬]/g, (char) => '龙马鸡猪'['龍馬雞豬'.indexOf(char)] ?? char)
    .replace(/\s+/g, '');
}

function flat(value: string): string {
  return clean(value).replace(/[\p{P}\p{S}㊣]/gu, '');
}

const COMMENT_COLUMN_PATTERN = /评论|comment|ecomment/i;
const IMAGE_COLUMN_PATTERN = /gallery|image|图库|彩图|刊图|黑白图|漫画|看图|图解|图片|图集/u;
const EFFECTIVE_GAMEPLAY_TEXT_PATTERN = /(?:【[^】]{1,160}】|\d{1,3}\s*(?:码|肖|尾)|[一二三四五六七八九十百两]+\s*(?:码|肖|尾)|平码|特肖|特尾|杀肖|杀码|杀尾|杀大小|不中|单双|大小|家禽|野兽|[红蓝绿](?:波|单|双)|开\s*0?\d{1,2})/u;

export function isOrganizerCommentArticle(article: Pick<OrganizerArticle, 'columnKey' | 'columnName' | 'categoryKind'>): boolean {
  return article.categoryKind === 'comment' || COMMENT_COLUMN_PATTERN.test(`${article.columnKey ?? ''} ${article.columnName}`);
}

function isImageColumn(article: Pick<OrganizerArticle, 'columnKey' | 'columnName' | 'categoryKind'>): boolean {
  return article.categoryKind === 'image' || IMAGE_COLUMN_PATTERN.test(`${article.columnKey ?? ''} ${article.columnName}`);
}

export function hasEffectiveOrganizerText(article: Pick<OrganizerArticle, 'title' | 'bodyText'>): boolean {
  const body = article.bodyText.normalize('NFKC').trim();
  if (!body) return false;
  const withoutTitle = article.title.trim() ? body.split(article.title.trim()).join(' ').trim() : body;
  if (!withoutTitle) return false;
  return EFFECTIVE_GAMEPLAY_TEXT_PATTERN.test(withoutTitle);
}

export function isPureImageOrganizerArticle(article: OrganizerArticle): boolean {
  return isImageColumn(article) && !hasEffectiveOrganizerText(article);
}

export function isEligibleOrganizerArticle(article: OrganizerArticle): boolean {
  if (isOrganizerCommentArticle(article) || !article.bodyText.trim()) return false;
  if (article.categoryKind && !['article', 'image'].includes(article.categoryKind)) return false;
  // Image columns are allowed only when the body contains real gameplay text;
  // a title plus an attached image is not an article for the organizer.
  return !isPureImageOrganizerArticle(article);
}

export function buildOrganizerScopeStats(articles: ReadonlyArray<OrganizerArticle>, series: ReadonlyArray<Record<string, unknown>>): OrganizerScopeStats {
  const nonComments = articles.filter((article) => !isOrganizerCommentArticle(article));
  const eligible = nonComments.filter(isEligibleOrganizerArticle);
  const imageMaterials = nonComments.filter(isPureImageOrganizerArticle);
  const gameplayNames = new Set(series.map((row) => String(row.gameplay ?? '')).filter((value) => value && value !== '待识别'));
  return {
    rawMaterials: nonComments.length,
    validTextMaterials: eligible.length,
    excludedImageMaterials: imageMaterials.length,
    excludedCommentMaterials: articles.length - nonComments.length,
    recognizedGameplayCount: gameplayNames.size,
    seriesCount: series.length,
    readySeriesCount: series.filter((row) => Number(row.isReady ?? 0) === 1 && Number(row.realCount ?? 0) >= 10).length,
    insufficientSeriesCount: series.filter((row) => Number(row.windowSpan ?? 0) < 10).length,
    pendingRecognitionSeriesCount: series.filter((row) => String(row.gameplay ?? '') === '待识别').length,
    windowCoveredSeriesCount: series.filter((row) => Number(row.windowSpan ?? 0) === 10).length,
    actualCompleteTenSeriesCount: series.filter((row) => Number(row.realCount ?? 0) === 10).length,
    gapSeriesCount: series.filter((row) => Number(row.gapCount ?? 0) > 0).length,
    readyForStatisticsSeriesCount: series.filter((row) => Number(row.realCount ?? 0) === 10 && Number(row.isReady ?? 0) === 1).length,
    pendingRuleSeriesCount: series.filter((row) => String(row.recognitionStatus ?? '') === 'pending_review' && String(row.reason ?? '').includes('规则')).length,
    pendingDrawSeriesCount: series.filter((row) => String(row.reason ?? '').includes('开奖')).length,
    unknownSeriesCount: series.filter((row) => String(row.gameplay ?? '') === '待识别').length,
  };
}

export function normalizeOrganizerTitle(title: string, rules: ReadonlyArray<OrganizerRule> = []): string {
  let result = title.normalize('NFKC').trim();
  for (const rule of rules.filter((item: OrganizerRule) => item.ruleType === 'title_alias' && isVerifiedRule(item))) {
    if (!rule.pattern) continue;
    try { result = result.replace(new RegExp(rule.pattern, 'giu'), rule.replacement); } catch { /* invalid rules stay visible in settings */ }
  }
  return result
    .replace(/^\s*(?:20\d{2}年)?第?\s*\d+\s*期\s*[：:]?/u, '')
    .replace(/[【(（]?(?:已免费公开|已更新|已公开|已上料|已发表)[】)）]?[!！]*$/u, '')
    .trim();
}

export interface OrganizerIssueIdentity {
  issueNo: number;
  issueKey: string;
  issueEpoch?: number;
  issueYear?: number;
  order: number;
}

interface BodyBlock extends OrganizerIssueIdentity { label: string; lines: string[] }
interface PredictionCandidate extends OrganizerIssueIdentity { pickText: string; label: string; mark: 'observed' | 'unverified' | 'conflict' }

function issueIdentity(issueNo: number, issueYear?: number, issueEpoch?: number, explicitKey?: string): OrganizerIssueIdentity {
  const year = Number.isSafeInteger(issueYear) && Number(issueYear) > 0 ? Number(issueYear) : undefined;
  const epoch = Number.isSafeInteger(issueEpoch) && Number(issueEpoch) >= 0 ? Number(issueEpoch) : undefined;
  const issueKey = explicitKey?.trim() || (year !== undefined ? `${year}-${issueNo}` : epoch !== undefined ? `epoch-${epoch}-${issueNo}` : String(issueNo));
  const order = year !== undefined ? year * 1000 + issueNo : epoch !== undefined ? epoch * 100000 + issueNo : issueNo;
  return { issueNo, issueKey, issueEpoch: epoch, issueYear: year, order };
}

function articleIssueIdentity(article: OrganizerArticle, issueNo: number, explicitKey?: string, issueYear?: number): OrganizerIssueIdentity {
  return issueIdentity(issueNo, issueYear ?? article.issueYear, article.issueEpoch, issueNo === article.issueNo ? article.issueKey || explicitKey : explicitKey);
}

function getIssueBlocks(article: OrganizerArticle): BodyBlock[] {
  const blocks: BodyBlock[] = [];
  let current: BodyBlock | undefined;
  const lines = article.bodyText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (const line of lines) {
    if (/^(上一篇|下一篇|上篇|下篇)\s*[：:]/u.test(line)) break;
    if (line === article.title.trim()) continue;
    const match = line.match(/^(?:(20\d{2})\s*年)?(?:第\s*)?(\d{1,4})\s*期/u);
    if (match) {
      const parsedIssue = Number(match[2]);
      const inferredYear = match[1] ? Number(match[1]) : article.issueYear && article.issueNo <= 20 && parsedIssue > article.issueNo ? article.issueYear - 1 : article.issueYear;
      current = { ...articleIssueIdentity(article, parsedIssue, undefined, inferredYear), label: line, lines: [] };
      blocks.push(current);
    } else if (current) {
      current.lines.push(line);
    }
  }
  return blocks.filter((block) => block.issueNo > 0);
}

function predictionLabelLikely(label: string): boolean {
  return /杀|特|肖|尾|码|波|单双|大小|家禽|野兽|段|头|行|合|五行|前肖|后肖|生肖|挂牌|平码|不出|必中|绝杀/u.test(label);
}

function extractPredictions(block: BodyBlock | undefined): PredictionCandidate[] {
  if (!block) return [];
  const output: PredictionCandidate[] = [];
  for (const line of [block.label, ...block.lines]) {
    const bracket = line.match(/【([^【】]+)】\s*[=＝]*\s*[开開](.*)$/u);
    if (bracket) {
      output.push({ ...block, pickText: bracket[1].trim(), label: line.slice(0, bracket.index ?? 0), mark: /[?？]/u.test(bracket[2]) ? 'unverified' : 'observed' });
      continue;
    }
    const colon = line.match(/^(.{1,100}?)[：:]\s*(.{1,100})$/u);
    if (!colon || !predictionLabelLikely(colon[1])) continue;
    const pickText = colon[2].replace(/\s*(?:开|開|准|命中|预测|預測)\s*[?？0-9，,、-]*.*$/u, '').trim();
    if (!pickText || /^(?:说明|說明|解释|解釋|拼音|出处|出處|示例|示範)/u.test(colon[1])) continue;
    output.push({ ...block, pickText, label: colon[1], mark: /[?？]|(?:开|開)\s*$/.test(colon[2]) ? 'unverified' : 'observed' });
  }
  const unique = new Map<string, PredictionCandidate>();
  for (const item of output) unique.set(`${item.issueNo}|${clean(item.label)}|${clean(item.pickText)}`, item);
  return [...unique.values()];
}

function extractPrediction(block: BodyBlock | undefined): PredictionCandidate | undefined {
  return extractPredictions(block)[0];
}

function numberWords(value: number): string {
  if (value < 10) return CHINESE_DIGITS[value];
  return value >= 20 ? `${CHINESE_DIGITS[Math.floor(value / 10)]}十${value % 10 ? CHINESE_DIGITS[value % 10] : ''}` : `十${value % 10 ? CHINESE_DIGITS[value % 10] : ''}`;
}

function parseNumbers(value: string): number[] {
  // A three-or-more digit run is normally an issue/date/draw identifier, not
  // a 01–49 prediction list.  Refuse it instead of splitting 356 into 35/6.
  if (/\d{3,}/u.test(value)) return [];
  const numbers = [...value.matchAll(/\d{1,2}/g)].map((match) => Number(match[0]));
  return [...new Set(numbers)].filter((number) => number >= 1 && number <= 49).sort((a, b) => a - b);
}

interface ClassifiedPrediction {
  gameplay: string;
  subPlay: string;
  direction: OrganizerDirection;
  numbers: number[];
  reason?: string;
}

export function classifyOrganizerPrediction(pickText: string, label: string, title: string, rules: ReadonlyArray<OrganizerRule> = [], numberAttributes: readonly NumberAttributeRow[] = []): ClassifiedPrediction {
  const sourceText = flat(`${title} ${label}`);
  let text = sourceText;
  for (const rule of rules.filter((item: OrganizerRule) => item.ruleType === 'gameplay_alias' && isVerifiedRule(item))) {
    if (!rule.pattern) continue;
    try { text = text.replace(new RegExp(rule.pattern, 'giu'), rule.replacement); } catch { /* keep invalid rule pending */ }
  }
  const rawValue = clean(pickText);
  const tokens = rawValue.split(/[，,、/+\/]+/).map((item) => item.trim()).filter(Boolean);
  const value = rawValue.replace(/[，,、.·\-\/+]/g, '');
  const excluded = /杀|不出|绝灭|禁|剔除|排除|干掉|只砍/u.test(text);
  let direction: OrganizerDirection = excluded ? '排除' : '正选';
  let gameplay = '';
  let subPlay = '';
  let numbers: number[] = [];
  let reason: string | undefined;
  // Parse the original tokenized value so separators such as the Chinese
  // enumeration comma do not collapse `03、18、27` into one invalid run.
  // A contiguous three-or-more digit run is still rejected by parseNumbers.
  const digitNumbers = parseNumbers(rawValue);

  const sizeParityTokens = tokens.length > 0 && tokens.every((token) => /^(?:大|小)?(?:单|双)$/u.test(token));
  if (sizeParityTokens) {
    const hasSize = tokens.some((token) => /[大小]/u.test(token));
    const hasParity = tokens.some((token) => /[单双]/u.test(token));
    gameplay = hasSize && hasParity ? '大小单双' : hasSize ? '大小' : '单双';
    subPlay = tokens.join('/');
    const selected = new Set<number>();
    for (const token of tokens) {
      for (const number of NUMBERS) {
        const parity = resolveFixedAttribute('单双', number);
        const parityOk = token.includes('单') ? parity === '单' : token.includes('双') ? parity === '双' : true;
        const sizeValue = token.match(/[大小]/u)?.[0];
        const sizeOk = sizeValue ? numberAttributes.some((row) => row.statuses['大小'] === 'verified' && row.values['大小'] === sizeValue && row.values['单双'] === parity) : true;
        if (parityOk && sizeOk) selected.add(number);
      }
    }
    if (hasSize && !hasVerifiedAttribute(numberAttributes, '大小')) reason = '号码大小边界未核验';
    else numbers = [...selected].sort((a, b) => a - b);
  } else if (tokens.length > 0 && tokens.every((token) => /^[红蓝绿]波$/u.test(token))) {
    gameplay = '波色'; subPlay = tokens.join('/');
    const selected = tokens.flatMap((token) => numbersForVerifiedAttribute(numberAttributes, '波色', token) ?? []);
    if (!selected.length) reason = '波色规则未核验'; else numbers = [...new Set(selected)].sort((a, b) => a - b);
  } else if (tokens.length > 0 && tokens.every((token) => /^\d头$/u.test(token))) {
    gameplay = '头数'; subPlay = tokens.join('/');
    const heads = new Set(tokens.map((token) => Number(token.slice(0, -1))));
    numbers = NUMBERS.filter((number) => heads.has(Number(resolveFixedAttribute('头数', number))));
  } else if (tokens.length > 0 && tokens.every((token) => /^\d{1,2}(?:至|-|~|—)\d{1,2}段$/u.test(token) || /^\d段$/u.test(token))) {
    gameplay = '号码段'; subPlay = tokens.join('/'); reason = '号码段映射规则未核验';
  } else if (tokens.length > 0 && tokens.every((token) => /^[金木水火土]$/u.test(token))) {
    gameplay = '五行'; subPlay = tokens.join('/'); reason = '年度五行映射规则未核验';
  } else if (/^\d+合$/u.test(value)) {
    gameplay = '合数'; subPlay = value;
    const target = value.slice(0, -1);
    numbers = NUMBERS.filter((number) => resolveFixedAttribute('合数', number) === target);
  } else if (/^合[单双]$/u.test(value)) {
    gameplay = '合数单双'; subPlay = value;
    numbers = NUMBERS.filter((number) => resolveFixedAttribute('合数单双', number) === value.slice(1));
  } else if (/^(?:前肖|后肖)[鼠牛虎兔龙蛇马羊猴鸡狗猪]+$/u.test(value) || /^(?:前肖|后肖)\+/.test(rawValue)) {
    gameplay = '前后肖'; subPlay = rawValue; reason = '前后肖规则未核验';
  } else if (/^[鼠牛虎兔龙蛇马羊猴鸡狗猪]+\+\d/.test(rawValue)) {
    gameplay = '生肖号码组合'; subPlay = rawValue; reason = '生肖与号码组合规则未核验';
  } else if (/^\d+(?:头|尾)(?:单|双)$/u.test(value)) {
    gameplay = value.includes('尾') ? '尾数' : '头数'; subPlay = value;
    const match = value.match(/^(\d+)(头|尾)(单|双)$/u);
    if (match) {
      const attribute = match[2] === '头' ? '头数' : '尾数';
      numbers = NUMBERS.filter((number) => resolveFixedAttribute(attribute, number) === match[1] && resolveFixedAttribute('单双', number) === match[3]);
    }
  } else if (/^\d+$/.test(value)) {
    numbers = digitNumbers;
    if (!numbers.length || numbers.some((number) => number < 1 || number > 49) || numbers.length !== digitNumbers.length) reason = '号码为空、越界或重复';
    const group = text.match(/(二中二|三中三|二中一|三中二|一中一)/u)?.[1];
    if (text.includes('不中')) {
      direction = '不中'; gameplay = '不中'; subPlay = `${numberWords(numbers.length)}不中`;
    } else if (group) {
      gameplay = '平码组合'; subPlay = group;
    } else if (excluded) {
      gameplay = '杀码'; subPlay = `杀${numberWords(numbers.length)}码`;
    } else if (/平码|仲平|中平|独平|平特/u.test(text)) {
      gameplay = '平码直列'; subPlay = `平码·${numberWords(numbers.length)}码`;
    } else {
      gameplay = '号码直列'; subPlay = `${numberWords(numbers.length)}码`;
    }
  } else if (/^[鼠牛虎兔龙蛇马羊猴鸡狗猪]+$/u.test(value)) {
    gameplay = '生肖';
    subPlay = `${/平特|平肖|平码肖|仲特平/u.test(text) ? '平特' : '生肖'}·${numberWords(value.length)}肖`;
    const selected = [...new Set([...value].flatMap((zodiac) => numbersForVerifiedAttribute(numberAttributes, '生肖', zodiac) ?? []))];
    if (!selected.length) reason = '年度生肖映射未核验'; else numbers = selected.sort((a, b) => a - b);
  } else if (/^(\d尾)+$/u.test(value)) {
    gameplay = '尾数';
    subPlay = `${gameplay}·${numberWords(digitNumbers.length)}尾`;
    numbers = NUMBERS.filter((number) => digitNumbers.includes(Number(resolveFixedAttribute('尾数', number))));
  } else if (/^[单双]$/u.test(value)) {
    gameplay = '单双'; subPlay = value; numbers = NUMBERS.filter((number) => value === resolveFixedAttribute('单双', number));
  } else if (/^(大|小)$/u.test(value)) {
    gameplay = '大小'; subPlay = value;
    numbers = numbersForVerifiedAttribute(numberAttributes, '大小', value) ?? [];
    if (!numbers.length) reason = '号码大小边界未核验';
  } else if (/^[红蓝绿](?:波)?[大小][单双]$/u.test(value)) {
    gameplay = '半半波'; subPlay = value;
    numbers = numbersForVerifiedAttribute(numberAttributes, '半半波', value.replace('波', '')) ?? [];
    if (!numbers.length) reason = '半半波规则未核验';
  } else if (/^[红蓝绿](?:波)?[大小]$/u.test(value)) {
    gameplay = '波色大小'; subPlay = value;
    numbers = numbersForVerifiedAttribute(numberAttributes, '波色大小', value.replace('波', '')) ?? [];
    if (!numbers.length) reason = '波色大小规则未核验';
  } else if (/^[红蓝绿](?:波)?[单双]$/u.test(value)) {
    const halfwave = /^[红蓝绿](?:波)?[单双]$/u.test(value);
    gameplay = halfwave ? '半波' : '波色'; subPlay = value;
    numbers = numbersForVerifiedAttribute(numberAttributes, '半波', value.replace('波', '')) ?? [];
    if (!numbers.length) reason = '半波规则未核验';
  } else if (/^(家禽|野兽)$/u.test(value)) {
    gameplay = '家禽野兽'; subPlay = value;
    numbers = numbersForVerifiedAttribute(numberAttributes, '家禽野兽', value) ?? [];
    if (!numbers.length) reason = '年度生肖家禽野兽映射未核验';
  } else {
    gameplay = '待识别'; subPlay = '待识别'; direction = '待核'; reason = '未识别为受支持的玩法';
  }
  if (numbers.some((number) => number < 1 || number > 49)) reason = reason ?? '号码超出01至49范围';
  // Direction is a separate dimension.  It must not create names such as
  // “杀生肖” that later become accidental sub-games or stable-key fragments.
  const legacyClassification: ClassifiedPrediction = {
    gameplay: canonicalGameplayName(gameplay),
    subPlay: subPlay || gameplay,
    direction,
    numbers: reason ? [] : numbers,
    reason,
  };

  // C's recognizer is the shared vocabulary boundary for newly supported
  // shapes.  Keep the legacy classifier as the compatibility authority for
  // already-recognized shapes so existing series keys and verified mappings do
  // not churn merely because the recognizer was introduced.
  const sharedShape = recognizeOrganizerRuleShape(text, rawValue);
  if (sharedShape.gameplay === '待识别') return legacyClassification;
  const sharedGameplay = canonicalGameplayName(sharedShape.gameplay);
  const sharedResolution = resolveOrganizerRuleShape(sharedShape, numberAttributes);

  if (legacyClassification.gameplay !== '待识别') {
    if (sharedGameplay !== legacyClassification.gameplay || sharedResolution.status !== 'resolved') {
      return legacyClassification;
    }
    return {
      ...legacyClassification,
      // Only use the shared resolver when it agrees with the existing
      // gameplay.  This keeps the rule-library values authoritative without
      // changing the stable series key or legacy sub-play naming.
      numbers: sharedResolution.numbers,
      reason: undefined,
    };
  }

  if (sharedResolution.status === 'resolved') {
    return {
      gameplay: sharedGameplay,
      subPlay: sharedShape.subPlay || sharedGameplay,
      direction: sharedShape.direction,
      numbers: sharedResolution.numbers,
    };
  }
  return {
    gameplay: sharedGameplay,
    subPlay: sharedShape.subPlay || sharedGameplay,
    direction: sharedShape.direction,
    numbers: [],
    reason: sharedResolution.reason ?? sharedShape.reason,
  };
}

export interface OrganizerDrawResult {
  regularNumbers: number[];
  specialNumber?: number;
  allNumbers: number[];
  positioned: boolean;
  drawDate?: string;
}

type OrganizerDrawValue = number[] | OrganizerDrawResult;

function normalizeDrawValues(values: unknown[]): number[] {
  return [...new Set(values.map(Number).filter((number) => Number.isInteger(number) && number >= 1 && number <= 49))].sort((a, b) => a - b);
}

function parseDrawResult(value: unknown, drawDate?: string): OrganizerDrawResult | undefined {
  const parsed = parseDrawNumbersJson(value);
  if (parsed.status !== 'confirmed' || !parsed.frontSix || parsed.specialNumber === undefined) return undefined;
  return {
    regularNumbers: [...parsed.frontSix],
    specialNumber: parsed.specialNumber,
    allNumbers: [...parsed.orderedNumbers],
    positioned: true,
    drawDate,
  };
}

function stableGroupKey(article: OrganizerArticle, normalizedTitle: string): string {
  const author = flat(article.author ?? '');
  return `${article.sourceId}|${article.columnId}|${flat(normalizedTitle)}${author ? `|author:${author}` : ''}`;
}

function stableSeriesKey(article: OrganizerArticle, normalizedTitle: string, classification: ClassifiedPrediction): string {
  // A series is identified by source, column, normalized title, gameplay and
  // direction. The current prediction value (subPlay) changes every issue and
  // must never create a new series row.
  return `${stableGroupKey(article, normalizedTitle)}|${flat(canonicalGameplayName(classification.gameplay))}|${classification.direction}`;
}

function stableSeriesBaseKey(seriesKey: string): string {
  const directionSeparator = seriesKey.lastIndexOf('|');
  const gameplaySeparator = directionSeparator < 0 ? -1 : seriesKey.lastIndexOf('|', directionSeparator - 1);
  return gameplaySeparator < 0 ? seriesKey : seriesKey.slice(0, gameplaySeparator);
}

function numbersForDraw(record: OrganizerIssueRecord, drawValue: OrganizerDrawValue | undefined, gameplay?: string): number[] {
  if (!drawValue) return [];
  if (Array.isArray(drawValue)) return normalizeDrawValues(drawValue);
  if (!drawValue.positioned) return [];
  const text = `${gameplay ?? ''}${record.sourceLabel}`;
  // 特码 has an explicit seventh-number contract.
  if (/特码/u.test(text)) return drawValue.specialNumber === undefined ? [] : [drawValue.specialNumber];
  // 平码 explicitly excludes the seventh number.
  if (/平码/u.test(text) && !/平特/u.test(text)) return drawValue.regularNumbers;
  // 平特肖/平特尾/特肖/特尾 require a verified rule definition.  Do not
  // silently guess seventh or all-seven semantics from the title.
  if (/平特|特肖|特尾/u.test(text)) return [];
  // Generic number/生肖/属性 predictions are evaluated against all seven
  // numbers only when the caller supplied a positioned draw.
  return drawValue.allNumbers;
}

function verifyRecord(record: OrganizerIssueRecord, drawValue: OrganizerDrawValue | undefined, gameplay?: string, direction: OrganizerDirection = '正选', article?: OrganizerArticle): OrganizerIssueRecord {
  if (record.mark === 'prediction' || record.mark === 'missing') return record;
  if (record.mark === 'conflict') return { ...record, verificationStatus: 'conflict' };
  if (direction === '待核') return { ...record, verificationStatus: 'unverified' };
  const rule = resolveReverificationPlay({ gameplay: gameplay ?? '', subPlay: '', sourceLabel: record.sourceLabel, direction });
  if (!rule || !drawValue || Array.isArray(drawValue) || !drawValue.positioned) return { ...record, verificationStatus: 'unverified' };
  // A result only contributes to the historical rate with evidence predating
  // the draw. Later collected historical text remains unverified for that rate.
  const cutoff = drawValue.drawDate ? Date.parse(`${drawValue.drawDate}T00:00:00+08:00`) : NaN;
  const before = (value?: string) => !!value && /(?:Z|[+-]\d{2}:\d{2})$/u.test(value)
    && Number.isFinite(cutoff) && Date.parse(value) < cutoff;
  if (!before(article?.collectedAt) || !before(article?.updatedAt)) return { ...record, verificationStatus: 'unverified' };
  const drawNumbers = rule.scope === 'front_six' ? drawValue.regularNumbers
    : rule.scope === 'seventh' ? (drawValue.specialNumber === undefined ? [] : [drawValue.specialNumber]) : drawValue.allNumbers;
  if (!drawNumbers.length || !record.numbers.length) return { ...record, verificationStatus: 'unverified' };
  const hitCount = record.numbers.filter((number) => drawNumbers.includes(number)).length;
  const expectedHit = direction === '排除' || direction === '不中' ? hitCount === 0 : hitCount >= rule.requiredHitCount;
  return { ...record, verificationStatus: expectedHit ? 'verified_hit' : 'verified_miss', verifiedHitCount: hitCount };
}

interface ClassifiedArticlePrediction extends OrganizerIssueIdentity {
  article: OrganizerArticle;
  prediction: PredictionCandidate;
  classification: ClassifiedPrediction;
  seriesKey: string;
  articleIds: number[];
}

export function organizeArticleRecords(articles: ReadonlyArray<OrganizerArticle>, currentIssue: number, rules: ReadonlyArray<OrganizerRule> = [], draws: ReadonlyMap<number | string, OrganizerDrawValue> = new Map(), collectionStatuses: ReadonlyMap<string, OrganizerCollectionStatus> = new Map(), numberAttributes: readonly NumberAttributeRow[] = []): OrganizerSeriesResult[] {
  if (!Number.isSafeInteger(currentIssue) || currentIssue <= 0) throw new Error('current_issue_unavailable');
  const deduped = new Map<number, OrganizerArticle>();
  for (const article of articles) {
    if (article.issueNo <= 0 || !article.bodyText.trim()) continue;
    if (article.issueNo > currentIssue && !article.issueYear && !article.issueEpoch) continue;
    deduped.set(article.id, article);
  }
  const candidates: ClassifiedArticlePrediction[] = [];
  for (const article of deduped.values()) {
    const normalizedTitle = normalizeOrganizerTitle(article.title, rules);
    const parsed = getIssueBlocks(article).flatMap((block) => extractPredictions(block));
    const predictions: PredictionCandidate[] = parsed.length || article.issueNo !== currentIssue
      ? parsed
      : [{ ...articleIssueIdentity(article, currentIssue), pickText: '', label: article.title, mark: 'unverified' }];
    for (const prediction of predictions) {
      const classification = classifyOrganizerPrediction(prediction.pickText, prediction.label, normalizedTitle, rules, numberAttributes);
      const identity = articleIssueIdentity(article, prediction.issueNo, prediction.issueKey, prediction.issueYear);
      candidates.push({ ...identity, article, prediction, classification, seriesKey: stableSeriesKey(article, normalizedTitle, classification), articleIds: [article.id] });
    }
  }
  const groups = new Map<string, ClassifiedArticlePrediction[]>();
  for (const candidate of candidates) groups.set(candidate.seriesKey, [...(groups.get(candidate.seriesKey) ?? []), candidate]);
  const output: OrganizerSeriesResult[] = [];
  for (const [seriesKey, group] of groups) {
    const current = group.filter((candidate) => candidate.prediction.issueNo === currentIssue)
      .sort((a, b) => b.article.id - a.article.id)[0]
      ?? [...group].sort((a, b) => b.order - a.order || b.article.id - a.article.id)[0];
    if (!current) continue;
    const byIssue = new Map<string, ClassifiedArticlePrediction>();
    const knownIssues = new Map<string, OrganizerIssueIdentity>();
    for (const candidate of [...group].sort((a, b) => a.order - b.order || a.article.id - b.article.id)) {
      if (candidate.order > current.order || (candidate.order === current.order && candidate.issueNo > currentIssue)) continue;
      knownIssues.set(candidate.issueKey, candidate);
      const existing = byIssue.get(candidate.issueKey);
      if (!existing) {
        byIssue.set(candidate.issueKey, candidate);
        continue;
      }
      const existingPick = clean(existing.prediction.pickText);
      const candidatePick = clean(candidate.prediction.pickText);
      const pickText = existingPick === candidatePick ? existing.prediction.pickText : [existing.prediction.pickText, candidate.prediction.pickText].filter(Boolean).join('；');
      byIssue.set(candidate.issueKey, {
        ...existing,
        article: candidate.article.id >= existing.article.id ? candidate.article : existing.article,
        articleIds: [...new Set([...existing.articleIds, ...candidate.articleIds])],
        prediction: { ...existing.prediction, pickText, label: [existing.prediction.label, candidate.prediction.label].filter(Boolean).join(' / '), mark: existingPick === candidatePick ? existing.prediction.mark : 'conflict' },
        classification: { ...existing.classification, numbers: [...new Set([...existing.classification.numbers, ...candidate.classification.numbers])].sort((a, b) => a - b), reason: existingPick === candidatePick ? existing.classification.reason : '同一期文章内容冲突' },
      });
    }
    const sortedKnown = [...knownIssues.values()].sort((a, b) => a.order - b.order || a.issueNo - b.issueNo);
    const hasExplicitEpoch = sortedKnown.some((item) => item.issueYear !== undefined || item.issueEpoch !== undefined);
    const currentIdentity = issueIdentity(currentIssue, current.issueYear, current.issueEpoch, current.issueNo === current.article.issueNo ? current.article.issueKey : undefined);
    let window: OrganizerIssueIdentity[];
    if (!hasExplicitEpoch) {
      const firstKnown = sortedKnown[0]?.issueNo ?? currentIssue;
      const start = Math.max(firstKnown, currentIssue - 9);
      window = Array.from({ length: Math.max(0, currentIssue - start + 1) }, (_, offset) => issueIdentity(currentIssue - offset)).reverse();
    } else {
      window = sortedKnown.filter((item) => item.order <= currentIdentity.order).slice(-10);
      if (!window.some((item) => item.issueKey === currentIdentity.issueKey)) window = [...window, currentIdentity].sort((a, b) => a.order - b.order).slice(-10);
    }
    const records: OrganizerIssueRecord[] = [];
    for (const issue of [...window].sort((a, b) => b.order - a.order)) {
      const candidate = byIssue.get(issue.issueKey);
      const isCurrent = issue.issueKey === currentIdentity.issueKey || (!hasExplicitEpoch && issue.issueNo === currentIssue);
      if (candidate) {
        const mark = isCurrent ? 'prediction' : candidate.prediction.mark;
        const verificationStatus = isCurrent ? 'not_applicable' : 'unverified';
        const draw = issue.issueYear === undefined ? draws.get(issue.issueKey) ?? draws.get(issue.issueNo)
          : draws.get(`${issue.issueYear}-${issue.issueNo}`) ?? draws.get(issue.issueKey);
        records.push(verifyRecord({ issueNo: issue.issueNo, issueKey: issue.issueKey, issueEpoch: issue.issueEpoch, issueYear: issue.issueYear, articleId: candidate.article.id, mark, pickText: candidate.prediction.pickText, numbers: candidate.classification.numbers, sourceLabel: candidate.prediction.label, verificationStatus, evidenceArticleIds: candidate.articleIds }, draw, candidate.classification.gameplay, candidate.classification.direction, candidate.article));
      } else if (isCurrent) {
        // A new effective issue without a collected article is not a real
        // record. Leave the slot absent so a later collection can add the
        // actual prediction instead of persisting a synthetic placeholder.
        continue;
      } else {
        const collectionStatus = collectionStatuses.get(`${current.article.sourceId}|${current.article.columnId}|${issue.issueNo}`) ?? 'unknown';
        const missingKind = collectionStatus === 'completed' || collectionStatus === 'succeeded' || collectionStatus === 'no_update' ? 'source_omission'
          : collectionStatus === 'failed' || collectionStatus === 'partial' || collectionStatus === 'queued' || collectionStatus === 'running' || collectionStatus === 'cancelled' || collectionStatus === 'retry_wait' ? 'collection_failure'
          : 'not_collected';
        records.push({ issueNo: issue.issueNo, issueKey: issue.issueKey, issueEpoch: issue.issueEpoch, issueYear: issue.issueYear, mark: 'missing', missingKind, pickText: '', numbers: [], sourceLabel: '', verificationStatus: 'unverified', evidenceArticleIds: [] });
      }
    }
    const realCount = records.filter((record) => record.mark !== 'missing').length;
    const gapCount = records.filter((record) => record.mark === 'missing').length;
    const currentCandidate = byIssue.get(currentIdentity.issueKey) ?? current;
    const currentClassification = currentCandidate.classification;
    const frequency = NUMBERS.map((number) => ({ number, count: records.filter((record) => record.mark !== 'missing' && record.mark !== 'prediction' && record.numbers.includes(number)).length })).sort((a, b) => b.count - a.count || a.number - b.number);
    const reason = currentClassification.reason || (records.some((record) => record.mark === 'conflict') ? '同一期文章内容冲突' : undefined);
    const hasCurrentPrediction = records.some((record) => record.issueNo === currentIssue && record.mark === 'prediction');
    output.push({ sourceId: current.article.sourceId, columnId: current.article.columnId, columnName: current.article.columnName, seriesKey, rawTitle: current.article.title, normalizedTitle: normalizeOrganizerTitle(current.article.title, rules), gameplay: currentClassification.gameplay, subPlay: currentClassification.subPlay, direction: currentClassification.direction, recognitionStatus: reason || currentClassification.direction === '待核' ? 'pending_review' : 'recognized', reason, currentArticleId: currentCandidate.article.id, windowSpan: window.length, realCount, gapCount, ready: window.length === 10 && realCount === 10 && hasCurrentPrediction && !reason && currentClassification.numbers.length > 0, frequency, records });
  }
  return output.sort((a, b) => a.columnId - b.columnId || a.normalizedTitle.localeCompare(b.normalizedTitle, 'zh-Hans') || a.gameplay.localeCompare(b.gameplay, 'zh-Hans'));
}

function organizeArticleRecordsLegacy(articles: ReadonlyArray<OrganizerArticle>, currentIssue: number, rules: ReadonlyArray<OrganizerRule> = [], draws: ReadonlyMap<number, OrganizerDrawValue> = new Map(), collectionStatuses: ReadonlyMap<string, OrganizerCollectionStatus> = new Map(), numberAttributes: readonly NumberAttributeRow[] = []): OrganizerSeriesResult[] {
  if (!Number.isSafeInteger(currentIssue) || currentIssue <= 0) throw new Error('current_issue_unavailable');
  const deduped = new Map<string, OrganizerArticle>();
  for (const article of articles) {
    if (article.issueNo > currentIssue || article.issueNo <= 0 || !article.bodyText.trim()) continue;
    deduped.set(`${article.sourceId}|${article.columnId}|${article.issueNo}|${article.id}`, article);
  }
  const groups = new Map<string, OrganizerArticle[]>();
  for (const article of deduped.values()) {
    const key = stableGroupKey(article, normalizeOrganizerTitle(article.title, rules));
    const list = groups.get(key) ?? [];
    list.push(article);
    groups.set(key, list);
  }
  const output: OrganizerSeriesResult[] = [];
  for (const [seriesKey, group] of groups) {
    // A new lottery issue can become effective before every source has
    // published its article for that issue. Keep the series visible during
    // that gap: use the newest article at or before the effective issue as
    // the series anchor and let the record builder emit the current issue as
    // a missing entry. Requiring an exact current-issue article here makes a
    // normal issue rollover erase all previously materialized series.
    const current = group
      .filter((article) => article.issueNo === currentIssue)
      .sort((a, b) => b.id - a.id)[0]
      ?? group
        .filter((article) => article.issueNo <= currentIssue)
        .sort((a, b) => b.issueNo - a.issueNo || b.id - a.id)[0];
    if (!current) continue;
    const normalizedTitle = normalizeOrganizerTitle(current.title, rules);
    const currentBlock = getIssueBlocks(current).find((block) => block.issueNo === currentIssue)
      ?? getIssueBlocks(current)
        .filter((block) => block.issueNo <= currentIssue)
        .sort((a, b) => b.issueNo - a.issueNo)[0];
    const currentPrediction = extractPrediction(currentBlock);
    const classification = currentPrediction ? classifyOrganizerPrediction(currentPrediction.pickText, currentPrediction.label, normalizedTitle, rules, numberAttributes) : { gameplay: '待识别', subPlay: '待识别', direction: '待核' as const, numbers: [], reason: '当期文章没有可识别预测行' };
    const byIssue = new Map<number, { record: OrganizerIssueRecord; article: OrganizerArticle }>();
    let earliestEvidenceIssue: number | undefined;
    for (const article of group.sort((a, b) => a.issueNo - b.issueNo || a.id - b.id)) {
      for (const block of getIssueBlocks(article)) {
        if (block.issueNo > currentIssue) continue;
        const extracted = extractPrediction(block);
        if (!extracted) continue;
        const typed = classifyOrganizerPrediction(extracted.pickText, extracted.label, normalizedTitle, rules, numberAttributes);
        if (typed.gameplay !== classification.gameplay || typed.subPlay !== classification.subPlay || typed.direction !== classification.direction) continue;
        earliestEvidenceIssue = earliestEvidenceIssue === undefined ? block.issueNo : Math.min(earliestEvidenceIssue, block.issueNo);
        if (block.issueNo < currentIssue - 9) continue;
        const existing = byIssue.get(block.issueNo);
        const record: OrganizerIssueRecord = {
          issueNo: block.issueNo, articleId: article.id, mark: block.issueNo === currentIssue ? 'prediction' : extracted.mark,
          pickText: extracted.pickText, numbers: typed.numbers, sourceLabel: extracted.label,
          verificationStatus: block.issueNo === currentIssue ? 'not_applicable' : 'unverified', evidenceArticleIds: [article.id],
        };
        if (!existing) byIssue.set(block.issueNo, { record, article });
        else if (clean(existing.record.pickText) !== clean(record.pickText)) byIssue.set(block.issueNo, { record: { ...existing.record, mark: 'conflict', verificationStatus: 'conflict', evidenceArticleIds: [...new Set([...existing.record.evidenceArticleIds, article.id])] }, article: existing.article });
        else existing.record.evidenceArticleIds.push(article.id);
      }
    }
    const records: OrganizerIssueRecord[] = [];
    const windowSpan = earliestEvidenceIssue === undefined ? 0 : Math.min(10, currentIssue - earliestEvidenceIssue + 1);
    for (let offset = 0; offset < windowSpan; offset += 1) {
      const issue = currentIssue - offset;
      const existing = byIssue.get(issue);
      if (existing) records.push({ ...verifyRecord(existing.record, draws.get(issue), classification.gameplay, classification.direction), evidenceArticleIds: [...new Set(existing.record.evidenceArticleIds)] });
      else if (issue === currentIssue) records.push({ issueNo: issue, mark: 'unverified', pickText: '', numbers: [], sourceLabel: '', verificationStatus: 'unverified', evidenceArticleIds: [] });
      else if (issue < currentIssue) {
        const collectionStatus = collectionStatuses.get(`${current.sourceId}|${current.columnId}|${issue}`) ?? 'unknown';
        const missingKind = collectionStatus === 'completed' || collectionStatus === 'succeeded' || collectionStatus === 'no_update' ? 'source_omission'
          : collectionStatus === 'failed' || collectionStatus === 'partial' || collectionStatus === 'queued' || collectionStatus === 'running' || collectionStatus === 'cancelled' || collectionStatus === 'retry_wait' ? 'collection_failure'
          : 'not_collected';
        records.push({ issueNo: issue, mark: 'missing', missingKind, pickText: '', numbers: [], sourceLabel: '', verificationStatus: 'unverified', evidenceArticleIds: [] });
      }
    }
    const realCount = records.filter((record) => record.mark !== 'missing').length;
    const gapCount = records.filter((record) => record.mark === 'missing').length;
    // The current issue is a prediction, not an observed historical result.
    // Keep it in the ten-issue records, but never let it inflate historical
    // frequency counts. Current numbers are exposed separately by the admin
    // read model below.
    const frequency = NUMBERS.map((number) => ({ number, count: records.filter((record) => record.mark !== 'missing' && record.mark !== 'prediction' && record.numbers.includes(number)).length }))
      .sort((a, b) => b.count - a.count || a.number - b.number);
    const reason = classification.reason || (records.some((record) => record.mark === 'conflict') ? '同一期文章内容冲突' : undefined);
    output.push({ sourceId: current.sourceId, columnId: current.columnId, columnName: current.columnName, seriesKey, rawTitle: current.title, normalizedTitle, gameplay: classification.gameplay, subPlay: classification.subPlay, direction: classification.direction, recognitionStatus: reason || classification.direction === '待核' ? 'pending_review' : 'recognized', reason, currentArticleId: current.id, windowSpan, realCount, gapCount, ready: windowSpan === 10 && !reason && classification.numbers.length > 0, frequency, records });
  }
  return output.sort((a, b) => a.columnId - b.columnId || a.normalizedTitle.localeCompare(b.normalizedTitle, 'zh-Hans'));
}

async function readRules(env: Pick<Env, 'DB'>): Promise<OrganizerRule[]> {
  let rows: { results?: Array<Record<string, unknown>> };
  try {
    // Pending rules remain visible in administration, but are not allowed to
    // affect recognition or derived numbers until explicitly verified.
    rows = await withD1Retry(() => env.DB.prepare(`SELECT id,rule_type AS ruleType,rule_scope AS ruleScope,verification_status AS verificationStatus,pattern,replacement,gameplay FROM article_organizer_rules WHERE is_enabled=1 AND verification_status='verified' ORDER BY sort_order,id`).all<Record<string, unknown>>());
  } catch {
    rows = await withD1Retry(() => env.DB.prepare(`SELECT id,rule_type AS ruleType,pattern,replacement,gameplay FROM article_organizer_rules WHERE is_enabled=1 ORDER BY sort_order,id`).all<Record<string, unknown>>());
  }
  return (rows.results ?? []).map((row) => ({
    id: row.id == null ? undefined : Number(row.id),
    ruleType: String(row.ruleType) as OrganizerRule['ruleType'],
    ruleScope: row.ruleScope == null ? undefined : String(row.ruleScope),
    verificationStatus: row.verificationStatus == null ? undefined : String(row.verificationStatus) as OrganizerRuleVerificationStatus,
    pattern: String(row.pattern), replacement: String(row.replacement), gameplay: row.gameplay == null ? undefined : String(row.gameplay),
  }));
}

type OrganizerRuleCatalogRead = { catalog: RuleCatalogEntry[]; numberAttributes: NumberAttributeRow[] };

async function readOrganizerRuleCatalog(env: Pick<Env, 'DB'>, year?: number): Promise<OrganizerRuleCatalogRead> {
  try {
    const catalogRows = await withD1Retry(() => env.DB.prepare(`SELECT id,rule_key AS ruleKey,category_key AS categoryKey,display_name AS name,rule_kind AS kind,verification_status AS verificationStatus,is_enabled AS isEnabled,version,source_reference AS sourceReference,notes,updated_at AS updatedAt FROM article_organizer_rule_catalog ORDER BY category_key,rule_key`).all<Record<string, unknown>>());
    const valueRows = await withD1Retry(() => env.DB.prepare(`SELECT v.rule_id AS ruleId,c.category_key AS categoryKey,c.rule_kind AS kind,c.verification_status AS catalogVerificationStatus,c.is_enabled AS catalogEnabled,v.effective_year AS effectiveYear,v.effective_issue_from AS effectiveIssueFrom,v.effective_issue_to AS effectiveIssueTo,v.effective_date_from AS effectiveDateFrom,v.effective_date_to AS effectiveDateTo,v.number,v.value AS name,v.verification_status AS verificationStatus,v.source_reference AS sourceReference,v.notes
      FROM article_organizer_rule_values v JOIN article_organizer_rule_catalog c ON c.id=v.rule_id ORDER BY c.category_key,v.effective_year,v.number`).all<Record<string, unknown>>());
    const catalog = (catalogRows.results ?? []).map((row) => ({
      id: Number(row.id), ruleKey: String(row.ruleKey ?? ''), categoryKey: String(row.categoryKey ?? ''), name: String(row.name ?? ''),
      kind: String(row.kind ?? 'source_custom') as RuleCatalogEntry['kind'],
      verificationStatus: String(row.verificationStatus ?? 'pending_review') as RuleCatalogEntry['verificationStatus'],
      isEnabled: Number(row.isEnabled ?? 0) === 1, version: String(row.version ?? 'v1'),
      sourceReference: String(row.sourceReference ?? ''), notes: String(row.notes ?? ''),
    }));
    const values = (valueRows.results ?? []).map((row) => ({
      ruleKey: `value.${Number(row.ruleId)}`, categoryKey: String(row.categoryKey ?? ''), name: String(row.name ?? ''),
      kind: String(row.kind ?? 'source_custom') as RuleCatalogEntry['kind'],
      verificationStatus: String(row.catalogVerificationStatus ?? '') === 'verified' && Number(row.catalogEnabled ?? 0) === 1 ? String(row.verificationStatus ?? 'pending_review') as RuleCatalogEntry['verificationStatus'] : 'pending_review',
      isEnabled: Number(row.catalogEnabled ?? 0) === 1, version: 'value', sourceReference: String(row.sourceReference ?? ''), notes: String(row.notes ?? ''),
      effectiveYear: row.effectiveYear == null ? undefined : Number(row.effectiveYear),
      effectiveIssueFrom: row.effectiveIssueFrom == null ? undefined : Number(row.effectiveIssueFrom),
      effectiveIssueTo: row.effectiveIssueTo == null ? undefined : Number(row.effectiveIssueTo),
      effectiveDateFrom: row.effectiveDateFrom == null ? undefined : String(row.effectiveDateFrom),
      effectiveDateTo: row.effectiveDateTo == null ? undefined : String(row.effectiveDateTo),
      number: row.number == null ? undefined : Number(row.number),
    }));
    return { catalog: catalog.length ? catalog : buildDefaultRuleCatalog(), numberAttributes: buildNumberAttributeRows(values, year) };
  } catch {
    // The read model remains compatible with a local database frozen before
    // 0029, while clearly showing all non-arithmetic attributes as pending.
    const catalog = buildDefaultRuleCatalog();
    return { catalog, numberAttributes: buildNumberAttributeRows([], year) };
  }
}

async function readCurrentOrganizerRuleYear(env: Pick<Env, 'DB'>): Promise<number | undefined> {
  try {
    const row = await withD1Retry(() => env.DB.prepare(`SELECT CAST(strftime('%Y', effective_at) AS INTEGER) AS year
      FROM collection_issue_state WHERE lottery_id=? LIMIT 1`).bind(LOTTERY_ID).first<{ year?: number | null }>());
    const year = Number(row?.year);
    return Number.isSafeInteger(year) && year >= 2000 && year <= 2100 ? year : undefined;
  } catch { return undefined; }
}

type OrganizerArticleSelection = { articleIds?: readonly number[]; seriesKeys?: readonly string[]; issueOnly?: number; minIssue?: number };

async function readPendingOrganizerSeriesKeys(env: Pick<Env, 'DB'>): Promise<string[]> {
  const rows = await withD1Retry(() => env.DB.prepare(`SELECT source_id AS sourceId,column_id AS columnId,normalized_title AS normalizedTitle
    FROM article_organizer_series
    WHERE gameplay='待识别' OR recognition_status IN ('pending_review','conflict')`).all<Record<string, unknown>>());
  return [...new Set((rows.results ?? []).flatMap((row) => {
    const sourceId = Number(row.sourceId);
    const columnId = Number(row.columnId);
    if (!Number.isSafeInteger(sourceId) || !Number.isSafeInteger(columnId)) return [];
    return [`${sourceId}|${columnId}|${flat(String(row.normalizedTitle ?? ''))}`];
  }))];
}

async function readArticles(env: Pick<Env, 'DB'>, currentIssue: number, selection: OrganizerArticleSelection = {}): Promise<OrganizerArticle[]> {
  // Most rows have source_column_id populated by the ingest ledger migration.
  // Keep that path independent from the legacy fallback: a correlated ledger
  // lookup in the main query causes D1 to rescan the ledger for every article
  // and can exhaust the free-tier row-read budget before整理 starts.
  const articleIds = [...new Set((selection.articleIds ?? []).filter((value) => Number.isSafeInteger(value) && value > 0))];
  const seriesKeys = [...new Set((selection.seriesKeys ?? []).filter((value) => value.length > 0))];
  if (selection.articleIds && !articleIds.length) return [];
  if (selection.seriesKeys && !seriesKeys.length) return [];
  // Each selector contributes to an OR. Query article and series chunks
  // independently, attaching issue predicates once. This avoids a Cartesian
  // product of chunks while preserving the union of matching articles.
  const fixedParams = 2 + (selection.issueOnly === undefined ? 0 : 1) + (selection.minIssue === undefined ? 0 : 1);
  const selections: Array<{ sql: string; params: unknown[] }> = [];
  for (const chunk of safeParameterChunks(articleIds, { fixedParams, paramsPerRow: 1 })) {
    selections.push({ sql: `a.id IN (${chunk.map(() => '?').join(',')})`, params: chunk });
  }
  for (const chunk of safeParameterChunks(seriesKeys, { fixedParams, paramsPerRow: 2 })) {
    selections.push({ sql: chunk.map(() => `(oi.series_key=? OR instr(oi.series_key, ? || '|')=1)`).join(' OR '), params: chunk.flatMap((key) => [key, key]) });
  }
  if (!selections.length) selections.push({ sql: '', params: [] });
  const first = selections[0];
  const issueParts: string[] = first.sql ? [first.sql] : [];
  if (selection.issueOnly !== undefined) { issueParts.push('a.issue_no=?'); first.params.push(selection.issueOnly); }
  if (selection.minIssue !== undefined) { issueParts.push('a.issue_no>=?'); first.params.push(selection.minIssue); }
  first.sql = issueParts.join(' OR ');
  if (!first.sql && (selection.articleIds !== undefined || selection.seriesKeys !== undefined)) return [];
  if (!selections.length) {
    if (selection.articleIds !== undefined || selection.seriesKeys !== undefined) return [];
    selections.push({ sql: '', params: [] });
  }
  const boundRows = new Map<number, Record<string, unknown>>();
  for (const selected of selections) {
    const selectionSql = selected.sql ? `AND (${selected.sql})` : '';
    const rows = await withD1Retry(() => prepareD1BoundStatement(env.DB, `SELECT a.id,a.source_id AS sourceId,
        a.source_column_id AS columnId,sc.name AS columnName,sc.column_key AS columnKey,sc.rules_json AS rulesJson,
        cat.kind AS categoryKind,a.issue_no AS issueNo,CAST(strftime('%Y',a.archive_date) AS INTEGER) AS issueYear,
        a.source_article_id AS sourceArticleId,a.source_url AS sourceUrl,a.collected_at AS collectedAt,a.updated_at AS updatedAt,a.title,a.body_text AS bodyText,a.body_html AS bodyHtml,a.content_hash AS contentHash
      FROM articles a
      JOIN sources s ON s.id=a.source_id
      JOIN source_columns sc ON sc.id=a.source_column_id
      LEFT JOIN article_organizer_inputs oi ON oi.article_id=a.id
      LEFT JOIN categories cat ON cat.id=a.category_id
      WHERE a.source_column_id IS NOT NULL AND a.is_deleted=0
        AND (a.lottery_id=? OR (a.lottery_id IS NULL AND s.lottery_id=?))
        AND a.issue_no > 0
        ${selectionSql}
        ORDER BY a.collected_at,a.issue_no,a.id`, [LOTTERY_ID, LOTTERY_ID, ...selected.params]).all<Record<string, unknown>>());
    for (const row of rows.results ?? []) boundRows.set(Number(row.id), row);
  }

  // Only legacy rows without a materialized source-column link need the
  // compatibility lookup. It is intentionally a separate, much smaller query.
  const legacyRows = new Map<number, Record<string, unknown>>();
  const legacyExists = await withD1Retry(() => env.DB.prepare(`SELECT EXISTS(
      SELECT 1 FROM articles a JOIN sources s ON s.id=a.source_id
      WHERE a.source_column_id IS NULL AND a.is_deleted=0 AND a.issue_no > 0
        AND (a.lottery_id=? OR (a.lottery_id IS NULL AND s.lottery_id=?))
    ) AS hasLegacy`).bind(LOTTERY_ID, LOTTERY_ID).first<{ hasLegacy: number }>());
  if (Number(legacyExists?.hasLegacy ?? 0) === 1) {
    for (const selected of selections) {
      const selectionSql = selected.sql ? `AND (${selected.sql})` : '';
      const rows = await withD1Retry(() => prepareD1BoundStatement(env.DB, `SELECT a.id,a.source_id AS sourceId,
        legacy.column_id AS columnId,sc.name AS columnName,sc.column_key AS columnKey,sc.rules_json AS rulesJson,
        cat.kind AS categoryKind,
        a.issue_no AS issueNo,CAST(strftime('%Y',a.archive_date) AS INTEGER) AS issueYear,
        a.source_article_id AS sourceArticleId,a.source_url AS sourceUrl,a.collected_at AS collectedAt,a.updated_at AS updatedAt,a.title,a.body_text AS bodyText,a.body_html AS bodyHtml,a.content_hash AS contentHash,
        s.lottery_id AS lotteryId
      FROM articles a
      JOIN sources s ON s.id=a.source_id
      JOIN (
        SELECT source_id,source_article_id,column_id
        FROM (
          SELECT l.source_id,l.source_article_id,l.column_id,
            ROW_NUMBER() OVER (PARTITION BY l.source_id,l.source_article_id
              ORDER BY l.updated_at DESC,l.ingest_idempotency_key DESC) AS rowNumber
          FROM collector_ingest_ledger l
          WHERE l.status='committed' AND l.column_id IS NOT NULL
        ) ranked
        WHERE rowNumber=1
      ) legacy ON legacy.source_id=a.source_id AND legacy.source_article_id=a.source_article_id
      JOIN source_columns sc ON sc.id=legacy.column_id
      LEFT JOIN article_organizer_inputs oi ON oi.article_id=a.id
      LEFT JOIN categories cat ON cat.id=a.category_id
      WHERE a.source_column_id IS NULL AND a.is_deleted=0 AND a.issue_no > 0
        AND (a.lottery_id=? OR (a.lottery_id IS NULL AND s.lottery_id=?))
        ${selectionSql}
      ORDER BY a.collected_at,a.issue_no,a.id`, [LOTTERY_ID, LOTTERY_ID, ...selected.params]).all<Record<string, unknown>>());
      for (const row of rows.results ?? []) legacyRows.set(Number(row.id), row);
    }
  }

  const byArticleOrder = (a: Record<string, unknown>, b: Record<string, unknown>): number => {
    const aTime = String(a.collectedAt ?? '');
    const bTime = String(b.collectedAt ?? '');
    return (aTime < bTime ? -1 : aTime > bTime ? 1 : 0) || Number(a.issueNo) - Number(b.issueNo) || Number(a.id) - Number(b.id);
  };
  const rows = [...[...boundRows.values()].sort(byArticleOrder), ...[...legacyRows.values()].sort(byArticleOrder)];
  return rows.flatMap((row) => {
    const sourceId = Number(row.sourceId); const columnId = Number(row.columnId); const issueNo = Number(row.issueNo);
    if (![sourceId, columnId, issueNo].every(Number.isSafeInteger) || issueNo <= 0) return [];
    const issueYear = Number(row.issueYear);
    return [{ id: Number(row.id), sourceId, columnId, columnName: String(row.columnName ?? ''), columnKey: String(row.columnKey ?? ''), categoryKind: row.categoryKind == null ? undefined : String(row.categoryKind), issueNo, issueYear: Number.isSafeInteger(issueYear) && issueYear > 0 ? issueYear : undefined, sourceArticleId: String(row.sourceArticleId ?? ''), sourceUrl: String(row.sourceUrl ?? ''), collectedAt: String(row.collectedAt ?? ''), updatedAt: String(row.updatedAt ?? ''), title: String(row.title ?? ''), bodyText: String(row.bodyText ?? ''), bodyHtml: String(row.bodyHtml ?? ''), contentHash: String(row.contentHash ?? '') }];
  });
}

async function readOrganizerSeriesKeys(env: Pick<Env, 'DB'>): Promise<string[]> {
  const rows = await withD1Retry(() => env.DB.prepare('SELECT series_key AS seriesKey FROM article_organizer_series').all<{ seriesKey: string }>());
  return [...new Set((rows.results ?? []).map((row) => String(row.seriesKey)).filter(Boolean))];
}

async function readCurrentOrganizerArticleIds(env: Pick<Env, 'DB'>, currentIssue: number): Promise<number[]> {
  const rows = await withD1Retry(() => env.DB.prepare(`SELECT a.id FROM articles a JOIN sources s ON s.id=a.source_id
    WHERE a.is_deleted=0 AND a.issue_no=? AND (a.lottery_id=? OR (a.lottery_id IS NULL AND s.lottery_id=?))`).bind(currentIssue, LOTTERY_ID, LOTTERY_ID).all<{ id: number }>());
  return [...new Set((rows.results ?? []).map((row) => Number(row.id)).filter((value) => Number.isSafeInteger(value) && value > 0))];
}

async function readDraws(env: Pick<Env, 'DB'>, _currentIssue: number): Promise<Map<number | string, OrganizerDrawValue>> {
  const rows = await withD1Retry(() => env.DB.prepare(`SELECT issue_no AS issueNo,issue_year AS issueYear,draw_date AS drawDate,numbers_json AS numbersJson FROM draw_results WHERE lottery_id=? AND source_verified=1 ORDER BY draw_date DESC LIMIT 12`).bind(LOTTERY_ID).all<Record<string, unknown>>());
  const draws = new Map<number | string, OrganizerDrawValue>();
  for (const row of rows.results ?? []) {
    const issueNo = Number(row.issueNo); const numbers = parseDrawResult(row.numbersJson, String(row.drawDate ?? ''));
    if (!Number.isSafeInteger(issueNo) || !numbers) continue;
    const year = Number(row.issueYear);
    if (Number.isSafeInteger(year) && year > 0) draws.set(`${year}-${issueNo}`, numbers);
  }
  return draws;
}

async function readCollectionStatuses(env: Pick<Env, 'DB'>, currentIssue: number): Promise<Map<string, OrganizerCollectionStatus>> {
  try {
    const rows = await withD1Retry(() => env.DB.prepare(`SELECT source_id AS sourceId,column_id AS columnId,status,json_extract(payload_json,'$.currentIssue') AS issueNo
      FROM collection_tasks WHERE column_id IS NOT NULL AND json_extract(payload_json,'$.currentIssue') BETWEEN ? AND ? ORDER BY updated_at DESC`).bind(currentIssue - 9, currentIssue).all<Record<string, unknown>>());
    const statuses = new Map<string, OrganizerCollectionStatus>();
    for (const row of rows.results ?? []) {
      const sourceId = Number(row.sourceId); const columnId = Number(row.columnId); const issueNo = Number(row.issueNo);
      if (!Number.isSafeInteger(sourceId) || !Number.isSafeInteger(columnId) || !Number.isSafeInteger(issueNo) || statuses.has(`${sourceId}|${columnId}|${issueNo}`)) continue;
      const status = String(row.status) as OrganizerCollectionStatus;
      statuses.set(`${sourceId}|${columnId}|${issueNo}`, ['queued','running','partial','failed','completed','succeeded','no_update','cancelled','retry_wait'].includes(status) ? status : 'unknown');
    }
    return statuses;
  } catch {
    return new Map();
  }
}

type OrganizerInputCheckpoint = {
  articleId: number;
  sourceId: number;
  columnId: number;
  issueNo: number;
  issueKey: string;
  issueEpoch?: number;
  issueYear?: number;
  contentHash: string;
  seriesKey: string | null;
  isComment: number;
  isPureImage: number;
  isEligible: number;
};

function buildOrganizerInputCheckpoints(candidates: ReadonlyArray<OrganizerArticle>, results: ReadonlyArray<OrganizerSeriesResult>, rules: ReadonlyArray<OrganizerRule> = []): OrganizerInputCheckpoint[] {
  return candidates.map((article) => ({
    articleId: article.id,
    sourceId: article.sourceId,
    columnId: article.columnId,
    issueNo: article.issueNo,
    issueKey: article.issueKey ?? issueIdentity(article.issueNo, article.issueYear, article.issueEpoch).issueKey,
    issueEpoch: article.issueEpoch,
    issueYear: article.issueYear,
    contentHash: article.contentHash,
    isComment: isOrganizerCommentArticle(article) ? 1 : 0,
    isPureImage: isPureImageOrganizerArticle(article) ? 1 : 0,
    isEligible: isEligibleOrganizerArticle(article) ? 1 : 0,
    // One article can now produce several gameplay series. Store the stable
    // article/title key here rather than picking whichever series happened to
    // be visited last; incremental reads expand this key to all gameplay
    // variants below.
    seriesKey: isEligibleOrganizerArticle(article) ? stableGroupKey(article, normalizeOrganizerTitle(article.title, rules)) : null,
  }));
}

async function readDuplicateOrganizerSeriesKeys(env: Pick<Env, 'DB'>): Promise<string[]> {
  const rows = await withD1Retry(() => env.DB.prepare(`SELECT source_id AS sourceId,column_id AS columnId,normalized_title AS normalizedTitle
    FROM article_organizer_series
    GROUP BY source_id,column_id,normalized_title,gameplay,direction
    HAVING COUNT(*)>1`).all<Record<string, unknown>>());
  return [...new Set((rows.results ?? []).flatMap((row) => {
    const sourceId = Number(row.sourceId);
    const columnId = Number(row.columnId);
    if (!Number.isSafeInteger(sourceId) || !Number.isSafeInteger(columnId)) return [];
    return [`${sourceId}|${columnId}|${flat(String(row.normalizedTitle ?? ''))}`];
  }))];
}

async function readRuleAffectedOrganizerSeriesKeys(env: Pick<Env, 'DB'>, since?: string | null): Promise<string[]> {
  if (!since) return [];
  const rules = await withD1Retry(() => env.DB.prepare(`SELECT rule_type AS ruleType,pattern,gameplay
    FROM article_organizer_rules WHERE updated_at>? AND is_enabled=1`).bind(since).all<Record<string, unknown>>());
  let catalogRules: Array<Record<string, unknown>> = [];
  try {
    const result = await withD1Retry(() => env.DB.prepare(`SELECT category_key AS categoryKey,verification_status AS verificationStatus,is_enabled AS isEnabled
      FROM article_organizer_rule_catalog WHERE updated_at>?`).bind(since).all<Record<string, unknown>>());
    catalogRules = result.results ?? [];
  } catch { /* 0029 is not present in an older isolated fixture */ }
  if (!(rules.results ?? []).length && !catalogRules.length) return [];
  const series = await withD1Retry(() => env.DB.prepare(`SELECT source_id AS sourceId,column_id AS columnId,normalized_title AS normalizedTitle,raw_title AS rawTitle,gameplay,recognition_status AS recognitionStatus
    FROM article_organizer_series`).all<Record<string, unknown>>());
  const keys = new Set<string>();
  for (const row of series.results ?? []) {
    const sourceId = Number(row.sourceId); const columnId = Number(row.columnId);
    if (!Number.isSafeInteger(sourceId) || !Number.isSafeInteger(columnId)) continue;
    const title = `${String(row.normalizedTitle ?? '')} ${String(row.rawTitle ?? '')}`;
    const matches = (rules.results ?? []).some((rule) => {
      const gameplay = String(rule.gameplay ?? '').trim();
      if (gameplay && gameplay === String(row.gameplay ?? '')) return true;
      if (String(row.recognitionStatus ?? '') !== 'recognized') return true;
      const pattern = String(rule.pattern ?? '').trim();
      if (!pattern) return false;
      try { return new RegExp(pattern, 'iu').test(title); } catch { return title.includes(pattern); }
    });
    const catalogMatches = catalogRules.some((rule) => Number(rule.isEnabled ?? 0) === 1 && String(rule.verificationStatus ?? '') === 'verified' && (String(rule.categoryKey ?? '') === canonicalGameplayName(String(row.gameplay ?? '')) || String(rule.categoryKey ?? '') === '其他'));
    if (matches || catalogMatches) keys.add(`${sourceId}|${columnId}|${flat(String(row.normalizedTitle ?? ''))}`);
  }
  return [...keys];
}

type OrganizerChangeState = {
  known: boolean;
  changed: number;
  articleIds: number[];
  seriesKeys: string[];
  deletedArticleIds: number[];
  rulesChanged: boolean;
};

async function readOrganizerChangeState(env: Pick<Env, 'DB'>, currentIssue: number, previousFinishedAt?: string | null): Promise<OrganizerChangeState> {
  const inputs = await prepareD1BoundStatement(env.DB, "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", ['article_organizer_inputs']).first();
  if (!inputs) return { known: false, changed: 1, articleIds: [], seriesKeys: [], deletedArticleIds: [], rulesChanged: true };
  const catalog = await prepareD1BoundStatement(env.DB, "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", ['article_organizer_rule_catalog']).first();
    const checkpoint = await env.DB.prepare(`SELECT
      EXISTS(SELECT 1 FROM article_organizer_inputs LIMIT 1) AS hasCheckpoints,
      EXISTS(SELECT 1 FROM article_organizer_inputs WHERE is_eligible=1 AND series_key IS NULL) AS unmappedEligible
    `).first<{ hasCheckpoints: number; unmappedEligible: number }>();
    const changedRows = await env.DB.prepare(`SELECT a.id AS articleId,i.series_key AS previousSeriesKey
      FROM articles a JOIN sources s ON s.id=a.source_id
      LEFT JOIN article_organizer_inputs i ON i.article_id=a.id
      WHERE a.source_column_id IS NOT NULL AND a.issue_no > 0 AND a.is_deleted=0
        AND (a.lottery_id=? OR (a.lottery_id IS NULL AND s.lottery_id=?))
        AND (i.article_id IS NULL OR i.content_hash<>a.content_hash OR i.updated_checkpoint_at<a.updated_at)
      UNION ALL
      SELECT a.id AS articleId,i.series_key AS previousSeriesKey
      FROM articles a JOIN sources s ON s.id=a.source_id
      LEFT JOIN article_organizer_inputs i ON i.article_id=a.id
      WHERE a.source_column_id IS NULL AND a.issue_no > 0 AND a.is_deleted=0
        AND (a.lottery_id=? OR (a.lottery_id IS NULL AND s.lottery_id=?))
        AND (i.article_id IS NULL OR i.content_hash<>a.content_hash OR i.updated_checkpoint_at<a.updated_at)`).bind(LOTTERY_ID, LOTTERY_ID, LOTTERY_ID, LOTTERY_ID).all<{ articleId: number; previousSeriesKey: string | null }>();
    const deletedRows = await env.DB.prepare(`SELECT i.article_id AS articleId,i.series_key AS previousSeriesKey
      FROM article_organizer_inputs i LEFT JOIN articles a ON a.id=i.article_id
      WHERE a.id IS NULL OR a.is_deleted=1`).all<{ articleId: number; previousSeriesKey: string | null }>();
    const ruleRow = catalog ? await env.DB.prepare(`SELECT MAX(changed) AS changed FROM (
      SELECT EXISTS(SELECT 1 FROM article_organizer_rules WHERE updated_at>COALESCE(?,'')) AS changed
      UNION ALL
      SELECT EXISTS(SELECT 1 FROM article_organizer_rule_catalog WHERE updated_at>COALESCE(?,'')) AS changed
    )`).bind(previousFinishedAt ?? null, previousFinishedAt ?? null).first<{ changed: number }>()
      : await env.DB.prepare('SELECT EXISTS(SELECT 1 FROM article_organizer_rules WHERE updated_at>COALESCE(?,\'\')) AS changed').bind(previousFinishedAt ?? null).first<{ changed: number }>();
    const articleIds = [...new Set((changedRows.results ?? []).map((row) => Number(row.articleId)).filter((value) => Number.isSafeInteger(value) && value > 0))];
    const deletedArticleIds = [...new Set((deletedRows.results ?? []).map((row) => Number(row.articleId)).filter((value) => Number.isSafeInteger(value) && value > 0))];
    const seriesKeys = [...new Set([
      ...(changedRows.results ?? []).map((row) => row.previousSeriesKey),
      ...(deletedRows.results ?? []).map((row) => row.previousSeriesKey),
    ].filter((value): value is string => Boolean(value)))];
    const rulesChanged = Number(ruleRow?.changed ?? 0) === 1;
    const hasCheckpoints = Number(checkpoint?.hasCheckpoints ?? 0) === 1 && Number(checkpoint?.unmappedEligible ?? 0) === 0;
    const changed = articleIds.length + deletedArticleIds.length + (rulesChanged ? 1 : 0);
    return { known: hasCheckpoints, changed, articleIds, seriesKeys, deletedArticleIds, rulesChanged };
}

function id(): string {
  return crypto.randomUUID();
}

type OrganizerBatchResult = { meta?: { last_row_id?: number } };

async function readRowsByInChunks<T>(db: Env['DB'], queryPrefix: string, column: string, values: readonly unknown[]): Promise<T[]> {
  const rows: T[] = [];
  for (const chunk of safeParameterChunks(values, { paramsPerRow: 1, maxParams: 20 })) {
    const result = await withD1Retry(() => prepareD1BoundStatement(db, `${queryPrefix} WHERE ${column} IN (${chunk.map(() => '?').join(',')})`, chunk).all<T>());
    rows.push(...(result.results ?? []));
  }
  return rows;
}

async function readRowsBySeriesKeys<T>(db: Env['DB'], queryPrefix: string, values: readonly string[]): Promise<T[]> {
  const rows: T[] = [];
  // A single scan per group avoids one series-table scan per OR chunk.
  for (let offset = 0; offset < values.length; offset += 1000) {
    const keys = values.slice(offset, offset + 1000);
    const json = JSON.stringify(keys);
    const result = await withD1Retry(() => prepareD1BoundStatement(db, `${queryPrefix}
      WHERE series_key IN (SELECT value FROM json_each(?))
         OR EXISTS (SELECT 1 FROM json_each(?) k WHERE instr(series_key, k.value || '|')=1)`, [json, json]).all<T>());
    rows.push(...(result.results ?? []));
  }
  return rows;
}

function isD1Overloaded(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /D1(?:_ERROR)?:?\s*D1 DB is overloaded|Too many resources consumed within a 10 second window/i.test(message);
}

async function waitForD1Recovery(milliseconds: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
}

async function withD1Retry<T>(operation: () => Promise<T>, attempts = 4): Promise<T> {
  // D1 overload protection is a rolling ten-second window. A sub-second
  // retry loop only repeats the same failure inside that window, so the first
  // retry deliberately yields for longer than a normal transient network
  // backoff.
  let delay = 1500;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (!isD1Overloaded(error) || attempt === attempts) throw error;
      await waitForD1Recovery(delay);
      delay = Math.min(delay * 2, 12000);
    }
  }
  throw new Error('d1_retry_exhausted');
}

async function runOrganizerBatches(db: Env['DB'], statements: D1PreparedStatement[], chunkSize = 500): Promise<OrganizerBatchResult[]> {
  const results: OrganizerBatchResult[] = [];
  chunkSize = Math.min(chunkSize, D1_SAFE_BATCH_SIZE);
  for (let offset = 0; offset < statements.length; offset += chunkSize) {
    results.push(...await withD1Retry(() => db.batch(statements.slice(offset, offset + chunkSize))));
    // Batch size and retry handling provide the resource boundary. A fixed
    // 500ms delay between every successful batch makes large but valid local
    // runs needlessly serial and can exceed the worker budget; keep only a
    // short cooperative yield here. Actual overloads still use the longer
    // retry backoff in withD1Retry().
    if (offset + chunkSize < statements.length) await waitForD1Recovery(50);
  }
  return results;
}

async function deleteOrganizerTableInChunks(db: Env['DB'], table: 'article_organizer_evidence' | 'article_organizer_records' | 'article_organizer_series'): Promise<void> {
  // Whole-table DELETE cascades can trip D1's ten-second resource guard when a
  // previous run produced several thousand records. Delete bounded slices and
  // let the retry/backoff path yield between slices.
  for (;;) {
    const result = await withD1Retry(() => db.prepare(`DELETE FROM ${table} WHERE id IN (SELECT id FROM ${table} LIMIT 500)`).run());
    if (Number(result.meta.changes ?? 0) === 0) return;
    await waitForD1Recovery(500);
  }
}

async function deleteOrganizerSeriesByKeys(db: Env['DB'], seriesKeys: readonly string[]): Promise<void> {
  const keys = [...new Set(seriesKeys.filter(Boolean))];
  for (const chunk of safeParameterChunks(keys, { paramsPerRow: 2, maxParams: 40 })) {
    const predicates = chunk.map(() => '(series_key=? OR instr(series_key, ? || \'|\')=1)').join(' OR ');
    await withD1Retry(() => prepareD1BoundStatement(db, `DELETE FROM article_organizer_series WHERE ${predicates}`, chunk.flatMap((key) => [key, key])).run());
  }
}

const ORGANIZER_MATERIAL_SCOPE_SQL = `SELECT
      SUM(CASE WHEN is_comment=0 THEN 1 ELSE 0 END) AS rawMaterials,
      SUM(CASE WHEN is_comment=0 AND is_eligible=1 THEN 1 ELSE 0 END) AS validTextMaterials,
      SUM(CASE WHEN is_comment=0 AND is_pure_image=1 THEN 1 ELSE 0 END) AS excludedImageMaterials,
      SUM(CASE WHEN is_comment=1 THEN 1 ELSE 0 END) AS excludedCommentMaterials
      FROM article_organizer_inputs`;
const ORGANIZER_SERIES_SCOPE_SQL = `SELECT COUNT(*) AS seriesCount,
      SUM(CASE WHEN gameplay<>'待识别' THEN 1 ELSE 0 END) AS recognizedGameplayMarker,
      COUNT(DISTINCT CASE WHEN gameplay<>'待识别' THEN gameplay END) AS recognizedGameplayCount,
      SUM(CASE WHEN real_count>=10 AND is_ready=1 THEN 1 ELSE 0 END) AS readySeriesCount,
      SUM(CASE WHEN window_span<10 THEN 1 ELSE 0 END) AS insufficientSeriesCount,
      SUM(CASE WHEN gameplay='待识别' THEN 1 ELSE 0 END) AS pendingRecognitionSeriesCount,
      SUM(CASE WHEN window_span=10 THEN 1 ELSE 0 END) AS windowCoveredSeriesCount,
      SUM(CASE WHEN real_count=10 THEN 1 ELSE 0 END) AS actualCompleteTenSeriesCount,
      SUM(CASE WHEN gap_count>0 THEN 1 ELSE 0 END) AS gapSeriesCount,
      SUM(CASE WHEN real_count>=10 AND is_ready=1 THEN 1 ELSE 0 END) AS readyForStatisticsSeriesCount,
      SUM(CASE WHEN recognition_status='pending_review' AND reason LIKE '%规则%' THEN 1 ELSE 0 END) AS pendingRuleSeriesCount,
      SUM(CASE WHEN reason LIKE '%开奖%' THEN 1 ELSE 0 END) AS pendingDrawSeriesCount,
      SUM(CASE WHEN gameplay='待识别' THEN 1 ELSE 0 END) AS unknownSeriesCount
      FROM article_organizer_series`;

function materializedOrganizerScope(materials: D1Result, series: D1Result): OrganizerScopeStats {
  const material = (materials.results as Array<Record<string, unknown>> ?? [])[0] ?? {};
  const summary = (series.results as Array<Record<string, unknown>> ?? [])[0] ?? {};
  return {
    rawMaterials: Number(material.rawMaterials ?? 0),
    validTextMaterials: Number(material.validTextMaterials ?? 0),
    excludedImageMaterials: Number(material.excludedImageMaterials ?? 0),
    excludedCommentMaterials: Number(material.excludedCommentMaterials ?? 0),
    recognizedGameplayCount: Number(summary.recognizedGameplayCount ?? 0),
    seriesCount: Number(summary.seriesCount ?? 0),
    readySeriesCount: Number(summary.readySeriesCount ?? 0),
    insufficientSeriesCount: Number(summary.insufficientSeriesCount ?? 0),
    pendingRecognitionSeriesCount: Number(summary.pendingRecognitionSeriesCount ?? 0),
    windowCoveredSeriesCount: Number(summary.windowCoveredSeriesCount ?? 0),
    actualCompleteTenSeriesCount: Number(summary.actualCompleteTenSeriesCount ?? 0),
    gapSeriesCount: Number(summary.gapSeriesCount ?? 0),
    readyForStatisticsSeriesCount: Number(summary.readyForStatisticsSeriesCount ?? 0),
    pendingRuleSeriesCount: Number(summary.pendingRuleSeriesCount ?? 0),
    pendingDrawSeriesCount: Number(summary.pendingDrawSeriesCount ?? 0),
    unknownSeriesCount: Number(summary.unknownSeriesCount ?? 0),
  };
}

type OrganizerPersistMode = { full: boolean; affectedSeriesKeys?: readonly string[]; affectedArticleIds?: readonly number[] };

class OrganizerCommitUncertainError extends Error {}

// Keep the final atomic request small. Each JSON value stays below 512 KiB
// and the complete checkpoint payload is capped at 4 MiB.
function checkpointJsonChunks(rows: readonly unknown[][]): string[] {
  const encoder = new TextEncoder();
  const chunks: string[] = [];
  let totalBytes = 0;
  const add = (part: readonly unknown[][]): void => {
    const json = JSON.stringify(part);
    const bytes = encoder.encode(json).byteLength;
    if (bytes > 512 * 1024) {
      if (part.length < 2) throw new Error('article_organizer_checkpoint_row_too_large');
      const middle = Math.floor(part.length / 2);
      add(part.slice(0, middle));
      add(part.slice(middle));
      return;
    }
    totalBytes += bytes;
    if (totalBytes > 4 * 1024 * 1024 || chunks.length >= D1_SAFE_BATCH_SIZE - 6) {
      throw new Error('article_organizer_checkpoint_batch_too_large');
    }
    chunks.push(json);
  };
  for (let offset = 0; offset < rows.length; offset += 250) add(rows.slice(offset, offset + 250));
  return chunks;
}

async function hasOrganizerHistorySchema(db: Env['DB']): Promise<boolean> {
  const result = await db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name IN
    ('article_organizer_evidence_snapshots','article_organizer_run_changes','article_organizer_tombstones')`).all<{ name: string }>();
  const count = new Set((result.results ?? []).map((row) => row.name)).size;
  if (count !== 0 && count !== 3) throw new Error('article_organizer_history_schema_incomplete');
  return count === 3;
}

type OrganizerPersistenceBackup = {
  full: boolean;
  historyAvailable: boolean;
  seriesKeys: string[];
  series: Array<Record<string, unknown>>;
  records: Array<Record<string, unknown>>;
  frequency: Array<Record<string, unknown>>;
  evidence: Array<Record<string, unknown>>;
  snapshots: Array<Record<string, unknown>>;
  runChanges: Array<Record<string, unknown>>;
  inputs: Array<Record<string, unknown>>;
  inputIds: number[];
  scope: Record<string, unknown> | null;
};

function buildMultiRowStatements(db: Env['DB'], columns: number, rows: ReadonlyArray<ReadonlyArray<unknown>>, sqlPrefix: string, chunkSize: number, sqlSuffix = ''): D1PreparedStatement[] {
  const statements: D1PreparedStatement[] = [];
  for (const chunk of safeParameterChunks(rows, { paramsPerRow: columns, maxParams: Math.min(D1_MAX_PARAMS, columns * chunkSize) })) {
    if (chunk.some((row) => row.length !== columns)) throw new Error('article_organizer_insert_column_count_mismatch');
    const placeholders = chunk.map(() => `(${Array.from({ length: columns }, () => '?').join(',')})`).join(',');
    statements.push(prepareD1BoundStatement(db, `${sqlPrefix} VALUES ${placeholders}${sqlSuffix}`, chunk.flatMap((row) => [...row])));
  }
  return statements;
}

async function captureOrganizerPersistenceBackup(env: Pick<Env, 'DB'>, mode: OrganizerPersistMode): Promise<OrganizerPersistenceBackup> {
  const full = mode.full;
  const historyAvailable = await hasOrganizerHistorySchema(env.DB);
  const keys = [...new Set((mode.affectedSeriesKeys ?? []).filter(Boolean))];
  const series = full
    ? await env.DB.prepare('SELECT id,source_id,column_id,series_key,raw_title,normalized_title,gameplay,sub_play,direction,recognition_status,reason,current_article_id,first_issue,last_issue,window_span,real_count,gap_count,is_ready,frequency_json,raw_article_deleted,updated_at FROM article_organizer_series').all<Record<string, unknown>>()
    : { results: await readRowsBySeriesKeys<Record<string, unknown>>(env.DB, 'SELECT id,source_id,column_id,series_key,raw_title,normalized_title,gameplay,sub_play,direction,recognition_status,reason,current_article_id,first_issue,last_issue,window_span,real_count,gap_count,is_ready,frequency_json,raw_article_deleted,updated_at FROM article_organizer_series', keys) };
  const uniqueSeries = [...new Map((series.results ?? []).map((row) => [Number(row.id), row])).values()];
  const seriesIds = uniqueSeries.map((row) => Number(row.id)).filter((value) => Number.isSafeInteger(value) && value > 0);
  const records = full
    ? await env.DB.prepare('SELECT id,series_id,issue_no,issue_key,issue_epoch,issue_year,article_id,mark,missing_kind,numbers_json,pick_text,source_label,verification_status,verified_hit_count,evidence_json,updated_at FROM article_organizer_records').all<Record<string, unknown>>()
    : { results: await readRowsByInChunks<Record<string, unknown>>(env.DB, 'SELECT id,series_id,issue_no,issue_key,issue_epoch,issue_year,article_id,mark,missing_kind,numbers_json,pick_text,source_label,verification_status,verified_hit_count,evidence_json,updated_at FROM article_organizer_records', 'series_id', seriesIds) };
  const frequency = full
    ? await env.DB.prepare('SELECT series_id,gameplay,sub_play,direction,number,count,updated_at FROM article_organizer_frequency').all<Record<string, unknown>>()
    : { results: await readRowsByInChunks<Record<string, unknown>>(env.DB, 'SELECT series_id,gameplay,sub_play,direction,number,count,updated_at FROM article_organizer_frequency', 'series_id', seriesIds) };
  const recordIds = (records.results ?? []).map((row) => Number(row.id)).filter((value) => Number.isSafeInteger(value) && value > 0);
  const evidence = full
    ? await env.DB.prepare('SELECT id,record_id,article_id,raw_title,pick_text,numbers_json,direction,evidence_hash,created_at FROM article_organizer_evidence').all<Record<string, unknown>>()
    : { results: await readRowsByInChunks<Record<string, unknown>>(env.DB, 'SELECT id,record_id,article_id,raw_title,pick_text,numbers_json,direction,evidence_hash,created_at FROM article_organizer_evidence', 'record_id', recordIds) };
  const snapshotQuery = 'SELECT id,record_id,source_id,column_id,issue_key,issue_no,issue_epoch,issue_year,article_id,source_article_id,source_url,author,raw_title,body_fragment,pick_text,numbers_json,direction,evidence_hash,raw_article_deleted,captured_at FROM article_organizer_evidence_snapshots';
  const changeQuery = 'SELECT id,run_id,series_id,change_type,before_record_count,after_record_count,added_issue_count,updated_issue_count,evicted_issue_count,detail_json,created_at FROM article_organizer_run_changes';
  const snapshots = !historyAvailable ? [] : full
    ? (await env.DB.prepare(snapshotQuery).all<Record<string, unknown>>()).results ?? []
    : await readRowsByInChunks<Record<string, unknown>>(env.DB, snapshotQuery, 'record_id', recordIds);
  const runChanges = !historyAvailable ? [] : full
    ? (await env.DB.prepare(changeQuery).all<Record<string, unknown>>()).results ?? []
    : seriesIds.length
      ? (await prepareD1BoundStatement(env.DB, `${changeQuery} WHERE series_id IN (SELECT value FROM json_each(?))`, [JSON.stringify(seriesIds)]).all<Record<string, unknown>>()).results ?? []
      : [];
  const articleIds = [...new Set((mode.affectedArticleIds ?? []).filter((value) => Number.isSafeInteger(value) && value > 0))];
  const inputs = full
    ? await env.DB.prepare('SELECT article_id,source_id,column_id,issue_no,content_hash,series_key,is_comment,is_pure_image,is_eligible,updated_checkpoint_at,issue_key,issue_epoch,issue_year FROM article_organizer_inputs').all<Record<string, unknown>>()
    : { results: await readRowsByInChunks<Record<string, unknown>>(env.DB, 'SELECT article_id,source_id,column_id,issue_no,content_hash,series_key,is_comment,is_pure_image,is_eligible,updated_checkpoint_at,issue_key,issue_epoch,issue_year FROM article_organizer_inputs', 'article_id', articleIds) };
  const scope = await env.DB.prepare('SELECT * FROM article_organizer_scope WHERE id=1').first<Record<string, unknown>>();
  return { full, historyAvailable, seriesKeys: keys, series: uniqueSeries, records: records.results ?? [], frequency: frequency.results ?? [], evidence: evidence.results ?? [], snapshots, runChanges, inputs: inputs.results ?? [], inputIds: full ? (inputs.results ?? []).map((row) => Number(row.article_id)).filter((value) => Number.isSafeInteger(value) && value > 0) : articleIds, scope: scope ?? null };
}

async function restoreOrganizerPersistenceBackup(env: Pick<Env, 'DB'>, backup: OrganizerPersistenceBackup, runId: string): Promise<void> {
  // Changes for this run may already have committed in an earlier batch.
  if (backup.historyAvailable) {
    await withD1Retry(() => prepareD1BoundStatement(env.DB, 'DELETE FROM article_organizer_run_changes WHERE run_id=?', [runId]).run());
  }
  if (backup.full) {
    await deleteOrganizerTableInChunks(env.DB, 'article_organizer_evidence');
    await deleteOrganizerTableInChunks(env.DB, 'article_organizer_records');
    await withD1Retry(() => env.DB.prepare('DELETE FROM article_organizer_frequency').run());
    await deleteOrganizerTableInChunks(env.DB, 'article_organizer_series');
    await withD1Retry(() => env.DB.prepare('DELETE FROM article_organizer_inputs').run());
  } else if (backup.seriesKeys.length) {
    await deleteOrganizerSeriesByKeys(env.DB, backup.seriesKeys);
  }
  const insertRows = async (table: string, columns: string[], rows: Array<Record<string, unknown>>, chunkSize: number, suffix = ''): Promise<void> => {
    const values = rows.map((row) => columns.map((column) => row[column] ?? null));
    await runOrganizerBatches(env.DB, buildMultiRowStatements(env.DB, columns.length, values, `INSERT INTO ${table}(${columns.join(',')})`, chunkSize, suffix));
  };
  await insertRows('article_organizer_series', ['id','source_id','column_id','series_key','raw_title','normalized_title','gameplay','sub_play','direction','recognition_status','reason','current_article_id','first_issue','last_issue','window_span','real_count','gap_count','is_ready','frequency_json','raw_article_deleted','updated_at'], backup.series, 4);
  await insertRows('article_organizer_records', ['id','series_id','issue_no','issue_key','issue_epoch','issue_year','article_id','mark','missing_kind','numbers_json','pick_text','source_label','verification_status','verified_hit_count','evidence_json','updated_at'], backup.records, 5);
  await insertRows('article_organizer_frequency', ['series_id','gameplay','sub_play','direction','number','count','updated_at'], backup.frequency, 10);
  await insertRows('article_organizer_evidence', ['id','record_id','article_id','raw_title','pick_text','numbers_json','direction','evidence_hash','created_at'], backup.evidence, 5);
  if (backup.historyAvailable) {
    await insertRows('article_organizer_evidence_snapshots', ['id','record_id','source_id','column_id','issue_key','issue_no','issue_epoch','issue_year','article_id','source_article_id','source_url','author','raw_title','body_fragment','pick_text','numbers_json','direction','evidence_hash','raw_article_deleted','captured_at'], backup.snapshots, 4);
    // Deleting a series sets older run-change references to NULL. Restore
    // those references without duplicating their existing history rows.
    await insertRows('article_organizer_run_changes', ['id','run_id','series_id','change_type','before_record_count','after_record_count','added_issue_count','updated_issue_count','evicted_issue_count','detail_json','created_at'], backup.runChanges, 8, ' ON CONFLICT(id) DO UPDATE SET series_id=excluded.series_id');
  }
  const inputColumns = ['article_id','source_id','column_id','issue_no','content_hash','series_key','is_comment','is_pure_image','is_eligible','updated_checkpoint_at','issue_key','issue_epoch','issue_year'];
  if (backup.full) await insertRows('article_organizer_inputs', inputColumns, backup.inputs, 8);
  else {
    for (const chunk of safeParameterChunks(backup.inputIds, { paramsPerRow: 1, maxParams: 20 })) {
      await prepareD1BoundStatement(env.DB, `DELETE FROM article_organizer_inputs WHERE article_id IN (${chunk.map(() => '?').join(',')})`, chunk).run();
    }
    if (backup.inputs.length) await insertRows('article_organizer_inputs', inputColumns, backup.inputs, 8);
  }
  await withD1Retry(() => env.DB.prepare('DELETE FROM article_organizer_scope').run());
  if (backup.scope) {
    const scopeColumns = ['id','raw_materials','valid_text_materials','excluded_image_materials','excluded_comment_materials','recognized_gameplay_count','series_count','ready_series_count','insufficient_series_count','pending_recognition_series_count','updated_at','updated_by'];
    const scopeValues = scopeColumns.map((column) => backup.scope?.[column] ?? null);
    await prepareD1BoundStatement(env.DB, `INSERT INTO article_organizer_scope(${scopeColumns.join(',')}) VALUES(${scopeColumns.map(() => '?').join(',')})`, scopeValues).run();
  }
}

async function persistResultsWithRecovery(env: Pick<Env, 'DB'>, runId: string, results: OrganizerSeriesResult[], currentIssue: number, articleCount: number, candidates: ReadonlyArray<OrganizerArticle>, rules: ReadonlyArray<OrganizerRule>, mode: OrganizerPersistMode): Promise<OrganizerScopeStats> {
  // Include new keys so rollback also removes series inserted by a failed run.
  const backup = await captureOrganizerPersistenceBackup(env, {
    ...mode,
    affectedSeriesKeys: [...(mode.affectedSeriesKeys ?? []), ...results.flatMap((result) => [result.seriesKey, stableSeriesBaseKey(result.seriesKey)])],
    affectedArticleIds: [...(mode.affectedArticleIds ?? []), ...candidates.map((article) => article.id)],
  });
  const writes = { dirty: false };
  try {
    return await persistResultsUnsafe(env, runId, results, currentIssue, articleCount, candidates, rules, mode, backup, writes);
  } catch (error) {
    // Reads and statement preparation can fail before any mutation. Avoid
    // replacing the backup in that case, especially for a full rebuild.
    if (!writes.dirty || error instanceof OrganizerCommitUncertainError) throw error;
    try {
      await restoreOrganizerPersistenceBackup(env, backup, runId);
    } catch (restoreError) {
      const original = error instanceof Error ? error.message : String(error);
      const recovery = restoreError instanceof Error ? restoreError.message : String(restoreError);
      throw new Error(`${original}; article_organizer_restore_failed: ${recovery}`);
    }
    throw error;
  }
}

function snapshotFragment(article: OrganizerArticle, issueNo: number): string {
  const lines = article.bodyText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const start = lines.findIndex((line) => new RegExp(`^(?:20\\d{2}年)?(?:第\\s*)?${issueNo}\\s*期`).test(line));
  if (start < 0) return article.bodyText.slice(0, 1200);
  return lines.slice(start, start + 12).join('\n').slice(0, 4000);
}

type OrganizerChangeSummary = Record<string, number>;

async function persistResultsUnsafe(env: Pick<Env, 'DB'>, runId: string, results: OrganizerSeriesResult[], currentIssue: number, articleCount: number, candidates: ReadonlyArray<OrganizerArticle>, rules: ReadonlyArray<OrganizerRule>, mode: OrganizerPersistMode, backup: OrganizerPersistenceBackup, writes: { dirty: boolean }): Promise<OrganizerScopeStats> {
  const now = nowIso();
  const tombstones = new Map<string, { sourceId: number; columnId: number; deletedAt: string }>();
  if (backup.historyAvailable) {
    const rows = await env.DB.prepare('SELECT series_key AS seriesKey,source_id AS sourceId,column_id AS columnId,deleted_at AS deletedAt FROM article_organizer_tombstones').all<{ seriesKey: string; sourceId: number; columnId: number; deletedAt: string }>();
    for (const row of rows.results ?? []) tombstones.set(`${Number(row.sourceId)}|${Number(row.columnId)}|${String(row.seriesKey)}`, { sourceId: Number(row.sourceId), columnId: Number(row.columnId), deletedAt: String(row.deletedAt ?? '') });
  }
  const articlesById = new Map(candidates.map((article) => [article.id, article]));
  const tombstonesToRetire = new Map<string, { sourceId: number; columnId: number; seriesKey: string }>();
  const activeResults = results.filter((result) => {
    const tombstoneKey = `${result.sourceId}|${result.columnId}|${result.seriesKey}`;
    const tombstone = tombstones.get(tombstoneKey);
    if (!tombstone) return true;
    const relatedArticleIds = new Set<number>([
      ...(result.currentArticleId ? [result.currentArticleId] : []),
      ...result.records.flatMap((record) => record.evidenceArticleIds),
    ]);
    const hasFreshCurrentArticle = [...relatedArticleIds].some((articleId) => {
      const article = articlesById.get(articleId);
      if (!article || article.issueNo !== currentIssue) return false;
      const timestamps = [article.updatedAt, article.collectedAt].map((value) => Date.parse(String(value ?? ''))).filter(Number.isFinite);
      const deletedAt = Date.parse(tombstone.deletedAt);
      return Number.isFinite(deletedAt) && timestamps.some((timestamp) => timestamp > deletedAt);
    });
    if (hasFreshCurrentArticle) {
      tombstonesToRetire.set(tombstoneKey, { sourceId: result.sourceId, columnId: result.columnId, seriesKey: result.seriesKey });
      return true;
    }
    return false;
  });
  // A parser/rule upgrade can turn an existing pending series into a verified
  // gameplay without changing its source, column or normalized title. Reuse
  // that legacy row's ID and move its stable key instead of creating a second
  // series. Only pending/unknown rows are eligible; two already-recognized
  // gameplay rows with the same title remain independent for multi-play
  // articles. Tombstoned rows are intentionally excluded so an explicit user
  // deletion remains authoritative.
  const missingIdentityResults = activeResults;
  if (missingIdentityResults.length) {
    const pairs = [...new Set(missingIdentityResults.map((result) => `${result.sourceId}|${result.columnId}`))]
      .map((pair) => pair.split('|').map(Number))
      .filter((pair) => pair.length === 2 && pair.every((value) => Number.isSafeInteger(value)));
    if (pairs.length) {
      const identityResults: Array<Record<string, unknown>> = [];
      for (const pairChunk of safeParameterChunks(pairs, { paramsPerRow: 2 })) {
        const predicates = pairChunk.map(() => '(source_id=? AND column_id=?)').join(' OR ');
        const rows = await prepareD1BoundStatement(env.DB, `SELECT id,source_id AS sourceId,column_id AS columnId,series_key AS seriesKey,gameplay,recognition_status AS recognitionStatus,direction FROM article_organizer_series
          WHERE (${predicates}) ORDER BY id`, pairChunk.flat()).all<Record<string, unknown>>();
        identityResults.push(...(rows.results ?? []));
      }
      const usedLegacyIds = new Set<number>();
      const identityRows = identityResults.map((row) => ({
        id: Number(row.id), sourceId: Number(row.sourceId), columnId: Number(row.columnId), seriesKey: String(row.seriesKey ?? ''),
        pending: String(row.gameplay ?? '') === '待识别' || String(row.recognitionStatus ?? '') === 'pending_review' || String(row.direction ?? '') === '待核',
      })).filter((row) => Number.isSafeInteger(row.id) && row.seriesKey && !tombstones.has(`${row.sourceId}|${row.columnId}|${row.seriesKey}`));
      const existingExactKeys = new Set(identityRows.map((row) => `${row.sourceId}|${row.columnId}|${row.seriesKey}`));
      for (const result of missingIdentityResults) {
        if (existingExactKeys.has(`${result.sourceId}|${result.columnId}|${result.seriesKey}`)) continue;
        const base = stableSeriesBaseKey(result.seriesKey);
        const match = identityRows.find((row) => row.pending && !usedLegacyIds.has(row.id)
          && row.sourceId === result.sourceId && row.columnId === result.columnId && stableSeriesBaseKey(row.seriesKey) === base);
        if (!match) continue;
        writes.dirty = true;
        await prepareD1BoundStatement(env.DB, 'UPDATE article_organizer_series SET series_key=?,updated_at=? WHERE id=?', [result.seriesKey, now, match.id]).run();
        usedLegacyIds.add(match.id);
      }
    }
  }
  const summary: OrganizerChangeSummary = {
    newSeries: 0, updatedSeries: 0, newHistoricalRecords: 0, newCurrentRecords: 0,
    becameComplete: 0, stillIncomplete: 0, evictedRecords: 0, skippedSeries: 0, failedSeries: 0,
  };
  const readStableSeriesRows = async (): Promise<Array<{ id: number; sourceId: number; columnId: number; seriesKey: string; realCount: number; windowSpan: number }>> => {
    const rows: Array<{ id: number; sourceId: number; columnId: number; seriesKey: string; realCount: number; windowSpan: number }> = [];
    for (const chunk of safeParameterChunks(activeResults, { paramsPerRow: 3, maxParams: 60 })) {
      if (!chunk.length) continue;
      const predicates = chunk.map(() => '(source_id=? AND column_id=? AND series_key=?)').join(' OR ');
      const binds = chunk.flatMap((result) => [result.sourceId, result.columnId, result.seriesKey]);
      const found = await prepareD1BoundStatement(env.DB, `SELECT id,source_id AS sourceId,column_id AS columnId,series_key AS seriesKey,real_count AS realCount,window_span AS windowSpan FROM article_organizer_series WHERE ${predicates} ORDER BY id`, binds).all<{ id: number; sourceId: number; columnId: number; seriesKey: string; realCount: number; windowSpan: number }>();
      rows.push(...(found.results ?? []));
    }
    return rows;
  };
  let stableRows = await readStableSeriesRows();
  const stableRowByKey = new Map<string, { id: number; realCount: number; windowSpan: number }>();
  for (const row of stableRows) {
    const key = `${row.sourceId}|${row.columnId}|${row.seriesKey}`;
    // 0028 deliberately does not add a new uniqueness constraint to legacy
    // data. Keep the oldest row as the canonical identity if a historical
    // duplicate is encountered; never let result order silently change it.
    if (!stableRowByKey.has(key)) stableRowByKey.set(key, { id: Number(row.id), realCount: Number(row.realCount ?? 0), windowSpan: Number(row.windowSpan ?? 0) });
  }
  const newSeriesRows = activeResults.filter((result) => !stableRowByKey.has(`${result.sourceId}|${result.columnId}|${result.seriesKey}`)).map((result) => [result.sourceId,result.columnId,result.seriesKey,result.rawTitle,result.normalizedTitle,result.gameplay,result.subPlay,result.direction,result.recognitionStatus,result.reason ?? null,result.currentArticleId ?? null,result.records.length ? Math.min(...result.records.map((record) => record.issueNo)) : null,result.records.length ? Math.max(...result.records.map((record) => record.issueNo)) : null,result.windowSpan,result.realCount,result.gapCount,result.ready ? 1 : 0,JSON.stringify(result.frequency),0,now]);
  if (newSeriesRows.length) {
    writes.dirty = true;
    await runOrganizerBatches(env.DB, buildMultiRowStatements(env.DB, 20, newSeriesRows, 'INSERT INTO article_organizer_series(source_id,column_id,series_key,raw_title,normalized_title,gameplay,sub_play,direction,recognition_status,reason,current_article_id,first_issue,last_issue,window_span,real_count,gap_count,is_ready,frequency_json,raw_article_deleted,updated_at)', 4), 10);
    summary.newSeries += newSeriesRows.length;
    stableRows = await readStableSeriesRows();
  }
  const seriesIds = new Map<string, number>();
  const before = new Map<number, { realCount: number; windowSpan: number; issueKeys: Set<string>; signature: Map<string, string> }>();
  for (const row of stableRows) {
    const key = `${row.sourceId}|${row.columnId}|${row.seriesKey}`;
    if (!seriesIds.has(key)) seriesIds.set(key, Number(row.id));
  }
  for (const result of activeResults) {
    const seriesId = seriesIds.get(`${result.sourceId}|${result.columnId}|${result.seriesKey}`);
    if (!seriesId) throw new Error('article_organizer_series_reference_failed');
    const existing = stableRowByKey.get(`${result.sourceId}|${result.columnId}|${result.seriesKey}`);
    if (existing) {
      before.set(seriesId, { realCount: existing.realCount, windowSpan: existing.windowSpan, issueKeys: new Set(), signature: new Map() });
    }
  }

  const affectedSeriesIds = [...new Set([...seriesIds.values()])];
  const frequencySignature = (rows: ReadonlyArray<{ number?: unknown; count?: unknown }>): string => rows
    .filter((row) => Number(row.count ?? 0) > 0)
    .map((row) => `${Number(row.number)}:${Number(row.count)}`)
    .sort()
    .join('|');
  const previousFrequencyBySeries = new Map<number, string>();
  for (const row of backup.frequency) {
    const seriesId = Number(row.series_id ?? row.seriesId);
    const current = previousFrequencyBySeries.get(seriesId);
    const item = `${Number(row.number)}:${Number(row.count ?? 0)}`;
    previousFrequencyBySeries.set(seriesId, current ? `${current}|${item}` : item);
  }
  for (const [seriesId, signature] of previousFrequencyBySeries) {
    previousFrequencyBySeries.set(seriesId, signature.split('|').sort().join('|'));
  }
  const frequencyChangedSeriesIds = new Set<number>();
  for (const result of activeResults) {
    const seriesId = seriesIds.get(`${result.sourceId}|${result.columnId}|${result.seriesKey}`);
    if (seriesId && previousFrequencyBySeries.get(seriesId) !== frequencySignature(result.frequency)) frequencyChangedSeriesIds.add(seriesId);
  }
  const oldSeriesRows = affectedSeriesIds.length ? await readRowsByInChunks<Record<string, unknown>>(env.DB, 'SELECT id,raw_title AS rawTitle,normalized_title AS normalizedTitle,gameplay,sub_play AS subPlay,direction,recognition_status AS recognitionStatus,reason,current_article_id AS currentArticleId,window_span AS windowSpan,real_count AS realCount,gap_count AS gapCount,is_ready AS isReady FROM article_organizer_series', 'id', affectedSeriesIds) : [];
  const oldSeriesById = new Map<number, Record<string, unknown>>();
  for (const row of oldSeriesRows) oldSeriesById.set(Number(row.id), row);
  const oldRecordRows = affectedSeriesIds.length ? await readRowsByInChunks<Record<string, unknown>>(env.DB, 'SELECT id,series_id AS seriesId,issue_key AS issueKey,mark,pick_text AS pickText,numbers_json AS numbersJson,article_id AS articleId,source_label AS sourceLabel FROM article_organizer_records', 'series_id', affectedSeriesIds) : [];
  for (const row of oldRecordRows) {
    const item = before.get(Number(row.seriesId));
    if (item) { const key = String(row.issueKey ?? ''); item.issueKeys.add(key); item.signature.set(key, `${row.mark}|${row.pickText}|${row.numbersJson}|${row.articleId ?? ''}|${row.sourceLabel ?? ''}`); }
  }
  const changeRows: unknown[][] = [];
  const cleanupStatements: D1PreparedStatement[] = [];
  const changedSeriesIds = new Set<number>();
  const changedArticleIds = new Set<number>();
  const changedResults = new Map<number, OrganizerSeriesResult>();
  const metadataSignature = (result: OrganizerSeriesResult): string => JSON.stringify({
    rawTitle: result.rawTitle, normalizedTitle: result.normalizedTitle, gameplay: result.gameplay,
    subPlay: result.subPlay, direction: result.direction, recognitionStatus: result.recognitionStatus,
    reason: result.reason ?? null, currentArticleId: result.currentArticleId ?? null,
    windowSpan: result.windowSpan, realCount: result.realCount, gapCount: result.gapCount,
    isReady: result.ready ? 1 : 0,
  });
  const existingMetadataSignature = (row: Record<string, unknown> | undefined): string => row ? JSON.stringify({
    rawTitle: row.rawTitle, normalizedTitle: row.normalizedTitle, gameplay: row.gameplay,
    subPlay: row.subPlay, direction: row.direction, recognitionStatus: row.recognitionStatus,
    reason: row.reason ?? null, currentArticleId: row.currentArticleId ?? null,
    windowSpan: Number(row.windowSpan ?? 0), realCount: Number(row.realCount ?? 0),
    gapCount: Number(row.gapCount ?? 0), isReady: Number(row.isReady ?? 0),
  }) : '';
  for (const result of activeResults) {
    const seriesId = seriesIds.get(`${result.sourceId}|${result.columnId}|${result.seriesKey}`);
    if (!seriesId) continue;
    const old = before.get(seriesId);
    const newKeys = new Set(result.records.map((record) => record.issueKey ?? String(record.issueNo)));
    const oldKeys = old?.issueKeys ?? new Set<string>();
    const evicted = [...oldKeys].filter((key) => !newKeys.has(key)).length;
    const added = result.records.filter((record) => !oldKeys.has(record.issueKey ?? String(record.issueNo)));
    const updated = result.records.filter((record) => {
      const key = record.issueKey ?? String(record.issueNo);
      return old?.signature.has(key) && old.signature.get(key) !== `${record.mark}|${record.pickText}|${JSON.stringify(record.numbers)}|${record.articleId ?? ''}|${record.sourceLabel ?? ''}`;
    });
    summary.newHistoricalRecords += added.filter((record) => record.issueNo !== currentIssue).length;
    summary.newCurrentRecords += added.filter((record) => record.issueNo === currentIssue).length;
    summary.evictedRecords += evicted;
    if (result.windowSpan < 10 || result.realCount < 10) summary.stillIncomplete += 1;
    if (result.ready && (!old || old.realCount < 10)) summary.becameComplete += 1;
    const changed = !old || added.length || updated.length || evicted || old.windowSpan !== result.windowSpan || old.realCount !== result.realCount || existingMetadataSignature(oldSeriesById.get(seriesId)) !== metadataSignature(result) || frequencyChangedSeriesIds.has(seriesId);
    if (!changed) summary.skippedSeries += 1;
    const changeType = !old ? 'series_added' : (changed ? 'series_updated' : 'series_skipped');
    if (changeType === 'series_updated') summary.updatedSeries += 1;
    if (changed) {
      changedSeriesIds.add(seriesId);
      changedResults.set(seriesId, result);
      if (result.currentArticleId) changedArticleIds.add(result.currentArticleId);
      for (const record of result.records) for (const articleId of record.evidenceArticleIds) changedArticleIds.add(articleId);
      changeRows.push([runId,seriesId,changeType,old?.realCount ?? 0,result.realCount,added.length,updated.length,evicted,JSON.stringify({ issueKeys: [...newKeys] }),now]);
    }

    if (!changed) continue;
    // A NOT IN cannot be split into independent deletes. JSON keeps the
    // complete key set in one bind even for an unusually large window.
    if (newKeys.size) cleanupStatements.push(prepareD1BoundStatement(env.DB, 'DELETE FROM article_organizer_records WHERE series_id=? AND issue_key NOT IN (SELECT value FROM json_each(?))', [seriesId, JSON.stringify([...newKeys])]));
    else cleanupStatements.push(env.DB.prepare('DELETE FROM article_organizer_records WHERE series_id=?').bind(seriesId));
    cleanupStatements.push(env.DB.prepare('DELETE FROM article_organizer_evidence WHERE record_id IN (SELECT id FROM article_organizer_records WHERE series_id=?)').bind(seriesId));
    if (frequencyChangedSeriesIds.has(seriesId)) cleanupStatements.push(env.DB.prepare('DELETE FROM article_organizer_frequency WHERE series_id=?').bind(seriesId));
  }
  const seriesUpdateStatements: D1PreparedStatement[] = [];
  for (const [seriesId, result] of changedResults) {
    seriesUpdateStatements.push(env.DB.prepare(`UPDATE article_organizer_series SET raw_title=?,normalized_title=?,gameplay=?,sub_play=?,direction=?,recognition_status=?,reason=?,current_article_id=?,first_issue=?,last_issue=?,window_span=?,real_count=?,gap_count=?,is_ready=?,frequency_json=?,raw_article_deleted=0,updated_at=? WHERE id=?`).bind(result.rawTitle,result.normalizedTitle,result.gameplay,result.subPlay,result.direction,result.recognitionStatus,result.reason ?? null,result.currentArticleId ?? null,result.records.length ? Math.min(...result.records.map((record) => record.issueNo)) : null,result.records.length ? Math.max(...result.records.map((record) => record.issueNo)) : null,result.windowSpan,result.realCount,result.gapCount,result.ready ? 1 : 0,JSON.stringify(result.frequency),now,seriesId));
  }
  if (seriesUpdateStatements.length) {
    writes.dirty = true;
    await runOrganizerBatches(env.DB, seriesUpdateStatements, 50);
  }
  if (cleanupStatements.length) {
    writes.dirty = true;
    await runOrganizerBatches(env.DB, cleanupStatements, 50);
  }
  const recordRows: unknown[][] = [];
  for (const [seriesId, result] of changedResults) {
    for (const record of result.records) {
      const issueKey = record.issueKey ?? String(record.issueNo);
      recordRows.push([seriesId,record.issueNo,issueKey,record.issueEpoch ?? null,record.issueYear ?? null,record.articleId ?? null,record.mark,record.missingKind ?? null,JSON.stringify(record.numbers),record.pickText,record.sourceLabel,record.verificationStatus,record.verifiedHitCount ?? null,JSON.stringify({ evidenceArticleIds: record.evidenceArticleIds }),now]);
    }
  }
  if (recordRows.length) await runOrganizerBatches(env.DB, buildMultiRowStatements(env.DB, 15, recordRows, 'INSERT INTO article_organizer_records(series_id,issue_no,issue_key,issue_epoch,issue_year,article_id,mark,missing_kind,numbers_json,pick_text,source_label,verification_status,verified_hit_count,evidence_json,updated_at)', 6, ' ON CONFLICT(series_id,issue_key) DO UPDATE SET issue_no=excluded.issue_no,issue_epoch=excluded.issue_epoch,issue_year=excluded.issue_year,article_id=excluded.article_id,mark=excluded.mark,missing_kind=excluded.missing_kind,numbers_json=excluded.numbers_json,pick_text=excluded.pick_text,source_label=excluded.source_label,verification_status=excluded.verification_status,verified_hit_count=excluded.verified_hit_count,evidence_json=excluded.evidence_json,updated_at=excluded.updated_at'), 8);
  const changedIds = [...changedSeriesIds];
  const materializedRecordRows = changedIds.length ? await readRowsByInChunks<Record<string, unknown>>(env.DB, 'SELECT id,series_id AS seriesId,issue_key AS issueKey FROM article_organizer_records', 'series_id', changedIds) : [];
  const recordIds = new Map<string, number>();
  for (const row of materializedRecordRows) recordIds.set(`${Number(row.seriesId)}|${String(row.issueKey)}`, Number(row.id));
  // Evidence and durable snapshots are content-addressed. Avoid issuing an
  // INSERT OR IGNORE for every unchanged evidence item on each affected-series
  // run: the unique constraint protects correctness, while this read set
  // prevents redundant write attempts and keeps the retry path cheap.
  const materializedRecordIds = [...new Set([...recordIds.values()])];
  // A brand-new full build has no prior series/evidence to deduplicate. Avoid
  // paying for the lookup in that case; full reprocesses with existing data
  // and all incremental paths still use it.
  const shouldReadExistingEvidence = materializedRecordIds.length > 0 && (!mode.full || backup.series.length > 0);
  const existingEvidenceRows = shouldReadExistingEvidence
    ? await readRowsByInChunks<Record<string, unknown>>(env.DB, 'SELECT record_id AS recordId,article_id AS articleId,evidence_hash AS evidenceHash FROM article_organizer_evidence', 'record_id', materializedRecordIds)
    : [];
  const existingEvidenceKeys = new Set(existingEvidenceRows.map((row) => `${Number(row.recordId)}|${Number(row.articleId)}|${String(row.evidenceHash ?? '')}`));
  const existingSnapshotRows = shouldReadExistingEvidence && backup.historyAvailable
    ? await readRowsByInChunks<Record<string, unknown>>(env.DB, 'SELECT record_id AS recordId,evidence_hash AS evidenceHash FROM article_organizer_evidence_snapshots', 'record_id', materializedRecordIds)
    : [];
  const existingSnapshotKeys = new Set(existingSnapshotRows.map((row) => `${Number(row.recordId)}|${String(row.evidenceHash ?? '')}`));
  const frequencyRows: unknown[][] = [];
  for (const [seriesId, result] of changedResults) {
    if (!frequencyChangedSeriesIds.has(seriesId)) continue;
    for (const item of result.frequency.filter((entry) => entry.count > 0)) frequencyRows.push([seriesId,result.gameplay,result.subPlay,result.direction,item.number,item.count,now]);
  }
  if (frequencyRows.length) await runOrganizerBatches(env.DB, buildMultiRowStatements(env.DB, 7, frequencyRows, 'INSERT INTO article_organizer_frequency(series_id,gameplay,sub_play,direction,number,count,updated_at)', 10), 8);
  const evidenceRows: unknown[][] = [];
  const snapshotRows: unknown[][] = [];
  for (const [seriesId, result] of changedResults) {
    for (const record of result.records) {
      const recordId = recordIds.get(`${seriesId}|${record.issueKey ?? String(record.issueNo)}`);
      if (!recordId) continue;
      for (const articleId of [...new Set(record.evidenceArticleIds)]) {
        const article = articlesById.get(articleId);
        if (!article) continue;
        const issue = issueIdentity(record.issueNo, record.issueYear, record.issueEpoch, record.issueKey);
        const evidenceHash = String(article.contentHash ?? '');
        if (!existingEvidenceKeys.has(`${recordId}|${articleId}|${evidenceHash}`)) {
          evidenceRows.push([recordId,articleId,article.title,record.pickText,JSON.stringify(record.numbers),result.direction,evidenceHash,now]);
        }
        if (backup.historyAvailable && !existingSnapshotKeys.has(`${recordId}|${evidenceHash}`)) {
          snapshotRows.push([recordId,result.sourceId,result.columnId,issue.issueKey,issue.issueNo,issue.issueEpoch ?? null,issue.issueYear ?? null,article.id,article.sourceArticleId ?? null,article.sourceUrl ?? null,article.author ?? null,article.title,snapshotFragment(article,record.issueNo),record.pickText,JSON.stringify(record.numbers),result.direction,evidenceHash,0,now]);
        }
      }
    }
  }
  if (evidenceRows.length) await runOrganizerBatches(env.DB, buildMultiRowStatements(env.DB, 8, evidenceRows, 'INSERT OR IGNORE INTO article_organizer_evidence(record_id,article_id,raw_title,pick_text,numbers_json,direction,evidence_hash,created_at)', 8), 10);
  if (snapshotRows.length) await runOrganizerBatches(env.DB, buildMultiRowStatements(env.DB, 19, snapshotRows, 'INSERT INTO article_organizer_evidence_snapshots(record_id,source_id,column_id,issue_key,issue_no,issue_epoch,issue_year,article_id,source_article_id,source_url,author,raw_title,body_fragment,pick_text,numbers_json,direction,evidence_hash,raw_article_deleted,captured_at)', 4, ' ON CONFLICT(record_id,evidence_hash) DO NOTHING'), 7);
  if (changeRows.length && backup.historyAvailable) {
    await runOrganizerBatches(env.DB, buildMultiRowStatements(env.DB, 10, changeRows, 'INSERT INTO article_organizer_run_changes(run_id,series_id,change_type,before_record_count,after_record_count,added_issue_count,updated_issue_count,evicted_issue_count,detail_json,created_at)', 8));
  }

  const checkpoints = buildOrganizerInputCheckpoints(candidates, activeResults, rules);
  const checkpointRows = checkpoints.filter((checkpoint) => changedArticleIds.has(checkpoint.articleId)).map((checkpoint) => [checkpoint.articleId,checkpoint.sourceId,checkpoint.columnId,checkpoint.issueNo,checkpoint.contentHash,checkpoint.seriesKey,checkpoint.isComment,checkpoint.isPureImage,checkpoint.isEligible,now,checkpoint.issueKey,checkpoint.issueEpoch ?? null,checkpoint.issueYear ?? null]);
  // Advance checkpoints and mark completion in the same atomic D1 batch.
  // A failure in any statement rolls back every checkpoint in this run.
  const checkpointColumns = ['article_id','source_id','column_id','issue_no','content_hash','series_key','is_comment','is_pure_image','is_eligible','updated_checkpoint_at','issue_key','issue_epoch','issue_year'];
  const checkpointProjection = checkpointColumns.map((_, index) => `json_extract(j.value,'$[${index}]')`).join(',');
  const finalStatements = checkpointJsonChunks(checkpointRows).map((json) => prepareD1BoundStatement(env.DB, `INSERT INTO article_organizer_inputs(${checkpointColumns.join(',')})
    SELECT ${checkpointProjection} FROM json_each(?) j WHERE 1
    ON CONFLICT(article_id) DO UPDATE SET source_id=excluded.source_id,column_id=excluded.column_id,issue_no=excluded.issue_no,content_hash=excluded.content_hash,series_key=excluded.series_key,is_comment=excluded.is_comment,is_pure_image=excluded.is_pure_image,is_eligible=excluded.is_eligible,updated_checkpoint_at=excluded.updated_checkpoint_at,issue_key=excluded.issue_key,issue_epoch=excluded.issue_epoch,issue_year=excluded.issue_year`, [json]));
  finalStatements.push(env.DB.prepare('DELETE FROM article_organizer_inputs WHERE NOT EXISTS (SELECT 1 FROM articles a WHERE a.id=article_organizer_inputs.article_id AND a.is_deleted=0)'));
  if (backup.historyAvailable) {
    finalStatements.push(env.DB.prepare(`UPDATE article_organizer_evidence_snapshots SET raw_article_deleted=1 WHERE article_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM articles a WHERE a.id=article_organizer_evidence_snapshots.article_id AND a.is_deleted=0)`));
    for (const chunk of safeParameterChunks([...tombstonesToRetire.values()], { paramsPerRow: 3 })) {
      const predicates = chunk.map(() => '(source_id=? AND column_id=? AND series_key=?)').join(' OR ');
      finalStatements.push(prepareD1BoundStatement(env.DB, `DELETE FROM article_organizer_tombstones WHERE ${predicates}`, chunk.flatMap((row) => [row.sourceId, row.columnId, row.seriesKey])));
    }
  }
  const scopeIndex = finalStatements.length;
  finalStatements.push(env.DB.prepare(ORGANIZER_MATERIAL_SCOPE_SQL), env.DB.prepare(ORGANIZER_SERIES_SCOPE_SQL));
  finalStatements.push(prepareD1BoundStatement(env.DB, `INSERT INTO article_organizer_scope(id,raw_materials,valid_text_materials,excluded_image_materials,excluded_comment_materials,recognized_gameplay_count,series_count,ready_series_count,insufficient_series_count,pending_recognition_series_count,updated_at,updated_by)
    SELECT 1,COALESCE(m.rawMaterials,0),COALESCE(m.validTextMaterials,0),COALESCE(m.excludedImageMaterials,0),COALESCE(m.excludedCommentMaterials,0),s.recognizedGameplayCount,s.seriesCount,COALESCE(s.readySeriesCount,0),COALESCE(s.insufficientSeriesCount,0),COALESCE(s.pendingRecognitionSeriesCount,0),?,?
    FROM (${ORGANIZER_MATERIAL_SCOPE_SQL}) m CROSS JOIN (${ORGANIZER_SERIES_SCOPE_SQL}) s WHERE 1
    ON CONFLICT(id) DO UPDATE SET raw_materials=excluded.raw_materials,valid_text_materials=excluded.valid_text_materials,excluded_image_materials=excluded.excluded_image_materials,excluded_comment_materials=excluded.excluded_comment_materials,recognized_gameplay_count=excluded.recognized_gameplay_count,series_count=excluded.series_count,ready_series_count=excluded.ready_series_count,insufficient_series_count=excluded.insufficient_series_count,pending_recognition_series_count=excluded.pending_recognition_series_count,updated_at=excluded.updated_at,updated_by=excluded.updated_by`, [now, ORGANIZER_ALGORITHM_VERSION]));
  const changeSummary = JSON.stringify(summary);
  finalStatements.push(prepareD1BoundStatement(env.DB, `UPDATE article_organizer_runs SET status='completed',current_issue=?,article_count=(SELECT valid_text_materials FROM article_organizer_scope WHERE id=1),series_count=(SELECT series_count FROM article_organizer_scope WHERE id=1),finished_at=?,error=NULL,change_summary_json=? WHERE run_id=?`, [currentIssue,now,changeSummary,runId]));
  if (finalStatements.length > D1_SAFE_BATCH_SIZE) throw new Error('article_organizer_final_batch_too_large');
  try {
    const finalResults = await env.DB.batch(finalStatements);
    return materializedOrganizerScope(finalResults[scopeIndex], finalResults[scopeIndex + 1]);
  } catch (error) {
    // A lost response can follow a committed batch. Check the run before
    // attempting recovery, and never replay an uncertain final request.
    let status: { status: string } | null;
    try {
      status = await prepareD1BoundStatement(env.DB, 'SELECT status FROM article_organizer_runs WHERE run_id=?', [runId]).first<{ status: string }>();
    } catch {
      throw new OrganizerCommitUncertainError('article_organizer_commit_status_unverified');
    }
    if (status?.status === 'completed') {
      try {
        const scope = await env.DB.batch([env.DB.prepare(ORGANIZER_MATERIAL_SCOPE_SQL), env.DB.prepare(ORGANIZER_SERIES_SCOPE_SQL)]);
        return materializedOrganizerScope(scope[0], scope[1]);
      } catch {
        throw new OrganizerCommitUncertainError('article_organizer_committed_scope_unverified');
      }
    }
    const message = error instanceof Error ? error.message : String(error);
    if (status?.status !== 'running' || !/SQLITE_|constraint failed|SQL logic error|D1_ERROR:.*(?:constraint|trigger|abort)/i.test(message)) {
      throw new OrganizerCommitUncertainError(`article_organizer_commit_status_unverified: ${message}`);
    }
    throw error;
  }
}

type OrganizerRunMode = 'manual' | 'reprocess' | 'automatic' | 'targeted' | 'repair';

async function organizeArticlesInternal(env: Pick<Env, 'DB' | 'CURRENT_ISSUE_API_URL' | 'WORKER_ENVIRONMENT'>, mode: OrganizerRunMode = 'manual'): Promise<OrganizerRunResult> {
  const currentIssue = await readEffectiveCurrentIssue(env);
  if (currentIssue === undefined) throw new Error('current_issue_unavailable');
  const runId = id(); const startedAt = nowIso();
  // `article_organizer_runs.mode` is constrained by the already-applied 0024
  // migration. Keep the new targeted execution path compatible with that
  // immutable schema; the resource event still records the requested mode.
  const persistedMode = mode === 'targeted' || mode === 'repair' ? 'manual' : mode;
  // Admission is a single D1 write so simultaneous requests cannot both
  // start persistence. Old abandoned runs are retained as history. An
  // unparseable timestamp blocks admission until an operator investigates.
  const admission = await withD1Retry(() => env.DB.prepare(`INSERT INTO article_organizer_runs(run_id,mode,status,current_issue,started_at)
    SELECT ?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM article_organizer_runs
      WHERE status='running' AND (julianday(started_at) IS NULL OR julianday(started_at)>julianday('now','-1 day')))`)
    .bind(runId,persistedMode,'running',currentIssue,startedAt).run());
  if (!Number(admission.meta.changes ?? 0)) {
    return { runId, currentIssue, articleCount: 0, seriesCount: 0, completed: false, error: 'article_organizer_already_running' };
  }
  let stage = 'read';
  try {
    const previous = await env.DB.prepare(`SELECT current_issue AS currentIssue,article_count AS articleCount,series_count AS seriesCount,finished_at AS finishedAt FROM article_organizer_runs WHERE status='completed' ORDER BY finished_at DESC LIMIT 1`).first<{ currentIssue: number; articleCount: number; seriesCount: number; finishedAt: string | null }>();
    let changeState: OrganizerChangeState | undefined;
    const organizerVersion = await env.DB.prepare('SELECT updated_by AS updatedBy FROM article_organizer_scope WHERE id=1').first<{ updatedBy: string | null }>();
    const algorithmChanged = String(organizerVersion?.updatedBy ?? '') !== ORGANIZER_ALGORITHM_VERSION;
    if (mode !== 'reprocess' && mode !== 'targeted' && mode !== 'repair' && previous) {
      changeState = await readOrganizerChangeState(env, currentIssue, previous.finishedAt);
      if (Number(previous.currentIssue) === currentIssue && changeState.known && changeState.changed === 0 && !algorithmChanged) {
        const finishedAt = nowIso();
        const noChangeSummary = JSON.stringify({
          newSeries: 0, updatedSeries: 0, newHistoricalRecords: 0, newCurrentRecords: 0,
          becameComplete: 0, stillIncomplete: 0, evictedRecords: 0, skippedSeries: Number(previous.seriesCount ?? 0), failedSeries: 0,
        });
        await withD1Retry(() => env.DB.prepare(`UPDATE article_organizer_runs SET status='completed',current_issue=?,article_count=?,series_count=?,finished_at=?,error=NULL,change_summary_json=? WHERE run_id=?`).bind(currentIssue,Number(previous.articleCount ?? 0),Number(previous.seriesCount ?? 0),finishedAt,noChangeSummary,runId).run());
        return { runId, currentIssue, articleCount: Number(previous.articleCount ?? 0), seriesCount: Number(previous.seriesCount ?? 0), completed: true };
      }
    }
    const rules = await readRules(env);
    const ruleCatalogRead = await readOrganizerRuleCatalog(env, await readCurrentOrganizerRuleYear(env));
    const numberAttributes = ruleCatalogRead.numberAttributes;
    const runTargeted = async (affectedSeriesKeys: string[], targetStage: string): Promise<OrganizerRunResult> => {
      const candidates = affectedSeriesKeys.length
        ? await readArticles(env, currentIssue, { seriesKeys: affectedSeriesKeys })
        : [];
      const articles = candidates.filter(isEligibleOrganizerArticle);
      const draws = await readDraws(env, currentIssue);
      const collectionStatuses = await readCollectionStatuses(env, currentIssue);
      stage = `organize_${targetStage}`;
      const results = affectedSeriesKeys.length
        ? organizeArticleRecords(articles, currentIssue, rules, draws, collectionStatuses, numberAttributes)
        : [];
      stage = `persist_${targetStage}`;
      const scope = await persistResultsWithRecovery(env, runId, results, currentIssue, articles.length, candidates, rules, { full: false, affectedSeriesKeys });
      return { runId, currentIssue, articleCount: scope.validTextMaterials, seriesCount: scope.seriesCount, completed: true };
    };
    if (mode === 'targeted') {
      return runTargeted(await readPendingOrganizerSeriesKeys(env), 'targeted');
    }
    if (mode === 'repair') {
      return runTargeted(await readDuplicateOrganizerSeriesKeys(env), 'repair');
    }
    if (previous && Number(previous.currentIssue) === currentIssue && (algorithmChanged || changeState?.rulesChanged)) {
      const affected = new Set<string>();
      if (algorithmChanged) for (const key of await readOrganizerSeriesKeys(env)) affected.add(key);
      if (changeState?.rulesChanged) for (const key of await readRuleAffectedOrganizerSeriesKeys(env, previous.finishedAt)) affected.add(key);
      if (changeState?.rulesChanged) for (const key of await readPendingOrganizerSeriesKeys(env)) affected.add(key);
      return runTargeted([...affected], algorithmChanged ? 'repair' : 'rules');
    }
    const canRollWindow = mode !== 'reprocess' && Boolean(previous) && Number(previous?.currentIssue) !== currentIssue && Boolean(changeState?.known) && !changeState?.rulesChanged && !algorithmChanged;
    if (canRollWindow && changeState) {
      const currentArticleIds = await readCurrentOrganizerArticleIds(env, currentIssue);
      const existingKeys = await readOrganizerSeriesKeys(env);
      const recentCandidates = await readArticles(env, currentIssue, { articleIds: currentArticleIds, seriesKeys: existingKeys, minIssue: Math.max(1, currentIssue - 9) });
      const derivedKeys = recentCandidates.filter(isEligibleOrganizerArticle).map((article) => stableGroupKey(article, normalizeOrganizerTitle(article.title, rules)));
      const affectedSeriesKeys = [...new Set([...existingKeys, ...changeState.seriesKeys, ...derivedKeys])];
      // recentCandidates already contains the current articles and the
      // existing series' ten-issue window. Re-reading that same window after
      // deriving keys doubled the largest query in a rollover run.
      const candidates = recentCandidates;
      const articles = candidates.filter(isEligibleOrganizerArticle);
      const draws = await readDraws(env, currentIssue);
      const collectionStatuses = await readCollectionStatuses(env, currentIssue);
      stage = 'organize_roll_window';
      const results = organizeArticleRecords(articles, currentIssue, rules, draws, collectionStatuses, numberAttributes);
      stage = 'persist_roll_window';
      const scope = await persistResultsWithRecovery(env, runId, results, currentIssue, articles.length, candidates, rules, { full: false, affectedSeriesKeys, affectedArticleIds: [...currentArticleIds, ...changeState.articleIds, ...changeState.deletedArticleIds] });
      return { runId, currentIssue, articleCount: scope.validTextMaterials, seriesCount: scope.seriesCount, completed: true };
    }
    const canIncrement = mode !== 'reprocess'
      && Boolean(previous)
      && Number(previous?.currentIssue) === currentIssue
      && Boolean(changeState?.known)
      && !changeState?.rulesChanged
      && !algorithmChanged;
    if (canIncrement && changeState) {
      const changedCandidates = changeState.articleIds.length
        ? await readArticles(env, currentIssue, { articleIds: changeState.articleIds })
        : [];
      const derivedKeys = changedCandidates.filter(isEligibleOrganizerArticle)
        .map((article) => stableGroupKey(article, normalizeOrganizerTitle(article.title, rules)));
      const affectedSeriesKeys = [...new Set([...changeState.seriesKeys, ...derivedKeys])];
      const candidates = (changeState.articleIds.length || affectedSeriesKeys.length)
        ? await readArticles(env, currentIssue, { articleIds: changeState.articleIds, seriesKeys: affectedSeriesKeys })
        : [];
      const articles = candidates.filter(isEligibleOrganizerArticle);
      const draws = await readDraws(env, currentIssue);
      const collectionStatuses = await readCollectionStatuses(env, currentIssue);
      stage = 'organize_incremental';
      const results = affectedSeriesKeys.length
        ? organizeArticleRecords(articles, currentIssue, rules, draws, collectionStatuses, numberAttributes)
        : [];
      stage = 'persist_incremental';
      const scope = await persistResultsWithRecovery(env, runId, results, currentIssue, articles.length, candidates, rules, { full: false, affectedSeriesKeys, affectedArticleIds: [...changeState.articleIds, ...changeState.deletedArticleIds] });
      return { runId, currentIssue, articleCount: scope.validTextMaterials, seriesCount: scope.seriesCount, completed: true };
    }
    // Keep the four source reads sequential. They are small, but running them
    // concurrently adds avoidable pressure to the same Preview D1 database.
    const candidates = await readArticles(env, currentIssue);
    const articles = candidates.filter(isEligibleOrganizerArticle);
    const draws = await readDraws(env, currentIssue);
    const collectionStatuses = await readCollectionStatuses(env, currentIssue);
    stage = 'organize';
    const results = organizeArticleRecords(articles, currentIssue, rules, draws, collectionStatuses, numberAttributes);
    stage = 'persist';
    await persistResultsWithRecovery(env, runId, results, currentIssue, articles.length, candidates, rules, { full: true });
    return { runId, currentIssue, articleCount: articles.length, seriesCount: results.length, completed: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const failure = `${stage}: ${message}`.slice(0, 1000);
    if (error instanceof OrganizerCommitUncertainError) {
      return { runId, currentIssue, articleCount: 0, seriesCount: 0, completed: false, error: failure };
    }
    try {
      await withD1Retry(() => env.DB.prepare(`UPDATE article_organizer_runs SET status='failed',finished_at=?,error=? WHERE run_id=?`).bind(nowIso(),failure,runId).run());
    } catch (statusError) {
      console.error('article_organizer_failure_status_update_failed', statusError);
    }
    return { runId, currentIssue, articleCount: 0, seriesCount: 0, completed: false, error: failure };
  }
}

export async function organizeArticles(env: Pick<Env, 'DB' | 'CURRENT_ISSUE_API_URL' | 'WORKER_ENVIRONMENT'>, mode: OrganizerRunMode = 'manual'): Promise<OrganizerRunResult> {
  const startedAt = nowIso();
  const tracker = createD1UsageTracker(env.DB);
  const trackedEnv = { ...env, DB: tracker.db };
  let status = 'completed';
  try {
    const result = await organizeArticlesInternal(trackedEnv, mode);
    status = result.completed ? 'completed' : 'failed';
    const usage = summarizeD1Usage(tracker.results);
    const durationMs = Date.now() - Date.parse(startedAt);
    try {
      await env.DB.prepare('UPDATE article_organizer_runs SET rows_read=?,rows_written=?,query_count=?,duration_ms=? WHERE run_id=?').bind(usage.rowsRead, usage.rowsWritten, tracker.calls, durationMs, result.runId).run();
    } catch { /* compatibility with a not-yet-migrated fixture */ }
    try {
      const metrics = await env.DB.prepare(`SELECT change_summary_json AS changeSummary,rows_read AS rowsRead,rows_written AS rowsWritten,query_count AS queryCount,duration_ms AS durationMs FROM article_organizer_runs WHERE run_id=?`).bind(result.runId).first<Record<string, unknown>>();
      return { ...result, changeSummary: metrics?.changeSummary ? JSON.parse(String(metrics.changeSummary)) as Record<string, number> : undefined, rowsRead: Number(metrics?.rowsRead ?? 0), rowsWritten: Number(metrics?.rowsWritten ?? 0), queryCount: Number(metrics?.queryCount ?? tracker.calls), durationMs: Number(metrics?.durationMs ?? 0) };
    } catch { return result; }
  } catch (error) {
    status = 'failed';
    throw error;
  } finally {
    await recordResourceUsage(env, 'article-organizer.run', tracker.results, startedAt, status, { mode, queryCalls: tracker.calls });
  }
}

export async function clearOrganizerData(env: Pick<Env, 'DB'>, actor: string): Promise<void> {
  const now = nowIso();
  const historyAvailable = await hasOrganizerHistorySchema(env.DB);
  await env.DB.batch([
    ...(historyAvailable ? [prepareD1BoundStatement(env.DB, `INSERT OR IGNORE INTO article_organizer_tombstones(series_key,source_id,column_id,deleted_at,deleted_by,reason)
      SELECT series_key,source_id,column_id,?,?,'clear' FROM article_organizer_series`, [now, actor])] : []),
    env.DB.prepare('DELETE FROM article_organizer_evidence'),
    env.DB.prepare('DELETE FROM article_organizer_records'),
    env.DB.prepare('DELETE FROM article_organizer_series'),
    env.DB.prepare('DELETE FROM article_organizer_frequency'),
    env.DB.prepare('DELETE FROM article_organizer_inputs'),
    env.DB.prepare('DELETE FROM article_organizer_scope'),
    env.DB.prepare(`INSERT INTO audit_logs(action,actor,target_type,target_id,detail_json,created_at) VALUES('article_organizer_clear',?,'article_organizer','all','{}',?)`).bind(actor, now),
  ]);
}

export async function deleteOrganizerSeries(env: Pick<Env, 'DB'>, ids: number[], actor: string): Promise<number> {
  const uniqueIds = [...new Set(ids.filter((value) => Number.isSafeInteger(value) && value > 0))];
  if (!uniqueIds.length) throw new Error('请选择要删除的整理系列。');
  const historyAvailable = await hasOrganizerHistorySchema(env.DB);
  const statements: D1PreparedStatement[] = [];
  const deleteIndexes: number[] = [];
  const now = nowIso();
  for (const chunk of safeParameterChunks(uniqueIds, { fixedParams: 2, paramsPerRow: 1 })) {
    const placeholders = chunk.map(() => '?').join(',');
    if (historyAvailable) statements.push(prepareD1BoundStatement(env.DB, `INSERT OR IGNORE INTO article_organizer_tombstones(series_key,source_id,column_id,deleted_at,deleted_by,reason)
      SELECT series_key,source_id,column_id,?,?,'manual_delete' FROM article_organizer_series WHERE id IN (${placeholders})`, [now, actor, ...chunk]));
    deleteIndexes.push(statements.length);
    statements.push(prepareD1BoundStatement(env.DB, `DELETE FROM article_organizer_series WHERE id IN (${placeholders})`, chunk));
  }
  const results = await env.DB.batch(statements);
  const deleted = deleteIndexes.reduce((sum, index) => sum + Number(results[index].meta.changes ?? 0), 0);
  await env.DB.prepare(`INSERT INTO audit_logs(action,actor,target_type,target_id,detail_json,created_at) VALUES('article_organizer_delete',?,'article_organizer','batch',?,?)`).bind(actor, JSON.stringify({ ids: uniqueIds, deleted }), nowIso()).run();
  return deleted;
}

export async function upsertOrganizerRule(env: Pick<Env, 'DB'>, input: OrganizerRule): Promise<void> {
  if (!input.pattern.trim() || input.pattern.length > 200 || input.replacement.length > 200) throw new Error('整理规则内容无效。');
  if (input.verificationStatus && !['pending_review', 'verified', 'disabled'].includes(input.verificationStatus)) throw new Error('规则核验状态无效。');
  const now = nowIso();
  try {
    if (input.id) {
      await env.DB.prepare(`UPDATE article_organizer_rules SET rule_type=?,rule_scope=?,verification_status=?,pattern=?,replacement=?,gameplay=?,updated_at=?,is_enabled=? WHERE id=?`).bind(input.ruleType,input.ruleScope ?? input.gameplay ?? 'custom',input.verificationStatus ?? 'pending_review',input.pattern.trim(),input.replacement,input.gameplay ?? null,now,input.verificationStatus === 'disabled' ? 0 : 1,input.id).run();
    } else {
      await env.DB.prepare(`INSERT INTO article_organizer_rules(rule_type,rule_scope,verification_status,pattern,replacement,gameplay,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(rule_type,pattern,replacement) DO UPDATE SET rule_scope=excluded.rule_scope,verification_status=excluded.verification_status,gameplay=excluded.gameplay,updated_at=excluded.updated_at,is_enabled=1`).bind(input.ruleType,input.ruleScope ?? input.gameplay ?? 'custom',input.verificationStatus ?? 'pending_review',input.pattern.trim(),input.replacement,input.gameplay ?? null,now,now).run();
    }
  } catch {
    await env.DB.prepare(`INSERT INTO article_organizer_rules(rule_type,pattern,replacement,gameplay,created_at,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(rule_type,pattern,replacement) DO UPDATE SET gameplay=excluded.gameplay,updated_at=excluded.updated_at,is_enabled=1`).bind(input.ruleType,input.pattern.trim(),input.replacement,input.gameplay ?? null,now,now).run();
  }
}

export async function setOrganizerRuleEnabled(env: Pick<Env, 'DB'>, id: number, enabled: boolean): Promise<void> {
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('规则编号无效。');
  const now = nowIso();
  try {
    await env.DB.prepare('UPDATE article_organizer_rules SET is_enabled=?,verification_status=?,updated_at=? WHERE id=?').bind(enabled ? 1 : 0, enabled ? 'pending_review' : 'disabled', now, id).run();
  } catch {
    await env.DB.prepare('UPDATE article_organizer_rules SET is_enabled=?,updated_at=? WHERE id=?').bind(enabled ? 1 : 0, now, id).run();
  }
}

export async function upsertOrganizerRuleCatalog(env: Pick<Env, 'DB'>, input: RuleCatalogEntry, actor = 'admin'): Promise<void> {
  if (!input.ruleKey.trim() || !input.categoryKey.trim() || !input.name.trim()) throw new Error('规则库字段不完整。');
  if (!['fixed', 'annual', 'source_custom'].includes(input.kind)) throw new Error('规则类型无效。');
  if (!['pending_review', 'verified', 'disabled'].includes(input.verificationStatus)) throw new Error('规则核验状态无效。');
  const now = nowIso();
  const enabled = input.verificationStatus === 'verified' && input.isEnabled ? 1 : 0;
  const snapshot = JSON.stringify({ ruleKey: input.ruleKey, categoryKey: input.categoryKey, name: input.name, kind: input.kind, verificationStatus: input.verificationStatus, isEnabled: enabled, version: input.version || 'v1', sourceReference: input.sourceReference, notes: input.notes });
  if (input.id) {
    await env.DB.prepare(`UPDATE article_organizer_rule_catalog SET rule_key=?,category_key=?,display_name=?,rule_kind=?,verification_status=?,is_enabled=?,version=?,source_reference=?,notes=?,updated_at=? WHERE id=?`)
      .bind(input.ruleKey.trim(), input.categoryKey.trim(), input.name.trim(), input.kind, input.verificationStatus, enabled, input.version || 'v1', input.sourceReference ?? '', input.notes ?? '', now, input.id).run();
    await env.DB.prepare(`INSERT OR IGNORE INTO article_organizer_rule_versions(rule_id,version,snapshot_json,changed_by,changed_at,change_reason) VALUES(?,?,?,?,?,?)`)
      .bind(input.id, input.version || 'v1', snapshot, actor, now, '规则库编辑').run();
    return;
  }
  const result = await env.DB.prepare(`INSERT INTO article_organizer_rule_catalog(rule_key,category_key,display_name,rule_kind,verification_status,is_enabled,version,source_reference,notes,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(rule_key) DO UPDATE SET category_key=excluded.category_key,display_name=excluded.display_name,rule_kind=excluded.rule_kind,verification_status=excluded.verification_status,is_enabled=excluded.is_enabled,version=excluded.version,source_reference=excluded.source_reference,notes=excluded.notes,updated_at=excluded.updated_at RETURNING id`)
    .bind(input.ruleKey.trim(), input.categoryKey.trim(), input.name.trim(), input.kind, input.verificationStatus, enabled, input.version || 'v1', input.sourceReference ?? '', input.notes ?? '', now, now).first<{ id: number }>();
  if (result?.id) await env.DB.prepare(`INSERT OR IGNORE INTO article_organizer_rule_versions(rule_id,version,snapshot_json,changed_by,changed_at,change_reason) VALUES(?,?,?,?,?,?)`)
    .bind(Number(result.id), input.version || 'v1', snapshot, actor, now, '规则库新增或更新').run();
}

export async function setOrganizerRuleCatalogEnabled(env: Pick<Env, 'DB'>, id: number, enabled: boolean, actor = 'admin'): Promise<void> {
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('规则库编号无效。');
  const now = nowIso();
  const status = enabled ? 'verified' : 'disabled';
  await env.DB.prepare('UPDATE article_organizer_rule_catalog SET is_enabled=?,verification_status=?,updated_at=? WHERE id=?').bind(enabled ? 1 : 0, status, now, id).run();
  await env.DB.prepare(`INSERT OR IGNORE INTO article_organizer_rule_versions(rule_id,version,snapshot_json,changed_by,changed_at,change_reason)
    SELECT id,version,json_object('ruleKey',rule_key,'categoryKey',category_key,'name',display_name,'kind',rule_kind,'verificationStatus',verification_status,'isEnabled',is_enabled,'sourceReference',source_reference,'notes',notes),?,?,?
    FROM article_organizer_rule_catalog WHERE id=?`).bind(actor, now, enabled ? '启用规则' : '停用规则', id).run();
}

export async function upsertOrganizerRuleValue(env: Pick<Env, 'DB'>, input: {
  id?: number;
  ruleId: number;
  year?: number;
  issueFrom?: number;
  issueTo?: number;
  dateFrom?: string;
  dateTo?: string;
  number?: number;
  value: string;
  verificationStatus: OrganizerRuleVerificationStatus;
  sourceReference: string;
  notes: string;
}): Promise<void> {
  if (!Number.isSafeInteger(input.ruleId) || input.ruleId <= 0 || !input.value.trim()) throw new Error('规则值字段不完整。');
  if (input.number != null && (!Number.isSafeInteger(input.number) || input.number < 1 || input.number > 49)) throw new Error('号码必须在01至49范围内。');
  if (input.verificationStatus === 'verified' && !input.sourceReference.trim()) throw new Error('已核验规则值必须填写可追溯来源。');
  const now = nowIso();
  const binds = [input.ruleId, input.year ?? null, input.issueFrom ?? null, input.issueTo ?? null, input.dateFrom || null, input.dateTo || null, input.number ?? null, input.value.trim(), input.verificationStatus, input.sourceReference.trim(), input.notes.trim(), now, now];
  if (input.id) {
    await env.DB.prepare(`UPDATE article_organizer_rule_values SET rule_id=?,effective_year=?,effective_issue_from=?,effective_issue_to=?,effective_date_from=?,effective_date_to=?,number=?,value=?,verification_status=?,source_reference=?,notes=?,updated_at=? WHERE id=?`).bind(...binds.slice(0, 12), input.id).run();
    return;
  }
  await env.DB.prepare(`INSERT INTO article_organizer_rule_values(rule_id,effective_year,effective_issue_from,effective_issue_to,effective_date_from,effective_date_to,number,value,verification_status,source_reference,notes,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(...binds).run();
}

export async function getOrganizerAutomaticSetting(env: Pick<Env, 'DB'>): Promise<boolean> {
  try {
    const row = await env.DB.prepare('SELECT auto_enabled AS autoEnabled FROM article_organizer_settings WHERE id=1').first<{ autoEnabled: number }>();
    return Number(row?.autoEnabled ?? 0) === 1;
  } catch {
    return false;
  }
}

export async function setOrganizerAutomaticSetting(env: Pick<Env, 'DB'>, enabled: boolean, actor: string): Promise<void> {
  await env.DB.prepare(`INSERT INTO article_organizer_settings(id,auto_enabled,updated_at,updated_by,last_result,last_error) VALUES(1,?,?,?,?,NULL)
    ON CONFLICT(id) DO UPDATE SET auto_enabled=excluded.auto_enabled,updated_at=excluded.updated_at,updated_by=excluded.updated_by`).bind(enabled ? 1 : 0, nowIso(), actor, enabled ? 'enabled' : 'disabled').run();
}

export async function runAutomaticOrganizerIfDue(env: Pick<Env, 'DB' | 'CURRENT_ISSUE_API_URL' | 'WORKER_ENVIRONMENT'>, clock = new Date()): Promise<OrganizerRunResult | undefined> {
  if (!await getOrganizerAutomaticSetting(env)) return undefined;
  const minute = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', minute: '2-digit' }).format(clock));
  if (minute % 30 !== 0) return undefined;
  const recent = new Date(clock.getTime() - 20 * 60 * 1000).toISOString();
  const row = await env.DB.prepare(`SELECT run_id FROM article_organizer_runs WHERE mode='automatic' AND started_at>=? LIMIT 1`).bind(recent).first();
  if (row) return undefined;
  return organizeArticles(env, 'automatic');
}

async function readOrganizerScope(env: Pick<Env, 'DB'>, seriesRows: ReadonlyArray<Record<string, unknown>>): Promise<OrganizerScopeStats> {
  try {
    const row = await env.DB.prepare(`SELECT raw_materials AS rawMaterials,valid_text_materials AS validTextMaterials,excluded_image_materials AS excludedImageMaterials,excluded_comment_materials AS excludedCommentMaterials,recognized_gameplay_count AS recognizedGameplayCount,series_count AS seriesCount,ready_series_count AS readySeriesCount,insufficient_series_count AS insufficientSeriesCount,pending_recognition_series_count AS pendingRecognitionSeriesCount FROM article_organizer_scope WHERE id=1`).first<Record<string, unknown>>();
    if (row) {
      const derived = buildOrganizerScopeStats([], seriesRows);
      return {
        rawMaterials: Number(row.rawMaterials ?? 0), validTextMaterials: Number(row.validTextMaterials ?? 0), excludedImageMaterials: Number(row.excludedImageMaterials ?? 0), excludedCommentMaterials: Number(row.excludedCommentMaterials ?? 0), recognizedGameplayCount: Number(row.recognizedGameplayCount ?? 0), seriesCount: Number(row.seriesCount ?? 0), readySeriesCount: Number(row.readySeriesCount ?? 0), insufficientSeriesCount: Number(row.insufficientSeriesCount ?? 0), pendingRecognitionSeriesCount: Number(row.pendingRecognitionSeriesCount ?? 0),
        windowCoveredSeriesCount: derived.windowCoveredSeriesCount, actualCompleteTenSeriesCount: derived.actualCompleteTenSeriesCount, gapSeriesCount: derived.gapSeriesCount, readyForStatisticsSeriesCount: derived.readyForStatisticsSeriesCount, pendingRuleSeriesCount: derived.pendingRuleSeriesCount, pendingDrawSeriesCount: derived.pendingDrawSeriesCount, unknownSeriesCount: derived.unknownSeriesCount,
      };
    }
  } catch { /* old local fixtures do not have 0025 */ }
  return buildOrganizerScopeStats([], seriesRows);
}

async function readOrganizerFrequency(env: Pick<Env, 'DB'>, seriesIds?: readonly number[]): Promise<Array<Record<string, unknown>>> {
  if (seriesIds && !seriesIds.length) return [];
  try {
    const rows = seriesIds
      ? { results: await readRowsByInChunks<Record<string, unknown>>(env.DB, 'SELECT f.series_id AS seriesId,f.gameplay,f.sub_play AS subPlay,f.direction,f.number,f.count FROM article_organizer_frequency f', 'f.series_id', seriesIds) }
      : await env.DB.prepare(`SELECT f.series_id AS seriesId,f.gameplay,f.sub_play AS subPlay,f.direction,f.number,f.count FROM article_organizer_frequency f ORDER BY f.gameplay,f.sub_play,f.direction,f.count DESC,f.number`).all<Record<string, unknown>>();
    if ((rows.results ?? []).length) return rows.results ?? [];
  } catch { /* old local fixtures do not have 0025 */ }
  const legacyRows = seriesIds
    ? { results: await readRowsByInChunks<Record<string, unknown>>(env.DB, `SELECT s.id AS seriesId,s.gameplay,s.sub_play AS subPlay,s.direction,json_each.value->>'number' AS number,json_each.value->>'count' AS count FROM article_organizer_series s,json_each(s.frequency_json)`, 's.id', seriesIds) }
    : await env.DB.prepare(`SELECT s.id AS seriesId,s.gameplay,s.sub_play AS subPlay,s.direction,json_each.value->>'number' AS number,json_each.value->>'count' AS count FROM article_organizer_series s,json_each(s.frequency_json) ORDER BY s.gameplay,s.sub_play,s.direction,CAST(json_each.value->>'count' AS INTEGER) DESC,CAST(json_each.value->>'number' AS INTEGER)`).all<Record<string, unknown>>();
  return legacyRows.results ?? [];
}

interface OrganizerCurrentFrequencyRead {
  issueNo?: number;
  rows: Array<Record<string, unknown>>;
}

async function readOrganizerCurrentFrequency(env: Pick<Env, 'DB'>, currentIssue: number | undefined): Promise<OrganizerCurrentFrequencyRead> {
  if (!Number.isSafeInteger(currentIssue) || Number(currentIssue) <= 0) return { rows: [] };
  const issueRow = await env.DB.prepare(`SELECT MAX(r.issue_no) AS issueNo
    FROM article_organizer_records r
    JOIN article_organizer_series s ON s.id=r.series_id
    WHERE r.mark='prediction' AND r.issue_no<=? AND s.window_span=10 AND s.real_count=10 AND s.is_ready=1`).bind(currentIssue).first<{ issueNo?: number | null }>();
  const frequencyIssue = Number(issueRow?.issueNo ?? 0);
  if (!Number.isSafeInteger(frequencyIssue) || frequencyIssue <= 0) return { rows: [] };
  const rows = await env.DB.prepare(`SELECT r.series_id AS seriesId,s.gameplay,s.sub_play AS subPlay,s.direction,r.numbers_json AS numbersJson
    FROM article_organizer_records r
    JOIN article_organizer_series s ON s.id=r.series_id
    WHERE r.mark='prediction' AND r.issue_no=? AND s.window_span=10 AND s.real_count=10 AND s.is_ready=1
    ORDER BY s.gameplay,s.sub_play,s.direction,r.series_id`).bind(frequencyIssue).all<Record<string, unknown>>();
  const output: Array<Record<string, unknown>> = [];
  for (const row of rows.results ?? []) {
    let numbers: unknown[] = [];
    try { const parsed = JSON.parse(String(row.numbersJson ?? '[]')) as unknown; numbers = Array.isArray(parsed) ? parsed : []; } catch { numbers = []; }
    for (const value of [...new Set(numbers.map(Number).filter((number) => Number.isInteger(number) && number >= 1 && number <= 49))]) {
      output.push({ seriesId: Number(row.seriesId), gameplay: String(row.gameplay ?? ''), subPlay: String(row.subPlay ?? ''), direction: String(row.direction ?? ''), number: value, count: 1, issueNo: frequencyIssue });
    }
  }
  return { issueNo: frequencyIssue, rows: output };
}

export async function getArticleOrganizerData(env: Pick<Env, 'DB' | 'CURRENT_ISSUE_API_URL' | 'WORKER_ENVIRONMENT'>, search: URLSearchParams): Promise<OrganizerData> {
  const currentIssue = await readEffectiveCurrentIssue(env);
  const tab = search.get('tab') ?? 'overview';
  const query = {
    q: search.get('q') ?? '', sourceId: search.get('sourceId') ?? '', columnId: search.get('columnId') ?? '',
    completeness: search.get('completeness') ?? '', hits: search.get('hits') ?? '', misses: search.get('misses') ?? '', gaps: search.get('gaps') ?? '',
    hitRateMin: search.get('hitRateMin') ?? '', hitRateMax: search.get('hitRateMax') ?? '', currentIssue: search.get('currentIssue') ?? '',
    number: search.get('number') ?? '', seriesId: search.get('seriesId') ?? '',
    ruleId: search.get('ruleId') ?? '', ruleScope: search.get('ruleScope') ?? '', ruleType: search.get('ruleType') ?? '',
    pattern: search.get('pattern') ?? '', replacement: search.get('replacement') ?? '', gameplay: search.get('gameplay') ?? '',
    verificationStatus: search.get('verificationStatus') ?? '', ruleYear: search.get('ruleYear') ?? '', catalogId: search.get('catalogId') ?? '',
  };
  const seriesWhere: string[] = [];
  const seriesBinds: unknown[] = [];
  if (query.q) { seriesWhere.push('(s.gameplay LIKE ? OR s.normalized_title LIKE ?)'); seriesBinds.push(`%${query.q}%`, `%${query.q}%`); }
  if (query.sourceId) { seriesWhere.push('s.source_id=?'); seriesBinds.push(query.sourceId); }
  if (query.columnId) { seriesWhere.push('s.column_id=?'); seriesBinds.push(query.columnId); }
  if (query.seriesId) { seriesWhere.push('s.id=?'); seriesBinds.push(query.seriesId); }
  if (query.completeness === 'complete') seriesWhere.push('s.real_count=10 AND s.window_span=10');
  if (query.completeness === 'window') seriesWhere.push('s.window_span=10');
  if (query.completeness === 'incomplete') seriesWhere.push('s.real_count<10');
  if (query.completeness === 'gaps') seriesWhere.push('COALESCE(rs.gapCount,0)>0');
  if (query.hits !== '') { seriesWhere.push('COALESCE(rs.hitCount,0)=?'); seriesBinds.push(query.hits); }
  if (query.misses !== '') { seriesWhere.push('COALESCE(rs.missCount,0)=?'); seriesBinds.push(query.misses); }
  if (query.gaps !== '') { seriesWhere.push('COALESCE(rs.gapCount,0)=?'); seriesBinds.push(query.gaps); }
  if (query.hitRateMin !== '') { seriesWhere.push('CASE WHEN COALESCE(rs.hitCount,0)+COALESCE(rs.missCount,0)=0 THEN NULL ELSE 100.0*rs.hitCount/(rs.hitCount+rs.missCount) END>=?'); seriesBinds.push(query.hitRateMin); }
  if (query.hitRateMax !== '') { seriesWhere.push('CASE WHEN COALESCE(rs.hitCount,0)+COALESCE(rs.missCount,0)=0 THEN NULL ELSE 100.0*rs.hitCount/(rs.hitCount+rs.missCount) END<=?'); seriesBinds.push(query.hitRateMax); }
  if (query.currentIssue) { seriesWhere.push("EXISTS (SELECT 1 FROM article_organizer_records cr WHERE cr.series_id=s.id AND cr.issue_no=? AND cr.mark='prediction')"); seriesBinds.push(query.currentIssue); }
  // The organizer page used to read every record, snapshot and frequency row
  // for every tab.  Keep the overview's precomputed series stats, but only
  // load the expensive detail datasets on the tab that renders them.
  const needsSeriesStats = tab === 'overview' || tab === 'titles' || query.hits !== '' || query.misses !== '' || query.gaps !== '' || query.hitRateMin !== '' || query.hitRateMax !== '' || query.completeness === 'gaps';
  const seriesStatsFields = needsSeriesStats
    ? 'COALESCE(rs.hitCount,0) AS hitCount,COALESCE(rs.missCount,0) AS missCount,COALESCE(rs.gapCount,0) AS historyGapCount,CASE WHEN COALESCE(rs.hitCount,0)+COALESCE(rs.missCount,0)=0 THEN NULL ELSE 100.0*rs.hitCount/(rs.hitCount+rs.missCount) END AS hitRate'
    : '0 AS hitCount,0 AS missCount,0 AS historyGapCount,0 AS hitRate';
  const seriesStatsJoin = needsSeriesStats
    ? `LEFT JOIN (SELECT series_id,SUM(CASE WHEN verification_status='verified_hit' THEN 1 ELSE 0 END) AS hitCount,SUM(CASE WHEN verification_status='verified_miss' THEN 1 ELSE 0 END) AS missCount,SUM(CASE WHEN mark='missing' THEN 1 ELSE 0 END) AS gapCount FROM article_organizer_records GROUP BY series_id) rs ON rs.series_id=s.id`
    : '';
  const seriesSql = `SELECT s.id,s.source_id AS sourceId,s.column_id AS columnId,src.name AS sourceName,c.name AS columnName,s.current_article_id AS currentArticleId,s.raw_article_deleted AS rawArticleDeleted,s.normalized_title AS title,s.gameplay,s.sub_play AS subPlay,s.direction,s.recognition_status AS recognitionStatus,s.reason,s.window_span AS windowSpan,s.real_count AS realCount,s.gap_count AS gapCount,s.is_ready AS isReady,s.frequency_json AS frequencyJson,${seriesStatsFields}
    FROM article_organizer_series s
    JOIN sources src ON src.id=s.source_id
    JOIN source_columns c ON c.id=s.column_id
    ${seriesStatsJoin}
    ${seriesWhere.length ? `WHERE ${seriesWhere.join(' AND ')}` : ''}
    ORDER BY s.is_ready DESC,s.updated_at DESC`;
  const shouldReadRecords = tab === 'records' || tab === 'history';
  const shouldReadCurrentPredictions = tab === 'overview' || tab === 'titles' || tab === 'frequency';
  // A newly published issue can become the control-plane target before the
  // organizer has materialized its prediction rows.  The frequency tab must
  // use the latest completed materialized issue in that case, and expose the
  // issue number to the UI instead of silently returning an empty table.
  const frequencyRead = tab === 'frequency' ? await readOrganizerCurrentFrequency(env, currentIssue) : { rows: [] as Array<Record<string, unknown>> };
  const predictionsIssue = tab === 'frequency' ? (frequencyRead.issueNo ?? currentIssue) : currentIssue;
  const [lastRun, series, records, rules, automaticEnabled, currentPredictions, availableColumns] = await Promise.all([
    env.DB.prepare('SELECT run_id AS runId,mode,status,current_issue AS currentIssue,article_count AS articleCount,series_count AS seriesCount,error,started_at AS startedAt,finished_at AS finishedAt,change_summary_json AS changeSummary,rows_read AS rowsRead,rows_written AS rowsWritten,query_count AS queryCount,duration_ms AS durationMs FROM article_organizer_runs ORDER BY started_at DESC LIMIT 1').first<Record<string, unknown>>(),
    env.DB.prepare(seriesSql).bind(...seriesBinds).all<Record<string, unknown>>(),
    shouldReadRecords ? (async () => {
      const base = `SELECT r.id,r.series_id AS seriesId,r.issue_no AS issueNo,r.issue_key AS issueKey,r.issue_epoch AS issueEpoch,r.issue_year AS issueYear,r.mark,r.missing_kind AS missingKind,r.pick_text AS pickText,r.numbers_json AS numbersJson,r.source_label AS sourceLabel,r.verification_status AS verificationStatus,r.verified_hit_count AS verifiedHitCount,s.normalized_title AS title,s.gameplay,s.sub_play AS subPlay,s.direction,c.name AS columnName,src.name AS sourceName`;
      const joins = ` FROM article_organizer_records r JOIN article_organizer_series s ON s.id=r.series_id JOIN sources src ON src.id=s.source_id JOIN source_columns c ON c.id=s.column_id`;
      const recordWhere: string[] = [];
      const recordBinds: unknown[] = [];
      if (query.seriesId) { recordWhere.push('s.id=?'); recordBinds.push(query.seriesId); }
      if (query.number) { recordWhere.push('EXISTS (SELECT 1 FROM json_each(r.numbers_json) n WHERE CAST(n.value AS INTEGER)=?)'); recordBinds.push(query.number); }
      const where = `${recordWhere.length ? ` WHERE ${recordWhere.join(' AND ')}` : ''} ORDER BY r.issue_key DESC,r.id DESC`;
      if (await hasOrganizerHistorySchema(env.DB)) {
        return await env.DB.prepare(`${base},snap.body_fragment AS snapshotBodyFragment,snap.raw_article_deleted AS snapshotRawArticleDeleted,
          chk.check_status AS drawCheckStatus,chk.hit_count AS drawCheckHitCount,chk.expected_hit_count AS drawCheckExpectedHitCount,
          chk.collection_timing AS drawCheckTiming,chk.source_unverified AS drawCheckSourceUnverified${joins}
          LEFT JOIN article_organizer_evidence_snapshots snap ON snap.record_id=r.id AND snap.id=(SELECT latest.id FROM article_organizer_evidence_snapshots latest WHERE latest.record_id=r.id ORDER BY latest.captured_at DESC,latest.id DESC LIMIT 1)
          LEFT JOIN article_organizer_draw_check_current chk ON chk.record_id=r.id${where}`).bind(...recordBinds).all<Record<string, unknown>>();
      }
      return await env.DB.prepare(`${base}${joins}${where}`).bind(...recordBinds).all<Record<string, unknown>>();
    })() : Promise.resolve({ results: [] as Array<Record<string, unknown>> }),
    (async () => {
      try { return await env.DB.prepare('SELECT id,rule_type AS ruleType,rule_scope AS ruleScope,verification_status AS verificationStatus,pattern,replacement,gameplay,is_enabled AS isEnabled,sort_order AS sortOrder,updated_at AS updatedAt FROM article_organizer_rules ORDER BY rule_scope,rule_type,sort_order,id').all<Record<string, unknown>>(); }
      catch { return await env.DB.prepare('SELECT id,rule_type AS ruleType,pattern,replacement,gameplay,is_enabled AS isEnabled,sort_order AS sortOrder,updated_at AS updatedAt FROM article_organizer_rules ORDER BY rule_type,sort_order,id').all<Record<string, unknown>>(); }
    })(),
    getOrganizerAutomaticSetting(env),
    shouldReadCurrentPredictions
      ? env.DB.prepare(`SELECT r.series_id AS seriesId,r.issue_no AS issueNo,r.pick_text AS pickText,r.numbers_json AS numbersJson,s.gameplay,s.sub_play AS subPlay,s.direction
        FROM article_organizer_records r JOIN article_organizer_series s ON s.id=r.series_id
        WHERE r.mark='prediction' AND r.issue_no=? ORDER BY r.series_id`).bind(predictionsIssue ?? -1).all<Record<string, unknown>>()
      : Promise.resolve({ results: [] as Array<Record<string, unknown>> }),
    env.DB.prepare('SELECT DISTINCT c.id,c.name FROM source_columns c JOIN article_organizer_series s ON s.column_id=c.id ORDER BY c.name,c.id').all<Record<string, unknown>>(),
  ]);
  const selectedRuleYear = query.ruleYear && /^20\d{2}$/u.test(query.ruleYear)
    ? Number(query.ruleYear)
    : tab === 'rules' ? await readCurrentOrganizerRuleYear(env) : undefined;
  const ruleCatalogRead = tab === 'rules' ? await readOrganizerRuleCatalog(env, selectedRuleYear) : { catalog: [], numberAttributes: [] };
  const seriesRows = series.results ?? [];
  const filterActive = Boolean(query.q || query.sourceId || query.columnId || query.seriesId || query.completeness || query.hits || query.misses || query.gaps || query.hitRateMin || query.hitRateMax || query.currentIssue);
  return { currentIssue, frequencyIssue: frequencyRead.issueNo, lastRun, series: seriesRows, records: records.results ?? [], frequency: frequencyRead.rows, rules: rules.results ?? [], ruleCatalog: ruleCatalogRead.catalog, numberAttributes: ruleCatalogRead.numberAttributes, currentPredictions: currentPredictions.results ?? [], automaticEnabled, availableColumns: (availableColumns.results ?? []).map((row) => ({ id: Number(row.id), name: String(row.name ?? '') })), scopeStats: await readOrganizerScope(env, seriesRows), query };
}
