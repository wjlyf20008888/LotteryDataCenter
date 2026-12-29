import { readdir, readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getPlatformProxy, unstable_splitSqlQuery, type PlatformProxy } from 'wrangler';
import { getArticleOrganizerData, organizeArticleRecords, organizeArticles, type OrganizerArticle } from '../src/article-organizer';
import { nowIso, type Env } from '../src/domain';
import { ORGANIZER_RULE_GATE_ID, prepareOrganizerRuleImpactGateInitialization } from '../src/organizer-rule-impact';

const article = (id: number, issueNo: number, label: string, pick: string): OrganizerArticle => ({
  id, sourceId: 1, columnId: 1, columnName: '资料', title: '同题资料', issueNo,
  bodyText: `${issueNo}期：${label}【${pick}】开 ??`, contentHash: `hash-${id}`,
});

describe('structural play conflicts', () => {
  it.each([
    ['一肖', '马', '二肖', '牛鼠'],
    ['二中二', '01,02', '三中三', '03,04,05'],
  ])('quarantines %s and %s structural variants under one title', (a, pickA, b, pickB) => {
    const rows = organizeArticleRecords([article(1, 356, a, pickA), article(2, 357, b, pickB)], 357);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ recognitionStatus: 'conflict', ready: false });
    expect(rows[0].frequency.every((entry) => entry.count === 0)).toBe(true);
    expect(rows[0].records.every((record) => record.mark === 'conflict' && !record.numbers.length)).toBe(true);
  });

  it('keeps the same structure together when the selected zodiacs change', () => {
    const rows = organizeArticleRecords([article(1, 356, '一肖', '马'), article(2, 357, '一肖', '牛')], 357);
    expect(rows).toHaveLength(1);
    expect(rows[0].reason).not.toContain('不同结构');
  });
});

describe('persisted structural conflict', () => {
  let platform: PlatformProxy<Env> | undefined;
  let env: Env;
  beforeAll(async () => {
    platform = await getPlatformProxy<Env>({ configPath: 'wrangler.admin-local.toml', persist: false, remoteBindings: false });
    env = { ...platform.env, CURRENT_ISSUE_API_URL: 'http://127.0.0.1:1/unavailable' };
    const dir = new URL('../migrations/', import.meta.url);
    for (const file of (await readdir(dir)).filter((name) => name.endsWith('.sql')).sort()) {
      await env.DB.batch(unstable_splitSqlQuery(await readFile(new URL(file, dir), 'utf8')).map((sql) => env.DB.prepare(sql)));
    }
    // Establish the empty baseline before any organizer run writes audit rows.
    await prepareOrganizerRuleImpactGateInitialization(env.DB).run();
    const now = nowIso();
    const source = await env.DB.prepare(`INSERT INTO sources(source_key,name,base_url,lottery_id,license_status,access_status,is_enabled,created_at,updated_at)
      VALUES('structure-test','测试','https://structure.test','new_macau_mark_six','approved','allowed',1,?,?) RETURNING id`).bind(now, now).first<{ id: number }>();
    const column = await env.DB.prepare(`INSERT INTO source_columns(source_id,column_key,name,list_url,rules_json,schedule_json,is_enabled,created_at,updated_at)
      VALUES(?,'structure','资料','https://structure.test/list','{}','{}',1,?,?) RETURNING id`).bind(source!.id, now, now).first<{ id: number }>();
    await env.DB.prepare(`INSERT INTO collection_issue_state(lottery_id,issue_no,issue_epoch,latest_draw_issue,open_time,effective_at,observed_at,source,source_payload_hash,status,updated_at)
      VALUES('new_macau_mark_six',357,1,356,?,?,?,'test','hash','confirmed',?)`).bind(now, now, now, now).run();
    await env.DB.prepare(`INSERT INTO archives(archive_date,lottery_id,updated_at) VALUES('2026-12-22','new_macau_mark_six',?)`).bind(now).run();
    await env.DB.prepare(`INSERT INTO articles(lottery_id,source_id,source_column_id,archive_date,issue_no,source_article_id,title,body_html,body_text,source_url,collected_at,updated_at,content_hash,review_status,is_prediction,is_deleted)
      VALUES('new_macau_mark_six',?,?,'2026-12-22',357,'one','同题资料','',?,'https://structure.test/one',?,?,'one','approved',1,0)`)
      .bind(source!.id, column!.id, '357期：一肖【马】开 ??', now, now).run();
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline fixture')));
  }, 30_000);
  afterAll(async () => { vi.unstubAllGlobals(); await platform?.dispose(); });
  it('preserves IDs and snapshots while excluding a changed structure', async () => {
    expect((await organizeArticles(env)).completed).toBe(true);
    const series = await env.DB.prepare('SELECT id,series_key FROM article_organizer_series LIMIT 1').first<{ id: number; series_key: string }>();
    expect(series).not.toBeNull();
    const records = await env.DB.prepare('SELECT * FROM article_organizer_records WHERE series_id=? ORDER BY id').bind(series!.id).all();
    const snapshots = await env.DB.prepare('SELECT * FROM article_organizer_evidence_snapshots ORDER BY id').all();
    expect(snapshots.results!.length).toBeGreaterThan(0);
    await env.DB.prepare(`UPDATE articles SET body_text='357期：二肖【牛鼠】开 ??',content_hash='two',updated_at=? WHERE source_article_id='one'`).bind(nowIso()).run();
    const result = await organizeArticles(env);
    expect(result, result.error).toMatchObject({ completed: true });
    expect(await env.DB.prepare('SELECT id,series_key,recognition_status,is_ready FROM article_organizer_series WHERE id=?').bind(series!.id).first())
      .toMatchObject({ id: series!.id, series_key: series!.series_key, recognition_status: 'conflict', is_ready: 0 });
    expect((await env.DB.prepare('SELECT * FROM article_organizer_records WHERE series_id=? ORDER BY id').bind(series!.id).all()).results).toEqual(records.results);
    expect((await env.DB.prepare('SELECT * FROM article_organizer_evidence_snapshots ORDER BY id').all()).results).toEqual(snapshots.results);
    expect((await getArticleOrganizerData(env, new URLSearchParams('tab=frequency'))).currentFrequency?.entries).toEqual([]);
    await env.DB.prepare("UPDATE article_organizer_records SET verification_status='verified_hit' WHERE series_id=?").bind(series!.id).run();
    const titles = await getArticleOrganizerData(env, new URLSearchParams('tab=titles'));
    expect(titles.currentPredictions).toEqual([]);
    // Conflicting series have no trustworthy hit-rate denominator.
    expect(titles.series[0]).toMatchObject({ id: series!.id, hitCount: null, missCount: null });
    await env.DB.prepare("UPDATE audit_logs SET detail_json=json_set(detail_json,'$.baselineRequired',1) WHERE id=?")
      .bind(ORGANIZER_RULE_GATE_ID).run();
    expect((await getArticleOrganizerData(env, new URLSearchParams('tab=titles'))).series[0])
      .toMatchObject({ id: series!.id, hitCount: null, missCount: null });
  });
});
