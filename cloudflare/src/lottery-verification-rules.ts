import {
  canonicalGameplayName,
  lotteryManagerBaselineAttributes,
  LOTTERY_MANAGER_2026_REFERENCE,
  type NumberAttributeRow,
  type RuleCatalogEntry,
  type RuleEffectiveContext,
} from './article-organizer-rule-library';
import type { CollectionTiming, DrawScope, PredictionRecord, VerificationPlayRule, VerificationTimingEvidence } from './lottery-verification-model';
import {
  ORGANIZER_PLAY_DEFINITIONS,
  ORGANIZER_COMBINATION_THRESHOLDS,
  organizerCombinationGroups,
  organizerExplicitDrawScopes,
  type OrganizerPlayDefinition,
} from './organizer-play-policy';
import { isOtherIdentifiedGameplay } from './organizer-rule-category';

/** Bump when scope, timing, or verification policy changes. */
export const VERIFICATION_POLICY_VERSION = 'verification-policy-v4';

export interface PersistedDrawRuleContext {
  ruleYear: number;
  ruleVersion: string;
}

export interface PersistedDrawRuleResolution {
  rows: readonly NumberAttributeRow[];
  ruleYear?: number;
  ruleVersion?: string;
  status: 'resolved' | 'pending_review';
  reason: string;
}

/**
 * Resolve only the rule snapshot named by the persisted 0046 context.
 *
 * The issue year is deliberately not a fallback: a draw without a selected
 * rule context must remain pending.  The baseline function is the same
 * read-only 01–49 projection used by organizer/verifier code; it returns
 * pending rows for years whose annual mapping is not confirmed.
 */
export function resolvePersistedDrawRuleContext(
  context?: PersistedDrawRuleContext,
): PersistedDrawRuleResolution {
  if (!context || !Number.isSafeInteger(context.ruleYear) || context.ruleYear < 2000 || context.ruleYear > 2100
    || typeof context.ruleVersion !== 'string' || !context.ruleVersion.trim() || context.ruleVersion.trim().length > 128) {
    return { rows: [], status: 'pending_review', reason: '缺少已持久化的规则上下文' };
  }
  const ruleVersion = context.ruleVersion.trim();
  const supportedVersion = `lotterymanager-${LOTTERY_MANAGER_2026_REFERENCE.year}-reference`;
  if (context.ruleYear !== LOTTERY_MANAGER_2026_REFERENCE.year || ruleVersion !== supportedVersion) {
    return {
      rows: [], ruleYear: context.ruleYear, ruleVersion, status: 'pending_review',
      reason: '规则版本未在本地01–49规则库登记',
    };
  }
  const rows = lotteryManagerBaselineAttributes(context.ruleYear);
  const complete = rows.length === 49 && rows.every((row) =>
    row.statuses.生肖 === 'verified' && typeof row.values.生肖 === 'string' && row.values.生肖 !== '待核验'
    && row.statuses.波色 === 'verified' && typeof row.values.波色 === 'string' && row.values.波色 !== '待核验');
  return {
    rows,
    ruleYear: context.ruleYear,
    ruleVersion,
    status: complete ? 'resolved' : 'pending_review',
    reason: complete ? '使用已选择的01–49规则上下文' : '规则上下文存在，但对应年度属性尚未完整核验',
  };
}

export interface VerificationPlayInput {
  gameplay: string;
  subPlay: string;
  sourceLabel: string;
  direction: string;
  /** Optional evidence fields used by callers that retain the original line. */
  title?: string;
  pickText?: string;
}

const KNOWN_PLAY_NAMES = new Set(ORGANIZER_PLAY_DEFINITIONS
  .flatMap(rule => [rule.name, rule.canonical]));

/** Source labels may use traditional characters for the same explicit scope. */
function normalizeVerificationLabel(value: string): string {
  return value.trim().replace(/特碼/gu, '特码').replace(/平碼/gu, '平码')
    .replace(/號碼/gu, '号码').replace(/組合/gu, '组合').replace(/待識別/gu, '待识别').replace(/殺/gu, '杀');
}

/** A selection count after “必中/稳中” and before a single attribute unit
 * is not an N-in-M combination threshold. An observed author heading also
 * includes a fixed promotional score before its delimited play title.
 * Keep literal N中M, 复试/组合, scope and direction tokens intact. */
