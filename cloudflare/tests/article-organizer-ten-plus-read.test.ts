import { describe, expect, it } from 'vitest';
import { readTenPlusArchivePage } from '../src/article-organizer-ten-plus';

class Statement {
  constructor(private readonly db: FakeDb, private readonly sql: string, private readonly args: unknown[] = []) {}
  bind(...args: unknown[]) { return new Statement(this.db, this.sql, args); }
  async first<T>() { return this.db.first<T>(this.sql, this.args); }
  async all<T>() { return this.db.all<T>(this.sql, this.args); }
}

class FakeDb {
  readonly queries: string[] = [];
  readonly args: unknown[][] = [];
  constructor(private readonly navigationRows: Array<Record<string, unknown>> = [
    { archiveDate: '2026-12-29', issueNo: 363, issueKey: '2026:363', count: 1 },
  ]) {}
  private issueFromArgs(args: unknown[]): number {
    return args.map((value) => Number(value)).find((value) => Number.isSafeInteger(value) && value > 0) ?? 363;
  }
  prepare(sql: string) { this.queries.push(sql); return new Statement(this, sql); }
  first<T>(sql: string, args: unknown[]) {
    this.args.push(args);
    const issueNo = this.issueFromArgs(args);
    if (sql.includes('COUNT(*) AS total')) return { total: 2, checked: 1, hits: 1, misses: 0, pending: 1 } as T;
    if (sql.includes('COUNT(*) AS count')) return { archiveDate: '2026-12-29', issueNo, count: 1 } as T;
    if (sql.includes('ORDER BY archive_date DESC,current_issue_no DESC,id DESC')) return { archiveDate: '2026-12-29', issueNo } as T;
    return null as T | null;
  }
  all<T>(sql: string, args: unknown[]) {
    this.args.push(args);
    if (sql.includes('GROUP BY archive_date,current_issue_no')) {
      return { results: (sql.includes('current_issue_key AS issueKey')
        ? this.navigationRows
        : [{ archiveDate: '2026-12-29', issueNo: this.issueFromArgs(args), issueKey: '2026:363', count: 1 }]) } as { results: T[] };
    }
    if (sql.includes('SELECT a.id,a.article_key')) {
      const issueNo = this.issueFromArgs(args);
      return { results: [{ id: 1, articleKey: 'a:1', articleId: 1, sourceId: 1, columnId: 1, sourceArticleId: '1',
        archiveDate: '2026-12-29', currentIssueNo: issueNo, currentIssueKey: `2026:${issueNo}`, sourceName: '来源', columnName: '栏目',
        title: '测试资料', gameplay: '生肖', subPlay: '一肖', direction: '正选', recordCount: 10,
        issueNumbersJson: '[363,362,361,360,359,358,357,356,355,354]', recordsJson: '[]',
        currentPredictionText: '鼠', contentHash: 'hash', verificationStatus: 'unverified',
        drawYear: 2026, drawDate: '2026-12-30', drawTime: null, drawNumbers: '[1,2,3,4,5,6,7]', drawSourceVerified: 1 }] } as { results: T[] };
    }
    return { results: [] as T[] };
  }
}

describe('ten-plus archive landing read', () => {
  it('keeps all archive nodes independent from article filters', async () => {
    const db = new FakeDb();
    const page = await readTenPlusArchivePage(db as never, { gameplay: '生肖', verificationFilter: 'checked', page: 1, pageSize: 50 });
    expect(page.selectedIssue).toBe(364);
    expect(page.rows).toHaveLength(1);
    const summaryQuery = db.queries.find((sql) => sql.includes('COUNT(*) AS total') && sql.includes('archive_date IS ?')) ?? '';
    expect(summaryQuery).toContain('WHERE 1=1 AND archive_date IS ? AND current_issue_no IS ?');
  });

  it('keeps an explicit 364th-issue page bounded to 364 and never scans prior issue nodes', async () => {
    const db = new FakeDb();
    const page = await readTenPlusArchivePage(db as never, { issueNo: 364, page: 1, pageSize: 50 });

    expect(page.selectedIssue).toBe(364);
    expect(page.rows[0].currentIssueNo).toBe(364);
    expect(db.queries.filter((sql) => sql.includes('FROM article_organizer_ten_plus_archive')).length).toBe(5);
    const flattenedArgs = db.args.flat().map(String);
    expect(flattenedArgs).toContain('364');
    expect(flattenedArgs).not.toEqual(expect.arrayContaining(['360', '361', '362', '363']));
  });

  it('pushes verification, direction and result filters into the D1 page query and returns database totals', async () => {
    const db = new FakeDb();
    const page = await readTenPlusArchivePage(db as never, {
      issueNo: 364, verificationFilter: 'checked', directionFilter: 'exclude', resultFilter: 'miss', page: 1, pageSize: 50,
    });
    const rowQuery = db.queries.find((sql) => sql.includes('SELECT a.id,a.article_key')) ?? '';
    expect(rowQuery).toContain('a.verification_status');
    expect(rowQuery).toContain("a.direction IN ('排除','不中')");
    expect(rowQuery).toContain('a.verification_status LIKE');
    expect(page.filteredSummary).toMatchObject({ total: 2, checked: 1, hits: 1, pending: 1 });
    expect(page.periodSummary).toMatchObject({ total: 2, checked: 1 });
    const navigationQuery = db.queries.find((sql) => sql.includes('current_issue_key AS issueKey')) ?? '';
    expect(navigationQuery).toContain('WHERE archive_date IS NOT NULL AND current_issue_no IS NOT NULL');
    expect(navigationQuery).not.toContain('verification_status');
    expect(navigationQuery).not.toContain("direction IN ('排除','不中')");
  });

  it('keeps every historical date node, including the 2026/2027 boundary, independent from row filters', async () => {
    const db = new FakeDb([
      { archiveDate: '2027-01-01', issueNo: 1, issueKey: '2027:1', count: 1 },
      ...[365, 364, 363, 362, 361, 360].map((issueNo) => ({
        archiveDate: `2026-12-${String(issueNo - 334).padStart(2, '0')}`,
        issueNo,
        issueKey: `2026:${issueNo}`,
        count: 1,
      })),
    ]);
    const page = await readTenPlusArchivePage(db as never, {
      archiveDate: '2026-12-31', issueNo: 365, gameplay: '生肖', directionFilter: 'positive', page: 1, pageSize: 25,
    });

    expect(page.dates.map((entry) => `${entry.archiveDate}:${entry.issueNo}:${entry.issueKey}`)).toEqual([
      '2027-01-01:1:2027:1', '2026-12-31:365:2026:365', '2026-12-30:364:2026:364',
      '2026-12-29:363:2026:363', '2026-12-28:362:2026:362', '2026-12-27:361:2026:361',
      '2026-12-26:360:2026:360',
    ]);
    const navigationQuery = db.queries.find((sql) => sql.includes('current_issue_key AS issueKey')) ?? '';
    expect(navigationQuery).toContain('WHERE archive_date IS NOT NULL AND current_issue_no IS NOT NULL');
    expect(navigationQuery).not.toContain('gameplay');
    expect(navigationQuery).not.toContain('direction');
  });
});
