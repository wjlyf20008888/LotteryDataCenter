import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleAdminPage } from '../src/admin';
import { adminScript, articleOrganizerContent } from '../src/admin-view';
import type { Env } from '../src/domain';
import type { OrganizerData } from '../src/article-organizer';

const mocks = vi.hoisted(() => ({
  session: { tokenHash: 'a'.repeat(64), username: 'admin' } as object | null,
  verify: vi.fn(async (_env: unknown, _origin: string, _hash: string, token: string) => token === 'valid'),
  organize: vi.fn(),
}));
vi.mock('../src/admin-auth', async original => ({ ...await original<typeof import('../src/admin-auth')>(),
  getAdminSession: vi.fn(async () => mocks.session) }));
vi.mock('../src/admin-csrf', async original => ({ ...await original<typeof import('../src/admin-csrf')>(),
  verifySessionCsrf: mocks.verify }));
vi.mock('../src/article-organizer', async original => ({ ...await original<typeof import('../src/article-organizer')>(),
  organizeArticles: mocks.organize }));

const origin = 'https://admin.test';
const url = new URL('/admin/article-organizer/run', origin);
const env = { ADMIN_ALLOWED_ORIGINS: origin } as Env;
const pending = { runId: 'r1', currentIssue: 363, articleCount: 100, seriesCount: 90, completed: false,
  pending: true, error: 'article_organizer_rollover_pending', rowsRead: 10, rowsWritten: 2 };
const complete = { ...pending, completed: true, pending: false, error: undefined };
function request(mode = 'manual', json = true, csrf = 'valid', source = origin, method = 'POST') {
  return new Request(url, { method, headers: { origin: source, 'content-type': 'application/x-www-form-urlencoded',
    ...(json ? { accept: 'application/json' } : {}) }, ...(method === 'POST' ? { body: new URLSearchParams({ mode, csrf }) } : {}) });
}
afterEach(() => { vi.clearAllMocks(); mocks.session = { tokenHash: 'a'.repeat(64), username: 'admin' }; });

describe('manual organizer route', () => {
  it('requires a session, trusted origin, POST and CSRF before running', async () => {
    mocks.session = null;
    expect((await handleAdminPage(request(), env, url)).status).toBe(401);
    mocks.session = { tokenHash: 'a'.repeat(64), username: 'admin' };
    expect((await handleAdminPage(request('manual', true, 'valid', origin, 'GET'), env, url)).status).toBe(405);
    expect((await handleAdminPage(request('manual', true, 'valid', 'https://other.test'), env, url)).status).toBe(403);
    expect((await handleAdminPage(request('manual', true, 'invalid'), env, url)).status).toBe(403);
    expect(mocks.organize).not.toHaveBeenCalled();
  });
  it('returns the actual manual result for JSON and a pending redirect for forms', async () => {
    mocks.organize.mockResolvedValue(pending);
    const response = await handleAdminPage(request(), env, url);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(await response.json()).toEqual(pending);
    const form = await handleAdminPage(request('manual', false), env, url);
    expect(form.status).toBe(303);
    expect(new URL(form.headers.get('location')!, origin).searchParams.get('run')).toBe('pending');
    expect(mocks.organize).toHaveBeenCalledWith(env, 'manual');
  });
  it('keeps other modes on their existing redirect path and reports real failures', async () => {
    mocks.organize.mockResolvedValue({ ...pending, pending: false, error: 'failure' });
    const failed = await handleAdminPage(request(), env, url);
    expect(failed.status).toBe(503);
    expect(await failed.json()).toMatchObject({ completed: false, error: 'failure' });
    for (const mode of ['targeted', 'repair', 'reprocess']) {
      const response = await handleAdminPage(request(mode), env, url);
      expect(response.status).toBe(303);
      expect(new URL(response.headers.get('location')!, origin).searchParams.get('run')).toBe('failed');
      expect(mocks.organize).toHaveBeenCalledWith(env, mode);
    }
    mocks.organize.mockResolvedValue(complete);
    expect(await (await handleAdminPage(request(), env, url)).json()).toEqual(JSON.parse(JSON.stringify(complete)));
  });
});

