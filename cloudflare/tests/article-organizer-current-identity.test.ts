import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getPlatformProxy, unstable_splitSqlQuery, type PlatformProxy } from 'wrangler';
import { getArticleOrganizerData, invalidateOrganizerReadCache } from '../src/article-organizer';
import { nowIso, type Env } from '../src/domain';

describe('organizer current annual identity', () => {
  let platform: PlatformProxy<Env> | undefined;
  let env: Env;
  let sourceId: number;
  let columnId: number;
  const seriesIds: number[] = [];

  beforeAll(async () => {
    platform = await getPlatformProxy<Env>({ configPath: fileURLToPath(new URL('../wrangler.admin-local.toml', import.meta.url)), persist: false, remoteBindings: false });
    env = { ...platform.env, CURRENT_ISSUE_API_URL: undefined };
    const dir = new URL('../migrations/', import.meta.url);
    for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) {
      await env.DB.batch(unstable_splitSqlQuery(await readFile(new URL(file, dir), 'utf8')).map((sql) => env.DB.prepare(sql)));
    }
    const now = nowIso();
    sourceId = Number((await env.DB.prepare("INSERT INTO sources(source_key,name,base_url,lottery_id,license_status,access_status,is_enabled,created_at,updated_at) VALUES('annual-query','测试','https://example.test','new_macau_mark_six','approved','allowed',1,?,?) RETURNING id").bind(now, now).first<{ id: number }>())?.id);
    columnId = Number((await env.DB.prepare("INSERT INTO source_columns(source_id,column_key,name,list_url,rules_json,schedule_json,is_enabled,created_at,updated_at) VALUES(?,'annual','测试','https://example.test','{}','{}',1,?,?) RETURNING id").bind(sourceId, now, now).first<{ id: number }>())?.id);
    await env.DB.prepare(`INSERT INTO collection_issue_state(lottery_id,issue_no,issue_epoch,latest_draw_issue,open_time,effective_at,observed_at,source,source_payload_hash,status,updated_at)
      VALUES('new_macau_mark_six',20,30,19,'2027-01-19T13:32:32Z',?,?,'https://macaumarksix.com/api/macaujc2.com','fixture','confirmed',?)`)
      .bind('2027-01-20T10:00:00Z', '2027-01-20T12:00:00Z', now).run();
    const collected = '2027-01-20T10:00:00Z';
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline fixture')));
    for (const [index, year, epoch, key] of [
      [0, null, 30, '20'], [1, 2026, 1, '2026-20'], [2, null, null, '20'],
      [3, null, null, '20'], [4, null, null, '20'], [5, 2027, 29, '2027-20'], [6, null, 30, '20'],
    ] as const) {
      const series = await env.DB.prepare(`INSERT INTO article_organizer_series(source_id,column_id,series_key,raw_title,normalized_title,gameplay,sub_play,direction,window_span,real_count,is_ready,updated_at)
        VALUES(?,?,?, ?,?,'尾数','一尾','正选',10,10,1,?) RETURNING id`).bind(sourceId, columnId, 'series-' + index, '系列' + index, '系列' + index, now).first<{ id: number }>();
      if (!series) throw new Error('Missing series');
      seriesIds.push(series.id);
      let articleId: number | null = null;
      if (index !== 2) {
        const article = await env.DB.prepare(`INSERT INTO articles(lottery_id,source_id,source_column_id,issue_no,source_article_id,title,body_html,body_text,source_url,collected_at,updated_at,content_hash,review_status,is_prediction,is_deleted)
          VALUES('new_macau_mark_six',?,?,20,?,?,'',?,'https://example.test',?,?,?,'approved',1,0) RETURNING id`)
          .bind(sourceId, columnId, 'article-' + index, index === 6 ? '无期号标题' : index === 3 ? '第20期' : `${index === 1 ? 2026 : 2027}年第20期`, index === 6 ? '无期号正文' : '第20期', collected, collected, 'hash-' + index).first<{ id: number }>();
        articleId = Number(article?.id);
      }
      if (index !== 2) {
        const task = await env.DB.prepare(`INSERT INTO collection_tasks(task_key,task_type,source_id,column_id,issue_epoch,payload_json,created_at,updated_at)
          VALUES(?,'collect',?,?,30,?,?,?) RETURNING id`).bind('task-' + index, sourceId, columnId,
            JSON.stringify({ currentIssue: 20, ...(index === 3 ? { currentIssueResolution: {
              targetIssue: 20, issueEpoch: 30, basis: 'next-scheduled-after-latest-draw',
              source: 'https://macaumarksix.com/api/macaujc2.com', latestDrawIssue: 19,
              openTime: '2027-01-19T13:32:32Z', latestDrawDate: '2027-01-19',
            } } : {}) }), now, now).first<{ id: number }>();
        await env.DB.prepare(`INSERT INTO collector_ingest_ledger(ingest_idempotency_key,task_id,source_id,column_id,source_article_id,content_hash,status,created_at,updated_at)
          VALUES(?,?,?,?,?,?,'committed',?,?)`).bind('ledger-' + index, task!.id, sourceId, columnId, 'article-' + index, [0, 3, 5].includes(index) ? 'hash-' + index : 'stale-hash', now, now).run();
      }
      await env.DB.prepare(`INSERT INTO article_organizer_records(series_id,issue_no,issue_key,issue_year,issue_epoch,article_id,mark,numbers_json,pick_text,updated_at)
        VALUES(?,20,?,?,?,?,'prediction','[7]','7尾',?)`).bind(series.id, key, year, epoch, articleId, collected).run();
      if (articleId != null) {
        await env.DB.prepare(`INSERT INTO article_organizer_evidence_snapshots(record_id,source_id,column_id,issue_key,issue_no,issue_epoch,issue_year,article_id,
          source_article_id,raw_title,body_fragment,pick_text,numbers_json,direction,evidence_hash,raw_article_deleted,captured_at)
          SELECT r.id,s.source_id,s.column_id,r.issue_key,r.issue_no,r.issue_epoch,r.issue_year,a.id,a.source_article_id,
            a.title,a.body_text,r.pick_text,r.numbers_json,s.direction,?,0,?
          FROM article_organizer_records r JOIN article_organizer_series s ON s.id=r.series_id
          JOIN articles a ON a.id=r.article_id WHERE r.series_id=?`).bind('evidence-' + index, collected, series.id).run();
      }
    }
    // The two valid series need ten distinct issues with independently
    // committed source identities. The other series retain their broken cases.
    for (let issue = 11; issue < 20; issue++) {
      const epoch = issue + 10;
      const historicalTime = `2027-01-${issue}T10:00:00Z`;
      const articleKey = `history-${issue}`;
      const hash = `history-hash-${issue}`;
      const article = await env.DB.prepare(`INSERT INTO articles(lottery_id,source_id,source_column_id,issue_no,source_article_id,title,body_html,body_text,source_url,collected_at,updated_at,content_hash,review_status,is_prediction,is_deleted)
        VALUES('new_macau_mark_six',?,?,?,?,?,'','历史预测','https://example.test',?,?,?,'approved',1,0) RETURNING id`)
        .bind(sourceId, columnId, issue, articleKey, `2027年第${issue}期`, historicalTime, historicalTime, hash).first<{ id: number }>();
      const task = await env.DB.prepare(`INSERT INTO collection_tasks(task_key,task_type,source_id,column_id,issue_epoch,payload_json,created_at,updated_at)
        VALUES(?,'collect',?,?,?,?,?,?) RETURNING id`).bind(`history-task-${issue}`, sourceId, columnId, epoch,
          JSON.stringify({ currentIssue: issue }), historicalTime, historicalTime).first<{ id: number }>();
      await env.DB.prepare(`INSERT INTO collector_ingest_ledger(ingest_idempotency_key,task_id,source_id,column_id,source_article_id,content_hash,status,created_at,updated_at)
        VALUES(?,?,?,?,?,?,'committed',?,?)`).bind(`history-ledger-${issue}`, task!.id, sourceId, columnId, articleKey, hash, historicalTime, historicalTime).run();
      for (const seriesId of [seriesIds[0], seriesIds[3]]) {
        await env.DB.prepare(`INSERT INTO article_organizer_records(series_id,issue_no,issue_key,issue_year,issue_epoch,article_id,mark,numbers_json,pick_text,updated_at)
          VALUES(?,?,?,2027,?,?,'observed','[7]','7尾',?)`).bind(seriesId, issue, `2027-${issue}`, epoch, article!.id, historicalTime).run();
      }
    }
  }, 30_000);

  afterAll(async () => { vi.unstubAllGlobals(); await platform?.dispose(); });

  it('counts only the proven annual identity and matching committed content', async () => {
    const frequency = await getArticleOrganizerData(env, new URLSearchParams('tab=frequency'));
    expect(frequency.frequencyIssue).toBe(20);
    expect(frequency.frequency.map((r) => r.seriesId).sort()).toEqual([seriesIds[0], seriesIds[3]].sort());
    expect(frequency.currentPredictions.map((r) => r.seriesId).sort()).toEqual([seriesIds[0], seriesIds[3]].sort());
    const titles = await getArticleOrganizerData(env, new URLSearchParams('tab=titles'));
    expect(titles.currentPredictions.map((r) => r.seriesId).sort()).toEqual([seriesIds[0], seriesIds[3]].sort());
  });

  it('returns pending when records claim conflicting years for the same epoch', async () => {
    const db = env.DB;
    await db.prepare("UPDATE article_organizer_records SET issue_year=2026,issue_key='2026-20',issue_epoch=30 WHERE series_id=?").bind(seriesIds[5]).run();
    await db.prepare("UPDATE article_organizer_evidence_snapshots SET issue_year=2026,issue_key='2026-20',issue_epoch=30 WHERE record_id IN (SELECT id FROM article_organizer_records WHERE series_id=?)").bind(seriesIds[5]).run();
    await db.prepare("UPDATE articles SET title='2026年第20期' WHERE id=(SELECT article_id FROM article_organizer_records WHERE series_id=?)").bind(seriesIds[5]).run();
    invalidateOrganizerReadCache(db);
    try {
      const result = await getArticleOrganizerData(env, new URLSearchParams('tab=frequency'));
      expect(result.frequencyIssue).toBeUndefined();
      expect(result.frequency).toEqual([]);
      expect(result.currentPredictions).toEqual([]);
    } finally {
      await db.prepare("UPDATE article_organizer_records SET issue_year=2027,issue_key='2027-20',issue_epoch=29 WHERE series_id=?").bind(seriesIds[5]).run();
      await db.prepare("UPDATE article_organizer_evidence_snapshots SET issue_year=2027,issue_key='2027-20',issue_epoch=29 WHERE record_id IN (SELECT id FROM article_organizer_records WHERE series_id=?)").bind(seriesIds[5]).run();
      await db.prepare("UPDATE articles SET title='2027年第20期' WHERE id=(SELECT article_id FROM article_organizer_records WHERE series_id=?)").bind(seriesIds[5]).run();
      invalidateOrganizerReadCache(db);
    }
  });
});

