import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  extractTenPlusArticleRecords,
  readTenPlusArchivePage,
  upsertTenPlusArchiveArticle,
  type TenPlusArticleInput,
} from '../src/article-organizer-ten-plus';
import { resolveVerificationPlayDetailed } from '../src/lottery-verification-rules';

type SqliteRow = Record<string, unknown>;

/** Small D1-shaped adapter backed by an isolated in-memory SQLite database. */
class LocalStatement {
  constructor(
    private readonly db: LocalD1,
    private readonly sql: string,
    private readonly args: SQLInputValue[] = [],
  ) {}

  bind(...args: SQLInputValue[]): LocalStatement {
    return new LocalStatement(this.db, this.sql, args);
  }

  async first<T extends SqliteRow>(): Promise<T | null> {
    return (this.db.sqlite.prepare(this.sql).get(...(this.args as never[])) as T | undefined) ?? null;
  }

  async all<T extends SqliteRow>(): Promise<{ results: T[] }> {
    return { results: this.db.sqlite.prepare(this.sql).all(...(this.args as never[])) as T[] };
  }

  async run(): Promise<{ success: true; meta: { changes: number; rows_written: number } }> {
    this.db.writeCount++;
    const result = this.db.sqlite.prepare(this.sql).run(...(this.args as never[]));
    const changes = Number(result.changes ?? 0);
    return { success: true, meta: { changes, rows_written: changes } };
  }
}

class LocalD1 {
  readonly sqlite = new DatabaseSync(':memory:');
  readonly sql: string[] = [];
  writeCount = 0;

  constructor() {
    this.sqlite.exec('CREATE TABLE articles(id INTEGER PRIMARY KEY)');
    this.sqlite.exec(`CREATE TABLE draw_results(
      lottery_id TEXT, issue_year INTEGER, issue_no INTEGER, draw_date TEXT, draw_time TEXT,
      numbers_json TEXT, source_verified INTEGER
    )`);
    this.sqlite.exec(readFileSync(new URL('../migrations/0045_article_organizer_ten_plus_archive.sql', import.meta.url), 'utf8'));
  }

  prepare(sql: string): LocalStatement {
    this.sql.push(sql);
    return new LocalStatement(this, sql);
  }
}

const TEN_PLUS_COLUMNS = [
  'id', 'article_key', 'article_id', 'source_id', 'column_id', 'source_article_id',
  'archive_date', 'current_issue_no', 'current_issue_key', 'source_name', 'column_name',
  'title', 'gameplay', 'sub_play', 'direction', 'record_count', 'issue_numbers_json',
  'records_json', 'current_prediction_text', 'content_hash', 'verification_status',
  'created_at', 'updated_at',
];

function tenPlusArticle(overrides: Partial<TenPlusArticleInput> = {}): TenPlusArticleInput {
  const issueNo = overrides.issueNo ?? 364;
  const issueRows = [
    `${issueNo}期：资料标题重复`,
    `${issueNo}期：特码预测：01、02 开 ??`,
    ...Array.from({ length: 9 }, (_, index) => `${issueNo - index - 1}期：平码预测：${String(index + 3).padStart(2, '0')} 开 ${String(index + 3).padStart(2, '0')}`),
  ];
  return {
    id: issueNo + 1000,
    sourceId: 1,
    columnId: 2,
    columnName: '预测栏目',
    columnKey: 'prediction',
    issueNo,
    issueKey: `2026:${issueNo}`,
    title: `${issueNo}期十期资料`,
    bodyText: issueRows.join('\n'),
    bodyHtml: issueRows.join('<br>'),
    contentHash: `hash-${issueNo}`,
    sourceArticleId: `article-${issueNo}`,
    sourceUrl: `https://example.invalid/${issueNo}`,
    collectedAt: `2026-12-${String(issueNo - 334).padStart(2, '0')}T12:00:00+08:00`,
    updatedAt: `2026-12-${String(issueNo - 334).padStart(2, '0')}T12:00:00+08:00`,
    categoryKind: 'article',
    ...overrides,
  };
}

