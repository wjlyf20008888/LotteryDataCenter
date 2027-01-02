import { describe, expect, it } from 'vitest';
import { classifyOrganizerPrediction, type OrganizerRule } from '../src/article-organizer';
import { buildNumberAttributeRows, lotteryManagerBaselineAttributes, type RuleCatalogEntry } from '../src/article-organizer-rule-library';
import { extractFullTenPlusRecords } from '../src/full-ten-plus-extractor';
import { verifyTenPlusArchiveForIssue } from '../src/article-organizer-ten-plus-verification';

const ISSUE_FIXTURE = [
  { issueNo: 360, archiveDate: '2026-12-26', count: 289 },
  { issueNo: 361, archiveDate: '2026-12-27', count: 285 },
  { issueNo: 362, archiveDate: '2026-12-28', count: 292 },
  { issueNo: 363, archiveDate: '2026-12-29', count: 287 },
] as const;

type ArchiveRow = {
  id: number;
  articleId: number;
  title: string;
  sourceName: string;
  gameplay: string;
  subPlay: string;
  direction: string;
  currentPredictionText: string;
  recordsJson: string;
  archiveDate: string;
  currentIssueNo: number;
  verificationStatus: string;
  collectedAt: string;
  drawYear: number;
  drawDate: string;
  drawTime: string;
  drawNumbers: string;
  sourceVerified: number;
};

type CandidateRow = {
  articleId: number;
  numbersJson: string;
  pickText: string;
  sourceLabel: string;
  gameplay: string;
  subPlay: string;
  direction: string;
  mark: string;
};

type QueryCall = { sql: string; args: unknown[] };

class ReplayStatement {
  constructor(
    private readonly db: ReplayDb,
    readonly sql: string,
    readonly args: unknown[] = [],
  ) {}

  bind(...args: unknown[]): ReplayStatement {
    return new ReplayStatement(this.db, this.sql, args);
  }

  async all<T = Record<string, unknown>>() {
    return this.db.all<T>(this.sql, this.args);
  }

  async first<T>() {
    this.db.queries.push({ sql: this.sql, args: [...this.args] });
    return (this.sql.includes('FROM draw_rule_contexts') ? { ruleYear: 2026, ruleVersion: 'lotterymanager-2026-reference' } : null) as T | null;
  }

  async run() {
    return { success: true, meta: { rows_written: 1 } };
  }
}

class ReplayDb {
  readonly queries: QueryCall[] = [];
  readonly batchSizes: number[] = [];
  readonly updates: Array<{ id: number; status: string; previous: string }> = [];

  constructor(
    readonly archiveRows: ArchiveRow[],
    readonly candidates: CandidateRow[] = [],
  ) {}

  prepare(sql: string): ReplayStatement {
    return new ReplayStatement(this, sql);
  }

  async all<T>(sql: string, args: unknown[]): Promise<{ success: true; results: T[] }> {
    this.queries.push({ sql, args });
    if (sql.includes('SELECT ar.id')) {
      const issueNo = Number(args[1]);
      return {
        success: true,
        results: this.archiveRows
          .filter((row) => row.currentIssueNo === issueNo)
          .map((row) => ({ ...row, oldStatus: row.verificationStatus })) as T[],
      };
    }
    if (sql.includes('SELECT r.article_id')) {
      const issueNo = Number(args[0]);
      return {
        success: true,
        results: this.candidates.filter((row) => {
          const archive = this.archiveRows.find((item) => item.articleId === row.articleId);
          return archive?.currentIssueNo === issueNo;
        }) as T[],
      };
    }
    if (/article_organizer_rules|article_organizer_rule_values|article_organizer_rule_versions|article_organizer_rule_catalog|PRAGMA table_info/iu.test(sql)) {
      return { success: true, results: [] as T[] };
    }
    throw new Error(`unexpected replay query: ${sql}`);
  }

  async batch(statements: ReplayStatement[]) {
    this.batchSizes.push(statements.length);
    for (const statement of statements) {
      const [gameplay, subPlay, direction, currentPredictionText, status, _updatedAt, id,
        oldGameplay, oldSubPlay, oldDirection, oldPredictionText, previous] = statement.args;
      const row = this.archiveRows.find((item) => item.id === Number(id));
      if (row && row.gameplay === String(oldGameplay ?? '')
        && row.subPlay === String(oldSubPlay ?? '')
        && row.direction === String(oldDirection ?? '')
        && row.currentPredictionText === String(oldPredictionText ?? '')
        && row.verificationStatus === String(previous ?? '')) {
        this.updates.push({ id: row.id, status: String(status), previous: row.verificationStatus });
        row.gameplay = String(gameplay);
        row.subPlay = String(subPlay);
        row.direction = String(direction);
        row.currentPredictionText = String(currentPredictionText);
        row.verificationStatus = String(status);
      }
    }
    return statements.map(() => ({ success: true, meta: { rows_written: 1 } }));
  }
}

