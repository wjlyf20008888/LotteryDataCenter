import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/domain';
import { handleCommentRunnerApi } from '../src/comment-runner-api';
import { JINNIU_BASE_URL } from '../../collector/src/parsing/jinniu-rules';

vi.mock('../src/collector', () => ({ storeImageFromResponse: vi.fn() }));

type Observation = { sql: string; params: SQLInputValue[]; read: number; written: number };
class Statement {
  params: SQLInputValue[] = [];
  constructor(readonly owner: LocalD1, readonly sql: string) {}
  bind(...params: SQLInputValue[]) { this.params = params; return this; }
  async first(): Promise<never> { throw new Error('first() has no D1 metadata'); }
  execute(readOnly = false) {
    const statement = this.owner.sqlite.prepare(this.sql);
    const results = readOnly ? statement.all(...this.params) : [];
    const written = readOnly ? 0 : Number(statement.run(...this.params).changes);
    // Synthetic D1 metadata tests accounting only, not actual D1 scan costs.
    const read = 7;
    if (!this.sql.includes('resource_usage_events')) this.owner.observations.push({ sql: this.sql, params: this.params, read, written });
    return { success: true, results, meta: { changes: written, rows_read: read, rows_written: written } };
  }
  async all() { return this.execute(true); }
  async run() { return this.execute(); }
}
class LocalD1 {
  observations: Observation[] = [];
  failSql = '';
  constructor(readonly sqlite: DatabaseSync) {}
  prepare(sql: string) { return new Statement(this, sql); }
  async batch(statements: Statement[]) {
    this.sqlite.exec('BEGIN IMMEDIATE');
    try {
      const results = statements.map((s) => {
        if (this.failSql && s.sql.includes(this.failSql)) throw new Error('injected batch failure');
        return s.execute();
      });
      this.sqlite.exec('COMMIT');
      return results;
    } catch (error) { this.sqlite.exec('ROLLBACK'); throw error; }
  }
}

