import type {
  CollectionTiming,
  DrawRecord,
  DrawScope,
  DrawStatus,
  HistoryStats,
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

function hasReliableDrawIdentity(input: { issueKey: string; issueNo: number; issueYear?: number; drawDate?: string }): boolean {
  if (!Number.isSafeInteger(input.issueNo) || input.issueNo < 1 || input.issueNo > 9999
    || !Number.isSafeInteger(input.issueYear) || input.issueYear! < 2000 || input.issueYear! > 2100
    || !input.drawDate || !/^\d{4}-\d{2}-\d{2}$/u.test(input.drawDate)
    || Number(input.drawDate.slice(0, 4)) !== input.issueYear) return false;
  const date = new Date(`${input.drawDate}T00:00:00.000Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== input.drawDate) return false;
  const key = /^(?:[A-Za-z0-9_-]+:)?(\d{4})[:-](\d{1,4})$/u.exec(input.issueKey);
  return !key || (Number(key[1]) === input.issueYear && Number(key[2]) === input.issueNo);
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
  return {
    issueKey: input.issueKey,
    issueNo: input.issueNo,
    issueYear: input.issueYear,
    drawDate: input.drawDate,
    drawStatus,
    orderedNumbers: parsed.orderedNumbers,
    frontSix: parsed.frontSix,
    specialNumber: parsed.specialNumber,
    positioned: parsed.positioned,
    identityReliable: input.identityReliable !== false && hasReliableDrawIdentity(input),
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
    issueKey: prediction.issueKey,
    issueNo: prediction.issueNo,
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
  if (!Number.isSafeInteger(prediction.issueYear) || prediction.issueYear !== draw.issueYear) return false;
  const key = prediction.issueKey && /^(?:[A-Za-z0-9_-]+:)?(\d{4})[:-](\d{1,4})$/u.exec(prediction.issueKey);
  return !key || (Number(key[1]) === prediction.issueYear && Number(key[2]) === prediction.issueNo);
}

export function verifyPrediction(prediction: PredictionRecord, draw?: DrawRecord): VerificationResult {
  const timing = predictionTiming(prediction);
  const postDrawCollected = timing === 'post_draw';
  if (prediction.currentPrediction || prediction.recordStatus === 'prediction') return {
    issueKey: prediction.issueKey, issueNo: prediction.issueNo, checkStatus: 'not_applicable', drawStatus: draw?.drawStatus ?? 'not_drawn', drawScope: prediction.drawScope,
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
    issueKey: prediction.issueKey,
    issueNo: prediction.issueNo,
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
