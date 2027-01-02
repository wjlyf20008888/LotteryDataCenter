import { reviewOrganizerDirectionLabel } from './organizer-direction-label';
import { LOTTERY_ID, nowIso, type Env } from './domain';
import { readEffectiveCurrentIssue } from './current-issue';
import { resolveReverificationPlay } from './draw-reverification';
import { createD1UsageTracker, recordResourceUsage, summarizeD1Usage } from './resource-monitor';
import { parseDrawNumbersJson } from './lottery-verification';
import type { CurrentNumberFrequency } from './current-number-frequency';
import { readOrganizerProvenFrequency } from './organizer-frequency-proven';
import { syncFullTenArchiveForIssue } from './article-organizer-full-ten';
import { readTenPlusArchivePage, syncTenPlusArchiveForIssue, type TenPlusArchivePage } from './article-organizer-ten-plus';
import { isOtherIdentifiedGameplay, organizerRuleCategory } from './organizer-rule-category';
export { importHistoricalFiveElementsCandidates, historicalFiveElementsConfirmation, readHistoricalFiveElementsValues,
  type HistoricalFiveElementsImportInput, type HistoricalFiveElementsImportResult, type HistoricalFiveElementsYear,
  type HistoricalFiveElementsValue } from './historical-five-elements-import';
import { adminSeriesVisibility, invalidateAdminVisibility, organizerPage, readAdminEvidencePage, readAdminRecordPage, readAdminSeriesPage, readAdminSeriesMetadata, readAdminScope, readAdminVisibility, type OrganizerPage } from './organizer-admin-queries';
import { durableOrganizerClosureSql, hasOrganizerClosureView, visibleOrganizerSeries } from './organizer-closure-visibility';
import { planOrganizerIssueWindow, type WindowControlPredecessor, type VerifiedWindowDraw } from './organizer-issue-window';
import {
  mutateOrganizerRuleWithImpact, prepareOrganizerRuleImpactGateInitialization, readOrganizerRuleImpactGate,
  readOrganizerRuleImpactPage, prepareOrganizerRuleImpactFence, prepareOrganizerRuleImpactProgress,
  organizerRuleImpactReadySql, mutateOrganizerScopedRuleWithImpact, type OrganizerRuleOutboxScope,
  type OrganizerRuleMutationImpact, type OrganizerRuleImpactGate, type OrganizerRuleImpactPage,
} from './organizer-rule-impact';
import { D1_SAFE_BATCH_SIZE, prepareD1BoundStatement, safeParameterChunks } from './d1-safe-batch';
import { readCatchUpCandidatePage, readCatchUpHistoricalBindings, readCatchUpLegacyAliasSnapshots } from './organizer-catchup-pagination';
import {
  hasPendingOrganizerReuseEvidence, planOrganizerSeriesKeyReuse, type ExistingOrganizerKeyIdentity, type OrganizerKeyEvidence,
  type OrganizerKeyIdentity, type OrganizerKeyScope,
} from './organizer-series-key-reuse';
import {
  MANUAL_RULE_YEAR_CHANGE_REASON,
  MANUAL_RULE_YEAR_RESTORE_REASON,
  LOTTERY_MANAGER_2026_REFERENCE,
  buildNumberAttributeRows,
  buildNumberAttributeSnapshot,
  buildManualRuleYearSnapshot,
  canonicalGameplayName,
  hasCompleteVerifiedAttribute,
  isVerifiedRule,
  numbersForVerifiedAttribute,
  resolveOrganizerAnnualIdentity,
  resolveFixedAttribute,
  verifiedOrganizerRuleCategories,
  RULE_LIBRARY_CATEGORIES,
  isOrganizerRuleYear,
  parseManualRuleYearSnapshot,
  validateManualRuleYearSelection,
  type NumberAttributeRow,
  type NumberAttributeSnapshot,
  type RuleCatalogEntry,
  type RuleEvaluationContext,
} from './article-organizer-rule-library';
import {
  recognizeOrganizerRuleDirection,
  recognizeOrganizerRuleEvidence,
  recognizeOrganizerRuleShape,
  resolveOrganizerSizeParityValues,
  resolveOrganizerRuleShape,
} from './article-organizer-rule-recognition';

const NUMBERS = Array.from({ length: 49 }, (_, index) => index + 1);
const CHINESE_DIGITS = '零一二三四五六七八九';
// Bump this whenever the materialized organizer contract changes. A manual
// run after an upgrade must rebuild the affected result instead of returning
// the previous run as an unchanged no-op.
const ORGANIZER_ALGORITHM_VERSION = 'organizer-v9-ordered-window';
const ORGANIZER_FREQUENCY_VERSION = ORGANIZER_ALGORITHM_VERSION + ':current-frequency';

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
  /** Optional source-confirmed identity. Archive dates do not establish a year. */
  issueKey?: string;
  issueEpoch?: number;
  issueYear?: number;
  sourceKey?: string;
  issueEffectiveDate?: string;
  issueIdentityConflict?: boolean;
  /** Whether the committed ingestion task is bound to the current control epoch. */
  currentIssueVerified?: boolean;
  /** The committed content was collected and last updated before the verified draw. */
  historicalPredictionProven?: boolean;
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
  pending?: boolean;
  error?: string;
  changeSummary?: Record<string, number>;
  rowsRead?: number;
  rowsWritten?: number;
  queryCount?: number;
  durationMs?: number;
  queryDiagnostics?: Array<{ query: string; rowsRead: number; rowsWritten: number }>;
}

export type OrganizerCollectionStatus = 'queued' | 'running' | 'partial' | 'failed' | 'completed' | 'succeeded' | 'no_update' | 'cancelled' | 'retry_wait' | 'unknown';

export interface OrganizerData {
  currentIssue: number | undefined;
  ruleStatisticsPending?: boolean;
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
  numberAttributeProvenance?: NumberAttributeSnapshot['provenance'];
  ruleSources?: Array<{ key: string; name: string }>;
  ruleYearControl?: OrganizerRuleYearControl;
  fiveElementsYear?: number;
  currentPredictions: Array<Record<string, unknown>>;
  fullTenArchive?: import('./article-organizer-full-ten').FullTenArchivePage;
  tenPlusArchive?: TenPlusArchivePage;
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
    issueNo?: string;
    issueKey?: string;
    number?: string;
    seriesId?: string;
    ruleId?: string;
    ruleScope?: string;
    ruleType?: string;
    pattern?: string;
    replacement?: string;
    gameplay?: string;
    recognitionStatus?: string;
    verificationStatus?: string;
    ruleYear?: string;
    ruleSource?: string;
    catalogId?: string;
    archiveDate?: string;
    verificationFilter?: string;
    directionFilter?: string;
    resultFilter?: string;
  };
  availableColumns?: Array<{ id: number; name: string }>;
  automaticEnabled: boolean;
  scopeStats: OrganizerScopeStats;
  pagination?: OrganizerPage;
  evidence?: Array<Record<string, unknown>>;
  readCache?: { stale: boolean; updatedAt: string };
  message?: string;
}

export interface OrganizerRuleYearHistoryEntry {
  id: number;
  version: string;
  year: number;
  effectiveIssue: number;
  effectiveIssueYear?: number;
  changedBy: string;
  changedAt: string;
  changeReason: string;
}

