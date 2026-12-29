import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleAdminPage } from '../src/admin';
import { adminScript, articleOrganizerContent } from '../src/admin-view';
import type { Env } from '../src/domain';
import type { OrganizerData } from '../src/article-organizer';

const mocks = vi.hoisted(() => ({ organize: vi.fn(), readTarget: vi.fn(), readData: vi.fn(),
  verify: vi.fn(async (_env: unknown, _origin: string, _hash: string, token: string) => token === 'valid') }));
vi.mock('../src/admin-auth', async original => ({ ...await original<typeof import('../src/admin-auth')>(),
  getAdminSession: vi.fn(async () => ({ tokenHash: 'a'.repeat(64), username: 'admin' })) }));
vi.mock('../src/admin-csrf', async original => ({ ...await original<typeof import('../src/admin-csrf')>(),
  verifySessionCsrf: mocks.verify, sessionCsrfToken: vi.fn(async () => 'valid') }));
vi.mock('../src/article-organizer', async original => ({ ...await original<typeof import('../src/article-organizer')>(),
  organizeArticles: mocks.organize, getArticleOrganizerData: mocks.readData, readOrganizerCatchUpTarget: mocks.readTarget }));

const origin = 'https://admin.test';
const url = new URL('/admin/article-organizer/run', origin);
const env = { ADMIN_ALLOWED_ORIGINS: origin } as Env;
const pending = { completed: false, pending: true, error: 'article_organizer_catchup_pending', currentIssue: 362, seriesCount: 4, rowsRead: 10, rowsWritten: 2 };
const complete = { ...pending, completed: true, pending: false, error: undefined };
function request(fields: Record<string, string>, json = true, source = origin) {
  return new Request(url, { method: 'POST', headers: { origin: source, 'content-type': 'application/x-www-form-urlencoded',
    ...(json ? { accept: 'application/json' } : {}) }, body: new URLSearchParams(fields) });
}
afterEach(() => vi.clearAllMocks());

describe('catch-up organizer route', () => {
  it('requires explicit opt-in and preserves the normal mode', async () => {
    mocks.organize.mockResolvedValue(complete);
    await handleAdminPage(request({ mode: 'manual', csrf: 'valid', catchUp: '1' }), env, url);
    expect(mocks.organize).toHaveBeenLastCalledWith(env, 'manual', { catchUp: true });
    const cases: Array<Record<string, string>> = [{ mode: 'manual', csrf: 'valid' }, { mode: 'manual', csrf: 'valid', catchUp: 'true' },
      { mode: 'reprocess', csrf: 'valid', catchUp: '1' }];
    for (const fields of cases) {
      await handleAdminPage(request(fields), env, url);
      expect(mocks.organize).toHaveBeenLastCalledWith(env, fields.mode);
    }
  });
  it('rejects invalid CSRF and origins before processing', async () => {
    expect((await handleAdminPage(request({ mode: 'manual', csrf: 'bad', catchUp: '1' }), env, url)).status).toBe(403);
    expect((await handleAdminPage(request({ mode: 'manual', csrf: 'valid', catchUp: '1' }, true, 'https://other.test'), env, url)).status).toBe(403);
    expect(mocks.organize).not.toHaveBeenCalled();
  });
  it('retains opt-in on a pending non-JavaScript redirect', async () => {
    mocks.organize.mockResolvedValue(pending);
    const response = await handleAdminPage(request({ mode: 'manual', csrf: 'valid', catchUp: '1' }, false), env, url);
    const next = new URL(response.headers.get('location')!, origin);
    expect(next.searchParams.get('run')).toBe('pending');
    expect(next.searchParams.get('catchUp')).toBe('1');
  });
});

