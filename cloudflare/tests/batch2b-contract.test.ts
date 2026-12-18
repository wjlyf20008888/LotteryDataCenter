import { readFile, readdir } from 'node:fs/promises';
import { generateKeyPairSync } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getPlatformProxy, unstable_splitSqlQuery, type PlatformProxy } from 'wrangler';
import { createColumn, createSource } from '../src/collection-config';
import { enqueueDueDynamicColumns } from '../src/collection-schedule';
import { handleCollectorApi } from '../src/collector-api';
import { dispatchDueCollectorBatch } from '../src/github-dispatch';
import { resetGitHubAppAuthCache } from '../src/github-app';
import { setCollectionControl } from '../src/collection-control';
import type { Env } from '../src/domain';
import { Collector } from '../../collector/src/collector.js';
import { InMemoryCollectorStore } from '../../collector/src/storage/memory-store.js';
import { parseCollectorJob } from '../../collector/src/task.js';
import { parseArticlePage } from '../../collector/src/parsing/html-parser.js';
import { NINE_NINE_THREE_THREE_FOUR_FIVE_CHANNELS } from '../../collector/src/parsing/993345-rules.js';

const testPrivateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const beijingToday = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
const settledBeijingDay = new Date(Date.now() - 86_400_000).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
const clock = new Date(`${beijingToday}T08:00:00+08:00`);
const sourceBase = 'https://993345.com';
const collectorToken = 'batch2b-collector-token';
const sevenColumns = NINE_NINE_THREE_THREE_FOUR_FIVE_CHANNELS.map((channel) => ({ ...channel, parsingRules: {
  articleLinkSelector: channel.articleLinkSelector, titleSelector: channel.titleSelector, bodySelector: channel.bodySelector,
  dateSelector: channel.dateSelector, imageSelector: channel.imageSelector, imageMode: channel.imageMode, parserMode: channel.parserMode,
  forumPageMode: channel.forumPageMode, nextPageSelector: 'a.next', nextPageAttribute: 'href',
} }));

async function migrate(local: PlatformProxy<Env>): Promise<void> {
  const migrationDir = new URL('../migrations/', import.meta.url);
  for (const file of (await readdir(migrationDir)).filter((name) => name.endsWith('.sql')).sort()) {
    const sql = await readFile(new URL(file, migrationDir), 'utf8');
    await local.env.DB.batch(unstable_splitSqlQuery(sql).map((statement) => local.env.DB.prepare(statement)));
  }
}

function currentIssueFetch(): typeof fetch {
  return vi.fn(async (input: RequestInfo | URL) => {
    if (String(input).includes('macaumarksix')) {
      const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
      return new Response(JSON.stringify({ expect: '0345', openTime: `${settledBeijingDay} 12:00:00` }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`unexpected worker fetch: ${String(input)}`);
  }) as unknown as typeof fetch;
}

function articleHtml(issue: number, label: string): string {
  return `<html><body><div class="big-tit"><h1>${issue}期 ${label}</h1></div><div class="big-con">${issue}期当前期测试正文</div></body></html>`;
}

function listHtml(columnKey: string, page: number, issueOnPageTwo = 347): string {
  const forum = columnKey === 'featured-posts' || columnKey === 'expert-posts';
  const linkPath = forum ? (columnKey === 'featured-posts' ? '/bbs.aspx' : '/gsb.aspx') : '/article.aspx';
  const id = encodeURIComponent(`${columnKey}-${page}`);
  const historical = encodeURIComponent(`${columnKey}-old-${page}`);
  const links = `<a href="${linkPath}?id=${id}">${page === 2 ? issueOnPageTwo : 346}期当前${columnKey}</a><a href="${linkPath}?id=${historical}">345期历史${columnKey}</a>`;
  const next = page === 1 ? `<a class="next" href="${forum ? '/?page=2' : `/list.aspx?id=${id}&page=2`}">下一页</a>` : '';
  return `<html><body>${links}${next}</body></html>`;
}

function fixtureFetch(columnKey: string, changedIssueOnPageTwo = 347): typeof fetch {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    const page = Number(url.searchParams.get('page') ?? '1');
    const isArticle = url.pathname.includes('article.aspx');
    const isForum = url.pathname.includes('bbs.aspx') || url.pathname.includes('gsb.aspx');
    if (!isArticle && !isForum) return new Response(listHtml(columnKey, page, changedIssueOnPageTwo), { status: 200 });
    const issue = url.searchParams.get('id')?.includes('-old-') ? 345 : (url.searchParams.get('id')?.endsWith('-2') ? changedIssueOnPageTwo : 346);
    return new Response(articleHtml(issue, `${columnKey}-${url.searchParams.get('id') ?? 'article'}`), { status: 200 });
  }) as unknown as typeof fetch;
}

