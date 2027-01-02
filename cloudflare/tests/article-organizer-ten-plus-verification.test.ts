import { describe, expect, it } from 'vitest';
import { resolveTenPlusVerificationPlay, verifyTenPlusArchiveForIssue } from '../src/article-organizer-ten-plus-verification';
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

  all<T>(sql: string, args: unknown[]) {
    if (sql.includes('FROM article_organizer_ten_plus_archive')) {
      const issueNo = sql.includes('WHERE ar.current_issue_no=?') ? Number(args[1]) : undefined;
      const rows = issueNo ? this.archiveRows.filter(row => Number(row.currentIssueNo) === issueNo) : this.archiveRows;
      return { results: rows as T[] };
    }
    if (sql.includes('FROM article_organizer_rules')) return { results: [] as T[] };
    if (sql.includes('PRAGMA table_info')) return { results: [] as T[] };
    if (sql.includes('FROM article_organizer_rule_values')) return { results: [] as T[] };
    if (sql.includes('FROM article_organizer_rule_versions')) return { results: [] as T[] };
    throw new Error(`unexpected query: ${sql}`);
  }

  first<T>(sql: string, _args: unknown[]) {
    return (sql.includes('FROM draw_rule_contexts') ? { ruleYear: 2026, ruleVersion: 'lotterymanager-2026-reference' } : null) as T | null;
  }

  run(sql: string, args: unknown[]) {
    this.writes.push(args);
    if (sql.includes('UPDATE article_organizer_ten_plus_archive')) {
      const [gameplay, subPlay, direction, currentPredictionText, status, _updatedAt, id, oldGameplay, oldSubPlay, oldDirection, oldPredictionText, oldStatus] = args;
      const row = this.archiveRows.find((item) => Number(item.id) === Number(id));
      if (row && String(row.gameplay ?? '') === String(oldGameplay ?? '')
        && String(row.subPlay ?? '') === String(oldSubPlay ?? '')
        && String(row.direction ?? '') === String(oldDirection ?? '')
        && String(row.currentPredictionText ?? '') === String(oldPredictionText ?? '')
        && String(row.oldStatus ?? '') === String(oldStatus ?? '')) {
        row.gameplay = gameplay;
        row.subPlay = subPlay;
        row.direction = direction;
        row.currentPredictionText = currentPredictionText;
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
  it('corrects an evidence-backed author-name false exclusion on normal verification, retaining the original archived line', async () => {
    const line = '★码上杀庄★独家平特二连肖 :【狗虎】 开 ?? 准';
    const original = archiveRow({ title: '363期: ★码上杀庄★独家平特二连肖★期期实战,机会难得!【码上杀庄】',
      gameplay: '生肖', subPlay: '平特·二肖', direction: '排除', currentPredictionText: line,
      recordsJson: JSON.stringify([{ issueNo: 363, isCurrentPrediction: true, text: line }]), oldStatus: 'provisional_miss|pre_draw|旧排除核验' });
    const db = new FakeDb([original]);
    const summary = await verifyTenPlusArchiveForIssue(db as never, 363);
    expect(summary.updated).toBe(1);
    expect(original.direction).toBe('正选');
    expect(original.currentPredictionText).toBe(line);
  });

  it('uses the archive title to resolve a compact special-tail label', () => {
    const attrs = lotteryManagerBaselineAttributes(2026);
    const classification = classifyOrganizerPrediction('6尾', '平特一尾', '363期: {天顺}必中平特尾已公开!', [], attrs);
    const resolution = resolveVerificationPlayDetailed({ gameplay: classification.gameplay, subPlay: classification.subPlay, direction: classification.direction, sourceLabel: '平特一尾', title: '363期: {天顺}必中平特尾已公开!', pickText: '6尾' });
    expect({ classification, resolution }).toMatchObject({ classification: { gameplay: '尾数', direction: '正选', numbers: expect.any(Array) }, resolution: { rule: { scope: 'all_7' } } });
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

  it('prefers the current body block over a legacy title projection and keeps title scope evidence', async () => {
    const db = new FakeDb([archiveRow({
      currentIssueNo: 364,
      title: '364期：独家内幕【特码一号】已公开',
      gameplay: '号码',
      subPlay: '号码',
      direction: '正选',
      currentPredictionText: '364期：独家内幕【特码一号】已公开',
      recordsJson: '[]',
      bodyText: '364期：独家内幕【特码一号】已公开\n364期 特码 : 【25】开 ?? 准\n363期 特码 : 【05】开 07 准',
      archiveDate: '2026-12-30',
      collectedAt: '2026-12-30T20:00:00+08:00',
      drawDate: '2026-12-30',
      drawTime: '2026-12-30T21:36:00+08:00',
      drawNumbers: JSON.stringify([25, 41, 14, 45, 5, 17, 42]),
      sourceVerified: 1,
    })]);

    const summary = await verifyTenPlusArchiveForIssue(db as never, 364);

    expect(summary).toMatchObject({ scanned: 1, checked: 1, hits: 0, misses: 1, pending: 0, updated: 1 });
    expect(String(db.archiveRows[0].verificationStatus)).toMatch(/^verified_miss\|pre_draw\|/u);
  });

  it('recognizes the common 平特 spelling only when it names a concrete special play', () => {
    expect(resolveVerificationPlayDetailed({
      gameplay: '尾数', subPlay: '尾数', direction: '正选', sourceLabel: '平特两尾',
      title: '364期 平特两尾', pickText: '3尾、2尾',
    }).rule).toMatchObject({ scope: 'all_7' });
  });

  it('uses the 364 default special rule only for identified ordinary plays', () => {
    expect(resolveTenPlusVerificationPlay(364, {
      gameplay: '号码', subPlay: '号码', sourceLabel: '号码', direction: '正选', pickText: '01',
    })).toMatchObject({ reasonCode: 'valid', rule: { scope: 'seventh', requiredHitCount: 1 } });

    expect(resolveTenPlusVerificationPlay(363, {
      gameplay: '号码', subPlay: '号码', sourceLabel: '号码', direction: '正选', pickText: '01',
    })).toMatchObject({ reasonCode: 'valid', rule: { scope: 'seventh' } });

    expect(resolveTenPlusVerificationPlay(364, {
      gameplay: '不存在玩法', subPlay: '', sourceLabel: '不存在玩法', direction: '正选', pickText: '01',
    })).toMatchObject({ reasonCode: 'unknown_gameplay', rule: undefined });

    expect(resolveTenPlusVerificationPlay(364, {
      gameplay: '号码', subPlay: '号码', sourceLabel: '平码/特码', direction: '正选', pickText: '01',
    })).toMatchObject({ reasonCode: 'ambiguous_scope', rule: undefined });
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
    expect(db.writes[0][11]).toBeNull();
    expect(String(db.archiveRows[0].verificationStatus)).toMatch(/^provisional_hit\|pre_draw\|/u);
  });

  it('limits the 364 run to that issue and applies the ordinary-play default scope', async () => {
    const db = new FakeDb([
      archiveRow({ id: 10, currentIssueNo: 363 }),
      archiveRow({ id: 11, currentIssueNo: 364, title: '364期平码资料', gameplay: '号码', subPlay: '平码', currentPredictionText: '平码：01',
        recordsJson: JSON.stringify([{ issueNo: 364, isCurrentPrediction: true, text: '平码：01' }]),
        archiveDate: '2026-12-30', collectedAt: '2026-12-30T20:00:00+08:00', drawDate: '2026-12-30',
        drawTime: '2026-12-30T21:36:00+08:00', drawNumbers: JSON.stringify([1, 3, 8, 9, 10, 11, 44]), sourceVerified: 0,
      }),
      archiveRow({ id: 12, currentIssueNo: 364, title: '364期特码资料', gameplay: '号码', subPlay: '特码', currentPredictionText: '特码：01',
        recordsJson: JSON.stringify([{ issueNo: 364, isCurrentPrediction: true, text: '特码：01' }]),
        archiveDate: '2026-12-30', collectedAt: '2026-12-30T20:00:00+08:00', drawDate: '2026-12-30',
        drawTime: '2026-12-30T21:36:00+08:00', drawNumbers: JSON.stringify([1, 3, 8, 9, 10, 11, 44]), sourceVerified: 1,
      }),
      archiveRow({ id: 14, currentIssueNo: 364, title: '364期号码资料', gameplay: '号码', subPlay: '号码', currentPredictionText: '号码：01',
        recordsJson: JSON.stringify([{ issueNo: 364, isCurrentPrediction: true, text: '号码：01' }]),
        archiveDate: '2026-12-30', collectedAt: '2026-12-30T20:00:00+08:00', drawDate: '2026-12-30',
        drawTime: '2026-12-30T21:36:00+08:00', drawNumbers: JSON.stringify([1, 3, 8, 9, 10, 11, 44]), sourceVerified: 1,
      }),
    ]);

    const summary = await verifyTenPlusArchiveForIssue(db as never, 364);


    expect(summary).toMatchObject({ scanned: 3, checked: 3, hits: 1, misses: 2, provisional: 1, pending: 0, updated: 3 });
    expect(String(db.archiveRows[1].verificationStatus)).toMatch(/^provisional_hit\|pre_draw\|/u);
    expect(String(db.archiveRows[2].verificationStatus)).toMatch(/^verified_miss\|pre_draw\|/u);
    expect(String(db.archiveRows[3].verificationStatus)).toMatch(/^verified_miss\|pre_draw\|/u);
    expect(db.archiveRows[0].oldStatus).toBe('unverified');
  });

  it('compares a post-draw prediction objectively but keeps it provisional', async () => {
    const db = new FakeDb([archiveRow({ id: 13, currentIssueNo: 364, currentPredictionText: '平码：01',
      recordsJson: JSON.stringify([{ issueNo: 364, isCurrentPrediction: true, text: '平码：01' }]),
      archiveDate: '2026-12-30', collectedAt: '2026-12-30T22:00:00+08:00', drawDate: '2026-12-30',
      drawTime: '2026-12-30T21:36:00+08:00', drawNumbers: JSON.stringify([1, 3, 8, 9, 10, 11, 44]), sourceVerified: 1,
    })]);

    const summary = await verifyTenPlusArchiveForIssue(db as never, 364);

    expect(summary).toMatchObject({ scanned: 1, checked: 1, hits: 1, misses: 0, provisional: 1, pending: 0 });
    expect(String(db.archiveRows[0].verificationStatus)).toMatch(/^provisional_hit\|post_draw\|/u);
  });

  it('persists classification and current prediction changes even when the status is unchanged', async () => {
    const db = new FakeDb([archiveRow({
      id: 44059,
      currentIssueNo: 364,
      title: '364期 44059测试资料',
      gameplay: '号码',
      subPlay: '待识别',
      direction: '待核',
      currentPredictionText: '待识别：364期 44059测试资料',
      recordsJson: '[]',
      bodyText: '364期 44059测试资料\n号码：【42】 开 ?? 准',
      archiveDate: '2026-12-30',
      collectedAt: '2026-12-30T20:00:00+08:00',
      drawDate: '2026-12-30',
      drawTime: '2026-12-30T21:36:00+08:00',
      drawNumbers: JSON.stringify([25, 41, 14, 45, 5, 17, 42]),
      sourceVerified: 1,
      oldStatus: 'pending_verification|unknown|原文仍包含待识别或未确认的玩法标记',
      verificationStatus: 'pending_verification|unknown|原文仍包含待识别或未确认的玩法标记',
    })]);

    const summary = await verifyTenPlusArchiveForIssue(db as never, 364);

    expect(summary).toMatchObject({ scanned: 1, checked: 1, hits: 1, misses: 0, pending: 0, updated: 1, unchanged: 0 });
    expect(db.archiveRows[0]).toMatchObject({
      gameplay: '号码',
      subPlay: '一码',
      direction: '正选',
      currentPredictionText: '号码：【42】 开 ?? 准',
    });
    expect(String(db.archiveRows[0].verificationStatus)).toMatch(/^verified_hit\|pre_draw\|/u);
    expect(db.writes[0]).toHaveLength(12);
  });

  it('does not use an internal pending marker as the source prediction', async () => {
    const db = new FakeDb([archiveRow({
      currentIssueNo: 364,
      gameplay: '号码', subPlay: '号码', direction: '正选',
      currentPredictionText: '待核验：01',
      recordsJson: JSON.stringify([{ issueNo: 364, isCurrentPrediction: true, text: '待识别：01' }]),
      bodyText: '',
      oldStatus: 'unverified',
    })]);

    const summary = await verifyTenPlusArchiveForIssue(db as never, 364);

    expect(summary).toMatchObject({ scanned: 1, checked: 0, pending: 1, updated: 1 });
    expect(db.archiveRows[0].currentPredictionText).toBe('');
    expect(String(db.archiveRows[0].verificationStatus)).toMatch(/^pending_verification\|/u);
  });
});