async function browser(pages: Array<Record<string, unknown>>) {
  const script = await adminScript().text();
  const section = script.slice(script.indexOf('  const manualForm ='), script.indexOf('  const impactForm ='));
  const handlers: Record<string, (event: { preventDefault(): void }) => unknown> = {};
  const clicks: Record<string, () => void> = {};
  const form = { action: url.toString(), addEventListener: (name: string, fn: typeof handlers[string]) => { handlers[name] = fn; } };
  const start = { disabled: false }, stop = { disabled: true, addEventListener: (name: string, fn: () => void) => { clicks[name] = fn; } };
  const output = { textContent: '' };
  const elements: Record<string, unknown> = { 'organizer-manual-form': form, 'organizer-manual-start': start,
    'organizer-manual-stop': stop, 'organizer-manual-status': output };
  const fetch = vi.fn(async (_url: string, _options: RequestInit) => ({ ok: true, json: async () => pages.shift() }));
  new Function('document', 'window', 'fetch', 'URLSearchParams', 'FormData', section)(
    { getElementById: (id: string) => elements[id] }, { setTimeout: (fn: () => void) => fn() }, fetch,
    URLSearchParams, class { *[Symbol.iterator]() { yield ['csrf', 'valid']; yield ['mode', 'manual']; } });
  return { fetch, start, stop, output, clicks, submit: () => handlers.submit({ preventDefault() {} }) };
}

describe('manual organizer continuation UI', () => {
  it('renders a CSRF protected fallback and serially continues until completion', async () => {
    const data = { lastRun: null, scopeStats: {}, series: [], records: [], frequency: [], currentPredictions: [], rules: [] } as unknown as OrganizerData;
    const html = articleOrganizerContent(data, 'valid', 'overview');
    expect(html).toContain('id="organizer-manual-form"');
    expect(html).toContain('name="csrf" value="valid"');
    expect(html).toContain('src="/admin/app.js"');
    const ui = await browser([pending, complete]);
    expect(ui.fetch).not.toHaveBeenCalled();
    await ui.submit();
    expect(ui.fetch).toHaveBeenCalledTimes(2);
    expect(String(ui.fetch.mock.calls[0][1].body)).toContain('csrf=valid');
    expect(ui.output.textContent).toContain('读取 20 行、写入 4 行');
    expect(ui.output.textContent).toContain('已完成');
  });
  it('pauses at the request or resource budget and stops on failures', async () => {
    const max = await browser(Array.from({ length: 12 }, () => pending));
    await max.submit();
    expect(max.fetch).toHaveBeenCalledTimes(12);
    expect(max.output.textContent).toContain('请求上限');
    const budget = await browser([{ ...pending, rowsRead: 100000 }]);
    await budget.submit();
    expect(budget.fetch).toHaveBeenCalledTimes(1);
    expect(budget.output.textContent).toContain('预算');
    const failure = await browser([{ ...pending, pending: false, error: 'failure' }]);
    await failure.submit();
    expect(failure.fetch).toHaveBeenCalledTimes(1);
    expect(failure.output.textContent).toContain('已停止');
  });
  it('waits for an in flight request when stopped and allows a later resume', async () => {
    const ui = await browser([pending, complete]);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    ui.fetch.mockImplementationOnce(async () => { await gate; return { ok: true, json: async () => pending }; });
    const running = ui.submit();
    ui.clicks.click();
    expect(ui.fetch).toHaveBeenCalledTimes(1);
    release(); await running;
    expect(ui.output.textContent).toContain('已停止');
    expect(ui.start.disabled).toBe(false);
    await ui.submit();
    expect(ui.output.textContent).toContain('已完成');
  });
});
