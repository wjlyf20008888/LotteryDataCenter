import { lotteryManagerBaselineAttributes } from '../src/article-organizer-rule-library';
import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import {
  calculateNumberFrequency, createD1NumberFrequencyPersistence, persistNumberFrequencyResult, persistNumberFrequencyResults,
  readNumberFrequencyArchiveRows, readNumberFrequencyReadModel,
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
  it('uses the same audited positive direction as the historical source view rather than complementing an author alias', () => {
    const article = row({ title: '364期: ★码上杀庄★独家平特二连肖★期期实战,机会难得!【码上杀庄】', gameplay: '生肖', subPlay: '平特·二肖',
      direction: '排除', currentPredictionText: '★码上杀庄★独家平特二连肖 :【狗猪】 开 ?? 准' });
    const result = calculateNumberFrequency(period, [article], { numberAttributes: lotteryManagerBaselineAttributes(2026) });
    expect(result.scopes.all_7.participatingArticleCount).toBe(1);
    expect(result.scopes.all_7.positiveArticleCount).toBe(1);
    expect(result.scopes.all_7.exclusionArticleCount).toBe(0);
    expect(article.direction).toBe('排除');
  });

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

  it('reclassifies legacy 360–362 archive metadata from a verified local prediction label without mutating it', () => {
    for (const target of [
      { archiveDate: '2026-12-26', issueNo: 360 },
      { archiveDate: '2026-12-27', issueNo: 361 },
      { archiveDate: '2026-12-28', issueNo: 362 },
    ]) {
      const base = { archiveDate: target.archiveDate, currentIssueNo: target.issueNo, gameplay: '', subPlay: '', direction: '' };
      const positive = row({ ...base, id: 301, title: '明确特码', currentPredictionText: '精选特码 : 【03】 开 ?? 准' });
      const exclude = row({ ...base, id: 302, gameplay: '号码', title: '绝杀特码', currentPredictionText: '绝杀特码 : 【07】 开 ?? 准' });
      const opaque = row({ ...base, id: 303, title: '特码', currentPredictionText: '随笔 : 【09】 开 ?? 准' });
      const pending = row({ ...base, id: 304, direction: '待核', title: '特码', currentPredictionText: '精选特码 : 【08】 开 ?? 准' });
      const malformed = row({ ...base, id: 305, title: '特码', currentPredictionText: '精选特码 : 【??】 开 ?? 准' });
      const result = calculateNumberFrequency(target, [positive, exclude, opaque, pending, malformed], { numberAttributes: [] });
      expect(result.archiveArticleCount).toBe(5);
      expect(result.scopes.seventh.participatingArticleCount).toBe(2);
      expect(result.scopes.seventh.positiveArticleCount).toBe(1);
      expect(result.scopes.seventh.exclusionArticleCount).toBe(1);
      expect(result.scopes.seventh.rankings.find(item => item.number === 3)).toMatchObject({ directPositiveCount: 1, exclusionConversionCount: 1 });
      expect(result.scopes.seventh.rankings.find(item => item.number === 7)).toMatchObject({ directPositiveCount: 0, exclusionConversionCount: 0 });
      expect(result.skippedByReason.direction_pending).toBeGreaterThanOrEqual(2);
      expect(positive).toMatchObject({ direction: '', gameplay: '', subPlay: '' });
      expect(exclude).toMatchObject({ direction: '', gameplay: '号码', subPlay: '' });
      expect(result.scopes.seventh.rankings.find(item => item.number === 3)?.directPositiveEvidence[0]).toMatchObject({ direction: '正选', gameplay: '号码' });
    }
  });

  it('does not reinterpret a modern explicit direction or use a fallback title for ambiguous legacy labels', () => {
    const result = calculateNumberFrequency(period, [
      row({ id: 311, direction: '待核', currentPredictionText: '特码：01' }),
      row({ id: 312, direction: '', subPlay: '号码', currentPredictionText: '特码：02' }),
      row({ id: 313, direction: '', subPlay: '', gameplay: '号码', title: '绝杀特码', currentPredictionText: '随笔 : 【03】 开 ?? 准' }),
      row({ id: 314, direction: '正选', currentPredictionText: '特码：04' }),
    ], { numberAttributes: [] });
    expect(result.participatingArticleCount).toBe(1);
    expect(result.skippedByReason.direction_pending).toBe(3);
    expect(result.scopes.seventh.rankings.find(item => item.number === 4)?.directPositiveCount).toBe(1);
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

  it('sums independent cached scope participation instead of hiding valid scopes behind a zero front-six board', async () => {
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(readFileSync(new URL('../migrations/0048_article_organizer_number_frequency.sql', import.meta.url), 'utf8'));
    const db = createTestD1(sqlite);
    const result = calculateNumberFrequency(period, [
      row({ id: 20, subPlay: '平码', currentPredictionText: '平码：01' }),
      row({ id: 21, subPlay: '特码', currentPredictionText: '特码：02' }),
      row({ id: 22, subPlay: '全七位', currentPredictionText: '全七位：03' }),
    ], { numberAttributes: [] });
    await persistNumberFrequencyResults(createD1NumberFrequencyPersistence(db as never), result);

    const model = await readNumberFrequencyReadModel(db as never, period);
    expect(model.cacheState).toBe('ready');
    expect(model.participatingArticleCount).toBe(3);
    expect(model.scopes.front_six?.participatingArticleCount).toBe(1);
    expect(model.scopes.seventh?.participatingArticleCount).toBe(1);
    expect(model.scopes.all_7?.participatingArticleCount).toBe(1);
    sqlite.close();
  });

  it('distinguishes a completed zero-participation cache from an unrun period', async () => {
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(readFileSync(new URL('../migrations/0048_article_organizer_number_frequency.sql', import.meta.url), 'utf8'));
    const db = createTestD1(sqlite);
    const result = calculateNumberFrequency(period, [row({ gameplay: '待识别', currentPredictionText: '未知：01' })], { numberAttributes: [] });
    await persistNumberFrequencyResults(createD1NumberFrequencyPersistence(db as never), result);

    const model = await readNumberFrequencyReadModel(db as never, period);
    expect(model.status).toBe('ready');
    expect(model.cacheState).toBe('completed_zero');
    expect(model.participatingArticleCount).toBe(0);
    expect(Object.keys(model.scopes)).toHaveLength(3);
    sqlite.close();
  });

  it('reports an incomplete cache as a read error instead of fabricating zero participation', async () => {
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(readFileSync(new URL('../migrations/0048_article_organizer_number_frequency.sql', import.meta.url), 'utf8'));
    const db = createTestD1(sqlite);
    const result = calculateNumberFrequency(period, [row({ currentPredictionText: '平码：01' })], { numberAttributes: [] });
    await persistNumberFrequencyResult(createD1NumberFrequencyPersistence(db as never), result, 'front_six');

    const model = await readNumberFrequencyReadModel(db as never, period);
    expect(model.status).toBe('unavailable');
    expect(model.cacheState).toBe('read_error');
    expect(model.cacheError).toContain('板块不完整');
    expect(model.participatingArticleCount).toBe(0);
    sqlite.close();
  });

  it('keeps the same issue number isolated by archive date across the 2026/2027 boundary', async () => {
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(readFileSync(new URL('../migrations/0048_article_organizer_number_frequency.sql', import.meta.url), 'utf8'));
    const db = createTestD1(sqlite);
    const previous = { archiveDate: '2026-12-31', issueNo: 1 } as const;
    const next = { archiveDate: '2027-01-03', issueNo: 1 } as const;
    const previousResult = calculateNumberFrequency(previous, [row({ id: 30, archiveDate: previous.archiveDate, currentIssueNo: previous.issueNo, currentPredictionText: '平码：04' })], { numberAttributes: [] });
    const nextResult = calculateNumberFrequency(next, [row({ id: 31, archiveDate: next.archiveDate, currentIssueNo: next.issueNo, currentPredictionText: '平码：05' })], { numberAttributes: [] });
    const persistence = createD1NumberFrequencyPersistence(db as never);
    await persistNumberFrequencyResults(persistence, previousResult);
    await persistNumberFrequencyResults(persistence, nextResult);

    const model = await readNumberFrequencyReadModel(db as never, next);
    expect(model.period).toEqual(next);
    expect(model.participatingArticleCount).toBe(1);
    expect(model.scopes.front_six?.rankings.find((entry) => entry.number === 5)?.totalCount).toBe(1);
    expect(model.scopes.front_six?.rankings.find((entry) => entry.number === 4)?.totalCount).toBe(0);
    sqlite.close();
  });
});

function createTestD1(sqlite: DatabaseSync) {
  return {
    prepare(sql: string) {
      const createStatement = (values: readonly unknown[]) => ({
        async first<T>() { return (sqlite.prepare(sql).get(...values as never[]) as T | undefined) ?? null; },
        async all<T>() { return { results: sqlite.prepare(sql).all(...values as never[]) as T[] }; },
        async run() { sqlite.prepare(sql).run(...values as never[]); return { success: true, meta: { changes: 1 } }; },
      });
      return {
        bind(...values: unknown[]) {
          return createStatement(values);
        },
        ...createStatement([]),
      };
    },
    async batch(statements: Array<{ run(): Promise<unknown> }>) {
      sqlite.exec('BEGIN');
      try { for (const statement of statements) await statement.run(); sqlite.exec('COMMIT'); }
      catch (error) { sqlite.exec('ROLLBACK'); throw error; }
      return [];
    },
  };
}
