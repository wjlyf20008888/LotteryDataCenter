import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { getPlatformProxy, unstable_splitSqlQuery, type PlatformProxy } from 'wrangler';
import { nowIso, type Env } from '../src/domain';
import { compareOrganizerRunIdentities, organizeArticles, type OrganizerRunIssueIdentity } from '../src/article-organizer';

const identity = (issueNo: number, issueEpoch: number, openTime: string): OrganizerRunIssueIdentity => ({ issueNo, issueEpoch, openTime });
const last = identity(52, 100, '2026-12-27 21:30:00');
const first = identity(1, 101, '2027-01-02 21:30:00');

describe('organizer control identity transitions', () => {
  it('orders by confirmed epoch and source time across the year boundary', () => {
    expect(compareOrganizerRunIdentities(last, first)).toBe('forward');
    expect(compareOrganizerRunIdentities(first, last)).toBe('regressed');
    expect(compareOrganizerRunIdentities(first, first)).toBe('same');
    expect(compareOrganizerRunIdentities(first, identity(2, 102, first.openTime))).toBe('forward');
    expect(compareOrganizerRunIdentities(last, identity(1, 101, '2026-12-31 22:00:00'))).toBe('regressed');
    expect(compareOrganizerRunIdentities(last, identity(52, 101, '2027-01-02 21:30:00'))).toBe('forward');
    expect(compareOrganizerRunIdentities(last, identity(53, 100, last.openTime))).toBe('unproven');
    expect(compareOrganizerRunIdentities(last, identity(1, 101, 'invalid'))).toBe('unproven');
  });
});

