import type {
  CollectionTiming,
  DrawRecord,
  DrawScope,
  DrawStatus,
  HistoryStats,
  IssueIdentity,
  PredictionRecord,
  VerificationResult,
} from './lottery-verification-model';
import { resolveVerificationTiming } from './lottery-verification-rules';

const MAX_NUMBER = 49;
const DRAW_NUMBER_COUNT = 7;
const FRONT_NUMBER_COUNT = 6;

function validNumber(value: unknown): value is number {
  return Number.isInteger(value) && Number(value) >= 1 && Number(value) <= MAX_NUMBER;
}
function readNumber(value: unknown): number | undefined {
  const number = typeof value === 'string' && /^\d{1,2}$/u.test(value.trim()) ? Number(value) : value;
  return validNumber(number) ? number : undefined;
}

function readNumberList(value: unknown): number[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const values = value.map(readNumber);
  if (!values.every((item): item is number => item !== undefined)) return undefined;
  if (new Set(values).size !== values.length) return undefined;
  return values;
}

function readStrictSevenNumberText(value: string): number[] | null | undefined {
  const text = value.trim();
  if (!text || text.length > 160) return undefined;
  const tokens = text.split(/[\s,，、|/+]+/u).filter(Boolean);
  if (tokens.length !== DRAW_NUMBER_COUNT || !tokens.every((token) => /^\d{1,2}$/u.test(token))) return undefined;
  const numbers = tokens.map(Number);
  if (!numbers.every(validNumber) || new Set(numbers).size !== numbers.length) return null;
  return numbers;
}

export interface ParsedDrawNumbers {
  orderedNumbers: number[];
  frontSix?: number[];
  specialNumber?: number;
  positioned: boolean;
  status: 'confirmed' | 'invalid' | 'unknown';
  reason: string;
}

/**
 * Parse the stored draw payload without sorting or silently removing values.
 * A bare seven-number array is positional by contract; a `numbers`-only object
 * is deliberately not positional because the source order is unknown.
 */
export function parseDrawNumbersJson(raw: unknown): ParsedDrawNumbers {
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) return { orderedNumbers: [], positioned: false, status: 'unknown', reason: '开奖数据为空' };
    try { parsed = JSON.parse(text); } catch {
      const numbers = readStrictSevenNumberText(text);
      return numbers ? { orderedNumbers: [...numbers], frontSix: numbers.slice(0, FRONT_NUMBER_COUNT), specialNumber: numbers[FRONT_NUMBER_COUNT], positioned: true, status: 'confirmed', reason: '纯文本严格包含7位开奖号码' }
        : numbers === null ? { orderedNumbers: [], positioned: false, status: 'invalid', reason: '纯文本开奖号码越界或重复' }
          : { orderedNumbers: [], positioned: false, status: 'unknown', reason: '纯文本不是严格的7位开奖号码格式' };
    }
  }

  if (Array.isArray(parsed)) {
    const numbers = readNumberList(parsed);
    if (!numbers) return { orderedNumbers: [], positioned: false, status: 'invalid', reason: '开奖数组包含越界、重复或非整数号码' };
    if (numbers.length !== DRAW_NUMBER_COUNT) return { orderedNumbers: numbers, positioned: false, status: 'unknown', reason: '开奖数组不是明确的7位顺序数据' };
    return { orderedNumbers: numbers, frontSix: numbers.slice(0, FRONT_NUMBER_COUNT), specialNumber: numbers[FRONT_NUMBER_COUNT], positioned: true, status: 'confirmed', reason: '七位数组按原始顺序保留' };
  }

  if (!parsed || typeof parsed !== 'object') return { orderedNumbers: [], positioned: false, status: 'unknown', reason: '开奖数据为空或类型未知' };
  const object = parsed as Record<string, unknown>;
  const regularValue = object.regularNumbers ?? object.frontSix ?? object.regular ?? object['平码'] ?? object['前六位'];
  const specialValue = object.specialNumber ?? object.special ?? object['特码'] ?? object['第七位'];
  const regular = readNumberList(regularValue);
  const special = readNumber(specialValue);
  if (regularValue !== undefined || specialValue !== undefined) {
    if (!regular || regular.length !== FRONT_NUMBER_COUNT || special === undefined || regular.includes(special)) {
      return { orderedNumbers: [], positioned: false, status: 'invalid', reason: '平码或特码字段不满足6+1位约束' };
    }
    return { orderedNumbers: [...regular, special], frontSix: [...regular], specialNumber: special, positioned: true, status: 'confirmed', reason: '对象字段明确提供前六位和第七位' };
  }

  const textValue = object.openCode ?? object.open_code ?? object.drawResult ?? object.draw_result ?? object.resultText;
  if (typeof textValue === 'string') {
    const numbers = readStrictSevenNumberText(textValue);
    if (numbers) return { orderedNumbers: [...numbers], frontSix: numbers.slice(0, FRONT_NUMBER_COUNT), specialNumber: numbers[FRONT_NUMBER_COUNT], positioned: true, status: 'confirmed', reason: '对象文本字段严格包含7位开奖号码' };
    if (numbers === null) return { orderedNumbers: [], positioned: false, status: 'invalid', reason: '对象文本开奖号码越界或重复' };
  }
  const numberValue = object.numbers ?? object.drawNumbers ?? object.draw_numbers;
  const numbers = readNumberList(numberValue);
  if (numberValue !== undefined && Array.isArray(numberValue) && !numbers) return { orderedNumbers: [], positioned: false, status: 'invalid', reason: 'numbers字段包含越界、重复或非整数号码' };
  if (!numbers) return { orderedNumbers: [], positioned: false, status: 'unknown', reason: '对象没有可识别的开奖号码字段' };
  return { orderedNumbers: numbers, positioned: false, status: 'unknown', reason: '仅有numbers字段，未声明前六位与特码位置' };
}