function normalizeCombinationEvidence(value: string): string {
  const normalized = normalizeVerificationLabel(value);
  return normalized
    .replace(/王中王10中7料(?=\s*[-—]\s*【)/gu, '王中王')
    .replace(/(?:必|稳)中(?=\s*[一二三四五六七八九十两\d]+\s*(?:肖|波|头|頭|尾|行|码|碼)(?![中连連组組]))/gu, '选');
}
function normalizeVerificationDirection(value: string): '正选' | '排除' | '不中' | undefined {
  const normalized = normalizeVerificationLabel(value);
  if (normalized === '正选' || normalized === '选取' || normalized === '取') return '正选';
  if (normalized === '不中') return '不中';
  if (/^(?:排除|杀|绝杀|杀号|禁|绝禁|不出|不取|不选|不入|不要|避开|剔除|干掉|砍)$/u.test(normalized)) return '排除';
  return undefined;
}

function directionMarker(text: string): '排除' | '不中' | undefined {
  const normalized = normalizeVerificationLabel(text);
  if (/不中/u.test(normalized)) return '不中';
  if (/(?:绝杀|杀|杀号|绝禁|禁|不出|不取|不选|不入|不要|避开|剔除|干掉|砍|排除)/u.test(normalized)) return '排除';
  return undefined;
}

function literalVerificationScopes(text: string): DrawScope[] {
  const normalized = normalizeVerificationLabel(text);
  const scopes: DrawScope[] = [];
  if (/特码/u.test(normalized)) scopes.push('seventh');
  if (/平码/u.test(normalized)) scopes.push('front_six');
  if (/全七位|七位开奖号码|七个开奖号码|all_7/iu.test(normalized)) scopes.push('all_7');
  return [...new Set(scopes)];
}

/**
 * Resolve scope evidence without letting the generic special-number helper
 * turn 平特肖/平特尾 into seventh. Explicit literal scopes always win over
 * a play-name default; a source label without scope remains distinct from a
 * scope inferred only by the classifier's sub-play field.
 */
function verificationScopes(text: string): DrawScope[] {
  const normalized = normalizeVerificationLabel(text);
  const literal = literalVerificationScopes(normalized);
  if (literal.length) return literal;
  if (/(?:平特[一二三四五六七八九十两\d]*肖|平特[一二三四五六七八九十两\d]*尾|连肖)/u.test(normalized)) return ['all_7'];
  return organizerExplicitDrawScopes(normalized);
}

function normalizedGameplay(input: VerificationPlayInput): string {
  const gameplay = normalizeVerificationLabel(input.gameplay ?? '');
  return /连肖/u.test(gameplay) ? '生肖' : canonicalGameplayName(gameplay);
}

export type VerificationPlayReasonCode =
  | 'valid'
  | 'unsupported_direction'
  | 'unknown_gameplay'
  | 'other_gameplay'
  | 'ambiguous_scope'
  | 'missing_scope'
  | 'scope_conflict'
  | 'direction_conflict'
  | 'unsupported_combination'
  | 'combination_scope'
  | 'combination_direction'
  | 'unresolved_play';

export interface VerificationPlayResolution {
  rule?: VerificationPlayRule;
  reasonCode: VerificationPlayReasonCode;
  reason: string;
  canonicalGameplay?: string;
  definition?: OrganizerPlayDefinition;
  scopeEvidence: 'source_label' | 'combination_label' | 'none';
  sourceScopes: readonly DrawScope[];
  evidenceScopes: readonly DrawScope[];
}

function findDefinition(input: VerificationPlayInput, canonical: string, text: string): OrganizerPlayDefinition | undefined {
  const exact = ORGANIZER_PLAY_DEFINITIONS.filter(rule => rule.name === input.gameplay);
  const canonicalMatches = ORGANIZER_PLAY_DEFINITIONS.filter(rule => rule.canonical === canonical);
  const candidates = exact.some(rule => rule.direction === input.direction) ? exact : canonicalMatches.length ? canonicalMatches : exact;
  if (!candidates.length) return undefined;
  const marker = directionMarker(text);
  return candidates.find(rule => rule.direction === input.direction && (!marker || rule.direction === marker))
    ?? candidates.find(rule => !marker || rule.direction === marker)
    ?? candidates[0];
}

function resolved(reasonCode: VerificationPlayReasonCode, reason: string, input: VerificationPlayInput,
  canonicalGameplay: string | undefined, definition: OrganizerPlayDefinition | undefined,
  sourceScopes: readonly DrawScope[], evidenceScopes: readonly DrawScope[], scopeEvidence: VerificationPlayResolution['scopeEvidence'],
  rule?: VerificationPlayRule): VerificationPlayResolution {
  return { rule, reasonCode, reason, canonicalGameplay, definition, sourceScopes, evidenceScopes, scopeEvidence };
}

