import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { getPlatformProxy, unstable_splitSqlQuery } from 'wrangler';
import { organizeArticles } from '../src/article-organizer';
import { nowIso, type Env } from '../src/domain';

const PARAMETER_LIMIT = 100;

type StatementInfo = { sql: string; count: number; bound: number; native: D1PreparedStatement };

// Count anonymous placeholders outside SQL strings, identifiers and comments.
// The guard checks the actual bind arguments as well as unbound statements.
function parameterCount(sql: string): number {
  const tokens = sql.match(/'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|--[^\n]*|\/\*[\s\S]*?\*\/|\?/g) ?? [];
  return tokens.filter((token) => token === '?').length;
}

function guardDatabase(db: Env['DB']) {
  const statements = new WeakMap<object, StatementInfo>();
  const violations: Array<{ count: number; sql: string }> = [];
  let maxBound = 0;
  let beforeFinalBatch: (() => Promise<void>) | undefined;

  function validate(info: StatementInfo, actual: number) {
    maxBound = Math.max(maxBound, actual);
    if (actual > PARAMETER_LIMIT || actual !== info.count) {
      violations.push({ count: actual, sql: info.sql.slice(0, 240) });
      throw new Error('fixture_d1_parameter_limit: ' + actual + ' bound, ' + info.count + ' placeholders');
    }
  }

  function wrap(native: D1PreparedStatement, sql: string, bound = 0): D1PreparedStatement {
    const info = { native, sql, count: parameterCount(sql), bound };
    const wrapped = new Proxy(native, {
      get(target, key) {
        if (key === 'bind') return (...values: unknown[]) => {
          validate(info, values.length);
          return wrap(target.bind(...values), sql, values.length);
        };
        if (key === 'all' || key === 'first' || key === 'run' || key === 'raw') {
          return (...args: unknown[]) => {
            validate(info, info.bound);
            return Reflect.apply(target[key], target, args);
          };
        }
        return Reflect.get(target, key, target);
      },
    });
    statements.set(wrapped, info);
    return wrapped;
  }

  const guarded = new Proxy(db, {
    get(target, key) {
      if (key === 'prepare') return (sql: string) => wrap(target.prepare(sql), sql);
      if (key === 'batch') return async (batch: D1PreparedStatement[]) => {
        const entries = batch.map((statement) => {
          const info = statements.get(statement);
          if (!info) throw new Error('fixture_untracked_batch_statement');
          validate(info, info.bound);
          return info;
        });
        if (entries.some((entry) => /UPDATE article_organizer_runs SET status='completed'/.test(entry.sql))) {
          await beforeFinalBatch?.();
        }
        return target.batch(entries.map((entry) => entry.native));
      };
      return Reflect.get(target, key, target);
    },
  }) as Env['DB'];

  return {
    db: guarded,
    violations,
    get maxBound() { return maxBound; },
    observeFinalBatch(callback?: () => Promise<void>) { beforeFinalBatch = callback; },
  };
}

type Fixture = {
  raw: Env['DB'];
  guard: ReturnType<typeof guardDatabase>;
  env: Env;
  sourceId: number;
  columnId: number;
};

async function withFixture(test: (fixture: Fixture) => Promise<void>) {
  const platform = await getPlatformProxy<Env>({
    configPath: 'wrangler.admin-local.toml',
    persist: false,
    remoteBindings: false,
  });
  try {
    const raw = platform.env.DB;
    const migrations = new URL('../migrations/', import.meta.url);
    const files = (await readdir(migrations)).filter((name) => name.endsWith('.sql')).sort();
    if (!files.length) throw new Error('No local D1 migrations found');
    for (const file of files) {
      const sql = await readFile(new URL(file, migrations), 'utf8');
      await raw.batch(unstable_splitSqlQuery(sql).map((query) => raw.prepare(query)));
    }
    const now = nowIso();
    const source = await raw.prepare(`INSERT INTO sources(source_key,name,base_url,lottery_id,license_status,access_status,is_enabled,created_at,updated_at)
      VALUES('organizer-parameter-fixture','本地测试来源','https://organizer.test','new_macau_mark_six','approved','allowed',1,?,?) RETURNING id`)
      .bind(now, now).first<{ id: number }>();
    if (!source) throw new Error('Missing fixture source');
    const columnId = await addColumn(raw, source.id, 0);
    await raw.prepare(`INSERT INTO archives(archive_date,lottery_id,updated_at) VALUES('2026-12-22','new_macau_mark_six',?)`).bind(now).run();
    await raw.prepare(`INSERT INTO collection_issue_state(lottery_id,issue_no,issue_epoch,latest_draw_issue,open_time,effective_at,observed_at,source,source_payload_hash,status,updated_at)
      VALUES('new_macau_mark_six',356,1,355,?,?,?,?,?,'confirmed',?)`).bind(now, now, now, 'fixture', 'fixture', now).run();
    const guard = guardDatabase(raw);
    await test({
      raw, guard, sourceId: source.id, columnId,
      env: { ...platform.env, DB: guard.db, CURRENT_ISSUE_API_URL: 'http://127.0.0.1:1/unavailable' },
    });
    expect(guard.violations).toEqual([]);
    expect(guard.maxBound).toBeLessThanOrEqual(PARAMETER_LIMIT);
  } finally {
    await platform.dispose();
  }
}

async function addColumn(db: Env['DB'], sourceId: number, index: number): Promise<number> {
  const now = nowIso();
  const row = await db.prepare(`INSERT INTO source_columns(source_id,column_key,name,list_url,rules_json,schedule_json,is_enabled,created_at,updated_at)
    VALUES(?,?,?,?,?,?,1,?,?) RETURNING id`)
    .bind(sourceId, 'column-' + index, '测试栏目' + index, 'https://organizer.test/list/' + index, '{}', '{}', now, now)
    .first<{ id: number }>();
  if (!row) throw new Error('Missing fixture column');
  return row.id;
}

function articleInsert(db: Env['DB'], sourceId: number, columnId: number, series: number, issue: number): D1PreparedStatement {
  const now = nowIso();
  const id = 'article-' + columnId + '-' + series + '-' + issue;
  const title = issue + '期：回归系列' + series;
  const body = title + '\n' + issue + '期 回归系列' + series + '：【' + (issue === 356 ? '3' : '7') + '尾】开 ' + (issue === 356 ? '??' : '07 准');
  return db.prepare(`INSERT INTO articles(lottery_id,source_id,archive_date,issue_no,source_article_id,title,body_html,body_text,source_url,collected_at,updated_at,content_hash,review_status,is_prediction,is_deleted,source_column_id)
    VALUES('new_macau_mark_six',?,?,?,?,?,?,?,?,?,?,?,'approved',1,0,?)`)
    .bind(sourceId, '2026-12-22', issue, id, title, '<p>' + body + '</p>', body,
      'https://organizer.test/' + id, now, now, 'hash-' + id, columnId);
}

async function seedHistory(fixture: Fixture, seriesCount: number, issueCount: number) {
  const statements: D1PreparedStatement[] = [];
  for (let series = 0; series < seriesCount; series++) {
    for (let issue = 357 - issueCount; issue <= 356; issue++) {
      statements.push(articleInsert(fixture.raw, fixture.sourceId, fixture.columnId, series, issue));
    }
  }
  for (let offset = 0; offset < statements.length; offset += 100) {
    await fixture.raw.batch(statements.slice(offset, offset + 100));
  }
}

// Exclude run logs and usage metrics, which legitimately record failed attempts.
// Include snapshots and complete checkpoint rows so partial progress is visible.
async function materializedState(db: Env['DB']) {
  const tables = [
    ['article_organizer_series', 'id'],
    ['article_organizer_records', 'id'],
    ['article_organizer_frequency', 'series_id,number'],
    ['article_organizer_evidence', 'id'],
    ['article_organizer_evidence_snapshots', 'id'],
    ['article_organizer_inputs', 'article_id'],
    ['article_organizer_scope', 'id'],
    ['article_organizer_run_changes', 'id'],
  ];
  const state: Record<string, { count: number; digest: string }> = {};
  for (const [table, order] of tables) {
    const rows = await db.prepare(`SELECT * FROM ` + table + ' ORDER BY ' + order).all();
    const values = rows.results ?? [];
    state[table] = { count: values.length, digest: createHash('sha256').update(JSON.stringify(values)).digest('hex') };
  }
  return state;
}

async function assertIntegrity(db: Env['DB']) {
  for (const query of [
    `SELECT series_id,issue_key FROM article_organizer_records GROUP BY series_id,issue_key HAVING COUNT(*)>1`,
    `SELECT series_id,number FROM article_organizer_frequency GROUP BY series_id,number HAVING COUNT(*)>1`,
    `SELECT record_id,evidence_hash FROM article_organizer_evidence_snapshots GROUP BY record_id,evidence_hash HAVING COUNT(*)>1`,
  ]) {
    expect((await db.prepare(query).all()).results).toEqual([]);
  }
  // The per-series cache contains the current issue's prediction only.
  // Historical records remain available for verification and must not contribute.
  const mismatches = await db.prepare(`WITH expected AS (
      SELECT DISTINCT r.series_id,CAST(j.value AS INTEGER) AS number,1 AS count
      FROM article_organizer_records r,json_each(r.numbers_json) j
      WHERE r.mark='prediction' AND r.issue_no=(
        SELECT issue_no FROM collection_issue_state WHERE lottery_id='new_macau_mark_six' AND status='confirmed'
      )
    ), actual AS (
      SELECT series_id,number,count FROM article_organizer_frequency WHERE count>0
    )
    SELECT * FROM (SELECT * FROM expected EXCEPT SELECT * FROM actual)
    UNION ALL SELECT * FROM (SELECT * FROM actual EXCEPT SELECT * FROM expected)`).all();
  expect(mismatches.results).toEqual([]);
}

describe('article organizer D1 parameter boundaries and recovery', () => {
  it('blocks unverified legacy writers and admits only one run after verified retirement', async () => {
    await withFixture(async (fixture) => {
      await seedHistory(fixture, 2, 3);
      await fixture.raw.prepare(`INSERT INTO article_organizer_runs(run_id,mode,status,current_issue,started_at)
        VALUES('stale-fixture','manual','running',355,'2000-01-01T00:00:00.000Z')`).run();
      const original = await fixture.raw.prepare("SELECT * FROM article_organizer_runs WHERE run_id='stale-fixture'").first();
      if (!original) throw new Error('Missing legacy fixture');
      const before = await materializedState(fixture.raw);
      const blocked = await Promise.all([organizeArticles(fixture.env, 'manual'), organizeArticles(fixture.env, 'manual')]);
      expect(blocked).toHaveLength(2);
      for (const result of blocked) expect(result).toMatchObject({ completed: false, error: 'article_organizer_legacy_writer_unverified' });
      expect(await materializedState(fixture.raw)).toEqual(before);
      expect(await fixture.raw.prepare("SELECT * FROM article_organizer_runs WHERE run_id='stale-fixture'").first()).toEqual(original);
      // The fixture simulates an operator who verified the old writer drained
      // and its version cannot resume. Production requires external evidence.
      const retirement = await fixture.raw.prepare(`UPDATE article_organizer_runs SET status='failed',finished_at=?,error=?
        WHERE run_id='stale-fixture' AND mode='manual' AND status='running' AND current_issue=355
          AND started_at='2000-01-01T00:00:00.000Z' AND finished_at IS NULL AND error IS NULL
          AND (SELECT COUNT(*) FROM article_organizer_runs WHERE status='running')=1`)
        .bind(nowIso(), 'local fixture verified drain and disabled version').run();
      expect(retirement.meta.changes).toBe(1);
      const results = await Promise.all([organizeArticles(fixture.env, 'manual'), organizeArticles(fixture.env, 'manual')]);
      expect(results.filter((result) => result.completed)).toHaveLength(1);
      expect(results.filter((result) => result.error === 'article_organizer_already_running')).toHaveLength(1);
      const stale = await fixture.raw.prepare(`SELECT * FROM article_organizer_runs WHERE run_id='stale-fixture'`).first();
      expect(stale).toMatchObject({ ...original, status: 'failed', error: 'local fixture verified drain and disabled version', finished_at: expect.any(String) });
      await assertIntegrity(fixture.raw);
    });
  }, 120_000);

  it('organizes and incrementally revisits more than 1000 articles within the binding limit', async () => {
    await withFixture(async ({ raw, guard, env, ...rest }) => {
      await seedHistory({ raw, guard, env, ...rest }, 101, 10);
      const initial = await organizeArticles(env, 'manual');
      expect(initial, initial.error).toMatchObject({ completed: true, articleCount: 1010, seriesCount: 101 });
      await assertIntegrity(raw);
      const before = await materializedState(raw);
      expect(before.article_organizer_inputs.count).toBe(1010);
      expect(before.article_organizer_evidence_snapshots.count).toBeGreaterThan(0);

      await new Promise((resolve) => setTimeout(resolve, 10));
      // Every row becomes dirty, forcing the incremental article-id and series-key lookups.
      await new Promise((resolve) => setTimeout(resolve, 10));
      await raw.prepare(`UPDATE articles SET body_text=replace(body_text,'7尾','8尾'),
        body_html=replace(body_html,'7尾','8尾'),content_hash=content_hash || '-updated',
        updated_at=?`).bind(nowIso()).run();
      const incremental = await organizeArticles(env, 'manual');
      if (!incremental.completed) {
        // A failed read must not commit new checkpoints or alter the prior history.
        expect.soft(await materializedState(raw)).toEqual(before);
        // A full reprocess is a local recovery path after an oversized incremental read.
        // Keep the original incremental success assertion below so the defect remains visible.
        const recovered = await organizeArticles(env, 'reprocess');
        expect.soft(recovered, recovered.error).toMatchObject({ completed: true, articleCount: 1010, seriesCount: 101 });
        if (recovered.completed) {
          await assertIntegrity(raw);
          const recoveredInputs = await raw.prepare("SELECT COUNT(*) AS count FROM article_organizer_inputs WHERE content_hash LIKE '%-updated'")
            .first<{ count: number }>();
          expect.soft(recoveredInputs?.count).toBe(1010);
        }
      }
      expect(incremental, incremental.error + ' ' + JSON.stringify(guard.violations))
        .toMatchObject({ completed: true, articleCount: 1010, seriesCount: 101 });
      await assertIntegrity(raw);
      const checkpoint = await raw.prepare(`SELECT COUNT(*) AS count FROM article_organizer_inputs WHERE content_hash LIKE '%-updated'`).first<{ count: number }>();
      expect(checkpoint?.count).toBe(1010);
      const committed = await materializedState(raw);
      expect((await organizeArticles(env, 'manual')).completed).toBe(true);
      expect(await materializedState(raw)).toEqual(committed);
    });
  }, 180_000);

  it('bounds source/column pair lookups at 51 distinct pairs', async () => {
    await withFixture(async ({ raw, env, sourceId, columnId, guard }) => {
      const statements = [articleInsert(raw, sourceId, columnId, 0, 356)];
      for (let index = 1; index < 51; index++) {
        const nextColumn = await addColumn(raw, sourceId, index);
        statements.push(articleInsert(raw, sourceId, nextColumn, index, 356));
      }
      await raw.batch(statements);
      const result = await organizeArticles(env, 'manual');
      expect(result, result.error + ' ' + JSON.stringify(guard.violations))
        .toMatchObject({ completed: true, articleCount: 51, seriesCount: 51 });
      await assertIntegrity(raw);
    });
  }, 120_000);

  it('restores prior history and checkpoints after a late SQLite failure, then retries once', async () => {
    await withFixture(async (fixture) => {
      const { raw, env, guard } = fixture;
      await seedHistory(fixture, 2, 3);
      const initial = await organizeArticles(env, 'manual');
      expect(initial, initial.error).toMatchObject({ completed: true });
      await assertIntegrity(raw);
      const before = await materializedState(raw);
      const beforeCheckpoints = (await raw.prepare('SELECT * FROM article_organizer_inputs ORDER BY article_id').all()).results;
      expect(before.article_organizer_records.count).toBeGreaterThan(0);
      expect(before.article_organizer_frequency.count).toBeGreaterThan(0);
      expect(before.article_organizer_evidence_snapshots.count).toBeGreaterThan(0);

      const changed = await raw.prepare(`SELECT id FROM articles WHERE issue_no=355 ORDER BY id LIMIT 1`).first<{ id: number }>();
      if (!changed) throw new Error('Missing historical article');
      await new Promise((resolve) => setTimeout(resolve, 10));
      await raw.prepare(`UPDATE articles SET body_text=replace(body_text,'7尾','8尾'),
        body_html=replace(body_html,'7尾','8尾'),content_hash='changed-history',
        updated_at=? WHERE id=?`).bind(nowIso(), changed.id).run();
      // Fail the final transaction. Checkpoints must still be at their prior values before it commits.
      await raw.prepare(`CREATE TRIGGER fixture_fail_completion BEFORE UPDATE OF status ON article_organizer_runs
        WHEN NEW.status='completed' BEGIN SELECT RAISE(ABORT,'fixture_late_failure'); END`).run();
      let sawPriorCheckpoint = false;
      guard.observeFinalBatch(async () => {
        const row = await raw.prepare('SELECT content_hash FROM article_organizer_inputs WHERE article_id=?')
          .bind(changed.id).first<{ content_hash: string }>();
        sawPriorCheckpoint = Boolean(row && row.content_hash !== 'changed-history');
      });
      const failed = await organizeArticles(env, 'manual');
      guard.observeFinalBatch();
      const restored = await materializedState(raw);
      const restoredCheckpoints = (await raw.prepare('SELECT * FROM article_organizer_inputs ORDER BY article_id').all()).results;
      const status = await raw.prepare('SELECT status FROM article_organizer_runs WHERE run_id=?')
        .bind(failed.runId).first<{ status: string }>();
      await raw.prepare('DROP TRIGGER fixture_fail_completion').run();
      const retry = await organizeArticles(env, 'manual');
      const afterRetry = await materializedState(raw);
      const repeat = await organizeArticles(env, 'manual');

      expect(sawPriorCheckpoint).toBe(true);
      expect(failed).toMatchObject({ completed: false });
      expect(failed.error).toContain('fixture_late_failure');
      expect(status?.status).toBe('failed');
      expect.soft(restoredCheckpoints).toEqual(beforeCheckpoints);
      expect.soft(restored).toEqual(before);
      expect(retry, retry.error).toMatchObject({ completed: true });
      expect(repeat, repeat.error).toMatchObject({ completed: true });
      expect(await materializedState(raw)).toEqual(afterRetry);
      const checkpoint = await raw.prepare('SELECT content_hash FROM article_organizer_inputs WHERE article_id=?')
        .bind(changed.id).first<{ content_hash: string }>();
      expect(checkpoint?.content_hash).toBe('changed-history');
      await assertIntegrity(raw);

      // Exercise the actual SQLite uniqueness constraints, not only GROUP BY checks.
      await expect(raw.prepare(`INSERT INTO article_organizer_records
        (series_id,issue_no,issue_key,mark,updated_at)
        SELECT series_id,issue_no,issue_key,mark,updated_at FROM article_organizer_records LIMIT 1`).run())
        .rejects.toThrow(/UNIQUE|constraint/i);
      await expect(raw.prepare(`INSERT INTO article_organizer_frequency
        (series_id,gameplay,sub_play,direction,number,count,updated_at)
        SELECT series_id,gameplay,sub_play,direction,number,count,updated_at FROM article_organizer_frequency LIMIT 1`).run())
        .rejects.toThrow(/UNIQUE|constraint/i);
    });
  }, 120_000);
});
