import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleAdminApi, handleAdminPage } from '../src/admin';
import { sessionCsrfToken } from '../src/admin-csrf';
import type { Env } from '../src/domain';

const mocks = vi.hoisted(() => ({
  session: { adminId: 1, username: 'admin', expiresAt: 9999999999, tokenHash: 'a'.repeat(64) } as object | null,
  preflight: vi.fn(),
}));

vi.mock('../src/admin-auth', async (original) => ({
  ...await original<typeof import('../src/admin-auth')>(),
  getAdminSession: vi.fn(async () => mocks.session),
}));
vi.mock('../src/github-app', async (original) => ({
  ...await original<typeof import('../src/github-app')>(),
  runGitHubPreflight: mocks.preflight,
}));
vi.mock('../src/collection-admin', async (original) => ({
  ...await original<typeof import('../src/collection-admin')>(),
  handleCollectionAdminApi: vi.fn(async () => undefined),
}));

const origin = 'https://admin.test';
const env = { ADMIN_ALLOWED_ORIGINS: origin, ADMIN_PASSWORD_PEPPER: 'b'.repeat(64) } as Env;
const pageUrl = new URL('/admin/settings/github-preflight', origin);
const apiPath = '/api/admin/github/preflight';

async function csrf(): Promise<string> {
  return (await sessionCsrfToken(env, origin, 'a'.repeat(64)))!;
}

function pageRequest(method: string, source: string, token: string): Request {
  return new Request(pageUrl, { method, headers: { origin: source },
    ...(method === 'POST' ? { body: new URLSearchParams({ csrf: token }) } : {}) });
}

function apiRequest(method: string, source: string, token: string): Request {
  return new Request(new URL(apiPath, origin), { method, headers: { origin: source, 'x-csrf-token': token } });
}

afterEach(() => {
  mocks.session = { adminId: 1, username: 'admin', expiresAt: 9999999999, tokenHash: 'a'.repeat(64) };
  mocks.preflight.mockReset();
});

describe('admin GitHub authentication preflight', () => {
  it('renders a manual CSRF-protected form on settings without running preflight', async () => {
    const url = new URL('/admin/settings', origin);
    const html = await (await handleAdminPage(new Request(url), env, url)).text();
    expect(html).toContain('action="/admin/settings/github-preflight"');
    expect(html).toContain(`name="csrf" value="${await csrf()}"`);
    expect(html).toContain('执行 GitHub 认证预检');
    expect(mocks.preflight).not.toHaveBeenCalled();
  });

  it('rejects unauthenticated, non-POST, cross-origin and invalid-CSRF requests before preflight', async () => {
    const token = await csrf();
    mocks.session = null;
    expect((await handleAdminPage(pageRequest('POST', origin, token), env, pageUrl)).status).toBe(401);
    expect((await handleAdminApi(apiRequest('POST', origin, token), env, apiPath)).status).toBe(401);
    mocks.session = { adminId: 1, username: 'admin', expiresAt: 9999999999, tokenHash: 'a'.repeat(64) };
    expect((await handleAdminPage(pageRequest('GET', origin, token), env, pageUrl)).status).toBe(405);
    expect((await handleAdminApi(apiRequest('GET', origin, token), env, apiPath)).status).toBe(405);
    for (const [source, value] of [['https://other.test', token], [origin, 'invalid']]) {
      expect((await handleAdminPage(pageRequest('POST', source, value), env, pageUrl)).status).toBe(403);
      expect((await handleAdminApi(apiRequest('POST', source, value), env, apiPath)).status).toBe(403);
    }
    expect(mocks.preflight).not.toHaveBeenCalled();
  });

  it('renders only safe failure fields and excludes credential and response details', async () => {
    const sensitive = 'sensitive-fixture-value';
    mocks.preflight.mockResolvedValue({ ok: false, dispatchEnabled: true, appId: sensitive, installationId: sensitive,
      diagnostic: { stage: 'workflow_access', httpStatus: 404, code: 'unknown_github_error',
        githubErrorMessage: sensitive, githubRequestId: sensitive, documentationUrl: sensitive } });
    const response = await handleAdminPage(pageRequest('POST', origin, await csrf()), env, pageUrl);
    const html = await response.text();
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(html).toContain('workflow_access');
    expect(html).toContain('404');
    expect(html).toContain('unknown_github_error');
    expect(html).toContain('仓库检查</dt><dd>通过');
    expect(html).toContain('工作流检查</dt><dd>未通过');
    expect(html).not.toContain(sensitive);
    expect(mocks.preflight).toHaveBeenCalledExactlyOnceWith(env);
  });

  it('preserves the existing API contract and hides unexpected errors on the page', async () => {
    const legacyResult = { ok: true, dispatchEnabled: true, appId: 'fixture-app-id', installationId: 'fixture-installation-id',
      installationToken: { responseStatus: 201, expiresAt: '2026-12-29T12:00:00Z', permissions: { actions: 'write' }, repositories: [] },
      repository: { fullName: 'example/repo', permissions: {} },
      workflow: { id: '1', path: '.github/workflows/example.yml', workflowDispatch: true } };
    mocks.preflight.mockResolvedValueOnce(legacyResult);
    const response = await handleAdminApi(apiRequest('POST', origin, await csrf()), env, apiPath);
    expect(await response.json()).toEqual(legacyResult);
    mocks.preflight.mockRejectedValueOnce(new Error('sensitive-fixture'));
    const html = await (await handleAdminPage(pageRequest('POST', origin, await csrf()), env, pageUrl)).text();
    expect(html).toContain('unknown_github_error');
    expect(html).not.toContain('sensitive-fixture');
  });
});
