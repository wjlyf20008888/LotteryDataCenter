import { describe, expect, it } from 'vitest';
import { verifyTenPlusArchiveForIssue } from '../src/article-organizer-ten-plus-verification';
import { classifyOrganizerPrediction } from '../src/article-organizer';
import { lotteryManagerBaselineAttributes } from '../src/article-organizer-rule-library';
import { resolveVerificationPlayDetailed } from '../src/lottery-verification-rules';

type StoredRow = Record<string, unknown>;

class Statement {
  constructor(private readonly db: FakeDb, private readonly sql: string, private readonly args: unknown[] = []) {}
  bind(...args: unknown[]) { return new Statement(this.db, this.sql, args); }
  async all<T>() { return this.db.all<T>(this.sql, this.args); }
  async first<T>() { return this.db.first<T>(this.sql, this.args); }
  async run() { return this.db.run(this.sql, this.args); }
}

class FakeDb {
  readonly queries: string[] = [];
  readonly writes: unknown[][] = [];
  constructor(readonly archiveRows: StoredRow[]) {}

  prepare(sql: string) { this.queries.push(sql); return new Statement(this, sql); }

  all<T>(sql: string, _args: unknown[]) {
    if (sql.includes('FROM article_organizer_ten_plus_archive')) return { results: this.archiveRows as T[] };
    if (sql.includes('FROM article_organizer_rules')) return { results: [] as T[] };
    if (sql.includes('PRAGMA table_info')) return { results: [] as T[] };
    if (sql.includes('FROM article_organizer_rule_values')) return { results: [] as T[] };
    if (sql.includes('FROM article_organizer_rule_versions')) return { results: [] as T[] };
    throw new Error(`unexpected query: ${sql}`);
  }

  first<T>(_sql: string, _args: unknown[]) { return null as T | null; }

  run(sql: string, args: unknown[]) {
    this.writes.push(args);
    if (sql.includes('UPDATE article_organizer_ten_plus_archive')) {
      const [status, _updatedAt, id, oldStatus] = args;
      const row = this.archiveRows.find((item) => Number(item.id) === Number(id));
      if (row && String(row.oldStatus ?? '') === String(oldStatus ?? '')) {
        row.oldStatus = status;
        row.verificationStatus = status;
      }
    }
    return { success: true, meta: { changes: 1 } };
  }

  async batch(statements: Statement[]) {
    const results = [];
    for (const statement of statements) results.push(await statement.run());
    return results;
  }
}

function archiveRow(overrides: StoredRow = {}): StoredRow {
  return {
    id: 1, articleId: 101, currentIssueNo: 363, title: '363期平码资料', sourceName: '来源甲',
    gameplay: '号码直列', subPlay: '平码·二码', direction: '正选', currentPredictionText: '',
    recordsJson: JSON.stringify([{ issueNo: 363, isCurrentPrediction: true, text: '平码：01、02' }]),
    archiveDate: '2026-12-29', collectedAt: '2026-12-29T02:00:00+08:00',
    drawYear: 2026, drawDate: '2026-12-30', drawTime: '2026-12-30T21:36:00+08:00',
    drawNumbers: JSON.stringify([1, 8, 2, 3, 4, 5, 6]), sourceVerified: 0, oldStatus: 'unverified',
    ...overrides,
  };
}

describe('ten-plus archive verification uses archived current prediction', () => {
  it('uses the archive title to resolve a compact special-tail label', () => {
    const attrs = lotteryManagerBaselineAttributes(2026);
    const classification = classifyOrganizerPrediction('6尾', '平特一尾', '363期: {天顺}必中平特尾已公开!', [], attrs);
    const resolution = resolveVerificationPlayDetailed({ gameplay: classification.gameplay, subPlay: classification.subPlay, direction: classification.direction, sourceLabel: '平特一尾', title: '363期: {天顺}必中平特尾已公开!', pickText: '6尾' });
    expect({ classification, resolution }).toMatchObject({ classification: { gameplay: '尾数', direction: '正选', numbers: expect.any(Array) }, resolution: { rule: { scope: 'seventh' } } });
  });

  it('parses records_json when numbers are empty and keeps provisional separate from formal counts', async () => {
    const db = new FakeDb([
      archiveRow(),
      archiveRow({
        id: 2, articleId: 102, currentPredictionText: '平码：09、10',
        recordsJson: JSON.stringify([{ issueNo: 363, isCurrentPrediction: true, text: '平码：09、10' }]),
        sourceVerified: 1,
      }),
    ]);

    const summary = await verifyTenPlusArchiveForIssue(db as never, 363);

    expect(summary).toMatchObject({ scanned: 2, checked: 2, hits: 1, misses: 1, provisional: 1, pending: 0, updated: 2 });
    expect(db.writes).toHaveLength(2);
    expect(String(db.archiveRows[0].verificationStatus)).toMatch(/^provisional_hit\|pre_draw\|/u);
    expect(String(db.archiveRows[1].verificationStatus)).toMatch(/^verified_miss\|pre_draw\|/u);
    expect(db.queries.some((sql) => sql.includes('article_organizer_rule_catalog'))).toBe(true);
    expect(db.queries.some((sql) => sql.includes('article_organizer_rule_values'))).toBe(true);
    expect(db.queries.some((sql) => sql.includes('article_organizer_records'))).toBe(false);
    expect(db.queries.some((sql) => sql.includes('article_organizer_series'))).toBe(false);
  });

  it('falls back to the selected current block in the archived article body when archive text has no numbers', async () => {
    const db = new FakeDb([archiveRow({
      currentPredictionText: '',
      recordsJson: '[]',
      bodyText: '363期\n平码：01、02\n362期\n平码：03、04',
    })]);

    const summary = await verifyTenPlusArchiveForIssue(db as never, 363);

    expect(summary).toMatchObject({ scanned: 1, checked: 1, hits: 1, misses: 0, provisional: 1, pending: 0, updated: 1 });
    expect(String(db.archiveRows[0].verificationStatus)).toMatch(/^provisional_hit\|pre_draw\|/u);
    expect(db.queries[0]).toContain('a.body_text AS bodyText');
    expect(db.queries.some((sql) => /article_organizer_(?:records|series)/u.test(sql))).toBe(false);
  });

  it('is idempotent and does not duplicate result counts on a repeat run', async () => {
    const db = new FakeDb([archiveRow()]);

    const first = await verifyTenPlusArchiveForIssue(db as never, 363);
    const writesAfterFirst = db.writes.length;
    const second = await verifyTenPlusArchiveForIssue(db as never, 363);

    expect(first).toMatchObject({ provisional: 1, updated: 1, unchanged: 0 });
    expect(second).toMatchObject({ provisional: 1, updated: 0, unchanged: 1 });
    expect(db.writes).toHaveLength(writesAfterFirst);
  });

  it('persists the first result when the D1 status is NULL', async () => {
    const db = new FakeDb([archiveRow({ oldStatus: null, verificationStatus: null })]);

    const result = await verifyTenPlusArchiveForIssue(db as never, 363);

    expect(result).toMatchObject({ scanned: 1, checked: 1, hits: 1, provisional: 1, pending: 0, updated: 1 });
    expect(db.writes).toHaveLength(1);
    expect(db.writes[0][3]).toBeNull();
    expect(String(db.archiveRows[0].verificationStatus)).toMatch(/^provisional_hit\|pre_draw\|/u);
  });
});
