import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { getPlatformProxy, unstable_splitSqlQuery } from 'wrangler';
import { organizeArticles } from '../src/article-organizer';
import { nowIso, type Env } from '../src/domain';

async function fixture() {
  const platform = await getPlatformProxy<Env>({
    configPath: fileURLToPath(new URL('../wrangler.admin-local.toml', import.meta.url)), persist: false, remoteBindings: false,
  });
  const db = platform.env.DB;
  try {
    const dir = new URL('../migrations/', import.meta.url);
    const files = (await readdir(dir)).filter((name) => name.endsWith('.sql')).sort();
    if (!files.length) throw new Error('Missing migrations');
    for (const file of files) {
      await db.batch(unstable_splitSqlQuery(await readFile(new URL(file, dir), 'utf8')).map((sql) => db.prepare(sql)));
    }
    const now = nowIso();
    await db.prepare(`INSERT INTO collection_issue_state(lottery_id,issue_no,issue_epoch,latest_draw_issue,open_time,effective_at,observed_at,source,source_payload_hash,status,updated_at)
      VALUES('new_macau_mark_six',356,1,355,?,?,?,'https://macaumarksix.com/api/macaujc2.com','fixture','confirmed',?)`)
      .bind('2026-12-27T13:32:32.000Z', now, now, now).run();
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline fixture')));
    const source = await db.prepare(`INSERT INTO sources(source_key,name,base_url,lottery_id,license_status,access_status,is_enabled,created_at,updated_at)
      VALUES('freq-json-test','测试来源','https://organizer.test','new_macau_mark_six','approved','allowed',1,?,?) RETURNING id`)
      .bind(now, now).first<{ id: number }>();
    if (!source) throw new Error('Missing source');
    const column = await db.prepare(`INSERT INTO source_columns(source_id,column_key,name,list_url,rules_json,schedule_json,is_enabled,created_at,updated_at)
      VALUES(?,?,?,?,?,?,1,?,?) RETURNING id`).bind(source.id, 'frequency', '测试栏目', 'https://organizer.test/list', '{}', '{}', now, now).first<{ id: number }>();
    if (!column) throw new Error('Missing column');
    const ids = new Map<number, number>();
    for (const issue of [354, 355, 356]) {
      const title = issue + '期：甲系列';
      const body = title + '\n' + issue + '期 甲系列：【' + (issue === 356 ? '3' : issue === 355 ? '7' : '6') + '尾】开 ' + (issue === 356 ? '??' : '07 准');
      const row = await db.prepare(`INSERT INTO articles(lottery_id,source_id,archive_date,issue_no,source_article_id,title,body_html,body_text,source_url,collected_at,updated_at,content_hash,review_status,is_prediction,is_deleted,source_column_id)
        VALUES('new_macau_mark_six',?,NULL,?,?,?,?,?,?,?,?,?,'approved',1,0,?) RETURNING id`)
        .bind(source.id, issue, 'article-' + issue, title, '<p>' + body + '</p>', body, 'https://organizer.test/' + issue,
          now, now, 'hash-' + issue, column.id).first<{ id: number }>();
      if (!row) throw new Error('Missing article');
      ids.set(issue, row.id);
    }
    await db.prepare('CREATE TABLE frequency_json_audit(op TEXT, series_id INTEGER)').run();
    await db.prepare("CREATE TRIGGER frequency_json_insert AFTER INSERT ON article_organizer_series BEGIN INSERT INTO frequency_json_audit VALUES('insert',NEW.id); END").run();
    await db.prepare("CREATE TRIGGER frequency_json_update AFTER UPDATE ON article_organizer_series BEGIN INSERT INTO frequency_json_audit VALUES('update',NEW.id); END").run();
    return { db, env: { ...platform.env, DB: db, CURRENT_ISSUE_API_URL: undefined }, ids, dispose: async () => { vi.unstubAllGlobals(); await platform.dispose(); } };
  } catch (error) { vi.unstubAllGlobals(); await platform.dispose(); throw error; }
}

async function assertFrequencyJson(db: D1Database) {
  // The prior persistence SQL is the reference, including zero padding and ties.
  const rows = await db.prepare(`WITH RECURSIVE nums(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM nums WHERE n<49)
    SELECT s.id,s.frequency_json,(SELECT json_group_array(json_object('number',n,'count',cnt)) FROM
      (SELECT n,COALESCE(f.count,0) AS cnt FROM nums LEFT JOIN article_organizer_frequency f
        ON f.series_id=s.id AND f.number=n ORDER BY cnt DESC,n)) AS expected
    FROM article_organizer_series s ORDER BY s.id`).all<{ id: number; frequency_json: string; expected: string }>();
  expect(rows.results?.length).toBeGreaterThan(0);
  for (const row of rows.results ?? []) expect(row.frequency_json, 'series ' + row.id).toBe(row.expected);
}

async function changeArticle(db: D1Database, id: number) {
  await db.prepare("UPDATE articles SET body_text=replace(body_text,'7尾','8尾'),content_hash='changed-355',updated_at=? WHERE id=?")
    .bind(nowIso(), id).run();
}

