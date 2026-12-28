import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { getPlatformProxy, unstable_splitSqlQuery } from 'wrangler';
import { organizeArticles, organizeArticleRecords, type OrganizerArticle } from '../src/article-organizer';
import { nowIso, type Env } from '../src/domain';

function beforeAtomicBatch(db: D1Database, callback: () => Promise<void>) {
  const statements = new WeakMap<D1PreparedStatement, { sql: string; raw: D1PreparedStatement }>();
  const wrap = (raw: D1PreparedStatement, sql: string): D1PreparedStatement => {
    const proxy = new Proxy(raw, {
      get(target, prop) {
        if (prop === 'bind') return (...values: unknown[]) => wrap(target.bind(...values), sql);
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    statements.set(proxy, { sql, raw });
    return proxy;
  };
  let called = false;
  const proxy = new Proxy(db, {
    get(target, prop) {
      if (prop === 'prepare') return (sql: string) => wrap(target.prepare(sql), sql);
      if (prop === 'batch') return async (batch: D1PreparedStatement[]) => {
        const entries = batch.map((statement) => statements.get(statement));
        if (!called && entries.some((entry) => entry?.sql.includes("SELECT ?,'manual','invalid'"))) {
          called = true;
          await callback();
        }
        return target.batch(batch.map((statement, index) => entries[index]?.raw ?? statement));
      };
      return Reflect.get(target, prop, target);
    },
  });
  return { db: proxy as D1Database, called: () => called };
}

async function fixture() {
  const platform = await getPlatformProxy<Env>({
    configPath: fileURLToPath(new URL('../wrangler.admin-local.toml', import.meta.url)), persist: false, remoteBindings: false,
  });
  const db = platform.env.DB;
  try {
    const migrations = new URL('../migrations/', import.meta.url);
    const files = (await readdir(migrations)).filter((name) => name.endsWith('.sql')).sort();
    if (!files.length) throw new Error('Missing local migrations');
    for (const file of files) {
      await db.batch(unstable_splitSqlQuery(await readFile(new URL(file, migrations), 'utf8')).map((sql) => db.prepare(sql)));
    }
    const now = nowIso();
    await db.prepare(`INSERT INTO collection_issue_state(lottery_id,issue_no,issue_epoch,latest_draw_issue,open_time,effective_at,observed_at,source,source_payload_hash,status,updated_at)
      VALUES('new_macau_mark_six',356,1,355,?,?,?,'https://macaumarksix.com/api/macaujc2.com','fixture','confirmed',?)`)
      .bind('2026-12-27T13:32:32.000Z', now, now, now).run();
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline fixture')));
    const source = await db.prepare(`INSERT INTO sources(source_key,name,base_url,lottery_id,license_status,access_status,is_enabled,created_at,updated_at)
      VALUES('race-fixture','测试来源','https://organizer.test','new_macau_mark_six','approved','allowed',1,?,?) RETURNING id`)
      .bind(now, now).first<{ id: number }>();
    if (!source) throw new Error('Missing source');
    const column = await db.prepare(`INSERT INTO source_columns(source_id,column_key,name,list_url,rules_json,schedule_json,is_enabled,created_at,updated_at)
      VALUES(?,?,?,?,?,?,1,?,?) RETURNING id`).bind(source.id, 'race', '测试栏目', 'https://organizer.test/list', '{}', '{}', now, now).first<{ id: number }>();
    if (!column) throw new Error('Missing column');
    const ids = new Map<number, number>();
    for (const issue of [354, 355, 356]) {
      // No archive date gives the legacy issue identity no year or epoch.
      const title = issue + '期：甲系列';
      const body = title + '\n' + issue + '期 甲系列：【' + (issue === 356 ? '3' : '7') + '尾】开 ' + (issue === 356 ? '??' : '07 准');
      const article = await db.prepare(`INSERT INTO articles(lottery_id,source_id,archive_date,issue_no,source_article_id,title,body_html,body_text,source_url,collected_at,updated_at,content_hash,review_status,is_prediction,is_deleted,source_column_id)
        VALUES('new_macau_mark_six',?,NULL,?,?,?,?,?,?,?,?,?,'approved',1,0,?) RETURNING id`)
        .bind(source.id, issue, 'article-' + issue, title, '<p>' + body + '</p>', body,
          'https://organizer.test/' + issue, now, now, 'hash-' + issue, column.id).first<{ id: number }>();
      if (!article) throw new Error('Missing article');
      ids.set(issue, article.id);
    }
    const env = { ...platform.env, DB: db, CURRENT_ISSUE_API_URL: undefined };
    const initial = await organizeArticles(env, 'reprocess');
    expect(initial, initial.error).toMatchObject({ completed: true });
    return { db, env, ids, dispose: async () => { vi.unstubAllGlobals(); await platform.dispose(); } };
  } catch (error) {
    vi.unstubAllGlobals();
    await platform.dispose();
    throw error;
  }
}

async function organizerState(db: D1Database) {
  const tables = [
    'article_organizer_series ORDER BY id', 'article_organizer_records ORDER BY id',
    'article_organizer_evidence ORDER BY id', 'article_organizer_evidence_snapshots ORDER BY id',
    'article_organizer_frequency ORDER BY series_id,number', 'article_organizer_inputs ORDER BY article_id',
    'article_organizer_scope ORDER BY id', 'article_organizer_run_changes ORDER BY id',
  ];
  const state: Record<string, unknown> = {};
  for (const table of tables) state[table] = (await db.prepare('SELECT * FROM ' + table).all()).results;
  return state;
}

describe('organizer P0 races', () => {
  it.each(['changed', 'deleted'] as const)('rejects a %s raw article even when its checkpoint was unchanged', async (race) => {
    const f = await fixture();
    try {
      const historicalId = f.ids.get(355)!;
      const currentId = f.ids.get(356)!;
      // The missing snapshot needs rebuilding while a different article changes
      // the same series. The historical article's checkpoint remains unchanged.
      const removed = await f.db.prepare('DELETE FROM article_organizer_evidence_snapshots WHERE article_id=?').bind(historicalId).run();
      expect(removed.meta.changes).toBeGreaterThan(0);
      await f.db.prepare("UPDATE articles SET content_hash='current-change',body_text=replace(body_text,'3尾','4尾'),updated_at=? WHERE id=?")
        .bind(nowIso(), currentId).run();
      let atCommit: unknown;
      const control = beforeAtomicBatch(f.db, async () => {
        if (race === 'changed') {
          await f.db.prepare("UPDATE articles SET content_hash='late-hash',body_text=replace(body_text,'7尾','8尾'),updated_at=? WHERE id=?")
            .bind(nowIso(), historicalId).run();
        } else {
          await f.db.prepare('DELETE FROM articles WHERE id=?').bind(historicalId).run();
        }
        atCommit = await organizerState(f.db);
      });
      const result = await organizeArticles({ ...f.env, DB: control.db }, 'manual');
      expect(control.called()).toBe(true);
      expect(result.completed, result.error).toBe(false);
      expect(await organizerState(f.db)).toEqual(atCommit);
      const retry = await organizeArticles(f.env, 'manual');
      expect(retry, retry.error).toMatchObject({ completed: true });
      const stale = await f.db.prepare("SELECT COUNT(*) AS count FROM article_organizer_evidence_snapshots WHERE article_id=? AND evidence_hash='hash-355'")
        .bind(historicalId).first<{ count: number }>();
      expect(stale?.count).toBe(0);
      if (race === 'changed') {
        const fresh = await f.db.prepare("SELECT body_fragment FROM article_organizer_evidence_snapshots WHERE article_id=? AND evidence_hash='late-hash'")
          .bind(historicalId).first<{ body_fragment: string }>();
        expect(fresh?.body_fragment).toContain('8尾');
      }
    } finally { await f.dispose(); }
  }, 120_000);

  it('preserves protected historical record values when its raw article disappears', async () => {
    const f = await fixture();
    try {
      const historicalId = f.ids.get(355)!;
      const record = await f.db.prepare('SELECT * FROM article_organizer_records WHERE article_id=?')
        .bind(historicalId).first<Record<string, unknown>>();
      if (!record) throw new Error('Missing historical record');
      expect(record.mark).not.toBe('missing');
      expect(record.pick_text).not.toBe('');
      const snapshot = await f.db.prepare('SELECT * FROM article_organizer_evidence_snapshots WHERE record_id=?')
        .bind(record.id).first<Record<string, unknown>>();
      if (!snapshot) throw new Error('Missing historical snapshot');
      await f.db.prepare('DELETE FROM articles WHERE id=?').bind(historicalId).run();
      const afterDelete = await f.db.prepare('SELECT * FROM article_organizer_records WHERE id=?').bind(record.id).first<Record<string, unknown>>();
      if (!afterDelete) throw new Error('Record removed with raw article');
      const remaining = await f.db.prepare('SELECT id,source_id,source_column_id,issue_no,title,body_text,content_hash FROM articles ORDER BY id')
        .all<{ id: number; source_id: number; source_column_id: number; issue_no: number; title: string; body_text: string; content_hash: string }>();
      const derived = organizeArticleRecords((remaining.results ?? []).map((a): OrganizerArticle => ({
        id: a.id, sourceId: a.source_id, columnId: a.source_column_id, columnName: '测试栏目',
        issueNo: a.issue_no, title: a.title, bodyText: a.body_text, contentHash: a.content_hash,
      })), 356);
      expect(derived.flatMap((s) => s.records).find((r) => r.issueNo === 355)?.mark).toBe('missing');
      const result = await organizeArticles(f.env, 'reprocess');
      expect(result, result.error).toMatchObject({ completed: true });
      const after = await f.db.prepare('SELECT * FROM article_organizer_records WHERE id=?').bind(record.id).first<Record<string, unknown>>();
      const fields = ['id','series_id','issue_key','issue_no','issue_epoch','issue_year','article_id','mark','missing_kind',
        'numbers_json','pick_text','source_label','verification_status','verified_hit_count','evidence_json'];
      expect(after && fields.map((field) => after[field])).toEqual(fields.map((field) => afterDelete[field]));
      const retained = await f.db.prepare('SELECT * FROM article_organizer_evidence_snapshots WHERE id=?')
        .bind(snapshot.id).first<Record<string, unknown>>();
      expect(retained).toEqual({ ...snapshot, raw_article_deleted: 1 });
    } finally { await f.dispose(); }
  }, 120_000);
});