function unresolved(reasonCode: VerificationPlayReasonCode, reason: string, input: VerificationPlayInput,
  canonicalGameplay: string, sourceScopes: readonly DrawScope[], evidenceScopes: readonly DrawScope[],
  definition?: OrganizerPlayDefinition): VerificationPlayResolution {
  return resolved(reasonCode, reason, input, canonicalGameplay, definition, sourceScopes, evidenceScopes, 'none');
}

/**
 * Resolve a play only when the original source label supplies an unambiguous
 * draw scope. This detailed result is the contract for callers that need to
 * show why an article remains pending instead of collapsing every failure to
 * an empty result.
 */
export function resolveVerificationPlayDetailed(input: VerificationPlayInput): VerificationPlayResolution {
  const rawEvidence = [input.sourceLabel, input.subPlay, input.gameplay, input.title, input.pickText]
    .map(value => normalizeVerificationLabel(value ?? '')).join(' / ');
  // A real compound play anywhere in the evidence keeps the original
  // combination markers; do not promote it to an ordinary one-hit check.
  const normalizeEvidence = /复[试式]|複[試式]|连肖|連肖|组合/u.test(rawEvidence)
    ? normalizeVerificationLabel : normalizeCombinationEvidence;
  const sourceLabel = normalizeEvidence(input.sourceLabel ?? '');
  const canonical = normalizedGameplay(input);
  const direction = normalizeVerificationDirection(input.direction);
  const evidenceText = [sourceLabel, input.subPlay, input.gameplay, input.title, input.pickText]
    .map(value => normalizeEvidence(value ?? '')).filter(Boolean).join(' / ');
  // subPlay/gameplay are normalized classifier fields, not independent source
  // evidence. A derived “平码” label must not override an ordinary source
  // label that is otherwise covered by the default seventh-number policy.
  const scopeEvidenceText = [sourceLabel, input.title, input.pickText]
    .map(value => normalizeEvidence(value ?? '')).filter(Boolean).join(' / ');
  const sourceScopes = verificationScopes(sourceLabel);
  const evidenceScopes = verificationScopes(scopeEvidenceText);

  if (/待识别|待核|生肖号码|肖码组合/u.test(evidenceText)) {
    return unresolved('unresolved_play', '原文仍包含待识别或未确认的玩法标记', input, canonical, sourceScopes, evidenceScopes);
  }

  if (!direction) {
    return unresolved('unsupported_direction', '玩法方向不是正选、排除或不中', input, canonical, sourceScopes, evidenceScopes);
  }
  if (isOtherIdentifiedGameplay(canonical) || input.gameplay === '其他') {
    return unresolved('other_gameplay', '该玩法已识别，但缺少可追溯的号码转换规则', input, canonical, sourceScopes, evidenceScopes);
  }
  if (!KNOWN_PLAY_NAMES.has(input.gameplay) && !KNOWN_PLAY_NAMES.has(canonical)) {
    return unresolved('unknown_gameplay', '玩法名称不在已登记规则目录中', input, canonical, sourceScopes, evidenceScopes);
  }
  const definition = findDefinition({ ...input, gameplay: normalizeVerificationLabel(input.gameplay ?? ''), direction }, canonical, evidenceText);
  if (!definition || definition.direction === '待核') {
    return unresolved('unresolved_play', '玩法定义存在，但方向或规则仍待核验', input, canonical, sourceScopes, evidenceScopes, definition);
  }
  if (/(?:平特[一二三四五六七八九十两\d]*肖|特[一二三四五六七八九十两\d]*肖)/u.test(evidenceText) && canonical !== '生肖') {
    return resolved('scope_conflict', '原文为特肖玩法，但整理结果不是生肖玩法', input, canonical, definition, sourceScopes, evidenceScopes, 'source_label');
  }
  if (/(?:平特[一二三四五六七八九十两\d]*尾|特[一二三四五六七八九十两\d]*尾)/u.test(evidenceText) && canonical !== '尾数') {
    return resolved('scope_conflict', '原文为特尾玩法，但整理结果不是尾数玩法', input, canonical, definition, sourceScopes, evidenceScopes, 'source_label');
  }
  if (/(?:平特[一二三四五六七八九十两\d]*头|特[一二三四五六七八九十两\d]*头)/u.test(evidenceText) && canonical !== '头数') {
    return resolved('scope_conflict', '原文为特头玩法，但整理结果不是头数玩法', input, canonical, definition, sourceScopes, evidenceScopes, 'source_label');
  }
  if (evidenceScopes.length > 1) {
    return resolved('ambiguous_scope', '原文同时出现多个开奖范围，无法安全确定平码、特码或全部七位', input, canonical, definition, sourceScopes, evidenceScopes, 'none');
  }
  const markerDirection = directionMarker(evidenceText);
  if (markerDirection && markerDirection !== direction) {
    return resolved('direction_conflict', `原文方向为${markerDirection}，但整理结果标记为${input.direction}`, input, canonical, definition, sourceScopes, evidenceScopes, 'source_label');
  }
  const groups = organizerCombinationGroups(evidenceText);
  if (groups.length > 1) {
    return resolved('unsupported_combination', '原文包含多个不同组合阈值，无法确定唯一核对条件', input, canonical, definition, sourceScopes, evidenceScopes, 'combination_label');
  }
  if (groups.length === 1) {
    const threshold = ORGANIZER_COMBINATION_THRESHOLDS[groups[0]];
    if (!threshold) {
      return resolved('unsupported_combination', '组合玩法缺少已登记的选数和命中阈值', input, canonical, definition, sourceScopes, evidenceScopes, 'combination_label');
    }
    if (direction !== '正选') {
      return resolved('combination_direction', '组合阈值仅支持正选，排除或不中不能复用组合命中规则', input, canonical, definition, sourceScopes, evidenceScopes, 'combination_label');
    }
    if (sourceScopes.length === 0 && evidenceScopes.length === 0) {
      return resolved('valid', '使用已登记组合玩法的默认平码范围和命中阈值', input, canonical, definition, sourceScopes, evidenceScopes, 'combination_label',
        { scope: 'front_six', selectionCount: threshold[0], requiredHitCount: threshold[1] });
    }
    if (sourceScopes.length !== 1 || evidenceScopes.length !== 1 || sourceScopes[0] !== evidenceScopes[0]) {
      return resolved('combination_scope', '组合玩法必须有明确且一致的平码范围', input, canonical, definition, sourceScopes, evidenceScopes, 'combination_label');
    }
    if (sourceScopes[0] !== 'front_six') {
      return resolved('combination_scope', '组合玩法必须使用明确的平码范围', input, canonical, definition, sourceScopes, evidenceScopes, 'combination_label');
    }
    return resolved('valid', '使用原文明确的平码组合阈值', input, canonical, definition, sourceScopes, evidenceScopes, 'combination_label',
      { scope: 'front_six', selectionCount: threshold[0], requiredHitCount: threshold[1] });
  }
  if (/组合/u.test(evidenceText) || /中[一二三四五六七八九十\d]+/u.test(evidenceText)) {
    return resolved('unsupported_combination', '组合玩法缺少已登记的选数和命中阈值', input, canonical, definition, sourceScopes, evidenceScopes, 'source_label');
  }
  if (sourceScopes.length === 0) {
    const specialDefault = /(?:平特[一二三四五六七八九十两\d]*肖|平特[一二三四五六七八九十两\d]*尾|连肖)/u.test(evidenceText)
      && literalVerificationScopes(evidenceText).length === 0;
    if (evidenceScopes.length > 0 && !specialDefault) {
      return resolved('missing_scope', '原文标签没有明确开奖范围，辅助字段的范围不能单独作为来源证据', input, canonical, definition, sourceScopes, evidenceScopes, 'none');
    }
    const defaultScope: DrawScope = specialDefault ? 'all_7' : 'seventh';
    return resolved('valid', `原文未明确范围，已识别玩法按${defaultScope === 'all_7' ? '全部七位' : '第七特码'}默认核对`, input, canonical, definition, sourceScopes, evidenceScopes, 'none',
      { scope: defaultScope, requiredHitCount: 1 });
  }
  if (sourceScopes.length !== 1 || evidenceScopes.length !== 1 || sourceScopes[0] !== evidenceScopes[0]) {
    return resolved('scope_conflict', '原文标签与玩法证据的开奖范围不一致', input, canonical, definition, sourceScopes, evidenceScopes, 'none');
  }
  if (sourceScopes[0] === 'all_7' && definition.scopePolicy === 'combination') {
    return resolved('combination_scope', '该组合玩法不能按全部七位直接核对', input, canonical, definition, sourceScopes, evidenceScopes, 'source_label');
  }
  return resolved('valid', '使用原文标签明确的开奖范围和玩法方向', input, canonical, definition, sourceScopes, evidenceScopes, 'source_label',
    { scope: sourceScopes[0], requiredHitCount: 1 });
}

