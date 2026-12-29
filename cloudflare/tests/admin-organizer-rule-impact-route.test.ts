import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleAdminPage } from '../src/admin';
import type { Env } from '../src/domain';

const mocks = vi.hoisted(() => ({
  session: { adminId: 1, username: 'admin', expiresAt: 9999999999, tokenHash: 'a'.repeat(64) } as object | null,
  verify: vi.fn(async (_env: unknown, _origin: string, _hash: string, token: string) => token === 'valid'),
  process: vi.fn(),
}));

vi.mock('../src/admin-auth', async (original) => ({
  ...await original<typeof import('../src/admin-auth')>(),
  getAdminSession: vi.fn(async () => mocks.session),
}));
vi.mock('../src/admin-csrf', async (original) => ({
  ...await original<typeof import('../src/admin-csrf')>(), verifySessionCsrf: mocks.verify,
}));
vi.mock('../src/article-organizer', async (original) => ({
  ...await original<typeof import('../src/article-organizer')>(), processOrganizerRuleImpactBatch: mocks.process,
}));

const origin = 'https://admin.test';
const url = new URL('/admin/article-organizer/rule-impact/run', origin);
const env = { ADMIN_ALLOWED_ORIGINS: origin } as Env;

function request(method = 'POST', source = origin, csrf = 'valid'): Request {
  return new Request(url, { method, headers: { origin: source, 'content-type': 'application/x-www-form-urlencoded' },
    ...(method === 'POST' ? { body: new URLSearchParams({ csrf, limit: '999999' }) } : {}) });
}

afterEach(() => {
  vi.clearAllMocks();
  mocks.session = { adminId: 1, username: 'admin', expiresAt: 9999999999, tokenHash: 'a'.repeat(64) };
});

describe('rule impact admin action', () => {
  it('requires a session, trusted origin, POST and CSRF before processing', async () => {
    mocks.session = null;
    expect((await handleAdminPage(request(), env, url)).status).toBe(401);
    mocks.session = { adminId: 1, tokenHash: 'a'.repeat(64) };
    expect((await handleAdminPage(request('GET'), env, url)).status).toBe(405);
    expect((await handleAdminPage(request('POST', 'https://other.test'), env, url)).status).toBe(403);
    expect((await handleAdminPage(request('POST', origin, 'invalid'), env, url)).status).toBe(403);
    expect(mocks.process).not.toHaveBeenCalled();
  });

  it('runs one server-bounded batch and redirects with its progress', async () => {
    mocks.process.mockResolvedValueOnce({ completed: true, pending: true, phase: 'series', processedSeries: 3 });
    const response = await handleAdminPage(request(), env, url);
    expect(mocks.process).toHaveBeenCalledExactlyOnceWith(env);
    expect(response.status).toBe(303);
    const target = new URL(response.headers.get('location')!, origin);
    expect(target.pathname).toBe('/admin/article-organizer');
    expect(Object.fromEntries(target.searchParams)).toMatchObject({ tab: 'rules', impactRun: 'completed',
      phase: 'series', processedSeries: '3', pending: '1' });
  });

  it('preserves failure information on redirect', async () => {
    mocks.process.mockResolvedValueOnce({ completed: false, pending: true, phase: 'idle', processedSeries: 0, error: 'busy' });
    const response = await handleAdminPage(request(), env, url);
    const target = new URL(response.headers.get('location')!, origin);
    expect(response.status).toBe(303);
    expect(Object.fromEntries(target.searchParams)).toMatchObject({ impactRun: 'failed', pending: '1', error: 'busy' });
  });

  it('redirects unexpected failures without exposing internal error details', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      mocks.process.mockRejectedValueOnce(new Error('internal database detail'));
      const response = await handleAdminPage(request(), env, url);
      const target = new URL(response.headers.get('location')!, origin);
      expect(response.status).toBe(303);
      expect(target.searchParams.get('impactRun')).toBe('failed');
      expect(target.searchParams.get('error')).toContain('游标已保留');
      expect(target.toString()).not.toContain('internal');
    } finally { log.mockRestore(); }
  });
});