export interface OrganizerRuleYearControl {
  currentYear: number;
  effectiveIssue?: number;
  effectiveIssueYear?: number;
  explicit: boolean;
  version: string;
  selectedAt?: string;
  selectedBy?: string;
  candidates: number[];
  history: OrganizerRuleYearHistoryEntry[];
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

/** Internal archive states are metadata, never source evidence. */
function isInternalOrganizerStateText(value: string): boolean {
  const normalized = clean(value).replace(/[：:]/gu, '');
  return /^(?:待识别|待核|待核验|未识别|pending_review|unverified|unknown|conflict)$/iu.test(normalized);
}

/**
 * Arithmetic attributes are stored as canonical values (for example `7`),
 * while source text commonly pads them (`07合`).  Keep the source token for
 * display, but compare the numeric part in its canonical form.
 */
function normalizeNumericAttributeToken(token: string, suffix: '头' | '尾' | '合'): string | undefined {
  const match = clean(token).match(new RegExp(`^0*(\\d{1,2})${suffix}$`, 'u'));
  if (!match) return undefined;
  const number = Number(match[1]);
  return Number.isSafeInteger(number) ? String(number) : undefined;
}

function normalizeFixedAttributeValue(value: string | undefined): string {
  if (value === undefined) return '';
  const trimmed = clean(value);
  return /^0*\d+$/u.test(trimmed) ? String(Number(trimmed)) : trimmed;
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
  const resolved = resolveOrganizerAnnualIdentity({ issueNo, issueYear, issueEpoch, issueKey: explicitKey });
  const year = resolved.status === 'resolved' ? resolved.issueYear : undefined;
  const epoch = Number.isSafeInteger(issueEpoch) && Number(issueEpoch) >= 0 ? Number(issueEpoch) : undefined;
  const issueKey = resolved.status === 'resolved' ? resolved.issueKey : explicitKey?.trim() || (epoch !== undefined ? `epoch-${epoch}-${issueNo}` : String(issueNo));
  const order = year !== undefined ? year * 10000 + issueNo : epoch !== undefined ? epoch * 10000 + issueNo : issueNo;
  return { issueNo, issueKey, issueEpoch: epoch, issueYear: year, order };
}

function articleIssueIdentity(article: OrganizerArticle, issueNo: number, explicitKey?: string, issueYear?: number): OrganizerIssueIdentity {
  const own = issueNo === article.issueNo;
  const year = issueYear ?? (own ? article.issueYear : undefined);
  return issueIdentity(issueNo, year, own ? article.issueEpoch : undefined, own ? article.issueKey || explicitKey : explicitKey);
}

/** Only an explicit source header tying a year to this issue establishes it.
 * Conflicting headers remain unknown. Archive and collection dates are ignored.
 */
function sourceArticleIssueYears(title: string, body: string, issueNo: number): Set<number> {
  const years = new Set<number>();
  const titleMatches = title.matchAll(/(20\d{2})\s*年\s*(?:第\s*)?(\d{1,4})\s*期/gu);
  for (const match of titleMatches) if (Number(match[2]) === issueNo) years.add(Number(match[1]));
  for (const line of body.split(/\r?\n/u)) {
    if (/^\s*(?:上一篇|下一篇|上篇|下篇)\s*[：:]/u.test(line)) break;
    const match = line.trim().match(/^(20\d{2})\s*年\s*(?:第\s*)?(\d{1,4})\s*期/u);
    if (match && Number(match[2]) === issueNo) years.add(Number(match[1]));
  }
  return years;
}

export function sourceArticleIssueYear(title: string, body: string, issueNo: number): number | undefined {
  const years = sourceArticleIssueYears(title, body, issueNo);
  return years.size === 1 ? [...years][0] : undefined;
}

function getIssueBlocks(article: OrganizerArticle): BodyBlock[] {
  const blocks: BodyBlock[] = [];
  let current: BodyBlock | undefined;
  const lines = article.bodyText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (const line of lines) {
    if (/^(上一篇|下一篇|上篇|下篇)\s*[：:]/u.test(line)) break;
    // A duplicated page title is navigation metadata, not a second evidence
    // block.  Compare normalized text too because sources often vary only in
    // full-width punctuation or spacing between the title and body copy.
    if (line === article.title.trim() || clean(line) === clean(article.title)) continue;
    const match = line.match(/^(?:(20\d{2})\s*年)?(?:第\s*)?(\d{1,4})\s*期/u);
    if (match) {
      const parsedIssue = Number(match[2]);
      const statedYear = match[1] ? Number(match[1]) : undefined;
      const ownConflict = parsedIssue === article.issueNo && (article.issueIdentityConflict ||
        (statedYear != null && article.issueYear != null && statedYear !== article.issueYear));
      current = { ...(ownConflict ? issueIdentity(parsedIssue) : articleIssueIdentity(article, parsedIssue, undefined, statedYear)), label: line, lines: [] };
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
  if (/[?？]/u.test(pick) || isInternalOrganizerStateText(label) || isInternalOrganizerStateText(pick)) return [];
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
      if (isInternalOrganizerStateText(label) || isInternalOrganizerStateText(bracket[1])) continue;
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
    if (!pickText || isInternalOrganizerStateText(colon[1]) || isInternalOrganizerStateText(pickText)
      || /^(?:说明|說明|解释|解釋|拼音|出处|出處|示例|示範)/u.test(colon[1])) continue;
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

/** Arithmetic helpers are safe to compute, but their rules must be enabled for
 * the source and issue before a prediction can use them. */
function unverifiedFixedRule(gameplay: string, pick: string, rows: readonly NumberAttributeRow[]): string | undefined {
  const required = ['单双', '头数', '尾数', '合数', '合数单双'].includes(gameplay) ? [gameplay]
    : gameplay === '大小单双' ? ['单双'] : [];
  if (['头数', '尾数'].includes(gameplay) && /[单双]/u.test(pick)) required.push('单双');
  for (const category of required) {
    if (hasCompleteVerifiedAttribute(rows, category)) continue;
    return rows.some(row => row.statuses[category] === 'disabled')
      ? `${category}规则已停用` : `${category}规则未完整核验`;
  }
  return undefined;
}

export function classifyOrganizerPrediction(pickText: string, label: string, title: string, rules: ReadonlyArray<OrganizerRule> = [], numberAttributes: readonly NumberAttributeRow[] = []): ClassifiedPrediction {
  // The segment label owns its direction and gameplay. A composite article
  // title must never turn a positive segment into an exclusion.
  // Apply only enabled + verified aliases before this gate.  A source-defined
  // label may be opaque to the built-in keyword detector; filtering it first
  // would make the configured alias rule unreachable.
  const verifiedAliasRules = rules.filter((item: OrganizerRule) => item.ruleType === 'gameplay_alias' && isVerifiedRule(item));
  const applyVerifiedAliases = (value: string): string => verifiedAliasRules.reduce((current, rule) => {
    if (!rule.pattern) return current;
    try { return current.replace(new RegExp(rule.pattern, 'giu'), rule.replacement); }
    catch { return current; }
  }, value);
  const reviewed = reviewOrganizerDirectionLabel(label, pickText, title);
  if (reviewed?.directionOnly) return {
    gameplay: '待识别', subPlay: reviewed.label, direction: reviewed.direction,
    numbers: [], reason: '方向已确认；组合玩法转换待核验',
  };
  const effectiveLabel = applyVerifiedAliases(reviewed?.label ?? label);
  const localDirection = recognizeOrganizerRuleDirection(effectiveLabel);
  const localLabel = predictionLabelLikely(effectiveLabel)
    || /正选|推荐/u.test(effectiveLabel)
    || localDirection !== '正选';
  const fallbackTitle = /[\/／|｜]/u.test(title) ? '' : title;
  const effectiveTitle = applyVerifiedAliases(fallbackTitle);
  const sourceText = flat(localLabel ? effectiveLabel : effectiveTitle);
  const text = sourceText;
  const sharedLabel = clean(localLabel ? effectiveLabel : effectiveTitle);
  const rawValue = clean(pickText);
  const tokens = rawValue.split(/[，,、/+\/]+/).map((item) => item.trim()).filter(Boolean);
  const value = rawValue.replace(/[，,、.·\-\/+]/g, '');
  const excluded = localDirection === '排除' || /杀|不出|绝灭|禁|剔除|排除|干掉|只砍/u.test(text);
  let direction: OrganizerDirection = recognizeOrganizerRuleDirection(text) === '不中'
    ? '不中' : excluded ? '排除' : '正选';
  const verifiedCategories = verifiedOrganizerRuleCategories(numberAttributes);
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
    const sizedTokens = tokens.filter((token) => /^[大小][单双]$/u.test(token));
    const sized = sizedTokens.length ? resolveOrganizerSizeParityValues(sizedTokens, numberAttributes) : undefined;
    if (sized && sized.status !== 'resolved') reason = sized.reason ?? '号码大小边界未核验';
    else {
      const selected = new Set(sized?.numbers ?? []);
      for (const number of NUMBERS) {
        if (tokens.includes(resolveFixedAttribute('单双', number) ?? '')) selected.add(number);
      }
      numbers = [...selected].sort((a, b) => a - b);
    }
  } else if (tokens.length > 0 && tokens.every((token) => /^[红蓝绿]波$/u.test(token))) {
    gameplay = '波色'; subPlay = tokens.join('/');
    const selected = tokens.flatMap((token) => numbersForVerifiedAttribute(numberAttributes, '波色', token) ?? []);
    if (!selected.length) reason = '波色规则未核验'; else numbers = [...new Set(selected)].sort((a, b) => a - b);
  } else if (tokens.length > 0 && tokens.every((token) => normalizeNumericAttributeToken(token, '头') !== undefined)) {
    gameplay = '头数'; subPlay = tokens.join('/');
    const heads = new Set(tokens.map((token) => normalizeNumericAttributeToken(token, '头')));
    numbers = NUMBERS.filter((number) => heads.has(normalizeFixedAttributeValue(resolveFixedAttribute('头数', number))));
  } else if (tokens.length > 0 && /头数|头/u.test(text)
    && tokens.every((token) => /^0?[0-4]$/u.test(token))) {
    // Keep a unit-bearing label authoritative when the source omits "头"
    // from each value (e.g. "头数：3、4").
    gameplay = '头数'; subPlay = '头数';
    const heads = new Set(tokens.map((token) => String(Number(token))));
    numbers = NUMBERS.filter((number) => heads.has(normalizeFixedAttributeValue(resolveFixedAttribute('头数', number))));
  } else if (tokens.length > 0 && /尾数|特尾|平尾|尾/u.test(text)
    && tokens.every((token) => /^0?\d$/u.test(token))) {
    // Likewise, "尾数：3、8" means the two tail attributes, not exact
    // numbers 03 and 08.  The shared resolver will still require the
    // complete enabled fixed-rule table before materializing the result.
    gameplay = '尾数'; subPlay = '尾数';
    const tails = new Set(tokens.map((token) => String(Number(token))));
    numbers = NUMBERS.filter((number) => tails.has(normalizeFixedAttributeValue(resolveFixedAttribute('尾数', number))));
  } else if (tokens.length > 0 && tokens.every((token) => /^\d{1,2}(?:至|-|~|—)\d{1,2}段$/u.test(token) || /^\d段$/u.test(token))) {
    gameplay = '号码段'; subPlay = tokens.join('/'); reason = '号码段映射规则未核验';
  } else if (tokens.length > 0 && tokens.every((token) => /^[金木水火土]$/u.test(token))) {
    gameplay = '五行'; subPlay = tokens.join('/'); reason = '年度五行映射规则未核验';
  } else if (tokens.length > 0 && tokens.every((token) => normalizeNumericAttributeToken(token, '合') !== undefined)) {
    gameplay = '合数';
    // Keep `07合`/`01合` in subPlay for the source-facing display while
    // matching against the canonical arithmetic value (`7`/`1`).
    subPlay = tokens.join('/');
    const targets = new Set(tokens.map((token) => normalizeNumericAttributeToken(token, '合')));
    numbers = NUMBERS.filter((number) => targets.has(normalizeFixedAttributeValue(resolveFixedAttribute('合数', number))));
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
      const target = String(Number(match[1]));
      numbers = NUMBERS.filter((number) => normalizeFixedAttributeValue(resolveFixedAttribute(attribute, number)) === target
        && resolveFixedAttribute('单双', number) === match[3]);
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
    const resolution = resolveOrganizerSizeParityValues([value + '单', value + '双'], numberAttributes);
    numbers = resolution.numbers;
    if (resolution.status !== 'resolved') reason = resolution.reason ?? '号码大小边界未核验';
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
  const sharedShape = recognizeOrganizerRuleShape(sharedLabel, rawValue, '', verifiedCategories);
  if (sharedShape.evidenceUncertain) {
    return { ...legacyClassification, direction: sharedShape.direction, numbers: [],
      reason: sharedShape.reason ?? '预测证据尚未确认' };
  }
  const fixedReason = unverifiedFixedRule(legacyClassification.gameplay === '待识别'
    ? sharedShape.gameplay : legacyClassification.gameplay, rawValue, numberAttributes);
  if (fixedReason) return legacyClassification.gameplay === '待识别'
    ? { gameplay: canonicalGameplayName(sharedShape.gameplay), subPlay: sharedShape.subPlay,
        direction: sharedShape.direction, numbers: [], reason: fixedReason }
    : { ...legacyClassification, numbers: [], reason: fixedReason };

  // These mappings need a complete, scoped table. Never let the legacy
  // classifier's partial or hard-coded interpretation override a pending rule.
  const labelShape = recognizeOrganizerRuleShape(effectiveLabel, rawValue, '', verifiedCategories);
  const scopedCategories = ['五行', '前后肖', '号码段', '生肖号码组合'];
  const scopedGameplay = scopedCategories.includes(labelShape.gameplay) ? labelShape.gameplay
    : scopedCategories.includes(legacyClassification.gameplay) ? legacyClassification.gameplay : undefined;
  if (scopedGameplay && isOtherIdentifiedGameplay(scopedGameplay)) {
    return { ...legacyClassification, gameplay: scopedGameplay,
      subPlay: legacyClassification.gameplay === scopedGameplay ? legacyClassification.subPlay : labelShape.subPlay,
      numbers: [], reason: '其他已识别玩法，号码转换待确认' };
  }
  if (scopedGameplay) {
    const group = rawValue.match(/^(前肖|后肖)/u)?.[1] ?? effectiveLabel.match(/前肖|后肖/u)?.[0];
    const value = scopedGameplay === '前后肖' && group
      ? rawValue.replace(/^(?:前肖|后肖)[+，,、/\s]*/u, '') || group : rawValue;
    const shape = recognizeOrganizerRuleShape(scopedGameplay === '前后肖' ? group ?? '前后肖' : scopedGameplay, value, '', verifiedCategories);
    const resolution = resolveOrganizerRuleShape(shape, numberAttributes);
    return { ...legacyClassification, gameplay: scopedGameplay,
      subPlay: legacyClassification.gameplay === scopedGameplay ? legacyClassification.subPlay : group ?? shape.subPlay,
      numbers: resolution.status === 'resolved' ? resolution.numbers : [],
      reason: resolution.status === 'resolved' ? undefined : resolution.reason ?? reason ?? '规则映射尚未核验' };
  }

  // Preserve legacy series names, but require the shared resolver to confirm
  // the evidence before materializing any numbers.
  if (sharedShape.gameplay === '待识别') return legacyClassification;
  const sharedGameplay = canonicalGameplayName(sharedShape.gameplay);
  const sharedResolution = resolveOrganizerRuleShape(sharedShape, numberAttributes);

  if (legacyClassification.gameplay !== '待识别') {
    if (sharedResolution.status !== 'resolved') {
      return { ...legacyClassification, numbers: [], reason: sharedResolution.reason ?? sharedShape.reason ?? '规则映射尚未核验' };
    }
    if (sharedGameplay !== legacyClassification.gameplay) {
      return { ...legacyClassification, numbers: [], reason: '玩法识别结果冲突，需人工核验' };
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
  drawTime?: string;
  drawSource?: string;
  /** Set only for a source-verified, year-scoped draw. */
  sourceVerified?: boolean;
}

type OrganizerDrawValue = number[] | OrganizerDrawResult;

function normalizeDrawValues(values: unknown[]): number[] {
  return [...new Set(values.map(Number).filter((number) => Number.isInteger(number) && number >= 1 && number <= 49))].sort((a, b) => a - b);
}

function parseDrawResult(value: unknown, drawDate?: string, drawTime?: string, drawSource?: string): OrganizerDrawResult | undefined {
  const parsed = parseDrawNumbersJson(value);
  if (parsed.status !== 'confirmed' || !parsed.frontSix || parsed.specialNumber === undefined) return undefined;
  return {
    regularNumbers: [...parsed.frontSix],
    specialNumber: parsed.specialNumber,
    allNumbers: [...parsed.orderedNumbers],
    positioned: true,
    sourceVerified: true,
    drawDate,
    drawTime,
    drawSource,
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

// Input checkpoints use the title and author key, before gameplay and an
// optional independently proved segment are appended.
function organizerCheckpointKey(seriesKey: string): string {
  const base = stableSeriesBaseKey(seriesKey);
  const segment = base.lastIndexOf('|label:');
  return segment < 0 ? base : base.slice(0, segment);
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

function organizerZonedTime(value?: string): number | undefined {
  const parts = value && /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-](\d{2}):(\d{2}))$/u.exec(value);
  if (!parts) return undefined;
  const date = new Date(`${parts[1]}T00:00:00Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== parts[1]
    || Number(parts[2]) > 23 || Number(parts[3]) > 59 || Number(parts[4]) > 59
    || (parts[5] !== 'Z' && (Number(parts[6]) > 14 || Number(parts[7]) > 59 || (Number(parts[6]) === 14 && Number(parts[7]) !== 0)))) return undefined;
  const time = Date.parse(value!);
  return Number.isFinite(time) ? time : undefined;
}

function verifyRecord(record: OrganizerIssueRecord, drawValue: OrganizerDrawValue | undefined, gameplay?: string, direction: OrganizerDirection = '正选', article?: OrganizerArticle): OrganizerIssueRecord {
  if (record.mark === 'prediction' || record.mark === 'missing') return record;
  if (record.mark === 'conflict') return { ...record, verificationStatus: 'conflict' };
  if (record.mark !== 'observed') return { ...record, verificationStatus: 'unverified', verifiedHitCount: undefined };
  if (direction === '待核') return { ...record, verificationStatus: 'unverified' };
  const rule = resolveReverificationPlay({ gameplay: gameplay ?? '', subPlay: '', sourceLabel: record.sourceLabel, direction });
  if (!rule || !drawValue || Array.isArray(drawValue) || !drawValue.positioned || drawValue.sourceVerified !== true)
    return { ...record, verificationStatus: 'unverified', verifiedHitCount: undefined };
  // Match draw-reverification's trusted source and zoned timestamp checks.
  // Without an exact reliable time, do not certify this record as pre-draw.
  const date = drawValue.drawDate;
  const cutoff = organizerZonedTime(drawValue.drawTime);
  const trusted = record.issueYear != null && (drawValue.drawSource === 'https://macaumarksix.com/api/macaujc2.com'
    || drawValue.drawSource === `https://history.macaumarksix.com/history/macaujc2/y/${record.issueYear}`);
  if (!trusted || !date || !date.startsWith(`${record.issueYear}-`) || cutoff === undefined
    || new Date(cutoff + 8 * 3_600_000).toISOString().slice(0, 10) !== date)
    return { ...record, verificationStatus: 'unverified', verifiedHitCount: undefined };
  const before = (value?: string) => { const time = organizerZonedTime(value); return time !== undefined && time < cutoff; };
  if (!before(article?.collectedAt) || !before(article?.updatedAt)) return { ...record, verificationStatus: 'unverified', verifiedHitCount: undefined };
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

export interface OrganizerRuleContext {
  entries?: readonly RuleCatalogEntry[];
  /** Catalog metadata is authoritative even when the catalog is empty. */
  fixedCatalog?: readonly RuleCatalogEntry[];
  windowPredecessor?: WindowControlPredecessor;
  /** Required when passing legacy prebuilt attributes to the organizer. */
  attributeYear?: number;
  /** Materialized segment keys provide identity when a later article has one label. */
  knownSeriesKeys?: readonly string[];
  historicalCatchUp?: boolean;
}

function completeOrganizerAttributes(rows: readonly NumberAttributeRow[]): NumberAttributeRow[] {
  const categories = ['生肖', '家禽野兽', '波色', '大小', '半波', '半半波', '波色大小', '大小单双', '五行'];
  const incomplete = categories.filter((category) => !hasCompleteVerifiedAttribute(rows, category));
  return rows.map((row) => ({ ...row, values: { ...row.values },
    statuses: { ...row.statuses, ...Object.fromEntries(incomplete.map((category) => [category, 'pending_review' as const])) } }));
}

export function organizeArticleRecords(articles: ReadonlyArray<OrganizerArticle>, currentIssue: number, rules: ReadonlyArray<OrganizerRule> = [], draws: ReadonlyMap<number | string, OrganizerDrawValue> = new Map(), collectionStatuses: ReadonlyMap<string, OrganizerCollectionStatus> = new Map(), numberAttributes: readonly NumberAttributeRow[] = [], ruleContext: OrganizerRuleContext = {}): OrganizerSeriesResult[] {
  if (!Number.isSafeInteger(currentIssue) || currentIssue <= 0) throw new Error('current_issue_unavailable');
  const deduped = new Map<number, OrganizerArticle>();
  for (const article of articles) {
    if (article.issueNo <= 0 || !article.bodyText.trim()) continue;
    if (article.issueNo > currentIssue && !article.issueYear && !article.issueEpoch) continue;
    deduped.set(article.id, article);
  }
  const candidates: ClassifiedArticlePrediction[] = [];
  const attributeCache = new Map<string, NumberAttributeRow[]>();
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
      // Do not leak the article title as a prediction/source label.  The title
      // may still be used as an auxiliary gameplay hint by the classifier when
      // a real body label is present, but it is never evidence by itself.
      : [{ ...articleIssueIdentity(article, currentIssue), pickText: '', label: '', mark: 'unverified' }];
    for (const prediction of predictions) {
      const identity = articleIssueIdentity(article, prediction.issueNo, prediction.issueKey, prediction.issueYear);
      const year = identity.issueYear;
      const draw = year == null ? undefined : draws.get(`${year}-${identity.issueNo}`);
      const date = (identity.issueNo === article.issueNo && year === article.issueYear ? article.issueEffectiveDate : undefined)
        ?? (draw && !Array.isArray(draw) ? draw.drawDate : undefined);
      const context: RuleEvaluationContext = { issueNo: identity.issueNo, sourceKey: article.sourceKey, effectiveDate: date };
      const cacheKey = JSON.stringify([year ?? null, context]);
      let attributes = attributeCache.get(cacheKey);
      if (!attributes) {
        const rows = ruleContext.entries !== undefined || ruleContext.fixedCatalog !== undefined
          ? buildNumberAttributeRows(ruleContext.entries ?? [], year, { ...context, fixedCatalog: ruleContext.fixedCatalog ?? [] })
          : year != null && ruleContext.attributeYear === year ? numberAttributes : [];
        attributes = completeOrganizerAttributes(rows);
        attributeCache.set(cacheKey, attributes);
      }
      const classification: ClassifiedPrediction = prediction.conflictReason
        ? { gameplay: '待识别', subPlay: '待识别', direction: '待核', numbers: [], reason: prediction.conflictReason }
        : classifyOrganizerPrediction(prediction.pickText, prediction.label, normalizedTitle, rules, attributes);
      candidates.push({ ...identity, article, prediction, classification, seriesKey: segmentSeriesKey(article, normalizedTitle, classification, prediction), articleIds: [article.id] });

    }
  }
  // A later issue may publish only one of the independently paired labels.
  // Reuse its proved segment identity rather than creating an unsegmented series.
  const knownKeys = new Set([...(ruleContext.knownSeriesKeys ?? []), ...candidates.map((c) => c.seriesKey)]);
  for (const candidate of candidates) {
    if (candidate.prediction.explicitSegment || candidate.prediction.conflictReason
      || /[\/／|｜]/u.test(candidate.prediction.label) || !predictionLabelLikely(candidate.prediction.label)) continue;
    const base = stableGroupKey(candidate.article, normalizeOrganizerTitle(candidate.article.title, rules));
    const label = predictionSegmentLabel(candidate.prediction.label);
    const segmented = `${base}|label:${label}|${flat(canonicalGameplayName(candidate.classification.gameplay))}|${candidate.classification.direction}`;
    if (label && knownKeys.has(segmented)) candidate.seriesKey = segmented;
  }
  const groups = new Map<string, ClassifiedArticlePrediction[]>();
  for (const candidate of candidates) groups.set(candidate.seriesKey, [...(groups.get(candidate.seriesKey) ?? []), candidate]);
  const output: OrganizerSeriesResult[] = [];
  for (const [seriesKey, group] of groups) {
    const matchingCurrent = group.filter((candidate) => candidate.issueNo === currentIssue && candidate.article.issueNo === currentIssue
      && (candidate.article.issueYear == null || candidate.article.issueYear === candidate.issueYear));
    const boundCurrent = matchingCurrent.filter((candidate) => candidate.article.currentIssueVerified === true);
    const boundKeys = new Set(boundCurrent.map((candidate) => candidate.issueKey));
    const currentCandidates = boundCurrent.length ? matchingCurrent.filter((candidate) => boundKeys.has(candidate.issueKey)) : matchingCurrent;
    const currentKeys = new Set(currentCandidates.map((candidate) => candidate.issueKey));
    const currentConflict = currentKeys.size > 1 || currentCandidates.some((candidate) => candidate.article.issueIdentityConflict);
    const currentUnbound = currentCandidates.some((candidate) => candidate.issueYear != null && candidate.article.currentIssueVerified === false);
    const currentAmbiguous = currentConflict || currentUnbound;
    const current = [...currentCandidates].sort((a, b) => b.article.id - a.article.id)[0]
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
    const hasCurrent = currentCandidates.length > 0;

    const byIssue = new Map<string, ClassifiedArticlePrediction>();
    const knownIssues = new Map<string, OrganizerIssueIdentity>();
    for (const candidate of [...group].sort((a, b) => a.order - b.order || a.article.id - b.article.id)) {
      // An unscoped legacy key cannot be placed in an annual window.
      // Preserve unscoped historical blocks from the same source article for
      // review without assigning them the current year. They cannot make a
      // window ready until their annual identity is independently established.
      if (current.issueYear != null && candidate.issueYear == null
        && (candidate.article.id !== current.article.id || candidate.issueNo >= currentIssue || candidate.issueNo < currentIssue - 9)) continue;
      if (current.issueYear == null && candidate.issueYear != null) continue;
      if (current.issueYear == null && (current.issueEpoch == null) !== (candidate.issueEpoch == null)) continue;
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
    const currentIdentity = current;
    const verifiedDraws: VerifiedWindowDraw[] = [];
    for (const [key, draw] of draws) {
      const match = typeof key === 'string' ? key.match(/^(\d{4})-([1-9]\d*)$/u) : null;
      if (match && !Array.isArray(draw) && draw.sourceVerified === true && draw.drawDate)
        verifiedDraws.push({ issueYear: Number(match[1]), issueNo: Number(match[2]), drawDate: draw.drawDate });
    }
    const windowPlan = planOrganizerIssueWindow(
      !hasExplicitEpoch && !hasCurrent ? issueIdentity(currentIssue) : currentIdentity,
      sortedKnown, verifiedDraws, ruleContext.windowPredecessor);
    const window = windowPlan.issues;
    const records: OrganizerIssueRecord[] = [];
    for (const issue of [...window].sort((a, b) => b.order - a.order)) {
      if (!hasCurrent && issue.issueNo === currentIssue && !hasExplicitEpoch) continue;
      const candidate = byIssue.get(issue.issueKey);
      const isCurrent = hasCurrent && !currentAmbiguous && (issue.issueKey === currentIdentity.issueKey || (!hasExplicitEpoch && issue.issueNo === currentIssue));
      if (candidate) {
        // A question mark after “开” means the result was pending, and can
        // still accompany an explicit pick. The pick itself must be present.
        const predictionAllowed = !ruleContext.historicalCatchUp || (candidate.article.currentIssueVerified === true
          && candidate.article.historicalPredictionProven === true && candidate.prediction.mark !== 'conflict'
          && Boolean(candidate.prediction.pickText.trim()) && !/[?？]/u.test(candidate.prediction.pickText));
        const mark = candidate.prediction.mark === 'conflict' ? 'conflict' : isCurrent && predictionAllowed ? 'prediction'
          : (currentAmbiguous || !predictionAllowed) && issue.issueNo === currentIssue ? 'unverified' : candidate.prediction.mark;

        const verificationStatus = isCurrent && predictionAllowed ? 'not_applicable' : 'unverified';
        const draw = issue.issueYear === undefined ? undefined
          : draws.get(`${issue.issueYear}-${issue.issueNo}`) ?? draws.get(issue.issueKey);
        const record: OrganizerIssueRecord = { issueNo: issue.issueNo, issueKey: issue.issueKey, issueEpoch: issue.issueEpoch, issueYear: issue.issueYear, articleId: candidate.article.id, mark, pickText: candidate.prediction.pickText, numbers: candidate.classification.numbers, sourceLabel: candidate.prediction.label, verificationStatus, evidenceArticleIds: candidate.articleIds };
        records.push(verifyRecord(record, candidate.classification.reason || currentAmbiguous || (!predictionAllowed && issue.issueNo === currentIssue) ? undefined : draw,
          candidate.classification.gameplay, candidate.classification.direction, candidate.article));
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
    // The per-series cache describes this issue's prediction only. Historical
    // records serve the ten-issue window and must never add number contributions.
    const currentNumbers = new Set(records.filter((record) => record.mark === 'prediction'
      && record.issueNo === currentIssue && record.issueKey === currentIdentity.issueKey).flatMap((record) => record.numbers));
    const frequency = NUMBERS.map((number) => ({ number, count: Number(currentNumbers.has(number)) }))
      .sort((a, b) => b.count - a.count || a.number - b.number);
    const orderedWindow = [...window].sort((a, b) => b.order - a.order);
    const uncertainBoundary = windowPlan.uncertainBoundary || (hasExplicitEpoch && current.issueYear == null && orderedWindow.some((item, index) => {
      const prior = orderedWindow[index + 1];
      return !!prior && (item.issueEpoch == null || prior.issueEpoch == null || item.issueEpoch !== prior.issueEpoch + 1);
    }));
    const reason = currentConflict ? '当前期年度身份冲突，待核验' : currentUnbound ? '当前期年度身份未绑定，待核验'
      : uncertainBoundary ? '年度切换或期号连续性待核验'
      : currentClassification.reason || (records.some((record) => record.mark === 'conflict') ? '同一期文章内容冲突' : undefined);
    const hasCurrentPrediction = records.some((record) => record.issueNo === currentIssue && record.mark === 'prediction');
    const confirmedWindow = !hasExplicitEpoch || window.every((item) => item.issueYear === current.issueYear && item.issueEpoch === current.issueEpoch);
    output.push({ sourceId: current.article.sourceId, columnId: current.article.columnId, columnName: current.article.columnName, seriesKey, rawTitle: current.article.title, normalizedTitle: normalizeOrganizerTitle(current.article.title, rules), gameplay: currentClassification.gameplay, subPlay: currentClassification.subPlay, direction: currentClassification.direction, recognitionStatus: records.some((record) => record.mark === 'conflict') ? 'conflict' : currentClassification.direction === '待核' || (reason && !(isOtherIdentifiedGameplay(currentClassification.gameplay) && reason === '其他已识别玩法，号码转换待确认')) ? 'pending_review' : 'recognized', reason, currentArticleId: currentCandidate.article.id, windowSpan: window.length, realCount, gapCount, ready: confirmedWindow && window.length === 10 && realCount === 10 && hasCurrentPrediction && !reason && records.every((record) => record.numbers.length > 0) && currentClassification.numbers.length > 0, frequency, records });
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
    output.push({ sourceId: current.sourceId, columnId: current.columnId, columnName: current.columnName, seriesKey, rawTitle: current.title, normalizedTitle, gameplay: classification.gameplay, subPlay: classification.subPlay, direction: classification.direction, recognitionStatus: classification.direction === '待核' || (reason && !(isOtherIdentifiedGameplay(classification.gameplay) && reason === '其他已识别玩法，号码转换待确认')) ? 'pending_review' : 'recognized', reason, currentArticleId: current.id, windowSpan, realCount, gapCount, ready: windowSpan === 10 && !reason && classification.numbers.length > 0, frequency, records });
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

/**
 * Read the complete, currently effective recognition context for isolated
 * article-level consumers (for example the ten-plus verifier).  Keeping this
 * behind the organizer module prevents those consumers from silently falling
 * back to empty alias rules or a different annual-attribute source.
 */
export async function readOrganizerVerificationContext(env: Pick<Env, 'DB'>, period?: OrganizerRulePeriod, policy: { requireRecordedPeriod?: boolean } = {}): Promise<{
  rules: OrganizerRule[];
  catalog: RuleCatalogEntry[];
  numberAttributes: NumberAttributeRow[];
  activeYear: number;
  rulePeriod?: RulePeriodSelection;
}> {
  const selection = period ? await readOrganizerRulePeriod(env, period) : undefined;
  // Completed-draw verification must not use a future/manual/default rule
  // selection merely because a recorded draw binding is missing or unknown.
  // Pre-draw/statistics consumers can still use their established fallback.
  if (policy.requireRecordedPeriod && selection?.source !== 'recorded') {
    return { rules: [], catalog: [], numberAttributes: [],
      activeYear: selection?.ruleYear ?? period?.issueYear ?? LOTTERY_MANAGER_2026_REFERENCE.year, rulePeriod: selection };
  }
  const [rules, catalog] = await Promise.all([
    readRules(env),
    readOrganizerRuleCatalog(env, selection?.ruleYear, undefined, false, period),
  ]);
  if (selection?.source === 'unknown') catalog.numberAttributes = buildNumberAttributeRows([], selection.ruleYear, { ...period, fixedCatalog: [] });
  return {
    rules,
    catalog: catalog.catalog,
    numberAttributes: catalog.numberAttributes,
    activeYear: catalog.activeYear,
    rulePeriod: selection,
  };
}

type OrganizerRuleCatalogRead = { catalog: RuleCatalogEntry[]; entries: RuleCatalogEntry[]; numberAttributes: NumberAttributeRow[]; activeYear: number; provenance?: NumberAttributeSnapshot['provenance'] };

const MANUAL_RULE_YEAR_REASONS = [MANUAL_RULE_YEAR_CHANGE_REASON, MANUAL_RULE_YEAR_RESTORE_REASON] as const;

function defaultOrganizerRuleYearControl(): OrganizerRuleYearControl {
  return { currentYear: LOTTERY_MANAGER_2026_REFERENCE.year, explicit: false,
    version: `lotterymanager-${LOTTERY_MANAGER_2026_REFERENCE.year}-reference`,
    candidates: [LOTTERY_MANAGER_2026_REFERENCE.year], history: [] };
}

function parseRuleYearHistoryRow(row: Record<string, unknown>): OrganizerRuleYearHistoryEntry | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(String(row.snapshotJson ?? '')); } catch { return undefined; }
  const snapshot = parseManualRuleYearSnapshot(parsed);
  const id = Number(row.id);
  if (!snapshot || !Number.isSafeInteger(id) || id <= 0) return undefined;
  return { id, version: snapshot.version, year: snapshot.year, effectiveIssue: snapshot.effectiveIssue,
    ...(snapshot.effectiveIssueYear === undefined ? {} : { effectiveIssueYear: snapshot.effectiveIssueYear }),
    changedBy: String(row.changedBy ?? snapshot.selectedBy), changedAt: String(row.changedAt ?? snapshot.selectedAt),
    changeReason: String(row.changeReason ?? MANUAL_RULE_YEAR_CHANGE_REASON) };
}

export async function readOrganizerRuleYearControl(env: Pick<Env, 'DB'>): Promise<OrganizerRuleYearControl> {
  const fallback = defaultOrganizerRuleYearControl();
  try {
    const candidates = await withD1Retry(() => env.DB.prepare(`
      SELECT v.effective_year AS year FROM article_organizer_rule_values v
      JOIN article_organizer_rule_catalog c ON c.id=v.rule_id
      WHERE c.rule_key='builtin.生肖' AND c.rule_kind='annual'
        AND c.verification_status='verified' AND c.is_enabled=1
        AND v.verification_status='verified' AND v.effective_year IS NOT NULL
        AND v.number BETWEEN 1 AND 49
      GROUP BY v.effective_year HAVING COUNT(DISTINCT v.number)=49 ORDER BY v.effective_year`).all<Record<string, unknown>>());
    const years = [...new Set((candidates.results ?? []).map((row) => Number(row.year))
      .filter((year) => isOrganizerRuleYear(year)))].sort((a, b) => a - b);
    if (!years.includes(LOTTERY_MANAGER_2026_REFERENCE.year)) years.unshift(LOTTERY_MANAGER_2026_REFERENCE.year);
    const versions = await withD1Retry(() => env.DB.prepare(`
      SELECT v.id,v.version,v.snapshot_json AS snapshotJson,v.changed_by AS changedBy,v.changed_at AS changedAt,v.change_reason AS changeReason
      FROM article_organizer_rule_versions v JOIN article_organizer_rule_catalog c ON c.id=v.rule_id
      WHERE c.rule_key='builtin.生肖' AND v.change_reason IN (?,?) ORDER BY v.changed_at DESC,v.id DESC`)
      .bind(...MANUAL_RULE_YEAR_REASONS).all<Record<string, unknown>>());
    const history = (versions.results ?? []).map(parseRuleYearHistoryRow)
      .filter((row): row is OrganizerRuleYearHistoryEntry => !!row);
    const latest = history[0];
    if (!latest || !years.includes(latest.year)) return { ...fallback, candidates: years, history };
    return { currentYear: latest.year, effectiveIssue: latest.effectiveIssue, effectiveIssueYear: latest.effectiveIssueYear, explicit: true, version: latest.version,
      selectedAt: latest.changedAt, selectedBy: latest.changedBy, candidates: years, history };
  } catch (error) {
    if (/no such table|no such column/i.test(String(error))) return fallback;
    throw error;
  }
}

function manualRuleYearVersion(): string { return `manual-${crypto.randomUUID()}`; }

async function ruleYearCatalogId(db: Pick<Env, 'DB'>['DB']): Promise<number> {
  const row = await db.prepare("SELECT id FROM article_organizer_rule_catalog WHERE rule_key='builtin.生肖' AND rule_kind='annual' LIMIT 1").first<{ id: number }>();
  const id = Number(row?.id ?? 0);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('生肖年度规则目录不存在。');
  return id;
}

export async function setOrganizerManualRuleYear(env: Pick<Env, 'DB'>, input: { year: number; effectiveIssue: number; effectiveIssueYear?: number; actor: string }): Promise<OrganizerRuleYearControl> {
  const effectiveIssueYear = input.effectiveIssueYear ?? input.year; // Legacy programmatic callers used same-year periods.
  validateManualRuleYearSelection(input.year, input.effectiveIssue, effectiveIssueYear);
  const control = await readOrganizerRuleYearControl(env);
  if (!control.candidates.includes(input.year)) throw new Error('该年度没有完整且已核验的生肖映射，不能切换。');
  const now = nowIso();
  const verification = await readOrganizerRuleCatalog(env, input.year, undefined, false, { issueYear: effectiveIssueYear, issueNo: input.effectiveIssue });
  if (!hasCompleteVerifiedAttribute(verification.numberAttributes, "生肖"))
    throw new Error("所选年度和生效期缺少完整已核验生肖映射，不能切换。");
  const snapshot = buildManualRuleYearSnapshot({ year: input.year, effectiveIssue: input.effectiveIssue, effectiveIssueYear, selectedAt: now,
    selectedBy: input.actor || 'admin', version: manualRuleYearVersion(), source: 'manual' });
  const ruleId = await ruleYearCatalogId(env.DB);
  await mutateOrganizerScopedConfiguration(env.DB, env.DB.prepare(`INSERT INTO article_organizer_rule_versions(rule_id,version,snapshot_json,changed_by,changed_at,change_reason)
    VALUES(?,?,?,?,?,?)`).bind(ruleId, snapshot.version, JSON.stringify(snapshot), snapshot.selectedBy, now, MANUAL_RULE_YEAR_CHANGE_REASON),
  [{ scopeType: 'value', ruleKind: 'annual', categoryKey: '生肖', value: '', effectiveYear: input.year, effectiveIssueFrom: input.effectiveIssue }],
  snapshot.selectedBy, now);
  return readOrganizerRuleYearControl(env);
}

export async function restoreOrganizerManualRuleYear(env: Pick<Env, 'DB'>, historyId: number, actor: string, effective?: { issueYear: number; issueNo: number }): Promise<OrganizerRuleYearControl> {
  if (!Number.isSafeInteger(historyId) || historyId <= 0) throw new Error('年度规则版本编号无效。');
  const row = await env.DB.prepare(`SELECT v.snapshot_json AS snapshotJson FROM article_organizer_rule_versions v
    JOIN article_organizer_rule_catalog c ON c.id=v.rule_id WHERE v.id=? AND c.rule_key='builtin.生肖'
    AND v.change_reason IN (?,?)`).bind(historyId, ...MANUAL_RULE_YEAR_REASONS).first<{ snapshotJson: string }>();
  if (!row) throw new Error('年度规则版本不存在。');
  let value: unknown; try { value = JSON.parse(String(row.snapshotJson)); } catch { throw new Error('年度规则版本内容无效。'); }
  const source = parseManualRuleYearSnapshot(value);
  if (!source) throw new Error('年度规则版本内容无效。');
  const control = await readOrganizerRuleYearControl(env);
  if (!control.candidates.includes(source.year)) throw new Error('该历史版本的年度映射当前未完整核验，不能恢复。');
  const now = nowIso();
  const effectiveIssue = effective?.issueNo ?? source.effectiveIssue;
  const effectiveIssueYear = effective?.issueYear ?? source.effectiveIssueYear;
  if (effectiveIssueYear === undefined) throw new Error("旧配置缺少明确生效开奖年度，请重新选择。");
  validateManualRuleYearSelection(source.year, effectiveIssue, effectiveIssueYear);
  const verification = await readOrganizerRuleCatalog(env, source.year, undefined, false, { issueYear: effectiveIssueYear, issueNo: effectiveIssue });
  if (!hasCompleteVerifiedAttribute(verification.numberAttributes, "生肖"))
    throw new Error("旧配置所选生效期缺少完整已核验生肖映射，不能恢复。");
  const snapshot = buildManualRuleYearSnapshot({ year: source.year, effectiveIssue, effectiveIssueYear, selectedAt: now,
    selectedBy: actor || 'admin', version: manualRuleYearVersion(), source: 'restored' });
  const ruleId = await ruleYearCatalogId(env.DB);
  await mutateOrganizerScopedConfiguration(env.DB, env.DB.prepare(`INSERT INTO article_organizer_rule_versions(rule_id,version,snapshot_json,changed_by,changed_at,change_reason)
    VALUES(?,?,?,?,?,?)`).bind(ruleId, snapshot.version, JSON.stringify(snapshot), snapshot.selectedBy, now, MANUAL_RULE_YEAR_RESTORE_REASON),
  [{ scopeType: 'value', ruleKind: 'annual', categoryKey: '生肖', value: '', effectiveYear: source.year, effectiveIssueFrom: effectiveIssue }],
  snapshot.selectedBy, now);
  return readOrganizerRuleYearControl(env);
}

export interface OrganizerRulePeriod { issueYear: number; issueNo: number; effectiveDate?: string }
type RulePeriodSelection = { ruleYear: number; ruleVersion?: string; source: 'recorded' | 'manual' | 'reference' | 'unknown' };

export function resolveOrganizerRulePeriod(control: OrganizerRuleYearControl, period: OrganizerRulePeriod): RulePeriodSelection {
  const reference = LOTTERY_MANAGER_2026_REFERENCE.year;
  const baseline: RulePeriodSelection = period.issueYear >= reference
    ? { ruleYear: reference, ruleVersion: `lotterymanager-${reference}-reference`, source: 'reference' }
    : { ruleYear: period.issueYear, source: 'unknown' };
  if (!isOrganizerRuleYear(period.issueYear) || !Number.isSafeInteger(period.issueNo) || period.issueNo < 1 || period.issueNo > 9999) return { ruleYear: reference, source: 'unknown' };
  // A legacy configuration without an explicit calendar boundary is not sufficient to infer one.
  const eligible = control.history.map(entry => ({ entry, effectiveYear: entry.effectiveIssueYear }))
    .filter(({ entry, effectiveYear }) => isOrganizerRuleYear(effectiveYear) && control.candidates.includes(entry.year)
      && (effectiveYear! < period.issueYear || (effectiveYear === period.issueYear && entry.effectiveIssue <= period.issueNo)))
    .sort((a, b) => b.effectiveYear! - a.effectiveYear! || b.entry.effectiveIssue - a.entry.effectiveIssue || b.entry.id - a.entry.id);
  const selected = eligible[0]?.entry;
  return selected ? { ruleYear: selected.year, ruleVersion: selected.version, source: 'manual' } : baseline;
}

export function resolveRecordedOrganizerRulePeriod(control: OrganizerRuleYearControl, row: { ruleYear: number; ruleVersion: string }): RulePeriodSelection {
  const known = (row.ruleYear === LOTTERY_MANAGER_2026_REFERENCE.year && row.ruleVersion === `lotterymanager-${LOTTERY_MANAGER_2026_REFERENCE.year}-reference`)
    || control.history.some(v => v.year === row.ruleYear && v.version === row.ruleVersion);
  return { ruleYear: row.ruleYear, ruleVersion: row.ruleVersion, source: known ? 'recorded' : 'unknown' };
}

export async function readOrganizerRulePeriod(env: Pick<Env, 'DB'>, period: OrganizerRulePeriod, control?: OrganizerRuleYearControl): Promise<RulePeriodSelection> {
  const versions = control ?? await readOrganizerRuleYearControl(env);
  try {
    const row = await env.DB.prepare(`SELECT rule_year AS ruleYear,rule_version AS ruleVersion FROM draw_rule_contexts
      WHERE lottery_id=? AND issue_year=? AND issue_no=?`).bind(LOTTERY_ID, period.issueYear, period.issueNo).first<{ ruleYear: number; ruleVersion: string }>();
    if (row) {
      return resolveRecordedOrganizerRulePeriod(versions, row);
    }
  } catch (error) {
    if (!/no such table/i.test(String(error))) throw error;
  }
  return resolveOrganizerRulePeriod(versions, period);
}

async function readCurrentOrganizerRulePeriod(env: Pick<Env, 'DB'>, control: OrganizerRuleYearControl): Promise<RulePeriodSelection> {
  if (control.history.length) {
    try {
      const row = await env.DB.prepare(`SELECT issue_no AS issueNo,latest_draw_issue AS latestDrawIssue,open_time AS openTime, status FROM collection_issue_state WHERE lottery_id=?`)
        .bind(LOTTERY_ID).first<{ issueNo: number; latestDrawIssue: number; openTime: string; status: string }>();
      if (row?.status === 'confirmed' && Number.isSafeInteger(row.issueNo) && Number.isSafeInteger(row.latestDrawIssue)
        && Number.isFinite(Date.parse(row.openTime))) {
        const lastYear = Number(new Date(Date.parse(row.openTime) + 8*3_600_000).toISOString().slice(0, 4));
        // The state names the next issue; an explicit annual reset may follow the previous draw.
        const issueYear = row.issueNo < row.latestDrawIssue ? lastYear + 1 : lastYear;
        return resolveOrganizerRulePeriod(control, { issueYear, issueNo: row.issueNo });
      }
    } catch (error) { if (!/no such table/i.test(String(error))) throw error; }
  }
  if (control.history.some(entry => entry.year !== LOTTERY_MANAGER_2026_REFERENCE.year))
    return { ruleYear: control.currentYear, source: 'unknown' };
  return { ruleYear: LOTTERY_MANAGER_2026_REFERENCE.year, ruleVersion: `lotterymanager-${LOTTERY_MANAGER_2026_REFERENCE.year}-reference`, source: 'reference' };
}

export async function readOrganizerRuleCatalog(env: Pick<Env, 'DB'>, year?: number, sourceKey?: string, includeProvenance = false, evaluation: RuleEvaluationContext = {}): Promise<OrganizerRuleCatalogRead> {
  try {
    const selection = year === undefined ? await readCurrentOrganizerRulePeriod(env, await readOrganizerRuleYearControl(env)) : undefined;
    const activeYear = year ?? selection!.ruleYear;
    const catalogRows = await withD1Retry(() => env.DB.prepare(`SELECT id,rule_key AS ruleKey,category_key AS categoryKey,display_name AS name,rule_kind AS kind,verification_status AS verificationStatus,is_enabled AS isEnabled,version,source_reference AS sourceReference,notes,updated_at AS updatedAt FROM article_organizer_rule_catalog ORDER BY category_key,rule_key`).all<Record<string, unknown>>());
    const valueColumns = await withD1Retry(() => env.DB.prepare('PRAGMA table_info(article_organizer_rule_values)').all<{ name: string }>());
    const sourceColumn = (valueColumns.results ?? []).some((column) => column.name === 'source_key') ? 'v.source_key' : 'NULL';
    const valueRows = await withD1Retry(() => env.DB.prepare(`SELECT v.rule_id AS ruleId,c.rule_key AS catalogRuleKey,c.version AS catalogVersion,c.source_reference AS catalogReference,c.category_key AS categoryKey,c.rule_kind AS kind,c.verification_status AS catalogVerificationStatus,c.is_enabled AS catalogEnabled,v.effective_year AS effectiveYear,v.effective_issue_from AS effectiveIssueFrom,v.effective_issue_to AS effectiveIssueTo,v.effective_date_from AS effectiveDateFrom,v.effective_date_to AS effectiveDateTo,v.number,v.value AS name,v.verification_status AS verificationStatus,v.source_reference AS sourceReference,v.notes,${sourceColumn} AS sourceKey
      FROM article_organizer_rule_values v JOIN article_organizer_rule_catalog c ON c.id=v.rule_id ORDER BY c.category_key,v.effective_year,v.number`).all<Record<string, unknown>>());
    const catalog = (catalogRows.results ?? []).map((row) => ({
      id: Number(row.id), ruleKey: String(row.ruleKey ?? ''), categoryKey: String(row.categoryKey ?? ''), name: String(row.name ?? ''),
      kind: String(row.kind ?? 'source_custom') as RuleCatalogEntry['kind'],
      verificationStatus: String(row.verificationStatus ?? 'pending_review') as RuleCatalogEntry['verificationStatus'],
      isEnabled: Number(row.isEnabled ?? 0) === 1, version: String(row.version ?? 'v1'),
      sourceReference: String(row.sourceReference ?? ''), notes: String(row.notes ?? ''),
    }));
    const values = (valueRows.results ?? []).map((row) => ({
      ruleKey: `${String(row.catalogRuleKey ?? `value.${Number(row.ruleId)}`)}#${String(row.number ?? '')}`, categoryKey: String(row.categoryKey ?? ''), name: String(row.name ?? ''),
      kind: String(row.kind ?? 'source_custom') as RuleCatalogEntry['kind'],
      verificationStatus: String(row.catalogVerificationStatus ?? '') === 'verified' && Number(row.catalogEnabled ?? 0) === 1
        && (!(String(row.kind) === 'source_custom' || ['前后肖', '号码段'].includes(String(row.categoryKey))) || !!String(row.sourceKey ?? '').trim()
          || (['builtin.波色', 'builtin.大小', 'builtin.半波', 'builtin.半半波', 'builtin.波色大小', 'builtin.大小单双'].includes(String(row.catalogRuleKey))
            && row.catalogVersion === 'lotterymanager-2026-v1' && String(row.catalogReference ?? '').startsWith('LotteryManager V6.1 read-only reference:')
            && row.sourceReference === row.catalogReference))
        ? String(row.verificationStatus ?? 'pending_review') as RuleCatalogEntry['verificationStatus'] : 'pending_review',
      isEnabled: Number(row.catalogEnabled ?? 0) === 1, version: String(row.catalogVersion ?? ''), sourceReference: String(row.sourceReference ?? ''), notes: String(row.notes ?? ''),
      effectiveYear: row.effectiveYear == null ? undefined : Number(row.effectiveYear),
      effectiveIssueFrom: row.effectiveIssueFrom == null ? undefined : Number(row.effectiveIssueFrom),
      effectiveIssueTo: row.effectiveIssueTo == null ? undefined : Number(row.effectiveIssueTo),
      effectiveDateFrom: row.effectiveDateFrom == null ? undefined : String(row.effectiveDateFrom),
      effectiveDateTo: row.effectiveDateTo == null ? undefined : String(row.effectiveDateTo),
      sourceKey: row.sourceKey == null ? undefined : String(row.sourceKey),
      number: row.number == null ? undefined : Number(row.number),
    }));
    const context = { ...evaluation, fixedCatalog: catalog, sourceKey };
    // Missing period evidence after a non-reference selection must not activate either annual mapping.
    const effectiveValues = selection?.source === 'unknown' ? values.filter(value => value.kind === 'fixed') : values;
    const snapshot = includeProvenance ? buildNumberAttributeSnapshot(effectiveValues, activeYear, context) : undefined;
    return { catalog, entries: effectiveValues, numberAttributes: snapshot?.rows ?? buildNumberAttributeRows(effectiveValues, activeYear, context),
      activeYear, provenance: snapshot?.provenance };
  } catch (error) {
    // The read model remains compatible with a local database frozen before
    // 0029, while clearly showing all non-arithmetic attributes as pending.
    const schema = await env.DB.prepare("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name IN ('article_organizer_rule_catalog','article_organizer_rule_values')) AS present").first<{ present: number }>();
    if (Number(schema?.present ?? 0) !== 0) throw error;
    const activeYear = year ?? LOTTERY_MANAGER_2026_REFERENCE.year;
    return { catalog: [], entries: [], numberAttributes: buildNumberAttributeRows([], activeYear, { fixedCatalog: [] }), activeYear };
  }
}

type OrganizerArticleSelection = { articleIds?: readonly number[]; seriesKeys?: readonly string[]; recentSeriesKeys?: readonly string[]; issueOnly?: number; minIssue?: number; maxRows?: number };

async function readPendingOrganizerSeriesKeys(env: Pick<Env, 'DB'>): Promise<string[]> {
  const closure = await hasOrganizerClosureView(env.DB);
  const rows = await withD1Retry(() => env.DB.prepare(`SELECT source_id AS sourceId,column_id AS columnId,normalized_title AS normalizedTitle
    FROM article_organizer_series s
    WHERE ${visibleOrganizerSeries('s', closure)} AND (gameplay='待识别' OR recognition_status IN ('pending_review','conflict'))`).all<Record<string, unknown>>());
  return [...new Set((rows.results ?? []).flatMap((row) => {
    const sourceId = Number(row.sourceId);
    const columnId = Number(row.columnId);
    if (!Number.isSafeInteger(sourceId) || !Number.isSafeInteger(columnId)) return [];
    return [`${sourceId}|${columnId}|${flat(String(row.normalizedTitle ?? ''))}`];
  }))];
}

// A historical task must bind the exact committed content, source and column to
// the preceding control epoch. Article dates alone cannot establish that identity.
function historicalOrganizerBindingSql(article: string, column: string, epoch: string, identity: { openTime: string; source: string }): string {
  const payload = "CASE WHEN json_valid(t.payload_json) THEN t.payload_json ELSE '{}' END";
  const source = identity.source.replace(/'/gu, "''");
  const openTime = identity.openTime.replace(/'/gu, "''");
  return `EXISTS (SELECT 1 FROM collector_ingest_ledger l JOIN collection_tasks t ON t.id=l.task_id
    AND t.source_id=l.source_id AND t.column_id=l.column_id
    WHERE l.status='committed' AND l.source_id=${article}.source_id AND l.source_article_id=${article}.source_article_id
      AND l.content_hash=${article}.content_hash AND (${column} IS NULL OR l.column_id=${column})
      AND t.execution_mode='normal' AND t.issue_epoch=${epoch}
      AND json_extract(${payload},'$.currentIssue')=${article}.issue_no
      AND json_extract(${payload},'$.currentIssueResolution.basis')='next-scheduled-after-latest-draw'
      AND json_extract(${payload},'$.currentIssueResolution.targetIssue')=${article}.issue_no
      AND json_extract(${payload},'$.currentIssueResolution.latestDrawIssue')=${article}.issue_no-1
      AND json_extract(${payload},'$.issueEpoch')=t.issue_epoch
      AND (json_extract(${payload},'$.currentIssueResolution.issueEpoch') IS NULL OR json_extract(${payload},'$.currentIssueResolution.issueEpoch')=t.issue_epoch)
      AND json_extract(${payload},'$.currentIssueResolution.source')='${source}'
      AND (substr(json_extract(${payload},'$.currentIssueResolution.openTime'),-1)='Z'
        OR substr(json_extract(${payload},'$.currentIssueResolution.openTime'),-6,1) IN ('+','-'))
      AND julianday(json_extract(${payload},'$.currentIssueResolution.openTime'))=julianday('${openTime}'))`;
}

// The existing article index is selective only after source and column are
// bound. Keep the legacy NULL-column arm separate so neither arm scans the
// complete article table. Final publication additionally checks the full
// relation to catch inconsistent source/column links.
function catchUpScopedArticleIdsSql(predicate: string, join = ''): string {
  const filter = `a.is_deleted=0 AND (a.lottery_id=? OR (a.lottery_id IS NULL AND s.lottery_id=?)) AND (${predicate})`;
  return `SELECT a.id FROM sources s CROSS JOIN source_columns sc
    CROSS JOIN articles a INDEXED BY idx_articles_source_column ${join}
    WHERE sc.source_id=s.id AND a.source_id=s.id AND a.source_column_id=sc.id AND ${filter}
    UNION ALL SELECT a.id FROM sources s CROSS JOIN articles a INDEXED BY idx_articles_source_column ${join}
    WHERE a.source_id=s.id AND a.source_column_id IS NULL AND ${filter}`;
}

async function readArticles(env: Pick<Env, 'DB'>, currentIssue: number, selection: OrganizerArticleSelection = {}, catchUp?: OrganizerCatchUpGuard): Promise<OrganizerArticle[]> {
  const rowLimit = selection.maxRows;
  if (rowLimit !== undefined && (!Number.isSafeInteger(rowLimit) || rowLimit < 1 || rowLimit > 1000)) {
    throw new RangeError('article_organizer_selection_limit');
  }
  const limitSql = rowLimit === undefined ? '' : ` LIMIT ${rowLimit + 1}`;
  // Most rows have source_column_id populated by the ingest ledger migration.
  // Keep that path independent from the legacy fallback: a correlated ledger
  // lookup in the main query causes D1 to rescan the ledger for every article
  // and can exhaust the free-tier row-read budget before整理 starts.
  const articleIds = [...new Set((selection.articleIds ?? []).filter((value) => Number.isSafeInteger(value) && value > 0))];
  const seriesKeys = [...new Set((selection.seriesKeys ?? []).filter((value) => value.length > 0))];
  const recentSeriesKeys = [...new Set((selection.recentSeriesKeys ?? []).filter((value) => value.length > 0))];
  // Selectors form a union. JSON bindings keep the number of D1 reads bounded
  // even when a rollover covers many series. Empty selectors cannot mask others.
  const predicates: string[] = [];
  const params: unknown[] = [];
  const bindList = (values: readonly unknown[]): string => {
    const json = JSON.stringify(values);
    if (new TextEncoder().encode(json).byteLength > 1_000_000) throw new Error('article_organizer_selection_too_large');
    return json;
  };
  const recentIdsSql = `WITH wanted AS (SELECT value AS scope FROM json_each(?)),
      matched AS ${catchUp ? 'MATERIALIZED ' : ''}(
        SELECT w.scope,x.article_id,x.issue_no,x.issue_year FROM wanted w CROSS JOIN article_organizer_inputs x
          WHERE x.series_key=w.scope
      ), anchors AS (
        SELECT scope,CASE WHEN count(DISTINCT CASE WHEN issue_no=? THEN issue_year END)=1
          THEN max(CASE WHEN issue_no=? THEN issue_year END) END AS year FROM matched GROUP BY scope
      ), ranked AS (
        SELECT m.article_id,m.issue_no,DENSE_RANK() OVER (PARTITION BY m.scope ORDER BY m.issue_year DESC,m.issue_no DESC) AS rank
        FROM matched m JOIN anchors a ON a.scope=m.scope
        WHERE a.year IS NULL OR m.issue_year<a.year OR (m.issue_year=a.year AND m.issue_no<=?)
          OR (m.issue_year IS NULL AND m.issue_no<=?)
      ) SELECT article_id FROM ranked WHERE rank<=10 UNION SELECT article_id FROM matched WHERE issue_no=?`;
  if (catchUp && recentSeriesKeys.length && !articleIds.length && !seriesKeys.length
    && selection.issueOnly === undefined && selection.minIssue === undefined && rowLimit === undefined) {
    // The materialized and legacy article queries otherwise each execute the
    // full annual ranking. Resolve IDs once, then use bounded primary-key probes.
    const ranked = await withD1Retry(() => prepareD1BoundStatement(env.DB, `SELECT a.id
      FROM (${recentIdsSql}) picked JOIN articles a ON a.id=picked.article_id
      ORDER BY (a.source_column_id IS NULL),a.collected_at,a.issue_no,a.id`,
    [bindList(recentSeriesKeys),currentIssue,currentIssue,currentIssue,currentIssue,currentIssue]).all<{ id: number }>());
    const ids = (ranked.results ?? []).map(row => Number(row.id));
    const articles: OrganizerArticle[] = [];
    for (let offset = 0; offset < ids.length; offset += 1000) {
      articles.push(...await readArticles(env, currentIssue, { articleIds: ids.slice(offset, offset + 1000) }, catchUp));
    }
    const order = new Map(ids.map((id, index) => [id, index]));
    return articles.sort((a,b) => order.get(a.id)! - order.get(b.id)!);
  }
  if (articleIds.length) {
    predicates.push('a.id IN (SELECT value FROM json_each(?))');
    params.push(bindList(articleIds));
  }
  if (seriesKeys.length) {
    const keys = bindList(seriesKeys);
    // Input checkpoints store the article grouping key, which can be a
    // prefix of a materialized gameplay/label key. Probe exact prefixes only.
    const inputKeys = bindList([...new Set(seriesKeys.flatMap((key) => {
      const parts = key.split('|');
      return parts.map((_, index) => parts.slice(0, index + 1).join('|')).filter((prefix) => prefix.split('|').length >= 3);
    }))]);
    // Drive lookups from the selected keys through the checkpoint index.
    // A correlated instr() evaluated every key for every article on rollover.
    predicates.push(`a.id IN (
      SELECT x.article_id FROM json_each(?) k CROSS JOIN article_organizer_inputs x WHERE x.series_key=k.value
      UNION ALL SELECT x.article_id FROM json_each(?) k CROSS JOIN article_organizer_inputs x
      WHERE x.series_key>=k.value || '|' AND x.series_key<k.value || '}'
      UNION ALL SELECT x.article_id FROM json_each(?) k CROSS JOIN article_organizer_inputs x WHERE x.series_key=k.value)`);

    params.push(keys, keys, inputKeys);
  }
  if (recentSeriesKeys.length) {
    // Rank distinct annual issue identities, not article rows. Duplicate source
    // articles must not consume the ten slots. Always include the current issue
    // so conflicting annual identities remain visible to the organizer.
    predicates.push(`a.id IN (${recentIdsSql})`);
    params.push(bindList(recentSeriesKeys), currentIssue, currentIssue, currentIssue, currentIssue, currentIssue);
  }
  if (selection.issueOnly !== undefined) { predicates.push('a.issue_no=?'); params.push(selection.issueOnly); }
  if (selection.minIssue !== undefined) { predicates.push('a.issue_no>=?'); params.push(selection.minIssue); }
  if (!predicates.length && (selection.articleIds !== undefined || selection.seriesKeys !== undefined || selection.recentSeriesKeys !== undefined)) return [];
  const selections = [{ sql: predicates.join(' OR '), params }];
  const boundRows = new Map<number, Record<string, unknown>>();
  for (const selected of selections) {
    const selectionSql = selected.sql ? `AND (${selected.sql})` : '';
    const rows = await withD1Retry(() => prepareD1BoundStatement(env.DB, `SELECT a.id,a.source_id AS sourceId,s.source_key AS sourceKey,
        a.source_column_id AS columnId,sc.name AS columnName,sc.column_key AS columnKey,sc.rules_json AS rulesJson,
        cat.kind AS categoryKind,a.issue_no AS issueNo,
        a.source_article_id AS sourceArticleId,a.source_url AS sourceUrl,a.collected_at AS collectedAt,a.updated_at AS updatedAt,a.title,a.body_text AS bodyText,a.body_html AS bodyHtml,a.content_hash AS contentHash
      FROM articles a ${catchUp ? 'NOT INDEXED' : ''}
      JOIN sources s ON s.id=a.source_id
      JOIN source_columns sc ON sc.id=a.source_column_id
      LEFT JOIN categories cat ON cat.id=a.category_id
      WHERE a.source_column_id IS NOT NULL AND a.is_deleted=0
        AND (a.lottery_id=? OR (a.lottery_id IS NULL AND s.lottery_id=?))
        AND a.issue_no > 0
        ${selectionSql}
        ORDER BY a.collected_at,a.issue_no,a.id${limitSql}`, [LOTTERY_ID, LOTTERY_ID, ...selected.params]).all<Record<string, unknown>>());
    if (rowLimit !== undefined && (rows.results?.length ?? 0) > rowLimit) throw new Error('article_organizer_selection_limit');
    for (const row of rows.results ?? []) boundRows.set(Number(row.id), row);
  }

  // Only legacy rows without a materialized source-column link need the
  // compatibility lookup. It is intentionally a separate, much smaller query.
  const legacyRows = new Map<number, Record<string, unknown>>();
  // A bounded selection can probe the selected article IDs directly. Avoid a
  // separate global existence check on every catch-up page.
  const legacyExists = catchUp ? { hasLegacy: 1 } : await withD1Retry(() => env.DB.prepare(`SELECT EXISTS(
      SELECT 1 FROM articles a JOIN sources s ON s.id=a.source_id
      WHERE a.source_column_id IS NULL AND a.is_deleted=0 AND a.issue_no > 0
        AND (a.lottery_id=? OR (a.lottery_id IS NULL AND s.lottery_id=?))
    ) AS hasLegacy`).bind(LOTTERY_ID, LOTTERY_ID).first<{ hasLegacy: number }>());
  if (Number(legacyExists?.hasLegacy ?? 0) === 1) {
    for (const selected of selections) {
      const selectionSql = selected.sql ? `AND (${selected.sql})` : '';
      const rows = await withD1Retry(() => prepareD1BoundStatement(env.DB, `SELECT a.id,a.source_id AS sourceId,s.source_key AS sourceKey,
        sc.id AS columnId,sc.name AS columnName,sc.column_key AS columnKey,sc.rules_json AS rulesJson,
        cat.kind AS categoryKind,
        a.issue_no AS issueNo,
        a.source_article_id AS sourceArticleId,a.source_url AS sourceUrl,a.collected_at AS collectedAt,a.updated_at AS updatedAt,a.title,a.body_text AS bodyText,a.body_html AS bodyHtml,a.content_hash AS contentHash,
        s.lottery_id AS lotteryId
      FROM articles a ${catchUp ? 'NOT INDEXED' : ''}
      JOIN sources s ON s.id=a.source_id
      JOIN source_columns sc ON sc.id=(SELECT l.column_id FROM collector_ingest_ledger l
        WHERE l.source_id=a.source_id AND l.source_article_id=a.source_article_id
          AND l.status='committed' AND l.column_id IS NOT NULL
        ORDER BY l.updated_at DESC,l.ingest_idempotency_key DESC LIMIT 1)
      LEFT JOIN categories cat ON cat.id=a.category_id
      WHERE a.source_column_id IS NULL AND a.is_deleted=0 AND a.issue_no > 0
        AND (a.lottery_id=? OR (a.lottery_id IS NULL AND s.lottery_id=?))
        ${selectionSql}
      ORDER BY a.collected_at,a.issue_no,a.id${limitSql}`, [LOTTERY_ID, LOTTERY_ID, ...selected.params]).all<Record<string, unknown>>());
      if (rowLimit !== undefined && (rows.results?.length ?? 0) > rowLimit) throw new Error('article_organizer_selection_limit');
      for (const row of rows.results ?? []) legacyRows.set(Number(row.id), row);
    }
  }

  const byArticleOrder = (a: Record<string, unknown>, b: Record<string, unknown>): number => {
    const aTime = String(a.collectedAt ?? '');
    const bTime = String(b.collectedAt ?? '');
    return (aTime < bTime ? -1 : aTime > bTime ? 1 : 0) || Number(a.issueNo) - Number(b.issueNo) || Number(a.id) - Number(b.id);
  };
  const rows = [...[...boundRows.values()].sort(byArticleOrder), ...[...legacyRows.values()].sort(byArticleOrder)];
  if (rowLimit !== undefined && rows.length > rowLimit) throw new Error('article_organizer_selection_limit');
  const currentIds = rows.filter((row) => Number(row.issueNo) === currentIssue).map((row) => Number(row.id));
  const currentBindings = new Set<string>();
  for (let offset = 0; offset < currentIds.length; offset += 1000) {
    const ids = JSON.stringify(currentIds.slice(offset, offset + 1000));
    const bindings = catchUp ? { results: await withD1Retry(() => readCatchUpHistoricalBindings(env.DB,
      currentIds.slice(offset, offset + 1000), { issueEpoch: catchUp.target.issueEpoch, openTime: catchUp.target.openTime, source: catchUp.source })) }
      : await withD1Retry(() => prepareD1BoundStatement(env.DB, `SELECT DISTINCT a.id,l.column_id AS columnId
      FROM json_each(?) wanted JOIN articles a ON a.id=wanted.value
      JOIN collector_ingest_ledger l ON l.source_id=a.source_id AND l.source_article_id=a.source_article_id
        AND l.content_hash=a.content_hash AND l.status='committed'
      JOIN collection_tasks t ON t.id=l.task_id AND t.source_id=l.source_id AND t.column_id=l.column_id
      JOIN collection_issue_state state ON state.lottery_id=? AND state.status='confirmed'
        AND state.issue_no=a.issue_no AND state.issue_epoch=t.issue_epoch
      WHERE json_extract(CASE WHEN json_valid(t.payload_json) THEN t.payload_json ELSE '{}' END,'$.currentIssue')=a.issue_no`, [ids, LOTTERY_ID]).all<{ id: number; columnId: number }>());
    for (const binding of bindings.results ?? []) currentBindings.add(binding.id + '|' + binding.columnId);
  }
  return rows.flatMap((row) => {
    const sourceId = Number(row.sourceId); const columnId = Number(row.columnId); const issueNo = Number(row.issueNo);
    if (![sourceId, columnId, issueNo].every(Number.isSafeInteger) || issueNo <= 0) return [];
    const title = String(row.title ?? ''), bodyText = String(row.bodyText ?? '');
    const years = sourceArticleIssueYears(title, bodyText, issueNo);
    const bound = issueNo === currentIssue && currentBindings.has(row.id + '|' + columnId);
    const year = years.size === 1 ? [...years][0] : bound && catchUp && !years.size ? catchUp.year : undefined;
    const identityConflict = years.size > 1 || Boolean(bound && catchUp && year !== catchUp.year);
    const collected = organizerZonedTime(String(row.collectedAt ?? ''));
    const updated = organizerZonedTime(String(row.updatedAt ?? ''));
    return [{ id: Number(row.id), sourceId, sourceKey: String(row.sourceKey ?? ''), columnId, columnName: String(row.columnName ?? ''), columnKey: String(row.columnKey ?? ''), categoryKind: row.categoryKind == null ? undefined : String(row.categoryKind), issueNo, issueYear: year, issueEpoch: bound && catchUp && !identityConflict ? catchUp.target.issueEpoch : undefined, issueIdentityConflict: identityConflict, currentIssueVerified: bound && !identityConflict, historicalPredictionProven: Boolean(catchUp && bound && !identityConflict && collected !== undefined && updated !== undefined && collected <= updated && updated < catchUp.cutoff), sourceArticleId: String(row.sourceArticleId ?? ''), sourceUrl: String(row.sourceUrl ?? ''), collectedAt: String(row.collectedAt ?? ''), updatedAt: String(row.updatedAt ?? ''), title, bodyText, bodyHtml: String(row.bodyHtml ?? ''), contentHash: String(row.contentHash ?? '') }];
  });
}

async function readOrganizerSeriesKeys(env: Pick<Env, 'DB'>): Promise<string[]> {
  const closure = await hasOrganizerClosureView(env.DB);
  const rows = await withD1Retry(() => env.DB.prepare(`SELECT s.series_key AS seriesKey FROM article_organizer_series s WHERE ${visibleOrganizerSeries('s', closure)}`).all<{ seriesKey: string }>());
  return [...new Set((rows.results ?? []).map((row) => String(row.seriesKey)).filter(Boolean))];
}

async function readCurrentOrganizerArticleIds(env: Pick<Env, 'DB'>, currentIssue: number): Promise<number[]> {
  const rows = await withD1Retry(() => env.DB.prepare(`SELECT a.id FROM articles a JOIN sources s ON s.id=a.source_id
    WHERE a.is_deleted=0 AND a.issue_no=? AND (a.lottery_id=? OR (a.lottery_id IS NULL AND s.lottery_id=?))`).bind(currentIssue, LOTTERY_ID, LOTTERY_ID).all<{ id: number }>());
  return [...new Set((rows.results ?? []).map((row) => Number(row.id)).filter((value) => Number.isSafeInteger(value) && value > 0))];
}

async function readDraws(env: Pick<Env, 'DB'>, _currentIssue: number): Promise<Map<number | string, OrganizerDrawValue>> {
  const rows = await withD1Retry(() => env.DB.prepare(`SELECT issue_no AS issueNo,issue_year AS issueYear,draw_date AS drawDate,draw_time AS drawTime,source_ref AS drawSource,numbers_json AS numbersJson FROM draw_results WHERE lottery_id=? AND source_verified=1 ORDER BY draw_date DESC LIMIT 12`).bind(LOTTERY_ID).all<Record<string, unknown>>());
  const draws = new Map<number | string, OrganizerDrawValue>();
  for (const row of rows.results ?? []) {
    const issueNo = Number(row.issueNo); const numbers = parseDrawResult(row.numbersJson, String(row.drawDate ?? ''),
      typeof row.drawTime === 'string' ? row.drawTime : undefined, typeof row.drawSource === 'string' ? row.drawSource : undefined);
    if (!Number.isSafeInteger(issueNo) || !numbers) continue;
    const year = Number(row.issueYear);
    if (Number.isSafeInteger(year) && year > 0) draws.set(`${year}-${issueNo}`, numbers);
  }
  return draws;
}

async function readCollectionStatuses(env: Pick<Env, 'DB'>, currentIssue: number, columnIds?: readonly number[]): Promise<Map<string, OrganizerCollectionStatus>> {
  if (columnIds && !columnIds.length) return new Map();
  try {
    const source = columnIds ? `json_each(?) wanted CROSS JOIN collection_tasks t INDEXED BY idx_collection_tasks_dynamic
      ON t.column_id=wanted.value` : 'collection_tasks t';
    const params = columnIds ? [JSON.stringify([...new Set(columnIds)]), currentIssue - 9, currentIssue] : [currentIssue - 9, currentIssue];
    const rows = await withD1Retry(() => prepareD1BoundStatement(env.DB, `SELECT t.source_id AS sourceId,t.column_id AS columnId,t.status,json_extract(t.payload_json,'$.currentIssue') AS issueNo
      FROM ${source} WHERE t.column_id IS NOT NULL AND json_extract(t.payload_json,'$.currentIssue') BETWEEN ? AND ? ORDER BY t.updated_at DESC`, params).all<Record<string, unknown>>());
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
  const closure = await hasOrganizerClosureView(env.DB);
  const rows = await withD1Retry(() => env.DB.prepare(`SELECT source_id AS sourceId,column_id AS columnId,normalized_title AS normalizedTitle
    FROM article_organizer_series s WHERE ${visibleOrganizerSeries('s', closure)}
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
    FROM article_organizer_rules WHERE julianday(updated_at)>=julianday(?)`).bind(since).all<Record<string, unknown>>());
  if (!(rules.results ?? []).length) return [];
  const closure = await hasOrganizerClosureView(env.DB);
  const series = await withD1Retry(() => env.DB.prepare(`SELECT source_id AS sourceId,column_id AS columnId,normalized_title AS normalizedTitle,raw_title AS rawTitle,gameplay,recognition_status AS recognitionStatus
    FROM article_organizer_series s WHERE ${visibleOrganizerSeries('s', closure)}`).all<Record<string, unknown>>());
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
  deletedKeys?: Array<{ id: number; key: string | null }>;
  rulesChanged: boolean;
  rolloverSeriesKeys?: string[];
  algorithmRepair?: boolean;
  repairPairPrefixes?: string[];
  changedSeriesKeys?: string[];
};

async function readOrganizerChangeState(env: Pick<Env, 'DB'>, currentIssue: number, previousFinishedAt?: string | null, includeRolloverKeys = false): Promise<OrganizerChangeState> {
  const schema = await env.DB.prepare("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='article_organizer_inputs') AS inputs, EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='article_organizer_rule_catalog') AS catalog").first<{ inputs: number; catalog: number }>();
  if (!schema?.inputs) return { known: false, changed: 1, articleIds: [], seriesKeys: [], deletedArticleIds: [], rulesChanged: true };
  const state = await env.DB.prepare("SELECT EXISTS(SELECT 1 FROM article_organizer_inputs LIMIT 1) AS hasCheckpoints, EXISTS(SELECT 1 FROM article_organizer_inputs WHERE is_eligible=1 AND series_key IS NULL) AS unmappedEligible, EXISTS(SELECT 1 FROM article_organizer_rules WHERE julianday(updated_at)>=julianday(?)) AS rulesChanged")
    .bind(previousFinishedAt ?? null).first<{ hasCheckpoints: number; unmappedEligible: number; rulesChanged: number }>();
  const closure = includeRolloverKeys && await hasOrganizerClosureView(env.DB);
  const rolloverKeys = includeRolloverKeys ? ` UNION ALL SELECT 0,s.series_key,2 FROM article_organizer_series s WHERE ${visibleOrganizerSeries('s', closure)}` : '';
  const rows = await env.DB.prepare("SELECT a.id AS articleId,i.series_key AS previousSeriesKey,0 AS deleted FROM articles a JOIN sources s ON s.id=a.source_id LEFT JOIN article_organizer_inputs i ON i.article_id=a.id WHERE a.issue_no>0 AND a.is_deleted=0 AND (a.lottery_id=? OR (a.lottery_id IS NULL AND s.lottery_id=?)) AND (i.article_id IS NULL OR i.content_hash<>a.content_hash OR i.updated_checkpoint_at<a.updated_at) UNION ALL SELECT i.article_id,i.series_key,1 FROM article_organizer_inputs i LEFT JOIN articles a ON a.id=i.article_id WHERE a.id IS NULL OR a.is_deleted=1" + rolloverKeys)
    .bind(LOTTERY_ID, LOTTERY_ID).all<{ articleId: number; previousSeriesKey: string | null; deleted: number }>();
  const valid = (n: number) => Number.isSafeInteger(n) && n > 0;
  const articleIds = [...new Set((rows.results ?? []).filter(r => r.deleted === 0).map(r => Number(r.articleId)).filter(valid))];
  const deletedArticleIds = [...new Set((rows.results ?? []).filter(r => r.deleted === 1).map(r => Number(r.articleId)).filter(valid))];
  const seriesKeys = [...new Set((rows.results ?? []).filter(r => r.deleted !== 2).map(r => r.previousSeriesKey).filter((v): v is string => Boolean(v)))];
  const rolloverSeriesKeys = [...new Set((rows.results ?? []).filter(r => r.deleted === 2).map(r => r.previousSeriesKey).filter((v): v is string => Boolean(v)))];
  const rulesChanged = Number(state?.rulesChanged ?? 0) === 1;
  const known = Number(state?.hasCheckpoints ?? 0) === 1 && Number(state?.unmappedEligible ?? 0) === 0;
  const deletedKeys = (rows.results ?? []).filter(r => r.deleted === 1).map(r => ({ id: Number(r.articleId), key: r.previousSeriesKey }));
  return { known, changed: articleIds.length + deletedArticleIds.length + (rulesChanged ? 1 : 0), articleIds, seriesKeys, deletedArticleIds, deletedKeys, rulesChanged, rolloverSeriesKeys };
}

type OrganizerVersionGuard = { id: number; seriesKey: string; updatedAt: string };
type OrganizerVersionBatch = { keys: string[]; guards: OrganizerVersionGuard[]; previous: string | null; next: string };

/** A durable cursor in scope.updated_by makes contract upgrades incremental.
 * Only series with legacy annual identity or non-fixed recognition are read.
 * The cursor advances in the same transaction as their materialized results.
 */
async function readOrganizerVersionBatch(env: Pick<Env, 'DB'>, currentIssue: number, issueEpoch: number): Promise<OrganizerVersionBatch | undefined> {
  const scope = await env.DB.prepare('SELECT updated_by AS version FROM article_organizer_scope WHERE id=1').first<{ version: string }>();
  const previous = scope?.version ?? null;
  if (previous === ORGANIZER_FREQUENCY_VERSION) return undefined;
  if (previous === ORGANIZER_ALGORITHM_VERSION || previous?.startsWith(ORGANIZER_FREQUENCY_VERSION + ':cursor:')) {
    const prefix = ORGANIZER_FREQUENCY_VERSION + ':cursor:';
    const cursorText = previous.startsWith(prefix) ? previous.slice(prefix.length) : '0';
    const cursor = /^\d+$/u.test(cursorText) && Number.isSafeInteger(Number(cursorText)) ? Number(cursorText) : 0;
    const closure = await hasOrganizerClosureView(env.DB);
    // Repair only a demonstrable mismatch for an explicitly current article.
    // The cursor is independent of the ordered-window cursor, which has finished.
    const numbers = "CASE WHEN json_valid(r.numbers_json) THEN r.numbers_json ELSE '[]' END";
    const frequency = "CASE WHEN json_valid(s.frequency_json) THEN s.frequency_json ELSE '[]' END";
    const item = "CASE WHEN j.type='object' THEN j.value ELSE '{}' END";
    const rows = await env.DB.prepare(`WITH current_predictions AS (
      SELECT s.id AS series_id,MIN(r.id) AS record_id FROM article_organizer_series s
      JOIN articles a ON a.id=s.current_article_id AND a.issue_no=?
      LEFT JOIN article_organizer_records r ON r.series_id=s.id AND r.article_id=a.id
        AND r.issue_no=? AND r.mark='prediction' AND (r.issue_epoch IS NULL OR r.issue_epoch=?)
      WHERE s.id>? AND (r.id IS NULL OR (json_valid(r.numbers_json) AND json_type(${numbers})='array'))
      GROUP BY s.id HAVING COUNT(r.id)<=1
    )
    SELECT s.id,s.series_key AS seriesKey,s.updated_at AS updatedAt FROM current_predictions p
    JOIN article_organizer_series s ON s.id=p.series_id LEFT JOIN article_organizer_records r ON r.id=p.record_id
    WHERE ${visibleOrganizerSeries('s', closure)} AND (
      NOT json_valid(s.frequency_json)
      OR EXISTS (SELECT 1 FROM json_each(${numbers}) n WHERE n.type='integer' AND n.value BETWEEN 1 AND 49 AND (
        NOT EXISTS (SELECT 1 FROM article_organizer_frequency f WHERE f.series_id=s.id AND f.number=n.value AND f.count=1)
        OR NOT EXISTS (SELECT 1 FROM json_each(${frequency}) j
          WHERE json_extract(${item},'$.number')=n.value AND json_extract(${item},'$.count')=1)))
      OR EXISTS (SELECT 1 FROM article_organizer_frequency f WHERE f.series_id=s.id AND (f.count<>1
        OR NOT EXISTS (SELECT 1 FROM json_each(${numbers}) n WHERE n.type='integer' AND n.value=f.number)))
      OR EXISTS (SELECT 1 FROM json_each(${frequency}) j WHERE COALESCE(json_extract(${item},'$.count'),0)<>0 AND (
        json_extract(${item},'$.count')<>1 OR NOT EXISTS (SELECT 1 FROM json_each(${numbers}) n
          WHERE n.type='integer' AND n.value=json_extract(${item},'$.number'))))
    ) ORDER BY s.id LIMIT 33`).bind(currentIssue, currentIssue, issueEpoch, cursor).all<OrganizerVersionGuard>();
    const batch = (rows.results ?? []).slice(0, 32);
    return { keys: batch.map((row) => row.seriesKey), guards: batch, previous,
      next: (rows.results ?? []).length > 32 ? prefix + batch[batch.length - 1].id : ORGANIZER_FREQUENCY_VERSION };
  }
  const prefix = ORGANIZER_ALGORITHM_VERSION + ':cursor:';
  const cursorText = previous?.startsWith(prefix) ? previous.slice(prefix.length) : '0';
  const cursor = /^\d+$/u.test(cursorText) && Number.isSafeInteger(Number(cursorText)) ? Number(cursorText) : 0;
  const closure = await hasOrganizerClosureView(env.DB);
  const rows = await env.DB.prepare(`SELECT s.id,s.series_key AS seriesKey,s.updated_at AS updatedAt FROM article_organizer_series s
    WHERE ${visibleOrganizerSeries('s', closure)} AND s.id>? AND (
      s.gameplay IN ('生肖','家禽野兽','波色','大小','半波','半半波','波色大小','大小单双','五行','前后肖','号码段','生肖号码组合','待识别')
      OR s.recognition_status IN ('pending_review','conflict')
      OR EXISTS (SELECT 1 FROM article_organizer_records r WHERE r.series_id=s.id AND r.source_label LIKE '% / %' AND r.pick_text LIKE '%；%')
      OR (s.gameplay='大小单双' AND s.sub_play<>s.gameplay AND s.sub_play NOT GLOB '*[^大小单双/]*' AND s.sub_play GLOB '*[大小]*' AND s.sub_play GLOB '*[单双]*')
      OR EXISTS (SELECT 1 FROM article_organizer_records r WHERE r.series_id=s.id AND r.issue_year IS NOT NULL)
    ) ORDER BY s.id LIMIT 33`).bind(cursor).all<OrganizerVersionGuard>();
  const batch = (rows.results ?? []).slice(0, 32);
  return { keys: batch.map((row) => row.seriesKey), guards: batch, previous,
    next: (rows.results ?? []).length > 32 ? prefix + batch[batch.length - 1].id : ORGANIZER_ALGORITHM_VERSION };
}

function id(): string {
  return crypto.randomUUID();
}

async function readRowsByInChunks<T>(db: Env['DB'], queryPrefix: string, column: string, values: readonly unknown[], condition = '1=1'): Promise<T[]> {
  const rows: T[] = [];
  for (let offset = 0; offset < values.length; offset += 1000) {
    const json = JSON.stringify(values.slice(offset, offset + 1000));
    const result = await withD1Retry(() => prepareD1BoundStatement(db, queryPrefix + ' WHERE ' + column + ' IN (SELECT value FROM json_each(?)) AND ' + condition, [json]).all<T>());
    rows.push(...(result.results ?? []));
  }
  return rows;
}

async function readRowsBySeriesKeys<T>(db: Env['DB'], queryPrefix: string, values: readonly string[], visibility = '1=1'): Promise<T[]> {
  const rows: T[] = [];
  // The first two components are the source and column IDs. Resolve each
  // selected key with the composite index, including gameplay suffixes.
  for (let offset = 0; offset < values.length; offset += 1000) {
    const keys = values.slice(offset, offset + 1000);
    const scoped = keys.map((key) => {
      const [source, column] = key.split('|');
      const sourceId = Number(source), columnId = Number(column);
      if (!Number.isSafeInteger(sourceId) || sourceId <= 0 || !Number.isSafeInteger(columnId) || columnId <= 0) {
        throw new Error('article_organizer_invalid_series_key');
      }
      return [sourceId, columnId, key];
    });
    const json = JSON.stringify(scoped);
    const match = `candidate.source_id=json_extract(k.value,'$[0]') AND candidate.column_id=json_extract(k.value,'$[1]')`;
    const result = await withD1Retry(() => prepareD1BoundStatement(db, `${queryPrefix}
      WHERE id IN (
        SELECT candidate.id FROM json_each(?) k CROSS JOIN article_organizer_series candidate
        WHERE ${match} AND candidate.series_key=json_extract(k.value,'$[2]')
        UNION ALL SELECT candidate.id FROM json_each(?) k CROSS JOIN article_organizer_series candidate
        WHERE ${match} AND candidate.series_key>=json_extract(k.value,'$[2]') || '|'
          AND candidate.series_key<json_extract(k.value,'$[2]') || '}') AND ${visibility}`, [json, json]).all<T>());

    rows.push(...(result.results ?? []));
  }
  return rows;
}

async function readKnownOrganizerKeys(db: Env['DB'], keys: readonly string[]): Promise<string[]> {
  if (!keys.length) return [];
  const closure = await hasOrganizerClosureView(db);
  const rows = await readRowsBySeriesKeys<{ seriesKey: string }>(db,
    'SELECT series_key AS seriesKey FROM article_organizer_series s', keys, visibleOrganizerSeries('s', closure));
  return rows.map((row) => String(row.seriesKey));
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
const organizerSeriesScopeSql = (closure: boolean) => `SELECT COUNT(*) AS seriesCount,
      COUNT(DISTINCT CASE WHEN gameplay<>'待识别' THEN gameplay END) AS recognizedGameplayCount,
      SUM(CASE WHEN real_count>=10 AND is_ready=1 THEN 1 ELSE 0 END) AS readySeriesCount,
      SUM(CASE WHEN window_span<10 THEN 1 ELSE 0 END) AS insufficientSeriesCount,
      SUM(CASE WHEN gameplay='待识别' THEN 1 ELSE 0 END) AS pendingRecognitionSeriesCount
      FROM article_organizer_series s WHERE ${visibleOrganizerSeries('s', closure)}`;

type OrganizerPersistenceScope = Pick<OrganizerScopeStats, 'validTextMaterials' | 'seriesCount'>;
const ORGANIZER_PERSISTED_SCOPE_SQL = 'SELECT valid_text_materials AS validTextMaterials,series_count AS seriesCount FROM article_organizer_scope WHERE id=1';

function persistedOrganizerScope(result: D1Result): OrganizerPersistenceScope {
  const row = (result.results as Array<Record<string, unknown>> ?? [])[0];
  if (!row) throw new Error('article_organizer_scope_missing');
  return { validTextMaterials: Number(row.validTextMaterials ?? 0), seriesCount: Number(row.seriesCount ?? 0) };
}

type OrganizerPersistMode = {
  full: boolean;
  affectedSeriesKeys?: readonly string[];
  affectedArticleIds?: readonly number[];
  scopeVersion?: string;
  expectedScopeVersion?: string | null;
  versionSeriesKeys?: readonly string[];
  versionGuards?: readonly OrganizerVersionGuard[];
  ruleGate?: OrganizerRuleImpactGate | null;
  ruleImpactPage?: OrganizerRuleImpactPage;
  rolloverPage?: { fromRunId: string; cursor: string };
  rolloverFinalFromRunId?: string;
  targetedOperation?: 'targeted' | 'repair';
  catchUp?: OrganizerCatchUpGuard;
  catchUpPage?: { cursor: number; fromCursor: number; articleIds: number[]; more: boolean };
};


class OrganizerCommitUncertainError extends Error {}

// Snapshot backfills only append evidence snapshots. Their resumable running
// rows must not hold the organizer writer lock between requests.
const ORGANIZER_WRITER_RUNNING = "status='running' AND (CASE WHEN json_valid(change_summary_json) THEN json_extract(change_summary_json,'$.operation') END) IS NOT 'snapshot_backfill'";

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
async function readOrganizerPersistenceView(env: Pick<Env, 'DB'>, mode: OrganizerPersistMode, results: readonly OrganizerSeriesResult[], closure: boolean): Promise<OrganizerPersistenceView> {
  const historyAvailable = await hasOrganizerHistorySchema(env.DB);
  const seriesSql = 'SELECT id,source_id,column_id,series_key,raw_title,normalized_title,gameplay,sub_play,direction,recognition_status,reason,current_article_id,first_issue,last_issue,window_span,real_count,gap_count,is_ready,frequency_json,raw_article_deleted,updated_at FROM article_organizer_series s';
  const visibility = visibleOrganizerSeries('s', closure);
  const series = mode.full
    ? (await env.DB.prepare(seriesSql + ` WHERE ${visibility}`).all<Record<string, unknown>>()).results ?? []
    : await readRowsBySeriesKeys<Record<string, unknown>>(env.DB, seriesSql, [...new Set(mode.affectedSeriesKeys ?? [])], visibility);
  const uniqueSeries = [...new Map(series.map((row) => [Number(row.id), row])).values()].sort((a, b) => Number(a.id) - Number(b.id));
  const ids = uniqueSeries.map((row) => Number(row.id));
  const recordSql = 'SELECT id,series_id,issue_no,issue_key,issue_epoch,issue_year,article_id,mark,missing_kind,numbers_json,pick_text,source_label,verification_status,verified_hit_count,evidence_json,updated_at FROM article_organizer_records';
  const frequencySql = 'SELECT series_id,gameplay,sub_play,direction,number,count,updated_at FROM article_organizer_frequency';
  // Catch-up can encounter a window saved before annual keys existed. Read
  // its numeric slots as well; the caller must not assign them a year.
  const issueKeys = [...new Set(results.flatMap((result) => result.records.map((record) => record.issueKey ?? String(record.issueNo))))];
  const records: Array<Record<string, unknown>> = [];
  if (issueKeys.length || (mode.catchUp && mode.catchUp.target.issueNo >= 10)) {
    const keys = JSON.stringify(issueKeys);
    const catchUpWindow = mode.catchUp && mode.catchUp.target.issueNo >= 10 ? mode.catchUp.target.issueNo : undefined;
    for (let offset = 0; offset < ids.length; offset += 1000) {
      const rows = await prepareD1BoundStatement(env.DB, recordSql + ` WHERE series_id IN (SELECT value FROM json_each(?))
        AND ${catchUpWindow === undefined ? "(mark='missing' OR issue_key IN (SELECT value FROM json_each(?)))"
          : '(issue_no BETWEEN ? AND ? OR issue_key IN (SELECT value FROM json_each(?)))'}`,
      [JSON.stringify(ids.slice(offset, offset + 1000)), ...(catchUpWindow === undefined ? [keys] : [catchUpWindow - 9, catchUpWindow, keys])])
        .all<Record<string, unknown>>();
      records.push(...(rows.results ?? []));
    }
  }
  const frequency = mode.full
    ? (await env.DB.prepare(frequencySql).all<Record<string, unknown>>()).results ?? []
    : await readRowsByInChunks<Record<string, unknown>>(env.DB, frequencySql, 'series_id', ids);
  return { historyAvailable, series: uniqueSeries, records, frequency };
}

async function resolveOrganizerClosureResults(db: Env['DB'], results: OrganizerSeriesResult[], closure: boolean, currentIssue: number, bounded = false): Promise<{
  results: OrganizerSeriesResult[]; guards: unknown[][]; closureSql?: string;
}> {
  if (!closure || !results.length) return { results, guards: [] };
  const scopes = results.map((r) => [r.sourceId, r.columnId, r.seriesKey]);
  const ids = bounded ? (await prepareD1BoundStatement(db, `SELECT DISTINCT d.id FROM json_each(?) j
    CROSS JOIN article_organizer_series d ON d.source_id=json_extract(j.value,'$[0]')
      AND d.column_id=json_extract(j.value,'$[1]') AND d.series_key=json_extract(j.value,'$[2]')`,
  [JSON.stringify(scopes)]).all<{ id: number }>()).results?.map(row => Number(row.id)) ?? [] : undefined;
  const closureSql = durableOrganizerClosureSql(undefined, ids);
  const rows = await prepareD1BoundStatement(db, `SELECT json_extract(j.value,'$[0]') AS sourceId,
      json_extract(j.value,'$[1]') AS columnId,json_extract(j.value,'$[2]') AS seriesKey,
      h.operation_id AS operationId,h.target_id AS targetId,t.series_key AS targetKey,
      t.gameplay,t.sub_play AS subPlay,t.direction,t.normalized_title AS normalizedTitle
    FROM json_each(?) j LEFT JOIN article_organizer_series d ON d.source_id=json_extract(j.value,'$[0]')
      AND d.column_id=json_extract(j.value,'$[1]') AND d.series_key=json_extract(j.value,'$[2]')
    LEFT JOIN (${closureSql}) h ON h.duplicate_id=d.id
    LEFT JOIN article_organizer_series t ON t.id=h.target_id`, [JSON.stringify(scopes)]).all<Record<string, unknown>>();
  const routes = new Map<string, Record<string, unknown>>();
  for (const row of rows.results ?? []) {
    const key = JSON.stringify([Number(row.sourceId), Number(row.columnId), String(row.seriesKey)]);
    if (routes.has(key)) throw new Error('article_organizer_closure_route_ambiguous');
    routes.set(key, row);
  }
  const guards: unknown[][] = [];
  const resolved = new Map<string, OrganizerSeriesResult>();
  for (const result of results) {
    const scope = [result.sourceId, result.columnId, result.seriesKey];
    const route = routes.get(JSON.stringify(scope));
    if (!route) throw new Error('article_organizer_closure_route_missing');
    guards.push([...scope, route.operationId ?? null, route.targetId ?? null]);
    const routed = route.targetId == null ? result : { ...result, seriesKey: String(route.targetKey),
      gameplay: String(route.gameplay), subPlay: String(route.subPlay), direction: route.direction as OrganizerDirection,
      normalizedTitle: String(route.normalizedTitle) };
    const key = JSON.stringify([routed.sourceId, routed.columnId, routed.seriesKey]);
    const previous = resolved.get(key);
    if (!previous) { resolved.set(key, routed); continue; }
    const records = new Map(previous.records.map((r) => [r.issueKey ?? String(r.issueNo), r]));
    for (const record of routed.records) {
      const issueKey = record.issueKey ?? String(record.issueNo);
      const old = records.get(issueKey);
      if (!old || old.mark === 'missing') { records.set(issueKey, record); continue; }
      if (record.mark === 'missing') continue;
      if (old.mark === 'conflict' || record.mark === 'conflict' || old.pickText !== record.pickText
        || JSON.stringify(old.numbers) !== JSON.stringify(record.numbers) || old.sourceLabel !== record.sourceLabel)
        throw new Error('article_organizer_closure_alias_conflict');
      records.set(issueKey, { ...(record.mark === 'prediction' ? record : old),
        evidenceArticleIds: [...new Set([...old.evidenceArticleIds, ...record.evidenceArticleIds])] });
    }
    const window = [...records.values()].sort((a, b) => (b.issueYear ?? 0) - (a.issueYear ?? 0) || b.issueNo - a.issueNo).slice(0, 10);
    const realCount = window.filter((r) => r.mark !== 'missing').length;
    const currentNumbers = new Set(window.filter((r) => r.mark === 'prediction' && r.issueNo === currentIssue)
      .flatMap((r) => r.numbers));
    const frequency = NUMBERS.map((number) => ({ number, count: Number(currentNumbers.has(number)) }))
      .sort((a, b) => b.count - a.count || a.number - b.number);
    resolved.set(key, { ...previous, records: window, windowSpan: window.length, realCount,
      gapCount: window.length - realCount, ready: previous.ready && routed.ready, frequency });
  }
  return { results: [...resolved.values()], guards, closureSql };
}

async function persistResultsWithRecovery(env: Pick<Env, 'DB'>, runId: string, results: OrganizerSeriesResult[], currentIssue: number, _articleCount: number, candidates: ReadonlyArray<OrganizerArticle>, rules: ReadonlyArray<OrganizerRule>, mode: OrganizerPersistMode, runIdentity: OrganizerRunIssueIdentity): Promise<OrganizerPersistenceScope> {

  const closure = await hasOrganizerClosureView(env.DB);
  const routing = await resolveOrganizerClosureResults(env.DB, results, closure, currentIssue, Boolean(mode.ruleImpactPage || mode.catchUp));
  results = routing.results;

  const view = await readOrganizerPersistenceView(env, {
    ...mode,
    affectedSeriesKeys: [...(mode.affectedSeriesKeys ?? []), ...results.flatMap((result) => [result.seriesKey, stableSeriesBaseKey(result.seriesKey)])],
  }, results, closure);
  const drawCheckpointsAvailable = await hasDrawRecheckCheckpoints(env.DB);
  const drawPendingAvailable = await hasDrawRecheckPendingRecords(env.DB);
  if (mode.ruleImpactPage) {
    const proofSchema = await env.DB.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table'
      AND name IN ('article_organizer_draw_pre_evidence','article_organizer_draw_checks')`).first<{ n: number }>();
    if (!drawPendingAvailable || !drawCheckpointsAvailable || proofSchema?.n !== 2) throw new Error('organizer_rule_impact_draw_schema_missing');
  }
  const now = nowIso();
  const plan = new OrganizerAtomicPlan(env.DB);
  plan.statements.push(prepareOrganizerRuleImpactFence(env.DB, mode.ruleGate ?? null, runId, now));
  // The invalid status deliberately violates the existing CHECK if this run
  // has been fenced or removed. The guard and all writes share the transaction.
  plan.add("INSERT INTO article_organizer_runs(run_id,mode,status,current_issue,started_at) SELECT ?,'manual','invalid',?,? WHERE NOT EXISTS (SELECT 1 FROM article_organizer_runs WHERE run_id=? AND status='running') OR EXISTS (SELECT 1 FROM article_organizer_runs WHERE run_id<>? AND " + ORGANIZER_WRITER_RUNNING + ')', [runId, currentIssue, now, runId, runId]);
  if (mode.catchUp && mode.catchUpPage) {
    const guard = mode.catchUp;
    const invalidRun = "INSERT INTO article_organizer_runs(run_id,mode,status,current_issue,started_at) SELECT ?,'manual','invalid',?,? WHERE ";
    plan.add(invalidRun + `NOT EXISTS (SELECT 1 FROM collection_issue_state WHERE lottery_id=? AND issue_no=?
      AND issue_epoch=? AND open_time IS ? AND source=? AND status='confirmed' AND latest_draw_issue=?)
      OR EXISTS (SELECT 1 FROM (${catchUpScopedArticleIdsSql('a.issue_no>?')}) LIMIT 1)`,
      [runId,currentIssue,now,LOTTERY_ID,guard.control.issueNo,guard.control.issueEpoch,guard.controlOpenTime,
        guard.source,guard.target.issueNo,LOTTERY_ID,LOTTERY_ID,guard.target.issueNo,LOTTERY_ID,LOTTERY_ID,guard.target.issueNo]);
    if (!mode.catchUpPage.more) plan.add(invalidRun + `EXISTS (SELECT 1 FROM articles a JOIN sources s ON s.id=a.source_id
      WHERE a.is_deleted=0 AND a.issue_no>? AND (a.lottery_id=? OR (a.lottery_id IS NULL AND s.lottery_id=?)))`,
      [runId,currentIssue,now,guard.target.issueNo,LOTTERY_ID,LOTTERY_ID]);
    // Each page proves its own selected articles. The final page also checks
    // the entire target, including articles inserted behind the cursor.
    plan.add(invalidRun + `EXISTS (SELECT 1 FROM json_each(?) k WHERE NOT EXISTS (
      SELECT 1 FROM articles a WHERE a.id=k.value AND a.is_deleted=0 AND a.issue_no=?
      AND ${historicalOrganizerBindingSql('a', 'a.source_column_id', '?', { openTime: guard.target.openTime, source: guard.source })}))`,
      [runId,currentIssue,now,JSON.stringify(mode.catchUpPage.articleIds),guard.target.issueNo,guard.target.issueEpoch]);
    if (!mode.catchUpPage.more) plan.add(invalidRun + `EXISTS (SELECT 1 FROM articles a JOIN sources s ON s.id=a.source_id
      WHERE a.is_deleted=0 AND a.issue_no=? AND (a.lottery_id=? OR (a.lottery_id IS NULL AND s.lottery_id=?))
      AND NOT ${historicalOrganizerBindingSql('a', 'a.source_column_id', '?', { openTime: guard.target.openTime, source: guard.source })})`,
      [runId,currentIssue,now,guard.target.issueNo,LOTTERY_ID,LOTTERY_ID,guard.target.issueEpoch]);
    for (const draw of guard.draws) plan.add(invalidRun + `NOT EXISTS (SELECT 1 FROM draw_results WHERE id=? AND lottery_id=?
      AND issue_year=? AND issue_no=? AND draw_date IS ? AND draw_time IS ? AND source_ref IS ?
      AND numbers_json IS ? AND updated_at IS ? AND source_verified=?)`,
      [runId,currentIssue,now,draw.id,LOTTERY_ID,draw.issueYear,draw.issueNo,draw.drawDate,draw.drawTime,draw.source,draw.numbers,draw.updatedAt,draw.sourceVerified]);
    plan.add(invalidRun + `(${lastCompletedOrganizerRunSql('run_id')}) IS NOT ?`, [runId,currentIssue,now,guard.previousRunId]);
    if (guard.previousRunId) plan.add(invalidRun + `NOT EXISTS (SELECT 1 FROM article_organizer_runs
      WHERE run_id=? AND status='completed' AND change_summary_json IS ?)`,
      [runId,currentIssue,now,guard.previousRunId,guard.previousSummary]);
    const proven = new Set(results.flatMap(result => result.records.filter(record => record.issueNo === currentIssue && record.mark === 'prediction')
      .map(record => record.articleId)));
    const byId = new Map(candidates.map(article => [article.id, article]));
    const proofs: unknown[][] = [];
    for (const articleId of proven) {
      const article = articleId == null ? undefined : byId.get(articleId);
      if (!article?.historicalPredictionProven || !article.currentIssueVerified) throw new Error('article_organizer_catchup_prediction_unproven');
      proofs.push([article.id,article.sourceId,article.columnId,article.contentHash,article.collectedAt,article.updatedAt,runId]);
    }
    plan.rows(proofs, `UPDATE article_organizer_runs SET status='invalid' WHERE run_id IN (SELECT ${jsonField(6)}
      FROM json_each(?) j WHERE NOT EXISTS (SELECT 1 FROM articles a WHERE a.id=${jsonField(0)} AND a.is_deleted=0
        AND a.source_id=${jsonField(1)} AND (a.source_column_id IS NULL OR a.source_column_id=${jsonField(2)})
        AND a.issue_no=${currentIssue} AND a.content_hash IS ${jsonField(3)} AND a.collected_at IS ${jsonField(4)}
        AND a.updated_at IS ${jsonField(5)} AND ${historicalOrganizerBindingSql('a', jsonField(2), String(guard.target.issueEpoch),
          { openTime: guard.target.openTime, source: guard.source })}))`);
    if (!mode.catchUpPage.more) {
      const page = mode.catchUpPage;
      plan.add(invalidRun + `EXISTS (SELECT 1 FROM articles a JOIN sources s ON s.id=a.source_id
        LEFT JOIN article_organizer_inputs i ON i.article_id=a.id WHERE a.is_deleted=0 AND a.issue_no=?
        AND (a.lottery_id=? OR (a.lottery_id IS NULL AND s.lottery_id=?)) AND ${historicalOrganizerBindingSql('a', 'a.source_column_id', '?',
          { openTime: guard.target.openTime, source: guard.source })}
        AND (a.id>? OR i.article_id IS NULL OR i.content_hash IS NOT a.content_hash OR i.updated_checkpoint_at<a.updated_at)
        AND a.id NOT IN (SELECT value FROM json_each(?)))`,
        [runId,currentIssue,now,currentIssue,LOTTERY_ID,LOTTERY_ID,guard.target.issueEpoch,page.fromCursor,JSON.stringify(page.articleIds)]);
    }
  }
  if (closure) {
    const guards = routing.guards.map((row) => [...row, runId]);
    const routeMatch = `FROM article_organizer_series d JOIN (${routing.closureSql ?? durableOrganizerClosureSql()}) h
      ON h.duplicate_id=d.id WHERE d.source_id=${jsonField(0)}
      AND d.column_id=${jsonField(1)} AND d.series_key=${jsonField(2)}`;
    plan.rows(guards, `UPDATE article_organizer_runs SET status='invalid' WHERE run_id IN
      (SELECT ${jsonField(5)} FROM json_each(?) j WHERE (SELECT h.operation_id ${routeMatch}) IS NOT ${jsonField(3)}
       OR (SELECT h.target_id ${routeMatch}) IS NOT ${jsonField(4)})`);
  }
  if (mode.expectedScopeVersion !== undefined) {
    plan.add("INSERT INTO article_organizer_runs(run_id,mode,status,current_issue,started_at) SELECT ?,'manual','invalid',?,? WHERE (SELECT updated_by FROM article_organizer_scope WHERE id=1) IS NOT ?",
      [runId, currentIssue, now, mode.expectedScopeVersion]);
  }
  if (mode.versionGuards?.length) {
    const guards = mode.versionGuards.map((row) => [row.id, row.seriesKey, row.updatedAt, runId]);
    plan.rows(guards, "UPDATE article_organizer_runs SET status='invalid' WHERE run_id IN (SELECT " + jsonField(3)
      + ' FROM json_each(?) j WHERE NOT EXISTS (SELECT 1 FROM article_organizer_series s WHERE s.id='
      + jsonField(0) + ' AND s.series_key=' + jsonField(1) + ' AND s.updated_at IS ' + jsonField(2) + '))');
  }

  const tombstones = new Map<string, string>();
  const inheritedTombstones = new Map<string, string>();
  const segmentBase = (key: string): string | undefined => {
    const separator = key.indexOf('|label:');
    return separator < 0 ? undefined : key.slice(0, separator);
  };
  if (view.historyAvailable) {
    const scopes = new Map<string, OrganizerKeyScope>();
    for (const r of results) scopes.set(JSON.stringify([r.sourceId,r.columnId,r.seriesKey]), r);
    for (const r of view.series) {
      const scope = { sourceId: Number(r.source_id), columnId: Number(r.column_id), seriesKey: String(r.series_key) };
      scopes.set(JSON.stringify([scope.sourceId,scope.columnId,scope.seriesKey]), scope);
    }
    const keys = [...scopes.values()].map((r) => [r.sourceId,r.columnId,r.seriesKey]);
    for (let offset = 0; offset < keys.length; offset += 1000) {
      const rows = await prepareD1BoundStatement(env.DB, `SELECT t.series_key,t.source_id,t.column_id,t.deleted_at
        FROM json_each(?) k CROSS JOIN article_organizer_tombstones t
        WHERE t.series_key=json_extract(k.value,'$[2]') AND t.source_id=json_extract(k.value,'$[0]')
          AND t.column_id=json_extract(k.value,'$[1]')`, [JSON.stringify(keys.slice(offset, offset + 1000))])
        .all<Record<string, unknown>>();
      for (const row of rows.results ?? []) tombstones.set(row.source_id + '|' + row.column_id + '|' + row.series_key, String(row.deleted_at));
    }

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
  // Only fetch evidence for possible aliases in the selected source/column/title
  // ranges. An exact key always wins and is never folded into another series.
  const aliasBase = (source: number, column: number, key: string, gameplay: string, direction: string) =>
    JSON.stringify([source,column,stableSeriesBaseKey(key),canonicalGameplayName(gameplay),direction]);
  const wantedAliases = new Set(active.filter((r) => r.recognitionStatus === 'recognized' && !seriesByKey.has(resultIdentity(r)))
    .map((r) => aliasBase(r.sourceId,r.columnId,r.seriesKey,r.gameplay,r.direction)));
  const pendingBases = new Set(active.filter((r) => r.recognitionStatus === 'recognized' && !seriesByKey.has(resultIdentity(r)))
    .map((r) => identity(r.sourceId, r.columnId, stableSeriesBaseKey(r.seriesKey))));
  const aliasRows = view.series.filter((r) => (r.recognition_status === 'recognized' && wantedAliases.has(
    aliasBase(Number(r.source_id),Number(r.column_id),String(r.series_key),String(r.gameplay),String(r.direction))))
    || ((r.gameplay === '待识别' || r.recognition_status === 'pending_review' || r.direction === '待核')
      && pendingBases.has(identity(r.source_id, r.column_id, stableSeriesBaseKey(String(r.series_key))))));
  const aliasIds = new Set(aliasRows.map((r) => Number(r.id)));
  // Alias proof covers the entire retained series. The normal persistence
  // view intentionally loads only the proposed window, so it cannot be used
  // for the all-record count and concurrent-change guards below.
  const aliasRecords = aliasIds.size ? await readRowsByInChunks<Record<string, unknown>>(env.DB,
    'SELECT id,series_id,issue_key,issue_no,issue_year,issue_epoch,mark,numbers_json,pick_text,source_label,article_id,updated_at FROM article_organizer_records',
    'series_id', [...aliasIds]) : [];
  const aliasRecordById = new Map(aliasRecords.map((r) => [Number(r.id),r]));
  const aliasEvidence = await readRowsByInChunks<Record<string, unknown>>(env.DB,
    'SELECT id,record_id,article_id,pick_text,direction FROM article_organizer_evidence', 'record_id', [...aliasRecordById.keys()]);
  const oldEvidence = new Map<number, OrganizerKeyEvidence[]>();
  const pushEvidence = (id: number, e: OrganizerKeyEvidence) => {
    const rows = oldEvidence.get(id) ?? [];
    rows.push(e);
    oldEvidence.set(id, rows);
  };
  const aliasById = new Map(aliasRows.map((r) => [Number(r.id),r]));
  for (const r of aliasRecords) {
    const s = aliasById.get(Number(r.series_id))!;
    // Include record-only observations and conflicts even without an evidence row.
    pushEvidence(Number(r.series_id), { articleId: null, issueKey: String(r.issue_key),
      pickText: String(r.pick_text ?? ''), sourceLabel: String(r.source_label ?? ''),
      direction: String(s.direction), conflict: r.mark === 'conflict' });
  }
  for (const e of aliasEvidence) {
    const r = aliasRecordById.get(Number(e.record_id));
    if (!r) continue;
    pushEvidence(Number(r.series_id), { articleId: e.article_id == null ? null : Number(e.article_id),
      issueKey: String(r.issue_key), pickText: String(e.pick_text ?? ''),
      sourceLabel: String(r.source_label ?? ''), direction: String(e.direction), conflict: r.mark === 'conflict' });
  }
  const oldIdentities: ExistingOrganizerKeyIdentity[] = aliasRows.map((r) => ({
    id: Number(r.id), sourceId: Number(r.source_id), columnId: Number(r.column_id), seriesKey: String(r.series_key),
    normalizedTitle: String(r.normalized_title), gameplay: String(r.gameplay), subPlay: String(r.sub_play ?? ''),
    direction: String(r.direction), recognitionStatus: String(r.recognition_status), evidence: oldEvidence.get(Number(r.id)) ?? [],
  }));
  const incomingIdentities: OrganizerKeyIdentity[] = active.map((r) => ({
    sourceId: r.sourceId, columnId: r.columnId, seriesKey: r.seriesKey, normalizedTitle: r.normalizedTitle,
    gameplay: r.gameplay, subPlay: r.subPlay, direction: r.direction, recognitionStatus: r.recognitionStatus,
    evidence: r.records.flatMap((record): OrganizerKeyEvidence[] => {
      const issueKey = record.issueKey ?? '';
      const common = { issueKey, pickText: record.pickText, sourceLabel: record.sourceLabel,
        direction: r.direction, conflict: record.mark === 'conflict' };
      return [{ ...common, articleId: null }, ...record.evidenceArticleIds.map((articleId) => {
        const article = articles.get(articleId);
        return { ...common, articleId, conflict: common.conflict || !article
          || article.sourceId !== r.sourceId || article.columnId !== r.columnId };
      })];
    }),
  }));
  const blockedScopes = [...active.map((r) => ({ sourceId: r.sourceId, columnId: r.columnId, seriesKey: r.seriesKey })),
    ...oldIdentities].filter((r) => tombstones.has(r.sourceId + '|' + r.columnId + '|' + r.seriesKey));
  const aliasPlans = planOrganizerSeriesKeyReuse(incomingIdentities, oldIdentities, blockedScopes, canonicalGameplayName);
  const legacyAliasProofs: Record<string, unknown>[] = [];
  if (mode.catchUp) {
    // A legacy series may have no raw articles in the input index, so the
    // evidence intersection used by the general alias planner is unavailable.
    // Reuse only a unique recognized identity whose key differs solely in a
    // canonical gameplay spelling. Never use this for pending or split keys.
    const legacyIds = new Set(aliasRecords.filter((r) => r.issue_year == null && r.issue_epoch == null
      && r.issue_key === String(r.issue_no) && r.mark !== 'missing').map((r) => Number(r.series_id)));
    const snapshots: Array<Record<string, unknown>> = [];
    const legacySeries = [...legacyIds];
    if (view.historyAvailable) for (let offset = 0; offset < legacySeries.length; offset += 1000) {
      const rows = await readCatchUpLegacyAliasSnapshots(env.DB, legacySeries.slice(offset, offset + 1000), currentIssue - 9, currentIssue - 1);
      snapshots.push(...rows);
    }
    for (const [index, next] of incomingIdentities.entries()) {
      if (next.recognitionStatus !== 'recognized' || seriesByKey.has(resultIdentity(active[index]))
        || aliasPlans.some((p) => p.incomingIndex === index)) continue;
      const compatible = oldIdentities.filter((old) => old.sourceId === next.sourceId && old.columnId === next.columnId
        && stableSeriesBaseKey(old.seriesKey) === stableSeriesBaseKey(next.seriesKey)
        && old.recognitionStatus === 'recognized' && old.direction === next.direction
        && canonicalGameplayName(old.gameplay) === canonicalGameplayName(next.gameplay));
      if (!compatible.some((old) => legacyIds.has(old.id))) continue;
      const old = compatible[0];
      const keyParts = old.seriesKey.split('|');
      const oldShape = structuralPlay(old.gameplay, old.subPlay), nextShape = structuralPlay(next.gameplay, next.subPlay);
      const uniqueIncoming = incomingIdentities.filter((r) => r.sourceId === next.sourceId && r.columnId === next.columnId
        && stableSeriesBaseKey(r.seriesKey) === stableSeriesBaseKey(next.seriesKey)
        && canonicalGameplayName(r.gameplay) === canonicalGameplayName(next.gameplay) && r.direction === next.direction).length === 1;
      if (compatible.length !== 1 || !uniqueIncoming || tombstones.has(old.sourceId + '|' + old.columnId + '|' + old.seriesKey)
        || flat(old.normalizedTitle) !== flat(next.normalizedTitle) || keyParts.at(-1) !== next.direction
        || flat(canonicalGameplayName(keyParts.at(-2) ?? '')) !== flat(canonicalGameplayName(next.gameplay))
        || !(clean(old.subPlay) === clean(next.subPlay) || (oldShape !== undefined && oldShape === nextShape)))
        throw new Error('article_organizer_catchup_series_identity_ambiguous');
      const proof = snapshots.find((s) => Number(s.series_id) === old.id && Number(s.source_id) === next.sourceId
        && Number(s.column_id) === next.columnId && s.direction === next.direction
        && flat(normalizeOrganizerTitle(String(s.raw_title), rules)) === flat(next.normalizedTitle));
      if (!proof) throw new Error('article_organizer_catchup_series_identity_unproven');
      legacyAliasProofs.push(proof);
      aliasPlans.push({ incomingIndex: index, existingId: old.id, persistedKey: old.seriesKey });
    }
  }
  if (legacyAliasProofs.length) {
    const fields = ['id','record_id','source_id','column_id','issue_key','issue_no','issue_year','issue_epoch',
      'raw_title','pick_text','numbers_json','direction'];
    plan.rows(legacyAliasProofs.map((s) => [...fields.map((field) => s[field] ?? null),runId]),
      "UPDATE article_organizer_runs SET status='invalid' WHERE run_id IN (SELECT " + jsonField(fields.length)
      + ' FROM json_each(?) j WHERE NOT EXISTS (SELECT 1 FROM article_organizer_evidence_snapshots e WHERE '
      + fields.map((field, index) => 'e.' + field + ' IS ' + jsonField(index)).join(' AND ') + '))');
  }
  const aliasPlanByIndex = new Map(aliasPlans.map((p) => [p.incomingIndex,p]));
  const usedIds = new Set(active.map((result) => Number(seriesByKey.get(resultIdentity(result))?.id ?? 0)).filter(Boolean));
  const baseCounts = new Map<string, number>();
  for (const result of active) {
    const base = identity(result.sourceId, result.columnId, stableSeriesBaseKey(result.seriesKey));
    baseCounts.set(base, (baseCounts.get(base) ?? 0) + 1);
  }
  const renames: unknown[][] = [];
  const legacyAliasIds = new Set(aliasRecords.filter((r) => r.issue_year == null && r.issue_epoch == null
    && r.issue_key === String(r.issue_no) && r.mark !== 'missing').map((r) => Number(r.series_id)));
  for (const [index, result] of active.entries()) {
    if (seriesByKey.has(resultIdentity(result))) continue;
    // A split cannot assign the old ID to an arbitrary child.
    if (segmentBase(result.seriesKey) && !mode.catchUp) continue;
    if (baseCounts.get(identity(result.sourceId, result.columnId, stableSeriesBaseKey(result.seriesKey))) !== 1) continue;
    const alias = aliasPlanByIndex.get(index);
    if (alias) {
      const existing = aliasById.get(alias.existingId);
      if (!existing || usedIds.has(alias.existingId)) throw new Error('article_organizer_alias_plan_conflict');
      usedIds.add(alias.existingId);
      seriesByKey.set(resultIdentity(result), existing);
      renames.push([alias.existingId, result.seriesKey, now]);
      continue;
    }
    if (segmentBase(result.seriesKey)) {
      if (mode.catchUp && aliasRows.some((row) => legacyAliasIds.has(Number(row.id))
        && row.recognition_status === 'pending_review' && Number(row.source_id) === result.sourceId
        && Number(row.column_id) === result.columnId && stableSeriesBaseKey(String(row.series_key)) === stableSeriesBaseKey(result.seriesKey)))
        throw new Error('article_organizer_catchup_series_identity_unproven');
      continue;
    }
    const pending = view.series.filter((row) => !usedIds.has(Number(row.id))
      && Number(row.source_id) === result.sourceId && Number(row.column_id) === result.columnId
      && (row.gameplay === '待识别' || row.recognition_status === 'pending_review' || row.direction === '待核')
      && stableSeriesBaseKey(String(row.series_key)) === stableSeriesBaseKey(result.seriesKey)
      && !tombstones.has(row.source_id + '|' + row.column_id + '|' + row.series_key));
    const sameBaseIncoming = active.filter((r) => r.sourceId === result.sourceId && r.columnId === result.columnId
      && stableSeriesBaseKey(r.seriesKey) === stableSeriesBaseKey(result.seriesKey));
    const legacy = pending.length === 1 && sameBaseIncoming.length === 1 && result.recognitionStatus === 'recognized'
      && !tombstones.has(result.sourceId + '|' + result.columnId + '|' + result.seriesKey)
      && hasPendingOrganizerReuseEvidence(oldIdentities.find((row) => row.id === Number(pending[0].id))!, incomingIdentities[index])
      ? pending[0] : undefined;
    if (legacy) {
      usedIds.add(Number(legacy.id));
      seriesByKey.set(resultIdentity(result), legacy);
      renames.push([legacy.id, result.seriesKey, now]);
    } else if (mode.catchUp && pending.some((row) => legacyAliasIds.has(Number(row.id)))) {
      throw new Error('article_organizer_catchup_series_identity_unproven');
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
      segmentBase(result.seriesKey) ? inheritedTombstones.get(result.sourceId + '|' + result.columnId + '|' + segmentBase(result.seriesKey)) ?? null : null,
      existing ? tombstones.get(result.sourceId + '|' + result.columnId + '|' + existing.series_key) ?? null : null];
  });
  const tombstoneGuard = view.historyAvailable
    ? ' OR (SELECT t.deleted_at FROM article_organizer_tombstones t WHERE t.source_id=' + jsonField(0)
      + ' AND t.column_id=' + jsonField(1) + ' AND t.series_key=' + jsonField(2) + ') IS NOT ' + jsonField(7)
      + ' OR (' + jsonField(9) + ' IS NOT NULL AND (SELECT MAX(t.deleted_at) FROM article_organizer_tombstones t'
      + ' WHERE t.source_id=' + jsonField(0) + ' AND t.column_id=' + jsonField(1)
      + ' AND t.series_key>=' + jsonField(9) + " || '|' AND t.series_key<" + jsonField(9)
      + " || '}' AND instr(t.series_key,'|label:')=0) IS NOT " + jsonField(10) + ')'
      + ' OR (' + jsonField(5) + ' IS NOT NULL AND (SELECT t.deleted_at FROM article_organizer_tombstones t WHERE t.source_id='
      + jsonField(0) + ' AND t.column_id=' + jsonField(1) + ' AND t.series_key=' + jsonField(5) + ') IS NOT ' + jsonField(11) + ')'
    : '';
  plan.rows(identityGuards, "UPDATE article_organizer_runs SET status='invalid' WHERE run_id IN (SELECT " + jsonField(8)
    + ' FROM json_each(?) j WHERE ' + plannedSeriesId() + ' IS NOT ' + jsonField(3)
    + ' OR (' + jsonField(4) + ' IS NOT NULL AND (SELECT t.updated_at FROM article_organizer_series t WHERE t.id='
    + jsonField(4) + ' AND t.source_id=' + jsonField(0) + ' AND t.column_id=' + jsonField(1)
    + ' AND t.series_key=' + jsonField(5) + ') IS NOT ' + jsonField(6) + ')' + tombstoneGuard + ')');
  // Alias proofs depend on the whole sibling set and on record/evidence
  // contents, which can change without updating the series timestamp.
  if (aliasPlans.length) {
    const selectedIds = new Set(aliasPlans.map((p) => p.existingId));
    const siblingGuards = aliasPlans.map((p) => {
      const target = aliasById.get(p.existingId)!;
      const base = stableSeriesBaseKey(String(target.series_key));
      const siblings = view.series.filter((s) => Number(s.source_id) === Number(target.source_id)
        && Number(s.column_id) === Number(target.column_id)
        && (s.series_key === base || String(s.series_key).startsWith(base + '|')));
      return [target.source_id,target.column_id,base,siblings.map((s) => [s.id,s.series_key,s.updated_at,
        s.gameplay,s.sub_play,s.direction,s.recognition_status]),runId];
    });
    const siblingMatch = visibleOrganizerSeries('s', closure) + ' AND s.source_id=' + jsonField(0) + ' AND s.column_id=' + jsonField(1)
      + ' AND (s.series_key=' + jsonField(2) + ' OR (s.series_key>=' + jsonField(2)
      + " || '|' AND s.series_key<" + jsonField(2) + " || '}'))";
    plan.rows(siblingGuards, "UPDATE article_organizer_runs SET status='invalid' WHERE run_id IN (SELECT " + jsonField(4)
      + ' FROM json_each(?) j WHERE (SELECT COUNT(*) FROM article_organizer_series s WHERE ' + siblingMatch
      + ")<>json_array_length(" + jsonField(3) + ") OR EXISTS (SELECT 1 FROM json_each(j.value,'$[3]') k"
      + " WHERE NOT EXISTS (SELECT 1 FROM article_organizer_series s WHERE s.id=json_extract(k.value,'$[0]')"
      + " AND s.series_key IS json_extract(k.value,'$[1]') AND s.updated_at IS json_extract(k.value,'$[2]')"
      + " AND s.gameplay IS json_extract(k.value,'$[3]') AND s.sub_play IS json_extract(k.value,'$[4]')"
      + " AND s.direction IS json_extract(k.value,'$[5]') AND s.recognition_status IS json_extract(k.value,'$[6]'))))");
    const selectedRecords = aliasRecords.filter((r) => selectedIds.has(Number(r.series_id)));
    const selectedRecordIds = new Set(selectedRecords.map((r) => Number(r.id)));
    const selectedEvidence = aliasEvidence.filter((e) => selectedRecordIds.has(Number(e.record_id)));
    const evidenceCounts = new Map<number, number>();
    for (const e of selectedEvidence) evidenceCounts.set(Number(e.record_id), (evidenceCounts.get(Number(e.record_id)) ?? 0) + 1);
    const recordCounts = new Map<number, number>();
    for (const r of selectedRecords) recordCounts.set(Number(r.series_id), (recordCounts.get(Number(r.series_id)) ?? 0) + 1);
    plan.rows([...selectedIds].map((id) => [id,recordCounts.get(id) ?? 0,runId]),
      "UPDATE article_organizer_runs SET status='invalid' WHERE run_id IN (SELECT " + jsonField(2)
      + ' FROM json_each(?) j WHERE (SELECT COUNT(*) FROM article_organizer_records r WHERE r.series_id=' + jsonField(0) + ')<>' + jsonField(1) + ')');
    plan.rows(selectedRecords.map((r) => [r.id,r.series_id,r.issue_key,r.mark,r.pick_text,r.source_label,r.article_id ?? null,
      r.updated_at,evidenceCounts.get(Number(r.id)) ?? 0,runId]),
      "UPDATE article_organizer_runs SET status='invalid' WHERE run_id IN (SELECT " + jsonField(9)
      + ' FROM json_each(?) j WHERE NOT EXISTS (SELECT 1 FROM article_organizer_records r WHERE r.id=' + jsonField(0)
      + ' AND r.series_id IS ' + jsonField(1) + ' AND r.issue_key IS ' + jsonField(2) + ' AND r.mark IS ' + jsonField(3)
      + ' AND r.pick_text IS ' + jsonField(4) + ' AND r.source_label IS ' + jsonField(5) + ' AND r.article_id IS ' + jsonField(6)
      + ' AND r.updated_at IS ' + jsonField(7) + ') OR (SELECT COUNT(*) FROM article_organizer_evidence e WHERE e.record_id='
      + jsonField(0) + ')<>' + jsonField(8) + ')');
    plan.rows(selectedEvidence.map((e) => [e.id,e.record_id,e.article_id ?? null,e.pick_text,e.direction,runId]),
      "UPDATE article_organizer_runs SET status='invalid' WHERE run_id IN (SELECT " + jsonField(5)
      + ' FROM json_each(?) j WHERE NOT EXISTS (SELECT 1 FROM article_organizer_evidence e WHERE e.id=' + jsonField(0)
      + ' AND e.record_id IS ' + jsonField(1) + ' AND e.article_id IS ' + jsonField(2)
      + ' AND e.pick_text IS ' + jsonField(3) + ' AND e.direction IS ' + jsonField(4) + '))');
  }
  plan.rows(renames, 'UPDATE article_organizer_series AS s SET series_key=' + jsonField(1) + ',updated_at=' + jsonField(2)
    + ' FROM json_each(?) j WHERE s.id=' + jsonField(0));

  if (mode.versionSeriesKeys?.length) {
    const selected = new Set(mode.versionSeriesKeys);
    const rebuiltIds = new Set(active.map((result) => Number(seriesByKey.get(resultIdentity(result))?.id ?? 0)));
    const unresolved = view.series.filter((row) => selected.has(String(row.series_key)) && !rebuiltIds.has(Number(row.id)))
      .map((row) => [row.id, row.updated_at, runId, now]);
    plan.rows(unresolved, "UPDATE article_organizer_runs SET status='invalid' WHERE run_id IN (SELECT " + jsonField(2)
      + ' FROM json_each(?) j WHERE NOT EXISTS (SELECT 1 FROM article_organizer_series s WHERE s.id='
      + jsonField(0) + ' AND s.updated_at IS ' + jsonField(1) + '))');
    plan.rows(unresolved, "UPDATE article_organizer_series AS s SET recognition_status='pending_review',is_ready=0,"
      + "reason='旧系列无法重算，年度身份待核验',updated_at=" + jsonField(3)
      + " FROM json_each(?) j WHERE s.id=" + jsonField(0)
      + " AND (s.recognition_status<>'pending_review' OR s.is_ready<>0 OR s.reason IS NOT '旧系列无法重算，年度身份待核验')");
  }

  const recordsBySeries = new Map<number, Map<string, Record<string, unknown>>>();
  for (const row of view.records) {
    const id = Number(row.series_id);
    const records = recordsBySeries.get(id) ?? new Map<string, Record<string, unknown>>();
    records.set(String(row.issue_key), row);
    recordsBySeries.set(id, records);
  }
  if (mode.catchUp && currentIssue >= 10) {
    // The window projection depends on saved records, including legacy keys.
    // Fence both changes and newly inserted rows before writing its counts.
    const windowRows = view.records.filter((r) => Number(r.issue_no) >= currentIssue - 9 && Number(r.issue_no) <= currentIssue);
    const counts = new Map<number, number>();
    for (const row of windowRows) counts.set(Number(row.series_id), (counts.get(Number(row.series_id)) ?? 0) + 1);
    const ids = [...new Set(active.map((r) => Number(seriesByKey.get(resultIdentity(r))?.id ?? 0)).filter(Boolean))];
    plan.rows(ids.map((id) => [id, counts.get(id) ?? 0, currentIssue - 9, currentIssue, runId]),
      "UPDATE article_organizer_runs SET status='invalid' WHERE run_id IN (SELECT " + jsonField(4)
      + ' FROM json_each(?) j WHERE (SELECT COUNT(*) FROM article_organizer_records r WHERE r.series_id=' + jsonField(0)
      + ' AND r.issue_no BETWEEN ' + jsonField(2) + ' AND ' + jsonField(3) + ')<>' + jsonField(1) + ')');
    const fields = ['id','series_id','issue_no','issue_key','issue_year','issue_epoch','article_id','mark','missing_kind',
      'numbers_json','pick_text','source_label','verification_status','verified_hit_count','evidence_json','updated_at'];
    plan.rows(windowRows.map((r) => [...fields.map((field) => r[field] ?? null),runId]),
      "UPDATE article_organizer_runs SET status='invalid' WHERE run_id IN (SELECT " + jsonField(fields.length)
      + ' FROM json_each(?) j WHERE NOT EXISTS (SELECT 1 FROM article_organizer_records r WHERE '
      + fields.map((field, index) => 'r.' + field + ' IS ' + jsonField(index)).join(' AND ') + '))');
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
  const frequencyChecks: unknown[][] = [];

  const frequencyDeletes: unknown[][] = [];
  const frequencyRows: unknown[][] = [];
  const recheckSeries: unknown[][] = [];
  const impactRefs: unknown[] = [...(mode.ruleImpactPage?.seriesIds ?? [])];
  const impactRebuiltIds = new Set<number>();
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
    if (mode.ruleImpactPage) {
      impactRefs.push(existing ? id : [proposed.sourceId,proposed.columnId,proposed.seriesKey]);
      if (existing) impactRebuiltIds.add(id);
    }
    const oldRecords = recordsBySeries.get(id) ?? new Map<string, Record<string, unknown>>();
    const oldStructure = existing ? structuralPlay(String(existing.gameplay ?? ''), String(existing.sub_play ?? '')) : undefined;
    const newStructure = structuralPlay(proposed.gameplay, proposed.subPlay);
    const structuralConflict = proposed.reason === STRUCTURAL_CONFLICT || existing?.reason === STRUCTURAL_CONFLICT
      || Boolean(existing && (oldStructure || newStructure) && oldStructure !== newStructure);
    if (structuralConflict) {
      if (proposed.currentArticleId) coveredArticles.add(proposed.currentArticleId);
      for (const record of proposed.records) for (const articleId of record.evidenceArticleIds) coveredArticles.add(articleId);
      if (existing) {
        if (existing.recognition_status !== 'conflict' || existing.reason !== STRUCTURAL_CONFLICT || Number(existing.is_ready) !== 0) {
          structuralQuarantines.push([id, now]);
          summary.updatedSeries++;
        } else summary.skippedSeries++;
      } else {
        summary.newSeries++;
        newSeries.push([proposed.sourceId,proposed.columnId,proposed.seriesKey,proposed.rawTitle,proposed.normalizedTitle,
        proposed.gameplay,'待核',proposed.direction,'conflict',STRUCTURAL_CONFLICT,proposed.currentArticleId ?? null,
        null,null,0,0,0,0,JSON.stringify(NUMBERS.map((number) => ({ number, count: 0 }))),0,now]);
      }
      recheckSeries.push([existing ? id : [proposed.sourceId,proposed.columnId,proposed.seriesKey]]);
      summary.stillIncomplete++;
      continue;
    }
    // A synthetic gap cannot invalidate a previously observed value. The
    // raw article may have been deleted or its year may no longer be known.
    // Match the complete stored key only and retain the original row verbatim.
    const preserved = new Set<string>();
    let legacyIdentityUnresolved = false;
    const catchUpWindow = mode.catchUp && currentIssue >= 10 ? mode.catchUp : undefined;
    const savedWindow = new Map<number, Record<string, unknown>>();
    if (catchUpWindow) {
      for (const row of oldRecords.values()) {
        const no = Number(row.issue_no);
        if (no < currentIssue - 9 || no > currentIssue) continue;
        if (row.issue_year != null && Number(row.issue_year) !== catchUpWindow.year) continue;
        const legacy = row.issue_year == null && row.issue_epoch == null && row.issue_key === String(no);
        const scoped = Number(row.issue_year) === catchUpWindow.year && row.issue_key === `${catchUpWindow.year}-${no}`;
        if ((!legacy && !scoped) || savedWindow.has(no) || (legacy && no === currentIssue))
          throw new Error('article_organizer_catchup_record_identity_ambiguous');
        savedWindow.set(no, row);
      }
    }
    const retain = (old: Record<string, unknown>): OrganizerIssueRecord => {
      const key = String(old.issue_key);
      preserved.add(key);
      if (catchUpWindow && old.issue_year == null && old.mark !== 'missing') legacyIdentityUnresolved = true;
      return { issueNo: Number(old.issue_no), issueKey: key,
        issueEpoch: old.issue_epoch == null ? undefined : Number(old.issue_epoch),
        issueYear: old.issue_year == null ? undefined : Number(old.issue_year),
        articleId: old.article_id == null ? undefined : Number(old.article_id),
        mark: old.mark as OrganizerIssueRecord['mark'],
        missingKind: old.missing_kind == null ? undefined : old.missing_kind as OrganizerIssueRecord['missingKind'],
        numbers: JSON.parse(String(old.numbers_json)), pickText: String(old.pick_text ?? ''),
        sourceLabel: String(old.source_label ?? ''), verificationStatus: old.verification_status as OrganizerIssueRecord['verificationStatus'],
        verifiedHitCount: old.verified_hit_count == null ? undefined : Number(old.verified_hit_count), evidenceArticleIds: [] };
    };
    const effectiveRecords = proposed.records.map((record): OrganizerIssueRecord => {
      let key = record.issueKey ?? String(record.issueNo);
      let preserveLegacy = false;
      const saved = savedWindow.get(record.issueNo);
      if (saved && record.issueNo < currentIssue && (saved.issue_year == null || (saved.mark !== 'missing' && record.mark === 'missing'))) {
        if (record.mark !== 'missing' && saved.mark !== 'missing' && (clean(String(saved.pick_text ?? '')) !== clean(record.pickText)
          || JSON.stringify(JSON.parse(String(saved.numbers_json))) !== JSON.stringify(record.numbers)))
          throw new Error('article_organizer_catchup_record_content_conflict');
        return retain(saved);
      }
      if (!oldRecords.has(key) && record.mark !== 'missing') {
        // Old keys may have been derived from archive_date. Do not rekey or
        // duplicate an existing observation on the strength of an issue number.
        const matches = [...oldRecords].filter(([, old]) => Number(old.issue_no) === record.issueNo && old.mark !== 'missing'
          && (record.issueYear == null || old.issue_year == null || Number(old.issue_year) === record.issueYear
            || (record.articleId != null && Number(old.article_id) === record.articleId)));
        if (matches.length > 1) throw new Error('article_organizer_legacy_identity_ambiguous');
        if (matches.length === 1) {
          const [oldKey, old] = matches[0];
          if (record.issueYear != null && old.issue_year != null && Number(old.issue_year) !== record.issueYear)
            throw new Error('article_organizer_legacy_identity_conflict');
          key = oldKey;
          legacyIdentityUnresolved = true;
          preserveLegacy = true;
          record = { ...record, issueKey: key };
        }
      }
      const old = oldRecords.get(key);
      if ((!preserveLegacy && record.mark !== 'missing') || !old || old.mark === 'missing') return record;
      return retain(old);
    });
    if (catchUpWindow) {
      const included = new Set(effectiveRecords.map((r) => r.issueNo));
      for (const [no, row] of savedWindow) if (!included.has(no)) effectiveRecords.push(retain(row));
    }
    // Only the proposed current prediction identifies the current issue.
    // A preserved legacy row may have a different key or an old prediction mark.
    const currentNumbers = new Set(effectiveRecords.flatMap((record, index) =>
      proposed.records[index]?.issueNo === currentIssue && proposed.records[index].mark === 'prediction'
        && record.mark === 'prediction' && proposed.records[index].numbers.length ? record.numbers : []));
    const result = preserved.size ? { ...proposed, records: effectiveRecords,
      ...(legacyIdentityUnresolved ? { ready: false, ...(catchUpWindow ? {} : { recognitionStatus: 'pending_review' as const }),
        reason: catchUpWindow ? proposed.reason ?? '旧期号键年度身份待核验' : '旧期号键年度身份待核验' } : {}),
      ...(catchUpWindow ? { windowSpan: effectiveRecords.length } : {}),
      realCount: effectiveRecords.filter((r) => r.mark !== 'missing').length,
      gapCount: effectiveRecords.filter((r) => r.mark === 'missing').length,
      ready: !legacyIdentityUnresolved && (proposed.ready || (proposed.windowSpan === 10 && !proposed.reason && proposed.direction !== '待核'
        && effectiveRecords.every((r) => r.mark !== 'missing') && effectiveRecords.some((r) => r.mark === 'prediction'))),
      frequency: NUMBERS.map((number) => ({ number, count: Number(currentNumbers.has(number)) }))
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
    const evicted = catchUpWindow ? [] : [...oldRecords].filter(([key, row]) => !keys.has(key) && row.mark === 'missing' && !protectedRecordIds.has(Number(row.id))).map(([, row]) => row);
    const oldFrequency = frequencyBySeries.get(id) ?? new Map<number, Record<string, unknown>>();
    const nextFrequency = new Map(result.frequency.filter((item) => item.count > 0).map((item) => [item.number, item.count]));
    const frequencyChanged = !existing || oldFrequency.size !== nextFrequency.size || [...nextFrequency].some(([number, count]) => {
      const old = oldFrequency.get(number);
      return !old || Number(old.count) !== count || old.gameplay !== result.gameplay || old.sub_play !== result.subPlay || old.direction !== result.direction;
    });
    const metadataChanged = !existing || Boolean(catchUpWindow && (
      (existing.first_issue ?? null) !== (result.records.length ? Math.min(...result.records.map((r) => r.issueNo)) : null)
      || (existing.last_issue ?? null) !== (result.records.length ? Math.max(...result.records.map((r) => r.issueNo)) : null))) || [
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
    const nextNumbers = nextFrequency;
    // Match the SQLite projection below, including zero counts and tie order.
    // A null payload leaves an existing series' stored JSON untouched.
    const frequencyJson = frequencyChanged
      ? JSON.stringify(NUMBERS.map((number) => ({ number, count: nextNumbers.get(number) ?? 0 }))
        .sort((a, b) => b.count - a.count || a.number - b.number)) : null;
    const seriesRow = [...keyRef,result.rawTitle,result.normalizedTitle,result.gameplay,result.subPlay,result.direction,result.recognitionStatus,
      result.reason ?? null,result.currentArticleId ?? null,result.records.length ? Math.min(...result.records.map((r) => r.issueNo)) : null,
      result.records.length ? Math.max(...result.records.map((r) => r.issueNo)) : null,result.windowSpan,result.realCount,result.gapCount,
      result.ready ? 1 : 0,frequencyJson,0,now];

    if (existing) updatedSeries.push([...seriesRow, Number(existing.id)]);
    else newSeries.push(seriesRow);
    for (const row of evicted) evictedRecords.push([row.id,runId]);
    for (const record of result.records) {
      const issueKey = record.issueKey ?? String(record.issueNo);
      if (!recordChanged(record)) continue;
      recordRows.push([ref,issueKey,record.issueNo,record.issueEpoch ?? null,record.issueYear ?? null,record.articleId ?? null,
        record.mark,record.missingKind ?? null,JSON.stringify(record.numbers),record.pickText,record.sourceLabel,
        record.verificationStatus,record.verifiedHitCount ?? null,JSON.stringify({ evidenceArticleIds: record.evidenceArticleIds }),now]);
    }
    const frequencyMetadataChanged = !!existing && (existing.gameplay !== result.gameplay
      || existing.sub_play !== result.subPlay || existing.direction !== result.direction);
    for (const number of oldFrequency.keys()) if (!nextNumbers.has(number)) frequencyDeletes.push([ref,number]);
    const changedNumbers = [...nextNumbers].filter(([number, count]) => frequencyMetadataChanged || Number(oldFrequency.get(number)?.count) !== count);
    if (changedNumbers.length) frequencyRows.push([ref,changedNumbers,now]);
    if (frequencyJson !== null) frequencyChecks.push([ref,runId]);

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
  const rawGuardRows = [...rawGuards.values()].map((a) => [a.id,a.sourceId,a.columnId,a.issueNo,a.sourceKey ?? null,
    a.contentHash,a.title,a.bodyText,a.sourceArticleId ?? '',a.sourceUrl ?? '',runId]);
  plan.rows(rawGuardRows, "UPDATE article_organizer_runs SET status='invalid' WHERE run_id IN (SELECT " + jsonField(10)
    + ' FROM json_each(?) j WHERE NOT EXISTS (SELECT 1 FROM articles a JOIN sources src ON src.id=a.source_id WHERE a.id=' + jsonField(0)
    + ' AND a.is_deleted=0 AND a.source_id=' + jsonField(1) + ' AND (a.source_column_id IS NULL OR a.source_column_id=' + jsonField(2) + ')'
    + " AND a.issue_no=" + jsonField(3) + " AND src.source_key IS " + jsonField(4)
    + " AND COALESCE(a.content_hash,'')=" + jsonField(5) + " AND COALESCE(a.title,'')=" + jsonField(6)
    + " AND COALESCE(a.body_text,'')=" + jsonField(7) + " AND COALESCE(a.source_article_id,'')=" + jsonField(8)
    + " AND COALESCE(a.source_url,'')=" + jsonField(9) + '))', true);
  if (mode.ruleImpactPage) {
    // Capture original statuses before any series or record writes in this
    // transaction. A rebuilt record may otherwise already have been demoted.
    const refs = [...new Map(impactRefs.map(ref => [JSON.stringify(ref), ref])).values()];
    plan.rows(refs.map(ref => [ref,runId,now]), `INSERT INTO audit_logs(action,actor,target_type,target_id,detail_json,created_at)
      SELECT 'article_organizer_rule_previous_draw','organizer','article_organizer_record',CAST(r.id AS TEXT),
        json_object('runId',${jsonField(1)},'status',r.verification_status,'hitCount',r.verified_hit_count,
          'updatedAt',r.updated_at),${jsonField(2)} FROM json_each(?) j
      JOIN article_organizer_records r ON r.series_id=${compactSeriesId()}
      WHERE r.verification_status IN ('verified_hit','verified_miss')`);
  }
  plan.rows(newSeries, 'INSERT INTO article_organizer_series(' + seriesColumns.join(',') + ') SELECT ' + jsonFields(0,20) + ' FROM json_each(?) j');
  const setSeries = seriesColumns.map((column, index) => index < 3 ? '' : column === 'frequency_json'
    ? column + '=COALESCE(' + jsonField(index) + ',s.frequency_json)' : column + '=' + jsonField(index)).filter(Boolean).join(',');

  // Existing rows already have a stable ID. Avoid resolving the natural key
  // again for every row while the transaction executes.
  plan.rows(updatedSeries, 'UPDATE article_organizer_series AS s SET ' + setSeries
    + ' FROM json_each(?) j WHERE s.id=CAST(' + jsonField(20) + ' AS INTEGER)');
  // Preserve the series ID, all records, frequency rows and snapshots. The
  // readiness/status gates exclude this series until its structure is reviewed.
  plan.rows(structuralQuarantines, "UPDATE article_organizer_series AS s SET recognition_status='conflict',is_ready=0,reason='"
    + STRUCTURAL_CONFLICT + "',updated_at=" + jsonField(1) + ' FROM json_each(?) j WHERE s.id=' + jsonField(0));
  plan.rows(splitParentQuarantines, "UPDATE article_organizer_series AS s SET recognition_status='conflict',is_ready=0,"
    + "reason='同源正文已按明确标签归集，保留复合历史记录',updated_at=" + jsonField(1) + ' FROM json_each(?) j WHERE s.id=' + jsonField(0));
  // Legacy structural repair is processed by the bounded version cursor.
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
  plan.rows(frequencyDeletes, 'DELETE FROM article_organizer_frequency WHERE (series_id,number) IN (SELECT '
    + compactSeriesId() + ',' + jsonField(1) + ' FROM json_each(?) j)');
  plan.rows(frequencyRows, 'INSERT INTO article_organizer_frequency(series_id,gameplay,sub_play,direction,number,count,updated_at) SELECT '
    + "s.id,s.gameplay,s.sub_play,s.direction,json_extract(k.value,'$[0]'),json_extract(k.value,'$[1]')," + jsonField(2)
    + " FROM json_each(?) j JOIN article_organizer_series s ON s.id=" + compactSeriesId() + " JOIN json_each(j.value,'$[1]') k WHERE 1"
    + ' ON CONFLICT(series_id,number) DO UPDATE SET gameplay=excluded.gameplay,sub_play=excluded.sub_play,'
    + 'direction=excluded.direction,count=excluded.count,updated_at=excluded.updated_at'
    + ' WHERE article_organizer_frequency.gameplay IS NOT excluded.gameplay OR article_organizer_frequency.sub_play IS NOT excluded.sub_play'
    + ' OR article_organizer_frequency.direction IS NOT excluded.direction OR article_organizer_frequency.count IS NOT excluded.count');
  // Validate against the materialized frequency rows inside the same atomic
  // batch. A concurrent frequency-only edit must not leave a stale JSON view.
  // The invalid status violates the run CHECK and rolls back the whole batch.
  plan.rows(frequencyChecks, 'WITH RECURSIVE nums(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM nums WHERE n<49) '
    + "UPDATE article_organizer_runs SET status='invalid' WHERE run_id IN (SELECT " + jsonField(1)
    + ' FROM json_each(?) j WHERE NOT EXISTS (SELECT 1 FROM article_organizer_series s WHERE s.id=' + compactSeriesId()
    + ' AND s.frequency_json IS (SELECT json_group_array(json_object(\'number\',n,\'count\',cnt)) FROM '
    + '(SELECT n,COALESCE(f.count,0) AS cnt FROM nums LEFT JOIN article_organizer_frequency f ON f.series_id=s.id AND f.number=n ORDER BY cnt DESC,n))))');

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

  if (mode.ruleImpactPage) {
    // Every selected series is fenced even when its calculated values did not
    // change. Old draw workers must not be able to restore a pre-rule proof.
    const refs = [...new Map(impactRefs.map(ref => [JSON.stringify(ref), ref])).values()];
    const unrebuilt = mode.ruleImpactPage.seriesIds.filter(id => !impactRebuiltIds.has(id));
    const emptyFrequency = JSON.stringify(NUMBERS.map(number => ({ number, count: 0 })));
    plan.rows(unrebuilt.map(id => [id,emptyFrequency]), `UPDATE article_organizer_series AS s
      SET recognition_status='pending_review',is_ready=0,reason='规则变更后原系列待重新归类',
        frequency_json=${jsonField(1)} FROM json_each(?) j WHERE s.id=${jsonField(0)}`);
    plan.rows(unrebuilt.map(id => [id]), `DELETE FROM article_organizer_frequency WHERE series_id IN
      (SELECT ${jsonField(0)} FROM json_each(?) j)`);
    plan.rows(refs.map(ref => [ref,now]), `UPDATE article_organizer_series AS s SET updated_at=
      CASE WHEN s.updated_at=${jsonField(1)} THEN strftime('%Y-%m-%dT%H:%M:%fZ',${jsonField(1)},'+0.001 seconds')
        ELSE ${jsonField(1)} END FROM json_each(?) j WHERE s.id=${compactSeriesId()}`);
    const records = `SELECT r.id FROM json_each(?) j JOIN article_organizer_records r ON r.series_id=${compactSeriesId()}`;
    plan.rows(refs.map(ref => [ref,now]), `UPDATE article_organizer_records AS r SET verification_status='unverified',
      verified_hit_count=NULL,updated_at=${jsonField(1)} FROM json_each(?) j WHERE r.series_id=${compactSeriesId()}
      AND r.verification_status IN ('verified_hit','verified_miss')`);
    plan.rows(refs.map(ref => [ref]), `UPDATE article_organizer_draw_pre_evidence SET valid=0 WHERE record_id IN (${records})`);
    plan.rows(refs.map(ref => [ref]), `UPDATE article_organizer_draw_checks SET evidence_valid=0 WHERE record_id IN (${records})`);
    for (const ref of refs) recheckSeries.push([ref]);
  }

  if (drawCheckpointsAvailable) {
    // A series update also changes the version used by every historical
    // draw check in that series, including records outside the current window.
    const invalidations = recheckSeries.map(([ref]) => [ref, 'organizer:' + runId, LOTTERY_ID]);
    plan.rows(invalidations, `INSERT INTO draw_recheck_checkpoints(issue_id,draw_updated_at,corroboration_count,corroboration_updated_at,checked_at)
      SELECT DISTINCT d.id,'organizer_invalidated',0,NULL,${jsonField(1)} FROM json_each(?) j
      CROSS JOIN article_organizer_series s ON s.id=${compactSeriesId()}
      CROSS JOIN article_organizer_records r ON r.series_id=s.id
      CROSS JOIN issues d ON d.issue_no=r.issue_no AND (r.issue_year IS NULL OR d.issue_year=r.issue_year)
      WHERE d.lottery_id=${jsonField(2)} AND d.issue_year BETWEEN 2000 AND 2100
      ON CONFLICT(issue_id) DO UPDATE SET draw_updated_at=excluded.draw_updated_at,corroboration_count=0,
        corroboration_updated_at=NULL,checked_at=excluded.checked_at`);
  }
  if (drawPendingAvailable) {
    // A changed series can have historical records outside the current window.
    // Queue those records in the same transaction as their checkpoint invalidation.
    plan.rows(recheckSeries.map(([ref]) => [ref, now, LOTTERY_ID]), `INSERT INTO draw_recheck_pending_records(record_id,issue_no,queued_at,reason)
      SELECT r.id,r.issue_no,${jsonField(1)},'organizer' FROM json_each(?) j
      CROSS JOIN article_organizer_series s ON s.id=${compactSeriesId()}
      CROSS JOIN article_organizer_records r ON r.series_id=s.id CROSS JOIN sources src ON src.id=s.source_id
      LEFT JOIN articles a ON a.id=r.article_id WHERE s.recognition_status='recognized' AND r.mark='observed'
      AND r.verification_status IN ('unverified','verified_hit','verified_miss')
      AND COALESCE(a.lottery_id,src.lottery_id)=${jsonField(2)}
      ON CONFLICT(record_id) DO UPDATE SET queued_at=excluded.queued_at,reason=excluded.reason`);
  }

  const checkpointFields = ['article_id','source_id','column_id','issue_no','content_hash','series_key','is_comment','is_pure_image','is_eligible','updated_checkpoint_at','issue_key','issue_epoch','issue_year'];
  const candidateById = new Map(candidates.map(a => [a.id, a]));
  const checkpoints = buildOrganizerInputCheckpoints(candidates, active, rules)
    .filter((row) => !row.isEligible || coveredArticles.has(row.articleId))
    .map((row) => {
      const updated = candidateById.get(row.articleId)?.updatedAt ?? '';
      return [row.articleId,row.sourceId,row.columnId,row.issueNo,row.contentHash,row.seriesKey,row.isComment,row.isPureImage,row.isEligible,
        updated > now ? updated : now,row.issueKey,row.issueEpoch ?? null,row.issueYear ?? null,runId,updated];
    })
    .filter((row) => {
      const old = inputRows.get(Number(row[0]));
      return !old || String(old.updated_checkpoint_at ?? '') < String(row[14])
        || checkpointFields.some((field, index) => index !== 9 && old[field] !== row[index]);
    });
  // A changed or removed raw article must be read again before its checkpoint
  // can advance. The invalid status aborts the whole transaction.
  plan.rows(checkpoints, "UPDATE article_organizer_runs SET status='invalid' WHERE run_id IN (SELECT " + jsonField(13)
    + ' FROM json_each(?) j WHERE NOT EXISTS (SELECT 1 FROM articles a WHERE a.id=' + jsonField(0)
    + " AND a.is_deleted=0 AND a.source_id=" + jsonField(1) + ' AND (a.source_column_id IS NULL OR a.source_column_id='
    + jsonField(2) + ") AND COALESCE(a.content_hash,'')=" + jsonField(4)
    + " AND COALESCE(a.updated_at,'')=" + jsonField(14) + '))');
  const checkpointColumns = ['article_id','source_id','column_id','issue_no','content_hash','series_key','is_comment','is_pure_image','is_eligible','updated_checkpoint_at','issue_key','issue_epoch','issue_year'];
  const checkpointUpdate = checkpointColumns.slice(1).map((column) => column + '=excluded.' + column).join(',');
  const checkpointChanged = checkpointColumns.slice(1).filter((column) => column !== 'updated_checkpoint_at')
    .map((column) => 'article_organizer_inputs.' + column + ' IS NOT excluded.' + column).join(' OR ');
  plan.rows(checkpoints, 'INSERT INTO article_organizer_inputs(' + checkpointColumns.join(',') + ') SELECT ' + jsonFields(0,13)
    + ' FROM json_each(?) j WHERE 1 ON CONFLICT(article_id) DO UPDATE SET ' + checkpointUpdate + ' WHERE ' + checkpointChanged
    + ' OR article_organizer_inputs.updated_checkpoint_at < excluded.updated_checkpoint_at');
  if (mode.full) {
    plan.add('DELETE FROM article_organizer_inputs WHERE NOT EXISTS (SELECT 1 FROM articles a WHERE a.id=article_organizer_inputs.article_id AND a.is_deleted=0)');
  } else {
    // Incremental change detection already identified these article IDs. Avoid
    // scanning every checkpoint and snapshot for each ordinary organization.
    const touchedIds = [...new Set(mode.affectedArticleIds ?? [])].filter((id) => Number.isSafeInteger(id) && id > 0);
    plan.rows(touchedIds.map((id) => [id]), 'DELETE FROM article_organizer_inputs WHERE article_id IN (SELECT json_extract(value,\'$[0]\') FROM json_each(?))'
      + ' AND NOT EXISTS (SELECT 1 FROM articles a WHERE a.id=article_organizer_inputs.article_id AND a.is_deleted=0)');
  }
  if (view.historyAvailable) {
    if (mode.full) {
      plan.add('UPDATE article_organizer_evidence_snapshots SET raw_article_deleted=1 WHERE raw_article_deleted=0 AND article_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM articles a WHERE a.id=article_organizer_evidence_snapshots.article_id AND a.is_deleted=0)');
    } else {
      const touchedIds = [...new Set(mode.affectedArticleIds ?? [])].filter((id) => Number.isSafeInteger(id) && id > 0);
      plan.rows(touchedIds.map((id) => [id]), 'UPDATE article_organizer_evidence_snapshots SET raw_article_deleted=1'
        + ' WHERE article_id IN (SELECT json_extract(value,\'$[0]\') FROM json_each(?)) AND raw_article_deleted=0'
        + ' AND NOT EXISTS (SELECT 1 FROM articles a WHERE a.id=article_organizer_evidence_snapshots.article_id AND a.is_deleted=0)');
    }
    plan.rows(retire, 'DELETE FROM article_organizer_tombstones WHERE EXISTS (SELECT 1 FROM json_each(?) j WHERE source_id=' + jsonField(0)
      + ' AND column_id=' + jsonField(1) + ' AND series_key=' + jsonField(2) + ')');
  }
  // A catch-up page is not a published scope. Reconcile the complete scope
  // once, in the final page's transaction, rather than scanning every input
  // and series for each checkpoint. Until then readers retain the last
  // reconciled scope. A failed final transaction leaves the cursor intact.
  const deferScope = Boolean(mode.catchUpPage?.more);
  // A full reprocess already materializes both the ordered window and current
  // frequency. Do not restart the frequency migration on the next manual run.
  const scopeVersion = mode.full ? ORGANIZER_FREQUENCY_VERSION : mode.scopeVersion;
  if (!mode.ruleImpactPage && !deferScope) plan.add('INSERT INTO article_organizer_scope(id,raw_materials,valid_text_materials,excluded_image_materials,excluded_comment_materials,recognized_gameplay_count,series_count,ready_series_count,insufficient_series_count,pending_recognition_series_count,updated_at,updated_by) '
    + 'SELECT 1,COALESCE(m.rawMaterials,0),COALESCE(m.validTextMaterials,0),COALESCE(m.excludedImageMaterials,0),COALESCE(m.excludedCommentMaterials,0),COALESCE(s.recognizedGameplayCount,0),s.seriesCount,COALESCE(s.readySeriesCount,0),COALESCE(s.insufficientSeriesCount,0),COALESCE(s.pendingRecognitionSeriesCount,0),?,'
    + (scopeVersion !== undefined ? '?' : 'COALESCE((SELECT updated_by FROM article_organizer_scope WHERE id=1),?)') + ' FROM ('
    + ORGANIZER_MATERIAL_SCOPE_SQL + ') m CROSS JOIN (' + organizerSeriesScopeSql(closure) + ') s WHERE 1 '
    + 'ON CONFLICT(id) DO UPDATE SET raw_materials=excluded.raw_materials,valid_text_materials=excluded.valid_text_materials,excluded_image_materials=excluded.excluded_image_materials,excluded_comment_materials=excluded.excluded_comment_materials,recognized_gameplay_count=excluded.recognized_gameplay_count,series_count=excluded.series_count,ready_series_count=excluded.ready_series_count,insufficient_series_count=excluded.insufficient_series_count,pending_recognition_series_count=excluded.pending_recognition_series_count,updated_at=excluded.updated_at,updated_by=excluded.updated_by '
    + 'WHERE article_organizer_scope.raw_materials IS NOT excluded.raw_materials OR article_organizer_scope.valid_text_materials IS NOT excluded.valid_text_materials OR article_organizer_scope.excluded_image_materials IS NOT excluded.excluded_image_materials OR article_organizer_scope.excluded_comment_materials IS NOT excluded.excluded_comment_materials OR article_organizer_scope.recognized_gameplay_count IS NOT excluded.recognized_gameplay_count OR article_organizer_scope.series_count IS NOT excluded.series_count OR article_organizer_scope.ready_series_count IS NOT excluded.ready_series_count OR article_organizer_scope.insufficient_series_count IS NOT excluded.insufficient_series_count OR article_organizer_scope.pending_recognition_series_count IS NOT excluded.pending_recognition_series_count OR article_organizer_scope.updated_by IS NOT excluded.updated_by',
    [now, scopeVersion ?? 'organizer-partial']);
  const scopeIndex = plan.statements.length;
  plan.add(mode.ruleImpactPage || deferScope ? `SELECT COALESCE((SELECT valid_text_materials FROM article_organizer_scope WHERE id=1),0) AS validTextMaterials,
    COALESCE((SELECT series_count FROM article_organizer_scope WHERE id=1),0) AS seriesCount` : ORGANIZER_PERSISTED_SCOPE_SQL);
  if (mode.ruleImpactPage) plan.statements.push(...prepareOrganizerRuleImpactProgress(env.DB, mode.ruleImpactPage, runId, now));

  const runSummary = JSON.stringify({ ...summary, ...(mode.ruleImpactPage ? { operation: 'rule_impact',
      processedSeries: mode.ruleImpactPage.seriesIds.length, impactScan: 0 } : {}),
      ...(mode.catchUp && mode.catchUpPage ? (mode.catchUpPage.more
        ? { operation: 'catch_up_page', _catchUp: { cursor: mode.catchUpPage.cursor, fromRunId: mode.catchUp.previousRunId,
          target: runIdentity, control: mode.catchUp.control } }
        : { operation: 'catch_up', _issueIdentity: mode.catchUp.publishIdentity,
          _catchUp: { cursor: mode.catchUpPage.cursor, target: runIdentity, control: mode.catchUp.control } })
        : mode.targetedOperation ? { operation: mode.targetedOperation } : mode.rolloverPage ? { operation: 'roll_window_page', _rollover: { ...mode.rolloverPage, target: runIdentity } }
        : { _issueIdentity: runIdentity }) });
  const completeRunSql = "UPDATE article_organizer_runs SET status='completed',current_issue=?,article_count=COALESCE((SELECT valid_text_materials FROM article_organizer_scope WHERE id=1),0),series_count=COALESCE((SELECT series_count FROM article_organizer_scope WHERE id=1),0),finished_at=?,error=NULL,change_summary_json=";
  if (mode.catchUp && mode.catchUpPage && !mode.catchUpPage.more) {
    // Sum only committed pages for this baseline and exact target. A later
    // catch-up of the same target keeps its already published totals.
    const fields = ['newSeries','updatedSeries','newHistoricalRecords','newCurrentRecords',
      'becameComplete','stillIncomplete','evictedRecords','skippedSeries','failedSeries'] as const;
    let previousTotals: Partial<OrganizerChangeSummary> = {};
    try {
      const previous = JSON.parse(mode.catchUp.previousSummary ?? '{}');
      if (previous.operation === 'catch_up' && compareOrganizerRunIdentities(previous._catchUp?.target, runIdentity) === 'same'
        && compareOrganizerRunIdentities(previous._catchUp?.control, mode.catchUp.control) === 'same') {
        previousTotals = Object.fromEntries(fields.map(field => [field,
          Number.isSafeInteger(previous[field]) && previous[field] >= 0 ? previous[field] : 0]));
      }
    } catch { /* An invalid prior summary cannot contribute totals. */ }
    const safeSummary = "CASE WHEN json_valid(change_summary_json) THEN change_summary_json ELSE '{}' END";
    const totals = fields.map(field => `COALESCE(SUM(CAST(json_extract(${safeSummary},'$.${field}') AS INTEGER)),0) AS ${field}`).join(',');
    const pairs = fields.map(field => `'$.${field}',? + totals.${field}`).join(',');
    plan.add(`WITH totals AS (SELECT ${totals} FROM article_organizer_runs
      WHERE status='completed' AND json_extract(${safeSummary},'$.operation')='catch_up_page'
        AND json_extract(${safeSummary},'$._catchUp.fromRunId') IS ?
        AND json_extract(${safeSummary},'$._catchUp.target.issueNo')=?
        AND json_extract(${safeSummary},'$._catchUp.target.issueEpoch')=?
        AND json_extract(${safeSummary},'$._catchUp.target.openTime')=?
        AND json_extract(${safeSummary},'$._catchUp.control.openTime')=?)
      ${completeRunSql}json_set(?,${pairs}) FROM totals WHERE run_id=? AND status='running'`,
      [mode.catchUp.previousRunId,currentIssue,runIdentity.issueEpoch,runIdentity.openTime,mode.catchUp.control.openTime,
        currentIssue,now,runSummary,...fields.map(field => summary[field] + (previousTotals[field] ?? 0)),runId]);
  } else if (mode.rolloverFinalFromRunId) {
    // Sum committed pages inside the final transaction. Only pages for this
    // baseline and exact target belong to this rollover. The final row keeps
    // _issueIdentity and is never included in the page sum.
    const fields = ['newSeries','updatedSeries','newHistoricalRecords','newCurrentRecords',
      'becameComplete','stillIncomplete','evictedRecords','skippedSeries','failedSeries'] as const;
    const safeSummary = "CASE WHEN json_valid(change_summary_json) THEN change_summary_json ELSE '{}' END";
    const totals = fields.map(field => `COALESCE(SUM(CAST(json_extract(${safeSummary},'$.${field}') AS INTEGER)),0) AS ${field}`).join(',');
    const pairs = fields.map(field => `'$.${field}',? + totals.${field}`).join(',');
    plan.add(`WITH totals AS (SELECT ${totals} FROM article_organizer_runs
      WHERE status='completed' AND json_extract(${safeSummary},'$.operation')='roll_window_page'
        AND json_extract(${safeSummary},'$._rollover.fromRunId')=?
        AND json_extract(${safeSummary},'$._rollover.target.issueNo')=?
        AND json_extract(${safeSummary},'$._rollover.target.issueEpoch')=?
        AND json_extract(${safeSummary},'$._rollover.target.openTime')=?)
      ${completeRunSql}json_set(?,${pairs}) FROM totals WHERE run_id=? AND status='running'`,
      [mode.rolloverFinalFromRunId,currentIssue,runIdentity.issueEpoch,runIdentity.openTime,
        currentIssue,now,runSummary,...fields.map(field => summary[field] ?? 0),runId]);
  } else {
    plan.add(completeRunSql + "? WHERE run_id=? AND status='running'", [currentIssue,now,runSummary,runId]);
  }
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

type OrganizerRunMode = 'manual' | 'reprocess' | 'automatic' | 'targeted' | 'repair' | 'rule_impact' | 'catch_up';

export interface OrganizerRunIssueIdentity {
  issueNo: number;
  issueEpoch: number;
  openTime: string;
}

type OrganizerCatchUpGuard = {
  control: OrganizerRunIssueIdentity;
  controlOpenTime: string;
  source: string;
  target: OrganizerRunIssueIdentity;
  year: number;
  cutoff: number;
  draws: OrganizerCatchUpDraw[];
  previousRunId: string | null;
  previousSummary: string | null;
  publishIdentity: OrganizerRunIssueIdentity;
};

type OrganizerCatchUpDraw = { id: number; issueYear: number; issueNo: number; drawDate: string;
  drawTime: string; source: string; numbers: string; updatedAt: string; sourceVerified: number };

type CompletedOrganizerRun = { runId: string; currentIssue: number; articleCount: number; seriesCount: number;
  finishedAt: string | null; startedAt: string | null; summary: string | null };

function lastCompletedOrganizerRunSql(columns: string): string {
  return `SELECT ${columns} FROM article_organizer_runs WHERE status='completed'
    AND (CASE WHEN json_valid(change_summary_json) THEN json_extract(change_summary_json,'$.operation') END) IS NOT 'snapshot_backfill'
    AND (CASE WHEN json_valid(change_summary_json) THEN json_extract(change_summary_json,'$.operation') END) IS NOT 'rule_impact'
    AND (CASE WHEN json_valid(change_summary_json) THEN json_extract(change_summary_json,'$.operation') END) IS NOT 'roll_window_page'
    AND (CASE WHEN json_valid(change_summary_json) THEN json_extract(change_summary_json,'$.operation') END) IS NOT 'catch_up_page'
    AND COALESCE((CASE WHEN json_valid(change_summary_json) THEN json_extract(change_summary_json,'$.operation') END),'') NOT IN ('targeted','repair')
    ORDER BY finished_at DESC, started_at DESC, rowid DESC LIMIT 1`;
}

async function readLastCompletedOrganizerRun(db: Env['DB']): Promise<CompletedOrganizerRun | null> {
  return db.prepare(lastCompletedOrganizerRunSql(`run_id AS runId,current_issue AS currentIssue,article_count AS articleCount,series_count AS seriesCount,
    finished_at AS finishedAt,started_at AS startedAt,change_summary_json AS summary`)).first<CompletedOrganizerRun>();
}

function trustedOrganizerDraw(source: string, year: number): boolean {
  return source === 'https://macaumarksix.com/api/macaujc2.com'
    || source === `https://history.macaumarksix.com/history/macaujc2/y/${year}`;
}

/** Catch-up uses persisted control and committed collection evidence only. It
 * never asks the live resolver to move the control plane backwards. */
async function readOrganizerCatchUpGuard(env: Pick<Env, 'DB' | 'CURRENT_ISSUE_API_URL'>): Promise<OrganizerCatchUpGuard> {
  const state = await env.DB.prepare(`SELECT issue_no AS issueNo,issue_epoch AS issueEpoch,open_time AS openTime,
    latest_draw_issue AS latestDrawIssue,source,status FROM collection_issue_state WHERE lottery_id=?`)
    .bind(LOTTERY_ID).first<Record<string, unknown>>();
  const control = validOrganizerRunIdentity(state);
  const authority = env.CURRENT_ISSUE_API_URL?.trim() || 'https://macaumarksix.com/api/macaujc2.com';
  if (!control || !state || state.status !== 'confirmed' || state.source !== authority || control.issueEpoch < 2
    || control.issueNo < 2 || Number(state.latestDrawIssue) !== control.issueNo - 1)
    throw new Error('article_organizer_catchup_control_unverified');
  const year = organizerBeijingYear(control.openTime), issueNo = control.issueNo - 1;
  const draws = await prepareD1BoundStatement(env.DB, `SELECT id,issue_year AS issueYear,issue_no AS issueNo,
    draw_date AS drawDate,draw_time AS drawTime,source_ref AS source,numbers_json AS numbers,updated_at AS updatedAt,
    source_verified AS sourceVerified FROM draw_results WHERE lottery_id=? AND issue_year=? AND issue_no IN (?,?) AND source_verified IN (0,1)`,
    [LOTTERY_ID, year, issueNo, issueNo - 1]).all<OrganizerCatchUpDraw>();
  const targetDraw = draws.results?.find(row => row.issueNo === issueNo);
  const precedingDraw = draws.results?.find(row => row.issueNo === issueNo - 1);
  const cutoff = organizerZonedTime(targetDraw?.drawTime), precedingTime = organizerZonedTime(precedingDraw?.drawTime);
  const validDraw = (row: OrganizerCatchUpDraw | undefined): row is OrganizerCatchUpDraw => {
    if (!row || !trustedOrganizerDraw(row.source, year) || row.source !== authority) return false;
    const time = organizerZonedTime(row.drawTime);
    return time !== undefined && row.drawDate === new Date(time + 8 * 3600000).toISOString().slice(0, 10)
      && row.drawDate.startsWith(`${year}-`);
  };
  if (!validDraw(targetDraw) || !validDraw(precedingDraw) || cutoff === undefined || precedingTime === undefined
    || precedingTime >= cutoff || cutoff !== Date.parse(control.openTime))
    throw new Error('article_organizer_catchup_draw_unverified');
  const newerArgs = [LOTTERY_ID,LOTTERY_ID,issueNo];
  const newer = await prepareD1BoundStatement(env.DB, `SELECT 1 FROM (${catchUpScopedArticleIdsSql('a.issue_no>?')}) LIMIT 1`,
    [...newerArgs,...newerArgs]).first();
  if (newer) throw new Error('article_organizer_catchup_newer_articles');
  const target = { issueNo, issueEpoch: control.issueEpoch - 1, openTime: new Date(precedingTime).toISOString() };
  const bindingArgs = [LOTTERY_ID,LOTTERY_ID,issueNo,control.issueEpoch - 1];
  const binding = await prepareD1BoundStatement(env.DB, `SELECT 1 FROM (${catchUpScopedArticleIdsSql(
    'a.issue_no=? AND ' + historicalOrganizerBindingSql('a', 'a.source_column_id', '?', { openTime: target.openTime, source: authority })
  )}) LIMIT 1`, [...bindingArgs,...bindingArgs]).first();
  if (!binding) throw new Error('article_organizer_catchup_binding_unverified');
  // Prove each selected page before writing; the final transaction checks
  // every target article, including rows inserted behind a saved cursor.
  const previous = await readLastCompletedOrganizerRun(env.DB);
  if (previous) {
    let recorded: OrganizerRunIssueIdentity | undefined;
    try { recorded = validOrganizerRunIdentity(JSON.parse(previous.summary ?? '{}')._issueIdentity); } catch { /* legacy run */ }
    // Never publish a historical window over a newer completed issue.
    if (previous.currentIssue > issueNo || (recorded && !['same', 'forward'].includes(compareOrganizerRunIdentities(recorded, target))))
      throw new Error('article_organizer_catchup_previous_identity_unverified');
  }
  return { control, controlOpenTime: String(state.openTime), source: authority, target, year, cutoff,
    draws: [targetDraw, precedingDraw], previousRunId: previous?.runId ?? null,
    previousSummary: previous?.summary ?? null, publishIdentity: target };
}

/** Read-only preview for the admin form; submission repeats every check. */
export async function readOrganizerCatchUpTarget(env: Pick<Env, 'DB' | 'CURRENT_ISSUE_API_URL'>, currentIssue: number | undefined): Promise<number | undefined> {
  if (!Number.isSafeInteger(currentIssue) || Number(currentIssue) < 1) return undefined;
  const guard = await readOrganizerCatchUpGuard(env);
  return guard.control.issueNo === currentIssue ? guard.target.issueNo : undefined;
}

function organizerOpenTime(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const match = value.trim().match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})?$/u);
  if (!match) return undefined;
  const dateCheck = new Date(match[1] + 'T00:00:00Z');
  if (!Number.isFinite(dateCheck.getTime()) || dateCheck.toISOString().slice(0, 10) !== match[1] ||
      Number(match[2].slice(0, 2)) > 23 || Number(match[2].slice(3, 5)) > 59 || Number(match[2].slice(6, 8)) > 59) return undefined;
  const time = Date.parse(match[1] + 'T' + match[2] + (match[3] ?? '') + (match[4] ?? '+08:00'));
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
}

function validOrganizerRunIdentity(value: unknown): OrganizerRunIssueIdentity | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const row = value as Partial<OrganizerRunIssueIdentity>;
  const openTime = organizerOpenTime(row.openTime);
  return Number.isSafeInteger(row.issueNo) && Number(row.issueNo) > 0 && Number(row.issueNo) <= 9999 &&
    Number.isSafeInteger(row.issueEpoch) && Number(row.issueEpoch) > 0 && openTime
    ? { issueNo: Number(row.issueNo), issueEpoch: Number(row.issueEpoch), openTime } : undefined;
}

function organizerBeijingYear(time: string): number {
  return new Date(Date.parse(time) + 8 * 3600000).getUTCFullYear();
}

/** The control epoch and source open time must both advance for a rollover.
 * The open time is a source timestamp, not an inferred issue year.
 */
export function compareOrganizerRunIdentities(previous: OrganizerRunIssueIdentity, current: OrganizerRunIssueIdentity): 'same' | 'forward' | 'regressed' | 'unproven' {
  const before = validOrganizerRunIdentity(previous), after = validOrganizerRunIdentity(current);
  if (!before || !after) return 'unproven';
  if (after.issueEpoch < before.issueEpoch || Date.parse(after.openTime) < Date.parse(before.openTime)) return 'regressed';
  if (after.issueEpoch === before.issueEpoch)
    return after.issueNo === before.issueNo && after.openTime === before.openTime ? 'same' : 'unproven';
  const oldYear = organizerBeijingYear(before.openTime), newYear = organizerBeijingYear(after.openTime);
  if (newYear < oldYear) return 'regressed';
  if (after.issueNo <= before.issueNo && newYear <= oldYear) return 'regressed';
  // The feed may move from today's draw to the next scheduled issue while
  // retaining the same latest-draw open time. A lower number needs a new year.
  if (after.issueNo <= before.issueNo && Date.parse(after.openTime) <= Date.parse(before.openTime)) return 'unproven';
  return 'forward';
}

async function readOrganizerRunIdentity(env: Pick<Env, 'DB' | 'CURRENT_ISSUE_API_URL' | 'WORKER_ENVIRONMENT'>): Promise<{ identity: OrganizerRunIssueIdentity; trustedDraw: boolean; windowPredecessor?: WindowControlPredecessor }> {
  const issueNo = await readEffectiveCurrentIssue(env);
  if (issueNo === undefined) throw new Error('current_issue_unavailable');
  const state = await env.DB.prepare(`SELECT issue_no AS issueNo,issue_epoch AS issueEpoch,open_time AS openTime,
    latest_draw_issue AS latestDrawIssue,status,source FROM collection_issue_state WHERE lottery_id=?`)
    .bind(LOTTERY_ID).first<Record<string, unknown>>();
  const identity = validOrganizerRunIdentity(state);
  if (!identity || state?.status !== 'confirmed' || !String(state.source ?? '').trim() || identity.issueNo !== issueNo)
    throw new Error('article_organizer_current_identity_unverified');
  // Match the configured authority used by resolveCurrentIssue. A nonempty
  // arbitrary source is insufficient to bootstrap a legacy run.
  const authority = env.CURRENT_ISSUE_API_URL?.trim() || 'https://macaumarksix.com/api/macaujc2.com';
  const trustedSource = state.source === authority && Number.isSafeInteger(state.latestDrawIssue) && Number(state.latestDrawIssue) > 0;
  const windowPredecessor = trustedSource ? { issueNo: Number(state.latestDrawIssue),
    drawDate: new Date(Date.parse(identity.openTime) + 8 * 3600000).toISOString().slice(0, 10) } : undefined;
  return { identity, trustedDraw: trustedSource && Number(state.latestDrawIssue) + 1 === identity.issueNo, windowPredecessor };
}

async function organizeArticlesInternal(env: Pick<Env, 'DB' | 'CURRENT_ISSUE_API_URL' | 'WORKER_ENVIRONMENT'>, runIdentity: OrganizerRunIssueIdentity, trustedDraw: boolean, windowPredecessor: WindowControlPredecessor | undefined, mode: OrganizerRunMode = 'manual', impactLimit = 1, catchUp?: OrganizerCatchUpGuard): Promise<OrganizerRunResult> {
  const currentIssue = runIdentity.issueNo;
  const runId = id(); const startedAt = nowIso();
  // `article_organizer_runs.mode` is constrained by the already-applied 0024
  // migration. Keep the new targeted execution path compatible with that
  // immutable schema; the resource event still records the requested mode.
  const persistedMode = mode === 'targeted' || mode === 'repair' || mode === 'rule_impact' || mode === 'catch_up' ? 'manual' : mode;
  // Only our atomic runs can be fenced by changing their status. Legacy
  // writers do not check that status before writing. Their age or a newer
  // completed run cannot prove that they stopped, so they block admission.
  const [, admission] = await env.DB.batch([
    env.DB.prepare(`UPDATE article_organizer_runs SET status='failed',finished_at=?,error='atomic_run_expired'
      WHERE status='running' AND error='atomic_pending_v1' AND julianday(started_at)<=julianday('now','-1 day')`).bind(startedAt),
    env.DB.prepare(`INSERT INTO article_organizer_runs(run_id,mode,status,current_issue,started_at,error)
      SELECT ?,?,'running',?,?,'atomic_pending_v1' WHERE NOT EXISTS
      (SELECT 1 FROM article_organizer_runs WHERE ${ORGANIZER_WRITER_RUNNING})`).bind(runId,persistedMode,currentIssue,startedAt),
  ]);
  if (!Number(admission.meta.changes ?? 0)) {
    const legacy = await env.DB.prepare("SELECT 1 FROM article_organizer_runs WHERE " + ORGANIZER_WRITER_RUNNING + " AND (error IS NULL OR error<>'atomic_pending_v1') LIMIT 1").first();
    return { runId, currentIssue, articleCount: 0, seriesCount: 0, completed: false,
      error: legacy ? 'article_organizer_legacy_writer_unverified' : 'article_organizer_already_running' };
  }
  let stage = 'read';
  try {
    // Read before loading rules. Every result commit checks this generation.
    // Ordinary organization does not consume or wait for the outbox.
    const initialRuleGate = await readOrganizerRuleImpactGate(env.DB);
    const impactPage = mode === 'rule_impact' ? await readOrganizerRuleImpactPage(env.DB, impactLimit) : undefined;
    const ruleGate = impactPage?.state ?? initialRuleGate;
    if (mode === 'catch_up') {
      if (!catchUp) throw new Error('article_organizer_catchup_guard_missing');
      const safeSummary = "CASE WHEN json_valid(change_summary_json) THEN change_summary_json ELSE '{}' END";
      const cursorPage = await prepareD1BoundStatement(env.DB, `SELECT json_extract(${safeSummary},'$._catchUp.cursor') AS cursor
        FROM article_organizer_runs WHERE status='completed' AND json_extract(${safeSummary},'$.operation')='catch_up_page'
        AND json_extract(${safeSummary},'$._catchUp.fromRunId') IS ?
        AND json_extract(${safeSummary},'$._catchUp.target.issueNo')=? AND json_extract(${safeSummary},'$._catchUp.target.issueEpoch')=?
        AND json_extract(${safeSummary},'$._catchUp.target.openTime')=? AND json_extract(${safeSummary},'$._catchUp.control.openTime')=?
        ORDER BY rowid DESC LIMIT 1`, [catchUp.previousRunId,currentIssue,runIdentity.issueEpoch,runIdentity.openTime,catchUp.control.openTime])
        .first<{ cursor: number }>();
      let completedCursor = 0;
      if (!cursorPage && catchUp.previousSummary) {
        try {
          const summary = JSON.parse(catchUp.previousSummary);
          if (summary.operation === 'catch_up' && compareOrganizerRunIdentities(summary._catchUp?.target, runIdentity) === 'same'
            && compareOrganizerRunIdentities(summary._catchUp?.control, catchUp.control) === 'same'
            && Number.isSafeInteger(summary._catchUp?.cursor) && summary._catchUp.cursor >= 0) completedCursor = summary._catchUp.cursor;
        } catch { /* An invalid cursor cannot authorize skipping work. */ }
      }
      const cursor = cursorPage ? Number(cursorPage.cursor) : completedCursor;
      if (!Number.isSafeInteger(cursor) || cursor < 0) throw new Error('article_organizer_catchup_cursor_invalid');
      const forward = await readCatchUpCandidatePage(env.DB, { lotteryId: LOTTERY_ID, issueNo: currentIssue,
        afterId: cursor, limit: 48 });
      let allIds = forward.ids;
      let hasMore = forward.hasMore;
      if (!hasMore && cursor > 0) {
        // Edits or inserts behind the durable ID cursor must be revisited.
        // Only scan the indexed target prefix after the forward pass ends.
        const dirtyArgs = [LOTTERY_ID,LOTTERY_ID,currentIssue,cursor];
        const dirtySql = catchUpScopedArticleIdsSql(
          'a.issue_no=? AND a.id<=? AND (i.article_id IS NULL OR i.content_hash IS NOT a.content_hash OR i.updated_checkpoint_at<a.updated_at)',
          'LEFT JOIN article_organizer_inputs i ON i.article_id=a.id');
        const dirty = await prepareD1BoundStatement(env.DB, `SELECT id FROM (${dirtySql}) ORDER BY id LIMIT 49`,
          [...dirtyArgs,...dirtyArgs]).all<{ id: number }>();
        const dirtyIds = (dirty.results ?? []).map(row => Number(row.id));
        if (allIds.length) hasMore = dirtyIds.length > 0;
        else { allIds = dirtyIds.slice(0,48); hasMore = dirtyIds.length > 48; }
      }
      const rules = await readRules(env);
      const catalog = await readOrganizerRuleCatalog(env);
      for (let size = Math.min(48, allIds.length);;) {
        const selected = allIds.slice(0, size);
        if (selected.length) {
          const unbound = await prepareD1BoundStatement(env.DB, `SELECT 1 FROM json_each(?) k WHERE NOT EXISTS (
            SELECT 1 FROM articles a WHERE a.id=k.value AND a.is_deleted=0 AND a.issue_no=?
            AND ${historicalOrganizerBindingSql('a', 'a.source_column_id', '?', { openTime: catchUp.target.openTime, source: catchUp.source })}) LIMIT 1`,
          [JSON.stringify(selected),currentIssue,catchUp.target.issueEpoch]).first();
          if (unbound) throw new Error('article_organizer_catchup_binding_unverified');
        }
        const targetArticles = selected.length ? await readArticles(env, currentIssue, { articleIds: selected }, catchUp) : [];
        const keys = [...new Set(targetArticles.filter(isEligibleOrganizerArticle).map(a => stableGroupKey(a, normalizeOrganizerTitle(a.title, rules))))];
        const recent = keys.length ? await readArticles(env, currentIssue, { recentSeriesKeys: keys }, catchUp) : [];
        const candidates = [...new Map([...recent, ...targetArticles].map(a => [a.id,a])).values()];
        const articles = candidates.filter(isEligibleOrganizerArticle);
        const knownSeriesKeys = await readKnownOrganizerKeys(env.DB, keys);
        const draws = await readDraws(env, currentIssue);
        const statuses = await readCollectionStatuses(env, currentIssue, articles.map(a => a.columnId));
        const results = organizeArticleRecords(articles, currentIssue, rules, draws, statuses, [], {
          entries: catalog.entries, fixedCatalog: catalog.catalog, attributeYear: catalog.activeYear,
          historicalCatchUp: true, knownSeriesKeys,
        }).filter(result => keys.includes(organizerCheckpointKey(result.seriesKey)));
        const more = hasMore || size < allIds.length;
        const nextCursor = Math.max(cursor, ...selected);
        stage = 'persist_catchup';
        try {
          const scope = await persistResultsWithRecovery(env, runId, results, currentIssue, articles.length, candidates, rules,
            { full: false, affectedSeriesKeys: [...keys,...knownSeriesKeys], affectedArticleIds: selected, ruleGate,
              catchUp, catchUpPage: { cursor: nextCursor, fromCursor: cursor, articleIds: selected, more } }, runIdentity);
          return { runId, currentIssue, articleCount: scope.validTextMaterials, seriesCount: scope.seriesCount,
            completed: !more, ...(more ? { pending: true } : {}) };
        } catch (error) {
          if (size > 1 && error instanceof Error && /article_organizer_atomic_(?:payload|row|batch|guard_payload)_too_large/u.test(error.message)) {
            size = Math.max(1, Math.floor(size / 2));
            continue;
          }
          throw error;
        }
      }
    }
    const finishImpactPage = async (): Promise<OrganizerRunResult> => {
      const statements = [prepareOrganizerRuleImpactFence(env.DB, ruleGate, runId)];
      if (impactPage && impactPage.kind !== 'idle') statements.push(...prepareOrganizerRuleImpactProgress(env.DB, impactPage, runId));
      statements.push(env.DB.prepare(`UPDATE article_organizer_runs SET status='completed',current_issue=?,
        article_count=COALESCE((SELECT valid_text_materials FROM article_organizer_scope WHERE id=1),0),
        series_count=COALESCE((SELECT series_count FROM article_organizer_scope WHERE id=1),0),finished_at=?,error=NULL,
        change_summary_json=? WHERE run_id=? AND status='running'`).bind(currentIssue,nowIso(),
        JSON.stringify({ operation: 'rule_impact', processedSeries: 0, impactScan: impactPage?.kind === 'idle' ? 0 : 1 }),runId));
      const result = await env.DB.batch(statements);
      if (result.some(r => !r.success) || !Number(result.at(-1)?.meta.changes ?? 0)) throw new Error('organizer_rule_impact_commit_failed');
      return { runId, currentIssue, articleCount: 0, seriesCount: 0, completed: true };
    };
    if (impactPage && (impactPage.kind !== 'series' || !impactPage.seriesKeys.length)) return finishImpactPage();
    const previous = await readLastCompletedOrganizerRun(env.DB);
    let transition: 'same' | 'forward' | 'regressed' | 'unproven' = 'same';
    if (previous) {
      let recorded: OrganizerRunIssueIdentity | undefined;
      let legacySummary = false;
      try {
        const summary: unknown = JSON.parse(previous.summary ?? '{}');
        if (summary && typeof summary === 'object' && !Array.isArray(summary)) {
          legacySummary = !Object.prototype.hasOwnProperty.call(summary, '_issueIdentity');
          recorded = validOrganizerRunIdentity((summary as Record<string, unknown>)._issueIdentity);
        }
      } catch { /* An invalid summary cannot establish a legacy identity. */ }
      // effective_at is refreshed on every observation. For legacy runs,
      // require the trusted preceding draw to predate the run in the same
      // Beijing year. Never infer a cross-year identity from a repeated number.
      if (!recorded && legacySummary && trustedDraw && Number(previous.currentIssue) === currentIssue && previous.startedAt
          && /(?:Z|[+-]\d{2}:\d{2})$/u.test(previous.startedAt) && Number.isFinite(Date.parse(previous.startedAt))
          && Date.parse(runIdentity.openTime) <= Date.parse(previous.startedAt)
          && Math.floor((Date.parse(previous.startedAt) + 8 * 3600000) / 86400000)
            - Math.floor((Date.parse(runIdentity.openTime) + 8 * 3600000) / 86400000) <= 2
          && organizerBeijingYear(runIdentity.openTime) === organizerBeijingYear(previous.startedAt)) recorded = runIdentity;
      // A legacy run can precede the newly observed draw without having an
      // epoch. The trusted feed identifies that draw as the previous target.
      // Advance directly without inventing an epoch for the old run.
      const legacyForward = !recorded && legacySummary && trustedDraw && previous.startedAt
        && /(?:Z|[+-]\d{2}:\d{2})$/u.test(previous.startedAt) && Number.isFinite(Date.parse(previous.startedAt))
        && Number(previous.currentIssue) > 0 && Number(previous.currentIssue) + 1 === currentIssue
        && Date.parse(previous.startedAt) < Date.parse(runIdentity.openTime)
        // Do not bootstrap a legacy run from a future-dated control state.
        // A confirmed feed record may be stored ahead of the local clock
        // during rollover preparation, but it cannot prove that the next
        // issue was actually current when the organizer ran.
        && Date.parse(runIdentity.openTime) <= Date.now()
        && organizerBeijingYear(previous.startedAt) === organizerBeijingYear(runIdentity.openTime);
      if (legacyForward) transition = 'forward';
      else {
        if (!recorded || recorded.issueNo !== Number(previous.currentIssue))
          throw new Error('article_organizer_previous_identity_unverified');
        transition = compareOrganizerRunIdentities(recorded, runIdentity);
      }
      if (transition === 'regressed') throw new Error('article_organizer_issue_regressed');
      if (transition === 'unproven') throw new Error('article_organizer_issue_transition_unverified');
    }
    let changeState: OrganizerChangeState | undefined;
    let versionBatch: OrganizerVersionBatch | undefined;
    if (mode !== 'reprocess' && mode !== 'targeted' && mode !== 'repair' && mode !== 'rule_impact' && previous) {
      changeState = await readOrganizerChangeState(env, currentIssue, previous.startedAt ?? previous.finishedAt, transition === 'forward');
      if (transition === 'same' && changeState.known) versionBatch = await readOrganizerVersionBatch(env, currentIssue, runIdentity.issueEpoch);
      if (transition === 'same' && changeState.known && changeState.changed === 0 && !versionBatch) {
        const finishedAt = nowIso();
        const closure = await hasOrganizerClosureView(env.DB);
        const liveCount = closure ? await env.DB.prepare(`SELECT seriesCount FROM (${organizerSeriesScopeSql(true)})`)
          .first<{ seriesCount: number }>() : undefined;
        const seriesCount = liveCount ? Number(liveCount.seriesCount) : Number(previous.seriesCount ?? 0);
        const noChangeSummary = JSON.stringify({
          newSeries: 0, updatedSeries: 0, newHistoricalRecords: 0, newCurrentRecords: 0, _issueIdentity: runIdentity,
          becameComplete: 0, stillIncomplete: 0, evictedRecords: 0, skippedSeries: seriesCount, failedSeries: 0,
        });
        const completion = env.DB.prepare(`UPDATE article_organizer_runs SET status='completed',current_issue=?,article_count=?,series_count=?,finished_at=?,error=NULL,change_summary_json=? WHERE run_id=? AND status='running'`).bind(currentIssue,Number(previous.articleCount ?? 0),seriesCount,finishedAt,noChangeSummary,runId);
        const completed = await withD1Retry(async () => completion.run());
        if (!Number(completed.meta.changes ?? 0)) throw new OrganizerCommitUncertainError('article_organizer_run_fenced');
        return { runId, currentIssue, articleCount: Number(previous.articleCount ?? 0), seriesCount, completed: true };
      }
    }
    const rules = await readRules(env);
    const ruleCatalogRead = await readOrganizerRuleCatalog(env);
    const organizerContext: OrganizerRuleContext = { entries: ruleCatalogRead.entries, fixedCatalog: ruleCatalogRead.catalog, attributeYear: ruleCatalogRead.activeYear, windowPredecessor };
    if (impactPage) {
      const count = await prepareD1BoundStatement(env.DB, `SELECT count(*) AS n FROM (
        SELECT id FROM article_organizer_records WHERE series_id IN (SELECT value FROM json_each(?)) LIMIT 501)`,
        [JSON.stringify(impactPage.seriesIds)]).first<{ n: number }>();
      if (Number(count?.n ?? 0) > 500) throw new Error('organizer_rule_impact_record_limit');
      const candidates = await readArticles(env, currentIssue, { seriesKeys: impactPage.seriesKeys, maxRows: 200 });
      const articles = candidates.filter(isEligibleOrganizerArticle);
      const draws = await readDraws(env, currentIssue);
      const collectionStatuses = await readCollectionStatuses(env, currentIssue);
      stage = 'organize_rule_impact';
      const knownSeriesKeys = await readKnownOrganizerKeys(env.DB, impactPage.seriesKeys);
      const results = organizeArticleRecords(articles, currentIssue, rules, draws, collectionStatuses, [], { ...organizerContext, knownSeriesKeys })
        .filter(result => impactPage.seriesKeys.some(key => result.seriesKey === key || result.seriesKey.startsWith(key + '|')));
      if (results.length > 20) throw new Error('organizer_rule_impact_result_limit');
      stage = 'persist_rule_impact';
      const scope = await persistResultsWithRecovery(env, runId, results, currentIssue, articles.length, candidates, rules,
        { full: false, affectedSeriesKeys: impactPage.seriesKeys, ruleGate, ruleImpactPage: impactPage }, runIdentity);
      return { runId, currentIssue, articleCount: scope.validTextMaterials, seriesCount: scope.seriesCount, completed: true };
    }
    const runTargeted = async (affectedSeriesKeys: string[], targetStage: string): Promise<OrganizerRunResult> => {
      const candidates = affectedSeriesKeys.length
        ? await readArticles(env, currentIssue, { seriesKeys: affectedSeriesKeys })
        : [];
      const articles = candidates.filter(isEligibleOrganizerArticle);
      const draws = await readDraws(env, currentIssue);
      const collectionStatuses = await readCollectionStatuses(env, currentIssue);
      stage = `organize_${targetStage}`;
      const knownSeriesKeys = await readKnownOrganizerKeys(env.DB, affectedSeriesKeys);
      const results = affectedSeriesKeys.length
        ? organizeArticleRecords(articles, currentIssue, rules, draws, collectionStatuses, [], { ...organizerContext, knownSeriesKeys })
        : [];
      stage = `persist_${targetStage}`;
      const scope = await persistResultsWithRecovery(env, runId, results, currentIssue, articles.length, candidates, rules,
        { full: false, affectedSeriesKeys, ruleGate, targetedOperation: targetStage === 'targeted' ? 'targeted' : 'repair' }, runIdentity);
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
    }
    // Version changes alone never authorize a full rebuild. A rollover uses
    // the current window and changed checkpoints, even with an older version.
    const canRollWindow = mode !== 'reprocess' && Boolean(previous)
      && transition === 'forward' && Boolean(changeState?.known);
    if (canRollWindow && changeState && previous) {
      const existingKeys = changeState.rolloverSeriesKeys ?? [];
      const changedCandidates = changeState.articleIds.length
        ? await readArticles(env, currentIssue, { articleIds: changeState.articleIds }) : [];
      const groupKey = (a: OrganizerArticle) => stableGroupKey(a, normalizeOrganizerTitle(a.title, rules));
      const cursorRow = await prepareD1BoundStatement(env.DB, `SELECT change_summary_json AS summary FROM article_organizer_runs
        WHERE status='completed' AND CASE WHEN json_valid(change_summary_json) THEN
          json_extract(change_summary_json,'$.operation') END='roll_window_page'
          AND json_extract(CASE WHEN json_valid(change_summary_json) THEN change_summary_json ELSE '{}' END,'$._rollover.fromRunId')=?
          AND json_extract(CASE WHEN json_valid(change_summary_json) THEN change_summary_json ELSE '{}' END,'$._rollover.target.issueNo')=?
          AND json_extract(CASE WHEN json_valid(change_summary_json) THEN change_summary_json ELSE '{}' END,'$._rollover.target.issueEpoch')=?
          AND json_extract(CASE WHEN json_valid(change_summary_json) THEN change_summary_json ELSE '{}' END,'$._rollover.target.openTime')=?
        ORDER BY rowid DESC LIMIT 1`, [previous.runId,currentIssue,runIdentity.issueEpoch,runIdentity.openTime])
        .first<{ summary: string }>();
      const cursor = cursorRow ? String(JSON.parse(cursorRow.summary)._rollover.cursor) : '';
      const allGroups = [...new Set([...existingKeys.map(organizerCheckpointKey), ...changeState.seriesKeys,
        ...changedCandidates.map(groupKey)])].sort();
      // A source can change after its page committed. Revisit dirty groups
      // behind the cursor before publishing the new overall issue identity.
      const dirtyBefore = cursor ? [...new Set([...changedCandidates.map(groupKey),
        ...(changeState.deletedKeys ?? []).flatMap(row => row.key ? [row.key] : [])])]
        .filter(key => key <= cursor).sort() : [];
      const groups = dirtyBefore.length ? dirtyBefore : allGroups.filter(key => key > cursor);
      // Each page owns complete title groups, including all their gameplay
      // segments. A page and its cursor commit in the same transaction.
      let size = Math.min(48, groups.length);
      for (;;) {
        const selected = groups.slice(0, size);
        const selectedSet = new Set(selected);
        const scopedChanged = changedCandidates.filter(a => selectedSet.has(groupKey(a)));
        const recent = await readArticles(env, currentIssue, { recentSeriesKeys: selected });
        const candidates = [...new Map([...recent, ...scopedChanged].map(a => [a.id,a])).values()];
        const articles = candidates.filter(isEligibleOrganizerArticle);
        const knownSeriesKeys = existingKeys.filter(key => selectedSet.has(organizerCheckpointKey(key)));
        const affectedSeriesKeys = [...selected, ...knownSeriesKeys];
        const deleted = (changeState.deletedKeys ?? []).filter(row => row.key ? selectedSet.has(row.key) : size === groups.length).map(row => row.id);
        const more = dirtyBefore.length > 0 || size < groups.length;
        const draws = await readDraws(env, currentIssue);
        const collectionStatuses = await readCollectionStatuses(env, currentIssue);
        stage = 'organize_roll_window';
        const results = organizeArticleRecords(articles, currentIssue, rules, draws, collectionStatuses, [],
          { ...organizerContext, knownSeriesKeys }).filter(r => selectedSet.has(organizerCheckpointKey(r.seriesKey)));
        stage = 'persist_roll_window';
        try {
          const scope = await persistResultsWithRecovery(env, runId, results, currentIssue, articles.length, candidates, rules, {
            full: false, affectedSeriesKeys, affectedArticleIds: [...scopedChanged.map(a => a.id), ...deleted], ruleGate,
            ...(more ? { rolloverPage: { fromRunId: previous.runId, cursor: dirtyBefore.length ? cursor : selected[selected.length - 1] } } : {}),
            ...(!more && cursorRow ? { rolloverFinalFromRunId: previous.runId } : {}),
          }, runIdentity);
          return { runId, currentIssue, articleCount: scope.validTextMaterials, seriesCount: scope.seriesCount,
            completed: !more, ...(more ? { pending: true } : {}) };
        } catch (error) {
          // Planning limits are checked before any batch is sent. Retry with
          // fewer whole groups; an oversized single group remains a failure.
          if (size > 1 && error instanceof Error && /article_organizer_atomic_(?:payload|row|batch|guard_payload)_too_large/u.test(error.message)) {
            size = Math.max(1, Math.floor(size / 2));
            continue;
          }
          throw error;
        }
      }
    }
    const canIncrement = mode !== 'reprocess'
      && Boolean(previous)
      && transition === 'same'
      && Boolean(changeState?.known)
      ;
    if (canIncrement && changeState) {
      const changedCandidates = changeState.articleIds.length
        ? await readArticles(env, currentIssue, { articleIds: changeState.articleIds })
        : [];
      const derivedKeys = changedCandidates.filter(isEligibleOrganizerArticle)
        .map((article) => stableGroupKey(article, normalizeOrganizerTitle(article.title, rules)));
      const ruleKeys = changeState.rulesChanged ? [
        ...await readRuleAffectedOrganizerSeriesKeys(env, previous?.startedAt ?? previous?.finishedAt),
        ...await readPendingOrganizerSeriesKeys(env),
      ] : [];
      const affectedSeriesKeys = [...new Set([...changeState.seriesKeys, ...derivedKeys, ...ruleKeys, ...(versionBatch?.keys ?? [])])];
      const candidates = (changeState.articleIds.length || affectedSeriesKeys.length)
        ? await readArticles(env, currentIssue, { articleIds: changeState.articleIds, seriesKeys: affectedSeriesKeys })
        : [];
      const articles = candidates.filter(isEligibleOrganizerArticle);
      const draws = await readDraws(env, currentIssue);
      const collectionStatuses = await readCollectionStatuses(env, currentIssue);
      stage = 'organize_incremental';
      const knownSeriesKeys = await readKnownOrganizerKeys(env.DB, affectedSeriesKeys);
      const organized = affectedSeriesKeys.length
        ? organizeArticleRecords(articles, currentIssue, rules, draws, collectionStatuses, [], { ...organizerContext, knownSeriesKeys })
        : [];
      // A selected article can contain multiple independent plays. Persist
      // only the selected series or descendants of an explicitly selected base.
      const results = organized.filter((result) => affectedSeriesKeys.some((key) => result.seriesKey === key || result.seriesKey.startsWith(key + '|')));
      stage = 'persist_incremental';
      const scope = await persistResultsWithRecovery(env, runId, results, currentIssue, articles.length, candidates, rules, {
        full: false, affectedSeriesKeys, affectedArticleIds: [...changeState.articleIds, ...changeState.deletedArticleIds],
        ruleGate,
        ...(versionBatch ? { scopeVersion: versionBatch.next, expectedScopeVersion: versionBatch.previous,
          versionSeriesKeys: versionBatch.keys, versionGuards: versionBatch.guards } : {}),
      }, runIdentity);

      return { runId, currentIssue, articleCount: scope.validTextMaterials, seriesCount: scope.seriesCount, completed: true };
    }
    // Keep the four source reads sequential. They are small, but running them
    // concurrently adds avoidable pressure to the same Preview D1 database.
    const candidates = await readArticles(env, currentIssue);
    const articles = candidates.filter(isEligibleOrganizerArticle);
    const draws = await readDraws(env, currentIssue);
    const collectionStatuses = await readCollectionStatuses(env, currentIssue);
    stage = 'organize';
    const results = organizeArticleRecords(articles, currentIssue, rules, draws, collectionStatuses, [], organizerContext);
    stage = 'persist';
    const scope = await persistResultsWithRecovery(env, runId, results, currentIssue, articles.length, candidates, rules, {
      full: true, ruleGate,
    }, runIdentity);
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

export async function organizeArticles(env: Pick<Env, 'DB' | 'CURRENT_ISSUE_API_URL' | 'WORKER_ENVIRONMENT'>, mode: Exclude<OrganizerRunMode, 'catch_up'> = 'manual', options: { catchUp?: boolean } = {}): Promise<OrganizerRunResult> {
  invalidateOrganizerReadCache(env.DB);
  const startedAt = nowIso();
  const tracker = createD1UsageTracker(env.DB, undefined, Boolean(options.catchUp));
  const trackedEnv = { ...env, DB: tracker.db };
  let status = 'completed';
  try {
    if (mode === 'rule_impact' && !await readOrganizerRuleImpactGate(trackedEnv.DB)) {
      await prepareOrganizerRuleImpactGateInitialization(trackedEnv.DB).run();
    }
    if (options.catchUp && mode !== 'manual') throw new Error('article_organizer_catchup_manual_only');
    const catchUp = options.catchUp ? await readOrganizerCatchUpGuard(trackedEnv) : undefined;
    const resolved = catchUp ? { identity: catchUp.target, trustedDraw: true, windowPredecessor: undefined }
      : await readOrganizerRunIdentity(trackedEnv);
    const { identity, trustedDraw, windowPredecessor } = resolved;
    const executionMode = catchUp ? 'catch_up' : mode;
    let result = await organizeArticlesInternal(trackedEnv, identity, trustedDraw, windowPredecessor, executionMode, 10, catchUp);
    // Bound work per request. Committed page cursors are durable; the next
    // invocation resumes without advancing the overall issue identity early.
    for (let page = 1; !catchUp && page < 4 && result.pending; page++) {
      result = await organizeArticlesInternal(trackedEnv, identity, trustedDraw, windowPredecessor, executionMode, 10, catchUp);
    }
    if (result.pending) result = { ...result, error: catchUp ? 'article_organizer_catchup_pending' : 'article_organizer_rollover_pending' };
    if (mode === 'rule_impact' && !result.completed && /(?:selection|record|result)_limit/u.test(result.error ?? '')) {
      result = await organizeArticlesInternal(trackedEnv, identity, trustedDraw, windowPredecessor, mode, 1);
    }
    status = result.pending ? 'partial' : result.completed ? 'completed' : 'failed';
    if (result.completed && !result.pending && mode !== 'rule_impact') {
      // The archive is a projection of the committed organizer result. A
      // missing table is tolerated for pre-0044 local fixtures, while any
      // post-migration failure is surfaced so the run can be retried safely.
      const archive = await syncFullTenArchiveForIssue(trackedEnv.DB, result.currentIssue, result.runId);
      if (archive.available) {
        const currentSummary = await trackedEnv.DB.prepare('SELECT change_summary_json AS summary FROM article_organizer_runs WHERE run_id=?').bind(result.runId).first<{ summary: string }>();
        let summary: Record<string, unknown> = {};
        try { summary = currentSummary?.summary ? JSON.parse(currentSummary.summary) as Record<string, unknown> : {}; } catch { /* retain a valid replacement summary */ }
        summary.fullTenArchived = archive.archived;
        summary.fullTenRemoved = archive.removed;
        await trackedEnv.DB.prepare('UPDATE article_organizer_runs SET change_summary_json=? WHERE run_id=?').bind(JSON.stringify(summary), result.runId).run();
        result = { ...result, changeSummary: { ...(result.changeSummary ?? {}), fullTenArchived: archive.archived, fullTenRemoved: archive.removed } };
      }
      // The independent article-level archive deliberately uses a different
      // eligibility contract from the rolling ten-issue projection above.
      // It scans only this completed issue and never mutates organizer rows.
      const tenPlus = await syncTenPlusArchiveForIssue(trackedEnv.DB, result.currentIssue);
      if (tenPlus.available) {
        const currentSummary = await trackedEnv.DB.prepare('SELECT change_summary_json AS summary FROM article_organizer_runs WHERE run_id=?').bind(result.runId).first<{ summary: string }>();
        let summary: Record<string, unknown> = {};
        try { summary = currentSummary?.summary ? JSON.parse(currentSummary.summary) as Record<string, unknown> : {}; } catch { /* retain a valid replacement summary */ }
        summary.tenPlusScanned = tenPlus.scanned;
        summary.tenPlusArchived = tenPlus.archived;
        summary.tenPlusChanged = tenPlus.changed;
        summary.tenPlusSkipped = tenPlus.skipped;
        await trackedEnv.DB.prepare('UPDATE article_organizer_runs SET change_summary_json=? WHERE run_id=?').bind(JSON.stringify(summary), result.runId).run();
        result = { ...result, changeSummary: { ...(result.changeSummary ?? {}), tenPlusScanned: tenPlus.scanned, tenPlusArchived: tenPlus.archived, tenPlusChanged: tenPlus.changed, tenPlusSkipped: tenPlus.skipped } };
      }
    }
    const usage = summarizeD1Usage(tracker.results);
    const durationMs = Date.now() - Date.parse(startedAt);
    try {
      await env.DB.prepare('UPDATE article_organizer_runs SET rows_read=?,rows_written=?,query_count=?,duration_ms=? WHERE run_id=?').bind(usage.rowsRead, usage.rowsWritten, tracker.calls, durationMs, result.runId).run();
    } catch { /* compatibility with a not-yet-migrated fixture */ }
    try {
      const metrics = await env.DB.prepare(`SELECT change_summary_json AS changeSummary,rows_read AS rowsRead,rows_written AS rowsWritten,query_count AS queryCount,duration_ms AS durationMs FROM article_organizer_runs WHERE run_id=?`).bind(result.runId).first<Record<string, unknown>>();
      const summary = metrics?.changeSummary ? JSON.parse(String(metrics.changeSummary)) as Record<string, unknown> : undefined;
      const changeSummary = summary ? Object.fromEntries(Object.entries(summary).filter((entry): entry is [string, number] => typeof entry[1] === 'number')) : undefined;
      const queryDiagnostics = options.catchUp ? [...tracker.querySamples].sort((a, b) => b.rowsRead - a.rowsRead).slice(0, 5) : undefined;
      return { ...result, changeSummary, rowsRead: Number(metrics?.rowsRead ?? 0), rowsWritten: Number(metrics?.rowsWritten ?? 0), queryCount: Number(metrics?.queryCount ?? tracker.calls), durationMs: Number(metrics?.durationMs ?? 0), ...(queryDiagnostics ? { queryDiagnostics } : {}) };
    } catch { return result; }
  } catch (error) {
    status = 'failed';
    throw error;
  } finally {
    invalidateOrganizerReadCache(env.DB);
    await recordResourceUsage(env, 'article-organizer.run', tracker.results, startedAt, status, { mode, queryCalls: tracker.calls });
  }
}

export interface OrganizerRuleImpactRunResult {
  completed: boolean;
  pending: boolean;
  phase: 'idle' | 'scan' | 'series';
  processedSeries: number;
  rowsRead: number | null;
  rowsWritten: number | null;
  error?: string;
}

/** Explicit admin action. One bounded page, with a smaller retry for large
 * series. Ordinary organize runs never consume this cursor. */
export async function processOrganizerRuleImpactBatch(
  env: Pick<Env, 'DB' | 'CURRENT_ISSUE_API_URL' | 'WORKER_ENVIRONMENT'>,
): Promise<OrganizerRuleImpactRunResult> {
  const result = await organizeArticles(env, 'rule_impact');
  const gate = await readOrganizerRuleImpactGate(env.DB);
  const processedSeries = result.changeSummary?.processedSeries ?? 0;
  return { completed: result.completed, pending: !gate || Boolean(gate.baselineRequired || gate.completed !== gate.latest || gate.seriesCursor),
    phase: processedSeries ? 'series' : result.changeSummary?.impactScan ? 'scan' : 'idle', processedSeries,
    rowsRead: result.rowsRead ?? null, rowsWritten: result.rowsWritten ?? null,
    ...(result.error ? { error: result.error } : {}) };
}

export async function clearOrganizerData(env: Pick<Env, 'DB'>, actor: string): Promise<void> {
  invalidateOrganizerReadCache(env.DB);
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
  invalidateOrganizerReadCache(env.DB);
}

export async function deleteOrganizerSeries(env: Pick<Env, 'DB'>, ids: number[], actor: string): Promise<number> {
  invalidateOrganizerReadCache(env.DB);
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
  invalidateOrganizerReadCache(env.DB);
  const deleted = deleteIndexes.reduce((sum, index) => sum + Number(results[index].meta.changes ?? 0), 0);
  await env.DB.prepare(`INSERT INTO audit_logs(action,actor,target_type,target_id,detail_json,created_at) VALUES('article_organizer_delete',?,'article_organizer','batch',?,?)`).bind(actor, JSON.stringify({ ids: uniqueIds, deleted }), nowIso()).run();
  return deleted;
}

/** Persist only the configuration and a compact pending scope. Historical
 * verification and frequency updates belong to the resumable organizer run. */
async function mutateOrganizerScopedConfiguration(db: Env['DB'], statement: D1PreparedStatement,
  scopes: OrganizerRuleOutboxScope[], actor: string, now: string): Promise<D1Result> {
  return mutateOrganizerScopedRuleWithImpact(db, statement, { before: [], after: scopes }, actor, now);
}

function textRuleImpactScopes(...categories: Array<string | undefined>): OrganizerRuleOutboxScope[] {
  const keys = new Set<string>();
  for (const category of categories) {
    const key = category ? organizerRuleCategory(canonicalGameplayName(category)) : '';
    if (key && RULE_LIBRARY_CATEGORIES.some(item => item.key === key)) keys.add(key);
    else for (const item of RULE_LIBRARY_CATEGORIES) keys.add(item.key);
  }
  return [...keys].map(categoryKey => ({ scopeType: 'catalog', categoryKey, ruleKind: 'fixed' }));
}

async function mutateOrganizerCatalogRule(
  db: Env['DB'], statement: D1PreparedStatement, impact: OrganizerRuleMutationImpact, actor: string, now: string,
  afterMutation: readonly D1PreparedStatement[] = [],
): Promise<D1Result> {
  return mutateOrganizerRuleWithImpact(db, statement, impact, actor, now, false, afterMutation);
}

function nextCatalogVersion(label: string): string {
  return (label.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 7) || 'v') + '-' + crypto.randomUUID().replaceAll('-', '');
}

function prepareCatalogVersion(db: Env['DB'], key: 'id' | 'rule_key', identity: number | string,
  version: string, actor: string, now: string, reason: string): D1PreparedStatement {
  return db.prepare(`INSERT INTO article_organizer_rule_versions(rule_id,version,snapshot_json,changed_by,changed_at,change_reason)
    SELECT id,version,json_object('ruleKey',rule_key,'categoryKey',category_key,'name',display_name,
      'kind',rule_kind,'verificationStatus',verification_status,'isEnabled',is_enabled,
      'sourceReference',source_reference,'notes',notes),?,?,?
    FROM article_organizer_rule_catalog WHERE ${key}=? AND version=?`)
    .bind(actor, now, reason, identity, version);
}

export async function upsertOrganizerRule(env: Pick<Env, 'DB'>, input: OrganizerRule, actor = 'admin'): Promise<void> {
  if (!input.pattern.trim() || input.pattern.length > 200 || input.replacement.length > 200) throw new Error('整理规则内容无效。');
  if (input.verificationStatus && !['pending_review', 'verified', 'disabled'].includes(input.verificationStatus)) throw new Error('规则核验状态无效。');
  if (input.ruleType === 'gameplay_alias' && input.gameplay) {
    const category = organizerRuleCategory(canonicalGameplayName(input.gameplay));
    if (RULE_LIBRARY_CATEGORIES.some(item => item.key === category)) input = { ...input, ruleScope: category };
  }
  const now = nowIso();
  const previous = input.id ? await env.DB.prepare('SELECT rule_scope AS scope,gameplay FROM article_organizer_rules WHERE id=?')
    .bind(input.id).first<{ scope: string; gameplay: string | null }>() : null;
  const scopes = textRuleImpactScopes(previous?.scope, input.ruleScope ?? input.gameplay);
  try {
    if (input.id) {
      await mutateOrganizerScopedConfiguration(env.DB, env.DB.prepare(`UPDATE article_organizer_rules SET rule_type=?,rule_scope=?,verification_status=?,pattern=?,replacement=?,gameplay=?,updated_at=?,is_enabled=? WHERE id=?`).bind(input.ruleType,input.ruleScope ?? input.gameplay ?? 'custom',input.verificationStatus ?? 'pending_review',input.pattern.trim(),input.replacement,input.gameplay ?? null,now,input.verificationStatus === 'disabled' ? 0 : 1,input.id), scopes, actor, now);
    } else {
      await mutateOrganizerScopedConfiguration(env.DB, env.DB.prepare(`INSERT INTO article_organizer_rules(rule_type,rule_scope,verification_status,pattern,replacement,gameplay,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(rule_type,pattern,replacement) DO UPDATE SET rule_scope=excluded.rule_scope,verification_status=excluded.verification_status,gameplay=excluded.gameplay,updated_at=excluded.updated_at,is_enabled=1`).bind(input.ruleType,input.ruleScope ?? input.gameplay ?? 'custom',input.verificationStatus ?? 'pending_review',input.pattern.trim(),input.replacement,input.gameplay ?? null,now,now), scopes, actor, now);
    }
  } catch (error) {
    if (!/no such column|has no column named/i.test(String(error))) throw error;
    await mutateOrganizerScopedConfiguration(env.DB, env.DB.prepare(`INSERT INTO article_organizer_rules(rule_type,pattern,replacement,gameplay,created_at,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(rule_type,pattern,replacement) DO UPDATE SET gameplay=excluded.gameplay,updated_at=excluded.updated_at,is_enabled=1`).bind(input.ruleType,input.pattern.trim(),input.replacement,input.gameplay ?? null,now,now), textRuleImpactScopes(), actor, now);
  }
}

export async function setOrganizerRuleEnabled(env: Pick<Env, 'DB'>, id: number, enabled: boolean, actor = 'admin'): Promise<void> {
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('规则编号无效。');
  const now = nowIso();
  const row = await env.DB.prepare('SELECT rule_scope AS scope FROM article_organizer_rules WHERE id=?').bind(id).first<{ scope: string }>();
  const scopes = textRuleImpactScopes(row?.scope);
  try {
    await mutateOrganizerScopedConfiguration(env.DB, env.DB.prepare('UPDATE article_organizer_rules SET is_enabled=?,verification_status=?,updated_at=? WHERE id=?').bind(enabled ? 1 : 0, enabled ? 'pending_review' : 'disabled', now, id), scopes, actor, now);
  } catch (error) {
    if (!/no such column|has no column named/i.test(String(error))) throw error;
    await mutateOrganizerScopedConfiguration(env.DB, env.DB.prepare('UPDATE article_organizer_rules SET is_enabled=?,updated_at=? WHERE id=?').bind(enabled ? 1 : 0, now, id), textRuleImpactScopes(), actor, now);
  }
}

export async function upsertOrganizerRuleCatalog(env: Pick<Env, 'DB'>, input: RuleCatalogEntry, actor = 'admin'): Promise<void> {
  if (!input.ruleKey.trim() || !input.categoryKey.trim() || !input.name.trim()) throw new Error('规则库字段不完整。');
  if (!RULE_LIBRARY_CATEGORIES.some(category => category.key === input.categoryKey.trim())) {
    throw new Error('该规则类别已停用，请使用现有基础类别或其他已识别玩法。');
  }
  if (!['fixed', 'annual', 'source_custom'].includes(input.kind)) throw new Error('规则类型无效。');
  if (!['pending_review', 'verified', 'disabled'].includes(input.verificationStatus)) throw new Error('规则核验状态无效。');
  if (input.categoryKey.trim() === '五行' && input.verificationStatus === 'verified' && input.isEnabled) {
    throw new Error('五行启用须使用专用的适用范围人工确认。');
  }
  const now = nowIso();
  const enabled = input.verificationStatus === 'verified' && input.isEnabled ? 1 : 0;
  const version = nextCatalogVersion(input.version || 'v1');
  if (input.id) {
    await mutateOrganizerCatalogRule(env.DB, env.DB.prepare(`UPDATE article_organizer_rule_catalog SET rule_key=?,category_key=?,display_name=?,rule_kind=?,verification_status=?,is_enabled=?,version=?,source_reference=?,notes=?,updated_at=? WHERE id=?`)
      .bind(input.ruleKey.trim(), input.categoryKey.trim(), input.name.trim(), input.kind, input.verificationStatus, enabled, version, input.sourceReference ?? '', input.notes ?? '', now, input.id),
      { operation: 'update', before: { kind: 'catalog_id', id: input.id }, after: { kind: 'catalog_id', id: input.id } }, actor, now,
      [prepareCatalogVersion(env.DB, 'id', input.id, version, actor, now, '规则库编辑')]);
    return;
  }
  await mutateOrganizerCatalogRule(env.DB, env.DB.prepare(`INSERT INTO article_organizer_rule_catalog(rule_key,category_key,display_name,rule_kind,verification_status,is_enabled,version,source_reference,notes,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(rule_key) DO UPDATE SET category_key=excluded.category_key,display_name=excluded.display_name,rule_kind=excluded.rule_kind,verification_status=excluded.verification_status,is_enabled=excluded.is_enabled,version=excluded.version,source_reference=excluded.source_reference,notes=excluded.notes,updated_at=excluded.updated_at RETURNING id`)
    .bind(input.ruleKey.trim(), input.categoryKey.trim(), input.name.trim(), input.kind, input.verificationStatus, enabled, version, input.sourceReference ?? '', input.notes ?? '', now, now),
    { operation: 'create', before: { kind: 'catalog_key', ruleKey: input.ruleKey.trim() },
      after: { kind: 'catalog_key', ruleKey: input.ruleKey.trim() } }, actor, now,
    [prepareCatalogVersion(env.DB, 'rule_key', input.ruleKey.trim(), version, actor, now, '规则库新增或更新')]);
}

export async function setOrganizerRuleCatalogEnabled(env: Pick<Env, 'DB'>, id: number, enabled: boolean, actor = 'admin'): Promise<void> {
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('规则库编号无效。');
  if (enabled) {
    const row = await env.DB.prepare('SELECT category_key AS categoryKey FROM article_organizer_rule_catalog WHERE id=?')
      .bind(id).first<{ categoryKey: string }>();
    if (!row || isOtherIdentifiedGameplay(row.categoryKey)) throw new Error('该规则类别已归入其他已识别玩法，不能重新启用。');
    if (row.categoryKey === '五行') throw new Error('五行启用须使用专用的适用范围人工确认。');
  }
  const now = nowIso();
  const status = enabled ? 'verified' : 'disabled';
  const version = nextCatalogVersion('manual');
  await mutateOrganizerCatalogRule(env.DB, env.DB.prepare(`UPDATE article_organizer_rule_catalog
    SET is_enabled=?,verification_status=?,version=?,updated_at=? WHERE id=? AND (is_enabled<>? OR verification_status<>?)`)
    .bind(enabled ? 1 : 0, status, version, now, id, enabled ? 1 : 0, status),
    { operation: 'update', before: { kind: 'catalog_id', id }, after: { kind: 'catalog_id', id } }, actor, now,
    [prepareCatalogVersion(env.DB, 'id', id, version, actor, now, enabled ? '启用规则' : '停用规则')]);
}

export async function upsertOrganizerRuleValue(env: Pick<Env, 'DB'>, input: {
  id?: number;
  ruleId: number;
  year?: number;
  issueFrom?: number;
  issueTo?: number;
  dateFrom?: string;
  dateTo?: string;
  sourceKey?: string;
  number?: number;
  value: string;
  verificationStatus: OrganizerRuleVerificationStatus;
  sourceReference: string;
  notes: string;
}, actor = 'admin'): Promise<void> {
  if (!Number.isSafeInteger(input.ruleId) || input.ruleId <= 0 || !input.value.trim()) throw new Error('规则值字段不完整。');
  if (input.number != null && (!Number.isSafeInteger(input.number) || input.number < 1 || input.number > 49)) throw new Error('号码必须在01至49范围内。');
  if (input.verificationStatus === 'verified' && !input.sourceReference.trim()) throw new Error('已核验规则值必须填写可追溯来源。');
  const sourceKey = input.sourceKey?.trim().toLowerCase() || null;
  if (sourceKey && sourceKey.length > 80) throw new Error('来源标识不能超过80个字符。');
  const catalog = await env.DB.prepare('SELECT rule_kind AS kind,category_key AS categoryKey FROM article_organizer_rule_catalog WHERE id=?')
    .bind(input.ruleId).first<{ kind: string; categoryKey: string }>();
  if (!catalog) throw new Error('规则目录不存在。');
  if (isOtherIdentifiedGameplay(catalog.categoryKey)) throw new Error('该历史类别已停用，不能新增号码映射。');
  if (input.verificationStatus === 'verified' && !sourceKey
    && (catalog.kind === 'source_custom' || ['前后肖', '号码段'].includes(catalog.categoryKey))) {
    throw new Error('来源自定义规则必须填写来源标识。');
  }
  const now = nowIso();
  const version = nextCatalogVersion('value');
  const valueVersion = JSON.stringify({ ...input, sourceKey });
  const saveValueVersion = [
    prepareD1BoundStatement(env.DB, `UPDATE article_organizer_rule_catalog SET version=?,updated_at=?
      WHERE id=? AND EXISTS (SELECT 1 FROM article_organizer_rule_values v
        WHERE v.rule_id=? AND v.updated_at=? AND (? IS NULL OR v.id=?))`,
      [version, now, input.ruleId, input.ruleId, now, input.id ?? null, input.id ?? null]),
    prepareD1BoundStatement(env.DB, `INSERT INTO article_organizer_rule_versions
      (rule_id,version,snapshot_json,changed_by,changed_at,change_reason)
      SELECT id,version,json(?),?,?,'号码属性配置' FROM article_organizer_rule_catalog WHERE id=? AND version=?`,
      [valueVersion, actor, now, input.ruleId, version]),
  ];
  const binds = [input.ruleId, input.year ?? null, input.issueFrom ?? null, input.issueTo ?? null, input.dateFrom || null, input.dateTo || null, input.number ?? null, input.value.trim(), input.verificationStatus, input.sourceReference.trim(), input.notes.trim(), sourceKey, now, now];
  // The 0029 unique constraint predates source_key. Keep each scoped source
  // in its own catalog entry, including when optional date bounds are filled.
  // Check inside the write so simultaneous requests cannot mix sources.
  const otherSource = "SELECT 1 FROM article_organizer_rule_values WHERE rule_id=? AND source_key IS NOT NULL AND trim(source_key)<>'' AND source_key<>?";
  const statement = input.id
      ? env.DB.prepare(`UPDATE article_organizer_rule_values SET rule_id=?,effective_year=?,effective_issue_from=?,effective_issue_to=?,effective_date_from=?,effective_date_to=?,number=?,value=?,verification_status=?,source_reference=?,notes=?,source_key=?,updated_at=? WHERE id=? AND (? IS NULL OR NOT EXISTS (${otherSource} AND id<>?))`)
        .bind(...binds.slice(0, 13), input.id, sourceKey, input.ruleId, sourceKey, input.id)
      : env.DB.prepare(`INSERT INTO article_organizer_rule_values(rule_id,effective_year,effective_issue_from,effective_issue_to,effective_date_from,effective_date_to,number,value,verification_status,source_reference,notes,source_key,created_at,updated_at)
        SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE ? IS NULL OR NOT EXISTS (${otherSource})`)
        .bind(...binds, sourceKey, input.ruleId, sourceKey);
  try {
    const result = await mutateOrganizerCatalogRule(env.DB, statement, input.id
      ? { operation: 'update', before: { kind: 'value_id', id: input.id }, after: { kind: 'value_id', id: input.id } }
      : { operation: 'create', after: { kind: 'value_match', ruleId: input.ruleId, year: input.year,
        number: input.number, value: input.value.trim(), sourceKey, issueFrom: input.issueFrom, issueTo: input.issueTo,
        dateFrom: input.dateFrom || null, dateTo: input.dateTo || null } }, actor, now, saveValueVersion);
    if (Number(result.meta.changes ?? 0) === 0) throw new Error('来源自定义规则请为每个来源使用独立规则目录（rule_id）；或检查规则值是否存在。');
  } catch (error) {
    if (error instanceof Error && /UNIQUE constraint failed: article_organizer_rule_values/i.test(error.message)) {
      throw new Error('规则值与已有记录冲突，请使用该来源的独立规则目录（rule_id）。');
    }
    throw error;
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
  if (!Number.isFinite(clock.getTime())) return undefined;
  // Beijing's half-hour boundaries also align with UTC half-hours. A delayed
  // Cron invocation can still run this slot, with at most one run per slot.
  const slot = new Date(Math.floor(clock.getTime() / 1_800_000) * 1_800_000).toISOString();
  const row = await env.DB.prepare(`SELECT run_id FROM article_organizer_runs WHERE mode='automatic' AND started_at>=? LIMIT 1`).bind(slot).first();
  if (row) return undefined;
  return organizeArticles(env, 'automatic');
}

async function readOrganizerScope(env: Pick<Env, 'DB'>, seriesRows: ReadonlyArray<Record<string, unknown>>): Promise<OrganizerScopeStats> {
  const closure = await hasOrganizerClosureView(env.DB);
  try {
    if (closure) {
      const row = await env.DB.prepare(`SELECT m.rawMaterials,m.validTextMaterials,m.excludedImageMaterials,m.excludedCommentMaterials,
        s.* FROM (${ORGANIZER_MATERIAL_SCOPE_SQL}) m CROSS JOIN (${organizerSeriesScopeSql(true)}) s`).first<Record<string, unknown>>();
      const details = await env.DB.prepare(`SELECT
        SUM(CASE WHEN window_span=10 THEN 1 ELSE 0 END) AS windowCoveredSeriesCount,
        SUM(CASE WHEN real_count=10 THEN 1 ELSE 0 END) AS actualCompleteTenSeriesCount,
        SUM(CASE WHEN gap_count>0 THEN 1 ELSE 0 END) AS gapSeriesCount,
        SUM(CASE WHEN real_count=10 AND is_ready=1 THEN 1 ELSE 0 END) AS readyForStatisticsSeriesCount,
        SUM(CASE WHEN recognition_status='pending_review' AND reason LIKE '%规则%' THEN 1 ELSE 0 END) AS pendingRuleSeriesCount,
        SUM(CASE WHEN reason LIKE '%开奖%' THEN 1 ELSE 0 END) AS pendingDrawSeriesCount,
        SUM(CASE WHEN gameplay='待识别' THEN 1 ELSE 0 END) AS unknownSeriesCount
        FROM article_organizer_series s WHERE ${visibleOrganizerSeries('s', true)}`).first<Record<string, unknown>>();
      const all = { ...row, ...details };
      return { rawMaterials: Number(all.rawMaterials ?? 0), validTextMaterials: Number(all.validTextMaterials ?? 0),
        excludedImageMaterials: Number(all.excludedImageMaterials ?? 0), excludedCommentMaterials: Number(all.excludedCommentMaterials ?? 0),
        recognizedGameplayCount: Number(all.recognizedGameplayCount ?? 0), seriesCount: Number(all.seriesCount ?? 0),
        readySeriesCount: Number(all.readySeriesCount ?? 0), insufficientSeriesCount: Number(all.insufficientSeriesCount ?? 0),
        pendingRecognitionSeriesCount: Number(all.pendingRecognitionSeriesCount ?? 0), windowCoveredSeriesCount: Number(all.windowCoveredSeriesCount ?? 0),
        actualCompleteTenSeriesCount: Number(all.actualCompleteTenSeriesCount ?? 0), gapSeriesCount: Number(all.gapSeriesCount ?? 0),
        readyForStatisticsSeriesCount: Number(all.readyForStatisticsSeriesCount ?? 0), pendingRuleSeriesCount: Number(all.pendingRuleSeriesCount ?? 0),
        pendingDrawSeriesCount: Number(all.pendingDrawSeriesCount ?? 0), unknownSeriesCount: Number(all.unknownSeriesCount ?? 0) };
    }
    const row = await env.DB.prepare(`SELECT raw_materials AS rawMaterials,valid_text_materials AS validTextMaterials,excluded_image_materials AS excludedImageMaterials,excluded_comment_materials AS excludedCommentMaterials,recognized_gameplay_count AS recognizedGameplayCount,series_count AS seriesCount,ready_series_count AS readySeriesCount,insufficient_series_count AS insufficientSeriesCount,pending_recognition_series_count AS pendingRecognitionSeriesCount FROM article_organizer_scope WHERE id=1`).first<Record<string, unknown>>();
    if (row) {
      const derived = buildOrganizerScopeStats([], seriesRows);
      return {
        rawMaterials: Number(row.rawMaterials ?? 0), validTextMaterials: Number(row.validTextMaterials ?? 0), excludedImageMaterials: Number(row.excludedImageMaterials ?? 0), excludedCommentMaterials: Number(row.excludedCommentMaterials ?? 0), recognizedGameplayCount: Number(row.recognizedGameplayCount ?? 0), seriesCount: Number(row.seriesCount ?? 0), readySeriesCount: Number(row.readySeriesCount ?? 0), insufficientSeriesCount: Number(row.insufficientSeriesCount ?? 0), pendingRecognitionSeriesCount: Number(row.pendingRecognitionSeriesCount ?? 0),
        windowCoveredSeriesCount: derived.windowCoveredSeriesCount, actualCompleteTenSeriesCount: derived.actualCompleteTenSeriesCount, gapSeriesCount: derived.gapSeriesCount, readyForStatisticsSeriesCount: derived.readyForStatisticsSeriesCount, pendingRuleSeriesCount: derived.pendingRuleSeriesCount, pendingDrawSeriesCount: derived.pendingDrawSeriesCount, unknownSeriesCount: derived.unknownSeriesCount,
      };
    }
  } catch (error) { if (closure) throw error; /* old local fixtures do not have 0025 */ }
  return buildOrganizerScopeStats([], seriesRows);
}

async function readOrganizerFrequency(env: Pick<Env, 'DB'>, seriesIds?: readonly number[]): Promise<Array<Record<string, unknown>>> {
  const ready = await env.DB.prepare(`SELECT ${organizerRuleImpactReadySql()} AS ready`).first<{ ready: number }>();
  if (ready?.ready !== 1) return [];
  if (seriesIds && !seriesIds.length) return [];
  const visibility = visibleOrganizerSeries('s', await hasOrganizerClosureView(env.DB));
  try {
    const rows = seriesIds
      ? { results: await readRowsByInChunks<Record<string, unknown>>(env.DB, `SELECT f.series_id AS seriesId,f.gameplay,f.sub_play AS subPlay,f.direction,f.number,f.count FROM article_organizer_frequency f JOIN article_organizer_series s ON s.id=f.series_id`, 'f.series_id', seriesIds, visibility) }
      : await env.DB.prepare(`SELECT f.series_id AS seriesId,f.gameplay,f.sub_play AS subPlay,f.direction,f.number,f.count FROM article_organizer_frequency f JOIN article_organizer_series s ON s.id=f.series_id WHERE ${visibility} ORDER BY f.gameplay,f.sub_play,f.direction,f.count DESC,f.number`).all<Record<string, unknown>>();
    if ((rows.results ?? []).length) return rows.results ?? [];
  } catch { /* old local fixtures do not have 0025 */ }
  const legacyRows = seriesIds
    ? { results: await readRowsByInChunks<Record<string, unknown>>(env.DB, `SELECT s.id AS seriesId,s.gameplay,s.sub_play AS subPlay,s.direction,json_each.value->>'number' AS number,json_each.value->>'count' AS count FROM article_organizer_series s,json_each(s.frequency_json)`, 's.id', seriesIds, visibility) }
    : await env.DB.prepare(`SELECT s.id AS seriesId,s.gameplay,s.sub_play AS subPlay,s.direction,json_each.value->>'number' AS number,json_each.value->>'count' AS count FROM article_organizer_series s,json_each(s.frequency_json) WHERE ${visibility} ORDER BY s.gameplay,s.sub_play,s.direction,CAST(json_each.value->>'count' AS INTEGER) DESC,CAST(json_each.value->>'number' AS INTEGER)`).all<Record<string, unknown>>();
  return legacyRows.results ?? [];
}

interface OrganizerCurrentFrequencyRead {
  issueNo?: number;
  rows: Array<Record<string, unknown>>;
  currentFrequency?: CurrentNumberFrequency;
}

// Both displays require a source issue header and a committed ledger tied to
// the current control epoch and exact article content. Legacy records may have
// no annual key or epoch; the ledger establishes their current identity.
async function readOrganizerCurrentPredictions(env: Pick<Env, 'DB'>, currentIssue: number | undefined, readyOnly = false, seriesIds?: number[], hiddenIds?: number[]): Promise<Array<Record<string, unknown>>> {
  const ruleReady = organizerRuleImpactReadySql();
  const ready = await env.DB.prepare(`SELECT ${ruleReady} AS ready`).first<{ ready: number }>();
  if (ready?.ready !== 1) return [];
  if (!Number.isSafeInteger(currentIssue) || Number(currentIssue) <= 0) return [];
  if (seriesIds && !seriesIds.length) return [];
  const visibility = adminSeriesVisibility(hiddenIds ?? await hasOrganizerClosureView(env.DB));
  const rows = await env.DB.prepare(`SELECT r.series_id AS seriesId,r.issue_no AS issueNo,r.issue_year AS issueYear,r.pick_text AS pickText,
      r.numbers_json AS numbersJson,s.gameplay,s.sub_play AS subPlay,s.direction,
      substr(a.title,1,512) AS sourceTitle,substr(a.body_text,1,2048) AS sourceBody
    FROM article_organizer_records r JOIN article_organizer_series s ON s.id=r.series_id
    JOIN collection_issue_state st ON st.lottery_id=? AND st.status='confirmed' AND st.issue_no=r.issue_no
    JOIN articles a ON a.id=r.article_id AND a.source_id=s.source_id AND a.issue_no=r.issue_no AND a.is_deleted=0
    WHERE ${ruleReady} AND ${visibility} AND r.mark='prediction' AND r.issue_no=? AND st.issue_epoch>0 AND length(trim(st.source))>0
      ${seriesIds ? 'AND s.id IN (SELECT value FROM json_each(?))' : ''}
      AND length(trim(st.open_time))>0
      AND (r.issue_key=CAST(r.issue_no AS TEXT) OR (typeof(r.issue_year)='integer' AND r.issue_year BETWEEN 1900 AND 2200
        AND r.issue_key=printf('%04d-%d',r.issue_year,r.issue_no)))
      AND (r.issue_epoch IS NULL OR r.issue_epoch=st.issue_epoch)
      AND EXISTS (
        SELECT 1 FROM collector_ingest_ledger l
        JOIN collection_tasks t ON t.id=l.task_id AND t.source_id=l.source_id AND t.column_id=l.column_id
        WHERE l.source_id=a.source_id AND l.source_article_id=a.source_article_id AND l.content_hash=a.content_hash
          AND l.status='committed' AND l.column_id=s.column_id AND t.issue_epoch=st.issue_epoch
          AND json_extract(CASE WHEN json_valid(t.payload_json) THEN t.payload_json ELSE '{}' END,'$.currentIssue')=r.issue_no
      ) ${readyOnly ? 'AND s.window_span=10 AND s.real_count=10 AND s.is_ready=1' : ''}
    ORDER BY s.gameplay,s.sub_play,s.direction,r.series_id`).bind(LOTTERY_ID, currentIssue, ...(seriesIds ? [JSON.stringify(seriesIds)] : [])).all<Record<string, unknown>>();
  // Check only bounded source text. A source issue header establishes the
  // number, and the committed task establishes the epoch without guessing a year.
  const proven: Array<Record<string, unknown>> = [];
  const confirmedYears = new Set<number>();
  for (const row of rows.results ?? []) {
    const text = String(row.sourceTitle ?? '') + '\n' + String(row.sourceBody ?? '');
    const headers = [...text.matchAll(/^[ \t]*(?:(20\d{2})[ \t]*年[ \t]*)?(?:第[ \t]*)?0*(\d{1,4})[ \t]*期/gmu)];
    if (!headers.some((match) => Number(match[2]) === Number(row.issueNo))) continue;
    const years = new Set(headers.filter((match) => Number(match[2]) === Number(row.issueNo) && match[1]).map((match) => Number(match[1])));
    if (years.size > 1 || (years.size === 1 && row.issueYear != null && !years.has(Number(row.issueYear)))) continue;
    for (const year of years) confirmedYears.add(year);
    const { sourceTitle: _title, sourceBody: _body, ...prediction } = row;
    proven.push(prediction);
  }
  if (confirmedYears.size > 1) return [];
  const counts = new Map<unknown, number>();
  for (const row of proven) counts.set(row.seriesId, (counts.get(row.seriesId) ?? 0) + 1);
  return proven.filter((row) => counts.get(row.seriesId) === 1);
}

async function readOrganizerCurrentFrequency(env: Pick<Env, 'DB'>, currentIssue: number | undefined, requestedIssue?: number, hiddenIds?: number[]): Promise<OrganizerCurrentFrequencyRead> {
  return readOrganizerProvenFrequency(env, currentIssue, requestedIssue, hiddenIds);
}

type OrganizerReadEnv = Pick<Env, 'DB' | 'CURRENT_ISSUE_API_URL' | 'WORKER_ENVIRONMENT'>;
type ReadEntry = { at: number; data: OrganizerData };
type ReadCache = { entries: Map<string, ReadEntry>; pending: Map<string, Promise<OrganizerData>>; busyUntil: number; gateBusyUntil?: number };
const organizerReadCaches = new WeakMap<object, ReadCache>();

export class OrganizerReadBusyError extends Error {
  constructor() { super('article_organizer_read_busy'); }
}

export function invalidateOrganizerReadCache(db: Env['DB']): void {
  organizerReadCaches.delete(db);
  invalidateAdminVisibility(db);
}

function isOrganizerReadBusy(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /D1 DB is overloaded|too many resources consumed|SQLITE_BUSY|database is locked|D1_ERROR:.*(?:overload|busy)/iu.test(message);
}

async function loadOrganizerAdminPage(env: OrganizerReadEnv, search: URLSearchParams): Promise<OrganizerData> {
  const tab = search.get('tab') ?? 'overview';
  // A GET must not resolve the external issue API or persist control state.
  const state = await env.DB.prepare(`SELECT issue_no AS issueNo FROM collection_issue_state
    WHERE lottery_id=? AND status='confirmed'`).bind(LOTTERY_ID).first<{ issueNo: number }>();
  const currentIssue = Number.isSafeInteger(state?.issueNo) && Number(state?.issueNo) > 0 ? Number(state?.issueNo) : undefined;
  const query = Object.fromEntries([
    'q','sourceId','columnId','completeness','hits','misses','gaps','hitRateMin','hitRateMax','currentIssue',
    'number','seriesId','issueNo','issueKey','ruleId','ruleScope','ruleType','pattern','replacement','gameplay',
    'recognitionStatus','verificationStatus','ruleYear','ruleSource','catalogId','archiveDate','verificationFilter','directionFilter','resultFilter',
  ].map(key => [key, search.get(key) ?? ''])) as NonNullable<OrganizerData['query']>;
  const data: OrganizerData = {
    currentIssue, lastRun: null, series: [], records: [], frequency: [], rules: [], currentPredictions: [],
    automaticEnabled: false, scopeStats: buildOrganizerScopeStats([], []), query,
  };
  const readiness = await env.DB.prepare(`SELECT ${organizerRuleImpactReadySql()} AS ready`).first<{ ready: number }>();
  data.ruleStatisticsPending = readiness?.ready !== 1;
  const page = organizerPage(search);
  // full-ten has its own compact archive index. Do not run the general
  // closure-snapshot projection here; it scans every organizer merge snapshot
  // even though this page only needs visibility for archived series.
  const needsVisibility = ['overview','titles','records','history','backfill','evidence','frequency'].includes(tab);
  const hasClosure = needsVisibility && await hasOrganizerClosureView(env.DB);
  const hiddenIds = needsVisibility ? await readAdminVisibility(env, hasClosure) : [];
  if (tab === 'titles') {
    data.series = await readAdminSeriesPage(env, search, hiddenIds, page);
    data.pagination = page;
    data.currentPredictions = await readOrganizerCurrentPredictions(env, currentIssue, false, data.series.map(row => Number(row.id)), hiddenIds);
  } else if (tab === 'overview') {
    data.scopeStats = await readAdminScope(env, hiddenIds) as unknown as OrganizerScopeStats;
  } else if (tab === 'records' || tab === 'history' || tab === 'backfill') {
    data.records = await readAdminRecordPage(env, search, hiddenIds, page, tab);
    data.pagination = page;
  } else if (tab === 'evidence') {
    data.evidence = await readAdminEvidencePage(env, search, hiddenIds, page);
    data.pagination = page;
  } else if (tab === 'frequency') {
    const requested = query.issueNo ? Number(query.issueNo) : undefined;
    const result = await readOrganizerCurrentFrequency(env, currentIssue, requested, hiddenIds);
    data.frequencyIssue = result.issueNo;
    data.currentFrequency = result.currentFrequency;
    data.frequency = result.rows;
    data.series = await readAdminSeriesMetadata(env, (result.currentFrequency?.series ?? []).map(row => row.seriesId));
    data.currentPredictions = (result.currentFrequency?.series ?? []).map(row => ({
      seriesId: row.seriesId, issueNo: row.issueNo, pickText: row.pickText, numbersJson: JSON.stringify(row.numbers),
      gameplay: row.gameplay, subPlay: row.subPlay, direction: row.direction,
    }));
  } else if (tab === 'full-ten') {
    const pageData = await readTenPlusArchivePage(env.DB, {
      archiveDate: query.archiveDate || undefined,
      issueNo: query.issueNo ? Number(query.issueNo) : undefined,
      gameplay: query.gameplay || undefined,
      columnId: query.columnId ? Number(query.columnId) : undefined,
      verificationFilter: query.verificationFilter === 'checked' || query.verificationFilter === 'unchecked' ? query.verificationFilter : undefined,
      directionFilter: query.directionFilter === 'positive' || query.directionFilter === 'exclude' || query.directionFilter === 'pending' ? query.directionFilter : undefined,
      resultFilter: query.resultFilter === 'hit' || query.resultFilter === 'miss' ? query.resultFilter : undefined,
      page: page.page,
      pageSize: page.size,
    });
    data.tenPlusArchive = pageData;
    data.pagination = { ...page, hasNext: pageData.hasNext };
  } else if (tab === 'rules') {
    data.ruleYearControl = await readOrganizerRuleYearControl(env);
    const year = query.ruleYear && /^20\d{2}$/u.test(query.ruleYear) ? Number(query.ruleYear) : data.ruleYearControl.currentYear;
    query.ruleSource = (query.ruleSource ?? '').trim().slice(0, 80);
    const catalog = await readOrganizerRuleCatalog(env, year, query.ruleSource || undefined, true);
    data.ruleCatalog = catalog.catalog;
    data.numberAttributes = catalog.numberAttributes;
    data.numberAttributeProvenance = catalog.provenance;
    data.ruleSources = (await env.DB.prepare('SELECT source_key AS sourceKey,name FROM sources ORDER BY name,source_key').all<{ sourceKey: string; name: string }>()).results
      .map(row => ({ key: row.sourceKey, name: row.name }));
    const rules = await env.DB.prepare(`SELECT id,rule_type AS ruleType,rule_scope AS ruleScope,verification_status AS verificationStatus,
      pattern,replacement,gameplay,is_enabled AS isEnabled,sort_order AS sortOrder,updated_at AS updatedAt
      FROM article_organizer_rules ORDER BY rule_scope,rule_type,sort_order,id`).all<Record<string, unknown>>();
    data.rules = rules.results ?? [];
  } else if (tab === 'settings') {
    data.automaticEnabled = await getOrganizerAutomaticSetting(env);
  }
  if (tab === 'overview' || tab === 'settings') {
    data.lastRun = await env.DB.prepare(`SELECT run_id AS runId,mode,status,current_issue AS currentIssue,article_count AS articleCount,
      series_count AS seriesCount,error,started_at AS startedAt,finished_at AS finishedAt,change_summary_json AS changeSummary,
      rows_read AS rowsRead,rows_written AS rowsWritten,query_count AS queryCount,duration_ms AS durationMs
      FROM article_organizer_runs ORDER BY started_at DESC LIMIT 1`).first<Record<string, unknown>>();
  }
  if (['titles','records','history','backfill','full-ten'].includes(tab)) {
    // Column names are configuration, not a DISTINCT join over all series.
    const columns = await env.DB.prepare('SELECT id,name FROM source_columns ORDER BY name,id').all<Record<string, unknown>>();
    data.availableColumns = (columns.results ?? []).map(row => ({ id: Number(row.id), name: String(row.name ?? '') }));
  }
  return data;
}

export async function getArticleOrganizerData(env: OrganizerReadEnv, search: URLSearchParams, readEnv: OrganizerReadEnv = env): Promise<OrganizerData> {
  let cache = organizerReadCaches.get(env.DB);
  if (!cache) {
    cache = { entries: new Map(), pending: new Map(), busyUntil: 0 };
    organizerReadCaches.set(env.DB, cache);
  }
  // Cache entries must never survive a rule-generation change or a pending
  // transition, including stale-on-busy fallbacks in another Worker isolate.
  // A stale page is safe only after the current generation has been read.
  // If that read is busy, retry once and fail closed during its cooldown.
  if (Date.now() < (cache.gateBusyUntil ?? 0)) throw new OrganizerReadBusyError();
  const readGeneration = async () => {
    const gate = await readOrganizerRuleImpactGate(readEnv.DB);
    const ready = await readEnv.DB.prepare(`SELECT ${organizerRuleImpactReadySql()} AS ready`).first<{ ready: number }>();
    return { gate, ready };
  };
  let generation: Awaited<ReturnType<typeof readGeneration>>;
  try {
    try { generation = await readGeneration(); }
    catch (error) {
      if (!isOrganizerReadBusy(error)) throw error;
      await new Promise(resolve => setTimeout(resolve, 300 + Math.floor(Math.random() * 200)));
      generation = await readGeneration();
    }
  } catch (error) {
    if (!isOrganizerReadBusy(error)) throw error;
    cache.gateBusyUntil = Date.now() + 10_000;
    throw new OrganizerReadBusyError();
  }
  const { gate, ready } = generation;
  const key = `${search.toString()}|ruleGate=${JSON.stringify(gate)}|ready=${ready?.ready === 1}`;
  const now = Date.now();
  const previous = cache.entries.get(key);
  if (previous && now - previous.at < 2_000) return { ...previous.data, readCache: { stale: false, updatedAt: new Date(previous.at).toISOString() } };
  const stale = () => previous && Date.now() - previous.at < 60_000
    ? { ...previous.data, readCache: { stale: true, updatedAt: new Date(previous.at).toISOString() } } : undefined;
  if (now < cache.busyUntil) {
    const fallback = stale();
    if (fallback) return fallback;
    throw new OrganizerReadBusyError();
  }
  const pending = cache.pending.get(key);
  if (pending) return pending;
  const work = (async () => {
    try {
      let data: OrganizerData;
      try { data = await loadOrganizerAdminPage(readEnv, search); }
      catch (error) {
        if (!isOrganizerReadBusy(error)) throw error;
        // One bounded retry. Subsequent requests share a short cooldown.
        await new Promise(resolve => setTimeout(resolve, 300 + Math.floor(Math.random() * 200)));
        data = await loadOrganizerAdminPage(readEnv, search);
      }
      const at = Date.now();
      if (cache!.entries.size >= 64) cache!.entries.delete(cache!.entries.keys().next().value!);
      cache!.entries.set(key, { at, data });
      return data;
    } catch (error) {
      if (!isOrganizerReadBusy(error)) throw error;
      cache!.busyUntil = Date.now() + 10_000;
      const fallback = stale();
      if (fallback) return fallback;
      throw new OrganizerReadBusyError();
    } finally { cache!.pending.delete(key); }
  })();
  cache.pending.set(key, work);
  return work;
}
