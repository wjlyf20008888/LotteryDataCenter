import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/domain';
import { handleCommentRunnerApi, isCommentRunnerActive, isCommentRunnerScheduledEnabled } from '../src/comment-runner-api';
import { JINNIU_BASE_URL } from '../../collector/src/parsing/jinniu-rules';

const mocks = vi.hoisted(() => ({ store: vi.fn() }));
vi.mock('../src/collector', () => ({
  storeImage: vi.fn(),
  storeImageFromResponse: mocks.store,
}));

class LocalStatement {
  params: SQLInputValue[] = [];
  constructor(readonly db: DatabaseSync, readonly sql: string, readonly log: string[]) {}
  bind(...args: SQLInputValue[]) { this.params = args; return this; }
  execute() {
    this.log.push(this.sql);
    const result = this.db.prepare(this.sql).run(...this.params);
    return { success: true, meta: { changes: Number(result.changes), rows_read: 0, rows_written: Number(result.changes) } };
  }
  async run() { return this.execute(); }
  async first() { this.log.push(this.sql); return this.db.prepare(this.sql).get(...this.params) ?? null; }
  async all() {
    this.log.push(this.sql);
    return { success: true, results: this.db.prepare(this.sql).all(...this.params), meta: { changes: 0, rows_read: 0, rows_written: 0 } };
  }
}
class LocalD1 {
  log: string[] = [];
  constructor(readonly db: DatabaseSync) {}
  prepare(sql: string) { return new LocalStatement(this.db, sql, this.log); }
  async batch(statements: LocalStatement[]) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = statements.map((s) => s.execute());
      this.db.exec('COMMIT');
      return result;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
}
const listUrl = new URL('pinglun.html', JINNIU_BASE_URL).href;
const imageUrl = 'https://images.example/picture.png';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR1kAAAAASUVORK5CYII=', 'base64');
const imageHash = createHash('sha256').update(png).digest('hex');
const draft = (id = '1', text = '349期 特码') => ({
  sourceCommentId: id, identityKind: 'native-id', author: '作者', postedAt: '2026-12-16T00:00:00.000Z',
  bodyText: text, imageUrls: [] as string[], sourceUrl: listUrl,
});
const image = { url: imageUrl, sha256: imageHash, contentType: 'image/png', base64: png.toString('base64') };
let db: DatabaseSync, local: LocalD1, env: Env & { COMMENT_RUNNER_ACTIVE?: string };

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  db.exec("PRAGMA foreign_keys=ON; CREATE TABLE sources(id INTEGER PRIMARY KEY,base_url TEXT,is_enabled INTEGER,license_status TEXT); CREATE TABLE source_columns(id INTEGER PRIMARY KEY,source_id INTEGER,column_key TEXT,list_url TEXT,is_enabled INTEGER); CREATE TABLE images(id INTEGER PRIMARY KEY,sha256 TEXT UNIQUE,source_url TEXT,is_deleted INTEGER DEFAULT 0); CREATE TABLE collection_issue_state(lottery_id TEXT PRIMARY KEY,issue_no INTEGER,issue_epoch INTEGER,status TEXT); CREATE TABLE collection_write_assertions(assertion_id INTEGER PRIMARY KEY CHECK(assertion_id=1),ok INTEGER NOT NULL CHECK(ok=1)); CREATE TABLE comment_scheduler_control(id INTEGER PRIMARY KEY,enabled INTEGER,updated_at TEXT,updated_by TEXT,last_result TEXT,last_error TEXT); CREATE TABLE resource_usage_events(id INTEGER PRIMARY KEY,operation TEXT,started_at TEXT,finished_at TEXT,rows_read INTEGER,rows_written INTEGER,query_count INTEGER,status TEXT,detail_json TEXT);");
  db.exec(readFileSync(new URL('../migrations/0019_jinniu_comments.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../migrations/0022_comment_retention.sql', import.meta.url), 'utf8'));
  db.exec("INSERT INTO collection_issue_state VALUES('new_macau_mark_six',349,3,'confirmed'); INSERT INTO comment_scheduler_control VALUES(1,1,'2026-12-16','operator','applied',NULL);");
  db.prepare("INSERT INTO sources VALUES(1,?,1,'approved')").run(JINNIU_BASE_URL);
  db.prepare("INSERT INTO source_columns VALUES(2,1,'多说评论',?,1)").run(listUrl);
  local = new LocalD1(db);
  env = { DB: local, WORKER_ENVIRONMENT: 'preview', COLLECTOR_INGEST_TOKEN: 'test-only',
    IMAGE_ALLOWED_HOSTS: 'images.example', COMMENT_SYNC_ENABLED: 'true' } as unknown as typeof env;
  mocks.store.mockReset();
  mocks.store.mockImplementation(async (_env: Env, url: string, response: Response) => {
    const bytes = Buffer.from(await response.arrayBuffer());
    const sha = createHash('sha256').update(bytes).digest('hex');
    const result = db.prepare('INSERT INTO images(sha256,source_url) VALUES(?,?)').run(sha, url);
    return { imageId: Number(result.lastInsertRowid) };
  });
});
afterEach(() => db.close());

