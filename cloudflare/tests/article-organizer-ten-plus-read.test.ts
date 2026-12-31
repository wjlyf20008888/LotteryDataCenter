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
  prepare(sql: string) { this.queries.push(sql); return new Statement(this, sql); }
  first<T>(sql: string, _args: unknown[]) {
    if (sql.includes('COUNT(*) AS count')) return { archiveDate: '2026-12-29', issueNo: 363, count: 1 } as T;
    if (sql.includes('ORDER BY archive_date DESC,current_issue_no DESC,id DESC')) return { archiveDate: '2026-12-29', issueNo: 363 } as T;
    return null as T | null;
  }
  all<T>(sql: string, _args: unknown[]) {
    if (sql.includes('SELECT a.id,a.article_key')) {
      return { results: [{ id: 1, articleKey: 'a:1', articleId: 1, sourceId: 1, columnId: 1, sourceArticleId: '1',
        archiveDate: '2026-12-29', currentIssueNo: 363, currentIssueKey: '2026:363', sourceName: '来源', columnName: '栏目',
        title: '测试资料', gameplay: '生肖', subPlay: '一肖', direction: '正选', recordCount: 10,
        issueNumbersJson: '[363,362,361,360,359,358,357,356,355,354]', recordsJson: '[]',
        currentPredictionText: '鼠', contentHash: 'hash', verificationStatus: 'unverified',
        drawYear: 2026, drawDate: '2026-12-30', drawTime: null, drawNumbers: '[1,2,3,4,5,6,7]', drawSourceVerified: 1 }] } as { results: T[] };
    }
    return { results: [] as T[] };
  }
}

describe('ten-plus archive landing read', () => {
  it('joins the bounded latest-node predicates with AND', async () => {
    const db = new FakeDb();
    const page = await readTenPlusArchivePage(db as never);
    expect(page.selectedIssue).toBe(363);
    expect(page.rows).toHaveLength(1);
    const countQuery = db.queries.find((sql) => sql.includes('COUNT(*) AS count')) ?? '';
    expect(countQuery).toContain('WHERE 1=1 AND archive_date IS ? AND current_issue_no IS ?');
  });
});
