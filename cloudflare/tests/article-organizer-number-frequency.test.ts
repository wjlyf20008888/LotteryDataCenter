import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import {
  calculateNumberFrequency, createD1NumberFrequencyPersistence, persistNumberFrequencyResults, readNumberFrequencyArchiveRows, readNumberFrequencyReadModel,
  type NumberFrequencyArchiveRow,
} from '../src/article-organizer-number-frequency';

const period = { archiveDate: '2026-12-30', issueNo: 364 } as const;

function row(overrides: Partial<NumberFrequencyArchiveRow> = {}): NumberFrequencyArchiveRow {
  const id = overrides.id ?? 1;
  return {
    id, articleKey: `article-${id}`, articleId: id, sourceId: 1, columnId: 1, sourceArticleId: `source-${id}`,
    archiveDate: period.archiveDate, currentIssueNo: period.issueNo, sourceName: '来源', columnName: '栏目',
    title: `364期资料${id}`, gameplay: '号码', subPlay: '号码', direction: '正选',
    currentPredictionText: '特码：01、02', ...overrides,
  };
}

describe('article-level number frequency engine', () => {
  it('persists all scopes atomically through the independent D1 adapter', async () => {
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(readFileSync(new URL('../migrations/0048_article_organizer_number_frequency.sql', import.meta.url), 'utf8'));
    let batchCalls = 0;
    const db = {
      prepare(sql: string) {
        return {
          bind(...values: unknown[]) {
            return {
              async first<T>() { return (sqlite.prepare(sql).get(...values as never[]) as T | undefined) ?? null; },
              async all<T>() { return { results: sqlite.prepare(sql).all(...values as never[]) as T[] }; },
              async run() { sqlite.prepare(sql).run(...values as never[]); return { success: true, meta: { changes: 1 } }; },
            };
          },
        };
      },
      async batch(statements: Array<{ run(): Promise<unknown> }>) {
        batchCalls++;
        sqlite.exec('BEGIN');
        try { for (const statement of statements) await statement.run(); sqlite.exec('COMMIT'); }
        catch (error) { sqlite.exec('ROLLBACK'); throw error; }
        return [];
      },
    };
    const source = calculateNumberFrequency(period, [row({ currentPredictionText: '平码：01、02' })], { numberAttributes: [] });
    const adapter = createD1NumberFrequencyPersistence(db as never);
    await persistNumberFrequencyResults(adapter, source);
    expect(batchCalls).toBe(1);
    const saved = await adapter.read?.(period, 'front_six');
    const savedSeventh = await adapter.read?.(period, 'seventh');
    const savedAll = await adapter.read?.(period, 'all_7');
    expect(saved?.scope.rankings).toHaveLength(49);
    expect(saved?.scope.rankings.find((item) => item.number === 1)).toMatchObject({ totalCount: 1, directPositiveCount: 1 });
    expect(saved?.scope.rankings.find((item) => item.number === 49)?.totalCount).toBe(0);
    expect(savedSeventh?.scope.rankings).toHaveLength(49);
    expect(savedAll?.scope.rankings).toHaveLength(49);
    sqlite.close();
  });

  it('reads only the selected archive date and issue', async () => {
    let sql = '';
    let args: unknown[] = [];
    let batchCalls = 0;
    const db = {
      prepare(value: string) {
        sql = value;
        return {
          bind(...values: unknown[]) {
            args = values;
            return { all: async () => ({ results: [{ id: 1, articleKey: 'a', articleId: 1, sourceId: 1, columnId: 1, sourceArticleId: 's', archiveDate: period.archiveDate, currentIssueNo: period.issueNo, sourceName: 's', columnName: 'c', title: 't', gameplay: '号码', subPlay: '号码', direction: '正选', currentPredictionText: '特码：01' }] }) };
          },
        };
      },
    };
    const result = await readNumberFrequencyArchiveRows(db as never, period);
    expect(sql).toContain('FROM article_organizer_ten_plus_archive');
    expect(sql).toContain('WHERE archive_date=? AND current_issue_no=?');
    expect(args).toEqual([period.archiveDate, period.issueNo]);
    expect(result.rows).toHaveLength(1);
  });

  it('keeps the full number-frequency period index independent from the selected period', async () => {
    const queries: string[] = [];
    const resultsFor = (sql: string) => sql.includes('GROUP BY archive_date,issue_no')
      ? { results: [
        { archiveDate: '2026-12-30', issueNo: 364, count: 287 },
        { archiveDate: '2026-12-29', issueNo: 363, count: 287 },
      ] }
      : { results: [] };
    const statement = (sql: string, args: unknown[] = []): any => ({
      bind(...values: unknown[]) { return statement(sql, values); },
      async first() { return null; },
      async all() { return resultsFor(sql); },
    });
    const db = {
      prepare(sql: string) { queries.push(sql); return statement(sql); },
      async batch() { return []; },
    };
    const model = await readNumberFrequencyReadModel(db as never, { archiveDate: '2026-12-29', issueNo: 363 });
    expect(model.periods).toEqual([
      { archiveDate: '2026-12-30', issueNo: 364, count: 287 },
      { archiveDate: '2026-12-29', issueNo: 363, count: 287 },
    ]);
    expect(queries[0]).toContain('GROUP BY archive_date,issue_no');
    expect(queries[0]).not.toContain('WHERE archive_date=? AND issue_no=?');
  });
  it('does not fall back when an explicitly selected period has no generated run', async () => {
    const statement = (sql: string): any => ({
      bind() { return statement(sql); },
      async first() { return null; },
      async all() {
        return sql.includes('GROUP BY archive_date,issue_no')
          ? { results: [{ archiveDate: '2026-12-31', issueNo: 365, count: 280 }] }
          : { results: [] };
      },
    });
    const db = { prepare(sql: string) { return statement(sql); }, async batch() { return []; } };
    const model = await readNumberFrequencyReadModel(db as never, { archiveDate: '2026-12-29', issueNo: 363 });
    expect(model.status).toBe('empty');
    expect(model.period).toEqual({ archiveDate: '2026-12-29', issueNo: 363 });
    expect(model.periods).toEqual([{ archiveDate: '2026-12-31', issueNo: 365, count: 280 }]);
  });
  it('counts direct positive numbers once per article and returns all 49 values', () => {
    const result = calculateNumberFrequency(period, [row({ currentPredictionText: '平码：01、01、02' })], { numberAttributes: [] });
    const rankings = result.scopes.front_six.rankings;
    expect(rankings).toHaveLength(49);
    expect(rankings[0]).toMatchObject({ number: 1, directPositiveCount: 1, exclusionConversionCount: 0, totalCount: 1 });
    expect(rankings.find((item) => item.number === 2)).toMatchObject({ totalCount: 1 });
    expect(result.scopes.front_six.rankings.filter((item) => item.totalCount === 0)).toHaveLength(47);
  });

  it('falls back to the current prediction block kept in the same archive row', () => {
    const result = calculateNumberFrequency(period, [row({ currentPredictionText: '', recordsJson: JSON.stringify([
      { issueNo: 364, isCurrentPrediction: true, text: '特码：07' },
    ]) })], { numberAttributes: [] });
    expect(result.scopes.seventh.participatingArticleCount).toBe(1);
    expect(result.scopes.seventh.rankings.find((item) => item.number === 7)?.directPositiveEvidence[0]?.originalPrediction).toBe('特码：07');
  });

  it('converts each exclusion article to its own 01-49 complement', () => {
    const result = calculateNumberFrequency(period, [
      row({ id: 10, direction: '排除', currentPredictionText: '特码：01、02' }),
      row({ id: 11, direction: '不中', currentPredictionText: '不中：03' }),
    ], { numberAttributes: [] });
    const rows = result.scopes.seventh.rankings;
    expect(rows.find((item) => item.number === 1)).toMatchObject({ directPositiveCount: 0, exclusionConversionCount: 1, totalCount: 1 });
    expect(rows.find((item) => item.number === 3)).toMatchObject({ exclusionConversionCount: 1, totalCount: 1 });
    expect(rows.find((item) => item.number === 4)).toMatchObject({ exclusionConversionCount: 2, totalCount: 2 });
    expect(result.scopes.seventh.exclusionArticleCount).toBe(2);
  });

  it('excludes all several-in-several and compound plays', () => {
    const result = calculateNumberFrequency(period, [row({ gameplay: '平码组合', subPlay: '三中二', currentPredictionText: '三中二：01、02、03' })], { numberAttributes: [] });
    expect(result.participatingArticleCount).toBe(0);
    expect(result.skippedByReason.special_combination).toBe(1);
    expect(result.scopes.front_six.rankings.every((item) => item.totalCount === 0)).toBe(true);
  });

  it('skips pending direction and unknown gameplay without defaulting them', () => {
    const result = calculateNumberFrequency(period, [
      row({ id: 2, direction: '待核' }),
      row({ id: 3, gameplay: '待识别', currentPredictionText: '未知：01' }),
    ], { numberAttributes: [] });
    expect(result.participatingArticleCount).toBe(0);
    expect(result.skippedByReason.direction_pending).toBe(1);
    expect(result.skippedByReason.gameplay_unrecognized).toBe(1);
  });

  it('is idempotent for duplicate archive rows and keeps scopes independent', () => {
    const duplicate = row({ id: 4, articleKey: 'same-article', currentPredictionText: '平码：01' });
    const result = calculateNumberFrequency(period, [duplicate, { ...duplicate, id: 5 }], { numberAttributes: [] });
    expect(result.participatingArticleCount).toBe(1);
    expect(result.skippedByReason.duplicate_archive).toBe(1);
    expect(result.scopes.front_six.rankings.find((item) => item.number === 1)?.totalCount).toBe(1);
    expect(result.scopes.seventh.rankings.find((item) => item.number === 1)?.totalCount).toBe(0);
    expect(result.scopes.all_7.rankings.find((item) => item.number === 1)?.totalCount).toBe(0);
  });

  it('assigns the three supported scopes from the shared scope policy', () => {
    const result = calculateNumberFrequency(period, [
      row({ id: 6, gameplay: '号码', subPlay: '平码', currentPredictionText: '平码：03' }),
      row({ id: 7, gameplay: '号码', subPlay: '特码', currentPredictionText: '特码：04' }),
      row({ id: 9, gameplay: '号码', subPlay: '全七位', currentPredictionText: '全七位：05' }),
      row({ id: 8, gameplay: '生肖', subPlay: '平特肖', currentPredictionText: '平特肖：鼠', direction: '正选' }),
    ], { numberAttributes: [] });
    expect(result.scopes.front_six.participatingArticleCount).toBe(1);
    expect(result.scopes.seventh.participatingArticleCount).toBe(1);
    expect(result.scopes.all_7.participatingArticleCount).toBe(1);
    expect(result.skippedByReason.number_conversion_unresolved).toBe(1);
  });
});
