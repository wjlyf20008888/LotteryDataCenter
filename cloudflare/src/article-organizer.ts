import { LOTTERY_ID, nowIso, type Env } from './domain';
import { readEffectiveCurrentIssue } from './current-issue';
import { createD1UsageTracker, recordResourceUsage } from './resource-monitor';

const ANIMALS = '马蛇龙兔虎牛鼠猪狗鸡猴羊';
const NUMBERS = Array.from({ length: 49 }, (_, index) => index + 1);
const CHINESE_DIGITS = '零一二三四五六七八九';
// Bump this whenever the materialized organizer contract changes. A manual
// run after an upgrade must rebuild the affected result instead of returning
// the previous run as an unchanged no-op.
const ORGANIZER_ALGORITHM_VERSION = 'organizer-v4-stable-gameplay-series';

export type OrganizerDirection = '正选' | '排除' | '不中' | '待核';
export type OrganizerRecognitionStatus = 'recognized' | 'pending_review' | 'conflict';
export type OrganizerRuleVerificationStatus = 'pending_review' | 'verified' | 'disabled';

export const ORGANIZER_RULE_CATEGORIES = [
  { key: '生肖', label: '生肖及年份映射', description: '生肖与年份、号码的映射关系' },
  { key: '波色', label: '波色', description: '红蓝绿波及其号码映射' },
  { key: '单双', label: '单双、大小', description: '单双与大小属性映射' },
  { key: '家禽野兽', label: '家禽野兽', description: '家禽、野兽属性映射' },
  { key: '头数', label: '头数、尾数、合数', description: '头数、尾数及合数映射' },
  { key: '半波', label: '半波及组合属性', description: '半波和组合玩法映射' },
  { key: '前后肖', label: '前后肖', description: '前肖、后肖映射' },
  { key: '号码段', label: '号码段', description: '号码段映射' },
  { key: '五行', label: '五行', description: '年度五行映射' },
] as const;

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
}

export type OrganizerCollectionStatus = 'queued' | 'running' | 'partial' | 'failed' | 'completed' | 'succeeded' | 'no_update' | 'cancelled' | 'retry_wait' | 'unknown';

export interface OrganizerData {
  currentIssue: number | undefined;
  lastRun: Record<string, unknown> | null;
  series: Array<Record<string, unknown>>;
  records: Array<Record<string, unknown>>;
  frequency: Array<Record<string, unknown>>;
  rules: Array<Record<string, unknown>>;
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
    readySeriesCount: series.filter((row) => Number(row.isReady ?? 0) === 1).length,
    insufficientSeriesCount: series.filter((row) => Number(row.windowSpan ?? 0) < 10).length,
    pendingRecognitionSeriesCount: series.filter((row) => String(row.gameplay ?? '') === '待识别').length,
  };
}

export function normalizeOrganizerTitle(title: string, rules: ReadonlyArray<OrganizerRule> = []): string {
  let result = title.normalize('NFKC').trim();
  for (const rule of rules.filter((item) => item.ruleType === 'title_alias')) {
    if (!rule.pattern) continue;
    try { result = result.replace(new RegExp(rule.pattern, 'giu'), rule.replacement); } catch { /* invalid rules stay visible in settings */ }
  }
  return result
    .replace(/^\s*(?:20\d{2}年)?第?\s*\d+\s*期\s*[：:]?/u, '')
    .replace(/[【(（]?(?:已免费公开|已更新|已公开|已上料|已发表)[】)）]?[!！]*$/u, '')
    .trim();
}

interface BodyBlock { issueNo: number; label: string; lines: string[] }
interface PredictionCandidate { issueNo: number; pickText: string; label: string; mark: 'observed' | 'unverified' | 'conflict' }

function getIssueBlocks(article: OrganizerArticle): BodyBlock[] {
  const blocks: BodyBlock[] = [];
  let current: BodyBlock | undefined;
  const lines = article.bodyText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (const line of lines) {
    if (/^(上一篇|下一篇|上篇|下篇)\s*[：:]/u.test(line)) break;
    if (line === article.title.trim()) continue;
    const match = line.match(/^(?:第\s*)?(\d{1,4})\s*期/u);
    if (match) {
      current = { issueNo: Number(match[1]), label: line, lines: [] };
      blocks.push(current);
    } else if (current) {
      current.lines.push(line);
    }
  }
  return blocks.filter((block) => block.issueNo > 0 && block.issueNo <= article.issueNo);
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
      output.push({ issueNo: block.issueNo, pickText: bracket[1].trim(), label: line.slice(0, bracket.index ?? 0), mark: /[?？]/u.test(bracket[2]) ? 'unverified' : 'observed' });
      continue;
    }
    const colon = line.match(/^(.{1,100}?)[：:]\s*(.{1,100})$/u);
    if (!colon || !predictionLabelLikely(colon[1])) continue;
    const pickText = colon[2].replace(/\s*(?:开|開|准|命中|预测|預測)\s*[?？0-9，,、-]*.*$/u, '').trim();
    if (!pickText || /^(?:说明|說明|解释|解釋|拼音|出处|出處|示例|示範)/u.test(colon[1])) continue;
    output.push({ issueNo: block.issueNo, pickText, label: colon[1], mark: /[?？]|(?:开|開)\s*$/.test(colon[2]) ? 'unverified' : 'observed' });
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
  const numbers = [...value.matchAll(/\d{1,2}/g)].map((match) => Number(match[0]));
  return [...new Set(numbers)].sort((a, b) => a - b);
}

interface ClassifiedPrediction {
  gameplay: string;
  subPlay: string;
  direction: OrganizerDirection;
  numbers: number[];
  reason?: string;
}

export function classifyOrganizerPrediction(pickText: string, label: string, title: string, rules: ReadonlyArray<OrganizerRule> = []): ClassifiedPrediction {
  const sourceText = flat(`${title} ${label}`);
  let text = sourceText;
  for (const rule of rules.filter((item) => item.ruleType === 'gameplay_alias')) {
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
  const digitNumbers = parseNumbers(value);

  const sizeParityTokens = tokens.length > 1 && tokens.every((token) => /^(?:大|小)?(?:单|双)$/u.test(token));
  if (sizeParityTokens) {
    gameplay = excluded ? '杀单双' : '单双';
    subPlay = tokens.join('/');
    const selected = new Set<number>();
    for (const token of tokens) {
      for (const number of NUMBERS) {
        const parityOk = token.includes('单') ? number % 2 === 1 : token.includes('双') ? number % 2 === 0 : true;
        const sizeOk = token.includes('大') ? number >= 25 : token.includes('小') ? number < 25 : true;
        if (parityOk && sizeOk) selected.add(number);
      }
    }
    numbers = [...selected].sort((a, b) => a - b);
  } else if (tokens.length > 1 && tokens.every((token) => /^[红蓝绿]波$/u.test(token))) {
    gameplay = excluded ? '杀码波色' : '波色'; subPlay = tokens.join('/'); reason = '波色表需要独立规则核对';
  } else if (tokens.length > 0 && tokens.every((token) => /^\d头$/u.test(token))) {
    gameplay = excluded ? '杀头数' : '头数'; subPlay = tokens.join('/');
    const heads = new Set(tokens.map((token) => Number(token.slice(0, -1))));
    numbers = NUMBERS.filter((number) => heads.has(Math.floor(number / 10)));
  } else if (tokens.length > 0 && tokens.every((token) => /^\d段$/u.test(token))) {
    gameplay = excluded ? '杀号码段' : '号码段'; subPlay = tokens.join('/'); reason = '号码段映射规则未配置';
  } else if (tokens.length > 0 && tokens.every((token) => /^[金木水火土]$/u.test(token))) {
    gameplay = excluded ? '杀五行' : '五行'; subPlay = tokens.join('/'); reason = '年度五行映射规则未配置';
  } else if (/^\d+合$/u.test(value)) {
    gameplay = excluded ? '杀合数' : '合数'; subPlay = value; reason = '合数映射规则未配置';
  } else if (/^(?:前肖|后肖)[鼠牛虎兔龙蛇马羊猴鸡狗猪]+$/u.test(value) || /^(?:前肖|后肖)\+/.test(rawValue)) {
    gameplay = excluded ? '杀前后肖' : '前后肖'; subPlay = rawValue; reason = '前后肖映射规则未配置';
  } else if (/^[鼠牛虎兔龙蛇马羊猴鸡狗猪]+\+\d/.test(rawValue)) {
    gameplay = excluded ? '杀生肖加码' : '生肖加码'; subPlay = rawValue; reason = '生肖与号码混合内容需要分别核对'; numbers = digitNumbers;
  } else if (/^\d+(?:头|尾)(?:单|双)$/u.test(value)) {
    gameplay = excluded ? '杀头数单双' : '头数单双'; subPlay = value; reason = '头数单双需要独立核对';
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
    gameplay = excluded ? '杀肖' : /平特|平肖|平码肖|仲特平/u.test(text) ? '平特肖' : '生肖';
    subPlay = `${gameplay}·${numberWords(value.length)}肖`;
    numbers = NUMBERS.filter((number) => value.includes(ANIMALS[(number - 1) % 12]));
  } else if (/^(\d尾)+$/u.test(value)) {
    gameplay = excluded ? '杀尾' : /平特|平尾|平码|中平|仲平|特平/u.test(text) ? '平特尾' : '尾数';
    subPlay = `${gameplay}·${numberWords(digitNumbers.length)}尾`;
    numbers = NUMBERS.filter((number) => digitNumbers.includes(number % 10));
  } else if (/^[单双]$/u.test(value)) {
    gameplay = excluded ? '杀单双' : '单双'; subPlay = value; numbers = NUMBERS.filter((number) => value === (number % 2 ? '单' : '双'));
  } else if (/^(大|小)$/u.test(value)) {
    gameplay = excluded ? '杀大小' : '大小'; subPlay = value; numbers = NUMBERS.filter((number) => value === (number >= 25 ? '大' : '小'));
  } else if (/^[红蓝绿](波|单|双)$/u.test(value)) {
    gameplay = excluded ? '杀码波色' : '波色'; subPlay = value; reason = '波色表需要独立规则核对';
  } else if (/^(家禽|野兽)$/u.test(value)) {
    gameplay = excluded ? '杀家禽野兽' : '家禽野兽'; subPlay = value; numbers = NUMBERS.filter((number) => '牛马羊鸡狗猪'.includes(ANIMALS[(number - 1) % 12]) === (value === '家禽'));
  } else {
    gameplay = '待识别'; subPlay = '待识别'; direction = '待核'; reason = '未识别为受支持的玩法';
  }
  if (numbers.some((number) => number < 1 || number > 49)) reason = reason ?? '号码超出01至49范围';
  return { gameplay, subPlay: subPlay || gameplay, direction, numbers: reason ? [] : numbers, reason };
}

function parseDrawNumbers(value: unknown): number[] {
  if (typeof value !== 'string') return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    const values = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' && Array.isArray((parsed as { numbers?: unknown }).numbers) ? (parsed as { numbers: unknown[] }).numbers : [];
    return [...new Set(values.map(Number).filter((number) => Number.isInteger(number) && number >= 1 && number <= 49))].sort((a, b) => a - b);
  } catch { return []; }
}

