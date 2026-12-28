import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleAdminApi, handleAdminPage } from '../src/admin';
import { sessionCsrfToken } from '../src/admin-csrf';
import { getAdminSession } from '../src/admin-auth';
import { recheckStoredDrawPage, recheckStoredDraws } from '../src/draw-recheck';
import { syncLotteryDraws } from '../src/draw-sync';
import { LOTTERY_ID, type Env } from '../src/domain';

vi.mock('../src/admin-auth', async (original) => ({ ...await original<typeof import('../src/admin-auth')>(), getAdminSession: vi.fn() }));
vi.mock('../src/draw-recheck', () => ({ recheckStoredDrawPage: vi.fn(), recheckStoredDraws: vi.fn() }));
vi.mock('../src/draw-sync', () => ({ syncLotteryDraws: vi.fn() }));

const origin = 'https://admin.test';
const session = { adminId: 1, username: 'admin', expiresAt: 9999999999, tokenHash: 'a'.repeat(64) };
const summary = { checkedIssues: 1, skippedIssues: 0, matchedRecords: 8, updated: 2, supplementalUpdated: 3, provisionalUpdated: 1,
  pendingRecords: false, failedRecords: 0, failedIssues: 0, remainingIssues: 0, processedRecords: 6,
  unresolvedLegacyRecords: 0, corroboratedIssues: 2, conflictingCorroborationIssues: 1, unknownCorroborationIssues: 3 };

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`CREATE TABLE issues(id INTEGER PRIMARY KEY,lottery_id TEXT,issue_year INTEGER,issue_no INTEGER,
    draw_date TEXT,draw_time TEXT,numbers_json TEXT,source_ref TEXT,source_verified INTEGER,updated_at TEXT);
    CREATE VIEW draw_results AS SELECT * FROM issues;
    CREATE TABLE draw_source_corroborations(issue_id INTEGER,lottery_id TEXT,issue_year INTEGER,issue_no INTEGER,
      draw_date TEXT,numbers_json TEXT,evidence_url TEXT,evidence_kind TEXT,reviewed_at TEXT);
    CREATE TABLE resource_usage_events(operation TEXT,started_at TEXT,finished_at TEXT,rows_read INTEGER,
      rows_written INTEGER,query_count INTEGER,status TEXT,detail_json TEXT);`);
  const insert = sqlite.prepare('INSERT INTO issues(lottery_id,issue_year,issue_no,draw_date,numbers_json,source_verified,updated_at) VALUES(?,?,?,?,?,?,?)');
  for (let i = 1; i <= 12; i++) insert.run(LOTTERY_ID, 2026, i, '2026-12-20', '[1,2,3,4,5,6,49]', 0, 'now');
  insert.run('other', 2027, 99, '2027-01-01', '[1,2,3,4,5,6,49]', 1, 'now');
  insert.run(LOTTERY_ID, null, 999, null, null, null, 'now');
  const db = {
    prepare(sql: string) {
      const statement = (values: SQLInputValue[] = []) => ({
        bind: (...args: SQLInputValue[]) => statement(args),
        async all() { return { success: true, results: sqlite.prepare(sql).all(...values), meta: { rows_read: 1, rows_written: 0 } }; },
        async run() { const result = sqlite.prepare(sql).run(...values); return { success: true, meta: { changes: Number(result.changes), rows_written: 1 } }; },
      });
      return statement();
    },
  };
  const env = { DB: db, ADMIN_ALLOWED_ORIGINS: origin, ADMIN_PASSWORD_PEPPER: '09'.repeat(32) } as unknown as Env;
  return { sqlite, env };
}

async function request(env: Env, path: string, init: RequestInit = {}) {
  const req = new Request(origin + path, init);
  return handleAdminPage(req, env, new URL(req.url));
}

afterEach(() => { vi.resetAllMocks(); vi.unstubAllGlobals(); });