it.runIf(process.env.ORGANIZER_YEAR_LOCAL_BACKUP === '1')('keeps the 95 eligible series in the pinned 362 export', async () => {
  const bytes = await readFile(new URL('../../temp/preview-d1-before-362-deploy.sql', import.meta.url));
  expect(createHash('sha256').update(bytes).digest('hex').toUpperCase()).toBe('9C625F2E5B739AA40F41C2E0FE9D1387DEA3AAFA73323D90D5ABF553297F9E0A');
  const sqlite = new DatabaseSync(':memory:');
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline replay')));
  try {
    sqlite.exec('PRAGMA foreign_keys=OFF');
    sqlite.exec(bytes.toString('utf8'));
    class Statement {
      constructor(readonly sql: string, readonly params: SQLInputValue[] = []) {}
      bind(...params: SQLInputValue[]) { return new Statement(this.sql, params); }
      async all() { return { success: true, results: sqlite.prepare(this.sql).all(...this.params), meta: { changes: 0 } }; }
      async first() { return sqlite.prepare(this.sql).get(...this.params) ?? null; }
    }
    const DB = { prepare: (sql: string) => new Statement(sql) } as unknown as D1Database;
    const expected = sqlite.prepare(`SELECT DISTINCT r.series_id AS id FROM article_organizer_records r
      JOIN article_organizer_series s ON s.id=r.series_id WHERE r.issue_no=362 AND r.mark='prediction'
      AND s.window_span=10 AND s.real_count=10 AND s.is_ready=1 ORDER BY r.series_id`).all().map((r) => Number(r.id));
    expect(expected).toHaveLength(95);
    const result = await getArticleOrganizerData({ DB }, new URLSearchParams('tab=frequency'));
    expect(result.frequencyIssue).toBe(362);
    expect([...new Set(result.frequency.map((r) => Number(r.seriesId)))].sort((a, b) => a - b)).toEqual(expected);
    expect(result.currentPredictions.map((r) => Number(r.seriesId)).sort((a, b) => a - b)).toEqual(expected);
  } finally { vi.unstubAllGlobals(); sqlite.close(); }
}, 60_000);