async function requestCollector(env: Env, path: string, body: unknown): Promise<Response> {
  return handleCollectorApi(new Request(`https://preview.test${path}`, {
    method: 'POST', headers: { authorization: `Bearer ${collectorToken}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
  }), env, new URL(`https://preview.test${path}`));
}

async function createSevenColumns(env: Env, sourceId: number): Promise<void> {
  for (const channel of sevenColumns) await createColumn(env, sourceId, {
    columnKey: channel.key, name: channel.name, listUrl: channel.listUrl, parsingRules: channel.parsingRules, articleLimitMode: 'auto', imageLimitMode: 'auto',
    schedule: { intervalMinutes: 30, startTime: '08:00', endTime: '20:30', timezone: 'Asia/Shanghai', articleLimit: 1, imageLimit: 1, maxPages: 2, maxRequests: 30, timeBudgetSeconds: 60, maxImages: 10, maxArticles: 10, autoScheduleEnabled: true },
  });
}

describe('Batch2-B Worker and Collector contract', () => {
  let local: PlatformProxy<Env>;
  let env: Env;
  let sourceId: number;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(clock);
    local = await getPlatformProxy<Env>({ configPath: 'wrangler.collector-local.toml', persist: false, remoteBindings: false });
    await migrate(local);
    env = { ...local.env, WORKER_ENVIRONMENT: 'preview', DYNAMIC_SCHEDULER_ENABLED: 'true', GITHUB_ACTIONS_DISPATCH_ENABLED: 'true', COLLECTOR_API_TOKEN: collectorToken,
      GITHUB_API_BASE_URL: 'https://api.github.test', GITHUB_OWNER: 'liming12345688', GITHUB_REPO: 'LotteryDataCenter', GITHUB_WORKFLOW_ID: 'collector-preview.yml', GITHUB_WORKFLOW_REF: 'main',
      GITHUB_APP_ID: '6069628', GITHUB_APP_INSTALLATION_ID: '189274994', GITHUB_APP_PRIVATE_KEY: testPrivateKey };
    resetGitHubAppAuthCache();
    sourceId = await createSource(env, { sourceKey: 'batch2b-source', name: 'Batch2-B fixture source', baseUrl: sourceBase, homepageUrl: sourceBase });
  }, 30_000);

  afterEach(async () => { vi.unstubAllGlobals(); vi.useRealTimers(); await local?.dispose(); });

  it('builds seven real Worker Auto tasks, claims them, runs Collector fixtures, and commits results', async () => {
    vi.stubGlobal('fetch', currentIssueFetch());
    await createSevenColumns(env, sourceId);
    expect(await enqueueDueDynamicColumns(env, clock, clock)).toBe(7);
    const rows = await env.DB.prepare('SELECT id,payload_json AS payload FROM collection_tasks ORDER BY id').all<{ id: number; payload: string }>();
    expect(rows.results).toHaveLength(7);
    for (const row of rows.results) {
      const payload = JSON.parse(row.payload) as Record<string, unknown>;
      expect(payload).toMatchObject({ articleLimitMode: 'auto', imageLimitMode: 'auto', currentIssue: 346, maxPages: 2, maxRequests: 30, maxArticles: 10, maxImages: 10 });
      expect(payload).not.toHaveProperty('articleLimit');
      expect(payload).not.toHaveProperty('imageLimit');
    }
    const githubFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/app/installations/189274994/access_tokens')) return new Response(JSON.stringify({ token: 'mock-installation-token', expires_at: new Date(Date.now() + 3_600_000).toISOString() }), { status: 201 });
      if (url.endsWith('/app')) return new Response(JSON.stringify({ id: 6069628, slug: 'lottery-data-center' }), { status: 200 });
      if (url.includes('/app/installations/189274994')) return new Response(JSON.stringify({ id: 189274994, app_id: 6069628 }), { status: 200 });
      const body = JSON.parse(String(init?.body)) as { ref: string; inputs: { maxTasks: string } };
      expect(body).toMatchObject({ ref: 'main', inputs: { maxTasks: '7' } });
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    const dispatched = await dispatchDueCollectorBatch(env, clock, githubFetch);
    expect(dispatched.status).toBe('accepted');
    const dispatchKey = dispatched.dispatchKey!;
    expect((await requestCollector(env, '/api/collector/runs/start', { dispatchKey, runId: 'batch2b-run-seven-columns', runnerId: 'batch2b-runner' })).status).toBe(200);
    const claim = await requestCollector(env, '/api/collector/tasks/claim', { workerId: 'batch2b-runner', dispatchKey, maxTasks: 8 });
    const claimed = (await claim.json()) as { tasks: Array<Record<string, unknown>> };
    expect(claimed.tasks).toHaveLength(7);
    for (const rawTask of claimed.tasks) {
      const task = parseCollectorJob({ tasks: [rawTask] }).tasks[0];
      const result = await new Collector({ fetchImpl: fixtureFetch(String(rawTask.columnId)), store: new InMemoryCollectorStore(), defaultMaxRetries: 0 }).run({ tasks: [task] });
      expect(result.results[0].status).toBe('completed');
      expect(result.results[0].articles.every((article) => article.issueNo === 346)).toBe(true);
      const taskId = String(rawTask.taskId);
      const leaseToken = String(rawTask.leaseToken);
      expect((await requestCollector(env, `/api/collector/tasks/${taskId}/progress`, { leaseToken, runId: `batch2b-${taskId}`, progress: 'completed', statistics: result.statistics })).status).toBe(200);
      expect((await requestCollector(env, `/api/collector/tasks/${taskId}/result`, { leaseToken, runId: `batch2b-${taskId}`, status: 'completed', articles: result.results[0].articles, statistics: result.statistics })).status).toBe(200);
    }
    expect(await env.DB.prepare("SELECT COUNT(*) AS count FROM collection_tasks WHERE status='succeeded'").first<number>('count')).toBe(7);
  }, 60_000);

  it('keeps Auto safety ceilings partial and resumable, and replays duplicate results idempotently', async () => {
    vi.stubGlobal('fetch', currentIssueFetch());
    await createColumn(env, sourceId, { columnKey: 'auto-cap', name: 'Auto cap', listUrl: 'https://993345.com/list.aspx?id=102', articleLimitMode: 'auto', imageLimitMode: 'auto',
      parsingRules: { articleLinkSelector: 'a[href*="article.aspx"]', titleSelector: 'h1', bodySelector: '.big-con', nextPageSelector: 'a.next', nextPageAttribute: 'href' },
      schedule: { intervalMinutes: 30, startTime: '08:00', endTime: '20:30', timezone: 'Asia/Shanghai', articleLimit: 1, imageLimit: 1, maxPages: 2, maxRequests: 30, timeBudgetSeconds: 60, maxImages: 10, maxArticles: 1, autoScheduleEnabled: true } });
    expect(await enqueueDueDynamicColumns(env, clock, clock)).toBe(1);
    const taskRow = await env.DB.prepare('SELECT id FROM collection_tasks LIMIT 1').first<{ id: number }>();
    expect(taskRow).toBeTruthy();
    const claim = await requestCollector(env, '/api/collector/tasks/claim', { workerId: 'batch2b-cap-runner', maxTasks: 1 });
    const rawTask = ((await claim.json()) as { tasks: Array<Record<string, unknown>> }).tasks[0];
    const task = parseCollectorJob({ tasks: [rawTask] }).tasks[0];
    const result = await new Collector({ fetchImpl: fixtureFetch('gold-color'), store: new InMemoryCollectorStore(), defaultMaxRetries: 0 }).run({ tasks: [task] });
    expect(result.results[0].status).toBe('partial');
    expect(result.results[0].resumeState ?? result.results[0].incrementalCursor).toBeTruthy();
    const body = { leaseToken: rawTask.leaseToken, runId: 'batch2b-auto-cap', status: 'partial', articles: result.results[0].articles, resumeState: result.results[0].resumeState, statistics: result.statistics };
    expect((await requestCollector(env, `/api/collector/tasks/${rawTask.taskId}/result`, body)).status).toBe(200);
    expect(await env.DB.prepare('SELECT status,progress,resume_state_json AS resume FROM collection_tasks WHERE id=?').bind(Number(rawTask.taskId)).first()).toMatchObject({ status: 'queued', progress: 'partial' });
    expect((await requestCollector(env, `/api/collector/tasks/${rawTask.taskId}/result`, body)).status).toBe(200);
  }, 60_000);

  it('reuses a partial task on the next schedule window and dispatches the saved cursor', async () => {
    vi.stubGlobal('fetch', currentIssueFetch());
    await createColumn(env, sourceId, { columnKey: 'auto-resume', name: 'Auto resume', listUrl: 'https://993345.com/list.aspx?id=103', articleLimitMode: 'auto', imageLimitMode: 'auto',
      parsingRules: { articleLinkSelector: 'a[href*="article.aspx"]', titleSelector: 'h1', bodySelector: '.big-con' },
      schedule: { intervalMinutes: 30, startTime: '08:00', endTime: '20:30', timezone: 'Asia/Shanghai', articleLimit: 1, imageLimit: 1, maxPages: 2, maxRequests: 30, timeBudgetSeconds: 60, maxImages: 10, maxArticles: 10, autoScheduleEnabled: true } });
    expect(await enqueueDueDynamicColumns(env, clock, clock)).toBe(1);
    const first = await env.DB.prepare('SELECT id FROM collection_tasks LIMIT 1').first<{ id: number }>();
    expect(first).toBeTruthy();
    await env.DB.prepare(`UPDATE collection_tasks SET status='queued',progress='partial',resume_state_json=?,next_run_at=?,retry_after=?,last_error=? WHERE id=?`)
      .bind(JSON.stringify({ schemaVersion: 1, pageUrl: 'https://993345.com/list.aspx?id=103', articleIndex: 3, attempt: 0, reason: 'max-requests', updatedAt: clock.toISOString() }), '2000-01-01T00:00:00.000Z', null, 'collector reported partial', first!.id).run();

    const nextWindow = new Date(clock.getTime() + 30 * 60_000);
    expect(await enqueueDueDynamicColumns(env, nextWindow, nextWindow)).toBe(1);
    const tasks = await env.DB.prepare('SELECT id,task_key AS taskKey,status,progress,payload_json AS payload FROM collection_tasks ORDER BY id').all<{ id: number; taskKey: string; status: string; progress: string; payload: string }>();
    expect(tasks.results).toHaveLength(1);
    expect(tasks.results[0]).toMatchObject({ id: first!.id, status: 'queued', progress: 'partial' });
    expect(JSON.parse(tasks.results[0].payload)).toMatchObject({ scheduleWindowKey: expect.stringContaining('T08:30:column:') });

    const githubFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/app/installations/189274994/access_tokens')) return new Response(JSON.stringify({ token: 'mock-installation-token', expires_at: new Date(Date.now() + 3_600_000).toISOString() }), { status: 201 });
      if (url.endsWith('/app')) return new Response(JSON.stringify({ id: 6069628, slug: 'lottery-data-center' }), { status: 200 });
      if (url.includes('/app/installations/189274994')) return new Response(JSON.stringify({ id: 189274994, app_id: 6069628 }), { status: 200 });
      const body = JSON.parse(String(init?.body)) as { inputs: { dispatchKey: string } };
      expect(body.inputs.dispatchKey).toContain(`collector:${first!.id}`);
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    const dispatched = await dispatchDueCollectorBatch(env, nextWindow, githubFetch, undefined, `dynamic:${beijingToday}T08:30:column:`);
    expect(dispatched.status).toBe('accepted');
    expect(dispatched.taskIds).toEqual([first!.id]);
  }, 60_000);

  it('keeps the canonical title parser behavior for ampersands and Chinese text', () => {
    const parsed = parseArticlePage('<div class="big-tit"><h1>A &amp; 中文标题</h1></div><div class="big-con">B1 正文</div>', 'https://993345.com/article.aspx?id=1', { articleLinkSelector: 'a', titleSelector: '.big-tit h1,h1', bodySelector: '.big-con' });
    expect(parsed.title).toBe('A & 中文标题');
  });

  it('does not silently enable dispatch through a disabled deployment gate', async () => {
    await setCollectionControl(env, 'github_dispatch', true, 'batch2b-test');
    const disabled = { ...env, GITHUB_ACTIONS_DISPATCH_ENABLED: 'false' } as Env;
    expect((await dispatchDueCollectorBatch(disabled, clock, vi.fn() as unknown as typeof fetch)).status).toBe('disabled');
  });
});