function beforeCommit(db: D1Database, callback: () => Promise<void>) {
  let called = false;
  const statements = new WeakMap<D1PreparedStatement, { raw: D1PreparedStatement; sql: string }>();
  const wrap = (raw: D1PreparedStatement, sql: string): D1PreparedStatement => {
    const proxy = new Proxy(raw, { get(target, prop) {
      if (prop === 'bind') return (...values: unknown[]) => wrap(target.bind(...values), sql);
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    statements.set(proxy, { raw, sql }); return proxy;
  };
  const proxy = new Proxy(db, { get(target, prop) {
    if (prop === 'prepare') return (sql: string) => wrap(target.prepare(sql), sql);
    if (prop === 'batch') return async (batch: D1PreparedStatement[]) => {
      if (!called && batch.some((statement) => statements.get(statement)?.sql.includes("SELECT ?,'manual','invalid'"))) {
        called = true; await callback();
      }
      return target.batch(batch.map((statement) => statements.get(statement)?.raw ?? statement));
    };
    const value = Reflect.get(target, prop, target);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  return { db: proxy as D1Database, called: () => called };
}

describe('organizer frequency JSON persistence', () => {
  it('writes each new or changed series once and matches the prior SQL projection', async () => {
    const f = await fixture();
    try {
      const first = await organizeArticles(f.env, 'manual');
      expect(first, first.error).toMatchObject({ completed: true });
      await assertFrequencyJson(f.db);
      const initialNumbers = (await f.db.prepare('SELECT number,count FROM article_organizer_frequency ORDER BY number').all<{ number: number; count: number }>()).results ?? [];
      // The series cache contains only the current prediction (356期 3尾).
      expect(initialNumbers.some(row => row.number === 3 && row.count === 1)).toBe(true);
      expect(initialNumbers.some(row => row.number === 6 || row.number === 7)).toBe(false);
      const initialAudit = await f.db.prepare('SELECT op,series_id FROM frequency_json_audit').all<{ op: string; series_id: number }>();
      expect(initialAudit.results?.length).toBeGreaterThan(0);
      expect(initialAudit.results?.every((row) => row.op === 'insert')).toBe(true);
      expect(new Set(initialAudit.results?.map((row) => row.series_id)).size).toBe(initialAudit.results?.length);
      const snapshots = (await f.db.prepare('SELECT * FROM article_organizer_evidence_snapshots ORDER BY id').all()).results ?? [];
      expect(snapshots.length).toBeGreaterThan(0);
      await f.db.prepare('DELETE FROM frequency_json_audit').run();
      await changeArticle(f.db, f.ids.get(355)!);
      const second = await organizeArticles(f.env, 'manual');
      expect(second, second.error).toMatchObject({ completed: true });
      await assertFrequencyJson(f.db);
      const audit = (await f.db.prepare('SELECT op,series_id FROM frequency_json_audit').all<{ op: string; series_id: number }>()).results ?? [];
      expect(audit.length).toBeGreaterThan(0);
      expect(audit.every((row) => row.op === 'update')).toBe(true);
      expect(new Set(audit.map((row) => row.series_id)).size).toBe(audit.length);
      const retained = (await f.db.prepare('SELECT * FROM article_organizer_evidence_snapshots ORDER BY id').all()).results ?? [];
      const byId = new Map(retained.map((row) => [row.id, row]));
      for (const row of snapshots) expect(byId.get(row.id)).toEqual(row);
      await f.db.prepare('DELETE FROM frequency_json_audit').run();
      expect((await organizeArticles(f.env, 'manual')).completed).toBe(true);
      expect((await f.db.prepare('SELECT * FROM frequency_json_audit').all()).results).toHaveLength(0);
    } finally { await f.dispose(); }
  }, 120_000);

  it('rolls back when frequency changes after planning without a series version change', async () => {
    const f = await fixture();
    try {
      const first = await organizeArticles(f.env, 'manual');
      expect(first, first.error).toMatchObject({ completed: true });
      await changeArticle(f.db, f.ids.get(355)!);
      // Force a planned cache repair without changing the current prediction.
      const removed = await f.db.prepare('DELETE FROM article_organizer_frequency WHERE number=43').run();
      expect(removed.meta.changes).toBe(1);
      let atCommit: unknown;
      const state = async () => {
        const result: Record<string, unknown> = {};
        for (const table of ['series ORDER BY id', 'records ORDER BY id', 'frequency ORDER BY series_id,number',
          'evidence ORDER BY id', 'evidence_snapshots ORDER BY id', 'inputs ORDER BY article_id']) {
          result[table] = (await f.db.prepare('SELECT * FROM article_organizer_' + table).all()).results;
        }
        return result;
      };
      const control = beforeCommit(f.db, async () => {
        // The planned repair adds 43 and leaves 3尾 untouched. The guard
        // must detect this separate concurrent edit and roll back the repair.
        const edit = await f.db.prepare('UPDATE article_organizer_frequency SET count=count+1 WHERE number=3').run();
        expect(edit.meta.changes).toBeGreaterThan(0);
        atCommit = await state();
      });
      const result = await organizeArticles({ ...f.env, DB: control.db }, 'manual');
      expect(control.called()).toBe(true);
      expect(result.completed, result.error).toBe(false);
      expect(await state()).toEqual(atCommit);
      // Restoring the concurrent edit lets the same planned repair complete.
      await f.db.prepare('UPDATE article_organizer_frequency SET count=1 WHERE number=3').run();
      const repaired = await organizeArticles(f.env, 'manual');
      expect(repaired, repaired.error).toMatchObject({ completed: true });
      expect(await f.db.prepare('SELECT count FROM article_organizer_frequency WHERE number=43').first())
        .toMatchObject({ count: 1 });
      await assertFrequencyJson(f.db);
    } finally { await f.dispose(); }
  }, 120_000);
});