async function archiveArticle(db: LocalD1, article: TenPlusArticleInput): Promise<void> {
  db.sqlite.prepare('INSERT OR IGNORE INTO articles(id) VALUES(?)').run(article.id);
  const saved = await upsertTenPlusArchiveArticle(db as never, article, '2026-12-31T00:00:00.000Z');
  expect(saved.qualified).toBe(true);
}

describe('新版号码统计的 ten-plus 输入契约', () => {
  it('locks the real 0045 fields and selects the substantive current prediction block', async () => {
    const db = new LocalD1();
    const article = tenPlusArticle();
    const extracted = extractTenPlusArticleRecords(article);

    expect(extracted.qualifies).toBe(true);
    expect(extracted.records).toHaveLength(10);
    expect(extracted.issueNumbers).toEqual([364, 363, 362, 361, 360, 359, 358, 357, 356, 355]);
    expect(extracted.currentPredictionText).toBe('特码预测：01、02 开 ??');
    expect(extracted.records.filter(record => record.isCurrentPrediction)).toHaveLength(1);

    await archiveArticle(db, article);
    const columns = db.sqlite.prepare('PRAGMA table_info(article_organizer_ten_plus_archive)').all() as Array<{ name: string }>;
    expect(columns.map(column => column.name)).toEqual(TEN_PLUS_COLUMNS);

    const row = db.sqlite.prepare(`SELECT archive_date,current_issue_no,current_issue_key,record_count,
      issue_numbers_json,records_json,current_prediction_text,gameplay,sub_play,direction,content_hash
      FROM article_organizer_ten_plus_archive WHERE article_key=?`).get('1:article-364:2026-12-30:364') as SqliteRow;
    expect(row).toMatchObject({
      archive_date: '2026-12-30', current_issue_no: 364, current_issue_key: '2026:364',
      record_count: 10, current_prediction_text: '特码预测：01、02 开 ??', content_hash: 'hash-364',
    });
    expect(JSON.parse(String(row.issue_numbers_json))).toEqual([364, 363, 362, 361, 360, 359, 358, 357, 356, 355]);
    const records = JSON.parse(String(row.records_json)) as Array<{ issueNo: number; isCurrentPrediction: boolean; text: string }>;
    expect(records.find(record => record.isCurrentPrediction)).toMatchObject({ issueNo: 364, text: '特码预测：01、02 开 ??' });
    expect(String(row.gameplay)).not.toBe('');
    expect(String(row.direction)).toBe('正选');
  });

  it('reads only the requested issue/date and proves the existing 0045 index is sufficient', async () => {
    const db = new LocalD1();
    await archiveArticle(db, tenPlusArticle({ issueNo: 364, archiveDate: '2026-12-30' }));
    await archiveArticle(db, tenPlusArticle({ issueNo: 363, archiveDate: '2026-12-29', id: 1363, sourceArticleId: 'article-363', contentHash: 'hash-363' }));

    const writesBeforeRead = db.writeCount;
    const page = await readTenPlusArchivePage(db as never, { archiveDate: '2026-12-30', issueNo: 364, page: 1, pageSize: 25 });

    expect(page.selectedDate).toBe('2026-12-30');
    expect(page.selectedIssue).toBe(364);
    expect(page.dates).toEqual([
      { archiveDate: '2026-12-30', issueNo: 364, issueKey: '2026:364', count: 1 },
      { archiveDate: '2026-12-29', issueNo: 363, issueKey: '2026:363', count: 1 },
    ]);
    expect(page.rows).toHaveLength(1);
    expect(page.rows[0].currentIssueNo).toBe(364);
    expect(db.writeCount).toBe(writesBeforeRead);
    const archiveQueries = db.sql.filter(sql => /FROM article_organizer_ten_plus_archive/iu.test(sql));
    expect(archiveQueries.length).toBeGreaterThan(0);
    expect(archiveQueries.some(sql => sql.includes('current_issue_no=?') || sql.includes('current_issue_no IS ?'))).toBe(true);

    const plan = db.sqlite.prepare(`EXPLAIN QUERY PLAN
      SELECT id,records_json,current_prediction_text FROM article_organizer_ten_plus_archive
      WHERE archive_date=? AND current_issue_no=? ORDER BY archive_date DESC,current_issue_no DESC,id DESC
      LIMIT ? OFFSET ?`).all('2026-12-30', 364, 25, 0) as Array<{ detail: string }>;
    const details = plan.map(row => row.detail).join('\n');
    expect(details).toContain('idx_organizer_ten_plus_archive_issue');
    expect(details).not.toMatch(/SCAN article_organizer_ten_plus_archive/iu);
  });

  it('does not write a second archive row for an unchanged repeat', async () => {
    const db = new LocalD1();
    const article = tenPlusArticle();
    db.sqlite.prepare('INSERT INTO articles(id) VALUES(?)').run(article.id);
    const first = await upsertTenPlusArchiveArticle(db as never, article, '2026-12-31T00:00:00.000Z');
    const writesAfterFirst = db.writeCount;
    const second = await upsertTenPlusArchiveArticle(db as never, article, '2026-12-31T00:01:00.000Z');

    expect(first).toMatchObject({ qualified: true, changed: true, recordCount: 10 });
    expect(second).toMatchObject({ qualified: true, changed: false, recordCount: 10 });
    expect(db.writeCount).toBe(writesAfterFirst);
    expect(db.sqlite.prepare('SELECT COUNT(*) AS count FROM article_organizer_ten_plus_archive').get()).toMatchObject({ count: 1 });
  });

  it('keeps ordinary play scopes separate and rejects unknown direction from participation', () => {
    const scope = (gameplay: string, subPlay: string, direction: string, label: string) => resolveVerificationPlayDetailed({
      gameplay, subPlay, direction, sourceLabel: label, title: label, pickText: '01',
    });

    expect(scope('号码', '平码', '正选', '平码资料').rule).toMatchObject({ scope: 'front_six' });
    expect(scope('号码', '号码', '正选', '特码资料').rule).toMatchObject({ scope: 'seventh' });
    expect(scope('尾数', '平特尾', '正选', '平特尾全七位').rule).toMatchObject({ scope: 'all_7' });
    expect(scope('未知玩法', '未知玩法', '待核', '待识别资料')).toMatchObject({ reasonCode: 'unresolved_play', rule: undefined });
    expect(scope('号码', '号码', '待核', '方向待核')).toMatchObject({ reasonCode: 'unresolved_play' });
  });

  it('keeps a large archive read bounded to one issue and one page', async () => {
    const db = new LocalD1();
    const insert = db.sqlite.prepare(`INSERT INTO article_organizer_ten_plus_archive(
      article_key,source_id,column_id,source_article_id,archive_date,current_issue_no,current_issue_key,
      source_name,column_name,title,gameplay,sub_play,direction,record_count,issue_numbers_json,records_json,
      current_prediction_text,content_hash,verification_status,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    for (let issue = 360; issue <= 364; issue++) {
      for (let index = 0; index < 240; index++) {
        insert.run(`seed:${issue}:${index}`, 1, 2, `seed-${issue}-${index}`, `2026-12-${String(issue - 334).padStart(2, '0')}`, issue, `2026:${issue}`, '来源', '栏目', `资料${index}`, '号码', '号码', index % 5 === 0 ? '排除' : '正选', 10, JSON.stringify([issue]), JSON.stringify([{ issueNo: issue, isCurrentPrediction: true, text: '01' }]), '01', `seed-${issue}-${index}`, 'unverified', '2026-12-31T00:00:00Z', '2026-12-31T00:00:00Z');
      }
    }

    const writesBeforeRead = db.writeCount;
    const page = await readTenPlusArchivePage(db as never, { archiveDate: '2026-12-30', issueNo: 364, page: 1, pageSize: 50 });
    expect(page.rows).toHaveLength(50);
    expect(page.hasNext).toBe(true);
    expect(page.rows.every(row => row.currentIssueNo === 364)).toBe(true);
    expect(db.writeCount).toBe(writesBeforeRead);
  });
});
