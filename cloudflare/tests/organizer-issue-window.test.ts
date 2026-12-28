import { describe, expect, it } from 'vitest';
import { planOrganizerIssueWindow, type WindowIssue } from '../src/organizer-issue-window';

const issue = (issueYear: number, issueNo: number): WindowIssue => ({
  issueYear, issueNo, issueKey: `${issueYear}-${issueNo}`, order: issueYear * 10000 + issueNo,
});
const prior = Array.from({ length: 9 }, (_, n) => issue(2026, 44 + n));
const draws = [
  { issueYear: 2026, issueNo: 51, drawDate: '2026-12-24' },
  { issueYear: 2026, issueNo: 52, drawDate: '2026-12-27' },
  { issueYear: 2027, issueNo: 1, drawDate: '2027-01-02' },
];
const keys = (issues: WindowIssue[]) => issues.map((i) => i.issueKey);

describe('ordered organizer windows', () => {
  it('rolls ten distinct issues across the proven boundary and evicts the oldest slot', () => {
    const first = issue(2027, 1);
    const initial = planOrganizerIssueWindow(first, [...prior, first, ...prior], draws);
    expect(keys(initial.issues)).toEqual(['2027-1', ...[...prior].reverse().map((i) => i.issueKey)]);
    expect(initial.uncertainBoundary).toBe(false);
    const second = issue(2027, 2);
    const rolled = planOrganizerIssueWindow(second, [...prior, first, second], draws);
    expect(keys(rolled.issues)).toEqual(['2027-2', '2027-1', ...prior.slice(1).reverse().map((i) => i.issueKey)]);
  });

  it('fills known annual gaps, then accepts a backfill without changing the window', () => {
    const first = issue(2027, 1);
    const sparse = prior.filter((i) => i.issueNo !== 49 && i.issueNo !== 52);
    const before = planOrganizerIssueWindow(first, [...sparse, first], draws.slice(0, 2),
      { issueNo: 52, drawDate: '2026-12-27' });
    expect(keys(before.issues)).toContain('2026-49');
    expect(keys(before.issues)).toContain('2026-52');
    expect(before.uncertainBoundary).toBe(false);
    expect(keys(planOrganizerIssueWindow(first, [...sparse, first, issue(2026, 49)], draws).issues))
      .toEqual(keys(before.issues));
  });

  it('does not invent an annual boundary from a date, a guessed last number or an unmatched control', () => {
    const first = issue(2027, 1);
    const result = planOrganizerIssueWindow(first, [first, issue(2026, 50)], [],
      { issueNo: 52, drawDate: '2026-12-27' });
    expect(keys(result.issues)).toEqual(['2027-1', '2026-50']);
    expect(result.uncertainBoundary).toBe(true);
    const mismatch = planOrganizerIssueWindow(first, [first, issue(2026, 50)], draws.slice(0, 2),
      { issueNo: 51, drawDate: '2026-12-24' });
    expect(mismatch.uncertainBoundary).toBe(true);
  });

  it('retains same-article unscoped history and gaps without assigning a year', () => {
    const current = issue(2026, 362);
    const legacy = (issueNo: number): WindowIssue => ({ issueNo, issueKey: String(issueNo), order: issueNo });
    const result = planOrganizerIssueWindow(current, [current, legacy(360), legacy(359), legacy(352)], []);
    expect(result.uncertainBoundary).toBe(true);
    expect(keys(result.issues)).toEqual(['2026-362', '361', '360', '359', '358', '357', '356', '355', '354', '353']);
    expect(result.issues.slice(1).every((i) => i.issueYear == null)).toBe(true);
    expect(result.issues.some((i) => i.issueNo === 352)).toBe(false);
    const boundary = planOrganizerIssueWindow(issue(2027, 1), [issue(2027, 1), legacy(52)], []);
    expect(keys(boundary.issues)).toEqual(['2027-1']);
  });

  it('does not assign a year to a legacy identity or cross a conflicting draw sequence', () => {
    const legacy = { issueNo: 1, issueKey: '1', order: 1 };
    expect(planOrganizerIssueWindow(legacy, [legacy], draws).issues).toEqual([legacy]);
    const first = issue(2027, 1);
    const conflicting = [...draws, { issueYear: 2026, issueNo: 53, drawDate: '2026-12-23' }];
    expect(planOrganizerIssueWindow(first, [first, issue(2026, 50)], conflicting).uncertainBoundary).toBe(true);
  });

  it('fills early current-year gaps only with a proven boundary and series evidence in both years', () => {
    const current = issue(2027, 4);
    const result = planOrganizerIssueWindow(current, [current, issue(2026, 50)], draws);
    expect(keys(result.issues)).toEqual(['2027-4', '2027-3', '2027-2', '2027-1', '2026-52', '2026-51', '2026-50']);
  });
});