describe('stored draw recheck admin UI', () => {
  it('requires a session, trusted origin and CSRF before any recheck', async () => {
    const { sqlite, env } = fixture();
    try {
      const post = (headers: Record<string, string>, csrf = '') => request(env, '/admin/issues/recheck', {
        method: 'POST', headers, body: new URLSearchParams({ csrf }),
      });
      vi.mocked(getAdminSession).mockResolvedValue(null);
      expect((await post({ origin })).status).toBe(401);
      vi.mocked(getAdminSession).mockResolvedValue(session);
      expect((await post({ origin: 'https://other.test' })).status).toBe(403);
      expect((await post({ origin })).status).toBe(403);
      expect((await request(env, '/admin/issues/recheck')).status).toBe(405);
      expect(recheckStoredDrawPage).not.toHaveBeenCalled();
    } finally { sqlite.close(); }
  });

  it('retains the selected scope and server progress for bounded continuation and retry', async () => {
    const { sqlite, env } = fixture();
    try {
      vi.mocked(getAdminSession).mockResolvedValue(session);
      const csrf = await sessionCsrfToken(env, origin, session.tokenHash);
      const post = (fields: Record<string, string>) => request(env, '/admin/issues/recheck', {
        method: 'POST', headers: { origin }, body: new URLSearchParams({ csrf: csrf!, ...fields }),
      });
      vi.mocked(recheckStoredDraws).mockResolvedValue({
        ...summary, checkedIssues: 10, pendingRecords: true, remainingIssues: 2,
        nextCursor: '2026-12:42', processedRecords: 6, failedRecords: 0, failedIssues: 0,
      } as unknown as Awaited<ReturnType<typeof recheckStoredDraws>>);
      const started = await post({ mode: 'start' });
      expect(started.status).toBe(303);
      const location = new URL(started.headers.get('location')!, origin);
      const scope = location.searchParams.get('drawRecheckScope')!;
      expect(scope).toBe('2026:12,2026:11,2026:10,2026:9,2026:8,2026:7,2026:6,2026:5,2026:4,2026:3');
      expect(location.searchParams.get('drawRecheckPending')).toBe('true');
      expect(location.searchParams.get('drawRecheckCursor')).toBe('2026-12:42');
      const html = await (await request(env, location.pathname + location.search)).text();
      expect(html).toContain('继续核对本批');
      expect(html).toContain('2026-12:42');
      expect(recheckStoredDraws).toHaveBeenLastCalledWith(expect.anything(),
        Array.from({ length: 10 }, (_, i) => ({ issueYear: 2026, issueNo: 12 - i })), true);
      await post({ mode: 'continue', scope });
      expect(vi.mocked(recheckStoredDraws).mock.calls[1][2]).toBe(false);
      await post({ mode: 'retry', scope });
      expect(vi.mocked(recheckStoredDraws).mock.calls[2][2]).toBe(true);
      expect((await post({ mode: 'continue', scope: '2026:1,2026:2' })).status).toBe(400);
    } finally { sqlite.close(); }
  });

  it('rechecks one bounded page with CSRF and reports a continuation without syncing', async () => {
    const { sqlite, env } = fixture();
    try {
      vi.mocked(getAdminSession).mockResolvedValue(session);
      vi.mocked(recheckStoredDrawPage).mockResolvedValue({ summary: { ...summary, requestedIssues: 1, unchanged: 0,
        skipped: 0, concurrentChanges: 0, identityBackfilled: 0, identityCollisions: 0, unprovenTiming: 0,
        unverifiedDrawRecords: 0, supplementalUnchanged: 0, provisionalUnchanged: 0 },
        hasMore: true, retry: false, nextAfterRecordId: 42 });
      const fetchSpy = vi.fn();
      vi.stubGlobal('fetch', fetchSpy);
      const csrf = await sessionCsrfToken(env, origin, session.tokenHash);
      const api = (headers: Record<string,string>, body: unknown) => handleAdminApi(new Request(origin + '/api/admin/issues/recheck', {
        method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
      }), env, '/api/admin/issues/recheck');
      expect((await api({ origin }, { issueYear: 2026, issueNo: 12 })).status).toBe(403);
      expect((await api({ origin, 'x-csrf-token': csrf! }, { issueYear: 2026, issueNo: 12, afterRecordId: -1 })).status).toBe(400);
      const response = await api({ origin, 'x-csrf-token': csrf! }, { issueYear: 2026, issueNo: 12, afterRecordId: 20 });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ hasMore: true, nextAfterRecordId: 42, summary: { updated: 2 } });
      expect(recheckStoredDrawPage).toHaveBeenCalledWith(expect.anything(), { issueYear: 2026, issueNo: 12 }, 20);
      expect(sqlite.prepare('SELECT operation,status FROM resource_usage_events').get())
        .toMatchObject({ operation: 'lottery.draw.recheck', status: 'partial' });
      expect(syncLotteryDraws).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally { sqlite.close(); }
  });

  it('renders both actions and cross-site evidence without changing source verification', async () => {
    const { sqlite, env } = fixture();
    try {
      sqlite.prepare(`INSERT INTO draw_source_corroborations SELECT id,lottery_id,issue_year,issue_no,draw_date,numbers_json,
        ?, 'public_corroboration', '2026-12-28T00:00:00Z' FROM issues WHERE lottery_id=? AND issue_no=12`)
        .run('https://one.test/12', LOTTERY_ID);
      sqlite.prepare(`INSERT INTO draw_source_corroborations SELECT id,lottery_id,issue_year,issue_no,draw_date,numbers_json,
        ?, 'public_corroboration', '2026-12-28T00:00:00Z' FROM issues WHERE lottery_id=? AND issue_no=12`)
        .run('https://two.test/12', LOTTERY_ID);
      vi.mocked(getAdminSession).mockResolvedValue(session);
      const response = await request(env, '/admin/issues');
      expect(response.status).toBe(200);
      const html = await response.text();
      expect(html).toContain('draw-recheck-panel');
      expect(html).toContain('/admin/issues/sync');
      expect(html).toContain('公开网页交叉核对一致');
      expect(html).toContain('来源标记未核验');
      expect(sqlite.prepare('SELECT source_verified FROM issues WHERE lottery_id=? AND issue_no=12').get(LOTTERY_ID))
        .toMatchObject({ source_verified: 0 });
      expect(recheckStoredDrawPage).not.toHaveBeenCalled();
    } finally { sqlite.close(); }
  });
});
