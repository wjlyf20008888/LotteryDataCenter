import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { getPlatformProxy, unstable_splitSqlQuery } from 'wrangler';
import { nowIso, type Env } from '../src/domain';
import { organizeArticles, runAutomaticOrganizerIfDue, setOrganizerAutomaticSetting } from '../src/article-organizer';

it('queues eligible historical records atomically and runs once per enabled half-hour slot', async () => {
  const platform = await getPlatformProxy<Env>({
    configPath: fileURLToPath(new URL('../wrangler.admin-local.toml', import.meta.url)),
    persist: false, remoteBindings: false,
  });
  const env = { ...platform.env, CURRENT_ISSUE_API_URL: 'http://127.0.0.1:1/offline' };
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline fixture')));
  try {
    const dir = new URL('../migrations/', import.meta.url);
    for (const file of (await readdir(dir)).filter((name) => name.endsWith('.sql')).sort()) {
      await env.DB.batch(unstable_splitSqlQuery(await readFile(new URL(file, dir), 'utf8')).map((sql) => env.DB.prepare(sql)));
    }
    const now = nowIso();
    const source = await env.DB.prepare(`INSERT INTO sources(source_key,name,base_url,lottery_id,license_status,access_status,is_enabled,created_at,updated_at)
      VALUES('queue-test','测试','https://queue.test','new_macau_mark_six','approved','allowed',1,?,?) RETURNING id`)
      .bind(now, now).first<{ id: number }>();
    const column = await env.DB.prepare(`INSERT INTO source_columns(source_id,column_key,name,list_url,rules_json,schedule_json,is_enabled,created_at,updated_at)
      VALUES(?,'queue','资料','https://queue.test/list','{}','{}',1,?,?) RETURNING id`)
      .bind(source!.id, now, now).first<{ id: number }>();
    await env.DB.prepare(`INSERT INTO collection_issue_state(lottery_id,issue_no,issue_epoch,latest_draw_issue,open_time,effective_at,observed_at,source,source_payload_hash,status,updated_at)
      VALUES('new_macau_mark_six',356,1,355,?,?,?,'test','hash','confirmed',?)`).bind(now, now, now, now).run();
    await env.DB.prepare(`INSERT INTO archives(archive_date,lottery_id,updated_at) VALUES('2026-12-22','new_macau_mark_six',?)`).bind(now).run();
    const body = '356期：测试系列\n356期 尾数：【3尾】开 ??\n355期 尾数：【7尾】开 07 准\n354期 尾数：【8尾】开 08 准';
    const article = await env.DB.prepare(`INSERT INTO articles(lottery_id,source_id,source_column_id,archive_date,issue_no,source_article_id,title,body_html,body_text,source_url,collected_at,updated_at,content_hash,review_status,is_prediction,is_deleted)
      VALUES('new_macau_mark_six',?,?,'2026-12-22',356,'queue-article','356期：测试系列','',?,'https://queue.test/a',?,?,'hash','approved',1,0) RETURNING id`)
      .bind(source!.id, column!.id, body, now, now).first<{ id: number }>();
    expect(await runAutomaticOrganizerIfDue(env)).toBeUndefined();
    await setOrganizerAutomaticSetting(env, true, 'test');
    const automatic = await runAutomaticOrganizerIfDue(env);
    expect(automatic?.completed, automatic?.error).toBe(true);
    expect(await runAutomaticOrganizerIfDue(env)).toBeUndefined();
    const queue = await env.DB.prepare(`SELECT r.mark,r.verification_status,p.reason FROM draw_recheck_pending_records p
      JOIN article_organizer_records r ON r.id=p.record_id ORDER BY r.issue_no`).all();
    expect(queue.results).toHaveLength(2);
    expect(queue.results!.every((row) => row.mark === 'observed' && row.reason === 'organizer')).toBe(true);

    await env.DB.prepare('DELETE FROM draw_recheck_pending_records').run();
    const before = await env.DB.prepare('SELECT id,updated_at FROM article_organizer_series').all();
    await env.DB.prepare(`UPDATE articles SET body_text=?,content_hash='changed',updated_at=? WHERE id=?`)
      .bind(body.replace('3尾', '4尾'), nowIso(), article!.id).run();
    await env.DB.prepare(`CREATE TRIGGER queue_failure BEFORE INSERT ON draw_recheck_pending_records
      BEGIN SELECT RAISE(ABORT,'queue_failure'); END`).run();
    const failed = await organizeArticles(env);
    expect(failed.completed).toBe(false);
    expect((await env.DB.prepare('SELECT id,updated_at FROM article_organizer_series').all()).results).toEqual(before.results);
    await env.DB.prepare('DROP TRIGGER queue_failure').run();
    const retried = await organizeArticles(env);
    expect(retried.completed, retried.error).toBe(true);
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM draw_recheck_pending_records').first<{ n: number }>())?.n).toBe(2);
  } finally {
    vi.unstubAllGlobals();
    await platform.dispose();
  }
}, 60_000);