function currentPrediction(issueNo: number): string {
  return `特码：49`;
}

function recordsJson(issueNo: number): string {
  return JSON.stringify([{ issueNo, isCurrentPrediction: true, sourceLabel: '特码', text: currentPrediction(issueNo) }]);
}

function buildArchiveRows(withEmptyNumbers = true): ArchiveRow[] {
  let id = 1;
  return ISSUE_FIXTURE.flatMap(({ issueNo, archiveDate, count }) => Array.from({ length: count }, (_, index) => {
    const row: ArchiveRow = {
      id,
      articleId: 100000 + id,
      title: `${issueNo}期十期资料-${index + 1}`,
      sourceName: '隔离回放来源',
      gameplay: '号码',
      subPlay: '一号码',
      direction: '正选',
      currentPredictionText: currentPrediction(issueNo),
      recordsJson: recordsJson(issueNo),
      archiveDate,
      currentIssueNo: issueNo,
      verificationStatus: '',
      collectedAt: `${archiveDate}T10:00:00+08:00`,
      drawYear: 2026,
      drawDate: archiveDate,
      drawTime: '21:36:00+08:00',
      drawNumbers: '[1,2,3,4,5,6,49]',
      sourceVerified: index % 5 === 0 ? 0 : 1,
    };
    id += 1;
    return row;
  }));
}

function buildValidCandidates(rows: ArchiveRow[]): CandidateRow[] {
  return rows.map((row) => ({
    articleId: row.articleId,
    numbersJson: '[49]',
    pickText: '49',
    sourceLabel: '特码',
    gameplay: '号码',
    subPlay: '一号码',
    direction: '正选',
    mark: 'prediction',
  }));
}

function buildVerifiedAttributeRows() {
  const reference = lotteryManagerBaselineAttributes(2026);
  const entries: RuleCatalogEntry[] = reference.flatMap((row) => (['波色', '大小'] as const).map((category) => ({
    ruleKey: `replay.${category}.${row.number}`,
    categoryKey: category,
    name: row.values[category],
    kind: 'source_custom' as const,
    verificationStatus: 'verified' as const,
    isEnabled: true,
    version: 'replay-2026-v1',
    sourceReference: 'isolated replay fixture',
    notes: '',
    effectiveYear: 2026,
    number: row.number,
  })));
  return { reference, rows: buildNumberAttributeRows(entries, 2026) };
}

