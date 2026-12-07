export interface IssueDecision {
  accepted: boolean;
  pending: boolean;
  reason: 'accepted' | 'missing-current-issue' | 'unknown-content-issue' | 'issue-mismatch';
  detectedIssue?: number;
}

const ISSUE_PATTERNS = [
  /(?:第\s*)?(\d{1,4})\s*期/giu,
  /(?:issue|no\.?|期数)\s*[:：#-]?\s*(\d{1,4})/giu,
  /(?:col|issue|period)[\\/_-](\d{1,4})(?:[\\/_-]|\.)/giu,
];

export function resolveIssue(text: string | undefined | null): number | undefined {
  if (!text) return undefined;
  for (const pattern of ISSUE_PATTERNS) {
    pattern.lastIndex = 0;
    const match = pattern.exec(text);
    const value = Number(match?.[1]);
    if (Number.isSafeInteger(value) && value > 0 && value <= 9999) return value;
  }
  return undefined;
}

/** Resolve the last issue explicitly present in visible text. */
export function resolveLatestIssue(text: string | undefined | null): number | undefined {
  if (!text) return undefined;
  const matches: number[] = [];
  for (const pattern of ISSUE_PATTERNS) {
    pattern.lastIndex = 0;
    for (const match of text.matchAll(pattern)) {
      const value = Number(match[1]);
      if (Number.isSafeInteger(value) && value > 0 && value <= 9999) matches.push(value);
    }
  }
  return matches.at(-1);
}

export function evaluateIssue(options: { currentIssue?: number; detectedIssue?: number; requireCurrentIssue?: boolean }): IssueDecision {
  if (options.currentIssue === undefined) {
    return options.requireCurrentIssue
      ? { accepted: false, pending: true, reason: 'missing-current-issue', detectedIssue: options.detectedIssue }
      : { accepted: true, pending: false, reason: 'accepted', detectedIssue: options.detectedIssue };
  }
  if (options.detectedIssue === undefined) {
    return options.requireCurrentIssue
      ? { accepted: false, pending: true, reason: 'unknown-content-issue' }
      : { accepted: true, pending: false, reason: 'accepted' };
  }
  return options.detectedIssue === options.currentIssue
    ? { accepted: true, pending: false, reason: 'accepted', detectedIssue: options.detectedIssue }
    : { accepted: false, pending: false, reason: 'issue-mismatch', detectedIssue: options.detectedIssue };
}

export function isCurrentIssue(currentIssue: number | undefined, detectedIssue: number | undefined): boolean {
  return currentIssue !== undefined && detectedIssue === currentIssue;
}
