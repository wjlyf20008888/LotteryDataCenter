import { describe, expect, it } from 'vitest';
import { readFullTenArchivePage, readFullTenHiddenSeries, syncFullTenArchiveForIssue } from '../src/article-organizer-full-ten';
import { articleOrganizerContent } from '../src/admin-view';
import type { OrganizerData } from '../src/article-organizer';

function archiveRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 1, runId: 'run-1', archiveDate: '2026-12-29', issueKey: '2026:363', issueNo: 363, issueYear: 2026, issueEpoch: 14,
    seriesId: 7, recordId: 70, sourceId: 1, columnId: 2, sourceName: '来源甲', columnName: '栏目甲',
    seriesTitle: '稳定系列', gameplay: '生肖', subPlay: '一肖', direction: '正选', pickText: '鼠', verificationStatus: 'unverified', ...overrides,
  };
}

class FakeStatement {
  constructor(private readonly sql: string, private readonly db: FakeDb, private readonly args: unknown[] = []) {}
  bind(...args: unknown[]) { return new FakeStatement(this.sql, this.db, args); }
  async all() { return this.db.all(this.sql, this.args); }
}

class FakeDb {
  batches: unknown[][] = [];
  queries: string[] = [];
  constructor(private readonly responses: Array<{ match: RegExp; rows: Record<string, unknown>[] }>) {}
  prepare(sql: string) { return new FakeStatement(sql, this); }
  async all(sql: string, args: unknown[] = []) {
    this.queries.push(sql);
    if ((sql.match(/\?/g) ?? []).length !== args.length) {
      throw new Error(`fixture binding mismatch: placeholders=${(sql.match(/\?/g) ?? []).length} args=${args.length} sql=${sql}`);
    }
    const response = this.responses.find((entry) => entry.match.test(sql));
    return { results: response?.rows ?? [] };
  }
  async batch(statements: unknown[]) { this.batches.push(statements); return []; }
}

describe('full-ten archive', () => {
  it('keeps one issue projection per stable series and repeats idempotently', async () => {
    const db = new FakeDb([
      { match: /FROM article_organizer_records/, rows: [archiveRow()] },
      { match: /SELECT issue_key AS issueKey/, rows: [] },
    ]);
    const first = await syncFullTenArchiveForIssue(db as never, 363, 'run-1');
    const second = await syncFullTenArchiveForIssue(db as never, 363, 'run-2');
    expect(first).toMatchObject({ available: true, archived: 1, removed: 0 });
    expect(second).toMatchObject({ available: true, archived: 1, removed: 0 });
    expect(db.batches).toHaveLength(2);
    expect(db.batches[0]).toHaveLength(1);
  });

  it('defaults to the newest archived issue and pages only its index rows', async () => {
    const db = new FakeDb([
      { match: /GROUP BY archive_date/, rows: [
        { archiveDate: '2026-12-29', issueKey: '2026:363', issueNo: 363, issueYear: 2026, count: 1 },
        { archiveDate: '2026-12-28', issueKey: '2026:362', issueNo: 362, issueYear: 2026, count: 2 },
      ] },
      { match: /FROM article_organizer_full_ten_archive a WHERE/, rows: [archiveRow()] },
    ]);
    const page = await readFullTenArchivePage(db as never);
    expect(page.selectedIssue).toBe(363);
    expect(page.rows).toHaveLength(1);
    expect(page.rows[0].issueNo).toBe(363);
    expect(page.dates).toHaveLength(2);
  });

  it('scopes closure visibility to archived series and hides active duplicates only', async () => {
    const db = new FakeDb([
      { match: /SELECT DISTINCT a\.series_id AS seriesId/, rows: [{ seriesId: 7 }, { seriesId: 8 }] },
      { match: /FROM article_organizer_closure_hidden_series/, rows: [{ seriesId: 8 }] },
      { match: /GROUP BY archive_date/, rows: [{ archiveDate: '2026-12-29', issueKey: '2026:363', issueNo: 363, issueYear: 2026, count: 1 }] },
      { match: /FROM article_organizer_full_ten_archive a WHERE/, rows: [archiveRow({ seriesId: 7 })] },
    ]);
    const page = await readFullTenArchivePage(db as never, { applyClosureVisibility: true });
    expect(page.rows).toHaveLength(1);
    expect(page.rows[0].seriesId).toBe(7);
    const closureQuery = db.queries.find((sql) => sql.includes('article_organizer_closure_hidden_series')) ?? '';
    expect(closureQuery).toContain("state='active'");
    expect(closureQuery).not.toContain('json_each');
    expect(db.batches).toHaveLength(0);
  });

  it('keeps the active-only lookup bounded for large archive indexes', async () => {
    const ids = Array.from({ length: 101 }, (_, index) => index + 1);
    const db = new FakeDb([
      { match: /FROM article_organizer_closure_hidden_series/, rows: [{ seriesId: 1 }, { seriesId: 101 }] },
    ]);
    const hidden = await readFullTenHiddenSeries(db as never, ids);
    expect(hidden).toEqual([1, 101]);
  });

  it('binds date and issue filters for the selected archive page', async () => {
    const db = new FakeDb([
      { match: /GROUP BY archive_date/, rows: [{ archiveDate: '2026-12-28', issueKey: '2026:362', issueNo: 362, issueYear: 2026, count: 1 }] },
      { match: /FROM article_organizer_full_ten_archive a WHERE/, rows: [archiveRow({ issueNo: 362, issueKey: '2026:362' })] },
    ]);
    const page = await readFullTenArchivePage(db as never, { archiveDate: '2026-12-28', issueNo: 362, applyClosureVisibility: false });
    expect(page.selectedIssue).toBe(362);
    expect(page.rows).toHaveLength(1);
  });

  it('renders the independent tab with date navigation and 10/10 rows', () => {
    const data: OrganizerData = {
      currentIssue: 364, lastRun: null, series: [], records: [], frequency: [], rules: [], currentPredictions: [], automaticEnabled: false,
      scopeStats: { rawMaterials: 0, validTextMaterials: 0, excludedImageMaterials: 0, excludedCommentMaterials: 0, recognizedGameplayCount: 0, seriesCount: 0, readySeriesCount: 0, insufficientSeriesCount: 0, pendingRecognitionSeriesCount: 0 },
      availableColumns: [{ id: 2, name: '栏目甲' }],
      fullTenArchive: { dates: [{ archiveDate: '2026-12-29', issueKey: '2026:363', issueNo: 363, issueYear: 2026, count: 1 }], selectedDate: '2026-12-29', selectedIssue: 363, page: 1, pageSize: 50, hasNext: false, rows: [archiveRow({ id: 1 })] },
    };
    const html = articleOrganizerContent(data, 'csrf', 'full-ten', '', new URLSearchParams('tab=full-ten'));
    expect(html).toContain('满十期资料');
    expect(html).toContain('2026-12-29 · 第363期 · 1个系列');
    expect(html).toContain('稳定系列');
    expect(html).toContain('10/10');
    expect(html).toContain('查看十期');
  });
});
