import { readdir, readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getPlatformProxy, unstable_splitSqlQuery, type PlatformProxy } from 'wrangler';
import { nowIso, type Env } from '../src/domain';
import { deleteOrganizerSeries, organizeArticles } from '../src/article-organizer';

describe('article organizer incremental persistence', () => {
  let platform: PlatformProxy<Env> | undefined;
  let env: Env;
  let sourceId: number;
  let columnId: number;
  let firstArticleId: number;
  let secondArticleId: number;

  beforeAll(async () => {
    platform = await getPlatformProxy<Env>({ configPath: 'wrangler.admin-local.toml', persist: false, remoteBindings: false });
    env = { ...platform.env, CURRENT_ISSUE_API_URL: 'http://127.0.0.1:1/unavailable' };
    const migrations = new URL('../migrations/', import.meta.url);
    const files = (await readdir(migrations)).filter((name) => name.endsWith('.sql')).sort();
    for (const file of files) {
      const sql = await readFile(new URL(file, migrations), 'utf8');
      await env.DB.batch(unstable_splitSqlQuery(sql).map((query) => env.DB.prepare(query)));
    }
    const now = nowIso();
    const source = await env.DB.prepare(`INSERT INTO sources(source_key,name,base_url,lottery_id,license_status,access_status,is_enabled,created_at,updated_at)
      VALUES('incremental-test','增量测试来源','https://incremental.test','new_macau_mark_six','approved','allowed',1,?,?) RETURNING id`).bind(now, now).first<{ id: number }>();
    sourceId = Number(source?.id);
    const column = await env.DB.prepare(`INSERT INTO source_columns(source_id,column_key,name,list_url,rules_json,schedule_json,is_enabled,created_at,updated_at)
      VALUES(?,?,?,?,?,?,1,?,?) RETURNING id`).bind(sourceId, 'incremental-column', '增量测试栏目', 'https://incremental.test/list', '{}', '{}', now, now).first<{ id: number }>();
    columnId = Number(column?.id);
    await env.DB.prepare(`INSERT INTO collection_issue_state(lottery_id,issue_no,issue_epoch,latest_draw_issue,open_time,effective_at,observed_at,source,source_payload_hash,status,updated_at)
      VALUES('new_macau_mark_six',356,1,355,?,?,?,?,?,'confirmed',?)`).bind(now, now, now, 'test', 'hash', now).run();
    const archive = '2026-12-22';
    await env.DB.prepare(`INSERT INTO archives(archive_date,lottery_id,updated_at) VALUES(?,?,?)`).bind(archive, 'new_macau_mark_six', now).run();
    firstArticleId = await insertArticle('first', 356, '356期：增量系列', `356期：增量系列\n356期 增量系列：【3尾】开 ??\n355期 增量系列：【7尾】开 07 准`, now);
    secondArticleId = await insertArticle('second', 356, '356期：不受影响系列', `356期：不受影响系列\n356期 不受影响系列：【4尾】开 ??\n355期 不受影响系列：【8尾】开 08 准`, now);
    await insertArticle('first-history', 355, '355期：增量系列', `355期：增量系列\n355期 增量系列：【7尾】开 07 准\n354期 增量系列：【6尾】开 06 准`, now);
    await insertArticle('second-history', 355, '355期：不受影响系列', `355期：不受影响系列\n355期 不受影响系列：【8尾】开 08 准\n354期 不受影响系列：【9尾】开 09 准`, now);
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline fixture')));
  }, 30_000);

  afterAll(async () => {
    vi.unstubAllGlobals();
    await platform?.dispose();
  });

  async function insertArticle(sourceArticleId: string, issueNo: number, title: string, body: string, collectedAt: string): Promise<number> {
    const result = await env.DB.prepare(`INSERT INTO articles(lottery_id,source_id,archive_date,issue_no,source_article_id,title,body_html,body_text,source_url,collected_at,updated_at,content_hash,review_status,is_prediction,is_deleted,source_column_id)
      VALUES('new_macau_mark_six',?,?,?,?,?,?,?,?,?,?,?,'approved',1,0,?) RETURNING id`).bind(sourceId, '2026-12-22', issueNo, sourceArticleId, title, `<p>${body}</p>`, body, `https://incremental.test/${sourceArticleId}`, collectedAt, collectedAt, `hash-${sourceArticleId}`, columnId).first<{ id: number }>();
    return Number(result?.id);
  }

  it('replaces only the changed series and preserves an unaffected series', async () => {
    const first = await organizeArticles(env, 'manual');
    expect(first.completed).toBe(true);
    const before = await env.DB.prepare('SELECT series_key AS seriesKey,id,updated_at AS updatedAt FROM article_organizer_series ORDER BY id').all<{ seriesKey: string; id: number; updatedAt: string }>();
    expect(before.results).toHaveLength(2);
    const unaffected = before.results?.find((row) => row.seriesKey.includes('不受影响系列'));
    expect(unaffected).toBeTruthy();
    const noChange = await organizeArticles(env, 'manual');
    expect(noChange.completed).toBe(true);
    expect(noChange.seriesCount).toBe(2);
    const afterNoChange = await env.DB.prepare('SELECT id,updated_at AS updatedAt FROM article_organizer_series ORDER BY id').all<{ id: number; updatedAt: string }>();
    expect(afterNoChange.results?.map((row) => row.id)).toEqual(before.results?.map((row) => row.id));

    await new Promise((resolve) => setTimeout(resolve, 5));
    await env.DB.prepare('UPDATE articles SET body_text=?,body_html=?,content_hash=?,updated_at=? WHERE id=?')
      .bind('356期：增量系列\n356期 增量系列：【5尾】开 ??\n355期 增量系列：【7尾】开 07 准', '<p>updated</p>', 'hash-first-updated', nowIso(), firstArticleId).run();
    const second = await organizeArticles(env, 'manual');
    expect(second.completed).toBe(true);
    const after = await env.DB.prepare('SELECT series_key AS seriesKey,id,updated_at AS updatedAt FROM article_organizer_series ORDER BY id').all<{ seriesKey: string; id: number; updatedAt: string }>();
    const preserved = after.results?.find((row) => row.seriesKey.includes('不受影响系列'));
    expect(preserved?.id).toBe(unaffected?.id);
    expect(preserved?.updatedAt).toBe(unaffected?.updatedAt);
    const changed = after.results?.find((row) => row.seriesKey.includes('增量系列'));
    expect(changed?.id).toBe(before.results?.find((row) => row.seriesKey.includes('增量系列'))?.id);
    const frequency = await env.DB.prepare(`SELECT f.number,f.count FROM article_organizer_frequency f JOIN article_organizer_series s ON s.id=f.series_id WHERE s.series_key LIKE '%增量系列%' AND f.number IN (5,13,3,7) ORDER BY f.number`).all<{ number: number; count: number }>();
    // 5尾 belongs to the current prediction and must not inflate the
    // historical frequency table; 7尾 is the historical evidence.
    expect(frequency.results?.some((row) => Number(row.number) === 5)).toBe(false);
    expect(frequency.results?.some((row) => Number(row.number) === 7 && Number(row.count) > 0)).toBe(true);
    const current = await env.DB.prepare(`SELECT r.pick_text AS pickText,r.mark FROM article_organizer_records r JOIN article_organizer_series s ON s.id=r.series_id WHERE s.series_key LIKE '%增量系列%' AND r.issue_no=356`).first<{ pickText: string; mark: string }>();
    expect(current).toMatchObject({ pickText: '5尾', mark: 'prediction' });
  });

  it('keeps organizer history when the raw article is deleted', async () => {
    await env.DB.prepare('UPDATE articles SET is_deleted=1,updated_at=? WHERE id=?').bind(nowIso(), firstArticleId).run();
    const result = await organizeArticles(env, 'manual');
    expect(result.completed).toBe(true);
    const rows = await env.DB.prepare('SELECT series_key AS seriesKey FROM article_organizer_series').all<{ seriesKey: string }>();
    expect(rows.results?.some((row) => row.seriesKey.includes('增量系列'))).toBe(true);
    expect(rows.results?.some((row) => row.seriesKey.includes('不受影响系列'))).toBe(true);
    const snapshots = await env.DB.prepare('SELECT COUNT(*) AS count FROM article_organizer_evidence_snapshots').first<{ count: number }>();
    expect(Number(snapshots?.count ?? 0)).toBeGreaterThan(0);
    expect(secondArticleId).toBeGreaterThan(0);
  });

  it('restores the previous result when a persistence write fails', async () => {
    await env.DB.prepare(`CREATE TRIGGER organizer_failure_fixture BEFORE INSERT ON article_organizer_records
      WHEN NEW.pick_text='1尾' BEGIN SELECT RAISE(ABORT,'fixture_insert_failure'); END`).run();
    await env.DB.prepare('UPDATE articles SET body_text=?,body_html=?,content_hash=?,updated_at=?,is_deleted=0 WHERE id=?')
      .bind('356期：不受影响系列\n356期 不受影响系列：【1尾】开 ??\n355期 不受影响系列：【8尾】开 08 准', '<p>failure fixture</p>', 'hash-failure-fixture', nowIso(), secondArticleId).run();
    const failed = await organizeArticles(env, 'manual');
    expect(failed.completed).toBe(false);
    const preserved = await env.DB.prepare(`SELECT s.series_key AS seriesKey,r.pick_text AS pickText
      FROM article_organizer_series s JOIN article_organizer_records r ON r.series_id=s.id
      WHERE s.series_key LIKE '%不受影响系列%'`).all<{ seriesKey: string; pickText: string }>();
    expect(preserved.results?.length).toBeGreaterThan(0);
    expect(preserved.results?.some((row) => row.pickText === '1尾')).toBe(false);
    await env.DB.prepare('DROP TRIGGER organizer_failure_fixture').run();
  });

  it('allows a newly collected current article to reopen a tombstoned series', async () => {
    const series = await env.DB.prepare(`SELECT id,series_key AS seriesKey FROM article_organizer_series WHERE series_key LIKE '%不受影响系列%' LIMIT 1`).first<{ id: number; seriesKey: string }>();
    expect(series?.id).toBeGreaterThan(0);
    await deleteOrganizerSeries(env, [Number(series?.id)], 'test');
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM article_organizer_tombstones WHERE series_key=?').bind(series?.seriesKey).first<{ count: number }>()).toMatchObject({ count: 1 });

    await new Promise((resolve) => setTimeout(resolve, 5));
    const freshArticleId = await insertArticle('second-recollected', 356, '356期：不受影响系列', '356期：不受影响系列\n356期 不受影响系列：【2尾】开 ??\n355期 不受影响系列：【8尾】开 08 准', nowIso());
    const result = await organizeArticles(env, 'manual');
    expect(result.completed).toBe(true);
    const reopened = await env.DB.prepare(`SELECT id,current_article_id AS currentArticleId FROM article_organizer_series WHERE series_key LIKE '%不受影响系列%' LIMIT 1`).first<{ id: number; currentArticleId: number }>();
    expect(reopened?.id).toBeGreaterThan(0);
    expect(reopened?.currentArticleId).toBe(freshArticleId);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM article_organizer_tombstones WHERE series_key=?').bind(series?.seriesKey).first<{ count: number }>()).toMatchObject({ count: 0 });
  });
});