async function post(path: string, body: unknown, auth = 'test-only', targetEnv = env) {
  const url = new URL('https://worker.example/api/collector/comments/' + path);
  const response = await handleCommentRunnerApi(new Request(url, {
    method: 'POST', headers: { authorization: 'Bearer ' + auth, 'content-type': 'application/json' }, body: JSON.stringify(body),
  }), targetEnv, url);
  return { status: response.status, body: await response.json() as any };
}
const claimBody = (slot = 'comments:manual:1', trigger = 'manual') => ({
  mode: 'claim', workerId: 'test', runId: 'client', slotKey: slot, trigger, sourceId: 1, columnId: 2,
});
async function claim(slot = 'comments:manual:1', trigger = 'manual') {
  const response = await post('claim', claimBody(slot, trigger));
  expect(response.status).toBe(200);
  return response.body.claims[0];
}
function commitBody(c: any, slotKey = 'comments:manual:1', comments: unknown[] = [draft()]) {
  return { runId: c.runId, leaseToken: c.leaseToken, sourceId: 1, columnId: 2, slotKey, currentIssue: 349,
    status: 'completed', comments, images: [], cursor: { schemaVersion: 1, runnerVersion: 1, pageUrl: listUrl, lastCommentKey: 'native:1' },
    statistics: { pagesScanned: 1, discovered: comments.length, deduplicated: 0 } };
}
function count(sql: string) { return Number(Object.values(db.prepare(sql).get()!)[0]); }

