import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleCommentRunnerApi } from '../src/comment-runner-api';
import type { Env } from '../src/domain';
import { JINNIU_BASE_URL } from '../../collector/src/parsing/jinniu-rules';

vi.mock('../src/collector', () => ({ storeImageFromResponse: vi.fn() }));
class Statement {
  args: SQLInputValue[] = [];
  constructor(readonly db: DatabaseSync, readonly sql: string) {}
  bind(...args: SQLInputValue[]) { this.args = args; return this; }
  execute() { const r = this.db.prepare(this.sql).run(...this.args); return { success: true, meta: { changes: Number(r.changes) } }; }
  async all() { return { success: true, results: this.db.prepare(this.sql).all(...this.args), meta: { changes: 0 } }; }
  async run() { return this.execute(); }
}
class LocalD1 {
  constructor(readonly db: DatabaseSync) {}
  prepare(sql: string) { return new Statement(this.db, sql); }
  async batch(statements: Statement[]) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = statements.map((s) => s.execute()); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
}
const url = new URL('pinglun.html', JINNIU_BASE_URL).href;
let db: DatabaseSync, env: Env;
const start = '2026-12-29T18:00:00.000Z';
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(start));
  db = new DatabaseSync(':memory:');
  db.exec("CREATE TABLE sources(id INTEGER PRIMARY KEY,base_url TEXT,is_enabled INTEGER,license_status TEXT); CREATE TABLE source_columns(id INTEGER PRIMARY KEY,source_id INTEGER,column_key TEXT,list_url TEXT,is_enabled INTEGER); CREATE TABLE images(id INTEGER PRIMARY KEY,sha256 TEXT UNIQUE,source_url TEXT,is_deleted INTEGER DEFAULT 0); CREATE TABLE collection_issue_state(lottery_id TEXT PRIMARY KEY,issue_no INTEGER,issue_epoch INTEGER,status TEXT); CREATE TABLE collection_write_assertions(assertion_id INTEGER PRIMARY KEY CHECK(assertion_id=1),ok INTEGER NOT NULL CHECK(ok=1)); CREATE TABLE comment_scheduler_control(id INTEGER PRIMARY KEY,enabled INTEGER,updated_at TEXT,updated_by TEXT,last_result TEXT,last_error TEXT); CREATE TABLE resource_usage_events(id INTEGER PRIMARY KEY,operation TEXT,started_at TEXT,finished_at TEXT,rows_read INTEGER,rows_written INTEGER,query_count INTEGER,status TEXT,detail_json TEXT);");
  for (const migration of ['0019_jinniu_comments.sql', '0022_comment_retention.sql'])
    db.exec(readFileSync(new URL('../migrations/' + migration, import.meta.url), 'utf8'));
  db.exec("INSERT INTO collection_issue_state VALUES('new_macau_mark_six',349,3,'confirmed'); INSERT INTO comment_scheduler_control VALUES(1,1,'2026-12-16','operator','applied',NULL); UPDATE comment_retention_settings SET setting_value='1' WHERE setting_key='enabled';");
  db.prepare('INSERT INTO sources VALUES(1,?,1,\'approved\')').run(JINNIU_BASE_URL);
  db.prepare("INSERT INTO source_columns VALUES(2,1,'多说评论',?,1)").run(url);
  env = { DB: new LocalD1(db), WORKER_ENVIRONMENT: 'preview', COLLECTOR_INGEST_TOKEN: 'test-only', COMMENT_RUNNER_ACTIVE: 'true', COMMENT_SYNC_ENABLED: 'true' } as unknown as Env;
});
afterEach(() => { db.close(); vi.useRealTimers(); });
async function post(path: string, body: unknown) {
  const endpoint = new URL('https://worker.example/api/collector/comments/' + path);
  const response = await handleCommentRunnerApi(new Request(endpoint, { method: 'POST',
    headers: { authorization: 'Bearer test-only', 'content-type': 'application/json' }, body: JSON.stringify(body) }), env, endpoint);
  return { status: response.status, body: await response.json() as any };
}
const slot = (n: number, reconcile = false) => `comments:manual:${n}${reconcile ? ':reconcile' : ''}`;
async function claim(key: string, mode = 'claim', trigger = 'manual') {
  return post('claim', { mode, workerId: 'test', runId: 'test', slotKey: key, trigger, sourceId: 1, columnId: 2 });
}
const cursor = () => JSON.parse(String(db.prepare('SELECT cursor_json FROM comment_sync_state').get()!.cursor_json));
function payload(c: any, key: string, result: unknown, status = 'completed') {
  return { runId: c.runId, leaseToken: c.leaseToken, slotKey: key, sourceId: 1, columnId: 2, currentIssue: 349,
    status, cursor: result, comments: [], images: [], statistics: { pagesScanned: 1, discovered: 0, deduplicated: 0 } };
}
const head = (extra = {}) => ({ schemaVersion: 1, runnerVersion: 1, pageUrl: url, lastCommentKey: 'native:10', ...extra });
async function initialize() {
  const c = (await claim(slot(1))).body.claims[0];
  expect((await post('commit', payload(c, slot(1), head()))).status).toBe(200);
}
function advance(ms = 900_000) { vi.setSystemTime(new Date(Date.now() + ms)); }