function stableGroupKey(article: OrganizerArticle, normalizedTitle: string): string {
  const author = flat(article.author ?? '');
  return `${article.sourceId}|${article.columnId}|${flat(normalizedTitle)}${author ? `|author:${author}` : ''}`;
}

function stableSeriesKey(article: OrganizerArticle, normalizedTitle: string, classification: ClassifiedPrediction): string {
  // A series is identified by source, column, normalized title, gameplay and
  // direction. The current prediction value (subPlay) changes every issue and
  // must never create a new series row.
  return `${stableGroupKey(article, normalizedTitle)}|${flat(classification.gameplay)}|${classification.direction}`;
}

function verifyRecord(record: OrganizerIssueRecord, drawNumbers: number[]): OrganizerIssueRecord {
  if (record.mark === 'prediction' || record.mark === 'missing') return record;
  if (!drawNumbers.length || !record.numbers.length) return { ...record, verificationStatus: 'unverified' };
  const hitCount = record.numbers.filter((number) => drawNumbers.includes(number)).length;
  const expectedHit = record.mark === 'observed' ? hitCount > 0 : hitCount === 0;
  return { ...record, verificationStatus: expectedHit ? 'verified_hit' : 'verified_miss', verifiedHitCount: hitCount };
}

interface ClassifiedArticlePrediction {
  article: OrganizerArticle;
  prediction: PredictionCandidate;
  classification: ClassifiedPrediction;
  seriesKey: string;
  articleIds: number[];
}

export function organizeArticleRecords(articles: ReadonlyArray<OrganizerArticle>, currentIssue: number, rules: ReadonlyArray<OrganizerRule> = [], draws: ReadonlyMap<number, number[]> = new Map(), collectionStatuses: ReadonlyMap<string, OrganizerCollectionStatus> = new Map()): OrganizerSeriesResult[] {
  if (!Number.isSafeInteger(currentIssue) || currentIssue <= 0) throw new Error('current_issue_unavailable');
  const deduped = new Map<number, OrganizerArticle>();
  for (const article of articles) {
    if (article.issueNo > currentIssue || article.issueNo <= 0 || !article.bodyText.trim()) continue;
    deduped.set(article.id, article);
  }
  const candidates: ClassifiedArticlePrediction[] = [];
  for (const article of deduped.values()) {
    const normalizedTitle = normalizeOrganizerTitle(article.title, rules);
    const parsed = getIssueBlocks(article).flatMap((block) => extractPredictions(block));
    const predictions = parsed.length || article.issueNo !== currentIssue
      ? parsed
      : [{ issueNo: currentIssue, pickText: '', label: article.title, mark: 'unverified' as const }];
    for (const prediction of predictions) {
      const classification = classifyOrganizerPrediction(prediction.pickText, prediction.label, normalizedTitle, rules);
      candidates.push({ article, prediction, classification, seriesKey: stableSeriesKey(article, normalizedTitle, classification), articleIds: [article.id] });
    }
  }
  const groups = new Map<string, ClassifiedArticlePrediction[]>();
  for (const candidate of candidates) {
    const list = groups.get(candidate.seriesKey) ?? [];
    list.push(candidate);
    groups.set(candidate.seriesKey, list);
  }
  const output: OrganizerSeriesResult[] = [];
  for (const [seriesKey, group] of groups) {
    const current = group
      .filter((candidate) => candidate.prediction.issueNo === currentIssue)
      .sort((a, b) => b.article.id - a.article.id)[0]
      ?? group.sort((a, b) => b.prediction.issueNo - a.prediction.issueNo || b.article.id - a.article.id)[0];
    if (!current) continue;
    const byIssue = new Map<number, ClassifiedArticlePrediction>();
    let earliestEvidenceIssue: number | undefined;
    for (const candidate of group.sort((a, b) => a.prediction.issueNo - b.prediction.issueNo || a.article.id - b.article.id)) {
      const issueNo = candidate.prediction.issueNo;
      if (issueNo > currentIssue) continue;
      earliestEvidenceIssue = earliestEvidenceIssue === undefined ? issueNo : Math.min(earliestEvidenceIssue, issueNo);
      if (issueNo < currentIssue - 9) continue;
      const existing = byIssue.get(issueNo);
      if (!existing) byIssue.set(issueNo, candidate);
      else {
        const existingPick = clean(existing.prediction.pickText);
        const candidatePick = clean(candidate.prediction.pickText);
        const pickText = existingPick === candidatePick
          ? existing.prediction.pickText
          : [existing.prediction.pickText, candidate.prediction.pickText].filter(Boolean).join('；');
        const label = [existing.prediction.label, candidate.prediction.label].filter(Boolean).join(' / ');
        byIssue.set(issueNo, {
          ...existing,
          articleIds: [...new Set([...existing.articleIds, ...candidate.articleIds])],
          prediction: { ...existing.prediction, pickText, label, mark: existingPick === candidatePick ? existing.prediction.mark : 'conflict' },
          classification: {
            ...existing.classification,
            numbers: [...new Set([...existing.classification.numbers, ...candidate.classification.numbers])].sort((a, b) => a - b),
            reason: existingPick === candidatePick ? existing.classification.reason : '同一期文章内容冲突',
          },
        });
      }
    }
    const records: OrganizerIssueRecord[] = [];
    const windowSpan = earliestEvidenceIssue === undefined ? 0 : Math.min(10, currentIssue - earliestEvidenceIssue + 1);
    for (let offset = 0; offset < windowSpan; offset += 1) {
      const issue = currentIssue - offset;
      const candidate = byIssue.get(issue);
      if (candidate) {
        const mark = issue === currentIssue ? 'prediction' : candidate.prediction.mark;
        const verificationStatus = issue === currentIssue ? 'not_applicable' : 'unverified';
        const verified = verifyRecord({ issueNo: issue, articleId: candidate.article.id, mark, pickText: candidate.prediction.pickText, numbers: candidate.classification.numbers, sourceLabel: candidate.prediction.label, verificationStatus, evidenceArticleIds: candidate.articleIds }, draws.get(issue) ?? []);
        records.push(verified);
      } else if (issue === currentIssue) {
        records.push({ issueNo: issue, mark: 'unverified', pickText: '', numbers: [], sourceLabel: '', verificationStatus: 'unverified', evidenceArticleIds: [] });
      } else {
        const collectionStatus = collectionStatuses.get(`${current.article.sourceId}|${current.article.columnId}|${issue}`) ?? 'unknown';
        const missingKind = collectionStatus === 'completed' || collectionStatus === 'succeeded' || collectionStatus === 'no_update' ? 'source_omission'
          : collectionStatus === 'failed' || collectionStatus === 'partial' || collectionStatus === 'queued' || collectionStatus === 'running' || collectionStatus === 'cancelled' || collectionStatus === 'retry_wait' ? 'collection_failure'
          : 'not_collected';
        records.push({ issueNo: issue, mark: 'missing', missingKind, pickText: '', numbers: [], sourceLabel: '', verificationStatus: 'unverified', evidenceArticleIds: [] });
      }
    }
    const realCount = records.filter((record) => record.mark !== 'missing').length;
    const gapCount = records.filter((record) => record.mark === 'missing').length;
    const currentCandidate = byIssue.get(currentIssue) ?? current;
    const currentClassification = currentCandidate.classification;
    const frequency = NUMBERS.map((number) => ({ number, count: records.filter((record) => record.mark !== 'missing' && record.mark !== 'prediction' && record.numbers.includes(number)).length }))
      .sort((a, b) => b.count - a.count || a.number - b.number);
    const reason = currentClassification.reason || (records.some((record) => record.mark === 'conflict') ? '同一期文章内容冲突' : undefined);
    output.push({ sourceId: current.article.sourceId, columnId: current.article.columnId, columnName: current.article.columnName, seriesKey, rawTitle: current.article.title, normalizedTitle: normalizeOrganizerTitle(current.article.title, rules), gameplay: currentClassification.gameplay, subPlay: currentClassification.subPlay, direction: currentClassification.direction, recognitionStatus: reason || currentClassification.direction === '待核' ? 'pending_review' : 'recognized', reason, currentArticleId: currentCandidate.article.id, windowSpan, realCount, gapCount, ready: windowSpan === 10 && !reason && currentClassification.numbers.length > 0, frequency, records });
  }
  return output.sort((a, b) => a.columnId - b.columnId || a.normalizedTitle.localeCompare(b.normalizedTitle, 'zh-Hans') || a.gameplay.localeCompare(b.gameplay, 'zh-Hans'));
}

