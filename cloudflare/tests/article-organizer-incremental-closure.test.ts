import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getPlatformProxy, unstable_splitSqlQuery, type PlatformProxy } from 'wrangler';
import { nowIso, type Env } from '../src/domain';
import { organizeArticles } from '../src/article-organizer';

/**
 * A small isolated-D1 contract for the incremental organizer.
 *
 * This intentionally exercises the persisted path rather than only the pure
 * parser: one run must materialize the same issue once, a no-op run must not
 * rewrite it, historical blocks must advance the counters one issue at a time,
 * and a trusted issue rollover must retain the stable series while moving the
 * ten-issue window forward.
 */
describe('article organizer incremental closure', () => {
  let platform: PlatformProxy<Env> | undefined;
  let env: Env;
  let sourceId: number;
  let columnId: number;
  let supplementArticleId: number;
  const authority = 'https://macaumarksix.com/api/macaujc2.com';

  beforeAll(async () => {
    platform = await getPlatformProxy<Env>({
      configPath: fileURLToPath(new URL('../wrangler.admin-local.toml', import.meta.url)),
      persist: false,
      remoteBindings: false,
    });
    env = { ...platform.env, CURRENT_ISSUE_API_URL: undefined };
    const migrations = new URL('../migrations/', import.meta.url);
    const files = (await readdir(migrations)).filter((name) => name.endsWith('.sql')).sort();
    for (const file of files) {
      const sql = await readFile(new URL(file, migrations), 'utf8');
      await env.DB.batch(unstable_splitSqlQuery(sql).map((query) => env.DB.prepare(query)));
    }
    const now = nowIso();
    sourceId = Number((await env.DB.prepare(`INSERT INTO sources(source_key,name,base_url,lottery_id,license_status,access_status,is_enabled,created_at,updated_at)
      VALUES('incremental-closure','增量闭环隔离来源','https://incremental-closure.test','new_macau_mark_six','approved','allowed',1,?,?) RETURNING id`)
      .bind(now, now).first<{ id: number }>())?.id);
    columnId = Number((await env.DB.prepare(`INSERT INTO source_columns(source_id,column_key,name,list_url,rules_json,schedule_json,is_enabled,created_at,updated_at)
      VALUES(?,?,?,?,?,?,1,?,?) RETURNING id`).bind(sourceId, 'incremental-closure-column', '增量闭环隔离栏目',
      'https://incremental-closure.test/list', '{}', '{}', now, now).first<{ id: number }>())?.id);
    await env.DB.prepare(`INSERT INTO archives(archive_date,lottery_id,updated_at) VALUES('2026-12-22','new_macau_mark_six',?)`).bind(now).run();
    await setCurrentIssue(356, 1, 355, '2026-12-22T13:30:00.000Z');

    const duplicateBody = [
      '356期：同一期重复系列',
      '356期 同一期重复系列号码：【03】开 ??',
      '355期 同一期重复系列号码：【04】开 04 准',
    ].join('\n');
    await insertArticle('same-issue-a', 356, '356期：同一期重复系列', duplicateBody);
    await insertArticle('same-issue-b', 356, '356期：同一期重复系列', duplicateBody);

    supplementArticleId = await insertArticle('补期系列-current', 356, '356期：补期系列', supplementBody([355, 354, 353, 352, 351, 350, 349]));
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline fixture')));
  }, 30_000);

  afterAll(async () => {
    vi.unstubAllGlobals();
    await platform?.dispose();
  });

  async function setCurrentIssue(issueNo: number, issueEpoch: number, latestDrawIssue: number, openTime: string): Promise<void> {
    const now = nowIso();
    await env.DB.prepare(`INSERT INTO collection_issue_state(lottery_id,issue_no,issue_epoch,latest_draw_issue,open_time,effective_at,observed_at,source,source_payload_hash,status,updated_at)
      VALUES('new_macau_mark_six',?,?,?,?,?,?,?,?,'confirmed',?)
      ON CONFLICT(lottery_id) DO UPDATE SET issue_no=excluded.issue_no,issue_epoch=excluded.issue_epoch,
        latest_draw_issue=excluded.latest_draw_issue,open_time=excluded.open_time,effective_at=excluded.effective_at,
        observed_at=excluded.observed_at,source=excluded.source,source_payload_hash=excluded.source_payload_hash,
        status=excluded.status,updated_at=excluded.updated_at`).bind(issueNo, issueEpoch, latestDrawIssue, openTime,
      now, now, authority, `closure-${issueEpoch}`, now).run();
  }

  async function insertArticle(sourceArticleId: string, issueNo: number, title: string, bodyText: string): Promise<number> {
    const now = nowIso();
    const row = await env.DB.prepare(`INSERT INTO articles(lottery_id,source_id,source_column_id,archive_date,issue_no,source_article_id,
      title,body_html,body_text,source_url,collected_at,updated_at,content_hash,review_status,is_prediction,is_deleted)
      VALUES('new_macau_mark_six',?,?, '2026-12-22',?,?,?,?,?,?,?,?,?,'approved',1,0) RETURNING id`)
      .bind(sourceId, columnId, issueNo, sourceArticleId, title, `<p>${bodyText.replaceAll('\n', '</p><p>')}</p>`, bodyText,
        `https://incremental-closure.test/${sourceArticleId}`, now, now, `hash-${sourceArticleId}-${bodyText.length}`).first<{ id: number }>();
    return Number(row?.id);
  }

  async function updateArticle(id: number, bodyText: string): Promise<void> {
    const now = nowIso();
    await env.DB.prepare('UPDATE articles SET body_text=?,body_html=?,content_hash=?,updated_at=? WHERE id=?')
      .bind(bodyText, `<p>${bodyText.replaceAll('\n', '</p><p>')}</p>`, `hash-updated-${bodyText.length}-${now}`, now, id).run();
  }

  async function runOrganizer() {
    const result = await organizeArticles(env, 'manual');
    expect(result.completed, result.error).toBe(true);
    return result;
  }

  function supplementBody(historyIssues: number[]): string {
    return [
      '356期：补期系列',
      '356期 补期系列号码：【03】开 ??',
      ...historyIssues.map((issue) => `${issue}期 补期系列号码：【${String((issue % 9) + 1).padStart(2, '0')}】开 ${String((issue % 9) + 1).padStart(2, '0')} 准`),
    ].join('\n');
  }

  it('deduplicates same-issue input, skips no-change runs, counts backfills, and rolls the window', async () => {
    const initial = await runOrganizer();
    expect(initial.changeSummary).toMatchObject({ newSeries: 2, newCurrentRecords: 2, newHistoricalRecords: 8 });

    const duplicateSeries = await env.DB.prepare("SELECT id FROM article_organizer_series WHERE normalized_title LIKE '%同一期重复系列%' LIMIT 1")
      .first<{ id: number }>();
    const supplementSeries = await env.DB.prepare("SELECT id FROM article_organizer_series WHERE normalized_title LIKE '%补期系列%' LIMIT 1")
      .first<{ id: number }>();
    expect(duplicateSeries?.id).toBeGreaterThan(0);
    expect(supplementSeries?.id).toBeGreaterThan(0);

    const duplicateCurrent = await env.DB.prepare(`SELECT COUNT(*) AS count FROM article_organizer_records
      WHERE series_id=? AND issue_no=356`).bind(duplicateSeries!.id).first<{ count: number }>();
    expect(Number(duplicateCurrent?.count ?? 0)).toBe(1);
    const duplicateRecord = await env.DB.prepare(`SELECT id FROM article_organizer_records WHERE series_id=? AND issue_no=356`)
      .bind(duplicateSeries!.id).first<{ id: number }>();
    const duplicateEvidence = await env.DB.prepare(`SELECT COUNT(DISTINCT article_id) AS count FROM article_organizer_evidence
      WHERE record_id=?`).bind(duplicateRecord!.id).first<{ count: number }>();
    expect(Number(duplicateEvidence?.count ?? 0)).toBe(2);

    await env.DB.prepare('CREATE TABLE frequency_write_probe(action TEXT,series_id INTEGER,number INTEGER)').run();
    for (const event of ['INSERT', 'UPDATE', 'DELETE'] as const) {
      const reference = event === 'DELETE' ? 'OLD' : 'NEW';
      await env.DB.prepare(`CREATE TRIGGER closure_frequency_probe_${event} AFTER ${event} ON article_organizer_frequency
        BEGIN INSERT INTO frequency_write_probe VALUES('${event}',${reference}.series_id,${reference}.number); END`).run();
    }
    const frequencyBefore = await env.DB.prepare('SELECT number,count FROM article_organizer_frequency WHERE series_id=? ORDER BY number')
      .bind(supplementSeries!.id).all<{ number: number; count: number }>();

    const beforeNoChange = await env.DB.prepare('SELECT id,updated_at AS updatedAt FROM article_organizer_series ORDER BY id')
      .all<{ id: number; updatedAt: string }>();
    const noChange = await runOrganizer();
    expect(noChange.changeSummary).toMatchObject({ newSeries: 0, updatedSeries: 0, newHistoricalRecords: 0, newCurrentRecords: 0, evictedRecords: 0, skippedSeries: 2 });
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM frequency_write_probe').first<{ count: number }>()).toMatchObject({ count: 0 });
    const afterNoChange = await env.DB.prepare('SELECT id,updated_at AS updatedAt FROM article_organizer_series ORDER BY id')
      .all<{ id: number; updatedAt: string }>();
    expect(afterNoChange.results).toEqual(beforeNoChange.results);

    await updateArticle(supplementArticleId, supplementBody([355, 354, 353, 352, 351, 350, 349, 348]));
    const firstBackfill = await runOrganizer();
    expect(firstBackfill.changeSummary).toMatchObject({ updatedSeries: 1, skippedSeries: 0, newHistoricalRecords: 1, newCurrentRecords: 0, becameComplete: 0 });
    expect(Number(firstBackfill.changeSummary?.stillIncomplete ?? 0)).toBeGreaterThan(0);
    expect((await env.DB.prepare('SELECT number,count FROM article_organizer_frequency WHERE series_id=? ORDER BY number')
      .bind(supplementSeries!.id).all<{ number: number; count: number }>()).results).toEqual(frequencyBefore.results);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM frequency_write_probe').first<{ count: number }>()).toMatchObject({ count: 0 });
    const firstRows = await env.DB.prepare('SELECT issue_no AS issueNo,issue_key AS issueKey,mark FROM article_organizer_records WHERE series_id=? ORDER BY issue_no').bind(supplementSeries!.id).all<{ issueNo: number; issueKey: string; mark: string }>();
    expect({ count: firstRows.results?.length ?? 0 })
      .toMatchObject({ count: 9 });

    await updateArticle(supplementArticleId, supplementBody([355, 354, 353, 352, 351, 350, 349, 348, 347]));
    const secondBackfill = await runOrganizer();
    expect(secondBackfill.changeSummary).toMatchObject({ updatedSeries: 1, skippedSeries: 0, newHistoricalRecords: 1, newCurrentRecords: 0, becameComplete: 1 });
    expect((await env.DB.prepare('SELECT number,count FROM article_organizer_frequency WHERE series_id=? ORDER BY number')
      .bind(supplementSeries!.id).all<{ number: number; count: number }>()).results).toEqual(frequencyBefore.results);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM frequency_write_probe').first<{ count: number }>()).toMatchObject({ count: 0 });
    expect(await env.DB.prepare('SELECT id,updated_at AS updatedAt FROM article_organizer_series WHERE id=?')
      .bind(duplicateSeries!.id).first<{ id: number; updatedAt: string }>()).toEqual(beforeNoChange.results?.find((row) => row.id === duplicateSeries!.id));
    expect(await env.DB.prepare('SELECT real_count AS realCount,window_span AS windowSpan,is_ready AS ready FROM article_organizer_series WHERE id=?')
      .bind(supplementSeries!.id).first<{ realCount: number; windowSpan: number; ready: number }>()).toMatchObject({ realCount: 10, windowSpan: 10, ready: 1 });

    const stableSeriesId = supplementSeries!.id;
    await setCurrentIssue(357, 2, 356, '2026-12-23T13:30:00.000Z');
    await insertArticle('补期系列-next', 357, '357期：补期系列', '357期：补期系列\n357期 补期系列号码：【04】开 ??');
    const rollover = await runOrganizer();
    expect(rollover.currentIssue).toBe(357);
    expect(rollover.changeSummary).toMatchObject({ newCurrentRecords: 1 });
    const rolled = await env.DB.prepare(`SELECT id,window_span AS windowSpan,real_count AS realCount,last_issue AS lastIssue
      FROM article_organizer_series WHERE id=?`).bind(stableSeriesId).first<{ id: number; windowSpan: number; realCount: number; lastIssue: number }>();
    expect(rolled).toMatchObject({ id: stableSeriesId, windowSpan: 10, realCount: 10, lastIssue: 357 });
    expect(await env.DB.prepare('SELECT mark FROM article_organizer_records WHERE series_id=? AND issue_no=357').bind(stableSeriesId).first<{ mark: string }>())
      .toMatchObject({ mark: 'prediction' });
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM article_organizer_records WHERE series_id=? AND issue_no=356').bind(stableSeriesId).first<{ count: number }>())
      .toMatchObject({ count: 1 });
    const duplicateKeys = await env.DB.prepare(`SELECT COUNT(*) AS count FROM (
      SELECT series_id,issue_key FROM article_organizer_records GROUP BY series_id,issue_key HAVING COUNT(*) > 1
    )`).first<{ count: number }>();
    expect(Number(duplicateKeys?.count ?? 0)).toBe(0);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM frequency_write_probe').first<{ count: number }>()).toMatchObject({ count: 3 });
    for (const event of ['INSERT', 'UPDATE', 'DELETE']) await env.DB.prepare(`DROP TRIGGER closure_frequency_probe_${event}`).run();
    await env.DB.prepare('DROP TABLE frequency_write_probe').run();
  }, 60_000);
});
