import { readFile, readdir } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getPlatformProxy, unstable_splitSqlQuery, type PlatformProxy } from 'wrangler';
import worker from '../src/index';
import { createColumn, createSource } from '../src/collection-config';
import { enqueueTask } from '../src/collection-tasks';
import { persistCurrentIssueState } from '../src/current-issue';
import { sha256Hex, type Env } from '../src/domain';

const token = 'batch2g1-run-cleanup-test-token';
const origin = 'https://batch2g1-run-cleanup.example.test';
const currentIssue = 346;
const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
const settledDay = new Date(Date.now() - 86_400_000).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });

type Barrier = {
  reached: Promise<void>;
  release: () => void;
};

function barrier(): Barrier {
  let signal!: () => void;
  const reached = new Promise<void>((resolve) => { signal = resolve; });
  return { reached, release: signal };
}

function withBarrier(base: D1Database, operation: 'article' | 'finalization', gate: Barrier): D1Database {
  const wrapped = new Proxy(base as unknown as object, {
    get(target, property, receiver) {
      if (property === 'batch') {
        return async (statements: D1PreparedStatement[]) => {
          const sql = statements.map((statement) => String((statement as unknown as { statement?: string }).statement ?? '')).join('\n');
          const articleBatch = sql.includes('INSERT INTO collector_ingest_ledger');
          const finalizationBatch = sql.includes('UPDATE collector_runs SET result_fingerprint=COALESCE');
          if ((operation === 'article' && articleBatch) || (operation === 'finalization' && articleBatch && finalizationBatch)) {
            gate.release();
            await new Promise<void>((resolve) => {
              const original = gate.release;
              gate.release = () => { original(); resolve(); };
            });
          }
          return base.batch(statements);
        };
      }
      if (property === 'prepare') {
        return (sql: string) => {
          const prepared = base.prepare(sql);
          if (operation !== 'finalization' || !sql.includes('UPDATE collector_runs SET result_fingerprint=COALESCE')) return prepared;
          const wrap = (statement: D1PreparedStatement): D1PreparedStatement => new Proxy(statement as unknown as object, {
            get(statementTarget, statementProperty, statementReceiver) {
              if (statementProperty === 'run') {
                return async () => {
                  gate.release();
                  await new Promise<void>((resolve) => {
                    const original = gate.release;
                    gate.release = () => { original(); resolve(); };
                  });
                  return statement.run();
                };
              }
              if (statementProperty === 'bind') {
                return (...args: unknown[]) => wrap(statement.bind(...args));
              }
              const value = Reflect.get(statementTarget, statementProperty, statementReceiver);
              return typeof value === 'function' ? value.bind(statementTarget) : value;
            },
          }) as D1PreparedStatement;
          return wrap(prepared);
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as D1Database;
  return wrapped;
}

describe('Batch2-G1 provisional Run cleanup ownership', () => {
  let local: PlatformProxy<Env>;
  let env: Env;
  let sourceId: number;
  let columnId: number;
  let aIssueWait: Promise<void> | null = null;
  let aIssueReady: (() => void) | null = null;
  const originalFetch = globalThis.fetch;

  beforeEach(async () => {
    local = await getPlatformProxy<Env>({ configPath: 'wrangler.collector-local.toml', persist: false, remoteBindings: false });
    const migrationDir = new URL('../migrations/', import.meta.url);
    for (const file of (await readdir(migrationDir)).filter((name) => name.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(file, migrationDir), 'utf8');
      await local.env.DB.batch(unstable_splitSqlQuery(sql).map((statement) => local.env.DB.prepare(statement)));
    }
    env = { ...local.env, COLLECTOR_API_TOKEN: token, WORKER_ENVIRONMENT: 'preview', CURRENT_ISSUE_API_URL: 'https://batch2g1-stable.example.test/issue' };
    sourceId = await createSource(env, { sourceKey: 'batch2g1-source', name: 'Batch2-G1 source', baseUrl: origin, homepageUrl: origin, lotteryId: 'new_macau_mark_six' });
    columnId = await createColumn(env, sourceId, {
      columnKey: 'batch2g1-column', name: 'Batch2-G1 column', listUrl: `${origin}/list`,
      parsingRules: { articleLinkSelector: 'a.article', titleSelector: 'h1', bodySelector: '.body' },
    });
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('batch2g1-a.example.test')) {
        aIssueReady?.();
        aIssueReady = null;
        if (aIssueWait) await aIssueWait;
        return new Response(JSON.stringify({}), { status: 200 });
      }
      return new Response(JSON.stringify({ expect: String(currentIssue - 1), openTime: `${settledDay} 12:00:00` }), { status: 200 });
    });
  }, 60_000);

  afterEach(async () => {
    vi.stubGlobal('fetch', originalFetch);
    await local?.dispose();
  });

  async function request(path: string, init: RequestInit = {}, requestEnv: Env = env): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set('authorization', `Bearer ${token}`);
    headers.set('content-type', 'application/json');
    return worker.fetch(new Request(`https://batch2g1-worker.example.test${path}`, { ...init, headers }), requestEnv);
  }

  async function addTask(key: string): Promise<void> {
    const issueState = await persistCurrentIssueState(env, {
      latestDrawIssue: currentIssue, targetIssue: currentIssue, openTime: '', latestDrawDate: '',
      resolvedAt: new Date().toISOString(), basis: 'latest-draw-today', source: 'batch2g1-test',
    });
    await enqueueTask(env, {
      key, type: 'listing', date: today, sourceId, columnId, rulesVersion: 1, issueEpoch: issueState.issueEpoch,
      category: 'batch2g1-column', payload: {
        listUrl: `${origin}/list`, articleLimitMode: 'auto', imageLimitMode: 'auto', maxPages: 20,
        maxRequests: 120, timeBudgetSeconds: 60, maxArticles: 10, maxImages: 10, currentIssue,
        issueEpoch: issueState.issueEpoch, requireCurrentIssue: true,
      },
    }, '2000-01-01T00:00:00.000Z').run();
  }

  async function claim(workerId: string): Promise<Record<string, string>> {
    const response = await request('/api/collector/tasks/claim', { method: 'POST', body: JSON.stringify({ workerId, maxTasks: 1 }) });
    expect(response.status).toBe(200);
    return (await response.json() as { tasks: Array<Record<string, string>> }).tasks[0];
  }

  async function article(key: string, imageSha?: string): Promise<Record<string, unknown>> {
    const images = imageSha ? [{
      sourceUrl: `${origin}/${imageSha}.png`, finalUrl: `${origin}/${imageSha}.png`, sha256: imageSha,
      contentType: 'image/png', byteLength: 4, storageStatus: 'uploaded', r2ObjectKey: `images/${imageSha.slice(0, 2)}/${imageSha}`,
    }] : [];
    const title = `${key} title`;
    const body = `<p>${key}</p>`;
    const contentHash = await sha256Hex(JSON.stringify({ title, body, publishedAt: null, imageHashes: images.map((image) => image.sha256) }));
    const sourceUrl = `${origin}/article/${key}`;
    const ingestIdempotencyKey = await sha256Hex(`article-v1\0batch2g1-source\0batch2g1-column\0${sourceUrl}\0${contentHash}`);
    return { articleKey: key, sourceUrl, title, body, contentHash, ingestIdempotencyKey, issueNo: currentIssue, images };
  }

  async function seedImage(sha: string): Promise<void> {
    await env.DB.prepare(`INSERT INTO images(sha256,object_key,content_type,byte_size,source_url,created_at,is_deleted)
      VALUES(?,?,?,?,?,?,0)`).bind(sha, `images/${sha.slice(0, 2)}/${sha}`, 'image/png', 4, `${origin}/${sha}.png`, new Date().toISOString()).run();
  }

  async function submit(task: Record<string, string>, runId: string, payload: Record<string, unknown>, requestEnv: Env = env): Promise<Response> {
    return request(`/api/collector/tasks/${task.taskId}/result`, {
      method: 'POST', body: JSON.stringify({ leaseToken: task.leaseToken, runId, status: 'completed', articles: [payload] }),
    }, requestEnv);
  }

  async function finalState(taskId: string, runId: string): Promise<Record<string, unknown>> {
    const task = await env.DB.prepare('SELECT status,progress,active_run_id AS activeRunId,resume_state_json AS resumeState FROM collection_tasks WHERE id=?').bind(Number(taskId)).first();
    const run = await env.DB.prepare('SELECT status,result_fingerprint AS resultFingerprint FROM collector_runs WHERE run_id=?').bind(runId).first();
    const attempts = await env.DB.prepare('SELECT COUNT(*) AS count FROM collector_run_attempts WHERE run_id=?').bind(runId).first<number>('count');
    const articles = await env.DB.prepare(`SELECT COUNT(*) AS count FROM articles a
      JOIN collector_ingest_ledger l ON l.source_id=a.source_id AND l.source_article_id=a.source_article_id
      WHERE l.task_id=? AND l.status='committed'`).bind(Number(taskId)).first<number>('count');
    const links = await env.DB.prepare(`SELECT COUNT(*) AS count FROM article_images
      WHERE article_id IN (SELECT a.id FROM articles a JOIN collector_ingest_ledger l
        ON l.source_id=a.source_id AND l.source_article_id=a.source_article_id WHERE l.task_id=? AND l.status='committed')`).bind(Number(taskId)).first<number>('count');
    const ledger = await env.DB.prepare('SELECT COUNT(*) AS count FROM collector_ingest_ledger WHERE task_id=?').bind(Number(taskId)).first<number>('count');
    return { task, run, attempts, articles, links, ledger };
  }

  async function runCleanupRace(operation: 'article' | 'finalization', index: number): Promise<Record<string, unknown>> {
    await addTask(`cleanup-${operation}-${index}`);
    const task = await claim(`cleanup-${operation}-worker-${index}`);
    const sha = `${String(index).padStart(62, '0')}aa`;
    await seedImage(sha);
    const payload = await article(`cleanup-${operation}-${index}`, sha);
    const gate = barrier();
    const requestEnvB: Env = { ...env, DB: withBarrier(env.DB, operation, gate), CURRENT_ISSUE_API_URL: 'https://batch2g1-stable.example.test/issue' };
    const requestEnvA: Env = { ...env, CURRENT_ISSUE_API_URL: 'https://batch2g1-a.example.test/issue' };
    let aReadyResolve!: () => void;
    const aReady = new Promise<void>((resolve) => { aReadyResolve = resolve; });
    aIssueWait = gate.reached;
    aIssueReady = aReadyResolve;
    const a = submit(task, `cleanup-${operation}-run-${index}`, payload, requestEnvA);
    await Promise.race([aReady, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('A did not create its provisional Run')), 10_000))]);
    const b = submit(task, `cleanup-${operation}-run-${index}`, payload, requestEnvB);
    await Promise.race([gate.reached, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`B did not reach ${operation} barrier`)), 10_000))]);
    const aResponse = await a;
    gate.release();
    const bResponse = await b;
    aIssueWait = null;
    expect(aResponse.status).toBe(503);
    expect(bResponse.status).toBe(200);
    const state = await finalState(task.taskId, `cleanup-${operation}-run-${index}`);
    expect(state).toMatchObject({ articles: 1, links: 1, ledger: 1, attempts: 0, task: { status: 'succeeded', activeRunId: null }, run: { status: 'completed' } });
    return state;
  }

  it('protects a Run while another legal identical Result is writing, across 100 forced races', async () => {
    for (let index = 0; index < 100; index += 1) await runCleanupRace('article', index);
  }, 900_000);

  it('protects a Run while another legal identical Result is finalizing, across 100 forced races', async () => {
    for (let index = 0; index < 100; index += 1) await runCleanupRace('finalization', index);
  }, 900_000);

  it('preserves legal same-payload idempotency across 100 races', async () => {
    for (let index = 0; index < 100; index += 1) {
      await addTask(`same-${index}`);
      const task = await claim(`same-worker-${index}`);
      const payload = await article(`same-${index}`);
      const runId = `same-run-${index}`;
      const responses = await Promise.all([submit(task, runId, payload), submit(task, runId, payload)]);
      expect(responses.map((response) => response.status).sort()).toEqual([200, 200]);
      expect(await finalState(task.taskId, runId)).toMatchObject({ articles: 1, ledger: 1, attempts: 0, task: { status: 'succeeded' }, run: { status: 'completed' } });
    }
  }, 900_000);

  it('rejects different payloads without partial business writes across 100 races', async () => {
    for (let index = 0; index < 100; index += 1) {
      await addTask(`different-${index}`);
      const task = await claim(`different-worker-${index}`);
      const first = await article(`different-${index}-a`);
      const second = await article(`different-${index}-b`);
      const runId = `different-run-${index}`;
      const responses = await Promise.all([submit(task, runId, first), submit(task, runId, second)]);
      expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
      expect(await finalState(task.taskId, runId)).toMatchObject({ articles: 1, ledger: 1, attempts: 0, task: { status: 'succeeded' }, run: { status: 'completed' } });
    }
  }, 900_000);

  it('preserves partial multi-article state and cleanup ownership across 50 races', async () => {
    for (let index = 0; index < 50; index += 1) {
      await addTask(`partial-${index}`);
      const task = await claim(`partial-worker-${index}`);
      const first = await article(`partial-${index}-a`);
      const second = await article(`partial-${index}-b`);
      const body = (payload: Record<string, unknown>) => request(`/api/collector/tasks/${task.taskId}/result`, {
        method: 'POST', body: JSON.stringify({ leaseToken: task.leaseToken, runId: `partial-run-${index}`, status: 'partial', resumeState: { page: 3, cursor: `partial-${index}` }, articles: [payload] }),
      });
      const responses = await Promise.all([body(first), body(second)]);
      expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
      const state = await finalState(task.taskId, `partial-run-${index}`);
      // A conflicting Result may be rejected before its own article batch. The
      // invariant is that every committed prefix is paired with its ledger and
      // the surviving Run retains partial/resume semantics.
      expect(state).toMatchObject({ articles: 1, ledger: 1, attempts: 0, task: { status: 'queued', progress: 'partial' }, run: { status: 'partial' } });
    }
  }, 900_000);

  it('keeps cleanup fail-closed for lease expiry and cancellation', async () => {
    await addTask('cleanup-safety-controls');
    const task = await claim('cleanup-safety-worker');
    await env.DB.prepare("UPDATE collection_tasks SET lease_expires_at='2000-01-01T00:00:00.000Z' WHERE id=?").bind(Number(task.taskId)).run();
    const expired = await submit(task, 'cleanup-expired-run', await article('cleanup-expired'));
    expect(expired.status).toBe(409);
    await env.DB.prepare("UPDATE collection_tasks SET lease_expires_at='2099-01-01T00:00:00.000Z',cancel_requested=1 WHERE id=?").bind(Number(task.taskId)).run();
    const cancelled = await submit(task, 'cleanup-cancelled-run', await article('cleanup-cancelled'));
    expect(cancelled.status).toBe(409);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM articles').first<number>('count')).toBe(0);
  });

  it('does not let issue switching or worker recovery leave an orphan provisional Run', async () => {
    await addTask('cleanup-issue-switch');
    const task = await claim('cleanup-issue-worker');
    await persistCurrentIssueState(env, {
      latestDrawIssue: 347, targetIssue: 347, openTime: '', latestDrawDate: '', resolvedAt: new Date().toISOString(),
      basis: 'latest-draw-today', source: 'batch2g1-test',
    });
    const response = await submit(task, 'cleanup-issue-run', await article('cleanup-issue-old'));
    expect(response.status).toBe(409);
    expect(await env.DB.prepare('SELECT status FROM collector_runs WHERE run_id=?').bind('cleanup-issue-run').first()).toEqual({ status: 'failed' });
    expect(await env.DB.prepare('SELECT active_run_id AS activeRunId FROM collection_tasks WHERE id=?').bind(Number(task.taskId)).first()).toEqual({ activeRunId: null });
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM collector_run_attempts WHERE run_id=?').bind('cleanup-issue-run').first<number>('count')).toBe(0);
  });

  it('keeps the database consistent after a replay that outlives the 500ms observation window', async () => {
    await addTask('cleanup-replay-window');
    const task = await claim('cleanup-replay-worker');
    const payload = await article('cleanup-replay');
    const runId = 'cleanup-replay-run';
    expect((await submit(task, runId, payload)).status).toBe(200);
    const repeated = await submit(task, runId, payload);
    expect(repeated.status).toBe(200);
    expect(await finalState(task.taskId, runId)).toMatchObject({ articles: 1, ledger: 1, attempts: 0, task: { status: 'succeeded' }, run: { status: 'completed' } });
  });

  it('initializes 0018 in a fresh D1 and preserves legacy state on upgrade', async () => {
    expect(await env.DB.prepare("SELECT type FROM sqlite_master WHERE name='collector_run_attempts'").first()).toEqual({ type: 'table' });
    expect(await env.DB.prepare("SELECT type FROM sqlite_master WHERE name='collector_run_attempts_terminal_cleanup'").first()).toEqual({ type: 'trigger' });

    const legacy = await getPlatformProxy<Env>({ configPath: 'wrangler.collector-local.toml', persist: false, remoteBindings: false });
    try {
      const migrationDir = new URL('../migrations/', import.meta.url);
      for (const file of (await readdir(migrationDir)).filter((name) => name.endsWith('.sql') && name !== '0018_provisional_run_attempts.sql').sort()) {
        const sql = await readFile(new URL(file, migrationDir), 'utf8');
        await legacy.env.DB.batch(unstable_splitSqlQuery(sql).map((statement) => legacy.env.DB.prepare(statement)));
      }
      const now = '2026-12-14T10:00:00.000Z';
      const imageHash = 'd'.repeat(64);
      await legacy.env.DB.batch([
        legacy.env.DB.prepare("INSERT INTO sources(source_key,name,base_url,lottery_id,license_status,access_status,created_at,updated_at) VALUES('g1-legacy-source','G1 legacy source',?,'new_macau_mark_six','approved','allowed',?,?)").bind(origin, now, now),
        legacy.env.DB.prepare("INSERT INTO archives(archive_date,lottery_id,expires_at,updated_at) VALUES('2026-12-14','new_macau_mark_six','2026-12-28T23:59:59Z',?)").bind(now),
        legacy.env.DB.prepare("INSERT INTO images(sha256,object_key,content_type,byte_size,source_url,created_at,is_deleted) VALUES(?,?,?,?,?,?,0)").bind(imageHash, `images/dd/${imageHash}`, 'image/png', 4, `${origin}/legacy.png`, now),
      ]);
      await legacy.env.DB.batch([
        legacy.env.DB.prepare("INSERT INTO collection_tasks(task_key,task_type,archive_date,source_id,status,retry_count,progress,payload_json,resume_state_json,next_run_at,created_at,updated_at) VALUES('g1-legacy-task','listing','2026-12-14',1,'queued',0,'partial','{}','{\"page\":2}',?,?,?)").bind(now, now, now),
        legacy.env.DB.prepare("INSERT INTO articles(lottery_id,source_id,category_id,archive_date,issue_no,source_article_id,title,body_html,body_text,source_url,collected_at,updated_at,content_hash,review_status,is_prediction,is_deleted) VALUES('new_macau_mark_six',1,1,'2026-12-14',346,'g1-legacy-article','G1 legacy article','<p>old</p>','old',?,?,?, 'legacy-g1-hash','pending_review',1,0)").bind(`${origin}/legacy`, now, now),
        legacy.env.DB.prepare("INSERT INTO collector_runs(run_id,task_id,status,statistics_json,resume_state_json,created_at,updated_at) VALUES('g1-legacy-run',1,'partial','{\"articles\":1}','{\"page\":2}',?,?)").bind(now, now),
      ]);
      await legacy.env.DB.prepare('INSERT INTO article_images(article_id,image_id,sort_order) VALUES(1,1,0)').run();
      const migration = await readFile(new URL('../migrations/0018_provisional_run_attempts.sql', import.meta.url), 'utf8');
      await legacy.env.DB.batch(unstable_splitSqlQuery(migration).map((statement) => legacy.env.DB.prepare(statement)));
      expect(await legacy.env.DB.prepare('SELECT COUNT(*) AS count FROM articles').first<number>('count')).toBe(1);
      expect(await legacy.env.DB.prepare('SELECT COUNT(*) AS count FROM images').first<number>('count')).toBe(1);
      expect(await legacy.env.DB.prepare('SELECT COUNT(*) AS count FROM article_images').first<number>('count')).toBe(1);
      expect(await legacy.env.DB.prepare('SELECT status,progress,resume_state_json AS resumeState FROM collection_tasks WHERE task_key=?').bind('g1-legacy-task').first()).toEqual({ status: 'queued', progress: 'partial', resumeState: '{"page":2}' });
      expect(await legacy.env.DB.prepare('SELECT status,resume_state_json AS resumeState FROM collector_runs WHERE run_id=?').bind('g1-legacy-run').first()).toEqual({ status: 'partial', resumeState: '{"page":2}' });
      expect(await legacy.env.DB.prepare('SELECT COUNT(*) AS count FROM collector_run_attempts').first<number>('count')).toBe(0);
    } finally {
      await legacy.dispose();
    }
  });
});