/**
 * Parse the year-scoped key formats currently stored by the organizer and
 * draw tables, including `2027:001`, `2027-001`, and
 * `lottery_id:2027:001`.  Leading zeroes are presentation only.
 */
export function parseIssueIdentity(issueKey: unknown): IssueIdentity | undefined {
  if (typeof issueKey !== 'string' || !issueKey.trim()) return undefined;
  const match = /^(?:[A-Za-z0-9_-]+[:/])?(\d{4})[-:/](\d{1,4})$/u.exec(issueKey.trim());
  if (!match) return undefined;
  const issueYear = Number(match[1]);
  const issueNo = Number(match[2]);
  if (!Number.isSafeInteger(issueYear) || issueYear < 2000 || issueYear > 2100
    || !Number.isSafeInteger(issueNo) || issueNo < 1 || issueNo > 9999) return undefined;
  return { issueYear, issueNo };
}

function dateOnly(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const match = /^(\d{4}-\d{2}-\d{2})(?:T|\s|$)/u.exec(value.trim());
  return match?.[1];
}

function resolveDrawIdentity(input: { issueKey: string; issueNo: number; issueYear?: number; drawDate?: string }): { identity?: IssueIdentity; reliable: boolean } {
  const keyIdentity = parseIssueIdentity(input.issueKey);
  if (keyIdentity && keyIdentity.issueNo !== input.issueNo) return { reliable: false };
  if (keyIdentity && input.issueYear !== undefined && keyIdentity.issueYear !== input.issueYear) return { reliable: false };
  const issueYear = input.issueYear ?? keyIdentity?.issueYear;
  const drawDate = dateOnly(input.drawDate);
  if (!Number.isSafeInteger(input.issueNo) || input.issueNo < 1 || input.issueNo > 9999
    || !Number.isSafeInteger(issueYear) || issueYear! < 2000 || issueYear! > 2100
    || !drawDate || !/^\d{4}-\d{2}-\d{2}$/u.test(drawDate)
    || Number(drawDate.slice(0, 4)) !== issueYear) return { identity: issueYear ? { issueYear, issueNo: input.issueNo } : undefined, reliable: false };
  const date = new Date(`${drawDate}T00:00:00.000Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== drawDate) return { identity: { issueYear, issueNo: input.issueNo }, reliable: false };
  return { identity: { issueYear, issueNo: input.issueNo }, reliable: true };
}

function resolvePredictionIdentity(prediction: PredictionRecord): IssueIdentity | undefined {
  const keyIdentity = parseIssueIdentity(prediction.issueKey);
  if (keyIdentity && keyIdentity.issueNo !== prediction.issueNo) return undefined;
  const issueYear = prediction.issueYear ?? keyIdentity?.issueYear;
  if (!Number.isSafeInteger(issueYear) || issueYear! < 2000 || issueYear! > 2100
    || !Number.isSafeInteger(prediction.issueNo) || prediction.issueNo < 1 || prediction.issueNo > 9999) return undefined;
  const resolvedYear = issueYear as number;
  if (keyIdentity && keyIdentity.issueYear !== resolvedYear) return undefined;
  return { issueYear: resolvedYear, issueNo: prediction.issueNo };
}

function resultIdentity(prediction: PredictionRecord): Pick<VerificationResult, 'issueKey' | 'issueNo' | 'issueYear'> {
  const identity = resolvePredictionIdentity(prediction);
  return {
    issueKey: prediction.issueKey,
    issueNo: prediction.issueNo,
    ...(identity ? { issueYear: identity.issueYear } : {}),
  };
}

export function toDrawRecord(input: {
  issueKey: string;
  issueNo: number;
  issueYear?: number;
  drawDate?: string;
  status: DrawStatus;
  numbersJson: unknown;
  identityReliable?: boolean;
}): DrawRecord {
  const parsed = parseDrawNumbersJson(input.numbersJson);
  const drawStatus = input.status === 'confirmed' && parsed.status === 'confirmed' ? 'confirmed' : input.status === 'confirmed' ? (parsed.status === 'invalid' ? 'invalid' : 'unknown') : input.status;
  const resolved = resolveDrawIdentity(input);
  return {
    issueKey: input.issueKey,
    issueNo: input.issueNo,
    issueYear: resolved.identity?.issueYear,
    drawDate: input.drawDate,
    drawStatus,
    orderedNumbers: parsed.orderedNumbers,
    frontSix: parsed.frontSix,
    specialNumber: parsed.specialNumber,
    positioned: parsed.positioned,
    identityReliable: input.identityReliable !== false && resolved.reliable,
    verificationReason: parsed.reason,
  };
}

function selectedDrawNumbers(draw: DrawRecord, scope: DrawScope): number[] | undefined {
  if (draw.drawStatus !== 'confirmed' || !draw.identityReliable) return undefined;
  if (!draw.positioned) return undefined;
  if (draw.orderedNumbers.length !== DRAW_NUMBER_COUNT || !hasValidPredictionNumbers(draw.orderedNumbers)
    || !draw.frontSix || draw.frontSix.length !== FRONT_NUMBER_COUNT
    || !draw.frontSix.every((number, index) => number === draw.orderedNumbers[index])
    || draw.specialNumber !== draw.orderedNumbers[FRONT_NUMBER_COUNT]) return undefined;
  if (scope === 'front_six') return draw.frontSix;
  if (scope === 'seventh') return [draw.specialNumber];
  return scope === 'all_7' ? draw.orderedNumbers : undefined;
}

function predictionTiming(prediction: PredictionRecord): CollectionTiming {
  return prediction.timingEvidence === undefined ? prediction.collectionTiming ?? 'unknown' : resolveVerificationTiming(prediction.timingEvidence, prediction);
}

function pendingResult(prediction: PredictionRecord, drawStatus: DrawStatus, reason: string): VerificationResult {
  const timing = predictionTiming(prediction);
  return {
    ...resultIdentity(prediction),
    checkStatus: 'pending_verification',
    drawStatus,
    drawScope: prediction.drawScope,
    checkedNumbers: [],
    verificationReason: reason,
    collectionTiming: timing,
    postDrawCollected: timing === 'post_draw',
    eligibleForRate: false,
    ...(prediction.ruleFingerprint ? { ruleFingerprint: prediction.ruleFingerprint } : {}),
  };
}

function drawScopeLabel(scope: DrawScope): string {
  if (scope === 'front_six') return '前六平码';
  if (scope === 'seventh') return '第七特码';
  return '全部7位';
}

function hasValidPredictionNumbers(numbers: readonly number[]): boolean {
  return numbers.length > 0 && numbers.every(validNumber) && new Set(numbers).size === numbers.length;
}

function sameIssue(prediction: PredictionRecord, draw: DrawRecord): boolean {
  if (prediction.issueNo !== draw.issueNo) return false;
  const predictionIdentity = resolvePredictionIdentity(prediction);
  if (!predictionIdentity || !Number.isSafeInteger(draw.issueYear)) return false;
  if (predictionIdentity.issueYear !== draw.issueYear) return false;
  const drawIdentity = parseIssueIdentity(draw.issueKey);
  return !drawIdentity || (drawIdentity.issueYear === predictionIdentity.issueYear && drawIdentity.issueNo === predictionIdentity.issueNo);
}

export function verifyPrediction(prediction: PredictionRecord, draw?: DrawRecord): VerificationResult {
  const timing = predictionTiming(prediction);
  const postDrawCollected = timing === 'post_draw';
  if (prediction.currentPrediction || prediction.recordStatus === 'prediction') return {
    ...resultIdentity(prediction), checkStatus: 'not_applicable', drawStatus: draw?.drawStatus ?? 'not_drawn', drawScope: prediction.drawScope,
    checkedNumbers: [], verificationReason: '当期预测不参与历史核对', collectionTiming: timing, postDrawCollected, eligibleForRate: false,
    ...(prediction.ruleFingerprint ? { ruleFingerprint: prediction.ruleFingerprint } : {}),
  };
  if (prediction.conflict) return { ...pendingResult(prediction, draw?.drawStatus ?? 'unknown', '证据冲突，保留冲突状态'), checkStatus: 'conflict' };
  if (prediction.recordStatus === 'gap') return pendingResult(prediction, draw?.drawStatus ?? 'unknown', `记录缺失：${prediction.missingKind ?? '未分类'}`);
  if (!draw) return pendingResult(prediction, 'unknown', '没有对应开奖记录');
  if (draw.drawStatus === 'confirmed' && !draw.identityReliable) return pendingResult(prediction, draw.drawStatus, '开奖记录缺少可靠的年份/期号身份');
  if (!sameIssue(prediction, draw)) return pendingResult(prediction, draw.drawStatus, '预测记录与开奖记录不是同一期，拒绝交叉核对');
  if (draw.drawStatus === 'not_drawn') return pendingResult(prediction, draw.drawStatus, '该期尚未开奖');
  if (draw.drawStatus !== 'confirmed') {
    const detail = draw.verificationReason?.trim();
    return pendingResult(prediction, draw.drawStatus, detail ? `开奖记录待核验：${detail}` : '开奖记录未确认或格式无效，待核验');
  }
  if (!hasValidPredictionNumbers(prediction.numbers) || !['正选', '排除', '不中'].includes(prediction.direction)) return pendingResult(prediction, draw.drawStatus, '预测号码或玩法方向尚未核验');
  const drawn = selectedDrawNumbers(draw, prediction.drawScope);
  if (!drawn) return pendingResult(prediction, draw.drawStatus, `开奖数据无法按${drawScopeLabel(prediction.drawScope)}定位，待核验`);

  const hitCount = prediction.numbers.filter((number) => drawn.includes(number)).length;
  const expectedHitCount = prediction.requiredHitCount ?? 1;
  const isExclusion = prediction.direction === '排除' || prediction.direction === '不中';
  if (!Number.isSafeInteger(expectedHitCount) || expectedHitCount < 1 || expectedHitCount > Math.min(prediction.numbers.length, drawn.length)
    || (isExclusion && expectedHitCount !== 1)
    || (prediction.selectionCount != null && (!Number.isSafeInteger(prediction.selectionCount) || prediction.selectionCount !== prediction.numbers.length))) {
    return pendingResult(prediction, draw.drawStatus, '玩法选择数量或命中阈值无效，需核验规则');
  }
  const hit = isExclusion ? hitCount === 0 : hitCount >= expectedHitCount;
  return {
    ...resultIdentity(prediction),
    checkStatus: hit ? 'verified_hit' : 'verified_miss',
    drawStatus: draw.drawStatus,
    drawScope: prediction.drawScope,
    hitCount,
    expectedHitCount,
    checkedNumbers: drawn,
    verificationReason: isExclusion ? (hit ? '排除/不中范围内未出现预测号码' : '排除/不中范围内出现预测号码') : `${hitCount}/${expectedHitCount} 个预测号码命中核对范围`,
    collectionTiming: timing,
    postDrawCollected,
    // Post-draw or unknown-timing records may be displayed as an observed
    // result, but never contribute to the historical hit-rate denominator.
    eligibleForRate: timing === 'pre_draw',
    ...(prediction.ruleFingerprint ? { ruleFingerprint: prediction.ruleFingerprint } : {}),
  };
}

export function summarizeHistory(results: readonly VerificationResult[]): HistoryStats {
  let hitCount = 0; let missCount = 0; let pendingCount = 0; let conflictCount = 0; let postDrawCount = 0;
  let notApplicableCount = 0; let notDrawnCount = 0; let invalidDrawCount = 0; let unknownDrawCount = 0;
  for (const result of results) {
    if (result.postDrawCollected) postDrawCount += 1;
    if (result.checkStatus === 'not_applicable') notApplicableCount += 1;
    else if (result.checkStatus === 'conflict') conflictCount += 1;
    else if (result.drawStatus === 'not_drawn') notDrawnCount += 1;
    else if (result.drawStatus === 'invalid') invalidDrawCount += 1;
    else if (result.drawStatus === 'unknown') unknownDrawCount += 1;
    else if (result.checkStatus === 'verified_hit' && result.eligibleForRate) hitCount += 1;
    else if (result.checkStatus === 'verified_miss' && result.eligibleForRate) missCount += 1;
    else if (result.checkStatus === 'pending_verification') pendingCount += 1;
  }
  const sampleCount = hitCount + missCount;
  return { sampleCount, hitCount, missCount, pendingCount, conflictCount, postDrawCount, notApplicableCount, notDrawnCount, invalidDrawCount, unknownDrawCount, hitRate: sampleCount ? hitCount / sampleCount : null };
}

/**
 * The objective comparison and the trust of the evidence are separate facts.
 * A result can therefore be a real hit/miss comparison while still being only
 * provisional when the draw source is not verified or the capture time is not
 * proven to be before the draw.
 */
export type VerificationSourceState = 'verified' | 'unverified' | 'unknown';
export type VerificationEvidenceTier = 'formal' | 'provisional' | 'pending' | 'not_applicable';
export type VerificationOutcome = 'hit' | 'miss' | 'pending' | 'conflict' | 'not_applicable';

export interface SourcedVerificationResult extends VerificationResult {
  /** The normalized D1 source_verified value; null means it was not known. */
  sourceVerified: 0 | 1 | null;
  sourceState: VerificationSourceState;
  evidenceTier: VerificationEvidenceTier;
  outcome: VerificationOutcome;
  /** Stable article/archive/record identity used for idempotent summaries. */
  subjectKey?: string;
}

export interface VerificationBatchSummary extends HistoryStats {
  /** Number of rows supplied before stable-key de-duplication. */
  totalCount: number;
  /** Number of unique rows counted. A key is required to de-duplicate safely. */
  uniqueCount: number;
  duplicateCount: number;
  /** Both formal and provisional objective comparisons. */
  comparedCount: number;
  formalCount: number;
  provisionalCount: number;
  formalHitCount: number;
  formalMissCount: number;
  provisionalHitCount: number;
  provisionalMissCount: number;
  objectiveHitCount: number;
  objectiveMissCount: number;
}

function normalizeSourceVerified(value: unknown): 0 | 1 | null {
  if (value === 1 || value === true || value === '1') return 1;
  if (value === 0 || value === false || value === '0') return 0;
  return null;
}

function sourceStateFor(value: 0 | 1 | null): VerificationSourceState {
  return value === 1 ? 'verified' : value === 0 ? 'unverified' : 'unknown';
}

function outcomeFor(status: VerificationResult['checkStatus']): VerificationOutcome {
  if (status === 'verified_hit') return 'hit';
  if (status === 'verified_miss') return 'miss';
  if (status === 'conflict') return 'conflict';
  if (status === 'not_applicable') return 'not_applicable';
  return 'pending';
}

/**
 * Attach source/timing provenance without changing the objective comparison.
 * Formal history statistics require both a verified draw source and proven
 * pre-draw evidence. Unknown timing or an unverified source remains visible as
 * a provisional hit/miss, rather than being silently dropped or promoted.
 */
export function classifyVerificationResult(
  result: VerificationResult,
  sourceVerified?: unknown,
  subjectKey?: string,
): SourcedVerificationResult {
  const normalizedSource = normalizeSourceVerified(sourceVerified);
  const outcome = outcomeFor(result.checkStatus);
  const compared = outcome === 'hit' || outcome === 'miss';
  const formal = compared && normalizedSource === 1 && result.collectionTiming === 'pre_draw' && result.eligibleForRate;
  const evidenceTier: VerificationEvidenceTier = outcome === 'not_applicable'
    ? 'not_applicable'
    : compared ? (formal ? 'formal' : 'provisional')
      : outcome === 'conflict' || outcome === 'pending' ? 'pending' : 'pending';
  return {
    ...result,
    sourceVerified: normalizedSource,
    sourceState: sourceStateFor(normalizedSource),
    evidenceTier,
    outcome,
    eligibleForRate: formal,
    ...(subjectKey ? { subjectKey } : {}),
  };
}

/**
 * Compare a prediction against the stored seven-number draw and classify the
 * evidence in one operation. This is the adapter used by callers that have
 * the D1 `source_verified` flag; callers without that flag must not infer a
 * formal historical result.
 */
export function verifyPredictionWithSourceState(
  prediction: PredictionRecord,
  draw: DrawRecord | undefined,
  options: { sourceVerified?: unknown; subjectKey?: string } = {},
): SourcedVerificationResult {
  return classifyVerificationResult(verifyPrediction(prediction, draw), options.sourceVerified, options.subjectKey);
}

/**
 * Summarize a batch without mixing formal and provisional results. Duplicate
 * rows are removed only when the caller provides the same stable subjectKey;
 * this avoids accidentally merging two different articles for one issue.
 */
export function summarizeVerificationBatch(
  results: readonly SourcedVerificationResult[],
): VerificationBatchSummary {
  const unique: SourcedVerificationResult[] = [];
  const seen = new Set<string>();
  let duplicateCount = 0;
  for (const result of results) {
    if (result.subjectKey && seen.has(result.subjectKey)) {
      duplicateCount += 1;
      continue;
    }
    if (result.subjectKey) seen.add(result.subjectKey);
    unique.push(result);
  }

  let formalHitCount = 0;
  let formalMissCount = 0;
  let provisionalHitCount = 0;
  let provisionalMissCount = 0;
  let pendingCount = 0;
  let conflictCount = 0;
  let postDrawCount = 0;
  let notApplicableCount = 0;
  let notDrawnCount = 0;
  let invalidDrawCount = 0;
  let unknownDrawCount = 0;
  for (const result of unique) {
    if (result.postDrawCollected) postDrawCount += 1;
    if (result.evidenceTier === 'formal' && result.outcome === 'hit') formalHitCount += 1;
    else if (result.evidenceTier === 'formal' && result.outcome === 'miss') formalMissCount += 1;
    else if (result.evidenceTier === 'provisional' && result.outcome === 'hit') provisionalHitCount += 1;
    else if (result.evidenceTier === 'provisional' && result.outcome === 'miss') provisionalMissCount += 1;
    else if (result.outcome === 'not_applicable') notApplicableCount += 1;
    else if (result.outcome === 'conflict') conflictCount += 1;
    else if (result.drawStatus === 'not_drawn') notDrawnCount += 1;
    else if (result.drawStatus === 'invalid') invalidDrawCount += 1;
    else if (result.drawStatus === 'unknown') unknownDrawCount += 1;
    else pendingCount += 1;
  }
  const formalCount = formalHitCount + formalMissCount;
  const provisionalCount = provisionalHitCount + provisionalMissCount;
  const comparedCount = formalCount + provisionalCount;
  return {
    sampleCount: formalCount,
    hitCount: formalHitCount,
    missCount: formalMissCount,
    pendingCount,
    conflictCount,
    postDrawCount,
    notApplicableCount,
    notDrawnCount,
    invalidDrawCount,
    unknownDrawCount,
    hitRate: formalCount ? formalHitCount / formalCount : null,
    totalCount: results.length,
    uniqueCount: unique.length,
    duplicateCount,
    comparedCount,
    formalCount,
    provisionalCount,
    formalHitCount,
    formalMissCount,
    provisionalHitCount,
    provisionalMissCount,
    objectiveHitCount: formalHitCount + provisionalHitCount,
    objectiveMissCount: formalMissCount + provisionalMissCount,
  };
}
