import { readdir, readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPlatformProxy, unstable_splitSqlQuery, type PlatformProxy } from 'wrangler';
import { hashAdminPassword } from '../src/admin-password';
import { nowIso, type Env } from '../src/domain';
import worker from '../src/index';
import { adminScript, articleCenterNav } from '../src/admin-view';
import { listArticleCollectionDates, listArticleFilterOptions } from '../src/article-admin';
import { listImageCollectionDates } from '../src/image-admin';

const origin = 'https://article-admin.test';
const password = 'test-article-admin-password';
const pepper = '09'.repeat(32);

describe('admin article center', () => {
  let platform: PlatformProxy<Env> | undefined;
  let env: Env;
  let adminCookie = '';

  beforeAll(async () => {
    platform = await getPlatformProxy<Env>({ configPath: 'wrangler.admin-local.toml', persist: false, remoteBindings: false });
    env = { ...platform.env, ADMIN_PASSWORD_PEPPER: pepper, ADMIN_ALLOWED_ORIGINS: origin };
    const migrations = new URL('../migrations/', import.meta.url);
    const files = (await readdir(migrations)).filter((name) => name.endsWith('.sql')).sort();
    for (const file of files) {
      const sql = await readFile(new URL(file, migrations), 'utf8');
      await env.DB.batch(unstable_splitSqlQuery(sql).map((query) => env.DB.prepare(query)));
    }
    const salt = '13'.repeat(16);
    await env.DB.prepare('INSERT INTO admin_users(username,password_salt,password_hash,created_at) VALUES(?,?,?,?)')
      .bind('article-admin', salt, await hashAdminPassword(password, salt, pepper), nowIso()).run();
    const now = nowIso();
    await env.DB.prepare(`INSERT INTO sources(source_key,name,base_url,homepage_url,lottery_id,license_status,access_status,is_enabled,request_timeout_ms,concurrency_limit,retry_limit,rules_version,created_at,updated_at)
      VALUES('fixture-source','Fixture 来源','https://fixture.invalid/','https://fixture.invalid/','new_macau_mark_six','approved','unknown',1,15000,1,1,1,?,?)`).bind(now, now).run();
    await env.DB.prepare(`INSERT INTO sources(source_key,name,base_url,homepage_url,lottery_id,license_status,access_status,is_enabled,request_timeout_ms,concurrency_limit,retry_limit,rules_version,created_at,updated_at)
      VALUES('993345','金多宝心水论坛','https://993345.com/','https://993345.com/','new_macau_mark_six','approved','unknown',1,15000,1,1,1,?,?)`).bind(now, now).run();
    await env.DB.prepare(`INSERT INTO source_columns(source_id,column_key,name,list_url,rules_json,schedule_json,is_enabled,rules_version,created_at,updated_at)
      VALUES(2,'xinsui-48','心水资料','https://993345.com/list.aspx?id=48','{}','{}',1,1,?,?)`).bind(now, now).run();
    await env.DB.prepare(`INSERT INTO source_columns(source_id,column_key,name,list_url,rules_json,schedule_json,is_enabled,rules_version,created_at,updated_at)
      VALUES(2,'wrong-column','错误历史栏','https://993345.com/list.aspx?id=49','{}','{}',1,1,?,?)`).bind(now, now).run();
    const task = await env.DB.prepare(`INSERT INTO collection_tasks(task_key,task_type,source_id,column_id,status,progress,payload_json,created_at,updated_at)
      VALUES('test:993345','listing',2,1,'succeeded','result_committed','{}',?,?) RETURNING id`).bind(now, now).first<{ id: number }>();
    await env.DB.prepare(`INSERT INTO collector_ingest_ledger(ingest_idempotency_key,task_id,source_id,column_id,source_article_id,content_hash,status,created_at,updated_at)
      VALUES('ledger-993345',?,?,1,'2147470474','hash-993345','committed',?,?)`).bind(task!.id, 2, now, now).run();
    await env.DB.prepare(`INSERT INTO articles(source_id,source_article_id,title,body_html,body_text,source_url,collected_at,updated_at,content_hash,review_status,is_prediction)
      VALUES(1,'fixture-1','Fixture 文章','<p>Fixture 正文</p>','Fixture 正文','https://fixture.invalid/article/1',?,?,?,'approved',1)`).bind(now, now, 'fixture-hash').run();
    const article = await env.DB.prepare(`INSERT INTO articles(source_id,source_article_id,title,body_html,body_text,source_url,collected_at,updated_at,content_hash,review_status,is_prediction)
      VALUES(2,'2147470474','341期：夜雨精选','<p>第一行</p><p>第二行</p>','第一行\n第二行','https://993345.com/article.aspx?id=2147470474',?,?,?,'pending_review',1) RETURNING id`).bind(now, now, 'real-hash').first<{ id: number }>();
    await env.DB.prepare('UPDATE articles SET source_column_id=1 WHERE id=?').bind(article!.id).run();
    await env.DB.prepare(`INSERT INTO collector_ingest_ledger(ingest_idempotency_key,task_id,source_id,column_id,source_article_id,content_hash,status,created_at,updated_at)
      VALUES('ledger-993345-wrong',?,?,2,'2147470474','hash-993345','committed',?,?)`).bind(task!.id, 2, now, now).run();
    await env.DB.prepare(`INSERT INTO images(sha256,object_key,content_type,byte_size,source_url,created_at)
      VALUES(?,'articles/test/image.png','image/png',68,'https://993345.com/image.png',?)`).bind('a'.repeat(64), now).run();
    await env.DB.prepare('INSERT INTO article_images(article_id,image_id,sort_order) VALUES(?,?,0)').bind(article!.id, 1).run();

    const login = await worker.fetch(new Request(new URL('/admin/login', origin)), env);
    const csrf = (await login.text()).match(/name="csrf" value="([a-f0-9]{64})"/)?.[1];
    const loginCookie = login.headers.get('set-cookie')?.split(';')[0];
    const authenticated = await worker.fetch(new Request(new URL('/admin/login', origin), {
      method: 'POST', headers: { origin, cookie: loginCookie ?? '' },
      body: new URLSearchParams({ username: 'article-admin', password, csrf: csrf ?? '' }),
    }), env);
    adminCookie = authenticated.headers.get('set-cookie')?.split(';')[0] ?? '';
    expect(authenticated.status).toBe(303);
  }, 30_000);

  afterAll(async () => { await platform?.dispose(); });

  function request(path: string, headers: Record<string, string> = { cookie: adminCookie }): Promise<Response> {
    return worker.fetch(new Request(new URL(path, origin), { headers }), env);
  }

  it('requires an admin session and lists real articles from D1', async () => {
    expect((await request('/api/admin/articles', {})).status).toBe(401);
    const response = await request('/api/admin/articles?sourceId=2&columnId=1&q=夜雨&limit=1');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ total: 1, items: [expect.objectContaining({ id: 2, sourceName: '金多宝心水论坛', columnName: '心水资料', imageCount: 1 })] });

    const page = await request('/admin/articles');
    const html = await page.text();
    expect(page.status).toBe(200);
    expect(html).toContain('Fixture 文章');
    const allPage = await request('/admin/articles?allDates=1');
    expect((await allPage.text())).toContain('341期：夜雨精选');
    expect(html).not.toContain('此入口的详情与业务操作将在后续阶段提供');
  });

  it('filters by channel and renders the live dynamic column navigation', async () => {
    const filtered = await request('/api/admin/articles?channel=xinsui-48');
    expect(filtered.status).toBe(200);
    expect(await filtered.json()).toMatchObject({ total: 1, items: [expect.objectContaining({ id: 2 })] });
    const nav = articleCenterNav('all', '1', [
      { id: 1, name: '金牌彩图', sourceId: 1, sourceName: '测试来源', columnKey: 'gold-color' },
      { id: 2, name: '玄机图库', sourceId: 1, sourceName: '测试来源', columnKey: 'mystery-gallery' },
      { id: 3, name: '四不像图', sourceId: 1, sourceName: '测试来源', columnKey: 'four-looks' },
      { id: 4, name: '精华帖子', sourceId: 1, sourceName: '测试来源', columnKey: 'featured-posts' },
      { id: 5, name: '高手精帖', sourceId: 1, sourceName: '测试来源', columnKey: 'expert-posts' },
    ]);
    expect(nav).toContain('href="/admin/articles?view=all&columnId=1"');
    expect(nav).toContain('aria-current="page"');
    expect(nav).not.toContain('十二码中特图');
    expect(nav).toContain('玄机图库');
    expect(nav).toContain('四不像图');
    expect(nav).toContain('精华帖子');
    expect(nav).toContain('高手精帖');
    const wrongColumn = await request('/api/admin/articles?sourceId=2&columnId=2');
    expect(wrongColumn.status).toBe(200);
    expect(await wrongColumn.json()).toMatchObject({ total: 0, items: [] });
    const wrongChannel = await request('/api/admin/articles?channel=wrong-column');
    expect(wrongChannel.status).toBe(200);
    expect(await wrongChannel.json()).toMatchObject({ total: 0, items: [] });
  });

  it('does not render historical channel links when the live column list is empty', () => {
    expect(articleCenterNav('all')).not.toContain('玄机图库');
  });

  it('supports article detail, pagination and image associations without writing D1', async () => {
    const before = await env.DB.prepare('SELECT COUNT(*) AS count FROM articles').first<{ count: number }>();
    const detail = await request('/api/admin/articles/2');
    const json = await detail.json() as { bodyText: string; images: Array<{ imageId: number; url: string }>; columnName: string };
    expect(detail.status).toBe(200);
    expect(json).toMatchObject({ bodyText: '第一行\n第二行', columnName: '心水资料', images: [{ imageId: 1, url: '/api/admin/articles/2/images/1' }] });

    const page = await request('/admin/articles/2');
    const html = await page.text();
    expect(page.status).toBe(200);
    expect(html).toContain('<p>第一行</p><p>第二行</p>');
    expect(html).toContain('/api/admin/articles/2/images/1');
    expect(html).not.toContain('第一行<br>第二行');

    const secondPage = await request('/api/admin/articles?limit=1&offset=1');
    expect(await secondPage.json()).toMatchObject({ total: 2, offset: 1, items: [expect.objectContaining({ id: 1 })] });
    const after = await env.DB.prepare('SELECT COUNT(*) AS count FROM articles').first<{ count: number }>();
    expect(after?.count).toBe(before?.count);
  });

  it('merges the image center into the article center and keeps the image API session-protected', async () => {
    expect((await request('/api/admin/images', {})).status).toBe(401);
    const images = await request('/api/admin/images?limit=10');
    expect(images.status).toBe(200);
    expect(await images.json()).toMatchObject({ total: 1, items: [expect.objectContaining({ id: 1, articleCount: 1, sourceName: '金多宝心水论坛' })] });
    const gallery = await request('/admin/articles?view=gallery');
    expect(gallery.status).toBe(200);
    expect(await gallery.text()).toContain('图片图库');
    expect((await request('/admin/images')).status).toBe(404);
  });

  it('interprets collected date filters as Beijing calendar dates over stored UTC', async () => {
    await env.DB.prepare("UPDATE articles SET collected_at='2026-12-06T16:00:00.000Z' WHERE id=2").run();
    await env.DB.prepare("UPDATE articles SET collected_at='2026-12-07T16:00:00.000Z' WHERE id=1").run();
    const response = await request('/api/admin/articles?collectedFrom=2026-12-07&collectedTo=2026-12-07');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ total: 1, items: [expect.objectContaining({ id: 2 })] });
  });

  it('builds source/subcolumn and collection-date navigation from D1', async () => {
    await env.DB.prepare("UPDATE articles SET collected_at='2026-12-06T16:00:00.000Z' WHERE id=2").run();
    await env.DB.prepare("UPDATE articles SET collected_at='2026-12-07T16:00:00.000Z' WHERE id=1").run();
    const dates = await listArticleCollectionDates(env, { q: '', offset: 0, limit: 20 });
    expect(dates).toEqual([
      { date: '2026-12-08', count: 1 },
      { date: '2026-12-07', count: 1 },
    ]);
    const imageDates = await listImageCollectionDates(env, { q: '', offset: 0, limit: 20 });
    expect(imageDates).toEqual([{ date: '2026-12-07', count: 1 }]);
    const options = await listArticleFilterOptions(env);
    const page = await request('/admin/articles?sourceId=2&allDates=1');
    const html = await page.text();
    expect(page.headers.get('content-security-policy')).toContain("connect-src 'self'");
    expect(html).toContain('主栏目（按来源）');
    expect(html).toContain('金多宝心水论坛');
    expect(html).toContain('金多宝心水论坛 — 子栏目');
    expect(html).toContain('批量手动采集');
    expect(html).toContain('立即手动采集');
    expect(html).toContain('data-csrf=');
    expect(html).toContain('/admin/app.js');
    expect(await adminScript().text()).toContain('/api/admin/columns/manual-run-batch');
    expect(html).toContain('2026-12-07');
    expect(html).not.toContain('Fixture 文章');
    expect(options.columns.some((column) => column.sourceId === 2 && column.name === '心水资料')).toBe(true);
  });
});
