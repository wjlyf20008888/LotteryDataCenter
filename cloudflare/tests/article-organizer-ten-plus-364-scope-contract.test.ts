import { describe, expect, it } from 'vitest';
import { verifyTenPlusArchiveForIssue } from '../src/article-organizer-ten-plus-verification';
import { resolveVerificationPlayDetailed } from '../src/lottery-verification-rules';
import { toDrawRecord, verifyPrediction } from '../src/lottery-verification';
import type { PredictionRecord } from '../src/lottery-verification-model';

type StoredRow = Record<string, unknown>;

class Statement {
  constructor(private readonly db: FakeDb, private readonly sql: string, private readonly args: unknown[] = []) {}
  bind(...args: unknown[]) { return new Statement(this.db, this.sql, args); }
  async all<T>() { return this.db.all<T>(this.sql, this.args); }
  async first<T>() { return this.db.first<T>(this.sql, this.args); }
  async run() { return this.db.run(this.sql, this.args); }
}

/** Isolated D1 double: this file intentionally owns its fixture and does not
 * change the shared ten-plus verification tests used by other agents. */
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
    if (sql.includes('FROM article_organizer_rule_catalog')) return { results: [] as T[] };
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
      const [gameplay, subPlay, direction, currentPredictionText, status, _updatedAt, id,
        oldGameplay, oldSubPlay, oldDirection, oldPredictionText, oldStatus] = args;
      const row = this.archiveRows.find(item => Number(item.id) === Number(id));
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
    id: 1,
    articleId: 364,
    currentIssueNo: 364,
    title: '364期测试资料',
    sourceName: '来源甲',
    gameplay: '号码',
    subPlay: '号码',
    direction: '正选',
    currentPredictionText: '特码：44',
    recordsJson: JSON.stringify([{ issueNo: 364, isCurrentPrediction: true, text: '特码：44' }]),
    bodyText: '',
    archiveDate: '2026-12-30',
    collectedAt: '2026-12-30T20:00:00+08:00',
    drawYear: 2026,
    drawDate: '2026-12-30',
    drawTime: '2026-12-30T21:36:00+08:00',
    drawNumbers: JSON.stringify([1, 2, 3, 4, 5, 6, 44]),
    sourceVerified: 1,
    oldStatus: 'unverified',
    ...overrides,
  };
}

function draw364() {
  return toDrawRecord({
    issueKey: '2026:364', issueNo: 364, issueYear: 2026, drawDate: '2026-12-30',
    status: 'confirmed', numbersJson: JSON.stringify([1, 2, 3, 4, 5, 6, 44]), identityReliable: true,
  });
}

function prediction(scope: 'front_six' | 'seventh' | 'all_7', direction: PredictionRecord['direction'], numbers: number[]): PredictionRecord {
  return {
    issueKey: '2026:364', issueNo: 364, issueYear: 2026, numbers, direction, drawScope: scope,
    recordStatus: 'observed', collectionTiming: 'pre_draw', requiredHitCount: 1,
  };
}

describe('364 ten-plus verification scope contract', () => {
  it('defaults an ordinary no-scope play to the seventh special number', () => {
    const resolution = resolveVerificationPlayDetailed({
      gameplay: '号码', subPlay: '号码', direction: '正选', sourceLabel: '号码',
      title: '364期普通号码资料', pickText: '44',
    });

    expect(resolution.rule).toMatchObject({ scope: 'seventh' });
    expect(verifyPrediction(prediction('seventh', '正选', [44]), draw364()).checkStatus).toBe('verified_hit');
  });

  it('keeps an explicit 平码 prediction on the first six numbers', () => {
    const resolution = resolveVerificationPlayDetailed({
      gameplay: '号码', subPlay: '平码', direction: '正选', sourceLabel: '平码',
      title: '364期平码资料', pickText: '44',
    });

    expect(resolution.rule).toMatchObject({ scope: 'front_six' });
    expect(verifyPrediction(prediction('front_six', '正选', [44]), draw364())).toMatchObject({
      checkStatus: 'verified_miss', checkedNumbers: [1, 2, 3, 4, 5, 6],
    });
  });

  it('treats 平特尾 with an explicit 全七位 label as an all-seven play', () => {
    const resolution = resolveVerificationPlayDetailed({
      gameplay: '尾数', subPlay: '平特尾', direction: '正选', sourceLabel: '平特尾 全七位',
      title: '364期平特尾全七位资料', pickText: '1',
    });

    expect(resolution.rule).toMatchObject({ scope: 'all_7' });
    expect(verifyPrediction(prediction('all_7', '正选', [1]), draw364()).checkStatus).toBe('verified_hit');
  });

  it.each(['杀码 特码', '绝杀 特码'])('treats %s as an exclusion rather than a positive play', (label) => {
    const resolution = resolveVerificationPlayDetailed({
      gameplay: label.startsWith('杀码') ? '杀码' : '号码', subPlay: '号码', direction: '排除',
      sourceLabel: label, title: `364期${label}`, pickText: '44',
    });

    expect(resolution.rule).toMatchObject({ scope: 'seventh' });
    expect(verifyPrediction(prediction('seventh', '排除', [44]), draw364())).toMatchObject({
      checkStatus: 'verified_miss', verificationReason: '排除/不中范围内出现预测号码',
    });
  });

  it('keeps a truly unknown play pending with a concrete reason', async () => {
    const unresolved = resolveVerificationPlayDetailed({
      gameplay: '未知玩法', subPlay: '未知玩法', direction: '正选', sourceLabel: '未知玩法',
      title: '364期未知玩法资料', pickText: '01',
    });
    expect(unresolved).toMatchObject({ reasonCode: 'unknown_gameplay', rule: undefined });

    const db = new FakeDb([archiveRow({
      gameplay: '待识别', subPlay: '待识别', direction: '待核', currentPredictionText: '待识别：01',
      recordsJson: JSON.stringify([{ issueNo: 364, isCurrentPrediction: true, text: '待识别：01' }]),
    })]);

    const summary = await verifyTenPlusArchiveForIssue(db as never, 364);

    expect(summary).toMatchObject({ issueNo: 364, scanned: 1, checked: 0, hits: 0, misses: 0, pending: 1, updated: 1 });
    expect(String(db.archiveRows[0].verificationStatus)).toMatch(/^pending_verification\|/u);
    expect(String(db.archiveRows[0].verificationStatus)).toMatch(/玩法|规则|待核验/u);
  });

  it('is idempotent when the same 364th issue is verified twice', async () => {
    const db = new FakeDb([archiveRow()]);

    const first = await verifyTenPlusArchiveForIssue(db as never, 364);
    const writesAfterFirst = db.writes.length;
    const persisted = String(db.archiveRows[0].verificationStatus);
    const second = await verifyTenPlusArchiveForIssue(db as never, 364);

    expect(first).toMatchObject({ scanned: 1, checked: 1, hits: 1, misses: 0, updated: 1, unchanged: 0 });
    expect(second).toMatchObject({ scanned: 1, checked: 1, hits: 1, misses: 0, updated: 0, unchanged: 1 });
    expect(db.writes).toHaveLength(writesAfterFirst);
    expect(db.archiveRows[0].verificationStatus).toBe(persisted);
  });
});