describe('ten-plus verification four-issue scale replay', () => {
  it('replays the 1,153 archive articles and verifies only the selected issue', async () => {
    const db = new ReplayDb(buildArchiveRows(true));
    const actual: Array<{ issueNo: number; scanned: number; checked: number; hits: number; misses: number; provisional: number; pending: number }> = [];

    for (const fixture of ISSUE_FIXTURE) {
      const result = await verifyTenPlusArchiveForIssue(db as never, fixture.issueNo);
      actual.push({ issueNo: fixture.issueNo, scanned: result.scanned, checked: result.checked, hits: result.hits, misses: result.misses, provisional: result.provisional, pending: result.pending });
    }
    expect(actual.map((row) => row.scanned)).toEqual([289, 285, 292, 287]);
    expect(actual.map((row) => row.checked)).toEqual([289, 285, 292, 287]);
    expect(actual.map((row) => row.hits)).toEqual([289, 285, 292, 287]);
    expect(actual.map((row) => row.misses)).toEqual([0, 0, 0, 0]);
    expect(actual.map((row) => row.provisional)).toEqual([289, 285, 292, 287]);
    expect(actual.map((row) => row.pending)).toEqual([0, 0, 0, 0]);
    expect(actual.reduce((sum, row) => sum + row.scanned, 0)).toBe(1153);
    expect(actual.reduce((sum, row) => sum + row.checked, 0)).toBe(1153);
  });

  it('does not let an empty numbers array suppress parsing of the article current prediction', async () => {
    const db = new ReplayDb(buildArchiveRows(true).slice(0, 1));
    const result = await verifyTenPlusArchiveForIssue(db as never, 360);

    expect(result.scanned).toBe(1);
    expect(result.checked).toBe(1);
    expect(result.hits).toBe(1);
    expect(result.provisional).toBe(1);
    expect(result.pending).toBe(0);
    expect(db.updates).toHaveLength(1);
  });

  it('uses the configured number-attribute rules for rule-dependent current text', () => {
    const { reference, rows } = buildVerifiedAttributeRows();
    const redWave = classifyOrganizerPrediction('红波', '红波', '363期波色资料', [], rows);
    const expected = reference.filter((row) => row.values.波色 === '红波').map((row) => row.number);

    expect(redWave).toMatchObject({ gameplay: '波色', direction: '正选' });
    expect(redWave.numbers).toEqual(expected);
    expect(redWave.numbers).toHaveLength(17);
    expect(redWave.reason).toBeUndefined();
  });

  it('keeps objective result buckets non-duplicative while provisional is an evidence annotation, and is idempotent at scale', async () => {
    const rows = buildArchiveRows(false).slice(0, 80);
    const db = new ReplayDb(rows, buildValidCandidates(rows));
    const first = await verifyTenPlusArchiveForIssue(db as never, 360);

    expect(first.scanned).toBe(80);
    expect(first.checked).toBe(80);
    expect(first.hits + first.misses).toBe(first.checked);
    expect(first.provisional).toBe(80);
    expect(first.checked + first.pending).toBe(first.scanned);
    expect(first.pending).toBe(0);
    expect(first.updated).toBe(80);
    expect(first.unchanged).toBe(0);
    expect(db.batchSizes).toEqual([40, 40]);

    const queryCountAfterFirst = db.queries.length;
    const second = await verifyTenPlusArchiveForIssue(db as never, 360);
    expect(second.scanned).toBe(80);
    expect(second.checked).toBe(80);
    expect(second.hits + second.misses).toBe(second.checked);
    expect(second.provisional).toBe(80);
    expect(second.updated).toBe(0);
    expect(second.unchanged).toBe(80);
    expect(db.batchSizes).toEqual([40, 40]);
    expect(db.queries.length - queryCountAfterFirst).toBeLessThanOrEqual(8);
  });

  it('keeps the replay query bounded to the selected issue and avoids a full archive read', async () => {
    const db = new ReplayDb(buildArchiveRows(false).slice(0, 20), buildValidCandidates(buildArchiveRows(false).slice(0, 20)));
    await verifyTenPlusArchiveForIssue(db as never, 360);

    const archiveQueries = db.queries.filter(({ sql }) => sql.includes('FROM article_organizer_ten_plus_archive ar'));
    expect(archiveQueries).toHaveLength(1);
    expect(archiveQueries[0].sql).toContain('WHERE ar.current_issue_no=?');
    expect(archiveQueries[0].args).toContain(360);
    // One bounded archive query plus seven rule/annual-attribute context
    // reads. No query in this path is allowed to expand to old organizer data.
    expect(db.queries.length).toBe(8);
    expect(db.queries.some(({ sql }) => /article_organizer_(?:records|series)/iu.test(sql))).toBe(false);
    expect(db.queries.some(({ sql }) => /SELECT\s+\*/iu.test(sql))).toBe(false);
    expect(db.batchSizes.every((size) => size <= 40)).toBe(true);
  });

  it('extracts exactly ten distinct issue records and rejects a concatenated cross-article fixture', () => {
    const issueBlocks = [363, 361, 359, 357, 355, 353, 351, 349, 347, 345, 345]
      .map((issue) => `${issue}期：特码：49`)
      .join('\n');
    const extraction = extractFullTenPlusRecords({ issueNo: 363, title: '隔离回放文章', bodyText: issueBlocks });

    expect(extraction.records).toHaveLength(10);
    expect(extraction.issueNos).toEqual([363, 361, 359, 357, 355, 353, 351, 349, 347, 345]);
    expect(extraction.duplicateIssueNos).toContain(345);

    const firstHalf = extractFullTenPlusRecords({ issueNo: 363, bodyText: [363, 361, 359, 357, 355].map((issue) => `${issue}期：特码：49`).join('\n') });
    const secondHalf = extractFullTenPlusRecords({ issueNo: 363, bodyText: [353, 351, 349, 347, 345].map((issue) => `${issue}期：特码：49`).join('\n') });
    expect(firstHalf.isTenPlus).toBe(false);
    expect(secondHalf.isTenPlus).toBe(false);
  });
});
