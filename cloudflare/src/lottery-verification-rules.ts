import {
  canonicalGameplayName,
  lotteryManagerBaselineAttributes,
  LOTTERY_MANAGER_2026_REFERENCE,
  type NumberAttributeRow,
  type RuleCatalogEntry,
  type RuleEffectiveContext,
} from './article-organizer-rule-library';
import type { CollectionTiming, DrawScope, PredictionRecord, VerificationPlayRule, VerificationTimingEvidence } from './lottery-verification-model';
import { ORGANIZER_PLAY_DEFINITIONS, ORGANIZER_COMBINATION_THRESHOLDS, organizerExplicitDrawScopes } from './organizer-play-policy';
import { isOtherIdentifiedGameplay } from './organizer-rule-category';

/** Bump when scope, timing, or verification policy changes. */
export const VERIFICATION_POLICY_VERSION = 'verification-policy-v3';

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
}

const SIMPLE_PLAYS = new Set(ORGANIZER_PLAY_DEFINITIONS
  .filter(rule => rule.scopePolicy === 'explicit').flatMap(rule => [rule.name, rule.canonical]));
const KNOWN_PLAY_NAMES = new Set(ORGANIZER_PLAY_DEFINITIONS
  .flatMap(rule => [rule.name, rule.canonical]));

/** Source labels may use traditional characters for the same explicit scope. */
function normalizeVerificationLabel(value: string): string {
  return value.trim().replace(/特碼/gu, '特码').replace(/平碼/gu, '平码')
    .replace(/號碼/gu, '号码').replace(/組合/gu, '组合').replace(/待識別/gu, '待识别');
}

/** Resolve only explicitly stated scopes. Selection count alone cannot establish a draw scope. */
export function resolveVerificationPlay(input: VerificationPlayInput): VerificationPlayRule | undefined {
  if (!['正选', '排除', '不中'].includes(input.direction)) return undefined;
  const canonical = canonicalGameplayName(input.gameplay);
  if (!KNOWN_PLAY_NAMES.has(input.gameplay) && !KNOWN_PLAY_NAMES.has(canonical)) return undefined;
  if (isOtherIdentifiedGameplay(canonical) || input.gameplay === '其他') return undefined;
  const text = [input.sourceLabel, input.subPlay, input.gameplay].map(normalizeVerificationLabel).filter(Boolean).join(' / ');
  if (/待识别|待核|生肖号码|肖码组合|平特|特肖|特尾|平肖|平尾/u.test(text)) return undefined;
  const scopes: DrawScope[] = organizerExplicitDrawScopes(text);
  // Organizer classifications can contain a derived scope. Only the original
  // record label establishes it for verification.
  const sourceScopes = organizerExplicitDrawScopes(normalizeVerificationLabel(input.sourceLabel));
  if (scopes.length !== 1 || sourceScopes.length !== 1 || sourceScopes[0] !== scopes[0]) return undefined;
  const groups = [...text.matchAll(/[一二三四五六七八九十\d]+中[一二三四五六七八九十\d]+/gu)].map(match => match[0]);
  const distinctGroups = [...new Set(groups)];
  if (distinctGroups.length) {
    const rule = distinctGroups.length === 1 ? ORGANIZER_COMBINATION_THRESHOLDS[distinctGroups[0]] : undefined;
    if (!rule || scopes[0] !== 'front_six' || input.direction !== '正选') return undefined;
    return { scope: 'front_six', selectionCount: rule[0], requiredHitCount: rule[1] };
  }
  if (/组合/u.test(text) || (/中[一二三四五六七八九十\d]+/u.test(text) && input.direction !== '不中')) return undefined;
  if (scopes[0] === 'all_7' && !SIMPLE_PLAYS.has(input.gameplay) && !SIMPLE_PLAYS.has(canonicalGameplayName(input.gameplay))) return undefined;
  return { scope: scopes[0], requiredHitCount: 1 };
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