describe('two-phase comment runner', () => {
  it('gates by server time and current valid base slot, including preflight', async () => {
    await initialize();
    expect((await claim(slot(2, true))).body.claims).toEqual([]);
    expect((await claim(slot(2, true), 'preflight')).body.hasWork).toBe(false);
    for (const key of ['comments:manual:2:reconcile:reconcile', 'comments:manual:0:reconcile', 'comments:slot:2026-02-30T00:00:00.000Z:reconcile'])
      expect((await claim(key)).status).toBe(400);
    advance(1_200_000);
    expect((await claim('comments:slot:2026-12-29T18:00:00.000Z:reconcile', 'claim', 'scheduled')).status).toBe(409);
    expect((await claim('comments:slot:2026-12-29T18:20:00.000Z:reconcile', 'claim', 'scheduled')).body.claims).toHaveLength(1);
    expect((await claim(slot(3))).body.claims).toEqual([]);
  });

  it('preserves head progress and success on reconcile partial, completion and replay', async () => {
    await initialize();
    const h = (await claim(slot(2))).body.claims[0];
    expect((await post('commit', payload(h, slot(2), head({ scan: { page: 2, lastId: '9', offset: 1, anchorKey: 'native:9' } }), 'partial'))).status).toBe(200);
    const before = cursor();
    const state = () => db.prepare('SELECT status,last_success_at,next_run_at,last_error,backoff_seconds FROM comment_sync_state').get()!;
    const priorState = state();
    advance();
    const c = (await claim(slot(3, true))).body.claims[0];
    const rec = { version: 1, state: 'scanning', nextDueAt: start, cycleStartedAt: c.reconciliationStartedAt,
      retentionCutoff: c.reconciliationRetentionCutoff, scan: { page: 2, lastId: '8', offset: 0, restartCount: 0 } };
    const p = payload(c, slot(3, true), head({ lastCommentKey: 'native:999', reconciliation: rec }), 'partial');
    expect((await post('commit', p)).status).toBe(200);
    expect(cursor()).toMatchObject({ lastCommentKey: before.lastCommentKey, scan: before.scan, reconciliation: { state: 'scanning', scan: rec.scan } });
    expect(state()).toEqual(priorState);
    expect((await post('commit', p)).status).toBe(200);
    expect((await claim(slot(4, true))).body.claims).toEqual([]);
    advance();
    const c2 = (await claim(slot(4, true))).body.claims[0];
    const done = { version: 1, state: 'pending', nextDueAt: start };
    expect((await post('commit', payload(c2, slot(4, true), head({ reconciliation: { ...done, cycleStartedAt: c2.reconciliationStartedAt } })))).status).toBe(400);
    expect((await post('commit', payload(c2, slot(4, true), head({ reconciliation: done })))).status).toBe(200);
    expect(cursor().scan).toEqual(before.scan);
    expect(cursor().reconciliation.state).toBe('pending');
    expect(Date.parse(cursor().reconciliation.nextDueAt) - Date.now()).toBe(900_000);
    expect(state()).toEqual(priorState);
  });

  it('rejects malformed transitions and fences cursor changes before writing', async () => {
    await initialize(); advance();
    const c = (await claim(slot(2, true))).body.claims[0];
    const rec = { version: 1, state: 'scanning', nextDueAt: start, cycleStartedAt: c.reconciliationStartedAt,
      retentionCutoff: c.reconciliationRetentionCutoff, scan: { page: 2, offset: 0, lastId: '9' } };
    for (const bad of [{ ...rec, version: 2 }, { ...rec, scan: { page: 2, offset: 0 } }, { ...rec, retentionCutoff: start }, { ...rec, state: 'pending' }])
      expect((await post('commit', payload(c, slot(2, true), head({ reconciliation: bad }), 'partial'))).status).toBe(400);
    db.exec("UPDATE comment_sync_state SET cursor_json=json_set(cursor_json,'$.lastCommentKey','changed')");
    expect((await post('commit', payload(c, slot(2, true), head({ reconciliation: rec }), 'partial'))).status).toBe(409);
    expect(cursor().lastCommentKey).toBe('changed');
    expect(Number(db.prepare('SELECT count(*) AS n FROM collection_write_assertions').get()!.n)).toBe(0);
  });

  it('blocks without retention and preserves legacy progress on failure', async () => {
    db.exec("UPDATE comment_retention_settings SET setting_value='0' WHERE setting_key='enabled'");
    await initialize(); advance();
    const c = (await claim(slot(2, true))).body.claims[0];
    expect(c.reconciliationRetentionCutoff).toBeUndefined();
    const blocked = { version: 1, state: 'blocked', nextDueAt: start };
    expect((await post('commit', payload(c, slot(2, true), head({ reconciliation: blocked })))).status).toBe(200);
    expect(cursor().reconciliation.state).toBe('blocked');
    advance(); expect((await claim(slot(3, true))).body.claims).toEqual([]);
    const h = (await claim(slot(4))).body.claims[0];
    const legacy = head({ scan: { page: 2, offset: 0, lastId: '9', legacy: true, searchingBoundary: true } });
    expect((await post('commit', payload(h, slot(4), legacy, 'partial'))).status).toBe(200);
    expect((await claim(slot(5, true))).body.claims).toEqual([]);
    const h2 = (await claim(slot(6))).body.claims[0];
    expect((await post('commit', payload(h2, slot(6), head(), 'partial'))).status).toBe(400);
    expect(cursor().scan.legacy).toBe(true);
  });

  it('restarts historical traversal at page one and rejects copied deep checkpoints', async () => {
    const h = (await claim(slot(1))).body.claims[0];
    const cutoff = '2026-12-25T16:00:00.000Z';
    const scan = { page: 3, offset: 2, lastId: '12', anchorKey: 'native:12', newestKey: 'native:20',
      newestPostedAt: start, legacy: true, boundarySeen: true, retentionCutoff: cutoff, restartCount: 1 };
    expect((await post('commit', payload(h, slot(1), head({ scan }), 'partial'))).status).toBe(200);
    const h2 = (await claim(slot(2))).body.claims[0];
    const prior = cursor();
    const rec = { version: 1, state: 'scanning', nextDueAt: h2.reconciliationMigrationAt,
      cycleStartedAt: h2.reconciliationMigrationAt, retentionCutoff: h2.legacyRetentionCutoff,
      coverageGapBefore: h2.legacyRetentionCutoff, scan: { page: 1, offset: 0, restartCount: 0 } };
    const result = head({ lastCommentKey: 'native:20', reconciliation: rec });
    expect((await post('commit', payload(h2, slot(2), { ...result, reconciliation: { ...rec, scan: { ...prior.scan } } }))).status).toBe(400);
    expect((await post('commit', payload(h2, slot(2), result))).status).toBe(200);
    expect(cursor()).toMatchObject({ lastCommentKey: 'native:20', reconciliation: rec });
    expect((await claim(slot(3, true))).body.claims).toHaveLength(1);
  });

  it('restarts an unverified legacy prefix even without an old anchor or watermark', async () => {
    const h = (await claim(slot(1))).body.claims[0];
    const scan = { page: 16, offset: 14, legacy: true, newestKey: 'native:20',
      retentionCutoff: '2026-12-26T00:00:00.000Z' };
    expect((await post('commit', payload(h, slot(1), head({ lastCommentKey: undefined, scan }), 'partial'))).status).toBe(200);
    const h2 = (await claim(slot(2))).body.claims[0];
    const reconciliation = { version: 1, state: 'scanning', nextDueAt: h2.reconciliationMigrationAt,
      cycleStartedAt: h2.reconciliationMigrationAt, retentionCutoff: h2.legacyRetentionCutoff,
      coverageGapBefore: h2.legacyRetentionCutoff,
      scan: { page: 1, offset: 0, restartCount: 0 } };
    const result = head({ lastCommentKey: 'native:20', reconciliation, scan: { page: 2, offset: 1, anchorKey: 'native:19' } });
    expect((await post('commit', payload(h2, slot(2), result, 'partial'))).status).toBe(200);
    expect(cursor()).toMatchObject({ lastCommentKey: 'native:20', reconciliation: { scan: { page: 1, offset: 0, restartCount: 0 } } });
    expect((await claim(slot(3, true))).body.claims[0].cursor.reconciliation.scan.page).toBe(1);
  });

  it('does not migrate a legacy search or clear a shared lease on reconcile failure', async () => {
    const h = (await claim(slot(1))).body.claims[0];
    const scan = { page: 2, offset: 0, lastId: '12', newestKey: 'native:20', legacy: true,
      searchingBoundary: true, retentionCutoff: '2026-12-25T16:00:00.000Z' };
    expect((await post('commit', payload(h, slot(1), head({ scan }), 'partial'))).status).toBe(200);
    expect((await claim(slot(2, true))).body.claims).toEqual([]);
    const h2 = (await claim(slot(3))).body.claims[0];
    const rec = { version: 1, state: 'scanning', nextDueAt: h2.reconciliationMigrationAt, cycleStartedAt: cursor().updatedAt,
      retentionCutoff: scan.retentionCutoff, scan: { page: 2, offset: 0, lastId: '12' } };
    expect((await post('commit', payload(h2, slot(3), head({ lastCommentKey: 'native:20', reconciliation: rec })))).status).toBe(400);
    expect(cursor().scan.searchingBoundary).toBe(true);
  });

  it('restores head scheduling after a failed reconcile and keeps its checkpoint', async () => {
    await initialize(); advance();
    const before = cursor();
    const c = (await claim(slot(2, true))).body.claims[0];
    const failed = await post('fail', { runId: c.runId, leaseToken: c.leaseToken, slotKey: slot(2, true), sourceId: 1, columnId: 2, error: 'source_timeout' });
    expect(failed.body.status).toBe('failed');
    expect(cursor()).toEqual(before);
    expect(db.prepare('SELECT status FROM comment_sync_state').get()!.status).toBe('idle');
    expect((await claim(slot(3))).body.claims).toHaveLength(1);
  });

  it('records retention gaps after downtime without moving the pinned cycle', async () => {
    await initialize(); advance();
    const c = (await claim(slot(2, true))).body.claims[0];
    const rec = { version: 1, state: 'scanning', nextDueAt: start, cycleStartedAt: c.reconciliationStartedAt,
      retentionCutoff: c.reconciliationRetentionCutoff, scan: { page: 2, lastId: '9', offset: 0 } };
    expect((await post('commit', payload(c, slot(2, true), head({ reconciliation: rec }), 'partial'))).status).toBe(200);
    advance(2 * 86_400_000);
    const c2 = (await claim(slot(3, true))).body.claims[0];
    expect(c2.reconciliationRetentionCutoff).toBe(rec.retentionCutoff);
    expect(c2.legacyRetentionCutoff > rec.retentionCutoff).toBe(true);
    const next = { ...rec, coverageGapBefore: c2.legacyRetentionCutoff, scan: { page: 3, lastId: '8', offset: 0 } };
    expect((await post('commit', payload(c2, slot(3, true), head({ reconciliation: next }), 'partial'))).status).toBe(200);
    expect(cursor().reconciliation).toMatchObject({ retentionCutoff: rec.retentionCutoff, coverageGapBefore: c2.legacyRetentionCutoff });
  });

  it('rejects head completion without a persisted legacy boundary proof', async () => {
    const h = (await claim(slot(1))).body.claims[0];
    const scan = { page: 2, lastId: '9', offset: 0, legacy: true, retentionCutoff: '2026-12-25T16:00:00.000Z' };
    expect((await post('commit', payload(h, slot(1), head({ scan }), 'partial'))).status).toBe(200);
    const h2 = (await claim(slot(2))).body.claims[0];
    const result = await post('commit', payload(h2, slot(2), head()));
    expect(result.body.error).toBe('legacy_boundary_proof_required');
    expect(cursor().scan.legacy).toBe(true);
  });
});


