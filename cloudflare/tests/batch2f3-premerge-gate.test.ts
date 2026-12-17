import { readFile, readdir } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getPlatformProxy, unstable_splitSqlQuery, type PlatformProxy } from 'wrangler';
import worker from '../src/index';
import { createColumn, createSource } from '../src/collection-config';
import { enqueueTask } from '../src/collection-tasks';
import { persistCurrentIssueState } from '../src/current-issue';
import { sha256Hex, type Env } from '../src/domain';

const token = 'batch2f3-premerge-gate-token';
const origin = 'https://batch2f3-premerge-gate.example.test';

describe('Batch2-F3 pre-merge D1 safety gate', () => {
  let local: PlatformProxy<Env>;
  let env: Env;
  let sourceId: number;
  let columnId: number;
  let currentIssue = 346;
  const originalFetch = globalThis.fetch;

  async function applyMigrations(target: PlatformProxy<Env>, include0016 = true): Promise<void> {
    const migrationDir = new URL('../migrations/', import.meta.url);
    const files = (await readdir(migrationDir))
      .filter((name) => name.endsWith('.sql') && (include0016 || name !== '0016_issue_epoch_and_run_finalization.sql'))
      .sort();
    for (const file of files) {
      const sql = await readFile(new URL(file, migrationDir), 'utf8');
      await target.env.DB.batch(unstable_splitSqlQuery(sql).map((statement) => target.env.DB.prepare(statement)));
    }
  }

  beforeEach(async () => {
    currentIssue = 346;
    local = await getPlatformProxy<Env>({ configPath: 'wrangler.collector-local.toml', persist: false, remoteBindings: false });
    await applyMigrations(local);
    env = { ...local.env, COLLECTOR_API_TOKEN: token, WORKER_ENVIRONMENT: 'preview', CURRENT_ISSUE_API_URL: 'https://batch2f3-premerge-gate.example.test/issue' };
    sourceId = await createSource(env, { sourceKey: 'batch2f3-source', name: 'Batch2-F3 source', baseUrl: origin, homepageUrl: origin, lotteryId: 'new_macau_mark_six' });
    columnId = await createColumn(env, sourceId, {
      columnKey: 'batch2f3-column', name: 'Batch2-F3 column', listUrl: `${origin}/list`,
      parsingRules: { articleLinkSelector: 'a.article', titleSelector: 'h1', bodySelector: '.body' },
    });
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ expect: String(currentIssue - 1), openTime: '2026-12-14 21:36:00' }), { status: 200, headers: { 'content-type': 'application/json' } }));
  });

  afterEach(async () => {
    vi.stubGlobal('fetch', originalFetch);
    await local?.dispose();
  });

  async function request(path: string, init: RequestInit = {}, requestEnv: Env = env): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set('authorization', `Bearer ${token}`);
    headers.set('content-type', 'application/json');
    return worker.fetch(new Request(`https://worker.batch2f3-premerge-gate.test${path}`, { ...init, headers }), requestEnv);
  }

  async function seedIssue(issue: number) {
    return persistCurrentIssueState(env, {
      latestDrawIssue: issue, targetIssue: issue, openTime: '', latestDrawDate: '',
      resolvedAt: new Date().toISOString(), basis: 'latest-draw-today', source: 'batch2f3-test',
    });
  }

  async function addTask(key: string): Promise<void> {
    const binding = await seedIssue(currentIssue);
    await enqueueTask(env, {
      key, type: 'listing', date: '2026-12-14', sourceId, columnId, rulesVersion: 1, issueEpoch: binding.issueEpoch,
      category: 'batch2f3-column', payload: {
        listUrl: `${origin}/list`, articleLimitMode: 'auto', imageLimitMode: 'auto',
        maxPages: 20, maxRequests: 120, timeBudgetSeconds: 60, maxArticles: 10, maxImages: 10,
        currentIssue, issueEpoch: binding.issueEpoch, requireCurrentIssue: true,
      },
    }, new Date().toISOString()).run();
  }

  async function claim(workerId = 'batch2f3-worker'): Promise<Record<string, string>> {
    const response = await request('/api/collector/tasks/claim', { method: 'POST', body: JSON.stringify({ workerId, maxTasks: 1 }) });
    expect(response.status).toBe(200);
    return (await response.json() as { tasks: Array<Record<string, string>> }).tasks[0];
  }

  async function article(key: string): Promise<Record<string, unknown>> {
    const title = `${key} title`;
    const body = `<p>${key}</p>`;
    const contentHash = await sha256Hex(JSON.stringify({ title, body, publishedAt: null, imageHashes: [] }));
    const sourceUrl = `${origin}/article/${key}`;
    const ingestIdempotencyKey = await sha256Hex(`article-v1\0batch2f3-source\0batch2f3-column\0${sourceUrl}\0${contentHash}`);
    return { articleKey: key, sourceUrl, title, body, issueNo: currentIssue, contentHash, ingestIdempotencyKey, images: [] };
  }

  it('rejects direct Run finalization when the lease expires before the database update', async () => {
    await addTask('expired-trigger-lease');
    const task = await claim('expired-trigger-worker');
    expect((await request(`/api/collector/tasks/${task.taskId}/progress`, {
      method: 'POST', body: JSON.stringify({ leaseToken: task.leaseToken, runId: 'expired-trigger-run', progress: 'running' }),
    })).status).toBe(200);
    await env.DB.prepare("UPDATE collection_tasks SET lease_expires_at='2000-01-01T00:00:00.000Z' WHERE id=?").bind(Number(task.taskId)).run();
    await expect(env.DB.prepare("UPDATE collector_runs SET status='completed' WHERE run_id='expired-trigger-run'").run()).rejects.toThrow(/task_run_finalization_guard/);
    expect(await env.DB.prepare('SELECT status FROM collector_runs WHERE run_id=?').bind('expired-trigger-run').first()).toEqual({ status: 'running' });
    expect(await env.DB.prepare('SELECT status FROM collection_tasks WHERE id=?').bind(Number(task.taskId)).first()).toMatchObject({ status: 'running' });
  });

  it('does not finalize a cancelled Task when Result races the final state update', async () => {
    await addTask('cancel-finalization-race');
    const task = await claim('cancel-finalization-worker');
    expect((await request(`/api/collector/tasks/${task.taskId}/progress`, {
      method: 'POST', body: JSON.stringify({ leaseToken: task.leaseToken, runId: 'cancel-finalization-run', progress: 'running' }),
    })).status).toBe(200);
    await env.DB.prepare('UPDATE collection_tasks SET cancel_requested=1 WHERE id=?').bind(Number(task.taskId)).run();
    const response = await request(`/api/collector/tasks/${task.taskId}/result`, {
      method: 'POST', body: JSON.stringify({ leaseToken: task.leaseToken, runId: 'cancel-finalization-run', status: 'completed', articles: [await article('cancelled-result')] }),
    });
    expect(response.status).toBe(409);
    expect(await env.DB.prepare('SELECT status,cancel_requested FROM collection_tasks WHERE id=?').bind(Number(task.taskId)).first()).toEqual({ status: 'running', cancel_requested: 1 });
    expect(await env.DB.prepare('SELECT status FROM collector_runs WHERE run_id=?').bind('cancel-finalization-run').first()).toEqual({ status: 'running' });
  });

  it('preserves legacy Task/Run, article, image, link and partial state during 0016 upgrade', async () => {
    const legacy = await getPlatformProxy<Env>({ configPath: 'wrangler.collector-local.toml', persist: false, remoteBindings: false });
    try {
      await applyMigrations(legacy, false);
      const now = '2026-12-14T10:00:00.000Z';
      const imageHash = 'c'.repeat(64);
      await legacy.env.DB.batch([
        legacy.env.DB.prepare("INSERT INTO sources(source_key,name,base_url,lottery_id,license_status,access_status,created_at,updated_at) VALUES('legacy-source','Legacy source',?,?, 'approved','allowed',?,?)").bind(origin, 'new_macau_mark_six', now, now),
        legacy.env.DB.prepare("INSERT INTO categories(slug,name,kind,is_enabled) VALUES('batch2f3-legacy','Legacy','article',1)"),
        legacy.env.DB.prepare("INSERT INTO archives(archive_date,lottery_id,expires_at,updated_at) VALUES('2026-12-14','new_macau_mark_six','2026-12-28T23:59:59Z',?)").bind(now),
      ]);
      await legacy.env.DB.batch([
        legacy.env.DB.prepare("INSERT INTO images(sha256,object_key,content_type,byte_size,source_url,created_at,is_deleted) VALUES(?,?,?,?,?,?,0)").bind(imageHash, `images/cc/${imageHash}`, 'image/png', 3, `${origin}/legacy.png`, now),
        legacy.env.DB.prepare("INSERT INTO collection_tasks(task_key,task_type,archive_date,source_id,status,retry_count,progress,payload_json,resume_state_json,next_run_at,created_at,updated_at) VALUES('legacy-upgrade','listing','2026-12-14',1,'queued',0,'partial','{}','{\"page\":2}',?, ?, ?)").bind(now, now, now),
      ]);
      await legacy.env.DB.batch([
        legacy.env.DB.prepare("INSERT INTO articles(lottery_id,source_id,category_id,archive_date,issue_no,source_article_id,title,body_html,body_text,source_url,collected_at,updated_at,content_hash,review_status,is_prediction,is_deleted) VALUES('new_macau_mark_six',1,1,'2026-12-14',346,'legacy-article','Legacy article','<p>old</p>','old',?, ?, ?, 'legacy-hash','pending_review',1,0)").bind(`${origin}/legacy`, now, now),
        legacy.env.DB.prepare("INSERT INTO collector_runs(run_id,task_id,status,statistics_json,resume_state_json,created_at,updated_at) VALUES('legacy-run',1,'partial','{\"articles\":1}','{\"page\":2}',?,?)").bind(now, now),
      ]);
      await legacy.env.DB.prepare('INSERT INTO article_images(article_id,image_id,sort_order) VALUES(1,1,0)').run();
      const migration = await readFile(new URL('../migrations/0016_issue_epoch_and_run_finalization.sql', import.meta.url), 'utf8');
      await legacy.env.DB.batch(unstable_splitSqlQuery(migration).map((statement) => legacy.env.DB.prepare(statement)));
      expect(await legacy.env.DB.prepare('SELECT COUNT(*) AS count FROM articles').first<number>('count')).toBe(1);
      expect(await legacy.env.DB.prepare('SELECT COUNT(*) AS count FROM images').first<number>('count')).toBe(1);
      expect(await legacy.env.DB.prepare('SELECT COUNT(*) AS count FROM article_images').first<number>('count')).toBe(1);
      expect(await legacy.env.DB.prepare('SELECT status,progress,resume_state_json AS resumeState,issue_epoch AS issueEpoch FROM collection_tasks WHERE task_key=?').bind('legacy-upgrade').first()).toMatchObject({ status: 'queued', progress: 'partial', resumeState: '{"page":2}', issueEpoch: null });
      expect(await legacy.env.DB.prepare('SELECT status,resume_state_json AS resumeState FROM collector_runs WHERE run_id=?').bind('legacy-run').first()).toEqual({ status: 'partial', resumeState: '{"page":2}' });
    } finally {
      await legacy.dispose();
    }
  });

  it('keeps current issue state monotonic when an old API response arrives after a newer one', async () => {
    const newer = await seedIssue(347);
    const older = await seedIssue(346);
    expect(older.targetIssue).toBe(347);
    expect(older.issueEpoch).toBe(newer.issueEpoch);
    expect(await env.DB.prepare('SELECT issue_no AS issueNo,issue_epoch AS issueEpoch FROM collection_issue_state').first()).toEqual({ issueNo: 347, issueEpoch: newer.issueEpoch });
  });
});