describe('local organizer year rollover', () => {
  let platform: PlatformProxy<Env> | undefined;
  let env: Env;
  let sourceId: number;
  let columnId: number;
  const setState = async (value: OrganizerRunIssueIdentity) => {
    await env.DB.prepare("UPDATE collection_issue_state SET issue_no=?,issue_epoch=?,latest_draw_issue=?,open_time=?,effective_at=?,status='confirmed' WHERE lottery_id='new_macau_mark_six'")
      .bind(value.issueNo, value.issueEpoch, value.issueNo - 1, value.openTime, nowIso()).run();
  };
  const insertArticle = async (value: OrganizerRunIssueIdentity, year: number) => {
    const now = nowIso();
    await env.DB.prepare(`INSERT INTO articles(lottery_id,source_id,source_column_id,archive_date,issue_no,source_article_id,title,body_html,body_text,source_url,collected_at,updated_at,content_hash,review_status,is_prediction,is_deleted)
      VALUES('new_macau_mark_six',?,?,'2026-12-31',?,?,?,'',?,'https://example.test',?,?,?,'approved',1,0)`)
      .bind(sourceId, columnId, value.issueNo, 'article-' + value.issueEpoch, year + '年第' + value.issueNo + '期：年切尾数',
        year + '年第' + value.issueNo + '期 年切尾数：【3尾】开 ??', now, now, 'hash-' + value.issueEpoch).run();
  };
  beforeAll(async () => {
    platform = await getPlatformProxy<Env>({ configPath: fileURLToPath(new URL('../wrangler.admin-local.toml', import.meta.url)), persist: false, remoteBindings: false });
    env = { ...platform.env, CURRENT_ISSUE_API_URL: undefined };
    const directory = new URL('../migrations/', import.meta.url);
    for (const file of (await readdir(directory)).filter((f) => f.endsWith('.sql')).sort()) {
      await env.DB.batch(unstable_splitSqlQuery(await readFile(new URL(file, directory), 'utf8')).map((sql) => env.DB.prepare(sql)));
    }
    const now = nowIso();
    sourceId = Number((await env.DB.prepare("INSERT INTO sources(source_key,name,base_url,lottery_id,license_status,access_status,is_enabled,created_at,updated_at) VALUES('roll-test','测试','https://example.test','new_macau_mark_six','approved','allowed',1,?,?) RETURNING id").bind(now, now).first<{ id: number }>())?.id);
    columnId = Number((await env.DB.prepare("INSERT INTO source_columns(source_id,column_key,name,list_url,rules_json,schedule_json,is_enabled,created_at,updated_at) VALUES(?,'roll','测试','https://example.test','{}','{}',1,?,?) RETURNING id").bind(sourceId, now, now).first<{ id: number }>())?.id);
    await env.DB.prepare("INSERT INTO collection_issue_state(lottery_id,issue_no,issue_epoch,latest_draw_issue,open_time,effective_at,observed_at,source,source_payload_hash,status,updated_at) VALUES('new_macau_mark_six',52,100,51,?,?,?,'https://macaumarksix.com/api/macaujc2.com','hash','confirmed',?)")
      .bind(last.openTime, now, now, now).run();
    await env.DB.prepare("INSERT INTO archives(archive_date,lottery_id,updated_at) VALUES('2026-12-31','new_macau_mark_six',?)").bind(now).run();
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline fixture')));
  }, 30_000);
  afterAll(async () => { vi.unstubAllGlobals(); await platform?.dispose(); });

  it('rolls forward across a lower issue number, rejects rollback and unproven legacy identity', async () => {
    await insertArticle(last, 2026);
    const initial = await organizeArticles(env, 'manual');
    expect(initial.completed, initial.error).toBe(true);
    // Legacy run with refreshed effective_at, as in the 362 backup.
    await env.DB.prepare("UPDATE article_organizer_runs SET change_summary_json='{}',started_at='2026-12-27T15:00:00Z' WHERE run_id=?").bind(initial.runId).run();
    await env.DB.prepare("UPDATE collection_issue_state SET effective_at='2026-12-28T08:34:38Z',source='untrusted' WHERE lottery_id='new_macau_mark_six'").run();
    const untrusted = await organizeArticles(env, 'manual');
    expect(untrusted.completed).toBe(false);
    expect(untrusted.error).toContain('article_organizer_previous_identity_unverified');
    await env.DB.prepare("UPDATE collection_issue_state SET source='https://macaumarksix.com/api/macaujc2.com' WHERE lottery_id='new_macau_mark_six'").run();
    await env.DB.prepare("UPDATE collection_issue_state SET open_time='2025-12-27 21:30:00' WHERE lottery_id='new_macau_mark_six'").run();
    const oldYear = await organizeArticles(env, 'manual');
    expect(oldYear.error).toContain('article_organizer_previous_identity_unverified');
    await env.DB.prepare("UPDATE collection_issue_state SET open_time=? WHERE lottery_id='new_macau_mark_six'").bind(last.openTime).run();
    const bootstrapped = await organizeArticles(env, 'manual');
    expect(bootstrapped.completed, bootstrapped.error).toBe(true);
    const stamp = await env.DB.prepare('SELECT change_summary_json AS j FROM article_organizer_runs WHERE run_id=?').bind(bootstrapped.runId).first<{ j: string }>();
    expect(JSON.parse(stamp!.j)._issueIdentity).toMatchObject({ issueNo: 52, issueEpoch: 100 });
    await env.DB.prepare('UPDATE article_organizer_runs SET change_summary_json=? WHERE run_id=?').bind('{"_issueIdentity":{}}', bootstrapped.runId).run();
    const malformed = await organizeArticles(env, 'manual');
    expect(malformed.error).toContain('article_organizer_previous_identity_unverified');
    await env.DB.prepare('UPDATE article_organizer_runs SET change_summary_json=? WHERE run_id=?').bind(stamp!.j, bootstrapped.runId).run();
    await setState(first);
    await insertArticle(first, 2027);
    const rolled = await organizeArticles(env, 'manual');
    expect(rolled.completed, rolled.error).toBe(true);
    const keys = await env.DB.prepare("SELECT issue_key AS k FROM article_organizer_records ORDER BY issue_key").all<{ k: string }>();
    expect((keys.results ?? []).map((r) => r.k)).toEqual(['2026-52', '2027-1']);
    const saved = await env.DB.prepare("SELECT change_summary_json AS j FROM article_organizer_runs WHERE run_id=?").bind(rolled.runId).first<{ j: string }>();
    expect(JSON.parse(saved!.j)._issueIdentity).toMatchObject({ issueNo: 1, issueEpoch: 101 });

    // Snapshot backfills share the run table but have no organizer identity.
    await env.DB.prepare(`INSERT INTO article_organizer_runs(run_id,mode,status,current_issue,started_at,finished_at,change_summary_json)
      VALUES('snapshot-fixture','manual','completed',NULL,'2099-01-01T00:00:00Z','2099-01-01T00:00:01Z',?)`)
      .bind(JSON.stringify({ operation: 'snapshot_backfill' })).run();
    const unchanged = await organizeArticles(env, 'manual');
    expect(unchanged.completed, unchanged.error).toBe(true);
    await env.DB.prepare("DELETE FROM article_organizer_runs WHERE run_id='snapshot-fixture'").run();

    await setState(last);
    const reversed = await organizeArticles(env, 'manual');
    expect(reversed.completed).toBe(false);
    expect(reversed.error).toContain('article_organizer_issue_regressed');

    await setState(identity(2, 102, '2027-01-03 21:30:00'));
    await env.DB.prepare("UPDATE article_organizer_runs SET change_summary_json='{}' WHERE run_id=?").bind(unchanged.runId).run();
    const unproven = await organizeArticles(env, 'manual');
    expect(unproven.completed).toBe(false);
    expect(unproven.error).toContain('article_organizer_previous_identity_unverified');

    // Legacy 361 has no epoch. The trusted feed proves the next target
    // after draw 361 without synthesizing an epoch for the old run.
    await env.DB.prepare(`INSERT INTO article_organizer_runs(run_id,mode,status,current_issue,started_at,finished_at,change_summary_json)
      VALUES('legacy-361','manual','completed',361,'2026-12-27T05:21:12Z','2099-01-01T00:00:00Z','{}')`).run();
    await env.DB.prepare(`UPDATE collection_issue_state SET issue_no=362,issue_epoch=13,latest_draw_issue=361,
      open_time='2026-12-27T13:32:32.000Z' WHERE lottery_id='new_macau_mark_six'`).run();
    await env.DB.prepare("UPDATE article_organizer_runs SET started_at='2026-12-27T14:00:00Z' WHERE run_id='legacy-361'").run();
    expect((await organizeArticles(env, 'manual')).error).toContain('article_organizer_previous_identity_unverified');
    await env.DB.prepare("UPDATE article_organizer_runs SET started_at='2026-12-27T05:21:12Z' WHERE run_id='legacy-361'").run();
    const advanced = await organizeArticles(env, 'manual');
    expect(advanced.completed, advanced.error).toBe(true);
    const advancedStamp = await env.DB.prepare('SELECT change_summary_json AS j FROM article_organizer_runs WHERE run_id=?').bind(advanced.runId).first<{ j: string }>();
    expect(JSON.parse(advancedStamp!.j)._issueIdentity).toMatchObject({ issueNo: 362, issueEpoch: 13 });
  }, 30_000);
});

