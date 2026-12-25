import { readFile, readdir } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getPlatformProxy, unstable_splitSqlQuery, type PlatformProxy } from 'wrangler';
import worker from '../src/index';
import { runCollectionQueue } from '../src/collector';
import { createColumn, createColumns, createSource, listSourceOverviews, setColumnEnabled, setSourceEnabled, updateColumn, updateSource, validateColumnInput, validateSourceInput } from '../src/collection-config';
import { enqueueDueDynamicColumns } from '../src/collection-schedule';
import { runScheduled } from '../src/scheduler';
import { getDispatchDetailData, handleCollectionAdminApi } from '../src/collection-admin';
import { adminScript, collectionContent, lifecycleContent, sourcesContent } from '../src/admin-view';
import { claimTask, enqueueTask } from '../src/collection-tasks';
import { sha256Hex, type Env } from '../src/domain';
import { cleanupArchiveDate } from '../src/lifecycle';
import { previewCommentCleanup, resetCommentSyncCursor } from '../src/comment-admin';

const origin = 'https://collector.example.test';
const token = 'local-collector-test-token';
const png = Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jBFsAAAAASUVORK5CYII=', 'base64'));

describe('dynamic collection management and collector contract', () => {
  let local: PlatformProxy<Env>;
  let env: Env;
  let sourceId: number;
  let columnId: number;

  beforeEach(async () => {
    local = await getPlatformProxy<Env>({ configPath: 'wrangler.collector-local.toml', persist: false, remoteBindings: false });
    const migrationDir = new URL('../migrations/', import.meta.url);
    for (const file of (await readdir(migrationDir)).filter((name) => name.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(file, migrationDir), 'utf8');
      await local.env.DB.batch(unstable_splitSqlQuery(sql).map((statement) => local.env.DB.prepare(statement)));
    }
    env = {
      ...local.env,
      COLLECTOR_API_TOKEN: token,
      DYNAMIC_SCHEDULER_ENABLED: 'true',
      COLLECTION_QUEUE: { sendBatch: async () => undefined } as unknown as Queue<{ taskId: number }>,
    };
    sourceId = await createSource(env, {
      sourceKey: 'example', name: '本地测试来源', baseUrl: origin, homepageUrl: origin,
      lotteryId: 'new_macau_mark_six', requestTimeoutMs: 5000, concurrencyLimit: 1, retryLimit: 2,
    });
    columnId = await createColumn(env, sourceId, {
      columnKey: 'news', name: '测试栏目', listUrl: `${origin}/list.aspx?id=1`,
      parsingRules: { articleLinkSelector: 'a.article', titleSelector: 'h1', bodySelector: '.body' },
      schedule: { intervalMinutes: 30, startTime: '08:00', endTime: '20:30', timezone: 'Asia/Shanghai' },
    });
  }, 30_000);

  afterEach(async () => { await local?.dispose(); });

  async function request(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set('authorization', `Bearer ${token}`);
    return worker.fetch(new Request(`https://worker.example.test${path}`, { ...init, headers }), env);
  }

  it('uses strict enabled booleans, stable conflict/not-found statuses, and honors disabled sources', async () => {
    const invalidEnabled = await handleCollectionAdminApi(new Request('https://worker.example.test/api/admin/sources/1/enabled', { method: 'POST', body: JSON.stringify({ enabled: 'false' }) }), env, '/api/admin/sources/1/enabled');
    expect(invalidEnabled?.status).toBe(400);
    const missing = await handleCollectionAdminApi(new Request('https://worker.example.test/api/admin/sources/999/enabled', { method: 'POST', body: JSON.stringify({ enabled: false }) }), env, '/api/admin/sources/999/enabled');
    expect(missing?.status).toBe(404);
    const duplicate = await handleCollectionAdminApi(new Request('https://worker.example.test/api/admin/sources', { method: 'POST', body: JSON.stringify({ sourceKey: 'example', name: '重复', baseUrl: origin, homepageUrl: origin }) }), env, '/api/admin/sources');
    expect(duplicate?.status).toBe(409);
    const manual = await handleCollectionAdminApi(new Request('https://worker.example.test/api/admin/columns/1/run', { method: 'POST' }), env, '/api/admin/columns/1/run');
    expect(manual?.status).toBe(201);
    const manualBody = await manual?.json() as { taskId: number };
    expect(manualBody).toHaveProperty('taskId');
    const disabledDispatch = await handleCollectionAdminApi(new Request(`https://worker.example.test/api/admin/tasks/${manualBody.taskId}/dispatch`, { method: 'POST' }), env, `/api/admin/tasks/${manualBody.taskId}/dispatch`);
    expect(disabledDispatch?.status).toBe(503);
    expect(await disabledDispatch?.json()).toMatchObject({ dispatchState: 'disabled', error: '分发未启用，请先开启 Preview GitHub 分发配置。' });
    expect(await env.DB.prepare('SELECT dispatch_state AS state,status,last_error_code AS errorCode FROM collector_dispatches WHERE task_ids_json=?').bind(JSON.stringify([manualBody.taskId])).first()).toMatchObject({ state: 'disabled', status: 'failed', errorCode: 'github_actions_dispatch_disabled' });
    expect(await enqueueDueDynamicColumns(env, new Date('2026-12-05T00:00:00.000Z'), new Date('2026-12-05T00:00:00.000Z'))).toBe(1);
    await setSourceEnabled(env, sourceId, false);
    expect(await enqueueDueDynamicColumns(env, new Date('2026-12-05T00:00:00.000Z'), new Date('2026-12-05T00:00:00.000Z'))).toBe(0);
    const claimedAfterDisable = await request('/api/collector/tasks/claim', { method: 'POST', body: JSON.stringify({ workerId: 'disabled-source-worker' }), headers: { 'content-type': 'application/json' } });
    expect((await claimedAfterDisable.json() as { tasks: unknown[] }).tasks).toHaveLength(0);
  });

  it('bulk-registers namespaced AMZC columns without creating tasks or enabling scheduling', async () => {
    const ids = await createColumns(env, sourceId, [
      {
        columnKey: 'amzc-gallery-86', name: '精版好图', listUrl: `${origin}/list.aspx?id=86`,
        parsingRules: { articleLinkSelector: 'a', titleSelector: 'h1', bodySelector: 'div.box' }, articleLimitMode: 'auto', imageLimitMode: 'auto', autoScheduleEnabled: false,
      },
      {
        columnKey: 'amzc-gallery-87', name: '高级彩图', listUrl: `${origin}/list.aspx?id=87`,
        parsingRules: { articleLinkSelector: 'a', titleSelector: 'h1', bodySelector: 'div.box' }, articleLimitMode: 'auto', imageLimitMode: 'auto', autoScheduleEnabled: false,
      },
    ]);
    expect(ids).toHaveLength(2);
    const rows = await env.DB.prepare(`SELECT column_key AS key, article_limit_mode AS articleMode, image_limit_mode AS imageMode,
      auto_schedule_enabled AS autoSchedule, is_enabled AS enabled FROM source_columns WHERE id IN (?,?) ORDER BY id`).bind(...ids).all();
    expect(rows.results).toEqual([
      { key: 'amzc-gallery-86', articleMode: 'auto', imageMode: 'auto', autoSchedule: 0, enabled: 1 },
      { key: 'amzc-gallery-87', articleMode: 'auto', imageMode: 'auto', autoSchedule: 0, enabled: 1 },
    ]);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM collection_tasks WHERE column_id IN (?,?)').bind(...ids).first<number>('count')).toBe(0);
    await expect(createColumns(env, sourceId, [{
      columnKey: 'amzc-gallery-86', name: '重复栏目', listUrl: `${origin}/list.aspx?id=86`,
      parsingRules: { articleLinkSelector: 'a', titleSelector: 'h1', bodySelector: 'div.box' }, articleLimitMode: 'auto', imageLimitMode: 'auto', autoScheduleEnabled: false,
    }])).rejects.toThrow('column already exists');
  });

  it('creates same-source batch manual tasks, reuses active tasks, and excludes unsupported column types', async () => {
    const secondColumnId = await createColumn(env, sourceId, {
      columnKey: 'gallery', name: '图文栏目', listUrl: `${origin}/gallery.aspx?id=2`,
      parsingRules: { articleLinkSelector: 'a.article', titleSelector: 'h1', bodySelector: '.body' },
    });
    const excludedColumnId = await createColumn(env, sourceId, {
      columnKey: 'formula', name: '玄机公式', listUrl: `${origin}/formula.aspx?id=3`,
      parsingRules: { articleLinkSelector: 'a.article', titleSelector: 'h1', bodySelector: '.body' },
    });
    const first = await handleCollectionAdminApi(new Request('https://worker.example.test/api/admin/columns/manual-run-batch', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ columnIds: [columnId, secondColumnId, excludedColumnId] }),
    }), env, '/api/admin/columns/manual-run-batch');
    expect(first?.status).toBe(201);
    const firstBody = await first?.json() as { submittedCount: number; skippedCount: number; manualBatchId: string; created: Array<Record<string, unknown>> };
    expect(firstBody.submittedCount).toBe(2);
    expect(firstBody.skippedCount).toBe(1);
    expect(firstBody.manualBatchId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(await env.DB.prepare("SELECT COUNT(*) AS count FROM collection_tasks WHERE json_extract(payload_json,'$.manualBatchId')=?").bind(firstBody.manualBatchId).first<number>('count')).toBe(2);
    const second = await handleCollectionAdminApi(new Request('https://worker.example.test/api/admin/columns/manual-run-batch', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ columnIds: [columnId, secondColumnId] }),
    }), env, '/api/admin/columns/manual-run-batch');
    const secondBody = await second?.json() as { created: Array<Record<string, unknown>> };
    expect(secondBody.created.every((item) => item.duplicate === true)).toBe(true);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM collection_tasks WHERE column_id IN (?,?)').bind(columnId, secondColumnId).first<number>('count')).toBe(2);
  });

  it('keeps created tasks when batch GitHub dispatch configuration throws', async () => {
    const secondColumnId = await createColumn(env, sourceId, {
      columnKey: 'news-second', name: '第二文章栏目', listUrl: `${origin}/list.aspx?id=2`,
      parsingRules: { articleLinkSelector: 'a.article', titleSelector: 'h1', bodySelector: '.body' },
    });
    env.GITHUB_ACTIONS_DISPATCH_ENABLED = 'true';
    const response = await handleCollectionAdminApi(new Request('https://worker.example.test/api/admin/columns/manual-run-batch', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ columnIds: [columnId, secondColumnId] }),
    }), env, '/api/admin/columns/manual-run-batch');
    expect(response?.status).toBe(201);
    const body = await response?.json() as { ok: boolean; submittedCount: number; dispatchFailure: string | null; queuedCount: number };
    expect(body).toMatchObject({ ok: true, submittedCount: 2, queuedCount: 2 });
    expect(body.dispatchFailure).toContain('GitHub');
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM collection_tasks WHERE column_id IN (?,?)').bind(columnId, secondColumnId).first<number>('count')).toBe(2);

    const retryResponse = await handleCollectionAdminApi(new Request('https://worker.example.test/api/admin/columns/manual-run-batch', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ columnIds: [columnId, secondColumnId] }),
    }), env, '/api/admin/columns/manual-run-batch');
    const retryBody = await retryResponse?.json() as { submittedCount: number; dispatchFailure: string | null; queuedCount: number };
    expect(retryBody).toMatchObject({ submittedCount: 2, queuedCount: 2 });
    expect(retryBody.dispatchFailure).toContain('GitHub');
  });

  it('propagates the manual one-article limit to the collector task contract', async () => {
    const originalFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async () => new Response(null, { status: 503 }));
    let response: Response | undefined;
    try {
      response = await handleCollectionAdminApi(new Request('https://worker.example.test/api/admin/columns/1/run', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ currentIssue: 341, imageLimit: 1, maxRetries: 0 }),
      }), env, '/api/admin/columns/1/run');
    } finally {
      vi.stubGlobal('fetch', originalFetch);
    }
    expect(response?.status).toBe(201);
    const stored = await env.DB.prepare('SELECT payload_json AS payload FROM collection_tasks ORDER BY id DESC LIMIT 1').first<{ payload: string }>();
    expect(JSON.parse(stored!.payload)).toMatchObject({ articleLimit: 1, imageLimit: 1, currentIssue: 341, requireCurrentIssue: true, maxRetries: 0 });
    const claim = await request('/api/collector/tasks/claim', { method: 'POST', body: JSON.stringify({ workerId: 'article-limit-worker', maxTasks: 1 }), headers: { 'content-type': 'application/json' } });
    expect(claim.status).toBe(200);
    const task = (await claim.json() as { tasks: Array<Record<string, unknown>> }).tasks[0];
    expect(task).toMatchObject({ articleLimit: 1, executionMode: 'normal' });
  });

  it('persists independent article/image bounds and carries them into manual and scheduled tasks', async () => {
    await updateColumn(env, columnId, {
      columnKey: 'news', name: '受控栏目', listUrl: `${origin}/list.aspx?id=1`,
      parsingRules: { articleLinkSelector: 'a.article', titleSelector: 'h1', bodySelector: '.body' },
      articleLimit: 5, imageLimit: 3, autoScheduleEnabled: true,
      schedule: { intervalMinutes: 30, startTime: '08:00', endTime: '20:30', timezone: 'Asia/Shanghai' },
    });
    const source = await listSourceOverviews(env);
    expect(source[0].columns[0]).toMatchObject({ articleLimit: 5, imageLimit: 3, autoScheduleEnabled: 1 });
    const manual = await handleCollectionAdminApi(new Request('https://worker.example.test/api/admin/columns/1/run', { method: 'POST' }), env, '/api/admin/columns/1/run');
    expect(manual?.status).toBe(201);
    expect(await manual?.json()).toMatchObject({ articleLimit: 5, imageLimit: 3 });
    const manualPayload = await env.DB.prepare('SELECT payload_json AS payload FROM collection_tasks WHERE column_id=? ORDER BY id DESC LIMIT 1').bind(columnId).first<{ payload: string }>();
    expect(JSON.parse(manualPayload!.payload)).toMatchObject({ articleLimit: 5, imageLimit: 3 });
    const scheduled = await enqueueDueDynamicColumns(env, new Date('2026-12-05T00:00:00.000Z'), new Date('2026-12-05T00:00:00.000Z'));
    expect(scheduled).toBe(1);
    expect(await enqueueDueDynamicColumns(env, new Date('2026-12-05T00:00:00.000Z'), new Date('2026-12-05T00:00:00.000Z'))).toBe(0);
    const scheduledPayload = await env.DB.prepare("SELECT payload_json AS payload FROM collection_tasks WHERE column_id=? AND task_key LIKE 'dynamic:%'").bind(columnId).first<{ payload: string }>();
    expect(JSON.parse(scheduledPayload!.payload)).toMatchObject({ articleLimit: 5, imageLimit: 3 });
    expect(await env.DB.prepare("SELECT COUNT(*) AS count FROM collection_schedule_runs WHERE column_id=? AND window_key LIKE 'dynamic:%'").bind(columnId).first<number>('count')).toBe(1);
  });

  it('upgrades the legacy safety tuple for new manual tasks without changing auto mode', async () => {
    await updateColumn(env, columnId, {
      columnKey: 'news', name: '旧安全参数栏目', listUrl: `${origin}/list.aspx?id=1`,
      parsingRules: { articleLinkSelector: 'a.article', titleSelector: 'h1', bodySelector: '.body' },
      articleLimitMode: 'auto', imageLimitMode: 'auto', autoScheduleEnabled: false,
      schedule: { intervalMinutes: 30, startTime: '08:00', endTime: '20:30', timezone: 'Asia/Shanghai', maxPages: 20, maxRequests: 120, timeBudgetSeconds: 180, maxImages: 32, maxArticles: 100 },
    });
    const originalFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async () => new Response(null, { status: 503 }));
    try {
      const manual = await handleCollectionAdminApi(new Request('https://worker.example.test/api/admin/columns/1/run', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ currentIssue: 341 }) }), env, '/api/admin/columns/1/run');
      expect(manual?.status).toBe(201);
    } finally {
      vi.stubGlobal('fetch', originalFetch);
    }
    const stored = await env.DB.prepare('SELECT payload_json AS payload FROM collection_tasks ORDER BY id DESC LIMIT 1').first<{ payload: string }>();
    expect(JSON.parse(stored!.payload)).toMatchObject({ maxPages: 20, maxRequests: 500, timeBudgetSeconds: 600, maxImages: 100, maxArticles: 100, articleLimitMode: 'auto', imageLimitMode: 'auto' });
  });

  it('loads legacy numeric auto-schedule flags without breaking source management', async () => {
    await env.DB.prepare('UPDATE source_columns SET schedule_json=? WHERE id=?').bind(JSON.stringify({
      intervalMinutes: 30, startTime: '08:00', endTime: '20:30', timezone: 'Asia/Shanghai',
      articleLimit: 5, imageLimit: 3, autoScheduleEnabled: 1,
    }), columnId).run();
    const source = await listSourceOverviews(env);
    expect(source[0].columns[0].schedule.autoScheduleEnabled).toBe(true);
  });

  it('allows manual runs for legacy 993345 forum URLs after homepage normalization', async () => {
    const forumSource = await createSource(env, { sourceKey: 'forum-manual', name: '手动论坛来源', baseUrl: 'https://forum-manual.example.test' });
    const forumColumn = await createColumn(env, forumSource, {
      columnKey: 'featured-posts', name: '精华帖子', listUrl: 'https://993345.com/bbs.aspx?id=001',
      parsingRules: { articleLinkSelector: 'a', titleSelector: 'h1', bodySelector: '.body' },
      schedule: { intervalMinutes: 30, startTime: '08:00', endTime: '20:30', timezone: 'Asia/Shanghai' },
    });
    const manual = await handleCollectionAdminApi(new Request(`https://worker.example.test/api/admin/columns/${forumColumn}/run`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ currentIssue: 341 }),
    }), env, `/api/admin/columns/${forumColumn}/run`);
    expect(manual?.status).toBe(201);
    const body = await manual?.json() as { taskId: number };
    expect(body).toHaveProperty('taskId');
    const stored = await env.DB.prepare('SELECT payload_json AS payload FROM collection_tasks WHERE id=?').bind(body.taskId).first<{ payload: string }>();
    expect(JSON.parse(stored!.payload)).toMatchObject({ listUrl: 'https://993345.com/', requireCurrentIssue: true });
    expect(JSON.parse(stored!.payload)).not.toHaveProperty('categoryId');
  });

  it('excludes a column from automatic scheduling without disabling manual collection', async () => {
    await updateColumn(env, columnId, {
      columnKey: 'news', name: '手动栏目', listUrl: `${origin}/list.aspx?id=1`,
      parsingRules: { articleLinkSelector: 'a.article', titleSelector: 'h1', bodySelector: '.body' },
      articleLimit: 2, imageLimit: 0, autoScheduleEnabled: false,
      schedule: { intervalMinutes: 30, startTime: '08:00', endTime: '20:30', timezone: 'Asia/Shanghai' },
    });
    expect(await enqueueDueDynamicColumns(env, new Date('2026-12-05T00:00:00.000Z'), new Date('2026-12-05T00:00:00.000Z'))).toBe(0);
    const manual = await handleCollectionAdminApi(new Request('https://worker.example.test/api/admin/columns/1/run', { method: 'POST' }), env, '/api/admin/columns/1/run');
    expect(manual?.status).toBe(201);
    expect(await manual?.json()).toMatchObject({ articleLimit: 2, imageLimit: 0 });
  });

  it('rejects a completed result that exceeds task article or image limits before any commit', async () => {
    const response = await handleCollectionAdminApi(new Request('https://worker.example.test/api/admin/columns/1/run', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ currentIssue: 341, articleLimit: 1, imageLimit: 1, maxRetries: 0 }),
    }), env, '/api/admin/columns/1/run');
    expect(response?.status).toBe(201);
    const claim = await request('/api/collector/tasks/claim', { method: 'POST', body: JSON.stringify({ workerId: 'limit-guard-worker', maxTasks: 1 }), headers: { 'content-type': 'application/json' } });
    const task = (await claim.json() as { tasks: Array<Record<string, unknown>> }).tasks[0];
    const article = (key: string) => ({ articleKey: key, sourceUrl: `${origin}/article/${key}`, title: key, body: 'body', contentHash: 'a'.repeat(64), ingestIdempotencyKey: 'b'.repeat(64) });
    const tooManyArticles = await request(`/api/collector/tasks/${task.taskId}/result`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ leaseToken: task.leaseToken, status: 'completed', articles: [article('a'), article('b')] }),
    });
    expect(tooManyArticles.status).toBe(422);
    const tooManyImages = await request(`/api/collector/tasks/${task.taskId}/result`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ leaseToken: task.leaseToken, status: 'completed', articles: [{ ...article('c'), images: [{}, {}] }] }),
    });
    expect(tooManyImages.status).toBe(422);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM articles').first<number>('count')).toBe(0);
    expect(await env.DB.prepare('SELECT status FROM collection_tasks WHERE id=?').bind(Number(task.taskId)).first<string>('status')).toBe('running');
  });

  it('rejects unsafe source and column URLs at registration while preserving direct admin creation', () => {
    for (const baseUrl of [
      'http://public.example.test',
      'https://localhost',
      'https://127.0.0.1',
      'https://169.254.169.254/latest',
      'https://[::1]/',
      'https://metadata.google.internal/',
      'https://public.example.test:8443/',
    ]) {
      expect(() => validateSourceInput({ sourceKey: 'unsafe', name: 'Unsafe', baseUrl })).toThrow();
    }
    expect(() => validateColumnInput({
      columnKey: 'unsafe', name: 'Unsafe', listUrl: 'https://127.0.0.1/news',
      parsingRules: { articleLinkSelector: 'a', titleSelector: 'h1', bodySelector: '.body' },
    })).toThrow();
    expect(validateSourceInput({ sourceKey: 'unicode', name: 'Unicode', baseUrl: 'https://例子.测试' }).baseUrl).toMatch(/^https:\/\//);
  });

  it('renders administrator controls for status management and dependency-safe deletion', async () => {
    const html = sourcesContent([{
      id: 1, sourceKey: 'managed', name: '管理员来源', baseUrl: origin, homepageUrl: origin, lotteryId: null,
      licenseStatus: 'approved', accessStatus: 'unknown', isEnabled: 1, requestTimeoutMs: 15000,
      concurrencyLimit: 1, retryLimit: 1, rulesVersion: 1, createdAt: '', updatedAt: '', columns: [{
        id: 1, sourceId: 1, columnKey: 'news', name: '受控栏目', listUrl: `${origin}/news`,
        rules: { articleLinkSelector: 'a', titleSelector: 'h1', bodySelector: '.body' },
        schedule: { intervalMinutes: 30, startTime: '08:00', endTime: '20:30', timezone: 'Asia/Shanghai', articleLimit: 5, imageLimit: 3, autoScheduleEnabled: true },
        articleLimit: 5, imageLimit: 3, articleLimitMode: 'fixed', imageLimitMode: 'fixed', autoScheduleEnabled: 1, isEnabled: 1, rulesVersion: 1,
        lastRunAt: null, nextRunAt: null, createdAt: '', updatedAt: '',
      }],
    }], 'csrf-token');
    expect(html).toContain('name="licenseStatus"');
    expect(html).toContain('name="accessStatus"');
    expect(html).toContain('/admin/sources/1/delete');
    const collectionHtml = collectionContent([{ id: 2, sourceKey: 'managed', columnKey: 'news', taskType: 'listing', status: 'queued', progress: 'queued', retryCount: 0 }], 'csrf-token');
    expect(collectionHtml).toContain('/admin/tasks/2/dispatch');
    expect(collectionHtml).toContain('task-delete-form');
    expect(collectionHtml).toContain('/admin/tasks/2/delete');
    expect(collectionHtml).toContain('选择所有任务');
    expect(collectionHtml).toContain('物理删除选中任务');
    expect(collectionHtml).toContain('/admin/tasks/2/force-delete');
    const lifecycleHtml = lifecycleContent(false, 'csrf-token', '2026-12-12');
    expect(lifecycleHtml).toContain('/admin/lifecycle/date-cleanup');
    expect(lifecycleHtml).toContain('name="date"');
    expect(lifecycleHtml).toContain('name="reason"');
    expect(lifecycleHtml).toContain('id="storage-audit-button"');
    expect(lifecycleHtml).toContain('id="unreferenced-image-preview-form"');
    expect(lifecycleHtml).toContain('id="unreferenced-image-preview-reason"');
    expect(await (await adminScript()).text()).toContain('/api/admin/storage-cleanup/unreferenced/preview');
    expect(lifecycleHtml).toContain('<script src="/admin/app.js" defer></script>');
    expect(html).toContain('name="articleLimit"');
    expect(html).toContain('name="imageLimit"');
    expect(html).toContain('name="autoScheduleEnabled"');
  });

  it('selects task checkboxes associated with the bulk form even when rows are outside the form', async () => {
    const script = await adminScript().text();
    expect(script).toContain('input[name="taskId"][form="task-delete-form"]');
    expect(script).not.toContain('#task-delete-form input[name="taskId"]');
    expect(script).toContain('状态读取失败');
    expect(script).toContain('HTTP ');
  });

  it('rejects unsafe or unbounded per-column collection limits', () => {
    const base = { columnKey: 'bounded', name: 'Bounded', listUrl: 'https://managed.example.test/news', parsingRules: { articleLinkSelector: 'a', titleSelector: 'h1', bodySelector: '.body' } };
    expect(() => validateColumnInput({ ...base, articleLimit: 0 })).toThrow();
    expect(() => validateColumnInput({ ...base, articleLimit: 101 })).toThrow();
    expect(() => validateColumnInput({ ...base, imageLimit: -1 })).toThrow();
    expect(() => validateColumnInput({ ...base, imageLimit: 101 })).toThrow();
    expect(() => validateColumnInput({ ...base, autoScheduleEnabled: 'yes' as unknown as boolean })).toThrow();
  });

  it('creates admin-owned sources as approved and enabled with safe defaults', async () => {
    const source = await env.DB.prepare('SELECT license_status AS licenseStatus,access_status AS accessStatus,is_enabled AS isEnabled FROM sources WHERE id=?').bind(sourceId).first();
    expect(source).toMatchObject({ licenseStatus: 'approved', accessStatus: 'unknown', isEnabled: 1 });
    const column = await env.DB.prepare('SELECT is_enabled AS isEnabled,rules_version AS rulesVersion FROM source_columns WHERE id=?').bind(columnId).first();
    expect(column).toMatchObject({ isEnabled: 1, rulesVersion: 1 });

    const response = await handleCollectionAdminApi(new Request('https://worker.example.test/api/admin/sources', {
      method: 'POST', body: JSON.stringify({ sourceKey: 'managed', name: '管理员来源', baseUrl: 'https://managed.example.test' }),
    }), env, '/api/admin/sources');
    expect(response?.status).toBe(201);
    const managedId = Number((await response?.json() as { id: number }).id);
    expect(await env.DB.prepare('SELECT license_status AS licenseStatus,access_status AS accessStatus,is_enabled AS isEnabled,request_timeout_ms AS requestTimeoutMs,concurrency_limit AS concurrencyLimit,retry_limit AS retryLimit,rules_version AS rulesVersion FROM sources WHERE id=?').bind(managedId).first()).toMatchObject({ licenseStatus: 'approved', accessStatus: 'unknown', isEnabled: 1, requestTimeoutMs: 15000, concurrencyLimit: 1, retryLimit: 1, rulesVersion: 1 });

    const managedColumn = await createColumn(env, managedId, {
      columnKey: 'managed-news', name: '管理员栏目', listUrl: 'https://managed.example.test/news',
      parsingRules: { articleLinkSelector: 'a', titleSelector: 'h1', bodySelector: '.body' },
    });
    expect(await env.DB.prepare('SELECT is_enabled AS isEnabled,rules_version AS rulesVersion FROM source_columns WHERE id=?').bind(managedColumn).first()).toMatchObject({ isEnabled: 1, rulesVersion: 1 });

    await setSourceEnabled(env, managedId, false);
    await setSourceEnabled(env, managedId, true);
    await setColumnEnabled(env, managedColumn, false);
    await setColumnEnabled(env, managedColumn, true);
    expect(await env.DB.prepare('SELECT is_enabled AS isEnabled FROM sources WHERE id=?').bind(managedId).first()).toMatchObject({ isEnabled: 1 });
    expect(await env.DB.prepare('SELECT is_enabled AS isEnabled FROM source_columns WHERE id=?').bind(managedColumn).first()).toMatchObject({ isEnabled: 1 });

    const deleteColumnResponse = await handleCollectionAdminApi(new Request(`https://worker.example.test/api/admin/columns/${managedColumn}`, { method: 'DELETE' }), env, `/api/admin/columns/${managedColumn}`);
    expect(deleteColumnResponse?.status).toBe(200);
    const deleteSourceResponse = await handleCollectionAdminApi(new Request(`https://worker.example.test/api/admin/sources/${managedId}`, { method: 'DELETE' }), env, `/api/admin/sources/${managedId}`);
    expect(deleteSourceResponse?.status).toBe(200);
  });

  it('blocks every non-approved source at schedule, claim, and manual-run gates', async () => {
    const statuses = ['pending_review', 'rejected', 'suspended', 'expired'] as const;
    for (const status of statuses) {
      const blockedSource = await createSource(env, { sourceKey: `blocked-${status}`, name: `Blocked ${status}`, baseUrl: `https://blocked-${status}.example.test`, licenseStatus: status });
      const blockedColumn = await createColumn(env, blockedSource, {
        columnKey: 'news', name: 'Blocked', listUrl: `https://blocked-${status}.example.test/news`,
        parsingRules: { articleLinkSelector: 'a', titleSelector: 'h1', bodySelector: '.body' },
      });
      await enqueueDueDynamicColumns(env, new Date('2026-12-05T00:00:00.000Z'), new Date('2026-12-05T00:00:00.000Z'));
      expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM collection_tasks WHERE source_id=?').bind(blockedSource).first<number>('count')).toBe(0);
      const taskKey = `blocked-${status}-task`;
      await enqueueTask(env, {
        key: taskKey, type: 'listing', date: '2026-12-05', sourceId: blockedSource, columnId: blockedColumn, category: 'news', rulesVersion: 1,
        payload: { listUrl: `https://blocked-${status}.example.test/news` },
      }, '2026-12-05T00:00:00.000Z').run();
      const blockedTask = await env.DB.prepare('SELECT id FROM collection_tasks WHERE task_key=?').bind(taskKey).first<{ id: number }>();
      expect(blockedTask).toBeTruthy();
      const manual = await handleCollectionAdminApi(new Request(`https://worker.example.test/api/admin/columns/${blockedColumn}/run`, { method: 'POST' }), env, `/api/admin/columns/${blockedColumn}/run`);
      expect(manual?.status).toBe(404);
      expect(await claimTask(env, blockedTask!.id, new Date('2026-12-05T00:00:00.000Z'), { allowDynamic: true, executionMode: 'normal' })).toBeNull();
    }
  });

  it('allows approved enabled sources and columns to schedule and claim', async () => {
    const approvedSourceId = await createSource(env, { sourceKey: 'approved-gated', name: 'Approved', baseUrl: 'https://approved-gated.example.test', licenseStatus: 'approved' });
    await createColumn(env, approvedSourceId, {
      columnKey: 'news', name: 'Approved', listUrl: 'https://approved-gated.example.test/news',
      parsingRules: { articleLinkSelector: 'a', titleSelector: 'h1', bodySelector: '.body' },
    });
    expect(await enqueueDueDynamicColumns(env, new Date('2026-12-05T00:00:00.000Z'), new Date('2026-12-05T00:00:00.000Z'))).toBe(2);
  });

  it('persists multiple source and column configurations with independent rules and enablement', async () => {
    const secondSource = await createSource(env, { sourceKey: 'second', name: '第二测试来源', baseUrl: 'https://second.example.test', homepageUrl: 'https://second.example.test' });
    const secondColumn = await createColumn(env, secondSource, {
      columnKey: 'draws', name: '开奖栏目', listUrl: 'https://second.example.test/draws',
      parsingRules: { articleLinkSelector: '.entry a', titleSelector: '.heading', bodySelector: '.content' },
      schedule: { times: ['21:36'], timezone: 'Asia/Shanghai' },
    });
    await updateSource(env, secondSource, { sourceKey: 'second', name: '第二测试来源（已更新）', baseUrl: 'https://second.example.test', homepageUrl: 'https://second.example.test', concurrencyLimit: 3 });
    await updateColumn(env, secondColumn, {
      columnKey: 'draws', name: '开奖栏目（已更新）', listUrl: 'https://second.example.test/draws',
      parsingRules: { articleLinkSelector: '.entry a', titleSelector: '.heading', bodySelector: '.content', dateSelector: 'time' },
      schedule: { times: ['21:36'], timezone: 'Asia/Shanghai' },
    });
    await setColumnEnabled(env, secondColumn, false);
    const sources = await listSourceOverviews(env);
    expect(sources).toHaveLength(2);
    expect(sources.find((item) => item.sourceKey === 'second')).toMatchObject({ name: '第二测试来源（已更新）', concurrencyLimit: 3, columns: [expect.objectContaining({ name: '开奖栏目（已更新）', isEnabled: 0 })] });
  });

  it('creates a due dynamic task and exposes a single leased task to an authorized collector', async () => {
    expect((await request('/api/collector/tasks/claim', { method: 'POST', body: JSON.stringify({ workerId: 'before-schedule', maxTasks: 1 }), headers: { 'content-type': 'application/json' } })).status).toBe(200);
    const created = await enqueueDueDynamicColumns(env, new Date('2026-12-05T00:00:00.000Z'), new Date('2026-12-05T00:00:00.000Z'));
    expect(created).toBe(1);

    const claim = await request('/api/collector/tasks/claim', { method: 'POST', body: JSON.stringify({ workerId: 'worker-a', maxTasks: 2 }), headers: { 'content-type': 'application/json' } });
    expect(claim.status).toBe(200);
    const payload = await claim.json() as { tasks: Array<Record<string, unknown>> };
    expect(payload.tasks).toHaveLength(1);
    const task = payload.tasks[0];
    expect(task).toMatchObject({ sourceId: 'example', columnId: 'news', listUrl: `${origin}/list.aspx?id=1`, concurrencyLimit: 1, articleLimit: 1, imageLimit: 1, leaseGeneration: 1, rulesVersion: 1 });

    const duplicateClaim = await request('/api/collector/tasks/claim', { method: 'POST', body: JSON.stringify({ workerId: 'worker-b', maxTasks: 1 }), headers: { 'content-type': 'application/json' } });
    expect((await duplicateClaim.json() as { tasks: unknown[] }).tasks).toHaveLength(0);
    const progress = await request(`/api/collector/tasks/${task.taskId}/progress`, {
      method: 'POST', body: JSON.stringify({ leaseToken: task.leaseToken, runId: 'run-1', progress: 'article:0', resumeState: { schemaVersion: 1, pageUrl: `${origin}/list`, articleIndex: 0 }, statistics: { requestCount: 1 } }),
      headers: { 'content-type': 'application/json' },
    });
    expect(progress.status).toBe(200);
    const progressRow = await env.DB.prepare('SELECT progress,resume_state_json FROM collection_tasks WHERE id=?').bind(Number(task.taskId)).first<{ progress: string; resume_state_json: string }>();
    expect(progressRow?.progress).toBe('article:0');
  });

  it('allows a partial task to be manually resumed without discarding its cursor', async () => {
    await enqueueTask(env, {
      key: 'manual-partial-resume', type: 'listing', date: '2026-12-16', sourceId, columnId, category: 'news', rulesVersion: 1,
      payload: { listUrl: `${origin}/list.aspx?id=1` },
    }, new Date().toISOString()).run();
    const task = await env.DB.prepare("SELECT id FROM collection_tasks WHERE task_key='manual-partial-resume'").first<{ id: number }>();
    const resumeState = JSON.stringify({ schemaVersion: 1, pageUrl: `${origin}/list?page=2`, articleIndex: 3, attempt: 1 });
    await env.DB.prepare("UPDATE collection_tasks SET status='partial',progress='partial',resume_state_json=?,last_error='temporary source failure' WHERE id=?").bind(resumeState, task!.id).run();
    const response = await handleCollectionAdminApi(new Request(`https://worker.example.test/api/admin/tasks/${task!.id}/retry`, { method: 'POST' }), env, `/api/admin/tasks/${task!.id}/retry`);
    expect(response?.status).toBe(200);
    expect(await env.DB.prepare('SELECT status,progress,resume_state_json AS resumeState FROM collection_tasks WHERE id=?').bind(task!.id).first()).toMatchObject({ status: 'queued', progress: 'manual_retry', resumeState });
  });

  it('keeps dynamic tasks out of the legacy Cloudflare Queue dispatch path', async () => {
    const sent: number[] = [];
    env.COLLECTION_QUEUE = { sendBatch: async (messages: Array<{ body: { taskId: number } }>) => sent.push(...messages.map((message) => message.body.taskId)) } as unknown as Queue<{ taskId: number }>;
    const scheduledAt = new Date('2026-12-05T00:00:00.000Z');
    await runScheduled(env, scheduledAt, scheduledAt);
    const dynamic = await env.DB.prepare('SELECT id FROM collection_tasks WHERE column_id=?').bind(columnId).first<{ id: number }>();
    expect(dynamic).toBeTruthy();
    expect(sent).toHaveLength(5);
    expect(sent).not.toContain(dynamic!.id);
    let acked = false;
    await runCollectionQueue({ messages: [{ body: { taskId: dynamic!.id }, ack: () => { acked = true; }, retry: () => undefined }] } as unknown as MessageBatch<{ taskId: number }>, env, () => scheduledAt);
    expect(acked).toBe(true);
    expect(await env.DB.prepare('SELECT status FROM collection_tasks WHERE id=?').bind(dynamic!.id).first<string>('status')).toBe('queued');
  });

  it('runs dynamic scheduling without a legacy Queue binding', async () => {
    const withoutQueue = { ...env, COLLECTION_QUEUE: undefined, LEGACY_SCHEDULER_ENABLED: 'false' } as Env;
    await expect(runScheduled(withoutQueue, new Date('2026-12-05T00:00:00.000Z'), new Date('2026-12-05T00:00:00.000Z'))).resolves.toBeUndefined();
    const dynamic = await withoutQueue.DB.prepare('SELECT id FROM collection_tasks WHERE column_id=?').bind(columnId).first<{ id: number }>();
    expect(dynamic).toBeTruthy();
  });

  it('records runner startup, prevents concurrent takeover, and handles terminal runner states', async () => {
    const now = new Date('2026-12-05T00:00:00.000Z').toISOString();
    await env.DB.prepare(`INSERT INTO collector_dispatches(dispatch_key,status,task_ids_json,attempt_count,next_attempt_at,created_at,updated_at)
      VALUES('dispatch-runner','accepted','[]',1,?,?,?)`).bind(now, now, now).run();
    const startBody = JSON.stringify({ dispatchKey: 'dispatch-runner', runId: 'github-run-1', runnerId: 'runner-a' });
    const starts = await Promise.all([
      request('/api/collector/runs/start', { method: 'POST', body: startBody, headers: { 'content-type': 'application/json' } }),
      request('/api/collector/runs/start', { method: 'POST', body: JSON.stringify({ dispatchKey: 'dispatch-runner', runId: 'github-run-2', runnerId: 'runner-b' }), headers: { 'content-type': 'application/json' } }),
    ]);
    expect(starts.map((response) => response.status).sort()).toEqual([200, 409]);
    const completed = await request('/api/collector/runs/status', { method: 'POST', body: JSON.stringify({ dispatchKey: 'dispatch-runner', runId: 'github-run-1', status: 'completed' }), headers: { 'content-type': 'application/json' } });
    expect(completed.status).toBe(200);
    expect(await env.DB.prepare('SELECT status,runner_status AS runnerStatus,external_run_id AS externalRunId FROM collector_dispatches WHERE dispatch_key=?').bind('dispatch-runner').first()).toMatchObject({ status: 'accepted', runnerStatus: 'completed', externalRunId: 'github-run-1' });

    await env.DB.prepare(`INSERT INTO collector_dispatches(dispatch_key,status,task_ids_json,attempt_count,next_attempt_at,created_at,updated_at)
      VALUES('dispatch-failed','accepted','[]',1,?,?,?)`).bind(now, now, now).run();
    expect((await request('/api/collector/runs/start', { method: 'POST', body: JSON.stringify({ dispatchKey: 'dispatch-failed', runId: 'github-run-3', runnerId: 'runner-c' }), headers: { 'content-type': 'application/json' } })).status).toBe(200);
    expect((await request('/api/collector/runs/status', { method: 'POST', body: JSON.stringify({ dispatchKey: 'dispatch-failed', runId: 'github-run-3', status: 'timed_out' }), headers: { 'content-type': 'application/json' } })).status).toBe(200);
    expect(await env.DB.prepare('SELECT status,runner_status AS runnerStatus,next_attempt_at AS nextAttemptAt FROM collector_dispatches WHERE dispatch_key=?').bind('dispatch-failed').first()).toMatchObject({ status: 'failed', runnerStatus: 'timed_out' });

    for (const [dispatchKey, runId, runnerStatus] of [['dispatch-run-failed', 'github-run-4', 'failed'], ['dispatch-run-cancelled', 'github-run-5', 'cancelled']] as const) {
      await env.DB.prepare(`INSERT INTO collector_dispatches(dispatch_key,status,task_ids_json,attempt_count,next_attempt_at,created_at,updated_at)
        VALUES(?,'accepted','[]',1,?,?,?)`).bind(dispatchKey, now, now, now).run();
      expect((await request('/api/collector/runs/start', { method: 'POST', body: JSON.stringify({ dispatchKey, runId, runnerId: 'runner-terminal' }), headers: { 'content-type': 'application/json' } })).status).toBe(200);
      expect((await request('/api/collector/runs/status', { method: 'POST', body: JSON.stringify({ dispatchKey, runId, status: runnerStatus }), headers: { 'content-type': 'application/json' } })).status).toBe(200);
      expect(await env.DB.prepare('SELECT status,runner_status AS runnerStatus FROM collector_dispatches WHERE dispatch_key=?').bind(dispatchKey).first()).toMatchObject({ status: 'failed', runnerStatus });
    }
  });

  it('finalizes a dynamic task when the runner fails before submitting a Result', async () => {
    await enqueueTask(env, {
      key: 'runner-failure-reconcile', type: 'listing', date: '2026-12-05', sourceId, columnId, category: 'news', rulesVersion: 1,
      payload: { listUrl: `${origin}/list.aspx?id=1`, maxRetries: 3 },
    }, '2026-12-05T00:00:00.000Z').run();
    const task = await env.DB.prepare("SELECT id FROM collection_tasks WHERE task_key='runner-failure-reconcile'").first<{ id: number }>();
    const dispatchKey = 'collector:runner-failure-reconcile';
    const now = new Date('2026-12-05T00:00:00.000Z').toISOString();
    await env.DB.prepare(`INSERT INTO collector_dispatches(dispatch_key,status,task_ids_json,attempt_count,next_attempt_at,created_at,updated_at)
      VALUES(?,'accepted',?,1,?,?,?)`).bind(dispatchKey, JSON.stringify([task!.id]), now, now, now).run();
    expect((await request('/api/collector/runs/queued', { method: 'POST', body: JSON.stringify({ dispatchKey, runId: 'github-run-reconcile', runnerId: 'runner-reconcile' }), headers: { 'content-type': 'application/json' } })).status).toBe(200);
    expect((await request('/api/collector/runs/start', { method: 'POST', body: JSON.stringify({ dispatchKey, runId: 'github-run-reconcile', runnerId: 'runner-reconcile' }), headers: { 'content-type': 'application/json' } })).status).toBe(200);
    const claimed = await request('/api/collector/tasks/claim', { method: 'POST', body: JSON.stringify({ workerId: 'runner-reconcile', maxTasks: 1, dispatchKey }), headers: { 'content-type': 'application/json' } });
    expect(claimed.status).toBe(200);
    const claimedBody = await claimed.json() as { tasks: Array<{ leaseToken: string }> };
    expect(claimedBody.tasks).toHaveLength(1);
    const progress = await request(`/api/collector/tasks/${task!.id}/progress`, {
      method: 'POST',
      body: JSON.stringify({ leaseToken: claimedBody.tasks[0].leaseToken, runId: 'collector-run-reconcile', dispatchRunId: 'github-run-reconcile', progress: 'running', statistics: {} }),
      headers: { 'content-type': 'application/json' },
    });
    expect(progress.status).toBe(200);
    const finished = await request('/api/collector/runs/status', { method: 'POST', body: JSON.stringify({ dispatchKey, runId: 'github-run-reconcile', status: 'failed' }), headers: { 'content-type': 'application/json' } });
    expect(finished.status).toBe(200);
    expect(await env.DB.prepare('SELECT status,progress,active_run_id AS activeRunId FROM collection_tasks WHERE id=?').bind(task!.id).first()).toMatchObject({ status: 'queued', progress: 'retry_wait', activeRunId: null });
    expect(await env.DB.prepare('SELECT status,error FROM collector_runs WHERE task_id=?').bind(task!.id).first()).toMatchObject({ status: 'failed', error: 'Collector runner reported failed' });
  });

  it('closes a claimed task when the runner exits before creating a Collector Run', async () => {
    await enqueueTask(env, {
      key: 'runner-exits-before-heartbeat', type: 'listing', date: '2026-12-05', sourceId, columnId, category: 'news', rulesVersion: 1,
      payload: { listUrl: `${origin}/list.aspx?id=1`, maxRetries: 3 },
    }, '2026-12-05T00:00:00.000Z').run();
    const task = await env.DB.prepare("SELECT id FROM collection_tasks WHERE task_key='runner-exits-before-heartbeat'").first<{ id: number }>();
    const dispatchKey = 'collector:runner-exits-before-heartbeat';
    const now = new Date('2026-12-05T00:00:00.000Z').toISOString();
    await env.DB.prepare(`INSERT INTO collector_dispatches(dispatch_key,status,task_ids_json,attempt_count,next_attempt_at,created_at,updated_at)
      VALUES(?,'accepted',?,1,?,?,?)`).bind(dispatchKey, JSON.stringify([task!.id]), now, now, now).run();
    expect((await request('/api/collector/runs/queued', { method: 'POST', body: JSON.stringify({ dispatchKey, runId: 'github-run-no-heartbeat', runnerId: 'runner-no-heartbeat' }), headers: { 'content-type': 'application/json' } })).status).toBe(200);
    expect((await request('/api/collector/runs/start', { method: 'POST', body: JSON.stringify({ dispatchKey, runId: 'github-run-no-heartbeat', runnerId: 'runner-no-heartbeat' }), headers: { 'content-type': 'application/json' } })).status).toBe(200);
    expect((await request('/api/collector/tasks/claim', { method: 'POST', body: JSON.stringify({ workerId: 'runner-no-heartbeat', maxTasks: 1, dispatchKey }), headers: { 'content-type': 'application/json' } })).status).toBe(200);
    expect((await request('/api/collector/runs/status', { method: 'POST', body: JSON.stringify({ dispatchKey, runId: 'github-run-no-heartbeat', status: 'failed' }), headers: { 'content-type': 'application/json' } })).status).toBe(200);
    expect(await env.DB.prepare('SELECT status,progress,active_run_id AS activeRunId FROM collection_tasks WHERE id=?').bind(task!.id).first()).toMatchObject({ status: 'queued', progress: 'retry_wait', activeRunId: null });
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM collector_runs WHERE task_id=?').bind(task!.id).first<number>('count')).toBe(0);
  });

  it('persists queued, starting, running and succeeded dispatch states', async () => {
    await enqueueTask(env, {
      key: 'dispatch-state-task', type: 'listing', date: '2026-12-05', sourceId, columnId, category: 'news', rulesVersion: 1,
      payload: { listUrl: `${origin}/list.aspx?id=1`, articleLimit: 1, imageLimit: 1 },
    }, '2026-12-05T00:00:00.000Z').run();
    const task = await env.DB.prepare('SELECT id FROM collection_tasks WHERE task_key=?').bind('dispatch-state-task').first<{ id: number }>();
    const dispatchKey = 'collector:dispatch-state-task';
    const now = new Date('2026-12-05T00:00:00.000Z').toISOString();
    await env.DB.prepare(`INSERT INTO collector_dispatches(dispatch_key,status,task_ids_json,attempt_count,next_attempt_at,created_at,updated_at)
      VALUES(?,'accepted',?,1,?,?,?)`).bind(dispatchKey, JSON.stringify([task!.id]), now, now, now).run();
    const queued = await request('/api/collector/runs/queued', { method: 'POST', body: JSON.stringify({ dispatchKey, runId: 'github-dispatch-state', runnerId: 'runner-state' }), headers: { 'content-type': 'application/json' } });
    expect(queued.status).toBe(200);
    expect(await env.DB.prepare('SELECT dispatch_state AS state FROM collector_dispatches WHERE dispatch_key=?').bind(dispatchKey).first<string>('state')).toBe('queued');
    const started = await request('/api/collector/runs/start', { method: 'POST', body: JSON.stringify({ dispatchKey, runId: 'github-dispatch-state', runnerId: 'runner-state' }), headers: { 'content-type': 'application/json' } });
    expect(started.status).toBe(200);
    expect(await env.DB.prepare('SELECT dispatch_state AS state FROM collector_dispatches WHERE dispatch_key=?').bind(dispatchKey).first<string>('state')).toBe('starting');
    const claimed = await request('/api/collector/tasks/claim', { method: 'POST', body: JSON.stringify({ workerId: 'runner-state', maxTasks: 1, dispatchKey }), headers: { 'content-type': 'application/json' } });
    expect(claimed.status).toBe(200);
    expect(await env.DB.prepare('SELECT dispatch_state AS state,collector_claimed_at AS claimedAt FROM collector_dispatches WHERE dispatch_key=?').bind(dispatchKey).first()).toMatchObject({ state: 'running' });
    const finished = await request('/api/collector/runs/status', { method: 'POST', body: JSON.stringify({ dispatchKey, runId: 'github-dispatch-state', status: 'completed' }), headers: { 'content-type': 'application/json' } });
    expect(finished.status).toBe(200);
    expect(await env.DB.prepare('SELECT dispatch_state AS state,collector_completed_at AS completedAt FROM collector_dispatches WHERE dispatch_key=?').bind(dispatchKey).first()).toMatchObject({ state: 'succeeded' });
    const detailResponse = await handleCollectionAdminApi(new Request(`https://worker.example.test/api/admin/tasks/${task!.id}/dispatch`, { method: 'GET' }), env, `/api/admin/tasks/${task!.id}/dispatch`);
    expect(detailResponse?.status).toBe(200);
    expect(await detailResponse?.json()).toMatchObject({ dispatch: { dispatchState: 'succeeded', dispatchLabel: '分发及采集成功', actionsRunId: 'github-dispatch-state' } });
  });

  it('requires independent collector authentication and rejects an obsolete lease', async () => {
    const denied = await worker.fetch(new Request('https://worker.example.test/api/collector/tasks/claim', { method: 'POST', body: '{}' }), env);
    expect(denied.status).toBe(401);
    await enqueueDueDynamicColumns(env, new Date('2026-12-05T00:00:00.000Z'), new Date('2026-12-05T00:00:00.000Z'));
    const claim = await request('/api/collector/tasks/claim', { method: 'POST', body: JSON.stringify({ workerId: 'worker-a' }), headers: { 'content-type': 'application/json' } });
    const task = (await claim.json() as { tasks: Array<Record<string, unknown>> }).tasks[0];
    const progress = await request(`/api/collector/tasks/${task.taskId}/progress`, { method: 'POST', body: JSON.stringify({ leaseToken: 'wrong-token', progress: 'bad' }), headers: { 'content-type': 'application/json' } });
    expect(progress.status).toBe(409);
  });

  it('binds a dispatch-keyed claim to its task ids and never steals an older queued task', async () => {
    await enqueueTask(env, {
      key: 'older-queued-task', type: 'listing', date: '2026-12-05', sourceId, columnId, category: 'news', rulesVersion: 1,
      payload: { listUrl: `${origin}/older`, articleLimit: 1, imageLimit: 1 },
    }, '2026-12-05T00:00:00.000Z').run();
    await enqueueTask(env, {
      key: 'explicit-target-task', type: 'listing', date: '2026-12-05', sourceId, columnId, category: 'news', rulesVersion: 1,
      payload: { listUrl: `${origin}/target`, articleLimit: 1, imageLimit: 1 },
    }, '2026-12-05T00:00:00.000Z').run();
    const taskRows = await env.DB.prepare(`SELECT id,task_key AS taskKey FROM collection_tasks WHERE task_key IN ('older-queued-task','explicit-target-task') ORDER BY id`).all<{ id: number; taskKey: string }>();
    const older = taskRows.results?.find((row) => row.taskKey === 'older-queued-task');
    const target = taskRows.results?.find((row) => row.taskKey === 'explicit-target-task');
    expect(older && target).toBeTruthy();
    const dispatchKey = `collector:${target!.id}`;
    const now = new Date('2026-12-05T00:00:00.000Z').toISOString();
    await env.DB.prepare(`INSERT INTO collector_dispatches(dispatch_key,status,task_ids_json,attempt_count,next_attempt_at,created_at,updated_at)
      VALUES(?,'accepted',?,1,?,?,?)`).bind(dispatchKey, JSON.stringify([target!.id]), now, now, now).run();
    expect((await request('/api/collector/runs/queued', { method: 'POST', body: JSON.stringify({ dispatchKey, runId: 'github-explicit-target', runnerId: 'runner-explicit-target' }), headers: { 'content-type': 'application/json' } })).status).toBe(200);
    expect((await request('/api/collector/runs/start', { method: 'POST', body: JSON.stringify({ dispatchKey, runId: 'github-explicit-target', runnerId: 'runner-explicit-target' }), headers: { 'content-type': 'application/json' } })).status).toBe(200);
    const claim = await request('/api/collector/tasks/claim', { method: 'POST', body: JSON.stringify({ workerId: 'runner-explicit-target', dispatchKey, maxTasks: 1 }), headers: { 'content-type': 'application/json' } });
    expect(claim.status).toBe(200);
    expect((await claim.json() as { tasks: Array<{ taskId: string }> }).tasks.map((task) => Number(task.taskId))).toEqual([target!.id]);
    expect(await env.DB.prepare('SELECT status FROM collection_tasks WHERE id=?').bind(older!.id).first<string>('status')).toBe('queued');
    expect(await env.DB.prepare('SELECT status FROM collection_tasks WHERE id=?').bind(target!.id).first<string>('status')).toBe('running');
    const unknown = await request('/api/collector/tasks/claim', { method: 'POST', body: JSON.stringify({ workerId: 'runner-unknown', dispatchKey: 'collector:does-not-exist', maxTasks: 1 }), headers: { 'content-type': 'application/json' } });
    expect(unknown.status).toBe(409);
    expect((await unknown.json() as { tasks?: unknown[] }).tasks).toBeUndefined();
  });

  it('deletes only unclaimed task records and reports the D1/GitHub queue split', async () => {
    await enqueueTask(env, {
      key: 'safe-delete-task', type: 'listing', date: '2026-12-05', sourceId, columnId, category: 'news', rulesVersion: 1,
      payload: { listUrl: `${origin}/list`, articleLimit: 1, imageLimit: 1 },
    }, '2026-12-05T00:00:00.000Z').run();
    const task = await env.DB.prepare('SELECT id FROM collection_tasks WHERE task_key=?').bind('safe-delete-task').first<{ id: number }>();
    const summary = await handleCollectionAdminApi(new Request('https://worker.example.test/api/admin/collection-queue-summary'), env, '/api/admin/collection-queue-summary');
    expect(summary?.status).toBe(200);
    expect(await summary?.json()).toMatchObject({ d1Queued: expect.any(Number), d1WaitingDispatch: expect.any(Number), githubQueued: expect.any(Number) });
    const deleted = await handleCollectionAdminApi(new Request('https://worker.example.test/api/admin/tasks/delete', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ taskIds: [task!.id] }),
    }), env, '/api/admin/tasks/delete');
    expect(deleted?.status).toBe(200);
    expect(await deleted?.json()).toMatchObject({ deleted: [task!.id], skipped: [] });
    expect(await env.DB.prepare('SELECT id FROM collection_tasks WHERE id=?').bind(task!.id).first()).toBeNull();

    await enqueueTask(env, {
      key: 'force-delete-task', type: 'listing', date: '2026-12-05', sourceId, columnId, category: 'news', rulesVersion: 1,
      payload: { listUrl: `${origin}/list`, articleLimit: 1, imageLimit: 1 },
    }, '2026-12-05T00:00:00.000Z').run();
    const forceTask = await env.DB.prepare('SELECT id FROM collection_tasks WHERE task_key=?').bind('force-delete-task').first<{ id: number }>();
    const forced = await handleCollectionAdminApi(new Request('https://worker.example.test/api/admin/tasks/force-delete', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ taskIds: [forceTask!.id] }),
    }), env, '/api/admin/tasks/force-delete');
    expect(forced?.status).toBe(200);
    expect(await forced?.json()).toMatchObject({ deleted: [forceTask!.id], skipped: [] });
    expect(await env.DB.prepare('SELECT id FROM collection_tasks WHERE id=?').bind(forceTask!.id).first()).toBeNull();

    await enqueueTask(env, {
      key: 'stale-dispatch-force-delete-task', type: 'listing', date: '2026-12-05', sourceId, columnId, category: 'news', rulesVersion: 1,
      payload: { listUrl: `${origin}/list`, articleLimit: 1, imageLimit: 1 },
    }, '2026-12-05T00:00:00.000Z').run();
    const staleTask = await env.DB.prepare('SELECT id FROM collection_tasks WHERE task_key=?').bind('stale-dispatch-force-delete-task').first<{ id: number }>();
    await env.DB.prepare(`INSERT INTO collector_dispatches(dispatch_key,status,task_ids_json,attempt_count,next_attempt_at,created_at,updated_at,runner_status,dispatch_state)
      VALUES(?,?,?,?,?,?,?,?,?)`).bind('collector:stale-dispatch-force-delete-task', 'requested', JSON.stringify([staleTask!.id]), 1, '2000-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z', 'not_started', 'dispatching').run();
    const staleForced = await handleCollectionAdminApi(new Request('https://worker.example.test/api/admin/tasks/force-delete', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ taskIds: [staleTask!.id] }),
    }), env, '/api/admin/tasks/force-delete');
    expect(staleForced?.status).toBe(200);
    expect(await staleForced?.json()).toMatchObject({ deleted: [staleTask!.id], skipped: [] });
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM collector_dispatches WHERE dispatch_key=?').bind('collector:stale-dispatch-force-delete-task').first<number>('count')).toBe(0);

    await enqueueTask(env, {
      key: 'physical-delete-active-task', type: 'listing', date: '2026-12-05', sourceId, columnId, category: 'news', rulesVersion: 1,
      payload: { listUrl: `${origin}/list`, articleLimit: 1, imageLimit: 1 },
    }, '2026-12-05T00:00:00.000Z').run();
    const activeTask = await env.DB.prepare('SELECT id FROM collection_tasks WHERE task_key=?').bind('physical-delete-active-task').first<{ id: number }>();
    const runNow = '2026-12-05T00:00:00.000Z';
    await env.DB.batch([
      env.DB.prepare(`UPDATE collection_tasks SET status='running',progress='partial',lease_token='active-lease',lease_expires_at='2099-01-01T00:00:00.000Z',active_run_id='active-run' WHERE id=?`).bind(activeTask!.id),
      env.DB.prepare(`INSERT INTO collector_runs(run_id,task_id,status,statistics_json,created_at,updated_at) VALUES(?,?, 'running','{}',?,?)`).bind('active-run', activeTask!.id, runNow, runNow),
      env.DB.prepare(`INSERT INTO collector_ingest_ledger(ingest_idempotency_key,task_id,source_id,column_id,source_article_id,content_hash,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)`).bind('active-ledger', activeTask!.id, sourceId, columnId, 'active-article', 'a'.repeat(64), 'received', runNow, runNow),
      env.DB.prepare(`INSERT INTO collector_dispatches(dispatch_key,status,task_ids_json,attempt_count,next_attempt_at,created_at,updated_at,runner_status,dispatch_state) VALUES(?,?,?,?,?,?,?,?,?)`).bind('collector:physical-delete-active-task', 'accepted', JSON.stringify([activeTask!.id]), 1, null, runNow, runNow, 'started', 'running'),
      env.DB.prepare(`INSERT INTO collection_schedule_runs(window_key,column_id,checked_at,task_count,status) VALUES(?,?,?,1,'queued')`).bind('physical-delete-active-task', columnId, runNow),
    ]);
    const activeForced = await handleCollectionAdminApi(new Request('https://worker.example.test/api/admin/tasks/force-delete', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ taskIds: [activeTask!.id] }),
    }), env, '/api/admin/tasks/force-delete');
    expect(activeForced?.status).toBe(200);
    expect(await activeForced?.json()).toMatchObject({ deleted: [activeTask!.id], skipped: [] });
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM collection_tasks WHERE id=?').bind(activeTask!.id).first<number>('count')).toBe(0);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM collector_runs WHERE task_id=?').bind(activeTask!.id).first<number>('count')).toBe(0);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM collector_ingest_ledger WHERE task_id=?').bind(activeTask!.id).first<number>('count')).toBe(0);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM collection_schedule_runs WHERE window_key=?').bind('physical-delete-active-task').first<number>('count')).toBe(0);
    expect(await env.DB.prepare("SELECT COUNT(*) AS count FROM collector_dispatches WHERE dispatch_key='collector:physical-delete-active-task'").first<number>('count')).toBe(0);
  });

  it('keeps a historical dispatch timeout while presenting the matching completed Run as the final result', async () => {
    const createdAt = '2026-12-05T00:00:00.000Z';
    await enqueueTask(env, {
      key: 'dispatch-timeout-followed-by-success', type: 'listing', date: '2026-12-05', sourceId, columnId, category: 'news', rulesVersion: 1,
      payload: { listUrl: `${origin}/list`, articleLimit: 1, imageLimit: 1 },
    }, createdAt).run();
    const task = await env.DB.prepare("SELECT id FROM collection_tasks WHERE task_key='dispatch-timeout-followed-by-success'").first<{ id: number }>();
    await env.DB.prepare("UPDATE collection_tasks SET status='succeeded',progress='result_committed',updated_at=? WHERE id=?").bind(createdAt, task!.id).run();
    await env.DB.prepare(`INSERT INTO collector_dispatches(dispatch_key,status,task_ids_json,attempt_count,dispatch_state,collector_claimed_at,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?)`).bind(`collector:${task!.id}`, 'failed', JSON.stringify([task!.id]), 1, 'timeout', createdAt, createdAt, createdAt).run();
    await env.DB.prepare(`INSERT INTO collector_runs(run_id,task_id,status,statistics_json,created_at,updated_at,target_task_status,target_task_progress)
      VALUES(?,?,?,?,?,?,?,?)`).bind('run-timeout-followed-by-success', task!.id, 'completed', JSON.stringify({ articleCount: 1 }), createdAt, createdAt, 'succeeded', 'result_committed').run();

    const detail = await getDispatchDetailData(env, task!.id);
    expect(detail?.dispatch).toMatchObject({
      dispatchState: 'timeout', collectorRunId: 'run-timeout-followed-by-success',
      collectionOutcome: 'succeeded_after_dispatch_timeout', collectionOutcomeLabel: '采集成功（分发请求曾超时）',
    });
  });

  it('physically deletes date-scoped legacy articles and their unshared image objects', async () => {
    const now = '2026-12-17T01:00:00.000Z';
    const article = await env.DB.prepare(`INSERT INTO articles(lottery_id,source_id,category_id,archive_date,issue_no,source_article_id,title,body_html,body_text,source_url,collected_at,updated_at,content_hash,review_status,is_prediction,is_deleted,source_column_id)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id`).bind(
      'new_macau_mark_six', sourceId, null, null, 350, 'purge-target', '待清理资料', '<p>正文</p>', '正文', `${origin}/purge-target`, now, now, 'b'.repeat(64), 'pending_review', 1, 0, columnId,
    ).first<{ id: number }>();
    const beijingBoundaryArticle = await env.DB.prepare(`INSERT INTO articles(lottery_id,source_id,category_id,archive_date,issue_no,source_article_id,title,body_html,body_text,source_url,collected_at,updated_at,content_hash,review_status,is_prediction,is_deleted,source_column_id)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id`).bind(
      'new_macau_mark_six', sourceId, null, null, 350, 'purge-target-beijing-boundary', '北京时间当天资料', '<p>正文</p>', '正文', `${origin}/purge-target-beijing-boundary`, '2026-12-16T16:30:00.000Z', now, 'c'.repeat(64), 'pending_review', 1, 0, columnId,
    ).first<{ id: number }>();
    const objectKey = 'images/physical-purge-target.png';
    const sha = await sha256Hex(png.buffer as ArrayBuffer);
    await env.DB.prepare(`INSERT INTO images(sha256,object_key,content_type,byte_size,source_url,created_at,is_deleted) VALUES(?,?,?,?,?,?,0)`).bind(sha, objectKey, 'image/png', png.byteLength, `${origin}/purge-target.png`, now).run();
    const image = await env.DB.prepare('SELECT id FROM images WHERE object_key=?').bind(objectKey).first<{ id: number }>();
    await env.DB.prepare('INSERT INTO article_images(article_id,image_id,sort_order) VALUES(?,?,0)').bind(article!.id, image!.id).run();
    await env.IMAGES_BUCKET.put(objectKey, png, { httpMetadata: { contentType: 'image/png' } });

    const result = await cleanupArchiveDate(env, '2026-12-17', 'test-admin', 'physical purge test');
    expect(result).toEqual({ date: '2026-12-17', articles: 2, images: 1 });
    expect(await env.DB.prepare('SELECT id FROM articles WHERE id=?').bind(article!.id).first()).toBeNull();
    expect(await env.DB.prepare('SELECT id FROM articles WHERE id=?').bind(beijingBoundaryArticle!.id).first()).toBeNull();
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM article_images WHERE article_id=?').bind(article!.id).first<number>('count')).toBe(0);
    expect(await env.DB.prepare('SELECT id FROM images WHERE id=?').bind(image!.id).first()).toBeNull();
    expect(await env.IMAGES_BUCKET.get(objectKey)).toBeNull();
    expect(await env.DB.prepare("SELECT COUNT(*) AS count FROM audit_logs WHERE action='physical_delete' AND target_id='2026-12-17'").first<number>('count')).toBe(1);
  });

  it('physically deletes same-day orphan image rows when the target articles were already removed', async () => {
    const createdAt = '2026-12-23T01:00:00.000Z';
    const objectKey = 'images/orphan-after-article-purge.png';
    const sha = await sha256Hex(new Uint8Array([1, 2, 3, 4]).buffer);
    await env.DB.prepare(`INSERT INTO images(sha256,object_key,content_type,byte_size,source_url,created_at,is_deleted)
      VALUES(?,?,?,?,?,?,0)`).bind(sha, objectKey, 'image/png', 4, `${origin}/orphan-after-article-purge.png`, createdAt).run();
    await env.IMAGES_BUCKET.put(objectKey, new Uint8Array([1, 2, 3, 4]), { httpMetadata: { contentType: 'image/png' } });

    const result = await cleanupArchiveDate(env, '2026-12-23', 'test-admin', 'orphan image purge test');
    expect(result).toEqual({ date: '2026-12-23', articles: 0, images: 1 });
    expect(await env.DB.prepare('SELECT id FROM images WHERE sha256=?').bind(sha).first()).toBeNull();
    expect(await env.IMAGES_BUCKET.get(objectKey)).toBeNull();
  });

  it('chunks physical date cleanup when more than 100 article IDs match', async () => {
    const now = '2026-12-18T02:00:00.000Z';
    await env.DB.prepare("INSERT INTO archives(archive_date,lottery_id,expires_at,updated_at) VALUES('2026-12-18','new_macau_mark_six','2026-12-29T23:59:59Z',?)").bind(now).run();
    const inserts = Array.from({ length: 130 }, (_, index) => env.DB.prepare(`INSERT INTO articles(lottery_id,source_id,category_id,archive_date,issue_no,source_article_id,title,body_html,body_text,source_url,collected_at,updated_at,content_hash,review_status,is_prediction,is_deleted,source_column_id)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(
      'new_macau_mark_six', sourceId, null, '2026-12-18', 352, `bulk-purge-${index}`, `批量清理资料 ${index}`, '<p>正文</p>', '正文', `${origin}/bulk-purge-${index}`, now, now, `${String(index).padStart(2, '0')}${'d'.repeat(62)}`, 'pending_review', 1, 0, columnId,
    ));
    await env.DB.batch(inserts);
    await enqueueTask(env, {
      key: 'bulk-purge-ledger-task', type: 'listing', date: '2026-12-18', sourceId, columnId, category: 'news', rulesVersion: 1,
      payload: { listUrl: `${origin}/list`, articleLimit: 1, imageLimit: 1 },
    }, now).run();
    const ledgerTask = await env.DB.prepare("SELECT id FROM collection_tasks WHERE task_key='bulk-purge-ledger-task'").first<{ id: number }>();
    await env.DB.prepare(`INSERT INTO collector_ingest_ledger(ingest_idempotency_key,task_id,source_id,column_id,source_article_id,content_hash,status,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?)`).bind('bulk-purge-ledger-key', ledgerTask!.id, sourceId, columnId, 'bulk-purge-0', 'e'.repeat(64), 'committed', now, now).run();

    const result = await cleanupArchiveDate(env, '2026-12-18', 'test-admin', 'bulk physical purge test');
    expect(result).toEqual({ date: '2026-12-18', articles: 130, images: 0 });
    expect(await env.DB.prepare("SELECT COUNT(*) AS count FROM articles WHERE archive_date='2026-12-18'").first<number>('count')).toBe(0);
    expect(await env.DB.prepare("SELECT COUNT(*) AS count FROM collector_ingest_ledger WHERE ingest_idempotency_key='bulk-purge-ledger-key'").first<number>('count')).toBe(0);
    expect(await env.DB.prepare("SELECT COUNT(*) AS count FROM audit_logs WHERE action='physical_delete' AND target_id='2026-12-18'").first<number>('count')).toBe(1);

    await enqueueTask(env, {
      key: 'post-purge-ledger-task', type: 'listing', date: '2026-12-18', sourceId, columnId, category: 'news', rulesVersion: 1,
      payload: { listUrl: `${origin}/list`, articleLimit: 1, imageLimit: 1 },
    }, now).run();
    const postPurgeTask = await env.DB.prepare("SELECT id FROM collection_tasks WHERE task_key='post-purge-ledger-task'").first<{ id: number }>();
    await env.DB.prepare(`INSERT INTO collector_ingest_ledger(ingest_idempotency_key,task_id,source_id,column_id,source_article_id,content_hash,status,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?)`).bind('post-purge-ledger-key', postPurgeTask!.id, sourceId, columnId, 'post-purge-only-ledger', 'f'.repeat(64), 'committed', now, now).run();
    await cleanupArchiveDate(env, '2026-12-18', 'test-admin', 'remove stale ledger test');
    expect(await env.DB.prepare("SELECT COUNT(*) AS count FROM collector_ingest_ledger WHERE ingest_idempotency_key='post-purge-ledger-key'").first<number>('count')).toBe(0);
  });

  it('chunks comment-image lookup when a date contains more than one D1 parameter batch', async () => {
    const postedAt = '2026-12-16T15:00:00.000Z';
    await env.DB.batch(Array.from({ length: 130 }, (_, index) => env.DB.prepare(`INSERT INTO collection_comments(
      source_id,column_id,source_comment_id,identity_kind,comment_key,author,posted_at,body_text,body_html,issue_no,category,filter_state,source_url,content_hash,created_at,updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(
      sourceId, columnId, `comment-${index}`, 'native-id', `comment-${index}`, '测试用户', postedAt,
      `测试评论 ${index}`, `<p>测试评论 ${index}</p>`, 355, 'current-lottery', 'accepted', `${origin}/comment/${index}`,
      `${String(index).padStart(2, '0')}${'a'.repeat(62)}`, postedAt, postedAt,
    )));

    const preview = await previewCommentCleanup(env, '2026-12-16', '2026-12-16', 'test-admin', 'chunked comment cleanup test');
    expect(preview.commentCount).toBe(130);
    expect(preview.imageCount).toBe(0);
    expect(preview.status).toBe('preview');
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM comment_cleanup_comments WHERE cleanup_id=?').bind(preview.cleanupId).first<number>('count')).toBe(130);
  });

  it('resets only the selected comment cursor for an explicit test re-collection', async () => {
    const at = '2026-12-21T13:00:00.000Z';
    await env.DB.prepare("UPDATE source_columns SET column_key='多说评论' WHERE id=?").bind(columnId).run();
    await env.DB.prepare(`INSERT INTO comment_sync_state(source_id,column_id,cursor_json,status,last_success_at,next_run_at,backoff_seconds,last_error,updated_at)
      VALUES(?,?,?,'backoff',?,?,120,'old_error',?)`).bind(sourceId, columnId, '{"lastCommentKey":"native:old"}', at, at, at).run();

    const result = await resetCommentSyncCursor(env, { commentColumn: `${sourceId}:${columnId}` }, 'test-admin');
    expect(result).toEqual({ sourceId, columnId });
    expect(await env.DB.prepare('SELECT cursor_json AS cursorJson,status,last_success_at AS lastSuccessAt,next_run_at AS nextRunAt,backoff_seconds AS backoffSeconds,last_error AS lastError FROM comment_sync_state WHERE source_id=? AND column_id=?').bind(sourceId, columnId).first()).toEqual({
      cursorJson: '{}', status: 'idle', lastSuccessAt: null, nextRunAt: null, backoffSeconds: 0, lastError: null,
    });
    expect(await env.DB.prepare("SELECT action,target_id FROM audit_logs WHERE action='comment_sync_cursor_reset' ORDER BY id DESC LIMIT 1").first()).toEqual({ action: 'comment_sync_cursor_reset', target_id: `${sourceId}:${columnId}` });
  });

  it('backs off collector-reported failures instead of leaving a lease permanently running', async () => {
    await enqueueDueDynamicColumns(env, new Date('2026-12-05T00:00:00.000Z'), new Date('2026-12-05T00:00:00.000Z'));
    const claim = await request('/api/collector/tasks/claim', { method: 'POST', body: JSON.stringify({ workerId: 'worker-a' }), headers: { 'content-type': 'application/json' } });
    const task = (await claim.json() as { tasks: Array<Record<string, unknown>> }).tasks[0];
    const failed = await request(`/api/collector/tasks/${task.taskId}/result`, { method: 'POST', body: JSON.stringify({ leaseToken: task.leaseToken, status: 'failed', error: 'temporary source failure' }), headers: { 'content-type': 'application/json' } });
    expect(failed.status).toBe(200);
    const row = await env.DB.prepare('SELECT status,retry_count AS retryCount,progress,retry_after AS retryAfter FROM collection_tasks WHERE id=?').bind(Number(task.taskId)).first<{ status: string; retryCount: number; progress: string; retryAfter: string }>();
    expect(row).toMatchObject({ status: 'queued', retryCount: 1, progress: 'retry_wait' });
    expect(row?.retryAfter).toBeTruthy();
  });

  it('recovers an expired dynamic lease without handing it to the legacy queue', async () => {
    await enqueueDueDynamicColumns(env, new Date('2026-12-05T00:00:00.000Z'), new Date('2026-12-05T00:00:00.000Z'));
    const claim = await request('/api/collector/tasks/claim', { method: 'POST', body: JSON.stringify({ workerId: 'worker-a' }), headers: { 'content-type': 'application/json' } });
    const task = (await claim.json() as { tasks: Array<Record<string, unknown>> }).tasks[0];
    await env.DB.prepare("UPDATE collection_tasks SET lease_expires_at='2000-01-01T00:00:00.000Z',next_run_at='2000-01-01T00:00:00.000Z' WHERE id=?").bind(Number(task.taskId)).run();
    const nextClaim = await request('/api/collector/tasks/claim', { method: 'POST', body: JSON.stringify({ workerId: 'worker-b' }), headers: { 'content-type': 'application/json' } });
    expect((await nextClaim.json() as { tasks: unknown[] }).tasks).toHaveLength(0);
    const recovered = await env.DB.prepare('SELECT status,retry_count AS retryCount,progress FROM collection_tasks WHERE id=?').bind(Number(task.taskId)).first<{ status: string; retryCount: number; progress: string }>();
    expect(recovered).toMatchObject({ status: 'queued', retryCount: 1, progress: 'lease_expired_retry' });
  });

  it('requires R2 confirmation before article commit and then deduplicates the same ingest key', async () => {
    await enqueueDueDynamicColumns(env, new Date('2026-12-05T00:00:00.000Z'), new Date('2026-12-05T00:00:00.000Z'));
    const claim = await request('/api/collector/tasks/claim', { method: 'POST', body: JSON.stringify({ workerId: 'worker-a' }), headers: { 'content-type': 'application/json' } });
    const task = (await claim.json() as { tasks: Array<Record<string, unknown>> }).tasks[0];
    const sha = await sha256Hex(png.buffer as ArrayBuffer);
    const grantResponse = await request(`/api/collector/tasks/${task.taskId}/image-grants`, {
      method: 'POST', body: JSON.stringify({ leaseToken: task.leaseToken, images: [{ sha256: sha, contentType: 'image/png', byteSize: png.byteLength }] }), headers: { 'content-type': 'application/json' },
    });
    expect(grantResponse.status).toBe(200);
    const grant = (await grantResponse.json() as { grants: Array<Record<string, string>> }).grants[0];
    const premature = await request(`/api/collector/tasks/${task.taskId}/result`, {
      method: 'POST', body: JSON.stringify({ leaseToken: task.leaseToken, status: 'completed', articles: [{ articleKey: 'a-1', sourceUrl: `${origin}/article/1`, title: '测试文章', body: '<p>正文</p>', contentHash: 'a'.repeat(64), ingestIdempotencyKey: 'b'.repeat(64), images: [{ sourceUrl: `${origin}/image.png`, finalUrl: `${origin}/image.png`, sha256: sha, contentType: 'image/png', byteLength: png.byteLength, storageStatus: 'upload-pending' }] }] }), headers: { 'content-type': 'application/json' },
    });
    expect(premature.status).toBe(422);

    const upload = await request(grant.uploadUrl, { method: 'PUT', body: png, headers: { 'x-image-grant': grant.uploadToken, 'content-type': 'image/png', 'content-length': String(png.byteLength) } });
    expect(upload.status, await upload.clone().text()).toBe(200);
    const complete = await request(grant.completeUrl, { method: 'POST', headers: { 'x-image-grant': grant.uploadToken } });
    expect(complete.status).toBe(200);
    // R2 confirmation is provisional.  The formal image row must be created
    // only by the same batch that commits the article and its link.
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM images').first<number>('count')).toBe(0);
    const contentHash = await sha256Hex(JSON.stringify({ title: '测试文章', body: '正文', bodyHtml: '<p style="color:red">正文</p>', publishedAt: null, imageHashes: [sha] }));
    const ingestIdempotencyKey = await sha256Hex(`article-v1\0example\0news\0${origin}/article/1\0${contentHash}`);
    const article = { articleKey: 'a-1', sourceUrl: `${origin}/article/1`, title: '测试文章', body: '正文', bodyHtml: '<p style="color:red">正文</p>', contentHash, ingestIdempotencyKey, images: [{ sourceUrl: `${origin}/image.png`, finalUrl: `${origin}/image.png`, sha256: sha, contentType: 'image/png', byteLength: png.byteLength, storageStatus: 'uploaded', r2ObjectKey: grant.objectKey }] };
    const result = await request(`/api/collector/tasks/${task.taskId}/result`, { method: 'POST', body: JSON.stringify({ leaseToken: task.leaseToken, status: 'completed', runId: 'run-1', articles: [article], statistics: { articleCount: 1 } }), headers: { 'content-type': 'application/json' } });
    expect(result.status).toBe(200);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM articles').first<number>('count')).toBe(1);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM article_images').first<number>('count')).toBe(1);
    expect(await env.DB.prepare('SELECT body_text AS bodyText,body_html AS bodyHtml FROM articles WHERE source_article_id=?').bind('a-1').first()).toEqual({ bodyText: '正文', bodyHtml: '<p style="color:red">正文</p>' });

    const secondTask = await env.DB.prepare(`INSERT INTO collection_tasks(task_key,task_type,archive_date,source_id,column_id,category_slug,rules_version,payload_json,status,progress,next_run_at,created_at,updated_at)
      VALUES('duplicate-task','listing','2026-12-05',?,?,?,?,?,'queued','queued',?,?,?) RETURNING id`).bind(sourceId, columnId, 'news', 1, JSON.stringify({ listUrl: `${origin}/list` }), new Date().toISOString(), new Date().toISOString(), new Date().toISOString()).first<{ id: number }>();
    const secondClaim = await request('/api/collector/tasks/claim', { method: 'POST', body: JSON.stringify({ workerId: 'worker-b' }), headers: { 'content-type': 'application/json' } });
    const task2 = (await secondClaim.json() as { tasks: Array<Record<string, unknown>> }).tasks.find((item) => item.taskId === String(secondTask?.id));
    expect(task2).toBeTruthy();
    expect(task2?.articleLimit).toBe(1);
    const duplicate = await request(`/api/collector/tasks/${task2!.taskId}/result`, { method: 'POST', body: JSON.stringify({ leaseToken: task2!.leaseToken, status: 'completed', articles: [article] }), headers: { 'content-type': 'application/json' } });
    expect(duplicate.status).toBe(200);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM articles').first<number>('count')).toBe(1);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM sync_changes').first<number>('count')).toBe(1);
  });

  it('keeps rolling current-lottery URLs issue-scoped and cleans failed R2 grants', async () => {
    const sourceUrl = `${origin}/article.aspx?id=1438`;
    const now = new Date().toISOString();
    await env.DB.prepare(`INSERT INTO articles(lottery_id,source_id,source_column_id,issue_no,source_article_id,title,body_html,body_text,source_url,collected_at,updated_at,content_hash,review_status,is_prediction,is_deleted)
      VALUES('new_macau_mark_six',?,?,?,?,?,?,?,?,?,?,?,?,1,0)`).bind(
      sourceId, columnId, 345, sourceUrl, '旧期文章', '<p>旧期</p>', '旧期', sourceUrl, now, now, 'old-content-hash', 'pending_review',
    ).run();

    const createTask = async (key: string, currentLottery = false): Promise<Record<string, string>> => {
      const taskNow = new Date().toISOString();
      const row = await env.DB.prepare(`INSERT INTO collection_tasks(task_key,task_type,archive_date,source_id,column_id,category_slug,rules_version,payload_json,status,progress,next_run_at,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id`).bind(
        key, 'listing', taskNow.slice(0, 10), sourceId, columnId, 'news', 1,
        JSON.stringify({ listUrl: `${origin}/list`, articleLimitMode: 'auto', imageLimitMode: 'auto', currentIssue: 346,
          ...(currentLottery ? { parsingRules: { contentPolicy: 'current-lottery' } } : {}) }),
        'queued', 'queued', taskNow, taskNow, taskNow,
      ).first<{ id: number }>();
      const claimed = await request('/api/collector/tasks/claim', { method: 'POST', body: JSON.stringify({ workerId: key }) });
      const tasks = (await claimed.json()) as { tasks: Array<Record<string, string>> };
      return tasks.tasks.find((item) => item.taskId === String(row?.id))!;
    };

    const failedTask = await createTask(`rolling-url-failure-${crypto.randomUUID()}`);
    const sha = await sha256Hex(png.buffer as ArrayBuffer);
    const grantResponse = await request(`/api/collector/tasks/${failedTask.taskId}/image-grants`, {
      method: 'POST', body: JSON.stringify({ leaseToken: failedTask.leaseToken, images: [{ sha256: sha, contentType: 'image/png', byteSize: png.byteLength }] }),
    });
    const grant = (await grantResponse.json() as { grants: Array<Record<string, string>> }).grants[0];
    expect((await request(grant.uploadUrl, { method: 'PUT', body: png, headers: { 'x-image-grant': grant.uploadToken, 'content-type': 'image/png', 'content-length': String(png.byteLength) } })).status).toBe(200);
    expect((await request(grant.completeUrl, { method: 'POST', headers: { 'x-image-grant': grant.uploadToken } })).status).toBe(200);
    const failedTitle = '359期滚动图片';
    const failedBody = '当前期正文';
    const failedHtml = '<p>当前期正文</p>';
    const failedHash = await sha256Hex(JSON.stringify({ title: failedTitle, body: failedBody, bodyHtml: failedHtml, publishedAt: null, imageHashes: [sha] }));
    const failedKey = await sha256Hex(`article-v1\0example\0news\0${sourceUrl}\0${failedHash}`);
    const failedResult = await request(`/api/collector/tasks/${failedTask.taskId}/result`, {
      method: 'POST', body: JSON.stringify({ leaseToken: failedTask.leaseToken, runId: 'rolling-url-failure-run', status: 'completed', articles: [{
        articleKey: sourceUrl, sourceUrl, title: failedTitle, body: failedBody, bodyHtml: failedHtml, issueNo: 346,
        contentHash: failedHash, ingestIdempotencyKey: failedKey,
        images: [{ sourceUrl: `${origin}/image.png`, finalUrl: `${origin}/image.png`, sha256: sha, contentType: 'image/png', byteLength: png.byteLength, storageStatus: 'uploaded', r2ObjectKey: grant.objectKey }],
      }] }),
    });
    expect(failedResult.status).toBe(422);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM images').first<number>('count')).toBe(0);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM article_images').first<number>('count')).toBe(0);
    expect(await env.DB.prepare('SELECT status FROM image_upload_grants WHERE grant_id=?').bind(grant.grantId).first()).toEqual({ status: 'rejected' });

    const successTask = await createTask(`rolling-url-success-${crypto.randomUUID()}`);
    const currentKey = `${sourceUrl}#issue-346`;
    const currentTitle = '346期滚动正文';
    const currentBody = '当前期无图片正文';
    const currentHtml = '<p>当前期无图片正文</p>';
    const currentHash = await sha256Hex(JSON.stringify({ title: currentTitle, body: currentBody, bodyHtml: currentHtml, publishedAt: null, imageHashes: [] }));
    const currentIngestKey = await sha256Hex(`article-v1\0example\0news\0${currentKey}\0${currentHash}`);
    const successResult = await request(`/api/collector/tasks/${successTask.taskId}/result`, {
      method: 'POST', body: JSON.stringify({ leaseToken: successTask.leaseToken, runId: 'rolling-url-success-run', status: 'completed', articles: [{
        articleKey: currentKey, sourceUrl, title: currentTitle, body: currentBody, bodyHtml: currentHtml, issueNo: 346,
        contentHash: currentHash, ingestIdempotencyKey: currentIngestKey, images: [],
      }] }),
    });
    expect(successResult.status).toBe(200);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM articles WHERE source_id=?').bind(sourceId).first<number>('count')).toBe(2);
    expect(await env.DB.prepare('SELECT issue_no AS issueNo FROM articles WHERE source_id=? AND source_article_id=?').bind(sourceId, currentKey).first()).toEqual({ issueNo: 346 });

    const compatibilityTask = await createTask(`rolling-url-compat-${crypto.randomUUID()}`, true);
    const legacyTitle = '346期旧版Collector滚动正文';
    const legacyBody = '旧版Collector仍提交基础URL';
    const legacyHtml = '<p>旧版Collector仍提交基础URL</p>';
    const legacyHash = await sha256Hex(JSON.stringify({ title: legacyTitle, body: legacyBody, bodyHtml: legacyHtml, publishedAt: null, imageHashes: [] }));
    const legacyIngestKey = await sha256Hex(`article-v1\0example\0news\0${sourceUrl}\0${legacyHash}`);
    const compatibilityResult = await request(`/api/collector/tasks/${compatibilityTask.taskId}/result`, {
      method: 'POST', body: JSON.stringify({ leaseToken: compatibilityTask.leaseToken, runId: 'rolling-url-compat-run', status: 'completed', articles: [{
        articleKey: sourceUrl, sourceUrl, title: legacyTitle, body: legacyBody, bodyHtml: legacyHtml, issueNo: 346,
        contentHash: legacyHash, ingestIdempotencyKey: legacyIngestKey, images: [],
      }] }),
    });
    expect(compatibilityResult.status).toBe(200);
    expect(await env.DB.prepare('SELECT issue_no AS issueNo FROM articles WHERE source_id=? AND source_article_id=?').bind(sourceId, `${sourceUrl}#issue-346`).first()).toEqual({ issueNo: 346 });
  });
});