it.runIf(!!process.env.ORGANIZER_BENCH_SQLITE)('keeps the proven 362 frequency and prediction series aligned in the read-only backup', async () => {
  const sqlite = new DatabaseSync(process.env.ORGANIZER_BENCH_SQLITE!, { readOnly: true });
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline replay')));
  try {
    class Statement {
      constructor(readonly sql: string, readonly params: SQLInputValue[] = []) {}
      bind(...params: SQLInputValue[]) { return new Statement(this.sql, params); }
      async all() { return { results: sqlite.prepare(this.sql).all(...this.params) }; }
      async first() { return sqlite.prepare(this.sql).get(...this.params) ?? null; }
    }
    const DB = { prepare: (sql: string) => new Statement(sql) } as unknown as D1Database;
    const result = await getArticleOrganizerData({ DB }, new URLSearchParams('tab=frequency'));
    const frequencyIds = [...new Set(result.frequency.map(row => Number(row.seriesId)))].sort((a, b) => a - b);
    const predictionIds = result.currentPredictions.map(row => Number(row.seriesId)).sort((a, b) => a - b);
    expect(result.frequencyIssue).toBe(362);
    expect(frequencyIds).toHaveLength(95);
    expect(predictionIds).toEqual(frequencyIds);
  } finally { vi.unstubAllGlobals(); sqlite.close(); }
}, 60_000);
