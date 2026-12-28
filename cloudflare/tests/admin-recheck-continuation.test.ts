import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleAdminPage } from '../src/admin';
import { drawRecheckPanel } from '../src/admin-view';
import { getAdminSession } from '../src/admin-auth';
import { sessionCsrfToken } from '../src/admin-csrf';
import { recheckStoredDraws } from '../src/draw-recheck';
import { LOTTERY_ID, type Env } from '../src/domain';

vi.mock('../src/admin-auth', async (original) => ({ ...await original<typeof import('../src/admin-auth')>(), getAdminSession: vi.fn() }));
vi.mock('../src/draw-recheck', () => ({ recheckStoredDraws: vi.fn() }));

const origin = 'https://admin.test';
const session = { adminId: 1, username: 'admin', expiresAt: 9999999999, tokenHash: 'a'.repeat(64) };
const result = { checkedIssues: 1, skippedIssues: 0, processedRecords: 5, pendingRecords: true, remainingIssues: 2,
  failedRecords: 0, failedIssues: 0, updated: 3, supplementalUpdated: 0, provisionalUpdated: 0,
  corroboratedIssues: 0, conflictingCorroborationIssues: 0, unknownCorroborationIssues: 1,
  identityBackfilled: 0, identityCollisions: 0, unresolvedLegacyRecords: 0 };

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`CREATE TABLE issues(lottery_id TEXT,issue_year INTEGER,issue_no INTEGER);
    CREATE TABLE resource_usage_events(operation TEXT,started_at TEXT,finished_at TEXT,rows_read INTEGER,
      rows_written INTEGER,query_count INTEGER,status TEXT,detail_json TEXT);`);
  const insert = sqlite.prepare('INSERT INTO issues VALUES(?,?,?)');
  for (let i = 1; i <= 12; i++) insert.run(LOTTERY_ID, 2026, i);
  const db = {
    prepare(sql: string) {
      const statement = (values: SQLInputValue[] = []) => ({
        bind: (...args: SQLInputValue[]) => statement(args),
        async all() { return { success: true, results: sqlite.prepare(sql).all(...values), meta: { rows_read: 1 } }; },
        async run() { const r = sqlite.prepare(sql).run(...values); return { success: true, meta: { changes: Number(r.changes) } }; },
      });
      return statement();
    },
  };
  const env = { DB: db, ADMIN_ALLOWED_ORIGINS: origin, ADMIN_PASSWORD_PEPPER: '09'.repeat(32) } as unknown as Env;
  return { sqlite, env };
}

async function post(env: Env, fields: Record<string, string> = {}) {
  const csrf = await sessionCsrfToken(env, origin, session.tokenHash);
  const request = new Request(origin + '/admin/issues/recheck', { method: 'POST', headers: { origin },
    body: new URLSearchParams({ csrf: csrf!, ...fields }) });
  return handleAdminPage(request, env, new URL(request.url));
}

afterEach(() => vi.resetAllMocks());

describe('draw recheck continuation', () => {
  it('preserves the exact scope and resumes without forcing a restart', async () => {
    const { sqlite, env } = fixture();
    try {
      vi.mocked(getAdminSession).mockResolvedValue(session);
      vi.mocked(recheckStoredDraws).mockResolvedValue(result as unknown as Awaited<ReturnType<typeof recheckStoredDraws>>);
      const first = await post(env);
      const location = new URL(first.headers.get('location')!, origin);
      const scope = location.searchParams.get('drawRecheckScope')!;
      expect(scope.split(',')).toHaveLength(10);
      expect(location.searchParams.get('drawRecheckOlder')).toBe('2026:3');
      expect(drawRecheckPanel('csrf', location.searchParams, [])).toContain('继续核对本批');
      expect(drawRecheckPanel('csrf', location.searchParams, [])).toContain('本次处理 5 条记录');
      await post(env, { mode: 'continue', scope });
      const calls = vi.mocked(recheckStoredDraws).mock.calls;
      expect(calls[0][2]).toBe(true);
      expect(calls[1][2]).toBe(false);
      expect(calls[1][1]).toEqual(calls[0][1]);
      expect((await post(env, { mode: 'continue', scope: '2026:12,2026:12' })).status).toBe(400);
      expect((await post(env, { mode: 'next', before: '2026:3,2026:2' })).status).toBe(400);
    } finally { sqlite.close(); }
  });

  it('stops on failure and offers explicit retry; completed scopes can move to older issues', async () => {
    const { sqlite, env } = fixture();
    try {
      vi.mocked(getAdminSession).mockResolvedValue(session);
      vi.mocked(recheckStoredDraws).mockResolvedValue({ ...result, pendingRecords: false, failedRecords: 2, failedIssues: 1 } as unknown as Awaited<ReturnType<typeof recheckStoredDraws>>);
      const failed = new URL((await post(env)).headers.get('location')!, origin);
      const panel = drawRecheckPanel('csrf', failed.searchParams, []);
      expect(panel).toContain('续跑已停止');
      expect(panel).toContain('手动重试本批');
      expect(panel).not.toContain('继续核对本批');
      expect(panel).not.toContain('核对更早一期组');
      vi.mocked(recheckStoredDraws).mockResolvedValue({ ...result, pendingRecords: false, failedRecords: 0 } as unknown as Awaited<ReturnType<typeof recheckStoredDraws>>);
      const complete = new URL((await post(env, { mode: 'retry', scope: failed.searchParams.get('drawRecheckScope')! })).headers.get('location')!, origin);
      expect(drawRecheckPanel('csrf', complete.searchParams, [])).toContain('核对更早一期组');
      const next = await post(env, { mode: 'next', before: complete.searchParams.get('drawRecheckOlder')! });
      expect(new URL(next.headers.get('location')!, origin).searchParams.get('drawRecheckScope')).toBe('2026:2,2026:1');
      expect(vi.mocked(recheckStoredDraws).mock.calls[1][2]).toBe(true);
    } finally { sqlite.close(); }
  });
});
