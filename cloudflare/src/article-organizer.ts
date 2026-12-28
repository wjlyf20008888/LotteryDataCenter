import { LOTTERY_ID, nowIso, type Env } from './domain';
import { readEffectiveCurrentIssue } from './current-issue';
import { resolveReverificationPlay } from './draw-reverification';
import { createD1UsageTracker, recordResourceUsage, summarizeD1Usage } from './resource-monitor';
import { parseDrawNumbersJson } from './lottery-verification';
import { buildCurrentNumberFrequency, type CurrentFrequencyRecord, type CurrentNumberFrequency } from './current-number-frequency';
import { D1_SAFE_BATCH_SIZE, prepareD1BoundStatement, safeParameterChunks } from './d1-safe-batch';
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
  recognizeOrganizerRuleEvidence,
  recognizeOrganizerRuleShape,
  resolveOrganizerRuleShape,
} from './article-organizer-rule-recognition';

const NUMBERS = Array.from({ length: 49 }, (_, index) => index + 1);
const CHINESE_DIGITS = '零一二三四五六七八九';
// Bump this whenever the materialized organizer contract changes. A manual
// run after an upgrade must rebuild the affected result instead of returning
// the previous run as an unchanged no-op.
const ORGANIZER_ALGORITHM_VERSION = 'organizer-v8-evidence-pairs';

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
  currentFrequency?: CurrentNumberFrequency;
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
interface PredictionCandidate extends OrganizerIssueIdentity { pickText: string; label: string; mark: 'observed' | 'unverified' | 'conflict'; conflictReason?: string; explicitSegment?: boolean }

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
  return /杀|特|肖|尾|码|波|单双|大小|家禽|野兽|段|头|行|合|五行|前肖|后肖|生肖|挂牌|平码|不出|必中|绝杀|[一二三四五六七八九十\d]+中[一二三四五六七八九十\d]+/u.test(label);
}

function pairedBodyEvidence(label: string, pick: string) {
  // An uncertain component cannot establish a set of independent series.
  if (/[?？]/u.test(pick)) return [];
  const localLabel = label.replace(/^(?:(?:20\d{2})\s*年)?(?:第\s*)?\d{1,4}\s*期[：:\s]*/u, '').trim();
  return recognizeOrganizerRuleEvidence(localLabel, pick);
}

