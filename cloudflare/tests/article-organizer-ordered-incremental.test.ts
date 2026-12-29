import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getPlatformProxy, unstable_splitSqlQuery, type PlatformProxy } from 'wrangler';
import { deleteOrganizerSeries, getArticleOrganizerData, invalidateOrganizerReadCache, organizeArticles } from '../src/article-organizer';
import { nowIso, type Env } from '../src/domain';

describe('local ordered incremental organizer', () => {
  let platform: PlatformProxy<Env> | undefined;
  let env: Env;
  let sourceId: number;
  let columnId: number;
  const authority = 'https://macaumarksix.com/api/macaujc2.com';
  const state = async (no: number, epoch: number, openTime: string, latest: number) => {
    await env.DB.prepare(`UPDATE collection_issue_state SET issue_no=?,issue_epoch=?,open_time=?,latest_draw_issue=?,
      source=?,status='confirmed' WHERE lottery_id='new_macau_mark_six'`).bind(no, epoch, openTime, latest, authority).run();
  };
  const insert = async (year: number, no: number, suffix = '') => {
    const now = nowIso();
    const body = `${year}年第${no}期 平码尾数：【3尾】开 03 准`;
    return env.DB.prepare(`INSERT INTO articles(lottery_id,source_id,source_column_id,archive_date,issue_no,source_article_id,
      title,body_html,body_text,source_url,collected_at,updated_at,content_hash,review_status,is_prediction,is_deleted)
      VALUES('new_macau_mark_six',?,?,'2026-12-31',?,?,'跨年平码尾数','','','https://example.test',?,?,?,'approved',1,0) RETURNING id`)
      .bind(sourceId, columnId, no, `${year}-${no}${suffix}`, now, now, `hash-${year}-${no}${suffix}`)
      .first<{ id: number }>().then(async (row) => {
        await env.DB.prepare('UPDATE articles SET body_text=? WHERE id=?').bind(body, row!.id).run();
        const state = await env.DB.prepare(`SELECT issue_no AS no,issue_epoch AS epoch FROM collection_issue_state
          WHERE lottery_id='new_macau_mark_six'`).first<{ no: number; epoch: number }>();
        if (state?.no === no) {
          const task = await env.DB.prepare(`INSERT INTO collection_tasks(task_key,task_type,source_id,column_id,status,progress,payload_json,issue_epoch,created_at,updated_at)
            VALUES(?,'collect',?,?,'completed','completed',?,?,?,?) RETURNING id`)
            .bind(`task-${year}-${no}${suffix}`, sourceId, columnId, JSON.stringify({ currentIssue: no }), state.epoch, now, now).first<{ id: number }>();
          await env.DB.prepare(`INSERT INTO collector_ingest_ledger(ingest_idempotency_key,task_id,source_id,column_id,source_article_id,content_hash,status,created_at,updated_at)
            VALUES(?,?,?,?,?,?,'committed',?,?)`).bind(`ledger-${year}-${no}${suffix}`, task!.id, sourceId, columnId,
              `${year}-${no}${suffix}`, `hash-${year}-${no}${suffix}`, now, now).run();
        }
        return row!.id;
      });
  };
  const draw = async (year: number, no: number, date: string) => {
    const now = nowIso();
    await env.DB.prepare(`INSERT INTO issues(lottery_id,issue_year,issue_no,draw_date,numbers_json,source_ref,source_verified,status,created_at,updated_at)
      VALUES('new_macau_mark_six',?,?,?,'[1,2,3,4,5,6,7]','fixture',1,'confirmed',?,?)`)
      .bind(year, no, date, now, now).run();
  };
  const run = async (mode: 'manual' | 'reprocess' = 'manual') => {
    const result = await organizeArticles(env, mode);
    expect(result.completed, result.error).toBe(true);
  };
  beforeAll(async () => {
    platform = await getPlatformProxy<Env>({ configPath: fileURLToPath(new URL('../wrangler.admin-local.toml', import.meta.url)),
      persist: false, remoteBindings: false });
    env = { ...platform.env, CURRENT_ISSUE_API_URL: undefined };
    const directory = new URL('../migrations/', import.meta.url);
    for (const file of (await readdir(directory)).filter((f) => f.endsWith('.sql')).sort()) {
      await env.DB.batch(unstable_splitSqlQuery(await readFile(new URL(file, directory), 'utf8')).map((sql) => env.DB.prepare(sql)));
    }
    const now = nowIso();
    sourceId = Number((await env.DB.prepare(`INSERT INTO sources(source_key,name,base_url,lottery_id,license_status,access_status,is_enabled,created_at,updated_at)
      VALUES('ordered','测试','https://example.test','new_macau_mark_six','approved','allowed',1,?,?) RETURNING id`).bind(now, now).first<{ id: number }>())?.id);
    columnId = Number((await env.DB.prepare(`INSERT INTO source_columns(source_id,column_key,name,list_url,rules_json,schedule_json,is_enabled,created_at,updated_at)
      VALUES(?,'ordered','测试','https://example.test','{}','{}',1,?,?) RETURNING id`).bind(sourceId, now, now).first<{ id: number }>())?.id);
    await env.DB.prepare(`INSERT INTO collection_issue_state(lottery_id,issue_no,issue_epoch,latest_draw_issue,open_time,effective_at,observed_at,source,source_payload_hash,status,updated_at)
      VALUES('new_macau_mark_six',52,100,51,'2026-12-24 21:30:00',?,?,?,'hash','confirmed',?)`).bind(now, now, authority, now).run();
    await env.DB.prepare("INSERT INTO archives(archive_date,lottery_id,updated_at) VALUES('2026-12-31','new_macau_mark_six',?)").bind(now).run();
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline fixture')));
  }, 30_000);
  afterAll(async () => { vi.unstubAllGlobals(); await platform?.dispose(); });

  it('rolls, deduplicates, backfills and evicts slots while retaining history and tombstones', async () => {
    for (let n = 44; n <= 52; n++) if (n !== 49) await insert(2026, n);
    await run('reprocess');
    const series = await env.DB.prepare('SELECT id FROM article_organizer_series').first<{ id: number }>();
    expect(series).toBeTruthy();
    const oldest = await env.DB.prepare("SELECT id FROM article_organizer_records WHERE issue_key='2026-44'").first<{ id: number }>();
    const snapshots = () => env.DB.prepare('SELECT count(*) n FROM article_organizer_evidence_snapshots WHERE record_id=?').bind(oldest!.id).first<{ n: number }>();
    expect(Number((await snapshots())?.n)).toBeGreaterThan(0);
    await draw(2026, 52, '2026-12-27');
    await draw(2027, 1, '2027-01-02');
    await state(1, 101, '2027-01-02 21:30:00', 1);
    await insert(2027, 1);
    await run();
    const record = (key: string) => env.DB.prepare('SELECT id,mark FROM article_organizer_records WHERE series_id=? AND issue_key=?').bind(series!.id, key).first<{ id: number; mark: string }>();
    expect(await record('2026-49')).toMatchObject({ mark: 'missing' });
    expect(await record('2027-1')).toMatchObject({ mark: 'prediction' });
    expect((await env.DB.prepare('SELECT window_span AS n FROM article_organizer_series WHERE id=?').bind(series!.id).first<{ n: number }>())?.n).toBe(10);
    await insert(2026, 49);
    await insert(2026, 49, '-duplicate');
    await run();
    expect(await record('2026-49')).toMatchObject({ mark: 'observed' });
    await draw(2027, 2, '2027-01-04');
    await state(2, 102, '2027-01-04 21:30:00', 2);
    await insert(2027, 2);
    await run();
    expect(await record('2026-44')).toMatchObject({ id: oldest!.id });
    expect(Number((await snapshots())?.n)).toBeGreaterThan(0);
    expect((await env.DB.prepare('SELECT id,window_span AS n FROM article_organizer_series').first<{ id: number; n: number }>())).toMatchObject({ id: series!.id, n: 10 });
    // Model an active closure whose old key still arrives from the source.
    const originalKey = (await env.DB.prepare('SELECT series_key AS k FROM article_organizer_series WHERE id=?').bind(series!.id).first<{ k: string }>())!.k;
    const targetKey = originalKey.replace('|尾数|', '|平尾|');
    expect(targetKey).not.toBe(originalKey);
    await env.DB.prepare('UPDATE article_organizer_series SET series_key=? WHERE id=?').bind(targetKey, series!.id).run();
    const duplicate = await env.DB.prepare(`INSERT INTO article_organizer_series(source_id,column_id,series_key,raw_title,normalized_title,
      gameplay,sub_play,direction,recognition_status,reason,current_article_id,first_issue,last_issue,window_span,real_count,gap_count,
      is_ready,frequency_json,raw_article_deleted,updated_at)
      SELECT source_id,column_id,?,raw_title,normalized_title,gameplay,sub_play,direction,recognition_status,reason,current_article_id,
      first_issue,last_issue,window_span,real_count,gap_count,is_ready,frequency_json,raw_article_deleted,updated_at
      FROM article_organizer_series WHERE id=? RETURNING id`).bind(originalKey, series!.id).first<{ id: number }>();
    const savedSeries = (await env.DB.prepare('SELECT * FROM article_organizer_series WHERE id IN (?,?) ORDER BY id')
      .bind(series!.id, duplicate!.id).all()).results ?? [];
    const post = JSON.stringify({ series: savedSeries, records: [], evidence: [], snapshots: [], frequency: [], checks: [] });
    await env.DB.prepare(`INSERT INTO article_organizer_closure_operations(operation_id,plan_hash,target_id,duplicate_id,state,backup_json,post_json,created_at)
      VALUES('fixture-closure','fixture-closure',?,?,'active','{}',?,?)`).bind(series!.id, duplicate!.id, post, nowIso()).run();
    invalidateOrganizerReadCache(env.DB);
    const overview = await getArticleOrganizerData(env, new URLSearchParams('tab=overview'));
    const titles = await getArticleOrganizerData(env, new URLSearchParams('tab=titles'));
    expect(titles.series.map((r) => r.id)).toEqual([series!.id]);
    expect(overview.scopeStats.seriesCount).toBe(1);
    const hidden = await getArticleOrganizerData(env, new URLSearchParams(`tab=history&seriesId=${duplicate!.id}`));
    expect(hidden.records).toEqual([]);
    // A target edit blocks rollback, but leaves the proven alias durable.
    await env.DB.prepare("UPDATE article_organizer_series SET raw_title=raw_title || '更新' WHERE id=?").bind(series!.id).run();
    expect((await env.DB.prepare("SELECT state FROM article_organizer_closure_operations WHERE operation_id='fixture-closure'").first<{ state: string }>())?.state).toBe('stale');
    expect((await getArticleOrganizerData(env, new URLSearchParams('tab=overview'))).scopeStats.seriesCount).toBe(1);
    await run('reprocess');
    expect((await env.DB.prepare('SELECT count(*) n FROM article_organizer_series').first<{ n: number }>())?.n).toBe(2);
    expect((await env.DB.prepare('SELECT series_key AS k FROM article_organizer_series WHERE id=?').bind(series!.id).first<{ k: string }>())?.k).toBe(targetKey);
    // A changed duplicate contains new data and must be exposed for review.
    await env.DB.prepare("UPDATE article_organizer_series SET raw_title=raw_title || '新资料' WHERE id=?").bind(duplicate!.id).run();
    invalidateOrganizerReadCache(env.DB);
    const stale = await getArticleOrganizerData(env, new URLSearchParams('tab=overview'));
    expect(stale.scopeStats.seriesCount).toBe(2);
    await env.DB.prepare("DELETE FROM article_organizer_closure_operations WHERE operation_id='fixture-closure'").run();
    await env.DB.prepare('DELETE FROM article_organizer_series WHERE id=?').bind(duplicate!.id).run();
    await env.DB.prepare('UPDATE article_organizer_series SET series_key=? WHERE id=?').bind(originalKey, series!.id).run();
    expect(await deleteOrganizerSeries(env, [series!.id], 'fixture')).toBeGreaterThanOrEqual(1);
    await run('reprocess');
    expect((await env.DB.prepare('SELECT count(*) n FROM article_organizer_series').first<{ n: number }>())?.n).toBe(0);
    expect((await env.DB.prepare('SELECT count(*) n FROM article_organizer_tombstones').first<{ n: number }>())?.n).toBe(1);
  }, 60_000);
});
