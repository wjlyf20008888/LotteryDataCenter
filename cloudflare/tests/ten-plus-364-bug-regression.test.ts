import { describe, expect, it } from 'vitest';
import { classifyOrganizerPrediction } from '../src/article-organizer';
import { lotteryManagerBaselineAttributes } from '../src/article-organizer-rule-library';
import { extractFullTenPlusRecords } from '../src/full-ten-plus-extractor';
import {
  extractTenPlusPredictionParts,
  verifyTenPlusArchiveForIssue,
} from '../src/article-organizer-ten-plus-verification';

type StoredRow = Record<string, unknown>;

class Statement {
  constructor(
    private readonly db: FakeDb,
    private readonly sql: string,
    private readonly args: unknown[] = [],
  ) {}

  bind(...args: unknown[]) { return new Statement(this.db, this.sql, args); }
  async all<T>() { return this.db.all<T>(this.sql, this.args); }
  async first<T>() { return this.db.first<T>(this.sql, this.args); }
  async run() { return this.db.run(this.sql, this.args); }
}

/**
 * Isolated D1 double for the 364 regression cases. It deliberately records the
 * SQL shape and all archive-field bindings so a test cannot pass by changing
 * only the status display while leaving the classification projection stale.
 */
class FakeDb {
  readonly queries: string[] = [];
  readonly writes: Array<{ sql: string; args: unknown[] }> = [];

  constructor(readonly archiveRows: StoredRow[]) {}

  prepare(sql: string) {
    this.queries.push(sql);
    return new Statement(this, sql);
  }

  all<T>(sql: string, args: unknown[]) {
    if (sql.includes('FROM article_organizer_ten_plus_archive')) {
      const issueNo = Number(args[1]);
      return { results: this.archiveRows.filter((row) => Number(row.currentIssueNo) === issueNo) as T[] };
    }
    if (sql.includes('SELECT id,rule_key AS ruleKey')) {
      return { results: [{
        id: 1,
        ruleKey: 'builtin.合数',
        categoryKey: '合数',
        name: '合数',
        kind: 'fixed',
        verificationStatus: 'verified',
        isEnabled: 1,
        version: 'test-fixed-v1',
        sourceReference: 'test fixed arithmetic rule',
        notes: '',
      }] as T[] };
    }
    // The fixture supplies the existing fixed 合数 catalog definition. This
    // is required by the real verifier: a missing catalog is intentionally a
    // pending rule, not permission to use a hidden arithmetic fallback.
    if (sql.includes('article_organizer_')) return { results: [] as T[] };
    throw new Error(`unexpected query: ${sql}`);
  }

  first<T>(sql: string, _args: unknown[]) {
    return (sql.includes('FROM draw_rule_contexts') ? { ruleYear: 2026, ruleVersion: 'lotterymanager-2026-reference' } : null) as T | null;
  }