function extractPredictions(block: BodyBlock | undefined): PredictionCandidate[] {
  if (!block) return [];
  const output: PredictionCandidate[] = [];
  const paired = (label: string, pickText: string, mark: 'observed' | 'unverified'): boolean => {
    const evidence = pairedBodyEvidence(label, pickText);
    if (evidence.length < 2) return false;
    for (const item of evidence) output.push({ ...block, label: item.label, pickText: item.pickText, mark, explicitSegment: true });
    return true;
  };
  for (const original of [block.label, ...block.lines]) {
    // Split only at separators outside brackets with an explicit next label.
    // A list of values inside one bracket cannot establish label/value pairs.
    const parts = original.match(/(?:[^；;【】]|【[^】]*】)+/gu) ?? [original];
    const labeled = (part: string): boolean => {
      const withoutIssue = part.trim().replace(/^(?:(?:20\d{2})\s*年)?(?:第\s*)?\d{1,4}\s*期[：:\s]*/u, '');
      const prefix = withoutIssue.includes('【') ? withoutIssue.slice(0, withoutIssue.indexOf('【')) : withoutIssue.match(/^(.*?)[：:]/u)?.[1] ?? '';
      return predictionLabelLikely(prefix);
    };
    const lines = parts.length > 1 && parts.every(labeled) ? parts : [original];
    for (const line of lines) {
    const bracket = line.match(/【([^【】]+)】\s*[=＝]*\s*[开開](.*)$/u);
    if (bracket) {
      const label = line.slice(0, bracket.index ?? 0).trim();
      if (paired(label, bracket[1].trim(), /[?？]/u.test(bracket[2]) ? 'unverified' : 'observed')) continue;
      const labels = label.split(/[\/／|｜]/u).filter(predictionLabelLikely);
      const ambiguous = labels.length > 1 || /[；;]/u.test(bracket[1]) || /【[^【】]+】/u.test(bracket[2]);
      output.push({ ...block, pickText: ambiguous ? '' : bracket[1].trim(), label,
        mark: ambiguous ? 'conflict' : /[?？]/u.test(bracket[2]) ? 'unverified' : 'observed',
        conflictReason: ambiguous ? '多个玩法的标签和值无法可靠对应' : undefined });
      continue;
    }
    const colon = line.match(/^(.{1,100}?)[：:]\s*(.{1,100})$/u);
    if (!colon || !predictionLabelLikely(colon[1])) continue;
    const pickText = colon[2].replace(/\s*(?:开|開|准|命中|预测|預測)\s*[?？0-9，,、-]*.*$/u, '').trim();
    if (!pickText || /^(?:说明|說明|解释|解釋|拼音|出处|出處|示例|示範)/u.test(colon[1])) continue;
    if (paired(colon[1], pickText, /[?？]|(?:开|開)\s*$/.test(colon[2]) ? 'unverified' : 'observed')) continue;
    const ambiguous = colon[1].split(/[\/／|｜]/u).filter(predictionLabelLikely).length > 1 || /[；;]/u.test(pickText);
    output.push({ ...block, pickText: ambiguous ? '' : pickText, label: colon[1],
      mark: ambiguous ? 'conflict' : /[?？]|(?:开|開)\s*$/.test(colon[2]) ? 'unverified' : 'observed',
      conflictReason: ambiguous ? '多个玩法的标签和值无法可靠对应' : undefined });
    }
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
  // The segment label owns its direction and gameplay. A composite article
  // title must never turn a positive segment into an exclusion.
  const localLabel = predictionLabelLikely(label) || /正选|推荐|不中/u.test(label);
  const fallbackTitle = /[\/／|｜]/u.test(title) ? '' : title;
  const sourceText = flat(localLabel ? label : fallbackTitle);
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
    // Values vary each issue. The sub-play describes the rule shape only,
    // matching the existing gameplay/direction series identity.
    subPlay = gameplay;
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
    const declared = clean(label).match(/([一二三四五六七八九十两\d]+)肖/u)?.[1]?.replace(/两/g, '二');
    const declaredCount = declared && (/^\d+$/u.test(declared) ? Number(declared)
      : Array.from({ length: 12 }, (_, i) => i + 1).find((n) => numberWords(n) === declared));
    const count = declaredCount && declaredCount >= 1 && declaredCount <= 12 ? declaredCount : value.length;
    subPlay = `${/平特|平肖|平码肖|仲特平/u.test(text) ? '平特' : '生肖'}·${numberWords(count)}肖`;
    const selected = [...new Set([...value].flatMap((zodiac) => numbersForVerifiedAttribute(numberAttributes, '生肖', zodiac) ?? []))];
    if (count !== value.length) reason = '生肖数量与标签不一致';
    else if (!selected.length) reason = '年度生肖映射未核验'; else numbers = selected.sort((a, b) => a - b);
  } else if (/^(\d尾)+$/u.test(value)) {
    gameplay = '尾数';
    subPlay = `${gameplay}·${numberWords(digitNumbers.length)}尾`;
    numbers = NUMBERS.filter((number) => digitNumbers.includes(Number(resolveFixedAttribute('尾数', number))));
  } else if (/^[单双]$/u.test(value)) {
    gameplay = '单双'; subPlay = '单双'; numbers = NUMBERS.filter((number) => value === resolveFixedAttribute('单双', number));
  } else if (/^(大|小)$/u.test(value)) {
    gameplay = '大小'; subPlay = '大小';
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
  if (reason === '生肖数量与标签不一致') return legacyClassification;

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
  // Prediction values vary each issue and do not identify a series.
  return `${stableGroupKey(article, normalizedTitle)}|${flat(canonicalGameplayName(classification.gameplay))}|${classification.direction}`;
}

function predictionSegmentLabel(label: string): string {
  return flat(label.replace(/^(?:(?:20\d{2})\s*年)?(?:第\s*)?\d{1,4}\s*期[：:\s]*/u, ''));
}

function segmentSeriesKey(article: OrganizerArticle, normalizedTitle: string, classification: ClassifiedPrediction, prediction: PredictionCandidate): string {
  const key = stableSeriesKey(article, normalizedTitle, classification);
  const label = predictionSegmentLabel(prediction.label);
  // Only independently paired body labels establish a separate series.
  // A composite title by itself cannot establish the correspondence.
  if (!prediction.explicitSegment || !label || prediction.conflictReason || !predictionLabelLikely(prediction.label)
    || /[\/／|｜]/u.test(prediction.label)) return key;
  const base = stableGroupKey(article, normalizedTitle);
  return `${base}|label:${label}|${flat(canonicalGameplayName(classification.gameplay))}|${classification.direction}`;
}

function stableSeriesBaseKey(seriesKey: string): string {
  const directionSeparator = seriesKey.lastIndexOf('|');
  const gameplaySeparator = directionSeparator < 0 ? -1 : seriesKey.lastIndexOf('|', directionSeparator - 1);
  return gameplaySeparator < 0 ? seriesKey : seriesKey.slice(0, gameplaySeparator);
}

const STRUCTURAL_CONFLICT = '同一系列存在不同结构细分玩法，需人工核对';

// Only compare structural forms. Zodiac names, numbers and attribute values
// change each issue and must never be used as series identity.
function structuralPlay(gameplay: string, subPlay: string): string | undefined {
  const value = clean(subPlay);
  if (canonicalGameplayName(gameplay) === '生肖') {
    const match = value.match(/^(生肖|平特)·([一二三四五六七八九十]+)肖$/u);
    if (match) return `${match[1]}:${match[2]}肖`;
  }
  const combination = value.match(/^([一二三四五六七八九十]+)中([一二三四五六七八九十]+)$/u);
  if (combination) return `组合:${combination[1]}中${combination[2]}`;
  return undefined;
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
    const labelsByIssue = new Map<string, Set<string>>();
    for (const prediction of parsed) {
      if (!prediction.pickText || prediction.mark === 'conflict' || /[\/／|｜]/u.test(prediction.label)) continue;
      const labels = labelsByIssue.get(prediction.issueKey) ?? new Set<string>();
      labels.add(predictionSegmentLabel(prediction.label));
      labelsByIssue.set(prediction.issueKey, labels);
    }
    const independentLabels = new Set<string>();
    for (const labels of labelsByIssue.values()) if (labels.size > 1) for (const label of labels) independentLabels.add(label);
    for (const prediction of parsed) {
      if (independentLabels.has(predictionSegmentLabel(prediction.label))) prediction.explicitSegment = true;
    }
    const predictions: PredictionCandidate[] = parsed.length || article.issueNo !== currentIssue
      ? parsed
      : [{ ...articleIssueIdentity(article, currentIssue), pickText: '', label: article.title, mark: 'unverified' }];
    for (const prediction of predictions) {
      const classification: ClassifiedPrediction = prediction.conflictReason
        ? { gameplay: '待识别', subPlay: '待识别', direction: '待核', numbers: [], reason: prediction.conflictReason }
        : classifyOrganizerPrediction(prediction.pickText, prediction.label, normalizedTitle, rules, numberAttributes);
      const identity = articleIssueIdentity(article, prediction.issueNo, prediction.issueKey, prediction.issueYear);
      candidates.push({ ...identity, article, prediction, classification, seriesKey: segmentSeriesKey(article, normalizedTitle, classification, prediction), articleIds: [article.id] });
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
    const structures = new Set(group.map((candidate) => structuralPlay(candidate.classification.gameplay, candidate.classification.subPlay)).filter(Boolean));
    if (structures.size > 1) {
      // Keep the source references for checkpointing, without mixing picks or
      // contributing numbers to statistics. Persistence preserves old rows.
      const issues = new Map<string, OrganizerIssueRecord>();
      for (const candidate of group) {
        const record = issues.get(candidate.issueKey);
        if (record) record.evidenceArticleIds = [...new Set([...record.evidenceArticleIds, candidate.article.id])];
        else issues.set(candidate.issueKey, { issueNo: candidate.issueNo, issueKey: candidate.issueKey,
          issueYear: candidate.issueYear, issueEpoch: candidate.issueEpoch, articleId: candidate.article.id,
          mark: 'conflict', pickText: '', numbers: [], sourceLabel: '', verificationStatus: 'conflict', evidenceArticleIds: [candidate.article.id] });
      }
      output.push({ sourceId: current.article.sourceId, columnId: current.article.columnId, columnName: current.article.columnName,
        seriesKey, rawTitle: current.article.title, normalizedTitle: normalizeOrganizerTitle(current.article.title, rules),
        gameplay: current.classification.gameplay, subPlay: '待核', direction: current.classification.direction,
        recognitionStatus: 'conflict', reason: STRUCTURAL_CONFLICT, currentArticleId: current.article.id,
        windowSpan: 0, realCount: 0, gapCount: 0, ready: false, frequency: NUMBERS.map((number) => ({ number, count: 0 })),
        records: [...issues.values()] });
      continue;
    }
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
      const sameLabel = predictionSegmentLabel(existing.prediction.label) === predictionSegmentLabel(candidate.prediction.label);
      const conflict = existingPick !== candidatePick || !sameLabel || existing.prediction.mark === 'conflict' || candidate.prediction.mark === 'conflict';
      byIssue.set(candidate.issueKey, {
        ...existing,
        article: candidate.article.id >= existing.article.id ? candidate.article : existing.article,
        articleIds: [...new Set([...existing.articleIds, ...candidate.articleIds])],
        prediction: { ...existing.prediction, pickText: conflict ? '' : existing.prediction.pickText, mark: conflict ? 'conflict' : existing.prediction.mark },
        classification: { ...existing.classification, numbers: conflict ? [] : existing.classification.numbers,
          reason: conflict ? '同一期玩法标签或预测内容冲突' : existing.classification.reason },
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
      // Ten collected issues are not necessarily ten consecutive issues.
      // Keep gaps in the window, and do not infer the final issue of a prior
      // year when the annual boundary has not been established.
      const samePeriod = sortedKnown.filter((item) => item.issueYear === current.issueYear
        && item.issueEpoch === current.issueEpoch && item.issueNo <= currentIssue);
      const first = Math.max(1, currentIssue - 9, Math.min(currentIssue, ...samePeriod.map((item) => item.issueNo)));
      window = Array.from({ length: currentIssue - first + 1 }, (_, offset) => {
        const issueNo = first + offset;
        if (issueNo === currentIssue) return currentIdentity;
        const matches = samePeriod.filter((item) => item.issueNo === issueNo);
        return matches.length === 1 ? matches[0] : issueIdentity(issueNo, current.issueYear, current.issueEpoch);
      });
      if (first === 1 && currentIssue < 10) {
        // Retain explicitly identified prior-year evidence for display. Without
        // a confirmed year-end boundary it cannot establish a complete window.
        const earlier = sortedKnown.filter((item) => item.order < window[0].order
          && (item.issueYear !== current.issueYear || item.issueEpoch !== current.issueEpoch));
        window = [...earlier.slice(-(10 - window.length)), ...window];
      }
    }
    const records: OrganizerIssueRecord[] = [];
    for (const issue of [...window].sort((a, b) => b.order - a.order)) {
      const candidate = byIssue.get(issue.issueKey);
      const isCurrent = issue.issueKey === currentIdentity.issueKey || (!hasExplicitEpoch && issue.issueNo === currentIssue);
      if (candidate) {
        const mark = candidate.prediction.mark === 'conflict' ? 'conflict' : isCurrent ? 'prediction' : candidate.prediction.mark;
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
        const missingKind = collectionStatus === 'completed' || collectionStatus === 'succeeded' ? 'source_omission'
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
    const reason = currentClassification.reason ?? (records.some((record) => record.mark === 'conflict') ? '同一期文章内容冲突' : undefined);
    const hasCurrentPrediction = records.some((record) => record.issueNo === currentIssue && record.mark === 'prediction');
    const confirmedWindow = !hasExplicitEpoch || window.every((item) => item.issueYear === current.issueYear && item.issueEpoch === current.issueEpoch);
    output.push({ sourceId: current.article.sourceId, columnId: current.article.columnId, columnName: current.article.columnName, seriesKey, rawTitle: current.article.title, normalizedTitle: normalizeOrganizerTitle(current.article.title, rules), gameplay: currentClassification.gameplay, subPlay: currentClassification.subPlay, direction: currentClassification.direction, recognitionStatus: records.some((record) => record.mark === 'conflict') ? 'conflict' : reason || currentClassification.direction === '待核' ? 'pending_review' : 'recognized', reason, currentArticleId: currentCandidate.article.id, windowSpan: window.length, realCount, gapCount, ready: confirmedWindow && window.length === 10 && realCount === 10 && hasCurrentPrediction && !reason && records.every((record) => record.numbers.length > 0) && currentClassification.numbers.length > 0, frequency, records });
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
        const missingKind = collectionStatus === 'completed' || collectionStatus === 'succeeded' ? 'source_omission'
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
  // Selectors form a union. JSON bindings keep the number of D1 reads bounded
  // even when a rollover covers many series. Empty selectors cannot mask others.
  const predicates: string[] = [];
  const params: unknown[] = [];
  const bindList = (values: readonly unknown[]): string => {
    const json = JSON.stringify(values);
    if (new TextEncoder().encode(json).byteLength > 1_000_000) throw new Error('article_organizer_selection_too_large');
    return json;
  };
  if (articleIds.length) {
    predicates.push('a.id IN (SELECT value FROM json_each(?))');
    params.push(bindList(articleIds));
  }
  if (seriesKeys.length) {
    const keys = bindList(seriesKeys);
    // Drive the lookup from the small key set through the input-key index.
    // The binary range covers precisely keys beginning with the '|' suffix.
    predicates.push(`a.id IN (SELECT article_id FROM article_organizer_inputs WHERE series_key IN (SELECT value FROM json_each(?))
      UNION ALL SELECT i.article_id FROM json_each(?) k CROSS JOIN article_organizer_inputs i
      WHERE i.series_key>=k.value || '|' AND i.series_key<k.value || '}')`);
    params.push(keys, keys);
  }
  if (selection.issueOnly !== undefined) { predicates.push('a.issue_no=?'); params.push(selection.issueOnly); }
  if (selection.minIssue !== undefined) { predicates.push('a.issue_no>=?'); params.push(selection.minIssue); }
  if (!predicates.length && (selection.articleIds !== undefined || selection.seriesKeys !== undefined)) return [];
  const selections = [{ sql: predicates.join(' OR '), params }];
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
  rolloverSeriesKeys?: string[];
  algorithmRepair?: boolean;
  repairPairPrefixes?: string[];
  changedSeriesKeys?: string[];
};

async function readOrganizerChangeState(env: Pick<Env, 'DB'>, currentIssue: number, previousFinishedAt?: string | null, includeRolloverKeys = false): Promise<OrganizerChangeState> {
  const schema = await env.DB.prepare("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='article_organizer_inputs') AS inputs, EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='article_organizer_rule_catalog') AS catalog").first<{ inputs: number; catalog: number }>();
  if (!schema?.inputs) return { known: false, changed: 1, articleIds: [], seriesKeys: [], deletedArticleIds: [], rulesChanged: true };
  const catalogCheck = schema.catalog ? " OR EXISTS(SELECT 1 FROM article_organizer_rule_catalog WHERE updated_at>COALESCE(?,''))" : '';
  const state = await env.DB.prepare("SELECT EXISTS(SELECT 1 FROM article_organizer_inputs LIMIT 1) AS hasCheckpoints, EXISTS(SELECT 1 FROM article_organizer_inputs WHERE is_eligible=1 AND series_key IS NULL) AS unmappedEligible, (EXISTS(SELECT 1 FROM article_organizer_rules WHERE updated_at>COALESCE(?,''))" + catalogCheck + ') AS rulesChanged')
    .bind(...(schema.catalog ? [previousFinishedAt ?? null, previousFinishedAt ?? null] : [previousFinishedAt ?? null])).first<{ hasCheckpoints: number; unmappedEligible: number; rulesChanged: number }>();
  const rolloverKeys = includeRolloverKeys ? ' UNION ALL SELECT 0,series_key,2 FROM article_organizer_series' : '';
  const rows = await env.DB.prepare("SELECT a.id AS articleId,i.series_key AS previousSeriesKey,0 AS deleted FROM articles a JOIN sources s ON s.id=a.source_id LEFT JOIN article_organizer_inputs i ON i.article_id=a.id WHERE a.issue_no>0 AND a.is_deleted=0 AND (a.lottery_id=? OR (a.lottery_id IS NULL AND s.lottery_id=?)) AND (i.article_id IS NULL OR i.content_hash<>a.content_hash OR i.updated_checkpoint_at<a.updated_at) UNION ALL SELECT i.article_id,i.series_key,1 FROM article_organizer_inputs i LEFT JOIN articles a ON a.id=i.article_id WHERE a.id IS NULL OR a.is_deleted=1" + rolloverKeys)
    .bind(LOTTERY_ID, LOTTERY_ID).all<{ articleId: number; previousSeriesKey: string | null; deleted: number }>();
  const valid = (n: number) => Number.isSafeInteger(n) && n > 0;
  const articleIds = [...new Set((rows.results ?? []).filter(r => r.deleted === 0).map(r => Number(r.articleId)).filter(valid))];
  const deletedArticleIds = [...new Set((rows.results ?? []).filter(r => r.deleted === 1).map(r => Number(r.articleId)).filter(valid))];
  const seriesKeys = [...new Set((rows.results ?? []).filter(r => r.deleted !== 2).map(r => r.previousSeriesKey).filter((v): v is string => Boolean(v)))];
  const changedSeriesKeys = [...seriesKeys];
  // Older composite rows may have checkpointed a merged label/value. Revisit
  // only those series even when their raw article hashes are unchanged.
  const scopeVersion = await env.DB.prepare('SELECT updated_by AS version FROM article_organizer_scope WHERE id=1').first<{ version: string }>();
  const algorithmRepair = scopeVersion?.version !== ORGANIZER_ALGORITHM_VERSION;
  const mixed = algorithmRepair ? await env.DB.prepare(`SELECT DISTINCT s.source_id AS sourceId,s.column_id AS columnId,s.normalized_title AS title,
      r.source_label AS label,r.pick_text AS pick
    FROM article_organizer_series s JOIN article_organizer_records r ON r.series_id=s.id
    WHERE s.recognition_status<>'conflict' AND instr(s.series_key,'|label:')=0
      AND r.source_label LIKE '% / %' AND r.pick_text LIKE '%；%'`).all<{ sourceId: number; columnId: number; title: string; label: string; pick: string }>() : undefined;
  const mixedKeys = new Set<string>();
  const repairPairPrefixes = new Set<string>();
  for (const row of mixed?.results ?? []) {
    const evidence = pairedBodyEvidence(row.label, row.pick);
    if (evidence.length < 2) continue;
    const base = `${row.sourceId}|${row.columnId}|${flat(row.title)}`;
    mixedKeys.add(base);
    for (const part of evidence) repairPairPrefixes.add(base + '|label:' + predictionSegmentLabel(part.label) + '|');
  }
  seriesKeys.push(...[...mixedKeys].filter((key) => !seriesKeys.includes(key)));
  const rolloverSeriesKeys = [...new Set((rows.results ?? []).filter(r => r.deleted === 2).map(r => r.previousSeriesKey).filter((v): v is string => Boolean(v)))];
  const rulesChanged = Number(state?.rulesChanged ?? 0) === 1;
  const known = Number(state?.hasCheckpoints ?? 0) === 1 && Number(state?.unmappedEligible ?? 0) === 0;
  return { known, changed: articleIds.length + deletedArticleIds.length + mixedKeys.size + (rulesChanged ? 1 : 0),
    articleIds, seriesKeys, deletedArticleIds, rulesChanged, rolloverSeriesKeys, algorithmRepair,
    repairPairPrefixes: [...repairPairPrefixes], changedSeriesKeys };
}

function id(): string {
  return crypto.randomUUID();
}

async function readRowsByInChunks<T>(db: Env['DB'], queryPrefix: string, column: string, values: readonly unknown[]): Promise<T[]> {
  const rows: T[] = [];
  for (let offset = 0; offset < values.length; offset += 1000) {
    const json = JSON.stringify(values.slice(offset, offset + 1000));
    const result = await withD1Retry(() => prepareD1BoundStatement(db, queryPrefix + ' WHERE ' + column + ' IN (SELECT value FROM json_each(?))', [json]).all<T>());
    rows.push(...(result.results ?? []));
  }
  return rows;
}

async function readRowsBySeriesKeys<T>(db: Env['DB'], queryPrefix: string, values: readonly string[]): Promise<T[]> {
  const rows: T[] = [];
  // A single scan per group avoids one series-table scan per OR chunk.
  for (let offset = 0; offset < values.length; offset += 1000) {
    const keys = values.slice(offset, offset + 1000);
    const indexed = keys.map((key) => {
      const [source, column] = key.split('|');
      return [Number(source), Number(column), key];
    });
    const canUseIndex = indexed.every(([source, column]) => typeof source === 'number' && Number.isSafeInteger(source) && source > 0
      && typeof column === 'number' && Number.isSafeInteger(column) && column > 0);
    const json = JSON.stringify(canUseIndex ? indexed : keys);
    const condition = canUseIndex ? `WHERE id IN (SELECT s.id FROM json_each(?) k CROSS JOIN article_organizer_series s
      WHERE s.source_id=json_extract(k.value,'$[0]') AND s.column_id=json_extract(k.value,'$[1]')
        AND s.series_key>=json_extract(k.value,'$[2]') AND s.series_key<json_extract(k.value,'$[2]') || '}'
        AND (s.series_key=json_extract(k.value,'$[2]') OR substr(s.series_key,length(json_extract(k.value,'$[2]'))+1,1)='|'))`
      : `WHERE series_key IN (SELECT value FROM json_each(?))
         OR EXISTS (SELECT 1 FROM json_each(?) k WHERE instr(series_key, k.value || '|')=1)`;
    const result = await withD1Retry(() => prepareD1BoundStatement(db, `${queryPrefix} ${condition}`, canUseIndex ? [json] : [json, json]).all<T>());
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

const ORGANIZER_MATERIAL_SCOPE_SQL = `SELECT
      SUM(CASE WHEN is_comment=0 THEN 1 ELSE 0 END) AS rawMaterials,
      SUM(CASE WHEN is_comment=0 AND is_eligible=1 THEN 1 ELSE 0 END) AS validTextMaterials,
      SUM(CASE WHEN is_comment=0 AND is_pure_image=1 THEN 1 ELSE 0 END) AS excludedImageMaterials,
      SUM(CASE WHEN is_comment=1 THEN 1 ELSE 0 END) AS excludedCommentMaterials
      FROM article_organizer_inputs`;
const ORGANIZER_SERIES_SCOPE_SQL = `SELECT COUNT(*) AS seriesCount,
      COUNT(DISTINCT CASE WHEN gameplay<>'待识别' THEN gameplay END) AS recognizedGameplayCount,
      SUM(CASE WHEN real_count>=10 AND is_ready=1 THEN 1 ELSE 0 END) AS readySeriesCount,
      SUM(CASE WHEN window_span<10 THEN 1 ELSE 0 END) AS insufficientSeriesCount,
      SUM(CASE WHEN gameplay='待识别' THEN 1 ELSE 0 END) AS pendingRecognitionSeriesCount
      FROM article_organizer_series`;

type OrganizerPersistenceScope = Pick<OrganizerScopeStats, 'validTextMaterials' | 'seriesCount'>;
const ORGANIZER_PERSISTED_SCOPE_SQL = 'SELECT valid_text_materials AS validTextMaterials,series_count AS seriesCount FROM article_organizer_scope WHERE id=1';

function persistedOrganizerScope(result: D1Result): OrganizerPersistenceScope {
  const row = (result.results as Array<Record<string, unknown>> ?? [])[0];
  if (!row) throw new Error('article_organizer_scope_missing');
  return { validTextMaterials: Number(row.validTextMaterials ?? 0), seriesCount: Number(row.seriesCount ?? 0) };
}

type OrganizerPersistMode = { full: boolean; algorithmRepair?: boolean; affectedSeriesKeys?: readonly string[]; affectedArticleIds?: readonly number[] };

class OrganizerCommitUncertainError extends Error {}

// Plan every mutation before issuing a write. D1 executes one batch as a
// transaction. Splitting this plan into batches would expose partial results.
class OrganizerAtomicPlan {
  readonly statements: D1PreparedStatement[] = [];
  private bytes = 0;
  private guardBytes = 0;
  constructor(private readonly db: Env['DB']) {}

  add(sql: string, params: readonly unknown[] = []): void {
    this.statements.push(prepareD1BoundStatement(this.db, sql, params));
  }

  rows(rows: ReadonlyArray<ReadonlyArray<unknown>>, sql: string, rawGuard = false): void {
    const encoder = new TextEncoder();
    const append = (part: ReadonlyArray<ReadonlyArray<unknown>>): void => {
      const json = JSON.stringify(part);
      const size = encoder.encode(json).byteLength;
      if (size > (rawGuard ? 1024 * 1024 : 256 * 1024)) {
        if (part.length < 2) throw new Error('article_organizer_atomic_row_too_large');
        const middle = Math.floor(part.length / 2);
        append(part.slice(0, middle));
        append(part.slice(middle));
        return;
      }
      if (rawGuard) {
        this.guardBytes += size;
        if (this.guardBytes > 32 * 1024 * 1024) throw new Error('article_organizer_atomic_guard_payload_too_large');
      } else {
        this.bytes += size;
        if (this.bytes > 8 * 1024 * 1024) throw new Error('article_organizer_atomic_payload_too_large');
      }
      this.add(sql, [json]);
    };
    // Bound by UTF-8 size first. A larger row ceiling reduces the number of
    // statements for compact plans while keeping each bound value small.
    for (let offset = 0; offset < rows.length; offset += 1000) append(rows.slice(offset, offset + 1000));
  }

  checkSize(): void {
    if (this.statements.length > D1_SAFE_BATCH_SIZE) throw new Error('article_organizer_atomic_batch_too_large');
  }
}

const jsonField = (index: number): string => "json_extract(j.value,'$[" + index + "]')";
const jsonFields = (start: number, end: number): string => Array.from({ length: end - start }, (_, index) => jsonField(start + index)).join(',');

// Resolve IDs inside the transaction, after any new series have been inserted.
// Historical duplicates use the same oldest ID as the normal read path.
const plannedSeriesId = (): string => "(SELECT s.id FROM article_organizer_series s WHERE s.source_id=" + jsonField(0)
  + " AND s.column_id=" + jsonField(1) + " AND s.series_key=" + jsonField(2) + " ORDER BY s.id LIMIT 1)";
// Most series already have an ID. Send the natural key only for new series.
const compactSeriesId = (): string => "CASE WHEN json_type(j.value,'$[0]')='integer' THEN " + jsonField(0)
  + " ELSE (SELECT s.id FROM article_organizer_series s WHERE s.source_id=json_extract(j.value,'$[0][0]')"
  + " AND s.column_id=json_extract(j.value,'$[0][1]') AND s.series_key=json_extract(j.value,'$[0][2]') ORDER BY s.id LIMIT 1) END";
const plannedRecordId = (): string => "(SELECT r.id FROM article_organizer_records r WHERE r.series_id="
  + compactSeriesId() + " AND r.issue_key=" + jsonField(1) + ")";

type OrganizerPersistenceView = {
  historyAvailable: boolean;
  series: Array<Record<string, unknown>>;
  records: Array<Record<string, unknown>>;
  frequency: Array<Record<string, unknown>>;
};

async function hasOrganizerHistorySchema(db: Env['DB']): Promise<boolean> {
  const result = await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('article_organizer_evidence_snapshots','article_organizer_run_changes','article_organizer_tombstones')").all<{ name: string }>();
  const count = new Set((result.results ?? []).map((row) => row.name)).size;
  if (count !== 0 && count !== 3) throw new Error('article_organizer_history_schema_incomplete');
  return count === 3;
}

async function hasDrawRecheckCheckpoints(db: Env['DB']): Promise<boolean> {
  return Boolean(await db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='draw_recheck_checkpoints'").first());
}

async function hasDrawRecheckPendingRecords(db: Env['DB']): Promise<boolean> {
  return Boolean(await db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='draw_recheck_pending_records'").first());
}

// Keep a unique invalidation marker. The rechecker must compare checked_at
// when committing its checkpoint so an older in-flight check cannot erase it.
// A legacy record without a year invalidates matching issue numbers across
// years conservatively. It never assigns a year to the record.
function drawCheckpointInvalidationSql(predicate: string): string {
  return `INSERT INTO draw_recheck_checkpoints(issue_id,draw_updated_at,corroboration_count,corroboration_updated_at,checked_at)
    SELECT DISTINCT d.id,'organizer_invalidated',0,NULL,? FROM article_organizer_series s
    JOIN article_organizer_records r ON r.series_id=s.id JOIN issues d ON d.issue_no=r.issue_no
      AND (r.issue_year IS NULL OR d.issue_year=r.issue_year)
    WHERE d.lottery_id=? AND d.issue_year BETWEEN 2000 AND 2100 AND (${predicate})
    ON CONFLICT(issue_id) DO UPDATE SET draw_updated_at=excluded.draw_updated_at,
      corroboration_count=excluded.corroboration_count,corroboration_updated_at=NULL,checked_at=excluded.checked_at`;
}

function drawPendingForSeriesSql(predicate: string): string {
  return `INSERT INTO draw_recheck_pending_records(record_id,issue_no,queued_at,reason)
    SELECT r.id,r.issue_no,?,'organizer' FROM article_organizer_series s
    JOIN article_organizer_records r ON r.series_id=s.id JOIN sources src ON src.id=s.source_id
    LEFT JOIN articles a ON a.id=r.article_id
    WHERE s.recognition_status='recognized' AND r.mark='observed'
      AND r.verification_status IN ('unverified','verified_hit','verified_miss')
      AND COALESCE(a.lottery_id,src.lottery_id)=? AND (${predicate})
    ON CONFLICT(record_id) DO UPDATE SET queued_at=excluded.queued_at,reason=excluded.reason`;
}

// This view is only used to plan changes. It is never used to delete and
// reinsert a backup, so a failed read or write cannot destroy historical data.
async function readOrganizerPersistenceView(env: Pick<Env, 'DB'>, mode: OrganizerPersistMode, results: readonly OrganizerSeriesResult[]): Promise<OrganizerPersistenceView> {
  const historyAvailable = await hasOrganizerHistorySchema(env.DB);
  const seriesSql = 'SELECT id,source_id,column_id,series_key,raw_title,normalized_title,gameplay,sub_play,direction,recognition_status,reason,current_article_id,first_issue,last_issue,window_span,real_count,gap_count,is_ready,frequency_json,raw_article_deleted,updated_at FROM article_organizer_series';
  const series = mode.full
    ? (await env.DB.prepare(seriesSql).all<Record<string, unknown>>()).results ?? []
    : await readRowsBySeriesKeys<Record<string, unknown>>(env.DB, seriesSql, [...new Set(mode.affectedSeriesKeys ?? [])]);
  const uniqueSeries = [...new Map(series.map((row) => [Number(row.id), row])).values()].sort((a, b) => Number(a.id) - Number(b.id));
  const ids = uniqueSeries.map((row) => Number(row.id));
  const recordSql = 'SELECT id,series_id,issue_no,issue_key,issue_epoch,issue_year,article_id,mark,missing_kind,numbers_json,pick_text,source_label,verification_status,verified_hit_count,evidence_json,updated_at FROM article_organizer_records';
  const frequencySql = 'SELECT series_id,gameplay,sub_play,direction,number,count,updated_at FROM article_organizer_frequency';
  // Only the proposed window and synthetic gaps can affect this plan. Older
  // observed records are retained in place without loading their payloads.
  const issueKeys = [...new Set(results.flatMap((result) => result.records.map((record) => record.issueKey ?? String(record.issueNo))))];
  const records: Array<Record<string, unknown>> = [];
  if (issueKeys.length) {
    const keys = JSON.stringify(issueKeys);
    for (let offset = 0; offset < ids.length; offset += 1000) {
      const rows = await prepareD1BoundStatement(env.DB, recordSql + ` WHERE series_id IN (SELECT value FROM json_each(?))
        AND (mark='missing' OR issue_key IN (SELECT value FROM json_each(?)))`, [JSON.stringify(ids.slice(offset, offset + 1000)), keys])
        .all<Record<string, unknown>>();
      records.push(...(rows.results ?? []));
    }
  }
  const frequency = mode.full
    ? (await env.DB.prepare(frequencySql).all<Record<string, unknown>>()).results ?? []
    : await readRowsByInChunks<Record<string, unknown>>(env.DB, frequencySql, 'series_id', ids);
  return { historyAvailable, series: uniqueSeries, records, frequency };
}

async function persistResultsWithRecovery(env: Pick<Env, 'DB'>, runId: string, results: OrganizerSeriesResult[], currentIssue: number, _articleCount: number, candidates: ReadonlyArray<OrganizerArticle>, rules: ReadonlyArray<OrganizerRule>, mode: OrganizerPersistMode): Promise<OrganizerPersistenceScope> {
  const view = await readOrganizerPersistenceView(env, {
    ...mode,
    affectedSeriesKeys: [...(mode.affectedSeriesKeys ?? []), ...results.flatMap((result) => [result.seriesKey, stableSeriesBaseKey(result.seriesKey)])],
  }, results);
  const drawCheckpointsAvailable = await hasDrawRecheckCheckpoints(env.DB);
  const drawPendingAvailable = await hasDrawRecheckPendingRecords(env.DB);
  const now = nowIso();
  const plan = new OrganizerAtomicPlan(env.DB);
  // The invalid status deliberately violates the existing CHECK if this run
  // has been fenced or removed. The guard and all writes share the transaction.
  plan.add("INSERT INTO article_organizer_runs(run_id,mode,status,current_issue,started_at) SELECT ?,'manual','invalid',?,? WHERE NOT EXISTS (SELECT 1 FROM article_organizer_runs WHERE run_id=? AND status='running') OR EXISTS (SELECT 1 FROM article_organizer_runs WHERE run_id<>? AND status='running')", [runId, currentIssue, now, runId, runId]);

  const tombstones = new Map<string, string>();
  const inheritedTombstones = new Map<string, string>();
  const segmentBase = (key: string): string | undefined => {
    const separator = key.indexOf('|label:');
    return separator < 0 ? undefined : key.slice(0, separator);
  };
  if (view.historyAvailable) {
    const keys = [...new Set([...results.map((result) => result.seriesKey), ...view.series.map((row) => String(row.series_key))])];
    const rows = await readRowsByInChunks<Record<string, unknown>>(env.DB,
      'SELECT series_key,source_id,column_id,deleted_at FROM article_organizer_tombstones', 'series_key', keys);
    for (const row of rows) tombstones.set(row.source_id + '|' + row.column_id + '|' + row.series_key, String(row.deleted_at));
    const bases = [...new Set(results.flatMap((result) => {
      const base = segmentBase(result.seriesKey);
      return base ? [JSON.stringify([result.sourceId,result.columnId,base])] : [];
    }))].map((value) => JSON.parse(value) as unknown[]);
    for (let offset = 0; offset < bases.length; offset += 1000) {
      const rows = await prepareD1BoundStatement(env.DB, `SELECT t.source_id,t.column_id,json_extract(k.value,'$[2]') AS base,
        MAX(t.deleted_at) AS deleted_at FROM json_each(?) k CROSS JOIN article_organizer_tombstones t
        WHERE t.source_id=json_extract(k.value,'$[0]') AND t.column_id=json_extract(k.value,'$[1]')
          AND t.series_key>=json_extract(k.value,'$[2]') || '|' AND t.series_key<json_extract(k.value,'$[2]') || '}'
          AND instr(t.series_key,'|label:')=0 GROUP BY t.source_id,t.column_id,k.value`,
      [JSON.stringify(bases.slice(offset,offset + 1000))]).all<Record<string, unknown>>();
      for (const row of rows.results ?? []) inheritedTombstones.set(row.source_id + '|' + row.column_id + '|' + row.base, String(row.deleted_at));
    }
  }
  const articles = new Map(candidates.map((article) => [article.id, article]));
  const inputRows = new Map<number, Record<string, unknown>>();
  const candidateIds = [...articles.keys()];
  for (let offset = 0; offset < candidateIds.length; offset += 1000) {
    const ids = JSON.stringify(candidateIds.slice(offset, offset + 1000));
    const rows = await prepareD1BoundStatement(env.DB, 'SELECT * FROM article_organizer_inputs WHERE article_id IN (SELECT value FROM json_each(?))', [ids])
      .all<Record<string, unknown>>();
    for (const row of rows.results ?? []) {
      inputRows.set(Number(row.article_id), row);
    }
  }
  const identity = (source: unknown, column: unknown, key: unknown): string => JSON.stringify([Number(source), Number(column), String(key)]);
  const resultIdentity = (result: OrganizerSeriesResult): string => identity(result.sourceId, result.columnId, result.seriesKey);
  const retire: unknown[][] = [];
  const active = results.filter((result) => {
    const exactKey = result.sourceId + '|' + result.columnId + '|' + result.seriesKey;
    const base = segmentBase(result.seriesKey);
    const inherited = base ? inheritedTombstones.get(result.sourceId + '|' + result.columnId + '|' + base) : undefined;
    const deletedAt = [tombstones.get(exactKey), inherited].filter((value): value is string => value !== undefined).sort().at(-1);
    if (deletedAt === undefined) return true;
    const ids = [...(result.currentArticleId ? [result.currentArticleId] : []), ...result.records.flatMap((record) => record.evidenceArticleIds)];
    const fresh = ids.some((id) => {
      const article = articles.get(id);
      return article?.issueNo === currentIssue && [article.updatedAt, article.collectedAt]
        .some((time) => Date.parse(String(time ?? '')) > Date.parse(deletedAt));
    });
    if (fresh && tombstones.has(exactKey)) retire.push([result.sourceId, result.columnId, result.seriesKey]);
    return fresh;
  });
  if (new Set(active.map(resultIdentity)).size !== active.length) throw new Error('article_organizer_duplicate_result_key');

  const seriesByKey = new Map<string, Record<string, unknown>>();
  for (const row of view.series) {
    const key = identity(row.source_id, row.column_id, row.series_key);
    if (!seriesByKey.has(key)) seriesByKey.set(key, row);
  }
  const usedIds = new Set(active.map((result) => Number(seriesByKey.get(resultIdentity(result))?.id ?? 0)).filter(Boolean));
  const baseCounts = new Map<string, number>();
  for (const result of active) {
    const base = identity(result.sourceId, result.columnId, stableSeriesBaseKey(result.seriesKey));
    baseCounts.set(base, (baseCounts.get(base) ?? 0) + 1);
  }
  const renames: unknown[][] = [];
  for (const result of active) {
    if (seriesByKey.has(resultIdentity(result))) continue;
    // A split cannot assign the old ID to an arbitrary child.
    if (segmentBase(result.seriesKey)) continue;
    if (baseCounts.get(identity(result.sourceId, result.columnId, stableSeriesBaseKey(result.seriesKey))) !== 1) continue;
    const legacy = view.series.find((row) => !usedIds.has(Number(row.id))
      && Number(row.source_id) === result.sourceId && Number(row.column_id) === result.columnId
      && (row.gameplay === '待识别' || row.recognition_status === 'pending_review' || row.direction === '待核')
      && stableSeriesBaseKey(String(row.series_key)) === stableSeriesBaseKey(result.seriesKey)
      && !tombstones.has(row.source_id + '|' + row.column_id + '|' + row.series_key));
    if (legacy) {
      usedIds.add(Number(legacy.id));
      seriesByKey.set(resultIdentity(result), legacy);
      renames.push([legacy.id, result.seriesKey, now]);
    }
  }
  // A delete, tombstone, or series update may occur while the plan is being
  // built. Fence stale plans inside the transaction before applying any edits.
  const identityGuards = active.map((result) => {
    const existing = seriesByKey.get(resultIdentity(result));
    return [result.sourceId,result.columnId,result.seriesKey,
      existing && existing.series_key === result.seriesKey ? existing.id : null,
      existing?.id ?? null,existing?.series_key ?? null,existing?.updated_at ?? null,
      tombstones.get(result.sourceId + '|' + result.columnId + '|' + result.seriesKey) ?? null,runId,
      segmentBase(result.seriesKey) ?? null,
      segmentBase(result.seriesKey) ? inheritedTombstones.get(result.sourceId + '|' + result.columnId + '|' + segmentBase(result.seriesKey)) ?? null : null];
  });
  const tombstoneGuard = view.historyAvailable
    ? ' OR (SELECT t.deleted_at FROM article_organizer_tombstones t WHERE t.source_id=' + jsonField(0)
      + ' AND t.column_id=' + jsonField(1) + ' AND t.series_key=' + jsonField(2) + ') IS NOT ' + jsonField(7)
      + ' OR (' + jsonField(9) + ' IS NOT NULL AND (SELECT MAX(t.deleted_at) FROM article_organizer_tombstones t'
      + ' WHERE t.source_id=' + jsonField(0) + ' AND t.column_id=' + jsonField(1)
      + ' AND t.series_key>=' + jsonField(9) + " || '|' AND t.series_key<" + jsonField(9)
      + " || '}' AND instr(t.series_key,'|label:')=0) IS NOT " + jsonField(10) + ')'
    : '';
  plan.rows(identityGuards, "UPDATE article_organizer_runs SET status='invalid' WHERE run_id IN (SELECT " + jsonField(8)
    + ' FROM json_each(?) j WHERE ' + plannedSeriesId() + ' IS NOT ' + jsonField(3)
    + ' OR (' + jsonField(4) + ' IS NOT NULL AND (SELECT t.updated_at FROM article_organizer_series t WHERE t.id='
    + jsonField(4) + ' AND t.source_id=' + jsonField(0) + ' AND t.column_id=' + jsonField(1)
    + ' AND t.series_key=' + jsonField(5) + ') IS NOT ' + jsonField(6) + ')' + tombstoneGuard + ')');
  plan.rows(renames, 'UPDATE article_organizer_series AS s SET series_key=' + jsonField(1) + ',updated_at=' + jsonField(2)
    + ' FROM json_each(?) j WHERE s.id=' + jsonField(0));

  const recordsBySeries = new Map<number, Map<string, Record<string, unknown>>>();
  for (const row of view.records) {
    const id = Number(row.series_id);
    const records = recordsBySeries.get(id) ?? new Map<string, Record<string, unknown>>();
    records.set(String(row.issue_key), row);
    recordsBySeries.set(id, records);
  }
  // Historical evidence and snapshots already in D1 need no payload. Read
  // their identities only, including for retained records whose raw article
  // has been removed. Never rebuild or delete those rows.
  const evidenceKeys = new Set<string>();
  const snapshotKeys = new Set<string>();
  const protectedRecordIds = new Set<number>();
  // Probe only the exact evidence identities needed by this plan. Historical
  // snapshots may greatly outnumber the ten records in the current window.
  const wantedEvidence = new Map<string, unknown[]>();
  const wantedGaps = new Set<number>();
  for (const result of active) {
    const seriesId = Number(seriesByKey.get(resultIdentity(result))?.id ?? 0);
    if (!seriesId) continue;
    const records = recordsBySeries.get(seriesId) ?? new Map<string, Record<string, unknown>>();
    const proposedKeys = new Set(result.records.map((record) => record.issueKey ?? String(record.issueNo)));
    for (const [key, row] of records) {
      if (row.mark === 'missing' && !proposedKeys.has(key)) wantedGaps.add(Number(row.id));
    }
    for (const record of result.records) {
      const row = records.get(record.issueKey ?? String(record.issueNo));
      if (!row) continue;
      for (const articleId of record.evidenceArticleIds) {
        const article = articles.get(articleId);
        if (!article) continue;
        const tuple = [Number(row.id), articleId, String(article.contentHash ?? '')];
        wantedEvidence.set(JSON.stringify(tuple), tuple);
      }
    }
  }
  const evidenceTuples = [...wantedEvidence.values()];
  for (let offset = 0; offset < evidenceTuples.length; offset += 1000) {
    const tuples = JSON.stringify(evidenceTuples.slice(offset, offset + 1000));
    const history = view.historyAvailable ? ' UNION ALL SELECT s.record_id,NULL AS article_id,s.evidence_hash,1 AS snapshot FROM wanted w CROSS JOIN article_organizer_evidence_snapshots s WHERE s.record_id=w.id AND s.evidence_hash=w.hash' : '';
    const rows = await prepareD1BoundStatement(env.DB, "WITH wanted AS (SELECT json_extract(value,'$[0]') AS id,json_extract(value,'$[1]') AS article,json_extract(value,'$[2]') AS hash FROM json_each(?)) SELECT e.record_id,e.article_id,e.evidence_hash,0 AS snapshot FROM wanted w CROSS JOIN article_organizer_evidence e WHERE e.record_id=w.id AND e.article_id=w.article AND e.evidence_hash=w.hash" + history, [tuples])
      .all<{ record_id: number; article_id: number | null; evidence_hash: string; snapshot: number }>();
    for (const row of rows.results ?? []) {
      if (row.snapshot) snapshotKeys.add(row.record_id + '|' + row.evidence_hash);
      else evidenceKeys.add(row.record_id + '|' + row.article_id + '|' + row.evidence_hash);
    }
  }
  const gapIds = [...wantedGaps];
  for (let offset = 0; offset < gapIds.length; offset += 1000) {
    const history = view.historyAvailable ? ' OR EXISTS (SELECT 1 FROM article_organizer_evidence_snapshots s WHERE s.record_id=j.value)' : '';
    const rows = await prepareD1BoundStatement(env.DB, `SELECT j.value AS id FROM json_each(?) j WHERE EXISTS
      (SELECT 1 FROM article_organizer_evidence e WHERE e.record_id=j.value)${history}`, [JSON.stringify(gapIds.slice(offset, offset + 1000))]).all<{ id: number }>();
    for (const row of rows.results ?? []) protectedRecordIds.add(Number(row.id));
  }
  const frequencyBySeries = new Map<number, Map<number, Record<string, unknown>>>();
  for (const row of view.frequency) {
    const id = Number(row.series_id);
    const values = frequencyBySeries.get(id) ?? new Map<number, Record<string, unknown>>();
    values.set(Number(row.number), row);
    frequencyBySeries.set(id, values);
  }
  const summary: OrganizerChangeSummary = {
    newSeries: 0, updatedSeries: 0, newHistoricalRecords: 0, newCurrentRecords: 0,
    becameComplete: 0, stillIncomplete: 0, evictedRecords: 0, skippedSeries: 0, failedSeries: 0,
  };
  const newSeries: unknown[][] = [];
  const updatedSeries: unknown[][] = [];
  const evictedRecords: unknown[][] = [];
  const recordRows: unknown[][] = [];
  const frequencyDeletes: unknown[][] = [];
  const frequencyRows: unknown[][] = [];
  const recheckSeries: unknown[][] = [];
  const structuralQuarantines: unknown[][] = [];
  const evidenceRows: unknown[][] = [];
  const snapshotRows: unknown[][] = [];
  const rawGuards = new Map<number, OrganizerArticle>();
  const changeRows: unknown[][] = [];
  const coveredArticles = new Set<number>();
  const seriesColumns = ['source_id','column_id','series_key','raw_title','normalized_title','gameplay','sub_play','direction','recognition_status','reason','current_article_id','first_issue','last_issue','window_span','real_count','gap_count','is_ready','frequency_json','raw_article_deleted','updated_at'];
  for (const proposed of active) {
    const snapshotCount = snapshotRows.length;
    const evidenceCount = evidenceRows.length;
    const existing = seriesByKey.get(resultIdentity(proposed));
    const id = Number(existing?.id ?? 0);
    const oldRecords = recordsBySeries.get(id) ?? new Map<string, Record<string, unknown>>();
    const oldStructure = existing ? structuralPlay(String(existing.gameplay ?? ''), String(existing.sub_play ?? '')) : undefined;
    const newStructure = structuralPlay(proposed.gameplay, proposed.subPlay);
    const structuralConflict = proposed.reason === STRUCTURAL_CONFLICT || existing?.reason === STRUCTURAL_CONFLICT
      || Boolean(existing && (oldStructure || newStructure) && oldStructure !== newStructure);
    if (structuralConflict) {
      if (proposed.currentArticleId) coveredArticles.add(proposed.currentArticleId);
      for (const record of proposed.records) for (const articleId of record.evidenceArticleIds) coveredArticles.add(articleId);
      if (existing) structuralQuarantines.push([id, now]);
      else newSeries.push([proposed.sourceId,proposed.columnId,proposed.seriesKey,proposed.rawTitle,proposed.normalizedTitle,
        proposed.gameplay,'待核',proposed.direction,'conflict',STRUCTURAL_CONFLICT,proposed.currentArticleId ?? null,
        null,null,0,0,0,0,JSON.stringify(NUMBERS.map((number) => ({ number, count: 0 }))),0,now]);
      recheckSeries.push([existing ? id : [proposed.sourceId,proposed.columnId,proposed.seriesKey]]);
      summary.stillIncomplete++;
      continue;
    }
    // A synthetic gap cannot invalidate a previously observed value. The
    // raw article may have been deleted or its year may no longer be known.
    // Match the complete stored key only and retain the original row verbatim.
    const preserved = new Set<string>();
    const effectiveRecords = proposed.records.map((record): OrganizerIssueRecord => {
      const key = record.issueKey ?? String(record.issueNo);
      const old = oldRecords.get(key);
      if (record.mark !== 'missing' || !old || old.mark === 'missing') return record;
      preserved.add(key);
      return { issueNo: Number(old.issue_no), issueKey: key,
        issueEpoch: old.issue_epoch == null ? undefined : Number(old.issue_epoch),
        issueYear: old.issue_year == null ? undefined : Number(old.issue_year),
        articleId: old.article_id == null ? undefined : Number(old.article_id),
        mark: old.mark as OrganizerIssueRecord['mark'],
        missingKind: old.missing_kind == null ? undefined : old.missing_kind as OrganizerIssueRecord['missingKind'],
        numbers: JSON.parse(String(old.numbers_json)), pickText: String(old.pick_text ?? ''),
        sourceLabel: String(old.source_label ?? ''), verificationStatus: old.verification_status as OrganizerIssueRecord['verificationStatus'],
        verifiedHitCount: old.verified_hit_count == null ? undefined : Number(old.verified_hit_count), evidenceArticleIds: [] };
    });
    const result = preserved.size ? { ...proposed, records: effectiveRecords,
      realCount: effectiveRecords.filter((r) => r.mark !== 'missing').length,
      gapCount: effectiveRecords.filter((r) => r.mark === 'missing').length,
      ready: proposed.ready || (proposed.windowSpan === 10 && !proposed.reason && proposed.direction !== '待核'
        && effectiveRecords.every((r) => r.mark !== 'missing') && effectiveRecords.some((r) => r.mark === 'prediction')),
      frequency: NUMBERS.map((number) => ({ number, count: effectiveRecords.filter((r) =>
        r.mark !== 'missing' && r.mark !== 'prediction' && r.numbers.includes(number)).length }))
        .sort((a, b) => b.count - a.count || a.number - b.number) } : proposed;
    const keys = new Set(result.records.map((record) => record.issueKey ?? String(record.issueNo)));
    const added = result.records.filter((record) => !oldRecords.has(record.issueKey ?? String(record.issueNo)));
    const recordChanged = (record: OrganizerIssueRecord): boolean => {
      if (preserved.has(record.issueKey ?? String(record.issueNo))) return false;
      const old = oldRecords.get(record.issueKey ?? String(record.issueNo));
      return !old || JSON.stringify([old.issue_no,old.issue_epoch ?? null,old.issue_year ?? null,old.article_id ?? null,
        old.mark,old.missing_kind ?? null,old.numbers_json,old.pick_text,old.source_label,old.verification_status,
        old.verified_hit_count ?? null,old.evidence_json])
        !== JSON.stringify([record.issueNo,record.issueEpoch ?? null,record.issueYear ?? null,record.articleId ?? null,
          record.mark,record.missingKind ?? null,JSON.stringify(record.numbers),record.pickText,record.sourceLabel,record.verificationStatus,
          record.verifiedHitCount ?? null,JSON.stringify({ evidenceArticleIds: record.evidenceArticleIds })]);
    };
    const updated = result.records.filter((record) => oldRecords.has(record.issueKey ?? String(record.issueNo)) && recordChanged(record));
    // Records own historical evidence and snapshots through cascading foreign
    // keys. Keep their IDs even after they leave the current ten-issue window.
    const evicted = [...oldRecords].filter(([key, row]) => !keys.has(key) && row.mark === 'missing' && !protectedRecordIds.has(Number(row.id))).map(([, row]) => row);
    const oldFrequency = frequencyBySeries.get(id) ?? new Map<number, Record<string, unknown>>();
    const nextFrequency = new Map(result.frequency.filter((item) => item.count > 0).map((item) => [item.number, item.count]));
    const frequencyChanged = !existing || oldFrequency.size !== nextFrequency.size || [...nextFrequency].some(([number, count]) => {
      const old = oldFrequency.get(number);
      return !old || Number(old.count) !== count || old.gameplay !== result.gameplay || old.sub_play !== result.subPlay || old.direction !== result.direction;
    });
    const metadataChanged = !existing || [
      existing.raw_title,existing.normalized_title,existing.gameplay,existing.sub_play,existing.direction,existing.recognition_status,
      existing.reason ?? '',existing.current_article_id ?? '',Number(existing.window_span),Number(existing.real_count),Number(existing.gap_count),Number(existing.is_ready),
    ].join('|') !== [
      result.rawTitle,result.normalizedTitle,result.gameplay,result.subPlay,result.direction,result.recognitionStatus,
      result.reason ?? '',result.currentArticleId ?? '',result.windowSpan,result.realCount,result.gapCount,result.ready ? 1 : 0,
    ].join('|');
    const changed = metadataChanged || added.length > 0 || updated.length > 0 || evicted.length > 0 || frequencyChanged;
    if (result.currentArticleId) coveredArticles.add(result.currentArticleId);
    for (const record of result.records) for (const articleId of record.evidenceArticleIds) coveredArticles.add(articleId);
    summary.newHistoricalRecords += added.filter((record) => record.issueNo !== currentIssue).length;
    summary.newCurrentRecords += added.filter((record) => record.issueNo === currentIssue).length;
    summary.evictedRecords += evicted.length;
    if (!result.ready) summary.stillIncomplete++;
    if (result.ready && Number(existing?.real_count ?? 0) < 10) summary.becameComplete++;
    const keyRef = [result.sourceId,result.columnId,result.seriesKey];
    const ref = existing ? Number(existing.id) : keyRef;
    // Retained evidence is append only. A raw article may have been removed
    // since its evidence was captured, so it cannot be reconstructed here.
    for (const record of result.records) {
      const issueKey = record.issueKey ?? String(record.issueNo);
      for (const articleId of new Set(record.evidenceArticleIds)) {
        const article = articles.get(articleId);
        if (!article) continue;
        const hash = String(article.contentHash ?? '');
        const recordId = oldRecords.get(issueKey)?.id;
        if (recordId == null || !evidenceKeys.has(recordId + '|' + articleId + '|' + hash)) {
          // The remaining fields come from the materialized record and raw
          // article inside the transaction.
          evidenceRows.push([ref,issueKey,articleId,hash,now]);
          rawGuards.set(articleId, article);
        }
        if (view.historyAvailable && (recordId == null || !snapshotKeys.has(recordId + '|' + hash))) {
          snapshotRows.push([ref,issueKey,articleId,hash,now,snapshotSourceSlices(article,record.issueNo)]);
          rawGuards.set(articleId, article);
        }
      }
    }
    if (changed || snapshotRows.length !== snapshotCount || evidenceRows.length !== evidenceCount) recheckSeries.push([ref]);
    if (!changed) { summary.skippedSeries++; continue; }
    if (existing) summary.updatedSeries++; else summary.newSeries++;
    const seriesRow = [...keyRef,result.rawTitle,result.normalizedTitle,result.gameplay,result.subPlay,result.direction,result.recognitionStatus,
      result.reason ?? null,result.currentArticleId ?? null,result.records.length ? Math.min(...result.records.map((r) => r.issueNo)) : null,
      result.records.length ? Math.max(...result.records.map((r) => r.issueNo)) : null,result.windowSpan,result.realCount,result.gapCount,
      result.ready ? 1 : 0,JSON.stringify(result.frequency),0,now];
    (existing ? updatedSeries : newSeries).push(seriesRow);
    for (const row of evicted) evictedRecords.push([row.id,runId]);
    for (const record of result.records) {
      const issueKey = record.issueKey ?? String(record.issueNo);
      if (!recordChanged(record)) continue;
      recordRows.push([ref,issueKey,record.issueNo,record.issueEpoch ?? null,record.issueYear ?? null,record.articleId ?? null,
        record.mark,record.missingKind ?? null,JSON.stringify(record.numbers),record.pickText,record.sourceLabel,
        record.verificationStatus,record.verifiedHitCount ?? null,JSON.stringify({ evidenceArticleIds: record.evidenceArticleIds }),now]);
    }
    if (frequencyChanged) {
      for (const number of oldFrequency.keys()) if (!nextFrequency.has(number)) frequencyDeletes.push([ref,number]);
      const changes = [...nextFrequency].filter(([number, count]) => {
        const old = oldFrequency.get(number);
        return !old || Number(old.count) !== count || old.gameplay !== result.gameplay || old.sub_play !== result.subPlay || old.direction !== result.direction;
      });
      if (changes.length) frequencyRows.push([ref,changes,now]);
    }
    changeRows.push([ref,existing ? 'series_updated' : 'series_added',Number(existing?.real_count ?? 0),result.realCount,
      added.length,updated.length,evicted.length,JSON.stringify({ issueKeys: [...keys] }),now,runId]);
  }

  // Retire a composite parent only after every explicitly paired child has
  // been materialized from the same raw article and issue. Preserve all IDs,
  // records and snapshots of the parent for review.
  const splitParentQuarantines: unknown[][] = [];
  const activeKeys = new Set(active.map(resultIdentity));
  const childrenByBase = new Map<string, OrganizerSeriesResult[]>();
  for (const result of active) {
    const base = segmentBase(result.seriesKey);
    if (!base) continue;
    const key = identity(result.sourceId, result.columnId, base);
    childrenByBase.set(key, [...(childrenByBase.get(key) ?? []), result]);
  }
  for (const parent of view.series) {
    if (String(parent.series_key).includes('|label:') || parent.recognition_status === 'conflict'
      || activeKeys.has(identity(parent.source_id, parent.column_id, parent.series_key))) continue;
    const children = childrenByBase.get(identity(parent.source_id, parent.column_id, stableSeriesBaseKey(String(parent.series_key)))) ?? [];
    if (children.length < 2) continue;
    const parentRecords = recordsBySeries.get(Number(parent.id));
    const proved = [...(parentRecords?.values() ?? [])].some((record) => {
      const articleId = Number(record.article_id);
      if (!Number.isSafeInteger(articleId) || articleId <= 0) return false;
      const evidence = pairedBodyEvidence(String(record.source_label ?? ''), String(record.pick_text ?? ''));
      return evidence.length > 1 && evidence.every((part) => children.some((child) =>
        child.seriesKey.includes('|label:' + predictionSegmentLabel(part.label) + '|')
        && child.records.some((item) => item.issueNo === Number(record.issue_no)
          && (record.issue_year == null || item.issueYear === Number(record.issue_year))
          && item.evidenceArticleIds.includes(articleId) && clean(item.pickText) === clean(part.pickText))));
    });
    if (proved) {
      splitParentQuarantines.push([Number(parent.id), now]);
      recheckSeries.push([Number(parent.id)]);
    }
  }

  // Evidence and snapshots must describe the exact raw article that was
  // planned, even when its input checkpoint did not change. Compare the text
  // as well as the declared hash, since an external writer can leave a stale
  // hash. This guard runs in the same transaction as the inserts.
  const rawGuardRows = [...rawGuards.values()].map((a) => [a.id,a.sourceId,a.columnId,a.issueNo,a.issueYear ?? null,
    a.contentHash,a.title,a.bodyText,a.sourceArticleId ?? '',a.sourceUrl ?? '',runId]);
  plan.rows(rawGuardRows, "UPDATE article_organizer_runs SET status='invalid' WHERE run_id IN (SELECT " + jsonField(10)
    + ' FROM json_each(?) j WHERE NOT EXISTS (SELECT 1 FROM articles a JOIN sources src ON src.id=a.source_id WHERE a.id=' + jsonField(0)
    + ' AND a.is_deleted=0 AND a.source_id=' + jsonField(1) + ' AND (a.source_column_id IS NULL OR a.source_column_id=' + jsonField(2) + ')'
    + " AND a.issue_no=" + jsonField(3) + " AND CAST(strftime('%Y',a.archive_date) AS INTEGER) IS " + jsonField(4)
    + " AND COALESCE(a.content_hash,'')=" + jsonField(5) + " AND COALESCE(a.title,'')=" + jsonField(6)
    + " AND COALESCE(a.body_text,'')=" + jsonField(7) + " AND COALESCE(a.source_article_id,'')=" + jsonField(8)
    + " AND COALESCE(a.source_url,'')=" + jsonField(9) + '))', true);
  plan.rows(newSeries, 'INSERT INTO article_organizer_series(' + seriesColumns.join(',') + ') SELECT ' + jsonFields(0,20) + ' FROM json_each(?) j');
  const setSeries = seriesColumns.map((column, index) => index >= 3 ? column + '=' + jsonField(index) : '').filter(Boolean).join(',');
  plan.rows(updatedSeries, 'UPDATE article_organizer_series AS s SET ' + setSeries + ' FROM json_each(?) j WHERE s.id=' + plannedSeriesId());
  // Preserve the series ID, all records, frequency rows and snapshots. The
  // readiness/status gates exclude this series until its structure is reviewed.
  plan.rows(structuralQuarantines, "UPDATE article_organizer_series AS s SET recognition_status='conflict',is_ready=0,reason='"
    + STRUCTURAL_CONFLICT + "',updated_at=" + jsonField(1) + ' FROM json_each(?) j WHERE s.id=' + jsonField(0));
  plan.rows(splitParentQuarantines, "UPDATE article_organizer_series AS s SET recognition_status='conflict',is_ready=0,"
    + "reason='同源正文已按明确标签归集，保留复合历史记录',updated_at=" + jsonField(1) + ' FROM json_each(?) j WHERE s.id=' + jsonField(0));
  if (mode.algorithmRepair) {
    // Legacy composite labels with unpaired values cannot safely contribute
    // until their source segments are reviewed. Retain their history and IDs.
    const unpairedComposite = `s.recognition_status='recognized' AND instr(s.series_key,'|label:')=0
      AND EXISTS (SELECT 1 FROM article_organizer_records r WHERE r.series_id=s.id
        AND r.source_label LIKE '% / %' AND r.pick_text LIKE '%；%')`;
    if (drawCheckpointsAvailable) plan.add(drawCheckpointInvalidationSql(unpairedComposite), ['organizer:' + runId, LOTTERY_ID]);
    plan.add(`UPDATE article_organizer_series AS s SET recognition_status='conflict',is_ready=0,
      reason='复合标签与预测值缺少可靠对应，保留历史待核',updated_at=? WHERE ${unpairedComposite}`, [now]);
    // A legacy parity-only series can coexist with the correctly classified
    // size/parity series. Keep its ID and evidence, but exclude the duplicate
    // only when the replacement with the exact same base identity exists.
    const legacyParity = `s.gameplay='单双' AND s.recognition_status<>'conflict'
      AND substr(s.series_key,-length('|单双|' || s.direction))='|单双|' || s.direction
      AND EXISTS (SELECT 1 FROM article_organizer_series n
        JOIN article_organizer_records nr ON nr.series_id=n.id
        JOIN article_organizer_records r ON r.series_id=s.id AND r.issue_key=nr.issue_key
        WHERE n.source_id=s.source_id
        AND n.column_id=s.column_id AND n.gameplay='大小单双' AND n.recognition_status='recognized'
        AND n.series_key=substr(s.series_key,1,length(s.series_key)-length('|单双|' || s.direction)) || '|大小单双|' || s.direction
        AND r.mark='prediction' AND r.pick_text GLOB '*[大小][单双]*'
        AND nr.pick_text=r.pick_text AND nr.numbers_json=r.numbers_json
        AND EXISTS (SELECT 1 FROM article_organizer_evidence_snapshots e
          JOIN article_organizer_evidence_snapshots ne ON ne.article_id=e.article_id
            AND ne.issue_key=e.issue_key AND ne.pick_text=e.pick_text AND ne.numbers_json=e.numbers_json
          WHERE e.record_id=r.id AND ne.record_id=nr.id))`;
    // Without snapshots, matching titles and values alone cannot prove that
    // the two series came from the same source article.
    if (view.historyAvailable) {
      if (drawCheckpointsAvailable) plan.add(drawCheckpointInvalidationSql(legacyParity), ['organizer:' + runId, LOTTERY_ID]);
      plan.add(`UPDATE article_organizer_series AS s SET recognition_status='conflict',is_ready=0,
        reason='同源快照确认历史单双分类与大小单双系列重复，保留原始记录',updated_at=? WHERE ${legacyParity}`, [now]);
    }
    // Repair only value-shaped sub-play names. The gameplay, stable key,
    // series ID and historical records remain unchanged.
    const shapePredicate = `s.gameplay='大小单双' AND s.sub_play<>s.gameplay AND s.sub_play NOT GLOB '*[^大小单双/]*'
      AND s.sub_play GLOB '*[大小]*' AND s.sub_play GLOB '*[单双]*'`;
    if (drawCheckpointsAvailable) plan.add(drawCheckpointInvalidationSql(shapePredicate), ['organizer:' + runId, LOTTERY_ID]);
    if (drawPendingAvailable) plan.add(drawPendingForSeriesSql(shapePredicate), [now, LOTTERY_ID]);
    plan.add(`UPDATE article_organizer_frequency SET sub_play='大小单双',updated_at=? WHERE series_id IN
      (SELECT s.id FROM article_organizer_series s WHERE ${shapePredicate})`, [now]);
    plan.add(`UPDATE article_organizer_series AS s SET sub_play=gameplay,updated_at=? WHERE ${shapePredicate}`, [now]);
  }
  // Recheck inside the transaction in case history was attached after planning.
  // Abort the whole batch before a cascading delete can remove that history.
  const hasHistory = 'EXISTS (SELECT 1 FROM article_organizer_evidence e WHERE e.record_id=' + jsonField(0) + ')'
    + (view.historyAvailable ? ' OR EXISTS (SELECT 1 FROM article_organizer_evidence_snapshots s WHERE s.record_id=' + jsonField(0) + ')' : '');
  plan.rows(evictedRecords, "UPDATE article_organizer_runs SET status='invalid' WHERE run_id IN (SELECT " + jsonField(1)
    + ' FROM json_each(?) j WHERE NOT EXISTS (SELECT 1 FROM article_organizer_records r WHERE r.id=' + jsonField(0) + ') OR ' + hasHistory + ')');
  plan.rows(evictedRecords, 'DELETE FROM article_organizer_records WHERE id IN (SELECT ' + jsonField(0) + ' FROM json_each(?) j)');
  const recordColumns = ['series_id','issue_key','issue_no','issue_epoch','issue_year','article_id','mark','missing_kind','numbers_json','pick_text','source_label','verification_status','verified_hit_count','evidence_json','updated_at'];
  const recordUpdate = recordColumns.slice(2).map((column) => column + '=excluded.' + column).join(',');
  plan.rows(recordRows, 'INSERT INTO article_organizer_records(' + recordColumns.join(',') + ') SELECT ' + compactSeriesId() + ',' + jsonFields(1,15)
    + ' FROM json_each(?) j WHERE 1 ON CONFLICT(series_id,issue_key) DO UPDATE SET ' + recordUpdate);
  plan.rows(frequencyDeletes, 'DELETE FROM article_organizer_frequency WHERE (series_id,number) IN (SELECT ' + compactSeriesId() + ',' + jsonField(1) + ' FROM json_each(?) j)');
  plan.rows(frequencyRows, 'INSERT INTO article_organizer_frequency(series_id,gameplay,sub_play,direction,number,count,updated_at) SELECT '
    + "s.id,s.gameplay,s.sub_play,s.direction,json_extract(k.value,'$[0]'),json_extract(k.value,'$[1]')," + jsonField(2)
    + " FROM json_each(?) j JOIN article_organizer_series s ON s.id=" + compactSeriesId() + " JOIN json_each(j.value,'$[1]') k WHERE 1"
    + ' ON CONFLICT(series_id,number) DO UPDATE SET gameplay=excluded.gameplay,sub_play=excluded.sub_play,direction=excluded.direction,count=excluded.count,updated_at=excluded.updated_at');
  plan.rows(evidenceRows, 'INSERT INTO article_organizer_evidence(record_id,article_id,raw_title,pick_text,numbers_json,direction,evidence_hash,created_at) SELECT '
    + 'r.id,a.id,a.title,r.pick_text,r.numbers_json,s.direction,' + jsonField(3) + ',' + jsonField(4)
    + ' FROM json_each(?) j JOIN article_organizer_records r ON r.id=' + plannedRecordId()
    + ' JOIN article_organizer_series s ON s.id=r.series_id JOIN articles a ON a.id=' + jsonField(2)
    + ' WHERE 1 ON CONFLICT(record_id,article_id,evidence_hash) DO NOTHING');
  if (view.historyAvailable) {
    // Reconstruct the exact fragment from the guarded raw article. Ranges
    // are SQLite character positions. A literal is used for exceptional text.
    const fragment = "CASE WHEN json_type(j.value,'$[5]')='text' THEN " + jsonField(5)
      + " ELSE (SELECT group_concat(part,char(10)) FROM (SELECT substr(a.body_text,json_extract(k.value,'$[0]'),json_extract(k.value,'$[1]')) AS part"
      + " FROM json_each(j.value,'$[5]') k ORDER BY CAST(k.key AS INTEGER))) END";
    const snapshotProjection = ['r.id','s.source_id','s.column_id','r.issue_key','r.issue_no','r.issue_epoch','r.issue_year','a.id',
      "COALESCE(a.source_article_id,'')","COALESCE(a.source_url,'')",'NULL','a.title',fragment,'r.pick_text','r.numbers_json','s.direction',
      jsonField(3),'0',jsonField(4)].join(',');
    plan.rows(snapshotRows, 'INSERT INTO article_organizer_evidence_snapshots(record_id,source_id,column_id,issue_key,issue_no,issue_epoch,issue_year,article_id,source_article_id,source_url,author,raw_title,body_fragment,pick_text,numbers_json,direction,evidence_hash,raw_article_deleted,captured_at) SELECT '
      + snapshotProjection + ' FROM json_each(?) j JOIN article_organizer_records r ON r.id=' + plannedRecordId()
      + ' JOIN article_organizer_series s ON s.id=r.series_id JOIN articles a ON a.id=' + jsonField(2)
      + ' WHERE 1 ON CONFLICT(record_id,evidence_hash) DO NOTHING');
    plan.rows(changeRows, 'INSERT INTO article_organizer_run_changes(series_id,change_type,before_record_count,after_record_count,added_issue_count,updated_issue_count,evicted_issue_count,detail_json,created_at,run_id) SELECT '
      + compactSeriesId() + ',' + jsonFields(1,10) + ' FROM json_each(?) j');
  }

  if (drawCheckpointsAvailable) {
    // A series update also changes the version used by every historical
    // draw check in that series, including records outside the current window.
    const invalidations = recheckSeries.map(([ref]) => [ref, 'organizer:' + runId, LOTTERY_ID]);
    plan.rows(invalidations, `INSERT INTO draw_recheck_checkpoints(issue_id,draw_updated_at,corroboration_count,corroboration_updated_at,checked_at)
      SELECT DISTINCT d.id,'organizer_invalidated',0,NULL,${jsonField(1)} FROM json_each(?) j
      JOIN article_organizer_series s ON s.id=${compactSeriesId()}
      JOIN article_organizer_records r ON r.series_id=s.id
      JOIN issues d ON d.issue_no=r.issue_no AND (r.issue_year IS NULL OR d.issue_year=r.issue_year)
      WHERE d.lottery_id=${jsonField(2)} AND d.issue_year BETWEEN 2000 AND 2100
      ON CONFLICT(issue_id) DO UPDATE SET draw_updated_at=excluded.draw_updated_at,corroboration_count=0,
        corroboration_updated_at=NULL,checked_at=excluded.checked_at`);
  }
  if (drawPendingAvailable) {
    // A changed series can have historical records outside the current window.
    // Queue those records in the same transaction as their checkpoint invalidation.
    plan.rows(recheckSeries.map(([ref]) => [ref, now, LOTTERY_ID]), `INSERT INTO draw_recheck_pending_records(record_id,issue_no,queued_at,reason)
      SELECT r.id,r.issue_no,${jsonField(1)},'organizer' FROM json_each(?) j
      JOIN article_organizer_series s ON s.id=${compactSeriesId()}
      JOIN article_organizer_records r ON r.series_id=s.id JOIN sources src ON src.id=s.source_id
      LEFT JOIN articles a ON a.id=r.article_id WHERE s.recognition_status='recognized' AND r.mark='observed'
      AND r.verification_status IN ('unverified','verified_hit','verified_miss')
      AND COALESCE(a.lottery_id,src.lottery_id)=${jsonField(2)}
      ON CONFLICT(record_id) DO UPDATE SET queued_at=excluded.queued_at,reason=excluded.reason`);
  }

  const checkpointFields = ['article_id','source_id','column_id','issue_no','content_hash','series_key','is_comment','is_pure_image','is_eligible','updated_checkpoint_at','issue_key','issue_epoch','issue_year'];
  const checkpoints = buildOrganizerInputCheckpoints(candidates, active, rules)
    .filter((row) => !row.isEligible || coveredArticles.has(row.articleId))
    .map((row) => [row.articleId,row.sourceId,row.columnId,row.issueNo,row.contentHash,row.seriesKey,row.isComment,row.isPureImage,row.isEligible,now,row.issueKey,row.issueEpoch ?? null,row.issueYear ?? null,runId])
    .filter((row) => {
      const old = inputRows.get(Number(row[0]));
      return !old || checkpointFields.some((field, index) => index !== 9 && old[field] !== row[index]);
    });
  // A changed or removed raw article must be read again before its checkpoint
  // can advance. The invalid status aborts the whole transaction.
  plan.rows(checkpoints, "UPDATE article_organizer_runs SET status='invalid' WHERE run_id IN (SELECT " + jsonField(13)
    + ' FROM json_each(?) j WHERE NOT EXISTS (SELECT 1 FROM articles a WHERE a.id=' + jsonField(0)
    + " AND a.is_deleted=0 AND a.source_id=" + jsonField(1) + ' AND (a.source_column_id IS NULL OR a.source_column_id='
    + jsonField(2) + ") AND COALESCE(a.content_hash,'')=" + jsonField(4) + '))');
  const checkpointColumns = ['article_id','source_id','column_id','issue_no','content_hash','series_key','is_comment','is_pure_image','is_eligible','updated_checkpoint_at','issue_key','issue_epoch','issue_year'];
  const checkpointUpdate = checkpointColumns.slice(1).map((column) => column + '=excluded.' + column).join(',');
  const checkpointChanged = checkpointColumns.slice(1).filter((column) => column !== 'updated_checkpoint_at')
    .map((column) => 'article_organizer_inputs.' + column + ' IS NOT excluded.' + column).join(' OR ');
  plan.rows(checkpoints, 'INSERT INTO article_organizer_inputs(' + checkpointColumns.join(',') + ') SELECT ' + jsonFields(0,13)
    + ' FROM json_each(?) j WHERE 1 ON CONFLICT(article_id) DO UPDATE SET ' + checkpointUpdate + ' WHERE ' + checkpointChanged);
  plan.add('DELETE FROM article_organizer_inputs WHERE NOT EXISTS (SELECT 1 FROM articles a WHERE a.id=article_organizer_inputs.article_id AND a.is_deleted=0)');
  if (view.historyAvailable) {
    plan.add('UPDATE article_organizer_evidence_snapshots SET raw_article_deleted=1 WHERE raw_article_deleted=0 AND article_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM articles a WHERE a.id=article_organizer_evidence_snapshots.article_id AND a.is_deleted=0)');
    plan.rows(retire, 'DELETE FROM article_organizer_tombstones WHERE EXISTS (SELECT 1 FROM json_each(?) j WHERE source_id=' + jsonField(0)
      + ' AND column_id=' + jsonField(1) + ' AND series_key=' + jsonField(2) + ')');
  }
  plan.add('INSERT INTO article_organizer_scope(id,raw_materials,valid_text_materials,excluded_image_materials,excluded_comment_materials,recognized_gameplay_count,series_count,ready_series_count,insufficient_series_count,pending_recognition_series_count,updated_at,updated_by) '
    + 'SELECT 1,COALESCE(m.rawMaterials,0),COALESCE(m.validTextMaterials,0),COALESCE(m.excludedImageMaterials,0),COALESCE(m.excludedCommentMaterials,0),COALESCE(s.recognizedGameplayCount,0),s.seriesCount,COALESCE(s.readySeriesCount,0),COALESCE(s.insufficientSeriesCount,0),COALESCE(s.pendingRecognitionSeriesCount,0),?,'
    + (mode.full || mode.algorithmRepair ? '?' : 'COALESCE((SELECT updated_by FROM article_organizer_scope WHERE id=1),?)') + ' FROM ('
    + ORGANIZER_MATERIAL_SCOPE_SQL + ') m CROSS JOIN (' + ORGANIZER_SERIES_SCOPE_SQL + ') s WHERE 1 '
    + 'ON CONFLICT(id) DO UPDATE SET raw_materials=excluded.raw_materials,valid_text_materials=excluded.valid_text_materials,excluded_image_materials=excluded.excluded_image_materials,excluded_comment_materials=excluded.excluded_comment_materials,recognized_gameplay_count=excluded.recognized_gameplay_count,series_count=excluded.series_count,ready_series_count=excluded.ready_series_count,insufficient_series_count=excluded.insufficient_series_count,pending_recognition_series_count=excluded.pending_recognition_series_count,updated_at=excluded.updated_at,updated_by=excluded.updated_by '
    + 'WHERE article_organizer_scope.raw_materials IS NOT excluded.raw_materials OR article_organizer_scope.valid_text_materials IS NOT excluded.valid_text_materials OR article_organizer_scope.excluded_image_materials IS NOT excluded.excluded_image_materials OR article_organizer_scope.excluded_comment_materials IS NOT excluded.excluded_comment_materials OR article_organizer_scope.recognized_gameplay_count IS NOT excluded.recognized_gameplay_count OR article_organizer_scope.series_count IS NOT excluded.series_count OR article_organizer_scope.ready_series_count IS NOT excluded.ready_series_count OR article_organizer_scope.insufficient_series_count IS NOT excluded.insufficient_series_count OR article_organizer_scope.pending_recognition_series_count IS NOT excluded.pending_recognition_series_count OR article_organizer_scope.updated_by IS NOT excluded.updated_by',
    [now, mode.full || mode.algorithmRepair ? ORGANIZER_ALGORITHM_VERSION : 'organizer-partial']);
  // The scope upsert already aggregates both tables. Read its result instead
  // of scanning those tables a second time in the same transaction.
  const scopeIndex = plan.statements.length;
  plan.add(ORGANIZER_PERSISTED_SCOPE_SQL);
  plan.add("UPDATE article_organizer_runs SET status='completed',current_issue=?,article_count=(SELECT valid_text_materials FROM article_organizer_scope WHERE id=1),series_count=(SELECT series_count FROM article_organizer_scope WHERE id=1),finished_at=?,error=NULL,change_summary_json=? WHERE run_id=? AND status='running'",
    [currentIssue,now,JSON.stringify(summary),runId]);
  plan.checkSize();

  try {
    const committed = await env.DB.batch(plan.statements);
    if (committed.some((result) => !result.success) || committed.length !== plan.statements.length) {
      throw new Error('article_organizer_atomic_response_incomplete');
    }
    return persistedOrganizerScope(committed[scopeIndex]);
  } catch (error) {
    // A timeout can arrive after commit. Only the durable run status proves
    // completion. An unverified result keeps the admission fence in place.
    let status: { status: string } | null;
    try {
      status = await prepareD1BoundStatement(env.DB, 'SELECT status FROM article_organizer_runs WHERE run_id=?', [runId]).first<{ status: string }>();
    } catch {
      throw new OrganizerCommitUncertainError('article_organizer_commit_status_unverified');
    }
    if (status?.status === 'completed') {
      try {
        const scope = await env.DB.prepare(ORGANIZER_PERSISTED_SCOPE_SQL).all();
        return persistedOrganizerScope(scope);
      } catch {
        throw new OrganizerCommitUncertainError('article_organizer_committed_scope_unverified');
      }
    }
    const message = error instanceof Error ? error.message : String(error);
    // SQL constraint failures are reported by D1 after the transaction rolls
    // back. Transport failures and timeouts can still be in flight.
    if (status?.status === 'running' && /SQLITE_CONSTRAINT|constraint failed|SQL logic error|D1_ERROR:.*(?:constraint|trigger|abort)/i.test(message)) throw error;
    throw new OrganizerCommitUncertainError('article_organizer_commit_status_unverified: ' + message);
  }
}

function snapshotFragment(article: OrganizerArticle, issueNo: number): string {
  const lines = article.bodyText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const start = lines.findIndex((line) => new RegExp('^(?:20\\d{2}年)?(?:第\\s*)?' + issueNo + '\\s*期').test(line));
  if (start < 0) return article.bodyText.slice(0, 1200);
  return lines.slice(start, start + 12).join('\n').slice(0, 4000);
}

// Encode fragments as SQLite substr ranges to avoid sending the same raw
// text repeatedly. Verify the reconstruction against the original fragment.
function snapshotSourceSlices(article: OrganizerArticle, issueNo: number): Array<[number, number]> | string {
  const body = article.bodyText;
  const expected = snapshotFragment(article, issueNo);
  if (body.includes('\0')) return expected;
  const points = Array.from(body);
  const lines: Array<{ text: string; start: number }> = [];
  for (const match of body.matchAll(/[^\n]*(?:\n|$)/g)) {
    const trimmed = match[0].trim();
    if (trimmed) lines.push({ text: trimmed, start: match.index + match[0].indexOf(trimmed) });
  }
  const pattern = new RegExp('^(?:20\\d{2}年)?(?:第\\s*)?' + issueNo + '\\s*期');
  const index = lines.findIndex((line) => pattern.test(line.text));
  const ranges: Array<[number, number]> = [];
  if (index < 0) {
    ranges.push([1, Array.from(expected).length]);
    if (points.slice(0, ranges[0][1]).join('') === expected) return ranges;
    return expected;
  }
  let remaining = 4000;
  for (const line of lines.slice(index, index + 12)) {
    if (ranges.length) remaining--;
    if (remaining < 0) break;
    const part = line.text.slice(0, remaining);
    const start = Array.from(body.slice(0, line.start)).length + 1;
    ranges.push([start, Array.from(part).length]);
    remaining -= part.length;
    if (part.length < line.text.length) break;
  }
  const reconstructed = ranges.map(([start, length]) => points.slice(start - 1, start - 1 + length).join('')).join('\n');
  return reconstructed === expected ? ranges : expected;
}

type OrganizerChangeSummary = Record<string, number>;

type OrganizerRunMode = 'manual' | 'reprocess' | 'automatic' | 'targeted' | 'repair';

async function organizeArticlesInternal(env: Pick<Env, 'DB' | 'CURRENT_ISSUE_API_URL' | 'WORKER_ENVIRONMENT'>, mode: OrganizerRunMode = 'manual'): Promise<OrganizerRunResult> {
  const currentIssue = await readEffectiveCurrentIssue(env);
  if (currentIssue === undefined) throw new Error('current_issue_unavailable');
  const runId = id(); const startedAt = nowIso();
  // `article_organizer_runs.mode` is constrained by the already-applied 0024
  // migration. Keep the new targeted execution path compatible with that
  // immutable schema; the resource event still records the requested mode.
  const persistedMode = mode === 'targeted' || mode === 'repair' ? 'manual' : mode;
  // Only our atomic runs can be fenced by changing their status. Legacy
  // writers do not check that status before writing. Their age or a newer
  // completed run cannot prove that they stopped, so they block admission.
  const [, admission] = await env.DB.batch([
    env.DB.prepare(`UPDATE article_organizer_runs SET status='failed',finished_at=?,error='atomic_run_expired'
      WHERE status='running' AND error='atomic_pending_v1' AND julianday(started_at)<=julianday('now','-1 day')`).bind(startedAt),
    env.DB.prepare(`INSERT INTO article_organizer_runs(run_id,mode,status,current_issue,started_at,error)
      SELECT ?,?,'running',?,?,'atomic_pending_v1' WHERE NOT EXISTS
      (SELECT 1 FROM article_organizer_runs WHERE status='running')`).bind(runId,persistedMode,currentIssue,startedAt),
  ]);
  if (!Number(admission.meta.changes ?? 0)) {
    const legacy = await env.DB.prepare("SELECT 1 FROM article_organizer_runs WHERE status='running' AND (error IS NULL OR error<>'atomic_pending_v1') LIMIT 1").first();
    return { runId, currentIssue, articleCount: 0, seriesCount: 0, completed: false,
      error: legacy ? 'article_organizer_legacy_writer_unverified' : 'article_organizer_already_running' };
  }
  let stage = 'read';
  try {
    const previous = await env.DB.prepare(`SELECT current_issue AS currentIssue,article_count AS articleCount,series_count AS seriesCount,finished_at AS finishedAt FROM article_organizer_runs WHERE status='completed' ORDER BY finished_at DESC LIMIT 1`).first<{ currentIssue: number; articleCount: number; seriesCount: number; finishedAt: string | null }>();
    let changeState: OrganizerChangeState | undefined;
    if (mode !== 'reprocess' && mode !== 'targeted' && mode !== 'repair' && previous) {
      changeState = await readOrganizerChangeState(env, currentIssue, previous.finishedAt, Number(previous.currentIssue) !== currentIssue);
      if (Number(previous.currentIssue) === currentIssue && changeState.known && changeState.changed === 0 && !changeState.algorithmRepair) {
        const finishedAt = nowIso();
        const noChangeSummary = JSON.stringify({
          newSeries: 0, updatedSeries: 0, newHistoricalRecords: 0, newCurrentRecords: 0,
          becameComplete: 0, stillIncomplete: 0, evictedRecords: 0, skippedSeries: Number(previous.seriesCount ?? 0), failedSeries: 0,
        });
        const completion = env.DB.prepare(`UPDATE article_organizer_runs SET status='completed',current_issue=?,article_count=?,series_count=?,finished_at=?,error=NULL,change_summary_json=? WHERE run_id=? AND status='running'`).bind(currentIssue,Number(previous.articleCount ?? 0),Number(previous.seriesCount ?? 0),finishedAt,noChangeSummary,runId);
        const completed = await withD1Retry(async () => changeState!.algorithmRepair
          ? (await env.DB.batch([completion, env.DB.prepare(`UPDATE article_organizer_scope SET updated_by=? WHERE id=1
              AND EXISTS (SELECT 1 FROM article_organizer_runs WHERE run_id=? AND status='completed')`).bind(ORGANIZER_ALGORITHM_VERSION,runId)]))[0]
          : completion.run());
        if (!Number(completed.meta.changes ?? 0)) throw new OrganizerCommitUncertainError('article_organizer_run_fenced');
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
    const hasHistory = Boolean(previous) || Number((await env.DB.prepare('SELECT EXISTS(SELECT 1 FROM article_organizer_series) OR EXISTS(SELECT 1 FROM article_organizer_inputs) AS hasHistory').first<{ hasHistory: number }>())?.hasHistory ?? 0) === 1;
    if (mode !== 'reprocess' && hasHistory) {
      if (!previous || !changeState?.known) throw new Error('article_organizer_checkpoint_state_unknown');
      if (currentIssue < Number(previous.currentIssue)) throw new Error('article_organizer_issue_regressed');
    }
    // Version changes alone never authorize a full rebuild. A rollover uses
    // the current window and changed checkpoints, even with an older version.
    const canRollWindow = mode !== 'reprocess' && Boolean(previous)
      && currentIssue > Number(previous?.currentIssue) && Boolean(changeState?.known);
    if (canRollWindow && changeState) {
      const existingKeys = changeState.rolloverSeriesKeys ?? [];
      const recentCandidates = await readArticles(env, currentIssue, { articleIds: changeState.articleIds, seriesKeys: [...existingKeys, ...changeState.seriesKeys], minIssue: Math.max(1, currentIssue - 9) });
      const currentArticleIds = recentCandidates.filter((article) => article.issueNo === currentIssue).map((article) => article.id);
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
      const scope = await persistResultsWithRecovery(env, runId, results, currentIssue, articles.length, candidates, rules, { full: false, algorithmRepair: changeState.algorithmRepair, affectedSeriesKeys, affectedArticleIds: [...currentArticleIds, ...changeState.articleIds, ...changeState.deletedArticleIds] });
      return { runId, currentIssue, articleCount: scope.validTextMaterials, seriesCount: scope.seriesCount, completed: true };
    }
    const canIncrement = mode !== 'reprocess'
      && Boolean(previous)
      && Number(previous?.currentIssue) === currentIssue
      && Boolean(changeState?.known)
      ;
    if (canIncrement && changeState) {
      const changedCandidates = changeState.articleIds.length
        ? await readArticles(env, currentIssue, { articleIds: changeState.articleIds })
        : [];
      const derivedKeys = changedCandidates.filter(isEligibleOrganizerArticle)
        .map((article) => stableGroupKey(article, normalizeOrganizerTitle(article.title, rules)));
      const ruleKeys = changeState.rulesChanged ? [
        ...await readRuleAffectedOrganizerSeriesKeys(env, previous?.finishedAt),
        ...await readPendingOrganizerSeriesKeys(env),
      ] : [];
      const affectedSeriesKeys = [...new Set([...changeState.seriesKeys, ...derivedKeys, ...ruleKeys])];
      const candidates = (changeState.articleIds.length || affectedSeriesKeys.length)
        ? await readArticles(env, currentIssue, { articleIds: changeState.articleIds, seriesKeys: affectedSeriesKeys })
        : [];
      const articles = candidates.filter(isEligibleOrganizerArticle);
      const draws = await readDraws(env, currentIssue);
      const collectionStatuses = await readCollectionStatuses(env, currentIssue);
      stage = 'organize_incremental';
      const proposed = affectedSeriesKeys.length
        ? organizeArticleRecords(articles, currentIssue, rules, draws, collectionStatuses, numberAttributes)
        : [];
      // An algorithm upgrade alone authorizes only the explicitly paired
      // labels found in stored evidence. Normal input/rule changes retain
      // their existing incremental scope.
      const ordinaryKeys = [...(changeState.changedSeriesKeys ?? []), ...derivedKeys];
      const results = changeState.algorithmRepair && !changeState.rulesChanged
        ? proposed.filter((result) => ordinaryKeys.some((key) => result.seriesKey === key || result.seriesKey.startsWith(key + '|'))
          || (changeState!.repairPairPrefixes ?? []).some((prefix) => result.seriesKey.startsWith(prefix)))
        : proposed;
      stage = 'persist_incremental';
      const scope = await persistResultsWithRecovery(env, runId, results, currentIssue, articles.length, candidates, rules, { full: false, algorithmRepair: changeState.algorithmRepair, affectedSeriesKeys, affectedArticleIds: [...changeState.articleIds, ...changeState.deletedArticleIds] });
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
    const scope = await persistResultsWithRecovery(env, runId, results, currentIssue, articles.length, candidates, rules, { full: true });
    return { runId, currentIssue, articleCount: scope.validTextMaterials, seriesCount: scope.seriesCount, completed: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const failure = `${stage}: ${message}`.slice(0, 1000);
    if (error instanceof OrganizerCommitUncertainError) {
      return { runId, currentIssue, articleCount: 0, seriesCount: 0, completed: false, error: failure };
    }
    try {
      await withD1Retry(() => env.DB.prepare(`UPDATE article_organizer_runs SET status='failed',finished_at=?,error=? WHERE run_id=? AND status='running'`).bind(nowIso(),failure,runId).run());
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
  const drawCheckpointsAvailable = await hasDrawRecheckCheckpoints(env.DB);
  await env.DB.batch([
    ...(drawCheckpointsAvailable ? [env.DB.prepare(drawCheckpointInvalidationSql('1=1')).bind('organizer:' + id(), LOTTERY_ID)] : []),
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
  const drawCheckpointsAvailable = await hasDrawRecheckCheckpoints(env.DB);
  const statements: D1PreparedStatement[] = [];
  const deleteIndexes: number[] = [];
  const now = nowIso();
  for (const chunk of safeParameterChunks(uniqueIds, { fixedParams: 2, paramsPerRow: 1 })) {
    const placeholders = chunk.map(() => '?').join(',');
    if (drawCheckpointsAvailable) statements.push(prepareD1BoundStatement(env.DB,
      drawCheckpointInvalidationSql(`s.id IN (${placeholders})`), ['organizer:' + id(), LOTTERY_ID, ...chunk]));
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

async function mutateOrganizerRule(db: Env['DB'], statement: D1PreparedStatement, predicate: string, params: readonly unknown[] = []): Promise<D1Result> {
  if (!await hasDrawRecheckCheckpoints(db)) return statement.run();
  const results = await db.batch([statement, prepareD1BoundStatement(db, drawCheckpointInvalidationSql(predicate),
    ['organizer:' + id(), LOTTERY_ID, ...params])]);
  if (results.some((result) => !result.success)) throw new Error('article_organizer_rule_mutation_failed');
  return results[0];
}

export async function upsertOrganizerRule(env: Pick<Env, 'DB'>, input: OrganizerRule): Promise<void> {
  if (!input.pattern.trim() || input.pattern.length > 200 || input.replacement.length > 200) throw new Error('整理规则内容无效。');
  if (input.verificationStatus && !['pending_review', 'verified', 'disabled'].includes(input.verificationStatus)) throw new Error('规则核验状态无效。');
  const now = nowIso();
  try {
    if (input.id) {
      await mutateOrganizerRule(env.DB, env.DB.prepare(`UPDATE article_organizer_rules SET rule_type=?,rule_scope=?,verification_status=?,pattern=?,replacement=?,gameplay=?,updated_at=?,is_enabled=? WHERE id=?`).bind(input.ruleType,input.ruleScope ?? input.gameplay ?? 'custom',input.verificationStatus ?? 'pending_review',input.pattern.trim(),input.replacement,input.gameplay ?? null,now,input.verificationStatus === 'disabled' ? 0 : 1,input.id), 'EXISTS (SELECT 1 FROM article_organizer_rules WHERE id=? AND updated_at=?)', [input.id, now]);
    } else {
      await mutateOrganizerRule(env.DB, env.DB.prepare(`INSERT INTO article_organizer_rules(rule_type,rule_scope,verification_status,pattern,replacement,gameplay,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(rule_type,pattern,replacement) DO UPDATE SET rule_scope=excluded.rule_scope,verification_status=excluded.verification_status,gameplay=excluded.gameplay,updated_at=excluded.updated_at,is_enabled=1`).bind(input.ruleType,input.ruleScope ?? input.gameplay ?? 'custom',input.verificationStatus ?? 'pending_review',input.pattern.trim(),input.replacement,input.gameplay ?? null,now,now), 'EXISTS (SELECT 1 FROM article_organizer_rules WHERE rule_type=? AND pattern=? AND replacement=? AND updated_at=?)', [input.ruleType,input.pattern.trim(),input.replacement,now]);
    }
  } catch (error) {
    if (!/no such column|has no column named/i.test(String(error))) throw error;
    await mutateOrganizerRule(env.DB, env.DB.prepare(`INSERT INTO article_organizer_rules(rule_type,pattern,replacement,gameplay,created_at,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(rule_type,pattern,replacement) DO UPDATE SET gameplay=excluded.gameplay,updated_at=excluded.updated_at,is_enabled=1`).bind(input.ruleType,input.pattern.trim(),input.replacement,input.gameplay ?? null,now,now), 'EXISTS (SELECT 1 FROM article_organizer_rules WHERE rule_type=? AND pattern=? AND replacement=? AND updated_at=?)', [input.ruleType,input.pattern.trim(),input.replacement,now]);
  }
}

export async function setOrganizerRuleEnabled(env: Pick<Env, 'DB'>, id: number, enabled: boolean): Promise<void> {
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('规则编号无效。');
  const now = nowIso();
  try {
    await mutateOrganizerRule(env.DB, env.DB.prepare('UPDATE article_organizer_rules SET is_enabled=?,verification_status=?,updated_at=? WHERE id=?').bind(enabled ? 1 : 0, enabled ? 'pending_review' : 'disabled', now, id), 'EXISTS (SELECT 1 FROM article_organizer_rules WHERE id=? AND updated_at=?)', [id,now]);
  } catch (error) {
    if (!/no such column|has no column named/i.test(String(error))) throw error;
    await mutateOrganizerRule(env.DB, env.DB.prepare('UPDATE article_organizer_rules SET is_enabled=?,updated_at=? WHERE id=?').bind(enabled ? 1 : 0, now, id), 'EXISTS (SELECT 1 FROM article_organizer_rules WHERE id=? AND updated_at=?)', [id,now]);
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
    await mutateOrganizerRule(env.DB, env.DB.prepare(`UPDATE article_organizer_rule_catalog SET rule_key=?,category_key=?,display_name=?,rule_kind=?,verification_status=?,is_enabled=?,version=?,source_reference=?,notes=?,updated_at=? WHERE id=?`)
      .bind(input.ruleKey.trim(), input.categoryKey.trim(), input.name.trim(), input.kind, input.verificationStatus, enabled, input.version || 'v1', input.sourceReference ?? '', input.notes ?? '', now, input.id),
      'EXISTS (SELECT 1 FROM article_organizer_rule_catalog WHERE id=? AND updated_at=?)', [input.id, now]);
    await env.DB.prepare(`INSERT OR IGNORE INTO article_organizer_rule_versions(rule_id,version,snapshot_json,changed_by,changed_at,change_reason) VALUES(?,?,?,?,?,?)`)
      .bind(input.id, input.version || 'v1', snapshot, actor, now, '规则库编辑').run();
    return;
  }
  const mutation = await mutateOrganizerRule(env.DB, env.DB.prepare(`INSERT INTO article_organizer_rule_catalog(rule_key,category_key,display_name,rule_kind,verification_status,is_enabled,version,source_reference,notes,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(rule_key) DO UPDATE SET category_key=excluded.category_key,display_name=excluded.display_name,rule_kind=excluded.rule_kind,verification_status=excluded.verification_status,is_enabled=excluded.is_enabled,version=excluded.version,source_reference=excluded.source_reference,notes=excluded.notes,updated_at=excluded.updated_at RETURNING id`)
    .bind(input.ruleKey.trim(), input.categoryKey.trim(), input.name.trim(), input.kind, input.verificationStatus, enabled, input.version || 'v1', input.sourceReference ?? '', input.notes ?? '', now, now),
    'EXISTS (SELECT 1 FROM article_organizer_rule_catalog WHERE rule_key=? AND updated_at=?)', [input.ruleKey.trim(), now]);
  const result = (mutation.results as Array<{ id: number }> | undefined)?.[0];
  if (result?.id) await env.DB.prepare(`INSERT OR IGNORE INTO article_organizer_rule_versions(rule_id,version,snapshot_json,changed_by,changed_at,change_reason) VALUES(?,?,?,?,?,?)`)
    .bind(Number(result.id), input.version || 'v1', snapshot, actor, now, '规则库新增或更新').run();
}

export async function setOrganizerRuleCatalogEnabled(env: Pick<Env, 'DB'>, id: number, enabled: boolean, actor = 'admin'): Promise<void> {
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('规则库编号无效。');
  const now = nowIso();
  const status = enabled ? 'verified' : 'disabled';
  await mutateOrganizerRule(env.DB, env.DB.prepare('UPDATE article_organizer_rule_catalog SET is_enabled=?,verification_status=?,updated_at=? WHERE id=?').bind(enabled ? 1 : 0, status, now, id),
    'EXISTS (SELECT 1 FROM article_organizer_rule_catalog c WHERE c.id=? AND c.updated_at=? AND (c.category_key=s.gameplay OR c.category_key=\'其他\'))', [id, now]);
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
    await mutateOrganizerRule(env.DB, env.DB.prepare(`UPDATE article_organizer_rule_values SET rule_id=?,effective_year=?,effective_issue_from=?,effective_issue_to=?,effective_date_from=?,effective_date_to=?,number=?,value=?,verification_status=?,source_reference=?,notes=?,updated_at=? WHERE id=?`).bind(...binds.slice(0, 12), input.id),
      'EXISTS (SELECT 1 FROM article_organizer_rule_values WHERE id=? AND updated_at=?)', [input.id, now]);
    return;
  }
  await mutateOrganizerRule(env.DB, env.DB.prepare(`INSERT INTO article_organizer_rule_values(rule_id,effective_year,effective_issue_from,effective_issue_to,effective_date_from,effective_date_to,number,value,verification_status,source_reference,notes,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(...binds),
    `EXISTS (SELECT 1 FROM article_organizer_rule_catalog c WHERE c.id=? AND (c.category_key=s.gameplay OR c.category_key='其他'))
      AND (? IS NULL OR r.issue_year IS NULL OR r.issue_year=?) AND (? IS NULL OR r.issue_no>=?) AND (? IS NULL OR r.issue_no<=?)`,
    [input.ruleId,input.year ?? null,input.year ?? null,input.issueFrom ?? null,input.issueFrom ?? null,input.issueTo ?? null,input.issueTo ?? null]);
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
  if (!Number.isFinite(clock.getTime())) return undefined;
  // Beijing's half-hour boundaries also align with UTC half-hours. A delayed
  // Cron invocation can still run this slot, with at most one run per slot.
  const slot = new Date(Math.floor(clock.getTime() / 1_800_000) * 1_800_000).toISOString();
  const row = await env.DB.prepare(`SELECT run_id FROM article_organizer_runs WHERE mode='automatic' AND started_at>=? LIMIT 1`).bind(slot).first();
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
  currentFrequency?: CurrentNumberFrequency;
}

async function readOrganizerCurrentFrequency(env: Pick<Env, 'DB'>, currentIssue: number | undefined): Promise<OrganizerCurrentFrequencyRead> {
  if (!Number.isSafeInteger(currentIssue) || Number(currentIssue) <= 0) return { rows: [], currentFrequency: buildCurrentNumberFrequency([], 0) };
  const issueRow = await env.DB.prepare(`SELECT MAX(r.issue_no) AS issueNo
    FROM article_organizer_records r
    JOIN article_organizer_series s ON s.id=r.series_id
    WHERE r.mark='prediction' AND r.issue_no<=? AND s.window_span=10 AND s.real_count=10 AND s.is_ready=1`).bind(currentIssue).first<{ issueNo?: number | null }>();
  const frequencyIssue = Number(issueRow?.issueNo ?? 0);
  if (!Number.isSafeInteger(frequencyIssue) || frequencyIssue <= 0) return { rows: [], currentFrequency: buildCurrentNumberFrequency([], Number(currentIssue)) };
  const hasSnapshots = await hasOrganizerHistorySchema(env.DB);
  const evidenceFields = hasSnapshots ? `e.id AS evidenceId,e.record_id AS evidenceRecordId,e.source_id AS evidenceSourceId,
    e.column_id AS evidenceColumnId,e.issue_no AS evidenceIssueNo,e.issue_key AS evidenceIssueKey,e.article_id AS evidenceArticleId,
    e.direction AS evidenceDirection,e.pick_text AS evidencePickText,e.numbers_json AS evidenceNumbersJson` : `NULL AS evidenceId`;
  const evidenceJoin = hasSnapshots ? `LEFT JOIN article_organizer_evidence_snapshots e ON e.record_id=r.id
    AND e.source_id=s.source_id AND e.column_id=s.column_id AND e.issue_no=r.issue_no AND e.issue_key=r.issue_key
    AND e.direction=s.direction AND e.pick_text=r.pick_text AND e.numbers_json=r.numbers_json` : '';
  const rows = await env.DB.prepare(`SELECT s.id AS seriesId,s.source_id AS sourceId,s.column_id AS columnId,s.series_key AS seriesKey,
    s.normalized_title AS seriesTitle,s.gameplay,s.sub_play AS subPlay,s.direction,s.is_ready AS isReady,
    s.window_span AS windowSpan,s.real_count AS realCount,s.recognition_status AS recognitionStatus,
    r.id AS recordId,r.article_id AS articleId,r.issue_no AS issueNo,r.issue_key AS issueKey,r.mark,
    r.pick_text AS pickText,r.numbers_json AS numbersJson,${evidenceFields}
    FROM article_organizer_records r JOIN article_organizer_series s ON s.id=r.series_id ${evidenceJoin}
    WHERE r.mark IN ('prediction','conflict') AND r.issue_no=? AND s.window_span=10 AND s.real_count=10 AND s.is_ready=1
    ORDER BY s.id,r.id`).bind(frequencyIssue).all<Record<string, unknown>>();
  const records = new Map<number, CurrentFrequencyRecord>();
  for (const row of rows.results ?? []) {
    const recordId = Number(row.recordId);
    let record = records.get(recordId);
    if (!record) {
      record = { seriesId: Number(row.seriesId), sourceId: Number(row.sourceId), columnId: Number(row.columnId),
        seriesKey: String(row.seriesKey ?? ''), seriesTitle: String(row.seriesTitle ?? ''), gameplay: String(row.gameplay ?? ''),
        subPlay: String(row.subPlay ?? ''), direction: String(row.direction ?? ''), isReady: Number(row.isReady),
        windowSpan: Number(row.windowSpan), realCount: Number(row.realCount), recognitionStatus: String(row.recognitionStatus ?? ''),
        recordId, articleId: row.articleId == null ? null : Number(row.articleId), issueNo: Number(row.issueNo),
        issueKey: String(row.issueKey ?? ''), mark: String(row.mark ?? ''), pickText: String(row.pickText ?? ''),
        numbersJson: String(row.numbersJson ?? ''), evidence: [] };
      records.set(recordId, record);
    }
    if (row.evidenceId != null) (record.evidence as CurrentFrequencyRecord['evidence'][number][]).push({
      id: Number(row.evidenceId), recordId: Number(row.evidenceRecordId), sourceId: Number(row.evidenceSourceId),
      columnId: Number(row.evidenceColumnId), issueNo: Number(row.evidenceIssueNo), issueKey: String(row.evidenceIssueKey),
      articleId: row.evidenceArticleId == null ? null : Number(row.evidenceArticleId), direction: String(row.evidenceDirection),
      pickText: String(row.evidencePickText), numbersJson: String(row.evidenceNumbersJson) });
  }
  const currentFrequency = buildCurrentNumberFrequency([...records.values()], frequencyIssue);
  return { issueNo: frequencyIssue, currentFrequency, rows: currentFrequency.entries.map((entry) => ({ ...entry })) };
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
    ? `LEFT JOIN (SELECT series_id,SUM(CASE WHEN verification_status='verified_hit' THEN 1 ELSE 0 END) AS hitCount,SUM(CASE WHEN verification_status='verified_miss' THEN 1 ELSE 0 END) AS missCount,SUM(CASE WHEN mark='missing' THEN 1 ELSE 0 END) AS gapCount FROM article_organizer_records GROUP BY series_id) rs ON rs.series_id=s.id AND s.recognition_status<>'conflict'`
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
  const frequencyRead: OrganizerCurrentFrequencyRead = tab === 'frequency' ? await readOrganizerCurrentFrequency(env, currentIssue) : { rows: [] };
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
        WHERE r.mark='prediction' AND r.issue_no=? AND s.recognition_status<>'conflict' ORDER BY r.series_id`).bind(predictionsIssue ?? -1).all<Record<string, unknown>>()
      : Promise.resolve({ results: [] as Array<Record<string, unknown>> }),
    env.DB.prepare('SELECT DISTINCT c.id,c.name FROM source_columns c JOIN article_organizer_series s ON s.column_id=c.id ORDER BY c.name,c.id').all<Record<string, unknown>>(),
  ]);
  const selectedRuleYear = query.ruleYear && /^20\d{2}$/u.test(query.ruleYear)
    ? Number(query.ruleYear)
    : tab === 'rules' ? await readCurrentOrganizerRuleYear(env) : undefined;
  const ruleCatalogRead = tab === 'rules' ? await readOrganizerRuleCatalog(env, selectedRuleYear) : { catalog: [], numberAttributes: [] };
  const seriesRows = series.results ?? [];
  const filterActive = Boolean(query.q || query.sourceId || query.columnId || query.seriesId || query.completeness || query.hits || query.misses || query.gaps || query.hitRateMin || query.hitRateMax || query.currentIssue);
  return { currentIssue, frequencyIssue: frequencyRead.issueNo, currentFrequency: frequencyRead.currentFrequency, lastRun, series: seriesRows, records: records.results ?? [], frequency: frequencyRead.rows, rules: rules.results ?? [], ruleCatalog: ruleCatalogRead.catalog, numberAttributes: ruleCatalogRead.numberAttributes, currentPredictions: currentPredictions.results ?? [], automaticEnabled, availableColumns: (availableColumns.results ?? []).map((row) => ({ id: Number(row.id), name: String(row.name ?? '') })), scopeStats: await readOrganizerScope(env, seriesRows), query };
}
