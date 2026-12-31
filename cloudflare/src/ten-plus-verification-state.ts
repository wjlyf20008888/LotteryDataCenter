export type TenPlusVerificationBucket =
  | 'formal_hit'
  | 'formal_miss'
  | 'provisional_hit'
  | 'provisional_miss'
  | 'pending'
  | 'unknown';

export interface TenPlusVerificationState {
  token: string;
  timing: 'pre_draw' | 'post_draw' | 'unknown';
  reason: string;
  bucket: TenPlusVerificationBucket;
  objective: boolean;
  formal: boolean;
  provisional: boolean;
  pending: boolean;
}

export interface TenPlusVerificationSummary {
  scanned: number;
  formal: number;
  formalHits: number;
  formalMisses: number;
  provisional: number;
  provisionalHits: number;
  provisionalMisses: number;
  checked: number;
  hits: number;
  misses: number;
  pending: number;
  unknown: number;
  accounted: number;
  completionRate: number | null;
  partitionComplete: boolean;
}

function timingValue(value: string | undefined): TenPlusVerificationState['timing'] {
  return value === 'pre_draw' || value === 'post_draw' ? value : 'unknown';
}

/** Parse the compact D1 value without merging evidence quality into outcome. */
export function parseTenPlusVerificationStatus(value: unknown): TenPlusVerificationState {
  const parts = String(value ?? '').split('|');
  const token = parts[0] || 'unverified';
  const timing = timingValue(parts[1]);
  const reason = parts.slice(2).join('|').trim();
  switch (token) {
    case 'verified_hit':
      return { token, timing, reason, bucket: 'formal_hit', objective: true, formal: true, provisional: false, pending: false };
    case 'verified_miss':
      return { token, timing, reason, bucket: 'formal_miss', objective: true, formal: true, provisional: false, pending: false };
    case 'provisional_hit':
      return { token, timing, reason, bucket: 'provisional_hit', objective: true, formal: false, provisional: true, pending: false };
    case 'provisional_miss':
      return { token, timing, reason, bucket: 'provisional_miss', objective: true, formal: false, provisional: true, pending: false };
    case 'pending_verification':
    case 'conflict':
    case 'unverified':
      return { token, timing, reason: reason || '尚未完成核对', bucket: 'pending', objective: false, formal: false, provisional: false, pending: true };
    default:
      return { token, timing, reason: reason || '状态未登记，待核验', bucket: 'unknown', objective: false, formal: false, provisional: false, pending: false };
  }
}

/** Encode one mutually exclusive persisted state. */
export function encodeTenPlusVerificationStatus(input: {
  status: string;
  timing: TenPlusVerificationState['timing'];
  reason: string;
  sourceVerified: number | null;
}): string {
  const token = input.status === 'verified_hit' || input.status === 'verified_miss'
    ? input.sourceVerified === 1 && input.timing === 'pre_draw'
      ? input.status
      : input.status === 'verified_hit' ? 'provisional_hit' : 'provisional_miss'
    : input.status;
  return [token, input.timing, input.reason.replace(/[|]/gu, '／').slice(0, 240)].join('|');
}

/** Aggregate each persisted row into exactly one bucket. */
export function summarizeTenPlusVerificationStatuses(values: readonly unknown[]): TenPlusVerificationSummary {
  const summary: TenPlusVerificationSummary = {
    scanned: values.length, formal: 0, formalHits: 0, formalMisses: 0,
    provisional: 0, provisionalHits: 0, provisionalMisses: 0,
    checked: 0, hits: 0, misses: 0, pending: 0, unknown: 0, accounted: 0, completionRate: null, partitionComplete: false,
  };
  for (const value of values) {
    const state = parseTenPlusVerificationStatus(value);
    switch (state.bucket) {
      case 'formal_hit': summary.formal++; summary.formalHits++; summary.checked++; summary.hits++; break;
      case 'formal_miss': summary.formal++; summary.formalMisses++; summary.checked++; summary.misses++; break;
      case 'provisional_hit': summary.provisional++; summary.provisionalHits++; summary.checked++; summary.hits++; break;
      case 'provisional_miss': summary.provisional++; summary.provisionalMisses++; summary.checked++; summary.misses++; break;
      case 'pending': summary.pending++; break;
      case 'unknown': summary.unknown++; break;
    }
    summary.accounted++;
  }
  summary.completionRate = summary.scanned === 0 ? null : Math.round((summary.checked / summary.scanned) * 1000) / 10;
  summary.partitionComplete = summary.accounted === summary.scanned
    && summary.checked === summary.hits + summary.misses
    && summary.formal === summary.formalHits + summary.formalMisses
    && summary.provisional === summary.provisionalHits + summary.provisionalMisses;
  return summary;
}

export function formatTenPlusVerificationStatus(value: unknown): string {
  const state = parseTenPlusVerificationStatus(value);
  const labels: Record<TenPlusVerificationBucket, string> = {
    formal_hit: '正式核验·命中',
    formal_miss: '正式核验·未中',
    provisional_hit: '暂核·命中',
    provisional_miss: '暂核·未中',
    pending: '待核验',
    unknown: '状态未确认',
  };
  const timing = state.timing === 'pre_draw' ? '开奖前记录' : state.timing === 'post_draw' ? '事后核对' : '采集时点未确认';
  return [labels[state.bucket], timing, state.reason].filter(Boolean).join('；');
}