describe('comment runner API with SQLite transactions', () => {
  it('guards environment, auth, and scheduled activation; preflight is read-only', async () => {
    expect((await post('claim', claimBody(), 'bad')).status).toBe(401);
    expect((await post('claim', claimBody(), 'test-only', { ...env, WORKER_ENVIRONMENT: 'production' })).status).toBe(404);
    expect(isCommentRunnerActive(env)).toBe(false);
    expect(await isCommentRunnerScheduledEnabled(env)).toBe(false);
    const scheduled = claimBody('comments:slot:2026-12-16T00:00:00.000Z', 'scheduled');
    expect((await post('claim', scheduled)).body.claims).toEqual([]);
    env.COMMENT_RUNNER_ACTIVE = 'true';
    expect(await isCommentRunnerScheduledEnabled(env)).toBe(true);
    db.exec('UPDATE comment_scheduler_control SET enabled=0');
    expect(await isCommentRunnerScheduledEnabled(env)).toBe(false);
    const before = count('SELECT COUNT(*) FROM comment_sync_state');
    const p = await post('claim', { ...claimBody(), mode: 'preflight' });
    expect(p.body.targets).toEqual([{ sourceId: 1, columnId: 2 }]);
    expect(count('SELECT COUNT(*) FROM comment_sync_state')).toBe(before);
    expect(count('SELECT COUNT(*) FROM comment_sync_runs')).toBe(0);
  });

  it('shares the legacy lock, rejects duplicate slots, and recovers only stale leases', async () => {
    db.prepare("INSERT INTO comment_sync_state(source_id,column_id,status,updated_at) VALUES(1,2,'running',?)").run(new Date().toISOString());
    db.prepare("INSERT INTO comment_sync_runs(run_id,source_id,column_id,status,started_at) VALUES('legacy',1,2,'running',?)").run(new Date().toISOString());
    expect((await post('claim', claimBody())).body.claims).toEqual([]);
    db.exec("UPDATE comment_sync_state SET updated_at='2000-01-01T00:00:00.000Z'");
    const c = await claim();
    expect(c.runId).toMatch(/^cr:/);
    expect(db.prepare("SELECT status FROM comment_sync_runs WHERE run_id='legacy'").get()!.status).toBe('failed');
    expect((await post('claim', claimBody())).body.claims).toEqual([]);
    expect((await post('claim', claimBody('comments:manual:2'))).body.claims).toEqual([]);
    expect((await post('commit', { ...commitBody(c), sourceId: 9 })).status).toBe(403);
  });

  it('commits, replays without writes, and skips unchanged rows on a later slot', async () => {
    const c = await claim();
    const payload = commitBody(c);
    const first = await post('commit', payload);
    expect(first.body).toMatchObject({ ok: true, status: 'completed', inserted: 1, updated: 0, deduplicated: 0 });
    const before = db.prepare('SELECT updated_at FROM collection_comments').get()!.updated_at;
    const events = count('SELECT COUNT(*) FROM resource_usage_events');
    expect((await post('commit', payload)).body).toEqual(first.body);
    expect(count('SELECT COUNT(*) FROM resource_usage_events')).toBe(events + 1);
    expect(db.prepare('SELECT rows_written FROM resource_usage_events ORDER BY id DESC LIMIT 1').get()!.rows_written).toBe(0);
    const c2 = await claim('comments:manual:2');
    const second = await post('commit', commitBody(c2, 'comments:manual:2'));
    expect(second.body).toMatchObject({ inserted: 0, updated: 0, deduplicated: 1 });
    expect(db.prepare('SELECT updated_at FROM collection_comments').get()!.updated_at).toBe(before);
    const usage = JSON.parse(String(db.prepare("SELECT detail_json FROM resource_usage_events WHERE operation='comments.runner.commit' ORDER BY id DESC LIMIT 1").get()!.detail_json));
    expect(usage).toMatchObject({ runId: c2.runId, deduplicated: 1 });
    const c3 = await claim('comments:manual:3');
    expect((await post('commit', commitBody(c3, 'comments:manual:3', [draft('1', '修改 349期')]))).body.updated).toBe(1);
  });

  it('fences issue and rule changes and preserves partial cursor and failure backoff', async () => {
    const c = await claim();
    db.exec("UPDATE collection_issue_state SET issue_epoch=4");
    expect((await post('commit', commitBody(c))).status).toBe(409);
    expect(count('SELECT COUNT(*) FROM collection_comments')).toBe(0);
    const failBody = { runId: c.runId, leaseToken: c.leaseToken, sourceId: 1, columnId: 2, slotKey: 'comments:manual:1', error: 'source_timeout' };
    expect((await post('fail', failBody)).body.status).toBe('failed');
    expect((await post('fail', failBody)).body.status).toBe('failed');
    expect(db.prepare('SELECT status FROM comment_sync_state').get()!.status).toBe('backoff');
    const c2 = await claim('comments:manual:2');
    const body = { ...commitBody(c2, 'comments:manual:2'), status: 'partial',
      cursor: { schemaVersion: 1, runnerVersion: 1, pageUrl: listUrl, scan: { page: 2, offset: 3 } } };
    expect((await post('commit', body)).body.status).toBe('partial');
    expect(JSON.parse(String(db.prepare('SELECT cursor_json FROM comment_sync_state').get()!.cursor_json)).scan).toEqual({ page: 2, offset: 3 });
  });

  it('persists bounded scan restarts and rejects invalid or decreasing counts', async () => {
    const c = await claim();
    const body = { ...commitBody(c), status: 'partial', cursor: {
      schemaVersion: 1, runnerVersion: 1, pageUrl: listUrl, lastCommentKey: 'native:1',
      scan: { page: 1, offset: 0, restartCount: 3 },
    } };
    for (const restartCount of [-1, 4, 1.5, '2']) {
      expect((await post('commit', { ...body, cursor: { ...body.cursor, scan: { ...body.cursor.scan, restartCount } } })).status).toBe(400);
    }
    expect((await post('commit', body)).body.status).toBe('partial');
    expect(JSON.parse(String(db.prepare('SELECT cursor_json FROM comment_sync_state').get()!.cursor_json)).scan.restartCount).toBe(3);
    const next = await claim('comments:manual:2');
    expect(next.cursor.scan.restartCount).toBe(3);
    const decreased = { ...commitBody(next, 'comments:manual:2'), status: 'partial',
      cursor: { ...body.cursor, scan: { page: 2, offset: 0, restartCount: 2 } } };
    expect((await post('commit', decreased)).body.error).toBe('scan_restart_count_decreased');
  });

  it('validates uploaded bytes without fetching sources and reuses unchanged image links', async () => {
    const c = await claim();
    const comment = { ...draft(), imageUrls: [imageUrl] };
    const payload = { ...commitBody(c, 'comments:manual:1', [comment]), images: [{ ...image, sha256: '0'.repeat(64) }] };
    expect((await post('commit', payload)).body.error).toBe('image_hash_mismatch');
    expect(mocks.store).not.toHaveBeenCalled();
    expect(count('SELECT COUNT(*) FROM collection_comments')).toBe(0);
    expect((await post('commit', { ...payload, images: [image] })).status).toBe(200);
    expect(mocks.store).toHaveBeenCalledTimes(1);
    expect(count('SELECT COUNT(*) FROM comment_images')).toBe(1);
    const c2 = await claim('comments:manual:2');
    const lookup = await post('claim', { mode: 'lookup', runId: c2.runId, leaseToken: c2.leaseToken,
      slotKey: 'comments:manual:2', sourceId: 1, columnId: 2, keys: ['native:1'] });
    expect(lookup.body.existingComments).toMatchObject([{ commentKey: 'native:1', imageUrls: [imageUrl] }]);
    expect((await post('commit', commitBody(c2, 'comments:manual:2', [comment]))).status).toBe(200);
    expect(mocks.store).toHaveBeenCalledTimes(1);
    const c3 = await claim('comments:manual:3');
    expect((await post('commit', { ...commitBody(c3, 'comments:manual:3', [comment]), images: [image] })).status).toBe(200);
    expect(mocks.store).toHaveBeenCalledTimes(1);
    expect(count('SELECT COUNT(*) FROM comment_images')).toBe(1);
  });

  it('migrates unproven legacy cursors without replay writes and scopes lookups', async () => {
    db.prepare("INSERT INTO comment_sync_state(source_id,column_id,cursor_json,status,updated_at) VALUES(1,2,?,'idle',?)")
      .run(JSON.stringify({ schemaVersion: 1, pageUrl: listUrl, lastCommentKey: 'native:old' }), new Date().toISOString());
    db.prepare("INSERT INTO comment_sync_runs(run_id,source_id,column_id,status,started_at) VALUES('legacy',1,2,'completed',?)").run(new Date().toISOString());
    const c = await claim();
    expect(c.cursor).toMatchObject({ runnerVersion: 1, scan: { page: 1, offset: 0, legacy: true } });
    expect(c.cursor.lastCommentKey).toBe('native:old');
    const lookup = { mode: 'lookup', runId: c.runId, leaseToken: c.leaseToken, slotKey: 'comments:manual:1', sourceId: 1, columnId: 2, keys: ['native:1'] };
    expect((await post('claim', lookup)).body.existingKeys).toEqual([]);
    expect((await post('claim', { ...lookup, columnId: 3 })).status).toBe(403);
    const bad = { ...commitBody(c), status: 'partial', cursor: { schemaVersion: 1, runnerVersion: 1, pageUrl: listUrl, scan: { page: 2, offset: 0 } } };
    expect((await post('commit', bad)).body.error).toBe('legacy_scan_marker_required');
  });

  it('groups writes and image-link reads within the SQLite parameter limit', async () => {
    const c = await claim();
    const comments = Array.from({ length: 50 }, (_, i) => draft(String(i + 1)));
    local.log = [];
    expect((await post('commit', commitBody(c, 'comments:manual:1', comments))).body.inserted).toBe(50);
    expect(local.log.filter((s) => s.startsWith('INSERT INTO collection_comments')).length).toBe(10);
    expect(count('SELECT COUNT(*) FROM collection_comments')).toBe(50);
  });

  it('stops scheduled retries on permanent scan limits while allowing an explicit manual retry', async () => {
    const c = await claim();
    await post('fail', { runId: c.runId, leaseToken: c.leaseToken, sourceId: 1, columnId: 2,
      slotKey: 'comments:manual:1', error: 'comment_legacy_collection_limit' });
    db.exec("UPDATE comment_sync_state SET next_run_at='2000-01-01T00:00:00.000Z'");
    env.COMMENT_RUNNER_ACTIVE = 'true';
    const now = new Date();
    const minute = (now.getUTCHours() * 60 + now.getUTCMinutes() + 480) % 1440;
    const interval = minute < 480 ? 20 : minute < 1080 ? 10 : 5;
    const slot = 'comments:slot:' + new Date(Math.floor(now.getTime() / (interval * 60000)) * interval * 60000).toISOString();
    const scheduled = claimBody(slot, 'scheduled');
    expect((await post('claim', { ...scheduled, mode: 'preflight' })).body.targets).toEqual([]);
    expect((await post('claim', scheduled)).body.claims).toEqual([]);
    expect((await post('claim', { ...claimBody('comments:manual:2'), mode: 'preflight' })).body.targets).toEqual([{ sourceId: 1, columnId: 2 }]);
    expect(await claim('comments:manual:2')).toBeDefined();
  });

  it('accepts a valid scheduled slot delayed across the 10-to-5 minute boundary', async () => {
    env.COMMENT_RUNNER_ACTIVE = 'true';
    vi.useFakeTimers({ now: new Date('2026-12-30T10:00:00.000Z') });
    try {
      const response = await post('claim', claimBody('comments:slot:2026-12-30T09:50:00.000Z', 'scheduled'));
      expect(response.status).toBe(200);
      expect(response.body.claims).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps reconciliation slots strict to the current slot', async () => {
    env.COMMENT_RUNNER_ACTIVE = 'true';
    vi.useFakeTimers({ now: new Date('2026-12-29T18:20:00.000Z') });
    try {
      const expired = await post('claim', claimBody('comments:slot:2026-12-29T18:00:00.000Z:reconcile', 'scheduled'));
      expect(expired.status).toBe(409);
      const current = await post('claim', claimBody('comments:slot:2026-12-29T18:20:00.000Z:reconcile', 'scheduled'));
      expect(current.status).toBe(200);
      expect(current.body.error).not.toBe('slot_expired');
    } finally {
      vi.useRealTimers();
    }
  });
});
