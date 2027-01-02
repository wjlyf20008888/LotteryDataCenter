import { describe, expect, it } from 'vitest';
import { extractTenPlusCurrentPrediction, verifyTenPlusArchiveForIssue } from '../src/article-organizer-ten-plus-verification';

type StoredRow = Record<string, unknown>;

class Statement {
  constructor(private readonly db: FakeDb, private readonly sql: string, private readonly args: unknown[] = []) {}
  bind(...args: unknown[]) { return new Statement(this.db, this.sql, args); }
  async all<T>() { return this.db.all<T>(this.sql, this.args); }
  async first<T>() {
    return (this.sql.includes('FROM draw_rule_contexts') ? { ruleYear: 2026, ruleVersion: 'lotterymanager-2026-reference' } : null) as T | null;
  }
  async run() { return this.db.run(this.sql, this.args); }
}

class FakeDb {
  readonly queries: string[] = [];
  readonly writes: unknown[][] = [];
  constructor(readonly archiveRows: StoredRow[]) {}
  prepare(sql: string) { this.queries.push(sql); return new Statement(this, sql); }
  all<T>(sql: string, args: unknown[]) {
    if (sql.includes('FROM article_organizer_ten_plus_archive')) {
      const explicit = args.length === 4;
      const issueNo = Number(args[explicit ? 2 : 1]);
      const year = explicit ? Number(args[1]) : undefined;
      return { results: this.archiveRows.filter(row => Number(row.currentIssueNo) === issueNo
        && (year == null || String(row.currentIssueKey) === `${year}-${issueNo}`)) as T[] };
    }
    if (sql.includes('SELECT id,rule_key AS ruleKey')) return { results: [] as T[] };
    if (sql.includes('article_organizer_')) return { results: [] as T[] };
    throw new Error(`unexpected query: ${sql}`);
  }
  run(sql: string, args: unknown[]) {
    this.writes.push(args);
    if (sql.includes('UPDATE article_organizer_ten_plus_archive')) {
      const [gameplay, subPlay, direction, currentPredictionText, status, _updatedAt, id] = args;
      const row = this.archiveRows.find(item => Number(item.id) === Number(id));
      if (row) Object.assign(row, { gameplay, subPlay, direction, currentPredictionText, oldStatus: status });
    }
    return { success: true, meta: { changes: 1 } };
  }
  async batch(statements: Statement[]) {
    const results = [];
    for (const statement of statements) results.push(await statement.run());
    return results;
  }
}

function archiveRow(issueYear: number, issueNo: number): StoredRow {
  return {
    id: issueYear, articleId: issueYear, currentIssueNo: issueNo, currentIssueKey: `${issueYear}-${issueNo}`,
    title: `${issueYear}年${issueNo}期特码资料`, sourceName: '测试来源', gameplay: '号码', subPlay: '特码', direction: '正选',
    currentPredictionText: '', recordsJson: '[]',
    bodyText: `${issueYear}年${issueNo}期\n特码：07 开 ??\n${issueYear}年${issueNo - 1}期\n特码：12 开 12`,
    archiveDate: '2027-01-01', collectedAt: '2027-01-01T20:00:00+08:00',
    drawYear: issueYear, drawDate: `${issueYear}-01-01`, drawTime: `${issueYear}-01-01T21:36:00+08:00`,
    drawNumbers: JSON.stringify([1, 2, 3, 4, 5, 6, 7]), sourceVerified: 1, oldStatus: 'unverified',
  };
}

describe('365 ten-plus archive selection', () => {
  it('extracts the target year and issue block without using a prior issue', () => {
    const body = [
      '2026年365期 特码：07 开 ??',
      '2026年364期 特码：12 开 12',
      '2025年365期 特码：49 开 49',
    ].join('\n');

    expect(extractTenPlusCurrentPrediction(body, 365, 2026)).toBe('特码：07 开 ??');
    expect(extractTenPlusCurrentPrediction(body, 365, 2025)).toBe('特码：49 开 49');
    expect(extractTenPlusCurrentPrediction(body, 364, 2026)).toBe('特码：12 开 12');
    expect(extractTenPlusCurrentPrediction('2027年第001期 特码：08 开 ??\n2026年第365期 特码：07 开 ??', 1, 2027)).toBe('特码：08 开 ??');
  });

  it('selects 2026/365 by annual archive identity even when collection date is 2027', async () => {
    const db = new FakeDb([archiveRow(2026, 365), archiveRow(2027, 365)]);
    const summary = await verifyTenPlusArchiveForIssue(db as never, { issueYear: 2026, issueNo: 365 });

    expect(summary).toMatchObject({ issueYear: 2026, issueNo: 365, scanned: 1, checked: 1, hits: 1, provisional: 1, pending: 0, updated: 1 });
    expect(db.archiveRows[0].oldStatus).toMatch(/^provisional_hit\|/u);
    expect(db.archiveRows[1].oldStatus).toBe('unverified');
    const query = db.queries.find(sql => sql.includes('FROM article_organizer_ten_plus_archive')) ?? '';
    expect(query).toContain('d.issue_year=?');

    const positional = await verifyTenPlusArchiveForIssue(new FakeDb([archiveRow(2026, 365)]) as never, 2026, 365);
    expect(positional).toMatchObject({ issueYear: 2026, issueNo: 365, scanned: 1 });
  });
});
