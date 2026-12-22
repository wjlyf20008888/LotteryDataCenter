import { readdir, readFile } from 'node:fs/promises';
import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import { getPlatformProxy, unstable_splitSqlQuery, type PlatformProxy } from 'wrangler';
import { nowIso, type Env } from '../src/domain';
import { getArticleOrganizerData, organizeArticles } from '../src/article-organizer';

type Counter = { prepared: number; calls: number; rowsRead: number; rowsWritten: number; startedAt: number };

function addMeta(counter: Counter, result: unknown): void {
  const meta = result && typeof result === 'object' && 'meta' in result
    ? (result as { meta?: { rows_read?: unknown; rows_written?: unknown } }).meta
    : undefined;
  counter.rowsRead += Number(meta?.rows_read ?? 0);
  counter.rowsWritten += Number(meta?.rows_written ?? 0);
  counter.calls += 1;
}

function instrumentStatement(statement: unknown, counter: Counter): unknown {
  return new Proxy(statement as object, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (property === 'bind') return (...args: unknown[]) => instrumentStatement((value as (...values: unknown[]) => unknown)(...args), counter);
      if (property === 'run' || property === 'all' || property === 'first' || property === 'raw') {
        return async (...args: unknown[]) => {
          const result = await (value as (...values: unknown[]) => Promise<unknown>)(...args);
          addMeta(counter, result);
          return result;
        };
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function instrumentDatabase(db: Env['DB'], counter: Counter): Env['DB'] {
  return new Proxy(db as object, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (property === 'prepare') return (sql: string) => {
        counter.prepared += 1;
        return instrumentStatement((value as (query: string) => unknown).call(target, sql), counter);
      };
      if (property === 'batch') return async (statements: unknown[]) => {
        const result = await (value as (items: unknown[]) => Promise<unknown[]>).call(target, statements);
        for (const item of result) addMeta(counter, item);
        return result;
      };
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as Env['DB'];
}

function measure(env: Env, operation: string): Promise<{ operation: string; queries: number; prepared: number; rowsRead: number; rowsWritten: number; elapsedMs: number; completed: boolean }> {
  const counter: Counter = { prepared: 0, calls: 0, rowsRead: 0, rowsWritten: 0, startedAt: Date.now() };
  return organizeArticles({ ...env, DB: instrumentDatabase(env.DB, counter) }, 'manual').then((result) => ({
    operation,
    queries: counter.calls,
    prepared: counter.prepared,
    rowsRead: counter.rowsRead,
    rowsWritten: counter.rowsWritten,
    elapsedMs: Date.now() - counter.startedAt,
    completed: result.completed,
  }));
}

async function measurePage(env: Env): Promise<{ operation: string; queries: number; prepared: number; rowsRead: number; rowsWritten: number; elapsedMs: number; completed: boolean }> {
  const counter: Counter = { prepared: 0, calls: 0, rowsRead: 0, rowsWritten: 0, startedAt: Date.now() };
  await getArticleOrganizerData({ ...env, DB: instrumentDatabase(env.DB, counter) }, new URLSearchParams());
  return { operation: 'organizer_page', queries: counter.calls, prepared: counter.prepared, rowsRead: counter.rowsRead, rowsWritten: counter.rowsWritten, elapsedMs: Date.now() - counter.startedAt, completed: true };
}

describe('article organizer local resource regression', () => {
  let platform: PlatformProxy<Env> | undefined;
  let env: Env;
  let sourceId: number;
  let columnId: number;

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
      VALUES('performance-test','性能隔离来源','https://performance.test','new_macau_mark_six','approved','allowed',1,?,?) RETURNING id`).bind(now, now).first<{ id: number }>();
    sourceId = Number(source?.id);
    const column = await env.DB.prepare(`INSERT INTO source_columns(source_id,column_key,name,list_url,rules_json,schedule_json,is_enabled,created_at,updated_at)
      VALUES(?,?,?,?,?,?,1,?,?) RETURNING id`).bind(sourceId, 'performance-column', '性能隔离栏目', 'https://performance.test/list', '{}', '{}', now, now).first<{ id: number }>();
    columnId = Number(column?.id);
    await env.DB.prepare(`INSERT INTO archives(archive_date,lottery_id,updated_at) VALUES(?,?,?)`).bind('2026-12-22', 'new_macau_mark_six', now).run();
    await env.DB.prepare(`INSERT INTO collection_issue_state(lottery_id,issue_no,issue_epoch,latest_draw_issue,open_time,effective_at,observed_at,source,source_payload_hash,status,updated_at)
      VALUES('new_macau_mark_six',356,1,355,?,?,?,?,?,'confirmed',?)`).bind(now, now, now, 'test', 'performance', now).run();
    const statements: D1PreparedStatement[] = [];
    for (let series = 0; series < 100; series += 1) {
      for (let issue = 347; issue <= 356; issue += 1) {
        const number = (series + issue) % 49 + 1;
        const sourceArticleId = `series-${series}-issue-${issue}`;
        const body = `${issue}期：性能系列${series}\n${issue}期 性能系列${series}：【${number}尾】开 ${issue === 356 ? '??' : String(number).padStart(2, '0')}`;
        statements.push(env.DB.prepare(`INSERT INTO articles(lottery_id,source_id,archive_date,issue_no,source_article_id,title,body_html,body_text,source_url,collected_at,updated_at,content_hash,review_status,is_prediction,is_deleted,source_column_id)
          VALUES('new_macau_mark_six',?,?,?,?,?,?,?,?,?,?,?,'approved',1,0,?)`).bind(sourceId, '2026-12-22', issue, sourceArticleId, `${issue}期：性能系列${series}`, `<p>${body}</p>`, body, `https://performance.test/${sourceArticleId}`, now, now, `hash-${sourceArticleId}`, columnId));
      }
    }
    for (let offset = 0; offset < statements.length; offset += 400) await env.DB.batch(statements.slice(offset, offset + 400));
  }, 30_000);

  afterAll(async () => { await platform?.dispose(); });

  it('keeps unchanged and small-change work proportional to affected material', async () => {
    const first = await measure(env, 'initial_1000');
    const unchanged = await measure(env, 'unchanged_1000');
    expect(first.completed).toBe(true);
    expect(unchanged.completed).toBe(true);
    expect(unchanged.rowsRead).toBeLessThan(first.rowsRead);
    expect(unchanged.rowsWritten).toBeLessThan(first.rowsWritten);

    const one = await env.DB.prepare(`SELECT id FROM articles WHERE source_column_id=? ORDER BY id LIMIT 1`).bind(columnId).first<{ id: number }>();
    await env.DB.prepare('UPDATE articles SET body_text=?,body_html=?,content_hash=?,updated_at=? WHERE id=?')
      .bind('356期：性能系列0\n356期 性能系列0：【49尾】开 ??', '<p>changed</p>', 'changed-performance-hash', nowIso(), Number(one?.id)).run();
    const updated = await measure(env, 'update_1');
    expect(updated.completed).toBe(true);
    expect(updated.rowsRead).toBeLessThan(first.rowsRead);
    expect(updated.rowsWritten).toBeLessThan(first.rowsWritten);

    const addedIds: number[] = [];
    for (let series = 0; series < 10; series += 1) {
      const inserted = await env.DB.prepare(`INSERT INTO articles(lottery_id,source_id,archive_date,issue_no,source_article_id,title,body_html,body_text,source_url,collected_at,updated_at,content_hash,review_status,is_prediction,is_deleted,source_column_id)
        VALUES('new_macau_mark_six',?,?,?,?,?,?,?,?,?,?,?,'approved',1,0,?) RETURNING id`).bind(sourceId, '2026-12-22', 356, `added-${series}`, `356期：性能系列${series}`, '<p>new</p>', `356期：性能系列${series}\n356期 性能系列${series}：【1尾】开 ??`, `https://performance.test/added-${series}`, nowIso(), nowIso(), `added-${series}`, columnId).first<{ id: number }>();
      addedIds.push(Number(inserted?.id));
    }
    const added = await measure(env, 'add_10');
    expect(added.completed).toBe(true);
    expect(added.rowsRead).toBeLessThan(first.rowsRead);
    await env.DB.batch(addedIds.map((id) => env.DB.prepare('UPDATE articles SET is_deleted=1,updated_at=? WHERE id=?').bind(nowIso(), id)));
    const deleted = await measure(env, 'delete_10');
    expect(deleted.completed).toBe(true);
    expect(deleted.rowsRead).toBeLessThan(first.rowsRead);
    await env.DB.prepare(`UPDATE collection_issue_state SET issue_no=357,latest_draw_issue=356,effective_at=?,updated_at=? WHERE lottery_id='new_macau_mark_six'`).bind(nowIso(), nowIso()).run();
    const issueSwitch = await measure(env, 'current_issue_switch');
    expect(issueSwitch.completed).toBe(true);
    const page = await measurePage(env);
    expect(page.completed).toBe(true);

    console.log(JSON.stringify({ benchmark: [first, unchanged, updated, added, deleted, issueSwitch, page], note: 'rowsRead/rowsWritten are local D1 metadata from the isolated test database, not Cloudflare account billing.' }));
  }, 60_000);
});