describe('catch-up organizer UI', () => {
  it('previews through the read-only engine export without starting a run', async () => {
    const data = { currentIssue: 363, lastRun: null, scopeStats: {}, series: [], records: [], frequency: [], currentPredictions: [], rules: [] };
    mocks.readData.mockResolvedValue(data);
    mocks.readTarget.mockResolvedValue(362);
    const db = { prepare: vi.fn(() => { throw new Error('unexpected database operation'); }), batch: vi.fn() };
    const pageUrl = new URL('/admin/article-organizer', origin);
    const response = await handleAdminPage(new Request(pageUrl), { ...env, DB: db } as unknown as Env, pageUrl);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('最近已采集候选目标 第362期');
    expect(mocks.readTarget).toHaveBeenCalledWith(expect.objectContaining({ DB: expect.any(Object) }), 363);
    expect(mocks.organize).not.toHaveBeenCalled();
    expect(db.prepare).not.toHaveBeenCalled();
    expect(db.batch).not.toHaveBeenCalled();
  });
  it('shows an unconfirmed target when the read-only preview cannot be verified', async () => {
    mocks.readData.mockResolvedValue({ currentIssue: 363, lastRun: null, scopeStats: {}, series: [], records: [], frequency: [], currentPredictions: [], rules: [] });
    mocks.readTarget.mockRejectedValueOnce(new Error('unverified'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const pageUrl = new URL('/admin/article-organizer', origin);
      const response = await handleAdminPage(new Request(pageUrl), { ...env, DB: {} } as unknown as Env, pageUrl);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain('最近已采集候选目标 未确认');
      expect(mocks.organize).not.toHaveBeenCalled();
    } finally { log.mockRestore(); }
  });
  it('renders the read-only target and restores the opt-in for a pending form', () => {
    const data = { currentIssue: 363, lastRun: null, scopeStats: {}, series: [], records: [], frequency: [], currentPredictions: [], rules: [] } as unknown as OrganizerData;
    const html = articleOrganizerContent(data, 'valid', 'overview', '', new URLSearchParams('run=pending&catchUp=1'), [], null, 362);
    expect(html).toContain('name="csrf" value="valid"');
    expect(html).toMatch(/name="catchUp" value="1" checked/);
    expect(html).toContain('当前期 第363期');
    expect(html).toContain('最近已采集候选目标 第362期');
    expect(articleOrganizerContent(data, 'valid')).toContain('最近已采集候选目标 未确认');
  });
  it('sends the same CSRF and explicit opt-in on every AJAX continuation', async () => {
    const script = await adminScript().text();
    const section = script.slice(script.indexOf('  const manualForm ='), script.indexOf('  const impactForm ='));
    const handlers: Record<string, (event: { preventDefault(): void }) => unknown> = {};
    const form = { action: url.toString(), addEventListener: (name: string, fn: typeof handlers[string]) => { handlers[name] = fn; } };
    const checkbox = { disabled: false }, start = { disabled: false }, stop = { disabled: true, addEventListener() {} }, output = { textContent: '' };
    const elements: Record<string, unknown> = { 'organizer-manual-form': form, 'organizer-manual-start': start, 'organizer-manual-stop': stop,
      'organizer-manual-status': output, 'organizer-manual-catchup': checkbox };
    const results = [pending, complete];
    const fetch = vi.fn(async (_url: string, _options: RequestInit) => ({ ok: true, json: async () => results.shift() }));
    const delay = vi.fn((fn: () => void, _ms: number) => fn());
    new Function('document', 'window', 'fetch', 'URLSearchParams', 'FormData', section)(
      { getElementById: (id: string) => elements[id] }, { setTimeout: delay }, fetch, URLSearchParams,
      class { *[Symbol.iterator]() { yield ['csrf', 'valid']; yield ['mode', 'manual']; yield ['catchUp', '1']; } });
    await handlers.submit({ preventDefault() {} });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(delay).toHaveBeenCalledWith(expect.any(Function), 11000);
    for (const [, options] of fetch.mock.calls) {
      const body = new URLSearchParams(String(options.body));
      expect(body.get('csrf')).toBe('valid');
      expect(body.get('catchUp')).toBe('1');
      expect(options.credentials).toBe('same-origin');
    }
    expect(checkbox.disabled).toBe(false);
    expect(output.textContent).toContain('已完成');
  });
});
