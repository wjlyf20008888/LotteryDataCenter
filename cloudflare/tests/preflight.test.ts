import { readdir, readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getPlatformProxy, unstable_splitSqlQuery, type PlatformProxy } from 'wrangler';
import { addDays, beijingDate, LOTTERY_ID, nowIso, sha256Hex, type Env } from '../src/domain';
import { ensureArchive, ensureSource, upsertArticle } from '../src/db';
import { hashAdminPassword } from '../src/admin-password';
import worker from '../src/index';

const localToken = 'local-only-preflight-token';
const pepper = '08'.repeat(32);
const adminPassword = 'test-password-only';
const origin = 'https://preflight.invalid';
const png = Uint8Array.from(Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jBFsAAAAASUVORK5CYII=',
  'base64',
));

describe('Cloudflare local deployment preflight', () => {
  let platform: PlatformProxy<Env> | undefined;
  let env: Env;
  const date = addDays(beijingDate(), -1);

  beforeAll(async () => {
    platform = await getPlatformProxy<Env>({ configPath: 'wrangler.admin-local.toml', persist: false, remoteBindings: false });
    env = {
      ...platform.env, ADMIN_TOKEN: localToken, ADMIN_PASSWORD_PEPPER: pepper,
      ADMIN_ALLOWED_ORIGINS: origin + ',http://127.0.0.1:8795,http://localhost:8795',
    };
    const migrations = new URL('../migrations/', import.meta.url);
    const files = (await readdir(migrations)).filter((name) => name.endsWith('.sql')).sort();
    for (const file of files) {
      const sql = await readFile(new URL(file, migrations), 'utf8');
      await env.DB.batch(unstable_splitSqlQuery(sql).map((query) => env.DB.prepare(query)));
    }
    const salt = '12'.repeat(16);
    await env.DB.prepare("INSERT INTO admin_users(username,password_salt,password_hash,created_at) VALUES('test-admin',?,?,?)")
      .bind(salt, await hashAdminPassword(adminPassword, salt, pepper), nowIso()).run();
  }, 30_000);

  afterAll(async () => { await platform?.dispose(); });

  function request(path: string, token?: string, method = 'GET', bindings = env): Promise<Response> {
    const headers = token ? { authorization: 'Bearer ' + token } : undefined;
    return worker.fetch(new Request(new URL(path, origin), { method, headers }), bindings);
  }

  function adminRequest(path: string, init: RequestInit = {}, bindings = env, base = origin): Promise<Response> {
    return worker.fetch(new Request(new URL(path, base), init), bindings);
  }

  async function loginChallenge(base = origin) {
    const page = await adminRequest('/admin/login', {}, env, base);
    const csrf = (await page.text()).match(/name="csrf" value="([a-f0-9]{64})"/)?.[1];
    const cookie = page.headers.get('set-cookie')?.split(';')[0];
    expect(csrf).toBeTruthy();
    expect(cookie).toBeTruthy();
    return { csrf: csrf!, cookie: cookie! };
  }

  async function login(password = adminPassword, site = origin, ip = '192.0.2.1', bindings = env, remember = false) {
    const { csrf, cookie } = await loginChallenge();
    const form = new URLSearchParams({ username: 'test-admin', password, csrf });
    if (remember) form.set('remember', '1');
    return adminRequest('/admin/login', {
      method: 'POST',
      headers: { origin: site, cookie, 'cf-connecting-ip': ip },
      body: form,
    }, bindings);
  }

  function sessionCookie(response: Response): string {
    const cookie = response.headers.get('set-cookie');
    expect(cookie).toMatch(/^__Host-ldc_admin=[0-9a-f]{64};/);
    return cookie!.split(';')[0];
  }

  function metricCounts(html: string): number[] {
    return [...html.matchAll(/class="panel metric"[^>]*><span>[^<]+<\/span><strong>(\d+)<\/strong>/g)]
      .map((match) => Number(match[1]));
  }

  it('preserves health and the client API bearer contract', async () => {
    expect((await request('/health')).status).toBe(200);
    expect((await request('/api/v1/categories')).status).toBe(401);
    expect((await request('/api/v1/categories', localToken, 'GET', { ...env, ADMIN_TOKEN: undefined })).status).toBe(503);
    const categories = await request('/api/v1/categories', localToken);
    expect(categories.status).toBe(200);
    expect(categories.headers.get('cache-control')).toBe('private, no-store');
    expect(await categories.json()).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ name: '挂牌图文' })]) });
    expect((await request('/api/admin/cleanup', localToken, 'POST')).status).toBe(401);
  });

  it('rejects unauthenticated, invalid, cross-origin and unconfigured logins', async () => {
    const home = await adminRequest('/admin');
    expect(home.status).toBe(302);
    expect(home.headers.get('location')).toBe('/admin/login');
    expect((await adminRequest('/admin/sources')).status).toBe(302);
    const form = await adminRequest('/admin/login');
    const html = await form.text();
    expect(html).toContain('name="remember"');
    expect(html).toContain('管理员登录');
    expect(html).not.toContain('ADMIN_TOKEN');
    expect(form.headers.get('content-security-policy')).toContain("form-action 'self'");
    expect(form.headers.get('referrer-policy')).toBe('same-origin');
    expect(form.headers.get('set-cookie')).toMatch(/^__Host-ldc_login_csrf=.+; Path=\/; HttpOnly; SameSite=Strict; Max-Age=900; Secure$/);
    expect((await login('incorrect password here')).status).toBe(401);
    expect((await login(adminPassword, 'https://other.invalid')).status).toBe(403);
    expect((await login(adminPassword, origin, '192.0.2.2', { ...env, ADMIN_PASSWORD_PEPPER: undefined })).status).toBe(503);
    const oversized = await adminRequest('/admin/login', {
      method: 'POST', headers: { origin }, body: new URLSearchParams({ username: 'test-admin', password: 'x'.repeat(4100) }),
    });
    expect(oversized.status).toBe(400);
  });

  it.each(['http://127.0.0.1:8795', 'http://localhost:8795'])('accepts strictly matching browser and Referer-only sources on %s', async (base) => {
    const peer = base.includes('127.0.0.1') ? 'http://localhost:8795' : 'http://127.0.0.1:8795';
    const { csrf, cookie } = await loginChallenge(base);
    expect(cookie).toMatch(/^ldc_login_csrf_local=/);
    const post = (headers: Record<string, string>, token: string | undefined = csrf) => {
      const body = new URLSearchParams({ username: 'test-admin', password: adminPassword });
      if (token !== undefined) body.set('csrf', token);
      return adminRequest('/admin/login', {
        method: 'POST', headers: { host: new URL(base).host, cookie, 'cf-connecting-ip': '192.0.2.6', ...headers }, body,
      }, env, base);
    };
    expect((await post({ origin: peer, referer: base + '/admin/login' })).status).toBe(403);
    expect((await post({ origin: base.replace(':8795', ':8796') })).status).toBe(403);
    expect((await post({ origin: 'null', referer: base + '/admin/login' })).status).toBe(403);
    expect((await post({ origin: base, host: 'other.invalid', 'x-forwarded-host': new URL(base).host })).status).toBe(403);
    expect((await post({ origin: base, cookie: '' })).status).toBe(403);
    expect((await post({ origin: base }, '')).status).toBe(403);
    expect((await post({ origin: base }, 'f'.repeat(64))).status).toBe(403);
    expect((await post({ referer: peer + '/admin/login' })).status).toBe(403);
    expect((await post({})).status).toBe(403);
    expect((await post({ origin: base })).status).toBe(303);
    expect((await post({ referer: base + '/admin/login' })).status).toBe(303);
  });

  it('rejects a form with no CSRF field and refuses unconfigured target origins', async () => {
    const { cookie } = await loginChallenge();
    const missing = await adminRequest('/admin/login', {
      method: 'POST', headers: { cookie, origin },
      body: new URLSearchParams({ username: 'test-admin', password: adminPassword }),
    });
    expect(missing.status).toBe(403);
    expect(await missing.text()).toContain('校验令牌已失效');
    expect((await adminRequest('/admin/login', {}, env, 'https://other.invalid')).status).toBe(403);
    expect((await adminRequest('/admin/login', {}, { ...env, ADMIN_ALLOWED_ORIGINS: '*' })).status).toBe(403);
  });

  it('reports D1 read quota failures as temporary authentication unavailability', async () => {
    const { csrf, cookie } = await loginChallenge();
    const quotaError = new Error('D1 row read quota exceeded');
    const quotaDb = {
      batch: async () => { throw quotaError; },
      prepare: () => { throw quotaError; },
    } as unknown as Env['DB'];
    const response = await adminRequest('/admin/login', {
      method: 'POST', headers: { origin, cookie, 'cf-connecting-ip': '192.0.2.30' },
      body: new URLSearchParams({ username: 'test-admin', password: adminPassword, csrf }),
    }, { ...env, DB: quotaDb });
    expect(response.status).toBe(503);
    expect(await response.text()).toContain('D1');
  });

  it('uses a secure session across all modules, protects writes, and invalidates it on logout', async () => {
    const response = await login();
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/admin');
    expect(response.headers.get('set-cookie')).toMatch(/HttpOnly; SameSite=Strict; Max-Age=28800; Secure/);
    const cookie = sessionCookie(response);
    const headers = { cookie };
    const token = cookie.split('=')[1];
    const stored = await env.DB.prepare('SELECT token_hash FROM admin_sessions WHERE token_hash=?')
      .bind(await sha256Hex(token)).first<string>('token_hash');
    expect(stored).not.toBe(token);
    expect(stored).toHaveLength(64);
    for (const path of ['', '/calendar', '/articles', '/issues', '/sources', '/collection', '/lifecycle', '/sync', '/settings']) {
      const page = await adminRequest('/admin' + path, { headers });
      expect(page.status).toBe(200);
      expect(await page.text()).toContain('后台导航');
    }
    expect((await adminRequest('/admin/images', { headers })).status).toBe(404);
    const identity = await (await adminRequest('/api/admin/session', { headers })).json<{ csrfToken: string }>();
    expect(identity).toMatchObject({ username: 'test-admin', expiresAt: expect.any(String), csrfToken: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect((await adminRequest('/api/v1/categories', { headers })).status).toBe(401);
    expect((await adminRequest('/api/admin/cleanup', { method: 'POST', headers })).status).toBe(403);
    expect((await adminRequest('/api/admin/cleanup', { method: 'POST', headers: { cookie, origin } })).status).toBe(403);
    expect((await adminRequest('/api/admin/cleanup', { method: 'POST', headers: {
      cookie, origin: 'https://other.invalid', 'x-csrf-token': identity.csrfToken,
    } })).status).toBe(403);
    expect((await adminRequest('/admin/logout', { headers })).status).toBe(405);
    expect((await adminRequest('/admin/logout', { method: 'POST', headers })).status).toBe(403);
    expect((await adminRequest('/admin/logout', { method: 'POST', headers: { cookie, origin } })).status).toBe(403);
    const logout = await adminRequest('/admin/logout', {
      method: 'POST', headers: { cookie, origin }, body: new URLSearchParams({ csrf: identity.csrfToken }),
    });
    expect(logout.status).toBe(303);
    expect(logout.headers.get('set-cookie')).toContain('Max-Age=0');
    const replayedPage = await adminRequest('/admin/calendar', { headers });
    expect(replayedPage.status).toBe(302);
    expect(replayedPage.headers.get('location')).toBe('/admin/login');
    expect(replayedPage.headers.get('cache-control')).toBe('private, no-store');
    expect((await adminRequest('/api/admin/session', { headers })).status).toBe(401);
  });

  it('keeps the default session short and opts into a fixed 30-day session', async () => {
    const short = await login(adminPassword, origin, '192.0.2.20');
    expect(short.headers.get('set-cookie')).toMatch(/Max-Age=28800/);
    const shortToken = sessionCookie(short).split('=')[1];
    const shortRow = await env.DB.prepare('SELECT expires_at FROM admin_sessions WHERE token_hash=?')
      .bind(await sha256Hex(shortToken)).first<{ expires_at: number }>();
    expect(shortRow?.expires_at).toBeGreaterThan(Math.floor(Date.now() / 1000) + 28_000);
    expect(shortRow?.expires_at).toBeLessThan(Math.floor(Date.now() / 1000) + 29_000);

    const remembered = await login(adminPassword, origin, '192.0.2.21', env, true);
    expect(remembered.headers.get('set-cookie')).toMatch(/Max-Age=2592000/);
    const rememberedToken = sessionCookie(remembered).split('=')[1];
    const rememberedRow = await env.DB.prepare('SELECT expires_at FROM admin_sessions WHERE token_hash=?')
      .bind(await sha256Hex(rememberedToken)).first<{ expires_at: number }>();
    expect(rememberedRow?.expires_at).toBeGreaterThan(Math.floor(Date.now() / 1000) + 2_590_000);
    expect(rememberedRow?.expires_at).toBeLessThan(Math.floor(Date.now() / 1000) + 2_594_000);
    const rememberedCookie = sessionCookie(remembered);
    const identity = await (await adminRequest('/api/admin/session', { headers: { cookie: rememberedCookie } })).json<{ expiresAt: string }>();
    expect(Math.floor(Date.parse(identity.expiresAt) / 1000)).toBe(rememberedRow?.expires_at);
    const settings = await adminRequest('/admin/settings', { headers: { cookie: rememberedCookie } });
    expect(await settings.text()).toMatch(/\d{4}/);
  });

  it('renders current account, schedule and truthful empty D1 states', async () => {
    const cookie = sessionCookie(await login(adminPassword, origin, '192.0.2.7'));
    const dashboard = await adminRequest('/admin', { headers: { cookie } });
    const html = await dashboard.text();
    expect(dashboard.headers.get('cache-control')).toBe('private, no-store');
    expect(html).toContain('<div class="account"><span>test-admin</span>');
    expect(html).toContain('退出登录');
    expect(html).toContain('调度已暂停');
    expect(html).toContain('暂无归档、已发布资料或失败任务。');
    expect(html).toContain('实时采集统计');
    expect(html).toContain('按来源采集统计');
    expect(metricCounts(html)).toEqual([0, 0, 0, 0]);
    const active = await adminRequest('/admin', { headers: { cookie } }, { ...env, SCHEDULED_JOBS_ENABLED: 'true' });
    expect(await active.text()).toContain('调度已开启');
    for (const [path, text] of [
      ['calendar', '最近 14 天暂无归档资料'], ['articles', '共 0 篇'],
      ['articles?view=gallery', '没有图片'], ['issues', '暂无开奖资料'], ['sources', '暂无已登记来源'],
      ['collection', '暂无采集任务'], ['sync', '暂无增量同步记录'],
    ]) {
      const page = await adminRequest('/admin/' + path, { headers: { cookie } });
      expect(page.status).toBe(200);
      expect(await page.text()).toContain(text);
    }
  });

  it('requires an admin session on every management API route and CSRF for writes', async () => {
    const routes = [
      ['/api/admin/session', 'GET'], ['/api/admin/sources', 'GET'], ['/api/admin/tasks', 'GET'],
      ['/api/admin/sources', 'POST'], ['/api/admin/tasks/999/cancel', 'POST'],
      ['/api/admin/cleanup', 'POST'], ['/api/admin/withdraw', 'POST'],
    ] as const;
    const nonAdminHeaders: Record<string, string>[] = [{ origin }, { origin, authorization: 'Bearer ' + localToken }];
    for (const [path, method] of routes) {
      for (const headers of nonAdminHeaders) {
        const response = await adminRequest(path, { method, headers });
        expect(response.status).toBe(401);
        expect(response.headers.get('cache-control')).toBe('private, no-store');
      }
    }
    const cookie = sessionCookie(await login(adminPassword, origin, '192.0.2.8'));
    const { csrfToken } = await (await adminRequest('/api/admin/session', { headers: { cookie } })).json<{ csrfToken: string }>();
    const withdraw = { method: 'POST', body: '{}' };
    expect((await adminRequest('/api/admin/withdraw', {
      ...withdraw, headers: { cookie, origin, 'content-type': 'application/json' },
    })).status).toBe(403);
    expect((await adminRequest('/api/admin/withdraw', {
      ...withdraw, headers: { cookie, origin, 'content-type': 'application/json', 'x-csrf-token': csrfToken },
    })).status).toBe(400);
    expect((await adminRequest('/api/admin/sources', {
      method: 'POST', headers: { cookie, origin, 'content-type': 'application/json' }, body: '{}',
    })).status).toBe(403);
    expect((await adminRequest('/api/admin/sources', {
      method: 'POST', headers: { cookie, origin, 'content-type': 'application/json', 'x-csrf-token': csrfToken }, body: '{}',
    })).status).toBe(400);
  });

  it('ignores expired sessions and sessions for disabled accounts', async () => {
    const stale = sessionCookie(await login(adminPassword, origin, '192.0.2.3'));
    await env.DB.prepare('UPDATE admin_sessions SET expires_at=0 WHERE token_hash=?').bind(await sha256Hex(stale.split('=')[1])).run();
    const staleHeaders = { cookie: stale, origin };
    const page = await adminRequest('/admin/settings', { headers: staleHeaders });
    expect(page.status).toBe(302);
    expect(page.headers.get('location')).toBe('/admin/login');
    expect((await adminRequest('/api/admin/session', { headers: staleHeaders })).status).toBe(401);
    expect((await adminRequest('/api/admin/cleanup', { method: 'POST', headers: staleHeaders })).status).toBe(401);
    expect((await adminRequest('/api/admin/withdraw', { method: 'POST', headers: staleHeaders })).status).toBe(401);
    const active = sessionCookie(await login(adminPassword, origin, '192.0.2.3'));
    await env.DB.prepare("UPDATE admin_users SET enabled=0 WHERE username='test-admin'").run();
    try {
      expect((await adminRequest('/api/admin/session', { headers: { cookie: active } })).status).toBe(401);
      expect((await login(adminPassword, origin, '192.0.2.3')).status).toBe(401);
    } finally {
      await env.DB.prepare("UPDATE admin_users SET enabled=1 WHERE username='test-admin'").run();
    }
  });

  it('limits repeated login attempts', async () => {
    for (let i = 0; i < 8; i++) expect((await login('incorrect password here', origin, '192.0.2.4')).status).toBe(401);
    const blocked = await login(adminPassword, origin, '192.0.2.4');
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('retry-after')).toBe('900');
  });

  it('keeps the login limit atomic for concurrent requests and starts a new window after expiry', async () => {
    const ip = '192.0.2.11';
    const key = await sha256Hex('admin-login:' + ip);
    const responses = await Promise.all(
      Array.from({ length: 12 }, () => login('incorrect password here', origin, ip)),
    );
    expect(responses.map((response) => response.status).sort()).toEqual([
      401, 401, 401, 401, 401, 401, 401, 401, 429, 429, 429, 429,
    ]);
    const readAttempts = () => env.DB.prepare('SELECT attempts FROM admin_login_limits WHERE client_hash = ?')
      .bind(key).first<number>('attempts');
    expect(await readAttempts()).toBe(8);
    await env.DB.prepare('UPDATE admin_login_limits SET expires_at = 0 WHERE client_hash = ?').bind(key).run();
    expect((await login('incorrect password here', origin, ip)).status).toBe(401);
    expect(await readAttempts()).toBe(1);
  });

  it('uses migrated task columns and keeps the cron entry inactive with pilot settings', async () => {
    const columns = await env.DB.prepare("PRAGMA table_info('collection_tasks')").all<{ name: string }>();
    expect(columns.results.map(({ name }) => name)).toEqual(expect.arrayContaining(['source_article_id', 'category_slug']));
    expect(env.SCHEDULED_JOBS_ENABLED).toBe('false');
    const scheduled = {
      cron: '* * * * *',
      scheduledTime: new Date(date + 'T08:00:00+08:00').getTime(),
      noRetry: vi.fn(),
    };
    // These throwing sentinels make the test fail before any outbound I/O if the guard regresses.
    const prepare = vi.fn(() => { throw new Error('pilot must not query D1 during cron'); });
    const outbound = vi.fn(() => { throw new Error('pilot must not fetch a source'); });
    vi.stubGlobal('fetch', outbound);
    try {
      await worker.scheduled(scheduled, { ...env, DB: { prepare } as unknown as D1Database });
      expect(prepare).not.toHaveBeenCalled();
      expect(outbound).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('round-trips D1/R2 fixtures and withholds off-target and expired content after review-gate removal', async () => {
    const approvedSource = await ensureSource(env, 'local-approved', 'https://approved.invalid');
    const unapprovedSource = await ensureSource(env, 'local-unapproved', 'https://unapproved.invalid');
    await env.DB.prepare("UPDATE sources SET license_status='approved' WHERE id=?").bind(approvedSource).run();
    await env.DB.prepare("UPDATE sources SET license_status='pending_review' WHERE id=?").bind(unapprovedSource).run();
    const fixture = {
      title: 'Local test fixture',
      bodyHtml: '<p>Local test fixture</p>',
      bodyText: 'Local test fixture',
      sourceUrl: 'https://approved.invalid/local-test',
      categorySlug: '挂牌图文',
      archiveDate: date,
      issueNo: 1,
      lotteryId: LOTTERY_ID,
      reviewStatus: 'approved' as const,
      imageUrls: [],
      isPrediction: true,
    };
    const visible = await upsertArticle(env, approvedSource, { ...fixture, sourceArticleId: 'visible' });
    const pending = await upsertArticle(env, approvedSource, { ...fixture, sourceArticleId: 'pending', reviewStatus: 'pending_review' });
    const other = await upsertArticle(env, approvedSource, { ...fixture, sourceArticleId: 'other', lotteryId: 'other' });
    const unapproved = await upsertArticle(env, unapprovedSource, { ...fixture, sourceArticleId: 'unapproved' });
    const expiredDate = addDays(date, -30);
    const expired = await upsertArticle(env, approvedSource, { ...fixture, sourceArticleId: 'expired', archiveDate: expiredDate });
    await env.DB.prepare("UPDATE archives SET cloud_status='expired' WHERE archive_date=?").bind(expiredDate).run();

    const digest = await sha256Hex(png.buffer as ArrayBuffer);
    const key = 'local-preflight/pixel.png';
    await env.IMAGES_BUCKET.put(key, png, { httpMetadata: { contentType: 'image/png' } });
    const image = await env.DB.prepare(
      "INSERT INTO images(sha256,object_key,content_type,byte_size,source_url,created_at) VALUES(?,?,'image/png',?,?,?) RETURNING id",
    ).bind(digest, key, png.byteLength, fixture.sourceUrl, nowIso()).first<number>('id');
    expect(image).toBeTypeOf('number');
    const link = (article: number) => env.DB.prepare('INSERT INTO article_images(article_id,image_id) VALUES(?,?)').bind(article, image).run();
    await link(pending);
    // Migration 0014 removes review_status as a publication gate. The pending
    // label is retained for clients, but an approved source/archive remains visible.
    expect((await request('/api/v1/images/' + image, localToken)).status).toBe(200);
    await link(visible);

    const imageResponse = await request('/api/v1/images/' + image, localToken);
    expect(imageResponse.status).toBe(200);
    expect(imageResponse.headers.get('content-type')).toBe('image/png');
    expect(await sha256Hex(await imageResponse.arrayBuffer())).toBe(digest);
    await env.DB.prepare("INSERT INTO collection_tasks(task_key,task_type,status,created_at,updated_at) VALUES('local-failure','fixture','failed',?,?)")
      .bind(nowIso(), nowIso()).run();
    const cookie = sessionCookie(await login(adminPassword, origin, '192.0.2.9'));
    const dashboard = await (await adminRequest('/admin', { headers: { cookie } })).text();
    expect(metricCounts(dashboard)).toEqual([2, 2, 1, 1]);
    expect(dashboard).toMatch(/有效采集文章<\/span><b>5<\/b>/);
    expect(dashboard).toMatch(/今日采集文章<\/span><b>5<\/b>/);
    expect(dashboard).toMatch(/实际图片记录<\/span><b>1<\/b>/);
    expect(dashboard).toMatch(/文章图片关联总数<\/span><b>2<\/b>/);
    expect(dashboard).toContain('local-approved');
    expect(dashboard).not.toContain('暂无归档、已发布资料或失败任务。');
    const articleModule = await adminRequest('/admin/articles', { headers: { cookie } });
    expect(await articleModule.text()).toContain('Local test fixture');
    await env.IMAGES_BUCKET.delete(key);
    expect((await request('/api/v1/images/' + image, localToken)).status).toBe(404);

    const list = await (await request('/api/v1/articles?date=' + date, localToken)).json<{ items: Array<{ id: number }> }>();
    expect(list.items.map(({ id }) => id).sort((a, b) => a - b)).toEqual([visible, pending].sort((a, b) => a - b));
    for (const id of [other, unapproved, expired]) {
      expect((await request('/api/v1/articles/' + id, localToken)).status).toBe(404);
    }
    const archive = await (await request('/api/v1/archives/' + date + '/articles', localToken)).json<{ articles: Array<{ id: number }> }>();
    expect(archive.articles.map(({ id }) => id).sort((a, b) => a - b)).toEqual([visible, pending].sort((a, b) => a - b));
    expect(archive.articles.find(({ id }) => id === visible)).not.toHaveProperty('bodyHtml');
    const feed = await (await request('/api/v1/sync/changes', localToken)).json<{ changes: Array<{ entityId: number }> }>();
    expect(feed.changes.map(({ entityId }) => entityId).sort((a, b) => a - b)).toEqual([visible, pending].sort((a, b) => a - b));
  });

  it('keeps the 14-day retention boundary and emits the existing expiry sync event', async () => {
    const today = beijingDate();
    const expired = addDays(today, -14);
    const boundary = addDays(today, -13);
    await ensureArchive(env, expired);
    await ensureArchive(env, boundary);
    const cookie = sessionCookie(await login(adminPassword, origin, '192.0.2.5'));
    const { csrfToken } = await (await adminRequest('/api/admin/session', { headers: { cookie } })).json<{ csrfToken: string }>();
    const cleanup = await adminRequest('/api/admin/cleanup', {
      method: 'POST', headers: { cookie, origin, 'x-csrf-token': csrfToken },
    });
    expect(cleanup.status).toBe(200);
    const cloudStatus = (date: string) => env.DB.prepare('SELECT cloud_status FROM archives WHERE archive_date=?')
      .bind(date).first('cloud_status');
    expect(await cloudStatus(expired)).toBe('expired');
    expect(await cloudStatus(boundary)).toBe('not_collected');
    const response = await request('/api/v1/sync/changes', localToken);
    const feed = await response.json<{ changes: Array<{ archiveDate: string; operation: string; payloadJson: string }> }>();
    const expiry = feed.changes.find((event) => event.archiveDate === expired && event.operation === 'expired');
    expect(expiry).toBeDefined();
    expect(JSON.parse(expiry!.payloadJson)).toMatchObject({ localDataPreserved: true, reason: 'natural_retention_expiry' });
  });
});
