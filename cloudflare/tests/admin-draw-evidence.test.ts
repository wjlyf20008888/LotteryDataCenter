import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { attachAdminDrawEvidence } from '../src/admin';
import { articleOrganizerContent, issuesContent } from '../src/admin-view';
import type { OrganizerData } from '../src/article-organizer';
import { LOTTERY_ID, type Env } from '../src/domain';

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`CREATE TABLE draw_results(id INTEGER PRIMARY KEY,lottery_id TEXT,issue_year INTEGER,issue_no INTEGER,
      draw_date TEXT,numbers_json TEXT,source_verified INTEGER,updated_at TEXT);
    CREATE TABLE article_organizer_draw_checks(record_id INTEGER PRIMARY KEY,lottery_id TEXT,issue_year INTEGER,
      issue_no INTEGER,draw_updated_at TEXT,source_unverified INTEGER);
    CREATE TABLE draw_source_corroborations(issue_id INTEGER,lottery_id TEXT,issue_year INTEGER,issue_no INTEGER,
      draw_date TEXT,numbers_json TEXT,evidence_url TEXT,evidence_kind TEXT,reviewed_at TEXT);`);
  const draw = sqlite.prepare('INSERT INTO draw_results VALUES(?,?,?,?,?,?,?,?)');
  const check = sqlite.prepare('INSERT INTO article_organizer_draw_checks VALUES(?,?,?,?,?,?)');
  const evidence = sqlite.prepare('INSERT INTO draw_source_corroborations VALUES(?,?,?,?,?,?,?,?,?)');
  const numbers = '[1,2,3,4,5,6,49]';
  for (let n = 1; n <= 4; n++) {
    draw.run(n, LOTTERY_ID, 2026, n, '2026-12-20', numbers, n === 4 ? 1 : 0, 'v1');
    check.run(n, LOTTERY_ID, 2026, n, 'v1', n === 4 ? 0 : 1);
  }
  const add = (n: number, host: string, value = numbers) => evidence.run(n, LOTTERY_ID, 2026, n,
    '2026-12-20', value, `https://${host}/${n}`, 'public_corroboration', '2026-12-22T00:00:00Z');
  add(1, 'one.test'); add(1, 'two.test');
  add(2, 'one.test');
  add(3, 'one.test'); add(3, 'two.test', '[1,2,3,4,5,6,48]');
  const db = {
    prepare(sql: string) {
      const statement = (values: SQLInputValue[] = []) => ({
        bind: (...args: SQLInputValue[]) => statement(args),
        async all() { return { success: true, results: sqlite.prepare(sql).all(...values) }; },
      });
      return statement();
    },
  };
  return { sqlite, env: { DB: db } as unknown as Pick<Env, 'DB'> };
}

describe('admin draw evidence tiers', () => {
  it('uses exact stored evidence and separates pre-draw, post-draw and unknown timing', async () => {
    const { sqlite, env } = fixture();
    try {
      const records = await attachAdminDrawEvidence(env, [
        { id: 1, mark: 'observed', drawCheckStatus: 'provisional_hit', drawCheckTiming: 'post_draw', drawCheckSourceUnverified: 1 },
        { id: 2, mark: 'observed', drawCheckStatus: 'provisional_miss', drawCheckTiming: 'pre_draw', drawCheckSourceUnverified: 1 },
        { id: 3, mark: 'observed', drawCheckStatus: 'provisional_hit', drawCheckSourceUnverified: 1 },
        { id: 4, mark: 'observed', drawCheckStatus: 'verified_hit', drawCheckSourceUnverified: 0 },
      ]);
      expect(records.map((r) => r.drawEvidenceStatus)).toEqual(['corroborated', 'unknown', 'conflict', 'unknown']);
      const data = { currentIssue: 5, lastRun: null, automaticEnabled: false, series: [], records,
        frequency: [], currentPredictions: [], rules: [],
        scopeStats: { rawMaterials: 0, validTextMaterials: 0, excludedImageMaterials: 0, excludedCommentMaterials: 0,
          recognizedGameplayCount: 0, seriesCount: 0, readySeriesCount: 0, insufficientSeriesCount: 0,
          pendingRecognitionSeriesCount: 0 } } as unknown as OrganizerData;
      const html = articleOrganizerContent(data, 'csrf', 'history');
      expect(html).toContain('事后核对 · 开奖来源未核验 · 公开网页交叉核对一致，非官方认证');
      expect(html).toContain('开奖前记录 · 开奖来源未核验 · 公开网页交叉核对未确认');
      expect(html).toContain('采集时点未确认');
      expect(html).toContain('冲突，暂不展示比对结果');
      expect(html).toContain('来源标记已核验，官方身份未单独确认');
    } finally { sqlite.close(); }
  });

  it('does not infer corroboration from a source flag or missing evidence', async () => {
    const { sqlite, env } = fixture();
    try {
      sqlite.exec("UPDATE article_organizer_draw_checks SET draw_updated_at='stale' WHERE record_id=1");
      const [row] = await attachAdminDrawEvidence(env, [{ id: 1, drawCheckStatus: 'provisional_hit' }]);
      expect(row.drawEvidenceStatus).toBeUndefined();
      const html = issuesContent([{ issueNo: '2026-001', sourceVerified: 1, publicEvidenceAvailable: 1,
        publicEvidenceStatus: 'unknown' }], 'csrf');
      expect(html).toContain('来源标记已核验（官方身份未单独确认）');
      expect(html).toContain('公开网页交叉核对未确认');
    } finally { sqlite.close(); }
  });
});