const listUrl = new URL('pinglun.html', JINNIU_BASE_URL).href;
let sqlite: DatabaseSync, db: LocalD1, env: Env;
beforeEach(() => {
  sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE sources(id INTEGER PRIMARY KEY,base_url TEXT,is_enabled INTEGER,license_status TEXT);
    CREATE TABLE source_columns(id INTEGER PRIMARY KEY,source_id INTEGER,column_key TEXT,list_url TEXT,is_enabled INTEGER);
    CREATE TABLE images(id INTEGER PRIMARY KEY,sha256 TEXT UNIQUE,source_url TEXT,is_deleted INTEGER DEFAULT 0);
    CREATE TABLE collection_issue_state(lottery_id TEXT PRIMARY KEY,issue_no INTEGER,issue_epoch INTEGER,status TEXT);
    CREATE TABLE collection_write_assertions(assertion_id INTEGER PRIMARY KEY CHECK(assertion_id=1),ok INTEGER NOT NULL CHECK(ok=1));
    CREATE TABLE resource_usage_events(id INTEGER PRIMARY KEY,operation TEXT,started_at TEXT,finished_at TEXT,rows_read INTEGER,rows_written INTEGER,query_count INTEGER,status TEXT,detail_json TEXT);`);
  sqlite.exec(readFileSync(new URL('../migrations/0019_jinniu_comments.sql', import.meta.url), 'utf8'));
  sqlite.exec(readFileSync(new URL('../migrations/0022_comment_retention.sql', import.meta.url), 'utf8'));
  sqlite.exec("INSERT INTO collection_issue_state VALUES('new_macau_mark_six',349,3,'confirmed')");
  sqlite.prepare("INSERT INTO sources VALUES(1,?,1,'approved'),(3,?,1,'approved')").run(JINNIU_BASE_URL, JINNIU_BASE_URL);
  sqlite.prepare("INSERT INTO source_columns VALUES(2,1,'多说评论',?,1),(4,3,'多说评论',?,1)").run(listUrl, listUrl);
  db = new LocalD1(sqlite);
  env = { DB: db, WORKER_ENVIRONMENT: 'preview', COLLECTOR_INGEST_TOKEN: 'test-only',
    IMAGE_ALLOWED_HOSTS: 'images.example' } as unknown as Env;
});
afterEach(() => sqlite.close());

async function post(path: string, body: unknown) {
  const url = new URL('https://worker.example/api/collector/comments/' + path);
  const response = await handleCommentRunnerApi(new Request(url, {
    method: 'POST', headers: { authorization: 'Bearer test-only', 'content-type': 'application/json' }, body: JSON.stringify(body),
  }), env, url);
  return { status: response.status, body: await response.json() as Record<string, any> };
}
async function claim(slot = 'comments:manual:1') {
  const r = await post('claim', { mode: 'claim', trigger: 'manual', workerId: 'test', runId: 'client',
    sourceId: 1, columnId: 2, slotKey: slot });
  expect(r.status).toBe(200);
  return { ...r.body.claims[0], sourceId: 1, columnId: 2, slotKey: slot };
}
const draft = (id: string, parent?: string) => ({ sourceCommentId: id, replyToSourceCommentId: parent,
  identityKind: 'native-id', author: '作者', postedAt: '2026-12-16T00:00:00.000Z',
  bodyText: '349期', sourceUrl: listUrl, imageUrls: [] });
function payload(lease: Awaited<ReturnType<typeof claim>>, comments: unknown[]) {
  return { ...lease, currentIssue: 349, status: 'completed', comments, images: [],
    cursor: { schemaVersion: 1, pageUrl: listUrl },
    statistics: { pagesScanned: 1, discovered: comments.length, deduplicated: 0 } };
}
function eventCount() { return Number(sqlite.prepare('SELECT count(*) AS n FROM resource_usage_events').get()!.n); }
function planFor(prefix: string) {
  const query = db.observations.find((o) => o.sql.startsWith(prefix))!;
  expect(query).toBeDefined();
  return sqlite.prepare('EXPLAIN QUERY PLAN ' + query.sql).all(...query.params).map((r) => String(r.detail)).join('\n');
}
async function measured(path: string, body: unknown, operation: string) {
  const count = eventCount(), start = db.observations.length;
  const response = await post(path, body);
  const observations = db.observations.slice(start);
  expect(eventCount()).toBe(count + 1);
  const event = sqlite.prepare('SELECT * FROM resource_usage_events ORDER BY id DESC LIMIT 1').get()!;
  expect(event.operation).toBe(operation);
  expect(event.rows_read).toBe(observations.reduce((n, o) => n + o.read, 0));
  expect(event.rows_written).toBe(observations.reduce((n, o) => n + o.written, 0));
  expect(event.query_count).toBe(observations.length);
  expect(JSON.parse(String(event.detail_json)).unreportedSqlStatements).toBe(0);
  expect(JSON.parse(String(event.detail_json)).queryCalls).toBeGreaterThan(0);
  return response;
}

describe('bounded comment runner D1 reads', () => {
  it('accounts for preliminary reads and batches once, including lookup and idempotent replay', async () => {
    const claimed = await measured('claim', { mode: 'claim', trigger: 'manual', workerId: 'test', runId: 'client',
      sourceId: 1, columnId: 2, slotKey: 'comments:manual:1' }, 'comments.runner.claim');
    const lease = { ...claimed.body.claims[0], sourceId: 1, columnId: 2, slotKey: 'comments:manual:1' };
    const data = payload(lease, [draft('child', 'parent'), draft('parent')]);
    expect((await measured('commit', data, 'comments.runner.commit')).body.inserted).toBe(2);
    expect((await measured('commit', data, 'comments.runner.commit')).body.inserted).toBe(2);
    const next = await claim('comments:manual:2');
    sqlite.exec("INSERT INTO images VALUES(1,'sha','https://example.test/a.png',0)");
    sqlite.exec("INSERT INTO comment_images SELECT id,1,0 FROM collection_comments WHERE comment_key='native:child'");
    const lookup = await measured('claim', { ...next, mode: 'lookup', keys: ['native:child', 'native:missing'] }, 'comments.runner.lookup');
    expect(lookup.body.existingComments).toMatchObject([{ commentKey: 'native:child', imageUrls: ['https://example.test/a.png'] }]);
    expect((await measured('claim', { ...next, mode: 'lookup', keys: [] }, 'comments.runner.lookup')).body.existingKeys).toEqual([]);
  });

  it('resolves only batch keys through indexes and preserves missing, self and scoped parents', async () => {
    const insert = sqlite.prepare(`INSERT INTO collection_comments(source_id,column_id,source_comment_id,identity_kind,comment_key,
      author,posted_at,body_text,category,source_url,content_hash,created_at,updated_at)
      VALUES(?,?,?,'native-id',?,'a','t','b','unknown','u','h','t','t')`);
    sqlite.exec('BEGIN');
    for (let i = 0; i < 12000; i++) insert.run(1, 2, String(i), 'native:' + i);
    insert.run(3, 4, 'foreign', 'native:foreign');
    sqlite.exec('COMMIT');
    const lease = await claim();
    const comments = [draft('new-child', 'new-parent'), draft('new-parent'), draft('self', 'self'),
      draft('missing', 'absent'), draft('foreign-child', 'foreign')];
    expect((await post('commit', payload(lease, comments))).body.inserted).toBe(5);
    const rows = sqlite.prepare(`SELECT c.comment_key AS child,p.comment_key AS parent FROM collection_comments c
      LEFT JOIN collection_comments p ON p.id=c.reply_to_id WHERE c.source_id=1 AND c.comment_key IN
      ('native:new-child','native:self','native:missing','native:foreign-child')`).all();
    expect(rows).toEqual(expect.arrayContaining([
      { child: 'native:new-child', parent: 'native:new-parent' }, { child: 'native:self', parent: null },
      { child: 'native:missing', parent: null }, { child: 'native:foreign-child', parent: null },
    ]));
    const linking = db.observations.find((o) => o.sql.startsWith('WITH refs(k,p)'))!;
    const plan = sqlite.prepare('EXPLAIN QUERY PLAN ' + linking.sql).all(...linking.params).map((r) => String(r.detail)).join('\n');
    expect(plan).toMatch(/SEARCH child USING .*comment_key=\?/);
    expect(plan).toMatch(/SEARCH parent USING .*source_comment_id=\?/);
    expect(plan).toMatch(/SEARCH collection_comments USING INTEGER PRIMARY KEY/);
    expect(plan).not.toMatch(/SCAN child\b/);
    const next = await claim('comments:manual:2');
    expect((await post('commit', payload(next, comments))).body).toMatchObject({ inserted: 0, updated: 0, deduplicated: 5 });
    const child = sqlite.prepare("SELECT reply_to_id FROM collection_comments WHERE source_id=1 AND comment_key='native:new-child'").get();
    expect(child!.reply_to_id).not.toBeNull();
  });

  it('uses keyed comment and image lookups during lookup and commit', async () => {
    const first = await claim();
    expect((await post('commit', payload(first, [draft('one')]))).status).toBe(200);
    sqlite.exec("INSERT INTO images VALUES(1,'sha','https://images.example/picture.png',0)");
    sqlite.exec('INSERT INTO comment_images SELECT id,1,0 FROM collection_comments');
    const next = await claim('comments:manual:2');
    expect((await post('claim', { ...next, mode: 'lookup', keys: ['native:one'] })).body.existingKeys).toEqual(['native:one']);
    const comment = { ...draft('one'), imageUrls: ['https://images.example/picture.png'] };
    expect((await post('commit', payload(next, [comment]))).body).toMatchObject({ inserted: 0, updated: 0 });
    expect(planFor('SELECT comment_key AS commentKey,content_hash AS contentHash,like_count'))
      .toMatch(/SEARCH collection_comments USING .*comment_key=\?/);
    expect(planFor('SELECT id,comment_key AS commentKey,content_hash'))
      .toMatch(/SEARCH collection_comments USING .*comment_key=\?/);
    for (const prefix of ['SELECT c.comment_key AS commentKey,i.source_url', 'SELECT c.comment_key AS commentKey,i.sha256']) {
      const plan = planFor(prefix);
      expect(plan).toMatch(/SEARCH c USING .*comment_key=\?/);
      expect(plan).toMatch(/SEARCH ci USING .*comment_id=\?/);
      expect(plan).toMatch(/SEARCH i USING INTEGER PRIMARY KEY/);
    }
  });

  it('rolls back comment links, state and cursor together when a late batch statement fails', async () => {
    const lease = await claim();
    db.failSql = 'UPDATE comment_sync_runs SET status=?';
    expect((await post('commit', payload(lease, [draft('child', 'parent'), draft('parent')]))).status).toBe(409);
    expect(sqlite.prepare('SELECT count(*) AS n FROM collection_comments').get()!.n).toBe(0);
    expect(sqlite.prepare('SELECT status FROM comment_sync_state').get()!.status).toBe('running');
    expect(sqlite.prepare('SELECT status FROM comment_sync_runs').get()!.status).toBe('running');
    expect(sqlite.prepare('SELECT count(*) AS n FROM collection_write_assertions').get()!.n).toBe(0);
    const event = sqlite.prepare('SELECT * FROM resource_usage_events ORDER BY id DESC LIMIT 1').get()!;
    const detail = JSON.parse(String(event.detail_json));
    expect(event.operation).toBe('comments.runner.commit');
    expect(event.status).toBe('failed');
    expect(detail.unreportedSqlStatements).toBeGreaterThan(1);
    expect(event.rows_read).toBe((Number(event.query_count) - detail.unreportedSqlStatements) * 7);
  });
});
