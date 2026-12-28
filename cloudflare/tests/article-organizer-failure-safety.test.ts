import { readFile, readdir } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getPlatformProxy, unstable_splitSqlQuery, type PlatformProxy } from 'wrangler';
import { organizeArticles } from '../src/article-organizer';
import { nowIso, type Env } from '../src/domain';

type Fault = 'after-records' | 'after-checkpoint' | 'timeout-before' | 'timeout-after';

// Intercept the actual local D1 transaction. The injected SQL runs after
// earlier writes, so the checks exercise D1 rollback and foreign keys.
function instrumentDatabase(db: D1Database) {
  let fault: Fault | undefined;
  let injected = 0;
  let late: (() => Promise<unknown>) | undefined;
  let beforeAtomic: (() => Promise<void>) | undefined;
  let lastPlan: { statements: number; jsonBytes: number } | undefined;
  const sqlByStatement = new WeakMap<D1PreparedStatement, string>();
  const bindingsByStatement = new WeakMap<D1PreparedStatement, unknown[]>();
  const originalByStatement = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
  const wrap = (statement: D1PreparedStatement, sql: string, bindings: unknown[] = []): D1PreparedStatement => {
    const wrapped = new Proxy(statement, {
      get(target, key) {
        if (key === 'bind') return (...values: unknown[]) => wrap(target.bind(...values), sql, values);
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    sqlByStatement.set(wrapped, sql);
    bindingsByStatement.set(wrapped, bindings);
    originalByStatement.set(wrapped, statement);
    return wrapped;
  };
  const proxy = new Proxy(db, {
    get(target, key) {
      if (key === 'prepare') return (sql: string) => wrap(target.prepare(sql), sql);
      if (key === 'batch') return async (statements: D1PreparedStatement[]) => {
        const sql = statements.map((statement) => sqlByStatement.get(statement) ?? '');
        const raw = statements.map((statement) => originalByStatement.get(statement) ?? statement);
        const atomic = sql.some((statement) => statement.includes("SELECT ?,'manual','invalid'"));
        if (atomic) {
          const encoder = new TextEncoder();
          const jsonBytes = statements.flatMap((statement) => bindingsByStatement.get(statement) ?? [])
            .reduce<number>((total, value) => total + (typeof value === 'string' && value.startsWith('[[') ? encoder.encode(value).byteLength : 0), 0);
          lastPlan = { statements: statements.length, jsonBytes };
        }
        if (atomic && beforeAtomic) {
          const callback = beforeAtomic;
          beforeAtomic = undefined;
          await callback();
        }
        if (!atomic || !fault) return target.batch(raw);
        const activeFault = fault;
        fault = undefined;
        injected++;
        if (activeFault === 'timeout-before') {
          late = () => target.batch(raw);
          throw new Error('D1 request timeout');
        }
        if (activeFault === 'timeout-after') {
          await target.batch(raw);
          throw new Error('D1 response timeout');
        }
        const index = sql.findIndex((statement) => statement.includes(activeFault === 'after-records'
          ? 'INSERT INTO article_organizer_records(' : 'INSERT INTO article_organizer_inputs('));
        if (index < 0) throw new Error('Missing injection point');
        raw.splice(index + 1, 0, target.prepare("UPDATE article_organizer_runs SET status='invalid' WHERE status='running'"));
        return target.batch(raw);
      };
      return Reflect.get(target, key, target);
    },
  });
  return {
    db: proxy as D1Database,
    inject(value: Fault) { fault = value; },
    count() { return injected; },
    takeLate() { const pending = late; late = undefined; return pending; },
    beforeNextAtomic(callback: () => Promise<void>) { beforeAtomic = callback; },
    plan() { return lastPlan; },
  };
}

describe('organizer failure safety', () => {
  let platform: PlatformProxy<Env>;
  let env: Env;
  let control: ReturnType<typeof instrumentDatabase>;
  let articleId: number;

  beforeAll(async () => {
    platform = await getPlatformProxy<Env>({ configPath: 'wrangler.admin-local.toml', persist: false, remoteBindings: false });
    const db = platform.env.DB;
    const migrations = new URL('../migrations/', import.meta.url);
    const files = (await readdir(migrations)).filter((name) => name.endsWith('.sql')).sort();
    if (!files.length) throw new Error('Missing local migrations');
    for (const file of files) {
      await db.batch(unstable_splitSqlQuery(await readFile(new URL(file, migrations), 'utf8')).map((sql) => db.prepare(sql)));
    }
    const now = nowIso();
    const source = await db.prepare(`INSERT INTO sources(source_key,name,base_url,lottery_id,license_status,access_status,is_enabled,created_at,updated_at)
      VALUES('failure-fixture','测试来源','https://organizer.test','new_macau_mark_six','approved','allowed',1,?,?) RETURNING id`)
      .bind(now, now).first<{ id: number }>();
    if (!source) throw new Error('Missing source');
    const column = await db.prepare(`INSERT INTO source_columns(source_id,column_key,name,list_url,rules_json,schedule_json,is_enabled,created_at,updated_at)
      VALUES(?,?,?,?,?,?,1,?,?) RETURNING id`).bind(source.id, 'failure', '测试栏目', 'https://organizer.test/list', '{}', '{}', now, now).first<{ id: number }>();
    if (!column) throw new Error('Missing column');
    await db.prepare("INSERT INTO archives(archive_date,lottery_id,updated_at) VALUES('2026-12-22','new_macau_mark_six',?)").bind(now).run();
    await db.prepare(`INSERT INTO collection_issue_state(lottery_id,issue_no,issue_epoch,latest_draw_issue,open_time,effective_at,observed_at,source,source_payload_hash,status,updated_at)
      VALUES('new_macau_mark_six',356,1,355,?,?,?,?,?,'confirmed',?)`).bind('2026-12-27T13:32:32.000Z', now, now, 'https://macaumarksix.com/api/macaujc2.com', 'fixture', now).run();
    for (const issue of [355, 356]) {
      for (const name of ['甲系列', '乙系列']) {
        const title = issue + '期：' + name;
        const body = title + '\n' + issue + '期 ' + name + '：【' + (issue === 356 ? '3' : '7') + '尾】开 ' + (issue === 356 ? '??' : '07 准');
        const row = await db.prepare(`INSERT INTO articles(lottery_id,source_id,archive_date,issue_no,source_article_id,title,body_html,body_text,source_url,collected_at,updated_at,content_hash,review_status,is_prediction,is_deleted,source_column_id)
          VALUES('new_macau_mark_six',?,?,?,?,?,?,?,?,?,?,?,'approved',1,0,?) RETURNING id`)
          .bind(source.id, '2026-12-22', issue, name + issue, title, '<p>' + body + '</p>', body,
            'https://organizer.test/' + name + issue, now, now, name + issue, column.id).first<{ id: number }>();
        if (!row) throw new Error('Missing article');
        if (issue === 356 && name === '甲系列') articleId = row.id;
      }
    }
    control = instrumentDatabase(db);
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline fixture')));
    env = { ...platform.env, DB: control.db, CURRENT_ISSUE_API_URL: undefined };
    const initial = await organizeArticles(env, 'manual');
    expect(initial, initial.error).toMatchObject({ completed: true });
    const snapshot = await db.prepare('SELECT id FROM article_organizer_evidence_snapshots ORDER BY id LIMIT 1').first<{ id: number }>();
    expect(snapshot).not.toBeNull();
  }, 120_000);

  afterAll(async () => { vi.unstubAllGlobals(); await platform?.dispose(); });

  async function changeArticle(pick: number) {
    const body = '356期：甲系列\n356期 甲系列：【' + pick + '尾】开 ??';
    await platform.env.DB.prepare('UPDATE articles SET body_text=?,body_html=?,content_hash=?,updated_at=? WHERE id=?')
      .bind(body, '<p>' + body + '</p>', 'changed-' + pick, nowIso(), articleId).run();
  }

  async function state() {
    const tables = [
      'article_organizer_series ORDER BY id', 'article_organizer_records ORDER BY id',
      'article_organizer_evidence ORDER BY id', 'article_organizer_evidence_snapshots ORDER BY id',
      'article_organizer_frequency ORDER BY series_id,number', 'article_organizer_inputs ORDER BY article_id',
      'article_organizer_scope ORDER BY id', 'article_organizer_run_changes ORDER BY id',
    ];
    const result: Record<string, unknown> = {};
    for (const table of tables) {
      result[table] = (await platform.env.DB.prepare('SELECT * FROM ' + table).all()).results;
    }
    return result;
  }

  it.each(['after-records', 'after-checkpoint'] as const)('rolls back writes injected %s and permits an idempotent retry', async (fault) => {
    await changeArticle(fault === 'after-records' ? 4 : 5);
    const before = await state();
    const count = control.count();
    control.inject(fault);
    const failed = await organizeArticles(env, 'manual');
    expect(control.count()).toBe(count + 1);
    expect(failed.completed).toBe(false);
    expect(await state()).toEqual(before);
    const retry = await organizeArticles(env, 'manual');
    expect(retry, retry.error).toMatchObject({ completed: true });
    const after = await state();
    const again = await organizeArticles(env, 'manual');
    expect(again, again.error).toMatchObject({ completed: true });
    expect(await state()).toEqual(after);
  }, 120_000);

  it('recognizes a committed transaction when its response times out', async () => {
    await changeArticle(6);
    control.inject('timeout-after');
    const result = await organizeArticles(env, 'manual');
    expect(result, result.error).toMatchObject({ completed: true });
    const after = await state();
    expect((await organizeArticles(env, 'manual')).completed).toBe(true);
    expect(await state()).toEqual(after);
  }, 120_000);

  it('blocks an uncertain run and fences its delayed transaction before retrying', async () => {
    await changeArticle(7);
    const before = await state();
    control.inject('timeout-before');
    const uncertain = await organizeArticles(env, 'manual');
    expect(uncertain.completed).toBe(false);
    expect(uncertain.error).toContain('commit_status_unverified');
    expect(await state()).toEqual(before);
    const pending = control.takeLate();
    if (!pending) throw new Error('Missing delayed transaction');
    const blocked = await organizeArticles(env, 'manual');
    expect(blocked.error).toBe('article_organizer_already_running');
    await platform.env.DB.prepare("UPDATE article_organizer_runs SET started_at='2000-01-01T00:00:00.000Z' WHERE run_id=?")
      .bind(uncertain.runId).run();
    const retry = await organizeArticles(env, 'manual');
    expect(retry, retry.error).toMatchObject({ completed: true });
    const after = await state();
    await expect(pending()).rejects.toThrow();
    expect(await state()).toEqual(after);
  }, 120_000);

  it('rejects an oversized plan before submitting any organizer writes', async () => {
    await changeArticle(8);
    await platform.env.DB.prepare('UPDATE articles SET content_hash=? WHERE id=?')
      .bind('x'.repeat(300 * 1024), articleId).run();
    const before = await state();
    const failed = await organizeArticles(env, 'manual');
    expect(failed.completed).toBe(false);
    expect(failed.error).toContain('article_organizer_atomic_row_too_large');
    expect(await state()).toEqual(before);
    await changeArticle(8);
    const retry = await organizeArticles(env, 'manual');
    expect(retry, retry.error).toMatchObject({ completed: true });
  }, 120_000);

  it('keeps repeated full reprocessing idempotent', async () => {
    const first = await organizeArticles(env, 'reprocess');
    expect(first, first.error).toMatchObject({ completed: true });
    const before = await state();
    const second = await organizeArticles(env, 'reprocess');
    expect(second, second.error).toMatchObject({ completed: true });
    expect(await state()).toEqual(before);
  }, 120_000);

  it('retains evidence and snapshots after the raw article is removed', async () => {
    const db = platform.env.DB;
    const record = await db.prepare('SELECT id FROM article_organizer_records WHERE article_id=?').bind(articleId).first<{ id: number }>();
    if (!record) throw new Error('Missing retained record');
    const removed = await db.prepare(`INSERT INTO articles(lottery_id,source_id,archive_date,issue_no,source_article_id,title,body_html,body_text,source_url,collected_at,updated_at,content_hash,review_status,is_prediction,is_deleted,source_column_id)
      SELECT lottery_id,source_id,archive_date,issue_no,'cleaned-fixture',title,body_html,body_text,source_url,collected_at,updated_at,'cleaned-hash',review_status,is_prediction,is_deleted,source_column_id
      FROM articles WHERE id=? RETURNING id`).bind(articleId).first<{ id: number }>();
    if (!removed) throw new Error('Missing raw fixture');
    const evidence = await db.prepare(`INSERT INTO article_organizer_evidence(record_id,article_id,raw_title,pick_text,numbers_json,direction,evidence_hash,created_at)
      VALUES(?,?,'old title','old pick','[7]','正选','cleaned-hash',?) RETURNING id`).bind(record.id, removed.id, nowIso()).first<{ id: number }>();
    if (!evidence) throw new Error('Missing evidence fixture');
    const snapshot = await db.prepare(`INSERT INTO article_organizer_evidence_snapshots(record_id,source_id,column_id,issue_key,issue_no,article_id,raw_title,body_fragment,direction,evidence_hash,captured_at)
      SELECT r.id,s.source_id,s.column_id,r.issue_key,r.issue_no,?,'old title','old body','正选','cleaned-hash',?
      FROM article_organizer_records r JOIN article_organizer_series s ON s.id=r.series_id WHERE r.id=? RETURNING id`)
      .bind(removed.id, nowIso(), record.id).first<{ id: number }>();
    if (!snapshot) throw new Error('Missing snapshot fixture');
    await db.prepare('DELETE FROM articles WHERE id=?').bind(removed.id).run();
    const retainedEvidence = await db.prepare('SELECT * FROM article_organizer_evidence WHERE id=?').bind(evidence.id).first();
    const retainedSnapshot = await db.prepare('SELECT * FROM article_organizer_evidence_snapshots WHERE id=?').bind(snapshot.id).first<Record<string, unknown>>();
    expect(retainedEvidence).toMatchObject({ id: evidence.id, record_id: record.id, article_id: null });
    await changeArticle(9);
    const result = await organizeArticles(env, 'manual');
    expect(result, result.error).toMatchObject({ completed: true });
    expect(await db.prepare('SELECT * FROM article_organizer_evidence WHERE id=?').bind(evidence.id).first()).toEqual(retainedEvidence);
    // Incremental runs need not rewrite unrelated snapshots. The read path
    // resolves a missing raw article immediately, and full processing backfills the flag.
    expect(await db.prepare(`SELECT s.*,CASE WHEN s.raw_article_deleted=1 OR a.id IS NULL OR a.is_deleted=1 THEN 1 ELSE 0 END AS effective_deleted
      FROM article_organizer_evidence_snapshots s LEFT JOIN articles a ON a.id=s.article_id WHERE s.id=?`).bind(snapshot.id).first())
      .toEqual({ ...retainedSnapshot, effective_deleted: 1 });
    const full = await organizeArticles(env, 'reprocess');
    expect(full, full.error).toMatchObject({ completed: true });
    expect(await db.prepare('SELECT * FROM article_organizer_evidence_snapshots WHERE id=?').bind(snapshot.id).first())
      .toEqual({ ...retainedSnapshot, raw_article_deleted: 1 });
  }, 120_000);

  it('keeps record identity and captures a new raw hash when the result is unchanged', async () => {
    const db = platform.env.DB;
    const before = await db.prepare('SELECT id,series_id,issue_key FROM article_organizer_records WHERE article_id=?')
      .bind(articleId).first<{ id: number; series_id: number; issue_key: string }>();
    if (!before) throw new Error('Missing retained record');
    await db.prepare("UPDATE articles SET content_hash='same-meaning-new-hash',updated_at=? WHERE id=?").bind(nowIso(), articleId).run();
    const result = await organizeArticles(env, 'manual');
    expect(result, result.error).toMatchObject({ completed: true });
    expect(await db.prepare('SELECT id,series_id,issue_key FROM article_organizer_records WHERE article_id=?').bind(articleId).first()).toEqual(before);
    expect(await db.prepare("SELECT COUNT(*) AS count FROM article_organizer_evidence_snapshots WHERE record_id=? AND evidence_hash='same-meaning-new-hash'")
      .bind(before.id).first()).toMatchObject({ count: 1 });
    expect(await db.prepare('SELECT content_hash FROM article_organizer_inputs WHERE article_id=?').bind(articleId).first())
      .toMatchObject({ content_hash: 'same-meaning-new-hash' });
    const committed = await state();
    expect((await organizeArticles(env, 'reprocess')).completed).toBe(true);
    expect(await state()).toEqual(committed);
  }, 120_000);

  it('rejects a plan if a series is tombstoned before commit', async () => {
    const db = platform.env.DB;
    await changeArticle(10);
    const before = await state();
    control.beforeNextAtomic(async () => {
      await db.prepare(`INSERT INTO article_organizer_tombstones(series_key,source_id,column_id,deleted_at,deleted_by)
        SELECT series_key,source_id,column_id,?,'fixture' FROM article_organizer_series WHERE current_article_id=?`)
        .bind(nowIso(), articleId).run();
    });
    const failed = await organizeArticles(env, 'manual');
    expect(failed.completed).toBe(false);
    expect(await state()).toEqual(before);
    expect(await db.prepare('SELECT COUNT(*) AS count FROM article_organizer_tombstones').first()).toMatchObject({ count: 1 });
    await db.prepare("DELETE FROM article_organizer_tombstones WHERE deleted_by='fixture'").run();
    const retry = await organizeArticles(env, 'manual');
    expect(retry, retry.error).toMatchObject({ completed: true });
  }, 120_000);

  it('rejects a checkpoint if the raw article changes before commit', async () => {
    const db = platform.env.DB;
    await changeArticle(11);
    const before = await state();
    control.beforeNextAtomic(async () => {
      await db.prepare("UPDATE articles SET content_hash='changed-during-plan',updated_at=? WHERE id=?").bind(nowIso(), articleId).run();
    });
    const failed = await organizeArticles(env, 'manual');
    expect(failed.completed).toBe(false);
    expect(await state()).toEqual(before);
    const retry = await organizeArticles(env, 'manual');
    expect(retry, retry.error).toMatchObject({ completed: true });
  }, 120_000);

  it('guards new evidence and snapshots against changed raw text with an unchanged hash and checkpoint', async () => {
    const db = platform.env.DB;
    const raw = await db.prepare('SELECT body_text FROM articles WHERE id=?').bind(articleId).first<{ body_text: string }>();
    if (!raw) throw new Error('Missing raw article');
    await db.prepare('DELETE FROM article_organizer_evidence WHERE article_id=?').bind(articleId).run();
    await db.prepare('DELETE FROM article_organizer_evidence_snapshots WHERE article_id=?').bind(articleId).run();
    const before = await state();
    control.beforeNextAtomic(async () => {
      await db.prepare("UPDATE articles SET body_text=body_text || ' changed concurrently' WHERE id=?").bind(articleId).run();
    });
    try {
      const failed = await organizeArticles(env, 'reprocess');
      expect(failed.completed).toBe(false);
      expect(await state()).toEqual(before);
    } finally {
      await db.prepare('UPDATE articles SET body_text=? WHERE id=?').bind(raw.body_text, articleId).run();
    }
    const retry = await organizeArticles(env, 'reprocess');
    expect(retry, retry.error).toMatchObject({ completed: true });
    expect(await db.prepare('SELECT COUNT(*) AS n FROM article_organizer_evidence WHERE article_id=?').bind(articleId).first()).toMatchObject({ n: 1 });
    expect(await db.prepare('SELECT COUNT(*) AS n FROM article_organizer_evidence_snapshots WHERE article_id=?').bind(articleId).first()).toMatchObject({ n: 1 });
  }, 120_000);

  it('blocks even an old legacy writer when a newer run completed', async () => {
    const db = platform.env.DB;
    await db.prepare("INSERT INTO article_organizer_runs(run_id,mode,status,current_issue,started_at) VALUES('legacy-fixture','manual','running',356,'2000-01-01T00:00:00.000Z')").run();
    const before = await state();
    try {
      for (const mode of ['manual', 'automatic', 'reprocess', 'targeted', 'repair'] as const) {
        const result = await organizeArticles(env, mode);
        expect(result).toMatchObject({ completed: false, error: 'article_organizer_legacy_writer_unverified' });
      }
      expect(await state()).toEqual(before);
      expect(await db.prepare("SELECT status FROM article_organizer_runs WHERE run_id='legacy-fixture'").first()).toMatchObject({ status: 'running' });
    } finally {
      await db.prepare("UPDATE article_organizer_runs SET status='failed',finished_at=?,error='fixture stopped' WHERE run_id='legacy-fixture'").bind(nowIso()).run();
    }
  }, 120_000);

  it('preserves an observed historical value when a deleted raw article becomes a synthetic gap', async () => {
    const db = platform.env.DB;
    const now = nowIso();
    await db.prepare("INSERT INTO archives(archive_date,lottery_id,updated_at) VALUES('unknown-fixture','new_macau_mark_six',?)").bind(now).run();
    const ids: number[] = [];
    for (const issue of [354, 355, 356]) {
      const row = await db.prepare(`INSERT INTO articles(lottery_id,source_id,archive_date,issue_no,source_article_id,title,body_html,body_text,source_url,collected_at,updated_at,content_hash,review_status,is_prediction,is_deleted,source_column_id)
        SELECT lottery_id,source_id,'unknown-fixture',?,?,'未知年份系列', '<p>fixture</p>',?,source_url,?,?,?,'approved',1,0,source_column_id FROM articles WHERE id=? RETURNING id`)
        .bind(issue, 'unknown-' + issue, issue + '期：未知年份系列\n' + issue + '期 未知年份系列：【7尾】开 07 准', now, now, 'unknown-' + issue, articleId).first<{ id: number }>();
      if (!row) throw new Error('Missing unknown-year fixture');
      ids.push(row.id);
    }
    const initial = await organizeArticles(env, 'reprocess');
    expect(initial, initial.error).toMatchObject({ completed: true });
    const record = await db.prepare('SELECT id FROM article_organizer_records WHERE article_id=?').bind(ids[1]).first<{ id: number }>();
    if (!record) throw new Error('Missing historical record');
    await db.prepare('DELETE FROM articles WHERE id=?').bind(ids[1]).run();
    const retained = await db.prepare('SELECT * FROM article_organizer_records WHERE id=?').bind(record.id).first();
    const result = await organizeArticles(env, 'reprocess');
    expect(result, result.error).toMatchObject({ completed: true });
    expect(await db.prepare('SELECT * FROM article_organizer_records WHERE id=?').bind(record.id).first()).toEqual(retained);
    expect(retained).toMatchObject({ mark: 'observed', pick_text: expect.stringContaining('7尾') });
  }, 120_000);

  it('fits a local 1010 article full build and incremental change within the atomic limits', async () => {
    const db = platform.env.DB;
    const now = nowIso();
    const rows = Array.from({ length: 1010 }, (_, index) => {
      const issue = 347 + index % 10;
      const name = '规模系列' + Math.floor(index / 10);
      const title = issue + '期：' + name;
      return [issue,name,title,title + '\n' + issue + '期 ' + name + '：【' + (issue === 356 ? '3' : '7') + '尾】开 ' + (issue === 356 ? '??' : '07 准'),index];
    });
    const inserts: D1PreparedStatement[] = [];
    for (let offset = 0; offset < rows.length; offset += 200) {
      inserts.push(db.prepare(`INSERT INTO articles(lottery_id,source_id,archive_date,issue_no,source_article_id,title,body_html,body_text,source_url,collected_at,updated_at,content_hash,review_status,is_prediction,is_deleted,source_column_id)
        SELECT a.lottery_id,a.source_id,a.archive_date,json_extract(j.value,'$[0]'),'scale-' || json_extract(j.value,'$[4]'),
          json_extract(j.value,'$[2]'),'<p>scale</p>',json_extract(j.value,'$[3]'),'https://organizer.test/scale/' || json_extract(j.value,'$[4]'),
          ?,?,'scale-hash-' || json_extract(j.value,'$[4]'),'approved',1,0,a.source_column_id
        FROM articles a CROSS JOIN json_each(?) j WHERE a.id=?`).bind(now, now, JSON.stringify(rows.slice(offset, offset + 200)), articleId));
    }
    await db.batch(inserts);
    const checkPlan = () => {
      const plan = control.plan();
      if (!plan) throw new Error('Missing atomic plan');
      expect(plan.statements).toBeLessThanOrEqual(90);
      expect(plan.jsonBytes).toBeLessThanOrEqual(8 * 1024 * 1024);
      console.info('organizer local scale plan', plan);
    };
    const full = await organizeArticles(env, 'reprocess');
    expect(full, full.error).toMatchObject({ completed: true });
    checkPlan();
    await db.prepare(`UPDATE articles SET body_text=replace(body_text,'7尾','8尾'),content_hash=content_hash || '-updated',updated_at=?
      WHERE source_article_id LIKE 'scale-%'`).bind(nowIso()).run();
    const incremental = await organizeArticles(env, 'manual');
    expect(incremental, incremental.error).toMatchObject({ completed: true });
    checkPlan();
  }, 180_000);
});