describe('independent first-page observation', () => {
  it('persists latest-page comments, retains both old scans and deduplicates commit replay', async () => {
    await initialize();
    const old = head({ scan: { page: 234, lastId: '11', offset: 1, anchorKey: 'native:11', newestKey: 'native:20', newestPostedAt: start, restartCount: 2 } });
    const h = (await claim(slot(2))).body.claims[0];
    expect((await post('commit', payload(h, slot(2), old, 'partial'))).status).toBe(200);
    const before = cursor(); advance();
    const c = (await claim(slot(3))).body.claims[0];
    const freshHead = { version: 1, newestKey: 'native:999', newestPostedAt: new Date().toISOString(), checkedAt: new Date().toISOString(), pageComplete: true };
    const base = payload(c, slot(3), { ...c.cursor, freshHead }, 'partial');
    const p = { ...base, comments: [{ sourceCommentId: '999', identityKind: 'native-id', author: 'test-author', postedAt: freshHead.newestPostedAt,
      bodyText: 'test-comment', sourceUrl: url, category: 'conversation', imageUrls: [] }], statistics: { pagesScanned: 1, discovered: 1, deduplicated: 0 } };
    expect((await post('commit', { ...p, cursor: { ...c.cursor, freshHead: { ...freshHead, pageComplete: 'true' } } })).status).toBe(400);
    expect(Number(db.prepare('SELECT count(*) n FROM collection_comments').get()!.n)).toBe(0);
    const receipt = await post('commit', p);
    expect(receipt.status).toBe(200);
    expect(receipt.body.inserted).toBe(1);
    expect(cursor()).toMatchObject({ lastCommentKey: before.lastCommentKey, scan: c.cursor.scan, reconciliation: before.reconciliation, freshHead });
    expect((await post('commit', p)).body.inserted).toBe(1); // idempotent receipt, not another insert
    expect(Number(db.prepare('SELECT count(*) n FROM collection_comments').get()!.n)).toBe(1);
    advance();
    const d = (await claim(slot(4, true))).body.claims[0];
    const rec = { version: 1, state: 'scanning', nextDueAt: start, cycleStartedAt: d.reconciliationStartedAt,
      retentionCutoff: d.reconciliationRetentionCutoff, scan: { page: 2, lastId: '8', offset: 0, restartCount: 0 } };
    expect((await post('commit', payload(d, slot(4, true), head({ reconciliation: rec }), 'partial'))).status).toBe(200);
    expect(cursor()).toMatchObject({ lastCommentKey: before.lastCommentKey, scan: c.cursor.scan, freshHead, reconciliation: { state: 'scanning' } });
  });
});