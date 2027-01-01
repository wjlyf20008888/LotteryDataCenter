import { describe, expect, it } from 'vitest';
import { parseTenPlusIssueSelection } from '../src/admin';
import { extractTenPlusCurrentPrediction, verifyTenPlusArchiveForIssue } from '../src/article-organizer-ten-plus-verification';

describe('generic year-scoped ten-plus verification', () => {
  it('keeps the selected 2026/365 identity together', () => {
    expect(parseTenPlusIssueSelection(new URLSearchParams({
      issueYear: '2026', issueNo: '365', archiveDate: '2026-12-31',
    }))).toEqual({ issueYear: 2026, issueNo: 365, archiveDate: '2026-12-31' });
    expect(parseTenPlusIssueSelection(new URLSearchParams({
      issueYear: '2027', issueNo: '1', archiveDate: '2026-12-31',
    }))).toBeNull();
  });

  it('extracts the requested annual block without mixing the same issue number', () => {
    const body = [
      '2026年365期', '号码：【49】开 ??',
      '2027年365期', '号码：【01】开 ??',
    ].join('\n');
    expect(extractTenPlusCurrentPrediction(body, 365, 2026)).toContain('49');
    expect(extractTenPlusCurrentPrediction(body, 365, 2027)).toContain('01');
  });

  it('uses the explicit year in the draw join for 2027 issue 001', async () => {
    const queries: string[] = [];
    const db = {
      prepare(sql: string) {
        queries.push(sql);
        return {
          bind: (..._args: unknown[]) => ({
            all: async <T>() => ({ results: [] as T[] }),
            first: async <T>() => null as T | null,
          }),
        };
      },
      batch: async () => [],
    };
    const summary = await verifyTenPlusArchiveForIssue(db as never, { issueYear: 2027, issueNo: 1 });
    expect(summary).toMatchObject({ issueYear: 2027, issueNo: 1, scanned: 0 });
    expect(queries[0]).toContain('d.issue_year=?');
    expect(queries[0]).toContain('ar.current_issue_no=?');

    const colonKeySummary = await verifyTenPlusArchiveForIssue(db as never, { issueYear: 2026, issueNo: 365, issueKey: '2026:365' });
    expect(colonKeySummary).toMatchObject({ issueYear: 2026, issueNo: 365, scanned: 0 });
  });
});