// Explicitly opt in to the private, pre-deploy local export. A missing or
// changed export fails the test when enabled. All writes go to memory.
it.runIf(process.env.ORGANIZER_YEAR_LOCAL_BACKUP === '1')('replays legacy 362 identity from the pinned local SQLite export', async () => {
  const bytes = await readFile(new URL('../../temp/preview-d1-before-362-deploy.sql', import.meta.url));
  expect(createHash('sha256').update(bytes).digest('hex').toUpperCase()).toBe('9C625F2E5B739AA40F41C2E0FE9D1387DEA3AAFA73323D90D5ABF553297F9E0A');
  const sqlite = new DatabaseSync(':memory:');
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline replay')));
  try {
    sqlite.exec('PRAGMA foreign_keys=OFF');
    sqlite.exec(bytes.toString('utf8'));
    sqlite.exec('PRAGMA foreign_keys=ON');
    const state = sqlite.prepare("SELECT issue_no,issue_epoch,open_time FROM collection_issue_state WHERE lottery_id='new_macau_mark_six'").get();
    expect(state).toMatchObject({ issue_no: 362, issue_epoch: 13, open_time: '2026-12-27T13:32:32.000Z' });
    function execute(sql: string, params: unknown[]) {
      const before = Number(sqlite.prepare('SELECT total_changes() n').get()?.n ?? 0);
      const results = sqlite.prepare(sql).all(...params as never[]);
      const changes = Number(sqlite.prepare('SELECT total_changes() n').get()?.n ?? 0) - before;
      return { success: true, results, meta: { changes, rows_read: 0, rows_written: changes, duration: 0, last_row_id: 0 } };
    }
    class Statement {
      constructor(readonly sql: string, readonly params: unknown[] = []) {}
      bind(...params: unknown[]) { return new Statement(this.sql, params); }
      async all() { return execute(this.sql, this.params); }
      async run() { return execute(this.sql, this.params); }
      async first(column?: string) { const row = execute(this.sql, this.params).results[0]; return row ? column ? row[column] : row : null; }
      async raw() { return execute(this.sql, this.params).results.map((row) => Object.values(row)); }
    }
    const db = { prepare: (sql: string) => new Statement(sql), async batch(statements: Statement[]) {
      sqlite.exec('SAVEPOINT organizer_batch');
      try { const results = statements.map((s) => execute(s.sql, s.params)); sqlite.exec('RELEASE organizer_batch'); return results; }
      catch (error) { sqlite.exec('ROLLBACK TO organizer_batch; RELEASE organizer_batch'); throw error; }
    } } as unknown as D1Database;
    sqlite.exec('SAVEPOINT original_export');
    const firstRun = await organizeArticles({ DB: db }, 'manual');
    expect(firstRun.completed, firstRun.error).toBe(true);
    const firstCount = Number(sqlite.prepare('SELECT count(*) n FROM article_organizer_series').get()?.n);
    expect(firstRun.seriesCount).toBe(firstCount);
    const stamp = sqlite.prepare('SELECT change_summary_json FROM article_organizer_runs WHERE run_id=?').get(firstRun.runId);
    expect(JSON.parse(String(stamp?.change_summary_json))._issueIdentity).toMatchObject({ issueNo: 362, issueEpoch: 13 });
    const secondRun = await organizeArticles({ DB: db }, 'manual');
    expect(secondRun.completed, secondRun.error).toBe(true);
    // The version cursor may still advance through its bounded batches even
    // when raw articles are unchanged.
    expect(secondRun.seriesCount).toBe(Number(sqlite.prepare('SELECT count(*) n FROM article_organizer_series').get()?.n));
    expect(secondRun.seriesCount).toBeGreaterThanOrEqual(firstCount);
    const secondStamp = sqlite.prepare('SELECT change_summary_json FROM article_organizer_runs WHERE run_id=?').get(secondRun.runId);
    expect(JSON.parse(String(secondStamp?.change_summary_json))._issueIdentity).toMatchObject({ issueNo: 362, issueEpoch: 13 });
    expect(sqlite.prepare('PRAGMA foreign_key_check').all()).toHaveLength(0);
    sqlite.exec('ROLLBACK TO original_export; RELEASE original_export');
    // Model the reported 361 legacy checkpoint on the same real-data clone.
    // The export itself contains a completed 362 run.
    sqlite.prepare(`UPDATE article_organizer_runs SET current_issue=361,started_at='2026-12-27T05:21:12Z',change_summary_json='{}'
      WHERE run_id=(SELECT run_id FROM article_organizer_runs WHERE status='completed' AND current_issue=362 ORDER BY finished_at DESC LIMIT 1)`).run();
    const advanced = await organizeArticles({ DB: db }, 'manual');
    expect(advanced.completed, advanced.error).toBe(true);
    const advancedStamp = sqlite.prepare('SELECT change_summary_json FROM article_organizer_runs WHERE run_id=?').get(advanced.runId);
    expect(JSON.parse(String(advancedStamp?.change_summary_json))._issueIdentity).toMatchObject({ issueNo: 362, issueEpoch: 13 });
    expect(sqlite.prepare('PRAGMA foreign_key_check').all()).toHaveLength(0);
  } finally { sqlite.close(); vi.unstubAllGlobals(); }
}, 180_000);