function organizeArticleRecordsLegacy(articles: ReadonlyArray<OrganizerArticle>, currentIssue: number, rules: ReadonlyArray<OrganizerRule> = [], draws: ReadonlyMap<number, number[]> = new Map(), collectionStatuses: ReadonlyMap<string, OrganizerCollectionStatus> = new Map()): OrganizerSeriesResult[] {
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
    const classification = currentPrediction ? classifyOrganizerPrediction(currentPrediction.pickText, currentPrediction.label, normalizedTitle, rules) : { gameplay: '待识别', subPlay: '待识别', direction: '待核' as const, numbers: [], reason: '当期文章没有可识别预测行' };
    const byIssue = new Map<number, { record: OrganizerIssueRecord; article: OrganizerArticle }>();
    let earliestEvidenceIssue: number | undefined;
    for (const article of group.sort((a, b) => a.issueNo - b.issueNo || a.id - b.id)) {
      for (const block of getIssueBlocks(article)) {
        if (block.issueNo > currentIssue) continue;
        const extracted = extractPrediction(block);
        if (!extracted) continue;
        const typed = classifyOrganizerPrediction(extracted.pickText, extracted.label, normalizedTitle, rules);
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
      if (existing) records.push({ ...verifyRecord(existing.record, draws.get(issue) ?? []), evidenceArticleIds: [...new Set(existing.record.evidenceArticleIds)] });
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
    rows = await withD1Retry(() => env.DB.prepare(`SELECT id,rule_type AS ruleType,rule_scope AS ruleScope,verification_status AS verificationStatus,pattern,replacement,gameplay FROM article_organizer_rules WHERE is_enabled=1 AND verification_status<>'disabled' ORDER BY sort_order,id`).all<Record<string, unknown>>());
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

type OrganizerArticleSelection = { articleIds?: readonly number[]; seriesKeys?: readonly string[] };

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
  // D1 has a relatively small practical bound-variable budget. A targeted
  // run can legitimately contain hundreds of pending series, so keep each
  // selection query bounded instead of constructing one giant OR predicate.
  const seriesKeyChunks: string[][] = [];
  if (!seriesKeys.length) seriesKeyChunks.push([]);
  else for (let index = 0; index < seriesKeys.length; index += 24) seriesKeyChunks.push(seriesKeys.slice(index, index + 24));
  const boundRows: Array<Record<string, unknown>> = [];
  for (const seriesKeyChunk of seriesKeyChunks) {
    const seriesSelection = seriesKeyChunk.map(() => `(oi.series_key=? OR instr(oi.series_key, ? || '|')=1)`).join(' OR ');
    const selectionParts = [
      articleIds.length ? `a.id IN (${articleIds.map(() => '?').join(',')})` : '',
      seriesKeyChunk.length ? seriesSelection : '',
    ].filter(Boolean);
    const selectionSql = selectionParts.length ? `AND (${selectionParts.join(' OR ')})` : '';
    const selectionParams = [...articleIds, ...seriesKeyChunk.flatMap((key) => [key, key])];
    const rows = await withD1Retry(() => env.DB.prepare(`SELECT a.id,a.source_id AS sourceId,
        a.source_column_id AS columnId,sc.name AS columnName,sc.column_key AS columnKey,sc.rules_json AS rulesJson,
        cat.kind AS categoryKind,a.issue_no AS issueNo,a.title,a.body_text AS bodyText,a.body_html AS bodyHtml,a.content_hash AS contentHash
      FROM articles a
      JOIN sources s ON s.id=a.source_id
      JOIN source_columns sc ON sc.id=a.source_column_id
      LEFT JOIN article_organizer_inputs oi ON oi.article_id=a.id
      LEFT JOIN categories cat ON cat.id=a.category_id
      WHERE a.source_column_id IS NOT NULL AND a.is_deleted=0
        AND (a.lottery_id=? OR (a.lottery_id IS NULL AND s.lottery_id=?))
        AND a.issue_no BETWEEN 1 AND ?
        ${selectionSql}
        ORDER BY a.issue_no,a.id`).bind(LOTTERY_ID, LOTTERY_ID, currentIssue, ...selectionParams).all<Record<string, unknown>>());
    boundRows.push(...(rows.results ?? []));
  }

  // Only legacy rows without a materialized source-column link need the
  // compatibility lookup. It is intentionally a separate, much smaller query.
  let legacyRows: { results?: Array<Record<string, unknown>> } = { results: [] };
  const legacyExists = await withD1Retry(() => env.DB.prepare(`SELECT EXISTS(
      SELECT 1 FROM articles a JOIN sources s ON s.id=a.source_id
      WHERE a.source_column_id IS NULL AND a.is_deleted=0 AND a.issue_no BETWEEN 1 AND ?
        AND (a.lottery_id=? OR (a.lottery_id IS NULL AND s.lottery_id=?))
    ) AS hasLegacy`).bind(currentIssue, LOTTERY_ID, LOTTERY_ID).first<{ hasLegacy: number }>());
  if (Number(legacyExists?.hasLegacy ?? 0) === 1) {
    legacyRows.results = [];
    for (const seriesKeyChunk of seriesKeyChunks) {
      const seriesSelection = seriesKeyChunk.map(() => `(oi.series_key=? OR instr(oi.series_key, ? || '|')=1)`).join(' OR ');
      const selectionParts = [
        articleIds.length ? `a.id IN (${articleIds.map(() => '?').join(',')})` : '',
        seriesKeyChunk.length ? seriesSelection : '',
      ].filter(Boolean);
      const selectionSql = selectionParts.length ? `AND (${selectionParts.join(' OR ')})` : '';
      const selectionParams = [...articleIds, ...seriesKeyChunk.flatMap((key) => [key, key])];
      const rows = await withD1Retry(() => env.DB.prepare(`SELECT a.id,a.source_id AS sourceId,
        legacy.column_id AS columnId,sc.name AS columnName,sc.column_key AS columnKey,sc.rules_json AS rulesJson,
        cat.kind AS categoryKind,
        a.issue_no AS issueNo,a.title,a.body_text AS bodyText,a.body_html AS bodyHtml,a.content_hash AS contentHash,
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
      WHERE a.source_column_id IS NULL AND a.is_deleted=0 AND a.issue_no BETWEEN 1 AND ?
        AND (a.lottery_id=? OR (a.lottery_id IS NULL AND s.lottery_id=?))
        ${selectionSql}
      ORDER BY a.issue_no,a.id`).bind(currentIssue, LOTTERY_ID, LOTTERY_ID, ...selectionParams).all<Record<string, unknown>>());
      legacyRows.results.push(...(rows.results ?? []));
    }
  }

  const rows = [...boundRows, ...(legacyRows.results ?? [])];
  return rows.flatMap((row) => {
    const sourceId = Number(row.sourceId); const columnId = Number(row.columnId); const issueNo = Number(row.issueNo);
    if (![sourceId, columnId, issueNo].every(Number.isSafeInteger) || issueNo <= 0) return [];
    return [{ id: Number(row.id), sourceId, columnId, columnName: String(row.columnName ?? ''), columnKey: String(row.columnKey ?? ''), categoryKind: row.categoryKind == null ? undefined : String(row.categoryKind), issueNo, title: String(row.title ?? ''), bodyText: String(row.bodyText ?? ''), bodyHtml: String(row.bodyHtml ?? ''), contentHash: String(row.contentHash ?? '') }];
  });
}

async function readDraws(env: Pick<Env, 'DB'>, currentIssue: number): Promise<Map<number, number[]>> {
  const rows = await withD1Retry(() => env.DB.prepare(`SELECT issue_no AS issueNo,numbers_json AS numbersJson FROM issues WHERE lottery_id=? AND issue_no BETWEEN ? AND ? AND status='confirmed'`).bind(LOTTERY_ID, currentIssue - 9, currentIssue - 1).all<Record<string, unknown>>());
  return new Map((rows.results ?? []).map((row) => [Number(row.issueNo), parseDrawNumbers(row.numbersJson)]));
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
  if (!(rules.results ?? []).length) return [];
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
    if (matches) keys.add(`${sourceId}|${columnId}|${flat(String(row.normalizedTitle ?? ''))}`);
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
  try {
    const checkpoint = await env.DB.prepare(`SELECT
      EXISTS(SELECT 1 FROM article_organizer_inputs LIMIT 1) AS hasCheckpoints,
      EXISTS(SELECT 1 FROM article_organizer_inputs WHERE is_eligible=1 AND series_key IS NULL) AS unmappedEligible
    `).first<{ hasCheckpoints: number; unmappedEligible: number }>();
    const changedRows = await env.DB.prepare(`SELECT a.id AS articleId,i.series_key AS previousSeriesKey
      FROM articles a JOIN sources s ON s.id=a.source_id
      LEFT JOIN article_organizer_inputs i ON i.article_id=a.id
      WHERE a.source_column_id IS NOT NULL AND a.issue_no BETWEEN 1 AND ? AND a.is_deleted=0
        AND (a.lottery_id=? OR (a.lottery_id IS NULL AND s.lottery_id=?))
        AND (i.article_id IS NULL OR i.content_hash<>a.content_hash OR i.updated_checkpoint_at<a.updated_at)
      UNION ALL
      SELECT a.id AS articleId,i.series_key AS previousSeriesKey
      FROM articles a JOIN sources s ON s.id=a.source_id
      LEFT JOIN article_organizer_inputs i ON i.article_id=a.id
      WHERE a.source_column_id IS NULL AND a.issue_no BETWEEN 1 AND ? AND a.is_deleted=0
        AND (a.lottery_id=? OR (a.lottery_id IS NULL AND s.lottery_id=?))`).bind(currentIssue, LOTTERY_ID, LOTTERY_ID, currentIssue, LOTTERY_ID, LOTTERY_ID).all<{ articleId: number; previousSeriesKey: string | null }>();
    const deletedRows = await env.DB.prepare(`SELECT i.article_id AS articleId,i.series_key AS previousSeriesKey
      FROM article_organizer_inputs i LEFT JOIN articles a ON a.id=i.article_id
      WHERE a.id IS NULL OR a.is_deleted=1`).all<{ articleId: number; previousSeriesKey: string | null }>();
    // A physical delete can cascade the checkpoint row before the next run.
    // Reconcile materialized series as well, otherwise a stale series can
    // survive with no source article and make the run look unchanged.
    const orphanedSeries = await env.DB.prepare(`SELECT s.series_key AS seriesKey
      FROM article_organizer_series s
      LEFT JOIN articles a ON a.id=s.current_article_id AND a.is_deleted=0
      WHERE a.id IS NULL`).all<{ seriesKey: string }>();
    const ruleRow = await env.DB.prepare(`SELECT EXISTS(SELECT 1 FROM article_organizer_rules WHERE updated_at>COALESCE(?,'')) AS changed`).bind(previousFinishedAt ?? null).first<{ changed: number }>();
    const articleIds = [...new Set((changedRows.results ?? []).map((row) => Number(row.articleId)).filter((value) => Number.isSafeInteger(value) && value > 0))];
    const deletedArticleIds = [...new Set((deletedRows.results ?? []).map((row) => Number(row.articleId)).filter((value) => Number.isSafeInteger(value) && value > 0))];
    const seriesKeys = [...new Set([
      ...(changedRows.results ?? []).map((row) => row.previousSeriesKey),
      ...(deletedRows.results ?? []).map((row) => row.previousSeriesKey),
      ...(orphanedSeries.results ?? []).map((row) => row.seriesKey),
    ].filter((value): value is string => Boolean(value)))];
    const rulesChanged = Number(ruleRow?.changed ?? 0) === 1;
    const hasCheckpoints = Number(checkpoint?.hasCheckpoints ?? 0) === 1 && Number(checkpoint?.unmappedEligible ?? 0) === 0;
    const changed = articleIds.length + deletedArticleIds.length + (orphanedSeries.results?.length ?? 0) + (rulesChanged ? 1 : 0);
    return { known: hasCheckpoints, changed, articleIds, seriesKeys, deletedArticleIds, rulesChanged };
  } catch {
    // The checkpoint table is introduced by 0025. A mixed-version Worker must
    // fall back to the pre-optimization full scan rather than skip data.
    return { known: false, changed: 1, articleIds: [], seriesKeys: [], deletedArticleIds: [], rulesChanged: true };
  }
}

function id(): string {
  return crypto.randomUUID();
}

type OrganizerBatchResult = { meta?: { last_row_id?: number } };

// Preview D1 rejects prepared statements once the variable list grows beyond
// its SQLite limit. Keep every key-based lookup below that limit; this also
// keeps a large incremental run from failing only after its write phase has
// already started.
const SQL_VARIABLE_CHUNK_SIZE = 50;

function splitSqlVariableChunks<T>(values: readonly T[]): T[][] {
  const chunks: T[][] = [];
  for (let offset = 0; offset < values.length; offset += SQL_VARIABLE_CHUNK_SIZE) {
    chunks.push(values.slice(offset, offset + SQL_VARIABLE_CHUNK_SIZE));
  }
  return chunks;
}

async function readRowsByInChunks<T>(db: Env['DB'], queryPrefix: string, column: string, values: readonly unknown[]): Promise<T[]> {
  const rows: T[] = [];
  for (const chunk of splitSqlVariableChunks(values)) {
    const result = await withD1Retry(() => db.prepare(`${queryPrefix} WHERE ${column} IN (${chunk.map(() => '?').join(',')})`).bind(...chunk).all<T>());
    rows.push(...(result.results ?? []));
  }
  return rows;
}

async function readRowsBySeriesKeys<T>(db: Env['DB'], queryPrefix: string, values: readonly string[]): Promise<T[]> {
  const rows: T[] = [];
  for (const chunk of splitSqlVariableChunks(values)) {
    const predicates = chunk.map(() => '(series_key=? OR instr(series_key, ? || \'|\')=1)').join(' OR ');
    const result = await withD1Retry(() => db.prepare(`${queryPrefix} WHERE ${predicates}`).bind(...chunk.flatMap((key) => [key, key])).all<T>());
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
  for (let offset = 0; offset < statements.length; offset += chunkSize) {
    results.push(...await withD1Retry(() => db.batch(statements.slice(offset, offset + chunkSize))));
    if (offset + chunkSize < statements.length) await waitForD1Recovery(500);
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
  for (const chunk of splitSqlVariableChunks(keys)) {
    const predicates = chunk.map(() => '(series_key=? OR instr(series_key, ? || \'|\')=1)').join(' OR ');
    await withD1Retry(() => db.prepare(`DELETE FROM article_organizer_series WHERE ${predicates}`).bind(...chunk.flatMap((key) => [key, key])).run());
  }
}

async function readMaterializedOrganizerScope(env: Pick<Env, 'DB'>): Promise<OrganizerScopeStats> {
  const [materials, series] = await env.DB.batch([
    env.DB.prepare(`SELECT
      SUM(CASE WHEN is_comment=0 THEN 1 ELSE 0 END) AS rawMaterials,
      SUM(CASE WHEN is_comment=0 AND is_eligible=1 THEN 1 ELSE 0 END) AS validTextMaterials,
      SUM(CASE WHEN is_comment=0 AND is_pure_image=1 THEN 1 ELSE 0 END) AS excludedImageMaterials,
      SUM(CASE WHEN is_comment=1 THEN 1 ELSE 0 END) AS excludedCommentMaterials
      FROM article_organizer_inputs`),
    env.DB.prepare(`SELECT COUNT(*) AS seriesCount,
      SUM(CASE WHEN gameplay<>'待识别' THEN 1 ELSE 0 END) AS recognizedGameplayMarker,
      COUNT(DISTINCT CASE WHEN gameplay<>'待识别' THEN gameplay END) AS recognizedGameplayCount,
      SUM(CASE WHEN is_ready=1 THEN 1 ELSE 0 END) AS readySeriesCount,
      SUM(CASE WHEN window_span<10 THEN 1 ELSE 0 END) AS insufficientSeriesCount,
      SUM(CASE WHEN gameplay='待识别' THEN 1 ELSE 0 END) AS pendingRecognitionSeriesCount
      FROM article_organizer_series`),
  ]);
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
  };
}

type OrganizerPersistMode = { full: boolean; affectedSeriesKeys?: readonly string[]; affectedArticleIds?: readonly number[] };

type OrganizerPersistenceBackup = {
  full: boolean;
  seriesKeys: string[];
  series: Array<Record<string, unknown>>;
  records: Array<Record<string, unknown>>;
  frequency: Array<Record<string, unknown>>;
  evidence: Array<Record<string, unknown>>;
  inputs: Array<Record<string, unknown>>;
  inputIds: number[];
  scope: Record<string, unknown> | null;
};

function buildMultiRowStatements(db: Env['DB'], columns: number, rows: ReadonlyArray<ReadonlyArray<unknown>>, sqlPrefix: string, chunkSize: number, sqlSuffix = ''): D1PreparedStatement[] {
  const statements: D1PreparedStatement[] = [];
  for (let offset = 0; offset < rows.length; offset += chunkSize) {
    const chunk = rows.slice(offset, offset + chunkSize);
    const placeholders = chunk.map(() => `(${Array.from({ length: columns }, () => '?').join(',')})`).join(',');
    statements.push(db.prepare(`${sqlPrefix} VALUES ${placeholders}${sqlSuffix}`).bind(...chunk.flatMap((row) => [...row])));
  }
  return statements;
}

async function captureOrganizerPersistenceBackup(env: Pick<Env, 'DB'>, mode: OrganizerPersistMode): Promise<OrganizerPersistenceBackup> {
  const full = mode.full;
  const keys = [...new Set((mode.affectedSeriesKeys ?? []).filter(Boolean))];
  const series = full
    ? await env.DB.prepare('SELECT id,source_id,column_id,series_key,raw_title,normalized_title,gameplay,sub_play,direction,recognition_status,reason,current_article_id,first_issue,last_issue,window_span,real_count,gap_count,is_ready,frequency_json,updated_at FROM article_organizer_series').all<Record<string, unknown>>()
    : { results: await readRowsBySeriesKeys<Record<string, unknown>>(env.DB, 'SELECT id,source_id,column_id,series_key,raw_title,normalized_title,gameplay,sub_play,direction,recognition_status,reason,current_article_id,first_issue,last_issue,window_span,real_count,gap_count,is_ready,frequency_json,updated_at FROM article_organizer_series', keys) };
  const seriesIds = (series.results ?? []).map((row) => Number(row.id)).filter((value) => Number.isSafeInteger(value) && value > 0);
  const records = full
    ? await env.DB.prepare('SELECT id,series_id,issue_no,article_id,mark,missing_kind,numbers_json,pick_text,source_label,verification_status,verified_hit_count,evidence_json,updated_at FROM article_organizer_records').all<Record<string, unknown>>()
    : { results: await readRowsByInChunks<Record<string, unknown>>(env.DB, 'SELECT id,series_id,issue_no,article_id,mark,missing_kind,numbers_json,pick_text,source_label,verification_status,verified_hit_count,evidence_json,updated_at FROM article_organizer_records', 'series_id', seriesIds) };
  const frequency = full
    ? await env.DB.prepare('SELECT series_id,gameplay,sub_play,direction,number,count,updated_at FROM article_organizer_frequency').all<Record<string, unknown>>()
    : { results: await readRowsByInChunks<Record<string, unknown>>(env.DB, 'SELECT series_id,gameplay,sub_play,direction,number,count,updated_at FROM article_organizer_frequency', 'series_id', seriesIds) };
  const recordIds = (records.results ?? []).map((row) => Number(row.id)).filter((value) => Number.isSafeInteger(value) && value > 0);
  const evidence = full
    ? await env.DB.prepare('SELECT id,record_id,article_id,raw_title,pick_text,numbers_json,direction,evidence_hash,created_at FROM article_organizer_evidence').all<Record<string, unknown>>()
    : { results: await readRowsByInChunks<Record<string, unknown>>(env.DB, 'SELECT id,record_id,article_id,raw_title,pick_text,numbers_json,direction,evidence_hash,created_at FROM article_organizer_evidence', 'record_id', recordIds) };
  const articleIds = [...new Set((mode.affectedArticleIds ?? []).filter((value) => Number.isSafeInteger(value) && value > 0))];
  const inputs = full
    ? await env.DB.prepare('SELECT article_id,source_id,column_id,issue_no,content_hash,series_key,is_comment,is_pure_image,is_eligible,updated_checkpoint_at FROM article_organizer_inputs').all<Record<string, unknown>>()
    : { results: await readRowsByInChunks<Record<string, unknown>>(env.DB, 'SELECT article_id,source_id,column_id,issue_no,content_hash,series_key,is_comment,is_pure_image,is_eligible,updated_checkpoint_at FROM article_organizer_inputs', 'article_id', articleIds) };
  const scope = await env.DB.prepare('SELECT * FROM article_organizer_scope WHERE id=1').first<Record<string, unknown>>();
  return { full, seriesKeys: keys, series: series.results ?? [], records: records.results ?? [], frequency: frequency.results ?? [], evidence: evidence.results ?? [], inputs: inputs.results ?? [], inputIds: full ? (inputs.results ?? []).map((row) => Number(row.article_id)).filter((value) => Number.isSafeInteger(value) && value > 0) : articleIds, scope: scope ?? null };
}

async function restoreOrganizerPersistenceBackup(env: Pick<Env, 'DB'>, backup: OrganizerPersistenceBackup): Promise<void> {
  if (backup.full) {
    await deleteOrganizerTableInChunks(env.DB, 'article_organizer_evidence');
    await deleteOrganizerTableInChunks(env.DB, 'article_organizer_records');
    try { await withD1Retry(() => env.DB.prepare('DELETE FROM article_organizer_frequency').run()); } catch { /* compatibility with pre-0025 fixtures */ }
    await deleteOrganizerTableInChunks(env.DB, 'article_organizer_series');
    await withD1Retry(() => env.DB.prepare('DELETE FROM article_organizer_inputs').run());
  } else if (backup.seriesKeys.length) {
    await deleteOrganizerSeriesByKeys(env.DB, backup.seriesKeys);
  }
  const insertRows = async (table: string, columns: string[], rows: Array<Record<string, unknown>>, chunkSize: number): Promise<void> => {
    const values = rows.map((row) => columns.map((column) => row[column] ?? null));
    await runOrganizerBatches(env.DB, buildMultiRowStatements(env.DB, columns.length, values, `INSERT INTO ${table}(${columns.join(',')})`, chunkSize));
  };
  await insertRows('article_organizer_series', ['id','source_id','column_id','series_key','raw_title','normalized_title','gameplay','sub_play','direction','recognition_status','reason','current_article_id','first_issue','last_issue','window_span','real_count','gap_count','is_ready','frequency_json','updated_at'], backup.series, 4);
  await insertRows('article_organizer_records', ['id','series_id','issue_no','article_id','mark','missing_kind','numbers_json','pick_text','source_label','verification_status','verified_hit_count','evidence_json','updated_at'], backup.records, 5);
  await insertRows('article_organizer_frequency', ['series_id','gameplay','sub_play','direction','number','count','updated_at'], backup.frequency, 10);
  await insertRows('article_organizer_evidence', ['id','record_id','article_id','raw_title','pick_text','numbers_json','direction','evidence_hash','created_at'], backup.evidence, 5);
  if (backup.full) await insertRows('article_organizer_inputs', ['article_id','source_id','column_id','issue_no','content_hash','series_key','is_comment','is_pure_image','is_eligible','updated_checkpoint_at'], backup.inputs, 8);
  else {
    for (const chunk of splitSqlVariableChunks(backup.inputIds)) {
      await env.DB.prepare(`DELETE FROM article_organizer_inputs WHERE article_id IN (${chunk.map(() => '?').join(',')})`).bind(...chunk).run();
    }
    if (backup.inputs.length) await insertRows('article_organizer_inputs', ['article_id','source_id','column_id','issue_no','content_hash','series_key','is_comment','is_pure_image','is_eligible','updated_checkpoint_at'], backup.inputs, 8);
  }
  if (backup.scope) {
    await withD1Retry(() => env.DB.prepare('DELETE FROM article_organizer_scope').run());
    const scopeColumns = ['id','raw_materials','valid_text_materials','excluded_image_materials','excluded_comment_materials','recognized_gameplay_count','series_count','ready_series_count','insufficient_series_count','pending_recognition_series_count','updated_at','updated_by'];
    const scopeValues = scopeColumns.map((column) => backup.scope?.[column] ?? null);
    await env.DB.prepare(`INSERT INTO article_organizer_scope(${scopeColumns.join(',')}) VALUES(${scopeColumns.map(() => '?').join(',')})`).bind(...scopeValues).run();
  }
}

async function persistResultsWithRecovery(env: Pick<Env, 'DB'>, runId: string, results: OrganizerSeriesResult[], currentIssue: number, articleCount: number, candidates: ReadonlyArray<OrganizerArticle>, rules: ReadonlyArray<OrganizerRule>, mode: OrganizerPersistMode): Promise<OrganizerScopeStats> {
  const backup = await captureOrganizerPersistenceBackup(env, mode);
  try {
    return await persistResultsUnsafe(env, runId, results, currentIssue, articleCount, candidates, rules, mode);
  } catch (error) {
    try { await restoreOrganizerPersistenceBackup(env, backup); } catch (restoreError) { console.error('article_organizer_restore_failed', restoreError); }
    throw error;
  }
}

async function persistResultsUnsafe(env: Pick<Env, 'DB'>, runId: string, results: OrganizerSeriesResult[], currentIssue: number, articleCount: number, candidates: ReadonlyArray<OrganizerArticle>, rules: ReadonlyArray<OrganizerRule>, mode: OrganizerPersistMode = { full: true }): Promise<OrganizerScopeStats> {
  const now = nowIso();
  if (mode.full) {
    await deleteOrganizerTableInChunks(env.DB, 'article_organizer_evidence');
    await deleteOrganizerTableInChunks(env.DB, 'article_organizer_records');
    try { await withD1Retry(() => env.DB.prepare('DELETE FROM article_organizer_frequency').run()); } catch { /* 0025 is applied before this code is deployed */ }
    await deleteOrganizerTableInChunks(env.DB, 'article_organizer_series');
  } else {
    await deleteOrganizerSeriesByKeys(env.DB, mode.affectedSeriesKeys ?? []);
  }

  const seriesRows = results.map((result) => [result.sourceId,result.columnId,result.seriesKey,result.rawTitle,result.normalizedTitle,result.gameplay,result.subPlay,result.direction,result.recognitionStatus,result.reason ?? null,result.currentArticleId ?? null,result.records.length ? Math.min(...result.records.map((record) => record.issueNo)) : null,result.records.length ? Math.max(...result.records.map((record) => record.issueNo)) : null,result.windowSpan,result.realCount,result.gapCount,result.ready ? 1 : 0,JSON.stringify(result.frequency),now]);
  await runOrganizerBatches(env.DB, buildMultiRowStatements(env.DB, 19, seriesRows, `INSERT INTO article_organizer_series(source_id,column_id,series_key,raw_title,normalized_title,gameplay,sub_play,direction,recognition_status,reason,current_article_id,first_issue,last_issue,window_span,real_count,gap_count,is_ready,frequency_json,updated_at)`, 4));
  const seriesIds = new Map<string, number>();
  for (let offset = 0; offset < results.length; offset += SQL_VARIABLE_CHUNK_SIZE) {
    const keys = results.slice(offset, offset + SQL_VARIABLE_CHUNK_SIZE).map((result) => result.seriesKey);
    const inserted = await withD1Retry(() => env.DB.prepare(`SELECT id,series_key AS seriesKey FROM article_organizer_series WHERE series_key IN (${keys.map(() => '?').join(',')})`).bind(...keys).all<{ id: number; seriesKey: string }>());
    for (const row of inserted.results ?? []) seriesIds.set(String(row.seriesKey), Number(row.id));
  }
  if (seriesIds.size !== results.length) throw new Error('article_organizer_series_insert_failed');

  const recordRows: unknown[][] = [];
  for (const result of results) {
    const seriesId = seriesIds.get(result.seriesKey);
    if (!seriesId) throw new Error('article_organizer_series_reference_failed');
    for (const record of result.records) recordRows.push([seriesId,record.issueNo,record.articleId ?? null,record.mark,record.missingKind ?? null,JSON.stringify(record.numbers),record.pickText,record.sourceLabel,record.verificationStatus,record.verifiedHitCount ?? null,JSON.stringify({ evidenceArticleIds: record.evidenceArticleIds }),now]);
  }
  await runOrganizerBatches(env.DB, buildMultiRowStatements(env.DB, 12, recordRows, `INSERT INTO article_organizer_records(series_id,issue_no,article_id,mark,missing_kind,numbers_json,pick_text,source_label,verification_status,verified_hit_count,evidence_json,updated_at)`, 5));
  // Resolve the generated record ids once, then materialize evidence directly
  // from the already-parsed organizer result. The previous implementation
  // used INSERT ... SELECT with json_each(evidence_json), which caused D1 to
  // repeatedly walk the record/series/article join. On a 1,000-article local
  // fixture that single statement accounted for more than 99% of rows read.
  // Keep evidence_json for compatibility/audit, but do not use it as a query
  // work queue.
  const recordIds = new Map<string, number>();
  const recordSeriesIds = [...new Set(recordRows.map((row) => Number(row[0])).filter((value) => Number.isSafeInteger(value) && value > 0))];
  if (recordSeriesIds.length) {
    const recordIdRows = mode.full
      ? await withD1Retry(() => env.DB.prepare('SELECT id,series_id AS seriesId,issue_no AS issueNo FROM article_organizer_records').all<{ id: number; seriesId: number; issueNo: number }>())
      : { results: await readRowsByInChunks<{ id: number; seriesId: number; issueNo: number }>(env.DB, 'SELECT id,series_id AS seriesId,issue_no AS issueNo FROM article_organizer_records', 'series_id', recordSeriesIds) };
    for (const row of recordIdRows.results ?? []) recordIds.set(`${Number(row.seriesId)}|${Number(row.issueNo)}`, Number(row.id));
  }
  const frequencyRows: unknown[][] = [];
  for (const result of results) {
    const seriesId = seriesIds.get(result.seriesKey);
    if (!seriesId) continue;
    for (const item of result.frequency.filter((entry) => entry.count > 0)) {
      frequencyRows.push([seriesId, result.gameplay, result.subPlay, result.direction, item.number, item.count, now]);
    }
  }
  if (frequencyRows.length) await runOrganizerBatches(env.DB, buildMultiRowStatements(env.DB, 7, frequencyRows, `INSERT INTO article_organizer_frequency(series_id,gameplay,sub_play,direction,number,count,updated_at)`, 10));
  const articlesById = new Map(candidates.map((article) => [article.id, article]));
  const evidenceRows: unknown[][] = [];
  for (const result of results) {
    const seriesId = seriesIds.get(result.seriesKey);
    if (!seriesId) continue;
    for (const record of result.records) {
      const recordId = recordIds.get(`${seriesId}|${record.issueNo}`);
      if (!recordId) continue;
      for (const articleId of [...new Set(record.evidenceArticleIds)]) {
        const article = articlesById.get(articleId);
        if (!article) continue;
        evidenceRows.push([recordId, articleId, article.title, record.pickText, JSON.stringify(record.numbers), result.direction, article.contentHash, now]);
      }
    }
  }
  if (evidenceRows.length) {
    await runOrganizerBatches(env.DB, buildMultiRowStatements(env.DB, 8, evidenceRows, `INSERT OR IGNORE INTO article_organizer_evidence(record_id,article_id,raw_title,pick_text,numbers_json,direction,evidence_hash,created_at)`, 8));
  }
  const checkpoints = buildOrganizerInputCheckpoints(candidates, results, rules);
  const checkpointRows = checkpoints.map((checkpoint) => [checkpoint.articleId,checkpoint.sourceId,checkpoint.columnId,checkpoint.issueNo,checkpoint.contentHash,checkpoint.seriesKey,checkpoint.isComment,checkpoint.isPureImage,checkpoint.isEligible,now]);
  if (checkpointRows.length) await runOrganizerBatches(env.DB, buildMultiRowStatements(env.DB, 10, checkpointRows, `INSERT INTO article_organizer_inputs(article_id,source_id,column_id,issue_no,content_hash,series_key,is_comment,is_pure_image,is_eligible,updated_checkpoint_at)`, 8, ` ON CONFLICT(article_id) DO UPDATE SET source_id=excluded.source_id,column_id=excluded.column_id,issue_no=excluded.issue_no,content_hash=excluded.content_hash,series_key=excluded.series_key,is_comment=excluded.is_comment,is_pure_image=excluded.is_pure_image,is_eligible=excluded.is_eligible,updated_checkpoint_at=excluded.updated_checkpoint_at`), 300);
  await withD1Retry(() => env.DB.prepare('DELETE FROM article_organizer_inputs WHERE NOT EXISTS (SELECT 1 FROM articles a WHERE a.id=article_organizer_inputs.article_id AND a.is_deleted=0)').run());
  const scope = mode.full
    ? buildOrganizerScopeStats(candidates, results.map((result) => ({ isReady: result.ready ? 1 : 0, windowSpan: result.windowSpan, gameplay: result.gameplay })))
    : await readMaterializedOrganizerScope(env);
  try {
    await withD1Retry(() => env.DB.prepare(`INSERT INTO article_organizer_scope(id,raw_materials,valid_text_materials,excluded_image_materials,excluded_comment_materials,recognized_gameplay_count,series_count,ready_series_count,insufficient_series_count,pending_recognition_series_count,updated_at,updated_by)
      VALUES(1,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET raw_materials=excluded.raw_materials,valid_text_materials=excluded.valid_text_materials,excluded_image_materials=excluded.excluded_image_materials,excluded_comment_materials=excluded.excluded_comment_materials,recognized_gameplay_count=excluded.recognized_gameplay_count,series_count=excluded.series_count,ready_series_count=excluded.ready_series_count,insufficient_series_count=excluded.insufficient_series_count,pending_recognition_series_count=excluded.pending_recognition_series_count,updated_at=excluded.updated_at,updated_by=excluded.updated_by`).bind(scope.rawMaterials,scope.validTextMaterials,scope.excludedImageMaterials,scope.excludedCommentMaterials,scope.recognizedGameplayCount,scope.seriesCount,scope.readySeriesCount,scope.insufficientSeriesCount,scope.pendingRecognitionSeriesCount,now,ORGANIZER_ALGORITHM_VERSION).run());
  } catch { /* keep compatibility with a not-yet-migrated local fixture */ }
  await withD1Retry(() => env.DB.prepare(`UPDATE article_organizer_runs SET status='completed',current_issue=?,article_count=?,series_count=?,finished_at=?,error=NULL WHERE run_id=?`).bind(currentIssue,scope.validTextMaterials,scope.seriesCount,now,runId).run());
  return scope;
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
  await withD1Retry(() => env.DB.prepare(`INSERT INTO article_organizer_runs(run_id,mode,status,current_issue,started_at) VALUES(?,?,?,?,?)`).bind(runId,persistedMode,'running',currentIssue,startedAt).run());
  let stage = 'read';
  try {
    const previous = await env.DB.prepare(`SELECT current_issue AS currentIssue,article_count AS articleCount,series_count AS seriesCount,finished_at AS finishedAt FROM article_organizer_runs WHERE status='completed' ORDER BY finished_at DESC LIMIT 1`).first<{ currentIssue: number; articleCount: number; seriesCount: number; finishedAt: string | null }>();
    let changeState: OrganizerChangeState | undefined;
    const organizerVersion = await env.DB.prepare('SELECT updated_by AS updatedBy FROM article_organizer_scope WHERE id=1').first<{ updatedBy: string | null }>();
    const algorithmChanged = String(organizerVersion?.updatedBy ?? '') !== ORGANIZER_ALGORITHM_VERSION;
    if (mode !== 'reprocess' && mode !== 'targeted' && mode !== 'repair' && previous && Number(previous.currentIssue) === currentIssue) {
      changeState = await readOrganizerChangeState(env, currentIssue, previous.finishedAt);
      if (changeState.known && changeState.changed === 0 && !algorithmChanged) {
        const finishedAt = nowIso();
        await withD1Retry(() => env.DB.prepare(`UPDATE article_organizer_runs SET status='completed',current_issue=?,article_count=?,series_count=?,finished_at=?,error=NULL WHERE run_id=?`).bind(currentIssue,Number(previous.articleCount ?? 0),Number(previous.seriesCount ?? 0),finishedAt,runId).run());
        return { runId, currentIssue, articleCount: Number(previous.articleCount ?? 0), seriesCount: Number(previous.seriesCount ?? 0), completed: true };
      }
    }
    const rules = await readRules(env);
    const runTargeted = async (affectedSeriesKeys: string[], targetStage: string): Promise<OrganizerRunResult> => {
      const candidates = affectedSeriesKeys.length
        ? await readArticles(env, currentIssue, { seriesKeys: affectedSeriesKeys })
        : [];
      const articles = candidates.filter(isEligibleOrganizerArticle);
      const draws = await readDraws(env, currentIssue);
      const collectionStatuses = await readCollectionStatuses(env, currentIssue);
      stage = `organize_${targetStage}`;
      const results = affectedSeriesKeys.length
        ? organizeArticleRecords(articles, currentIssue, rules, draws, collectionStatuses)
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
      if (algorithmChanged) for (const key of await readDuplicateOrganizerSeriesKeys(env)) affected.add(key);
      if (changeState?.rulesChanged) for (const key of await readRuleAffectedOrganizerSeriesKeys(env, previous.finishedAt)) affected.add(key);
      if (changeState?.rulesChanged) for (const key of await readPendingOrganizerSeriesKeys(env)) affected.add(key);
      return runTargeted([...affected], algorithmChanged ? 'repair' : 'rules');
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
        ? organizeArticleRecords(articles, currentIssue, rules, draws, collectionStatuses)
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
    const results = organizeArticleRecords(articles, currentIssue, rules, draws, collectionStatuses);
    stage = 'persist';
    await persistResultsWithRecovery(env, runId, results, currentIssue, articles.length, candidates, rules, { full: true });
    return { runId, currentIssue, articleCount: articles.length, seriesCount: results.length, completed: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const failure = `${stage}: ${message}`.slice(0, 1000);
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
    return result;
  } catch (error) {
    status = 'failed';
    throw error;
  } finally {
    await recordResourceUsage(env, 'article-organizer.run', tracker.results, startedAt, status, { mode, queryCalls: tracker.calls });
  }
}

export async function clearOrganizerData(env: Pick<Env, 'DB'>, actor: string): Promise<void> {
  const now = nowIso();
  await env.DB.batch([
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
  const statements = uniqueIds.map((value) => env.DB.prepare('DELETE FROM article_organizer_series WHERE id=?').bind(value));
  const results = await env.DB.batch(statements);
  const deleted = results.reduce((sum, result) => sum + Number(result.meta.changes ?? 0), 0);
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
    if (row) return {
      rawMaterials: Number(row.rawMaterials ?? 0), validTextMaterials: Number(row.validTextMaterials ?? 0), excludedImageMaterials: Number(row.excludedImageMaterials ?? 0), excludedCommentMaterials: Number(row.excludedCommentMaterials ?? 0), recognizedGameplayCount: Number(row.recognizedGameplayCount ?? 0), seriesCount: Number(row.seriesCount ?? 0), readySeriesCount: Number(row.readySeriesCount ?? 0), insufficientSeriesCount: Number(row.insufficientSeriesCount ?? 0), pendingRecognitionSeriesCount: Number(row.pendingRecognitionSeriesCount ?? 0),
    };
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

export async function getArticleOrganizerData(env: Pick<Env, 'DB' | 'CURRENT_ISSUE_API_URL' | 'WORKER_ENVIRONMENT'>, search: URLSearchParams): Promise<OrganizerData> {
  const currentIssue = await readEffectiveCurrentIssue(env);
  const query = {
    q: search.get('q') ?? '', sourceId: search.get('sourceId') ?? '', columnId: search.get('columnId') ?? '',
    completeness: search.get('completeness') ?? '', hits: search.get('hits') ?? '', misses: search.get('misses') ?? '', gaps: search.get('gaps') ?? '',
    hitRateMin: search.get('hitRateMin') ?? '', hitRateMax: search.get('hitRateMax') ?? '', currentIssue: search.get('currentIssue') ?? '',
    number: search.get('number') ?? '', seriesId: search.get('seriesId') ?? '',
    ruleId: search.get('ruleId') ?? '', ruleScope: search.get('ruleScope') ?? '', ruleType: search.get('ruleType') ?? '',
    pattern: search.get('pattern') ?? '', replacement: search.get('replacement') ?? '', gameplay: search.get('gameplay') ?? '',
    verificationStatus: search.get('verificationStatus') ?? '',
  };
  const seriesWhere: string[] = [];
  const seriesBinds: unknown[] = [];
  if (query.q) { seriesWhere.push('(s.gameplay LIKE ? OR s.normalized_title LIKE ?)'); seriesBinds.push(`%${query.q}%`, `%${query.q}%`); }
  if (query.sourceId) { seriesWhere.push('s.source_id=?'); seriesBinds.push(query.sourceId); }
  if (query.columnId) { seriesWhere.push('s.column_id=?'); seriesBinds.push(query.columnId); }
  if (query.seriesId) { seriesWhere.push('s.id=?'); seriesBinds.push(query.seriesId); }
  if (query.completeness === 'complete') seriesWhere.push('s.window_span>=10');
  if (query.completeness === 'incomplete') seriesWhere.push('s.window_span<10');
  if (query.hits !== '') { seriesWhere.push('COALESCE(rs.hitCount,0)=?'); seriesBinds.push(query.hits); }
  if (query.misses !== '') { seriesWhere.push('COALESCE(rs.missCount,0)=?'); seriesBinds.push(query.misses); }
  if (query.gaps !== '') { seriesWhere.push('COALESCE(rs.gapCount,0)=?'); seriesBinds.push(query.gaps); }
  if (query.hitRateMin !== '') { seriesWhere.push('CASE WHEN COALESCE(rs.hitCount,0)+COALESCE(rs.missCount,0)=0 THEN 0 ELSE 100.0*rs.hitCount/(rs.hitCount+rs.missCount) END>=?'); seriesBinds.push(query.hitRateMin); }
  if (query.hitRateMax !== '') { seriesWhere.push('CASE WHEN COALESCE(rs.hitCount,0)+COALESCE(rs.missCount,0)=0 THEN 0 ELSE 100.0*rs.hitCount/(rs.hitCount+rs.missCount) END<=?'); seriesBinds.push(query.hitRateMax); }
  if (query.currentIssue) { seriesWhere.push("EXISTS (SELECT 1 FROM article_organizer_records cr WHERE cr.series_id=s.id AND cr.issue_no=? AND cr.mark='prediction')"); seriesBinds.push(query.currentIssue); }
  const seriesSql = `SELECT s.id,s.source_id AS sourceId,s.column_id AS columnId,src.name AS sourceName,c.name AS columnName,s.current_article_id AS currentArticleId,s.normalized_title AS title,s.gameplay,s.sub_play AS subPlay,s.direction,s.recognition_status AS recognitionStatus,s.reason,s.window_span AS windowSpan,s.real_count AS realCount,s.gap_count AS gapCount,s.is_ready AS isReady,s.frequency_json AS frequencyJson,COALESCE(rs.hitCount,0) AS hitCount,COALESCE(rs.missCount,0) AS missCount,COALESCE(rs.gapCount,0) AS historyGapCount,CASE WHEN COALESCE(rs.hitCount,0)+COALESCE(rs.missCount,0)=0 THEN 0 ELSE 100.0*rs.hitCount/(rs.hitCount+rs.missCount) END AS hitRate
    FROM article_organizer_series s
    JOIN sources src ON src.id=s.source_id
    JOIN source_columns c ON c.id=s.column_id
    LEFT JOIN (SELECT series_id,SUM(CASE WHEN verification_status='verified_hit' THEN 1 ELSE 0 END) AS hitCount,SUM(CASE WHEN verification_status='verified_miss' THEN 1 ELSE 0 END) AS missCount,SUM(CASE WHEN mark='missing' THEN 1 ELSE 0 END) AS gapCount FROM article_organizer_records GROUP BY series_id) rs ON rs.series_id=s.id
    ${seriesWhere.length ? `WHERE ${seriesWhere.join(' AND ')}` : ''}
    ORDER BY s.is_ready DESC,s.updated_at DESC`;
  const [lastRun, series, records, rules, automaticEnabled, currentPredictions, availableColumns] = await Promise.all([
    env.DB.prepare('SELECT run_id AS runId,mode,status,current_issue AS currentIssue,article_count AS articleCount,series_count AS seriesCount,error,started_at AS startedAt,finished_at AS finishedAt FROM article_organizer_runs ORDER BY started_at DESC LIMIT 1').first<Record<string, unknown>>(),
    env.DB.prepare(seriesSql).bind(...seriesBinds).all<Record<string, unknown>>(),
    env.DB.prepare(`SELECT r.id,r.series_id AS seriesId,r.issue_no AS issueNo,r.mark,r.missing_kind AS missingKind,r.pick_text AS pickText,r.numbers_json AS numbersJson,r.source_label AS sourceLabel,r.verification_status AS verificationStatus,r.verified_hit_count AS verifiedHitCount,s.normalized_title AS title,s.gameplay,s.sub_play AS subPlay,s.direction,c.name AS columnName,src.name AS sourceName FROM article_organizer_records r JOIN article_organizer_series s ON s.id=r.series_id JOIN sources src ON src.id=s.source_id JOIN source_columns c ON c.id=s.column_id WHERE (?='' OR s.id=?) AND (?='' OR EXISTS (SELECT 1 FROM json_each(r.numbers_json) n WHERE CAST(n.value AS INTEGER)=?)) ORDER BY r.issue_no DESC,r.id DESC LIMIT 500`).bind(query.seriesId,query.seriesId,query.number,query.number).all<Record<string, unknown>>(),
    (async () => {
      try { return await env.DB.prepare('SELECT id,rule_type AS ruleType,rule_scope AS ruleScope,verification_status AS verificationStatus,pattern,replacement,gameplay,is_enabled AS isEnabled,sort_order AS sortOrder,updated_at AS updatedAt FROM article_organizer_rules ORDER BY rule_scope,rule_type,sort_order,id').all<Record<string, unknown>>(); }
      catch { return await env.DB.prepare('SELECT id,rule_type AS ruleType,pattern,replacement,gameplay,is_enabled AS isEnabled,sort_order AS sortOrder,updated_at AS updatedAt FROM article_organizer_rules ORDER BY rule_type,sort_order,id').all<Record<string, unknown>>(); }
    })(),
    getOrganizerAutomaticSetting(env),
    env.DB.prepare(`SELECT r.series_id AS seriesId,r.pick_text AS pickText,r.numbers_json AS numbersJson
      FROM article_organizer_records r WHERE r.mark='prediction' ORDER BY r.series_id`).all<Record<string, unknown>>(),
    env.DB.prepare('SELECT DISTINCT c.id,c.name FROM source_columns c JOIN article_organizer_series s ON s.column_id=c.id ORDER BY c.name,c.id').all<Record<string, unknown>>(),
  ]);
  const seriesRows = series.results ?? [];
  const filterActive = Boolean(query.q || query.sourceId || query.columnId || query.seriesId || query.completeness || query.hits || query.misses || query.gaps || query.hitRateMin || query.hitRateMax || query.currentIssue);
  const frequency = await readOrganizerFrequency(env, filterActive ? seriesRows.map((row) => Number(row.id)).filter((value) => Number.isSafeInteger(value) && value > 0) : undefined);
  return { currentIssue, lastRun, series: seriesRows, records: records.results ?? [], frequency, rules: rules.results ?? [], currentPredictions: currentPredictions.results ?? [], automaticEnabled, availableColumns: (availableColumns.results ?? []).map((row) => ({ id: Number(row.id), name: String(row.name ?? '') })), scopeStats: await readOrganizerScope(env, seriesRows), query };
}