/** Backwards-compatible resolver for existing verification callers. */
export function resolveVerificationPlay(input: VerificationPlayInput): VerificationPlayRule | undefined {
  return resolveVerificationPlayDetailed(input).rule;
}

/** Require an explicit timezone and valid calendar components. Date-only values cannot establish ordering. */
function instant(value?: string): number | undefined {
  if (!value) return undefined;
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(Z|[+-](\d{2}):(\d{2}))$/u.exec(value);
  if (!match) return undefined;
  const date = new Date(`${match[1]}T00:00:00.000Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== match[1]
    || Number(match[2]) > 23 || Number(match[3]) > 59 || Number(match[4]) > 59
    || (match[5] !== 'Z' && (Number(match[6]) > 14 || Number(match[7]) > 59 || (Number(match[6]) === 14 && Number(match[7]) !== 0)))) return undefined;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : undefined;
}

function sha256Value(value?: string): string | undefined {
  const match = /^(?:sha256:)?([a-f\d]{64})$/iu.exec(value ?? '');
  return match?.[1].toLowerCase();
}

/** Only independently verified capture and draw-time evidence for the current content can establish timing. */
export function resolveVerificationTiming(evidence?: VerificationTimingEvidence, issue?: { issueYear?: number; issueNo: number }): CollectionTiming {
  if (!evidence || evidence.captureEvidenceVerified !== true || evidence.drawTimeVerified !== true
    || !evidence.captureEvidenceReference?.trim() || !evidence.drawTimeReference?.trim()
    || !Number.isSafeInteger(evidence.issueYear) || evidence.issueYear! < 2000 || evidence.issueYear! > 2100
    || !Number.isSafeInteger(evidence.issueNo) || evidence.issueNo! < 1 || evidence.issueNo! > 9999
    || (issue && (issue.issueYear !== evidence.issueYear || issue.issueNo !== evidence.issueNo))) return 'unknown';
  const capturedHash = sha256Value(evidence.capturedContentSha256);
  const currentHash = sha256Value(evidence.currentContentSha256);
  const captured = instant(evidence.capturedAt);
  const drawn = instant(evidence.drawAt);
  if (!capturedHash || capturedHash !== currentHash || captured === undefined || drawn === undefined) return 'unknown';
  return captured < drawn ? 'pre_draw' : 'post_draw';
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(item => stableJson(item ?? null)).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).filter(key => record[key] !== undefined).sort().map(key => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

async function fingerprint(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(stableJson(value));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return `sha256:${Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')}`;
}

export interface VerificationRuleSnapshot {
  play: VerificationPlayRule;
  gameplay: string;
  direction: PredictionRecord['direction'];
  subPlay?: string;
  sourceKey?: string;
  year?: number;
  context?: RuleEffectiveContext;
  catalog?: readonly RuleCatalogEntry[];
  attributes?: readonly NumberAttributeRow[];
}

/** Hash the actual rule inputs and provenance. Catalog and attribute row order do not affect the result. */
export function createVerificationRuleFingerprint(snapshot: VerificationRuleSnapshot): Promise<string> {
  const catalog = (snapshot.catalog ?? []).map(({ id: _id, usedSeriesCount: _count, ...entry }) => entry)
    .map(stableJson).sort();
  const attributes = (snapshot.attributes ?? []).map(stableJson).sort();
  return fingerprint({ policy: VERIFICATION_POLICY_VERSION, reference: LOTTERY_MANAGER_2026_REFERENCE,
    play: snapshot.play, gameplay: snapshot.gameplay, direction: snapshot.direction, subPlay: snapshot.subPlay,
    sourceKey: snapshot.sourceKey, year: snapshot.year, context: snapshot.context, catalog, attributes });
}

/** Store alongside the evidence so edits to a capture or draw cutoff invalidate the timing decision. */
export function createVerificationTimingFingerprint(evidence: VerificationTimingEvidence): Promise<string> {
  return fingerprint({ policy: VERIFICATION_POLICY_VERSION, evidence, timing: resolveVerificationTiming(evidence) });
}
