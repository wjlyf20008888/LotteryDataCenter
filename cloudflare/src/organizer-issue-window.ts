/** An annual identity is supplied by the source, never inferred from a date. */
export interface WindowIssue {
  issueNo: number;
  issueKey: string;
  issueYear?: number;
  issueEpoch?: number;
  order: number;
}

export interface VerifiedWindowDraw {
  issueNo: number;
  issueYear: number;
  drawDate: string;
}

export interface WindowControlPredecessor {
  issueNo: number;
  drawDate: string;
}

const annualKey = (year: number, issueNo: number): WindowIssue => ({
  issueNo, issueYear: year, issueKey: `${year}-${issueNo}`, order: year * 10000 + issueNo,
});

/** Plan at most ten slots. Only verified draw chronology or a matching control
 * predecessor can establish a year boundary. Unproven boundaries retain the
 * explicit source identities without inventing the previous year's final issue.
 */
export function planOrganizerIssueWindow(
  current: WindowIssue,
  known: readonly WindowIssue[],
  draws: readonly VerifiedWindowDraw[],
  predecessor?: WindowControlPredecessor,
): { issues: WindowIssue[]; uncertainBoundary: boolean } {
  const ordered = [...new Map(known.filter((item) => item.order <= current.order)
    .map((item) => [item.issueKey, item])).values()].sort((a, b) => b.order - a.order);
  if (current.issueYear == null) {
    if (current.issueEpoch != null) return { issues: ordered.slice(0, 10), uncertainBoundary: false };
    const first = Math.max(1, current.issueNo - 9, Math.min(current.issueNo, ...ordered.map((i) => i.issueNo)));
    return { issues: Array.from({ length: current.issueNo - first + 1 }, (_, offset) => {
      const issueNo = current.issueNo - offset;
      return { issueNo, issueKey: String(issueNo), order: issueNo };
    }), uncertainBoundary: false };
  }

  // The caller may retain unscoped blocks from the same source article for
  // review. Keep their original identities visible without assigning the
  // current year to them or to gaps. Never cross a year boundary this way.
  const legacy = ordered.filter((item) => item.issueYear == null && item.issueEpoch == null
    && item.issueNo < current.issueNo && item.issueNo >= current.issueNo - 9);
  if (current.issueEpoch == null && current.issueNo >= 10 && legacy.length) {
    const scoped = ordered.filter((item) => item.issueYear === current.issueYear);
    const issues: WindowIssue[] = [current];
    for (let n = current.issueNo - 1; n > current.issueNo - 10; n--) {
      const explicit = scoped.filter((item) => item.issueNo === n);
      const unscoped = legacy.filter((item) => item.issueNo === n);
      // Ambiguous or absent identities remain unscoped placeholders.
      issues.push(explicit.length === 1 ? explicit[0] : unscoped.length === 1 ? unscoped[0]
        : { issueNo: n, issueKey: String(n), order: n });
    }
    return { issues, uncertainBoundary: true };
  }

  const year = current.issueYear;
  const validDraws = draws.filter((d) => Number.isSafeInteger(d.issueNo) && d.issueNo > 0 && d.issueNo <= 9999
    && Number.isSafeInteger(d.issueYear) && d.drawDate.startsWith(`${d.issueYear}-`)
    && /^\d{4}-\d{2}-\d{2}$/u.test(d.drawDate) && Number.isFinite(Date.parse(`${d.drawDate}T00:00:00Z`))
    && new Date(`${d.drawDate}T00:00:00Z`).toISOString().slice(0, 10) === d.drawDate);
  const dates = new Map<string, number>();
  for (const d of validDraws) dates.set(d.drawDate, (dates.get(d.drawDate) ?? 0) + 1);
  const firstDraws = validDraws.filter((d) => d.issueYear === year && d.issueNo === 1);
  const firstDraw = firstDraws.length === 1 && dates.get(firstDraws[0].drawDate) === 1 ? firstDraws[0] : undefined;
  const priorDraws = validDraws.filter((d) => d.issueYear === year - 1)
    .sort((a, b) => b.drawDate.localeCompare(a.drawDate));
  const lastDraw = priorDraws[0];
  const uniqueLast = lastDraw && dates.get(lastDraw.drawDate) === 1
    && priorDraws.every((d, index) => index === 0 || (dates.get(d.drawDate) === 1 && d.issueNo < priorDraws[index - 1].issueNo));
  const boundaryProven = !!uniqueLast && (firstDraw ? lastDraw.drawDate < firstDraw.drawDate
    : current.issueNo === 1 && predecessor?.issueNo === lastDraw.issueNo && predecessor.drawDate === lastDraw.drawDate);

  const result: WindowIssue[] = [];
  let uncertainBoundary = false;
  const years = [...new Set([year, ...ordered.flatMap((i) => i.issueYear == null ? [] : [i.issueYear])])]
    .filter((y) => y <= year).sort((a, b) => b - a);
  let previousYear = year;
  for (const y of years) {
    if (result.length >= 10) break;
    const inYear = ordered.filter((i) => i.issueYear === y && (y !== year || i.issueNo <= current.issueNo));
    if (!inYear.length) continue;
    let start = y === year ? current.issueNo : Math.max(...inYear.map((i) => i.issueNo));
    if (y !== year) {
      const proven = previousYear === year && y === year - 1 && boundaryProven && lastDraw.issueNo >= start;
      if (proven) start = lastDraw.issueNo;
      else uncertainBoundary = true;
    }
    const crossesBoundary = y === year && boundaryProven && ordered.some((i) => i.issueYear === year - 1
      && i.issueNo <= lastDraw.issueNo);
    const end = crossesBoundary ? 1 : Math.min(...inYear.map((i) => i.issueNo));
    const byNo = new Map(inYear.map((i) => [i.issueNo, i]));
    for (let n = start; n >= end && result.length < 10; n--) result.push(byNo.get(n) ?? annualKey(y, n));
    previousYear = y;
  }
  return { issues: result, uncertainBoundary };
}