  run(sql: string, args: unknown[]) {
    this.writes.push({ sql, args: [...args] });
    if (sql.includes('UPDATE article_organizer_ten_plus_archive')) {
      const [gameplay, subPlay, direction, currentPredictionText, status, _updatedAt, id,
        oldGameplay, oldSubPlay, oldDirection, oldPredictionText, oldStatus] = args;
      const row = this.archiveRows.find((item) => Number(item.id) === Number(id));
      if (row
        && String(row.gameplay ?? '') === String(oldGameplay ?? '')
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

const current364 = '364期 鬼谷子信息中心⑨宫杀合：【07合】 开 ?? 准';
const fixedAttributes = lotteryManagerBaselineAttributes(2026);

function tenPlusBody(current = current364) {
  return [current, ...Array.from({ length: 9 }, (_, index) => `${363 - index}期：合数：7合`)].join('\n');
}

function archiveRow(overrides: StoredRow = {}): StoredRow {
  return {
    id: 44059,
    articleId: 44059,
    currentIssueNo: 364,
    title: current364,
    sourceName: '鬼谷子信息中心',
    gameplay: '待识别',
    subPlay: '待识别',
    direction: '待核',
    currentPredictionText: '待识别：待核',
    recordsJson: JSON.stringify([{ issueNo: 364, isCurrentPrediction: true, text: '待识别：待核' }]),
    bodyText: tenPlusBody(),
    archiveDate: '2026-12-30',
    collectedAt: '2026-12-30T20:00:00+08:00',
    drawYear: 2026,
    drawDate: '2026-12-30',
    drawTime: '2026-12-30T21:36:00+08:00',
    // 364: 平码 25、41、14、45、05、17；特码 42.
    drawNumbers: JSON.stringify([25, 41, 14, 45, 5, 17, 42]),
    sourceVerified: 1,
    oldStatus: 'unverified',
    ...overrides,
  };
}

describe('364 ten-plus real bug regression', () => {
  it('uses the body prediction rather than the title or internal archive status', () => {
    const parsed = extractTenPlusPredictionParts(current364);
    expect(parsed.label).toContain('杀合');
    expect(parsed.pickText).toBe('07合');

    const extraction = extractFullTenPlusRecords({
      issueNo: 364,
      title: '364期 待识别 / 待核（旧归档状态）',
      bodyText: tenPlusBody(),
    });
    expect(extraction.records).toHaveLength(10);
    expect(extraction.records[0]).toMatchObject({ issueNo: 364, mark: 'prediction' });
    expect(extraction.records[0].bodyText).toBe(current364.slice('364期 '.length));
    expect(extraction.records[0].bodyText).not.toContain('待识别');
    expect(extraction.records[0].bodyText).not.toContain('待核');
  });

  it('treats 07合 and 7合 as the same 合数 and recognizes 杀合 as exclusion', () => {
    const padded = classifyOrganizerPrediction('07合', '九宫杀合', '364期标题', [], fixedAttributes);
    const unpadded = classifyOrganizerPrediction('7合', '九宫杀合', '364期标题', [], fixedAttributes);
    const multiple = classifyOrganizerPrediction('01合、03合', '杀合', '364期标题', [], fixedAttributes);

    expect(padded).toMatchObject({ gameplay: '合数', direction: '排除' });
    expect(unpadded).toMatchObject({ gameplay: '合数', direction: '排除' });
    expect(padded.numbers).toEqual(unpadded.numbers);
    expect(padded.numbers).toEqual([7, 16, 25, 34, 43]);
    expect(multiple).toMatchObject({ gameplay: '合数', direction: '排除' });
    expect(multiple.numbers).toEqual([1, 3, 10, 12, 21, 30]);
  });

  it.each([
    ['1头', '01头', '头数'],
    ['7尾', '07尾', '尾数'],
  ])('normalizes zero-padded %s and %s in %s', (plain, padded, label) => {
    const first = classifyOrganizerPrediction(plain, label, '364期数字属性', [], fixedAttributes);
    const second = classifyOrganizerPrediction(padded, label, '364期数字属性', [], fixedAttributes);

    expect(second).toMatchObject({ gameplay: label });
    expect(second.direction).toBe(first.direction);
    expect(second.numbers).toEqual(first.numbers);
  });

  it('objectively verifies source article 44059 and persists the repaired archive classification', async () => {
    const db = new FakeDb([archiveRow()]);

    const summary = await verifyTenPlusArchiveForIssue(db as never, 364);
    const row = db.archiveRows[0];

    expect(summary).toMatchObject({ scanned: 1, checked: 1, hits: 1, misses: 0, pending: 0, updated: 1 });
    expect(row).toMatchObject({ gameplay: '合数', direction: '排除', currentPredictionText: expect.stringContaining('07合') });
    expect(String(row.verificationStatus)).toMatch(/^verified_hit\|pre_draw\|/u);
    expect(db.writes).toHaveLength(1);
    expect(db.writes[0].sql).toContain('SET gameplay=?,sub_play=?,direction=?,current_prediction_text=?,verification_status=?');
    expect(db.writes[0].args.slice(0, 5)).toEqual([
      '合数', expect.any(String), '排除', expect.stringContaining('07合'), expect.stringMatching(/^verified_hit\|pre_draw\|/u),
    ]);
  });

  it('writes classification-only changes when the verification status is unchanged and is idempotent afterwards', async () => {
    const db = new FakeDb([archiveRow({
      gameplay: '号码', subPlay: '号码', direction: '正选', currentPredictionText: '号码：42',
    })]);

    const first = await verifyTenPlusArchiveForIssue(db as never, 364);
    expect(first).toMatchObject({ checked: 1, hits: 1, updated: 1 });

    const persistedStatus = db.archiveRows[0].oldStatus;
    const writesBeforeRepair = db.writes.length;
    const repaired = await verifyTenPlusArchiveForIssue(db as never, 364);
    expect(repaired).toMatchObject({ checked: 1, hits: 1, updated: 0, unchanged: 1 });
    expect(db.writes.length).toBe(writesBeforeRepair);
    expect(db.archiveRows[0]).toMatchObject({ gameplay: '合数', direction: '排除', oldStatus: persistedStatus });

    const update = db.writes[0];
    expect(update.sql).toContain('SET gameplay=?,sub_play=?,direction=?,current_prediction_text=?,verification_status=?');
    expect(update.args.slice(0, 5)).toEqual([
      '合数', '07合', '排除', expect.stringContaining('07合'), expect.stringMatching(/^verified_hit\|pre_draw\|/u),
    ]);
  });

  it('deduplicates repeated current-issue/title blocks without losing the prediction value', () => {
    const extraction = extractFullTenPlusRecords({
      issueNo: 364,
      title: current364,
      bodyText: [
        current364,
        current364,
        ...Array.from({ length: 9 }, (_, index) => `${363 - index}期：合数：7合`),
      ].join('\n'),
    });

    expect(extraction.duplicateIssueNos).toContain(364);
    expect(extraction.issueNos.filter((issueNo) => issueNo === 364)).toHaveLength(1);
    const current = extraction.records.find((record) => record.issueNo === 364);
    expect(extractTenPlusPredictionParts(current?.bodyText ?? '').pickText).toBe('07合');
  });
});
