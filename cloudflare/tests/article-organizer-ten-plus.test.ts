import { describe, expect, it } from 'vitest';
import { extractTenPlusArticleRecords, upsertTenPlusArchiveArticle } from '../src/article-organizer-ten-plus';
import { extractTenPlusPredictionParts } from '../src/article-organizer-ten-plus-verification';

function article(bodyText: string) {
  return {
    id: 11, sourceId: 2, columnId: 3, columnName: '预测栏目', columnKey: 'predictions', issueNo: 363,
    title: '363期历史资料', bodyText, bodyHtml: bodyText, contentHash: 'hash-1', sourceArticleId: 'source-11',
    collectedAt: '2026-12-29T02:00:00.000Z', updatedAt: '2026-12-29T02:00:00.000Z', categoryKind: 'article' as const,
  };
}

class Statement {
  constructor(private readonly db: FakeDb, private readonly sql: string, private readonly args: unknown[] = []) {}
  bind(...args: unknown[]) { return new Statement(this.db, this.sql, args); }
  async first() { return this.db.first(this.sql, this.args); }
  async run() { return this.db.run(this.sql, this.args); }
}

class FakeDb {
  writes: unknown[][] = [];
  existing: Record<string, unknown> | null = null;
  prepare(sql: string) { return new Statement(this, sql); }
  first(sql: string, _args: unknown[]) { return sql.includes('SELECT content_hash') ? this.existing : null; }
  run(_sql: string, args: unknown[]) { this.writes.push(args); this.existing = { contentHash: args[18], recordCount: args[14], issueNumbersJson: args[15], recordsJson: args[16], currentPredictionText: args[17] }; return {}; }
}

describe('article-level ten-plus archive', () => {
  it('separates the current prediction value from the evidence suffix', () => {
    expect(extractTenPlusPredictionParts('[总坛]绝杀一头 杀 : 【4头】开 ?? 准'))
      .toEqual({ label: '[总坛]绝杀一头 杀', pickText: '4头' });
    expect(extractTenPlusPredictionParts('单双推荐：大单、中双；开：待核'))
      .toEqual({ label: '单双推荐', pickText: '大单、中双' });
  });

  it('counts distinct valid issue records in one article and keeps non-contiguous issues', () => {
    const body = [363, 361, 358, 356, 355, 353, 350, 348, 345, 341, 341].map((issue) => `${issue}期：六肖 01 02 03`).join('\n');
    const result = extractTenPlusArticleRecords(article(body));
    expect(result.qualifies).toBe(true);
    expect(result.issueNumbers).toEqual([363, 361, 358, 356, 355, 353, 350, 348, 345, 341]);
    expect(result.records).toHaveLength(10);
    expect(result.currentPredictionText).toContain('六肖');
  });

  it('does not qualify by combining articles and is idempotent for the same article key', async () => {
    const body = [363, 362, 361, 360, 359, 358, 357, 356, 355, 354].map((issue) => `${issue}期：六肖 01 02 03`).join('\n');
    const db = new FakeDb();
    const first = await upsertTenPlusArchiveArticle(db as never, article(body), '2026-12-30T00:00:00.000Z');
    const second = await upsertTenPlusArchiveArticle(db as never, article(body), '2026-12-30T00:01:00.000Z');
    expect(first).toMatchObject({ qualified: true, changed: true, recordCount: 10 });
    expect(second).toMatchObject({ qualified: true, changed: false, recordCount: 10 });
    expect(db.writes).toHaveLength(1);
  });
});
