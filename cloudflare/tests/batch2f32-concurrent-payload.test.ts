import { readFile, readdir } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getPlatformProxy, unstable_splitSqlQuery, type PlatformProxy } from 'wrangler';
import worker from '../src/index';
import { createColumn, createSource } from '../src/collection-config';
import { enqueueTask } from '../src/collection-tasks';
import { persistCurrentIssueState } from '../src/current-issue';
import { sha256Hex, type Env } from '../src/domain';

const token = 'batch2f32-concurrent-payload-test-token';
const origin = 'https://batch2f32-concurrent-payload.example.test';
const differentPayloadRounds = 100;
const partialRounds = 25;
const identicalPayloadRounds = 25;
const fixtureDate = new Date(Date.now() - 86_400_000).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });

type BarrierOperation = 'fingerprint-bind' | 'article-commit';
type BarrierEvent = { phase: 'before' | 'after'; operation: BarrierOperation; statementCount: number };

interface BarrierResult {
  env: Env;
  events: BarrierEvent[];
  readonly releasedByCount: boolean;
  readonly timedOut: boolean;
}

function classifyBatch(statements: D1PreparedStatement[]): BarrierOperation | null {
  const sql = statements.map((statement) => String((statement as unknown as { statement?: string }).statement ?? '')).join('\n');
  if (sql.includes('INSERT INTO collector_ingest_ledger')) return 'article-commit';
  if (sql.includes('SET result_fingerprint=COALESCE')) return 'fingerprint-bind';
  return null;
}

function barrierEnv(env: Env): BarrierResult {
  let release!: () => void;
  let waiting = 0;
  let releasedByCount = false;
  let timedOut = false;
  let released = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let releaseAfterFingerprint!: () => void;
  const fingerprintAfter = new Promise<void>((resolve) => { releaseAfterFingerprint = resolve; });
  const events: BarrierEvent[] = [];
  const gate = new Promise<void>((resolve) => {
    release = resolve;
    timer = setTimeout(() => {
      timedOut = true;
      released = true;
      resolve();
    }, 10_000);
  });
  const base = env.DB;
  const injected = new Proxy(base as object, {
    get(target, property, receiver) {
      if (property === 'batch') {
        return async (statements: D1PreparedStatement[]) => {
          const operation = classifyBatch(statements);
          if (!operation) return base.batch(statements);
          if (operation === 'article-commit') await fingerprintAfter;
          events.push({ phase: 'before', operation, statementCount: statements.length });
          waiting += 1;
          if (waiting >= 2 && !released) {
            releasedByCount = true;
            released = true;
            if (timer) clearTimeout(timer);
            release();
          }
          if (!released) await gate;
          else await Promise.resolve();
          const result = await base.batch(statements);
          events.push({ phase: 'after', operation, statementCount: statements.length });
          if (operation === 'fingerprint-bind') releaseAfterFingerprint();
          return result;
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === 'function' ? value.bind(base) : value;
    },
  }) as D1Database;
  return {
    env: { ...env, DB: injected },
    events,
    get releasedByCount() { return releasedByCount; },
    get timedOut() { return timedOut; },
  };
}

describe('Batch2-F3.2 different Result payload concurrency', () => {
  let local: PlatformProxy<Env>;
  let env: Env;
  let sourceId: number;
  let columnId: number;
  let issueEpoch: number;
  const originalFetch = globalThis.fetch;

  beforeAll(async () => {
    local = await getPlatformProxy<Env>({ configPath: 'wrangler.collector-local.toml', persist: false, remoteBindings: false });
    const migrationDir = new URL('../migrations/', import.meta.url);
    for (const file of (await readdir(migrationDir)).filter((name) => name.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(file, migrationDir), 'utf8');
      await local.env.DB.batch(unstable_splitSqlQuery(sql).map((statement) => local.env.DB.prepare(statement)));
    }
    env = { ...local.env, COLLECTOR_API_TOKEN: token, WORKER_ENVIRONMENT: 'preview', CURRENT_ISSUE_API_URL: `${origin}/issue` };
    sourceId = await createSource(env, { sourceKey: 'batch2f32-source', name: 'Batch2-F3.2 source', baseUrl: origin, homepageUrl: origin, lotteryId: 'new_macau_mark_six' });
    columnId = await createColumn(env, sourceId, {
      columnKey: 'batch2f32-column', name: 'Batch2-F3.2 column', listUrl: `${origin}/list`,
      parsingRules: { articleLinkSelector: 'a.article', titleSelector: 'h1', bodySelector: '.body' },
    });
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ expect: '345', openTime: `${fixtureDate} 12:00:00` }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const binding = await persistCurrentIssueState(env, {
      latestDrawIssue: 346, targetIssue: 346, openTime: '', latestDrawDate: '',
      resolvedAt: new Date().toISOString(), basis: 'latest-draw-today', source: 'batch2f32-test',
    });
    issueEpoch = binding.issueEpoch;
  }, 120_000);

  afterAll(async () => {
    vi.stubGlobal('fetch', originalFetch);
    await local?.dispose();
  });

  async function request(path: string, init: RequestInit = {}, requestEnv: Env = env): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set('authorization', `Bearer ${token}`);
    headers.set('content-type', 'application/json');
    return worker.fetch(new Request(`https://worker.batch2f32-concurrent-payload.test${path}`, { ...init, headers }), requestEnv);
  }

  async function task(label: string): Promise<Record<string, string>> {
    await enqueueTask(env, {
      key: `batch2f32-${label}-${crypto.randomUUID()}`, type: 'listing', date: fixtureDate, sourceId, columnId, rulesVersion: 1, issueEpoch,
      category: 'batch2f32-column', payload: {
        listUrl: `${origin}/list`, articleLimitMode: 'auto', imageLimitMode: 'auto', maxPages: 10, maxRequests: 50,
        timeBudgetSeconds: 60, maxArticles: 10, maxImages: 20, currentIssue: 346, issueEpoch, requireCurrentIssue: true,
      },
    }, new Date().toISOString()).run();
    const claimed = await request('/api/collector/tasks/claim', { method: 'POST', body: JSON.stringify({ workerId: `batch2f32-${label}`, maxTasks: 1 }) });
    expect(claimed.status).toBe(200);
    const tasks = (await claimed.json() as { tasks: Array<Record<string, string>> }).tasks;
    expect(tasks).toHaveLength(1);
    return tasks[0];
  }

  async function article(key: string, suffix = '', withImage = false): Promise<Record<string, unknown>> {
    const title = `${key} title${suffix}`;
    const body = `<p>${key}${suffix}</p>`;
    const imageHash = withImage ? await sha256Hex(`fixture-image-${key}${suffix}`) : null;
    const imageHashes = imageHash ? [imageHash] : [];
    const contentHash = await sha256Hex(JSON.stringify({ title, body, publishedAt: null, imageHashes }));
    const sourceUrl = `${origin}/article/${key}${suffix}`;
    const ingestIdempotencyKey = await sha256Hex(`article-v1\0batch2f32-source\0batch2f32-column\0${sourceUrl}\0${contentHash}`);
    if (imageHash) {
      await env.DB.prepare(`INSERT INTO images(sha256,object_key,content_type,byte_size,source_url,created_at,is_deleted) VALUES(?,?,?,?,?,?,0)`)
        .bind(imageHash, `images/${imageHash.slice(0, 2)}/${imageHash}`, 'image/png', 4, `${origin}/image/${key}${suffix}`, new Date().toISOString()).run();
    }
    return {
      articleKey: key, sourceUrl, title, body, issueNo: 346, contentHash, ingestIdempotencyKey,
      images: imageHash ? [{ sourceUrl: `${origin}/image/${key}${suffix}`, finalUrl: `${origin}/image/${key}${suffix}`, sha256: imageHash, contentType: 'image/png', byteLength: 4, storageStatus: 'uploaded', r2ObjectKey: `images/${imageHash.slice(0, 2)}/${imageHash}` }] : [],
    };
  }

  async function submit(taskRow: Record<string, string>, runId: string, articles: Array<Record<string, unknown>>, status: 'completed' | 'partial', requestEnv: Env): Promise<Response> {
    return request(`/api/collector/tasks/${taskRow.taskId}/result`, {
      method: 'POST',
      body: JSON.stringify({ leaseToken: taskRow.leaseToken, runId, status, articles, ...(status === 'partial' ? { resumeState: { page: 3, cursor: `${runId}:next` } } : {}) }),
    }, requestEnv);
  }

  async function state(taskId: string, runId: string, articleKeys: string[]): Promise<Record<string, unknown>> {
    const placeholders = articleKeys.map(() => '?').join(',');
    const articles = await env.DB.prepare(`SELECT source_article_id AS articleKey FROM articles WHERE source_article_id IN (${placeholders}) ORDER BY source_article_id`).bind(...articleKeys).all<{ articleKey: string }>();
    const ledger = await env.DB.prepare(`SELECT source_article_id AS articleKey FROM collector_ingest_ledger WHERE task_id=? ORDER BY source_article_id`).bind(Number(taskId)).all<{ articleKey: string }>();
    const links = await env.DB.prepare(`SELECT a.source_article_id AS articleKey,COUNT(*) AS count FROM article_images ai JOIN articles a ON a.id=ai.article_id WHERE a.source_article_id IN (${placeholders}) GROUP BY a.source_article_id ORDER BY a.source_article_id`).bind(...articleKeys).all<{ articleKey: string; count: number }>();
    const taskRow = await env.DB.prepare('SELECT status,progress,resume_state_json AS resumeState FROM collection_tasks WHERE id=?').bind(Number(taskId)).first();
    const runRow = await env.DB.prepare('SELECT status,resume_state_json AS resumeState,result_fingerprint AS resultFingerprint FROM collector_runs WHERE run_id=?').bind(runId).first();
    return { articles: articles.results ?? [], ledger: ledger.results ?? [], links: links.results ?? [], task: taskRow, run: runRow };
  }

  function assertBarrier(events: BarrierEvent[], operation: BarrierOperation): void {
    expect(events.filter((event) => event.phase === 'before' && event.operation === operation).length).toBeGreaterThanOrEqual(1);
    expect(events.filter((event) => event.phase === 'after' && event.operation === operation).length).toBeGreaterThanOrEqual(1);
    expect(events.some((event, index) => event.phase === 'before' && event.operation === 'article-commit'
      && events.slice(0, index).some((prior) => prior.phase === 'after' && prior.operation === 'fingerprint-bind'))).toBe(true);
  }

  it('rejects the losing different payload before any article, image link, or ledger write across 100 forced races', async () => {
    const failures: Array<Record<string, unknown>> = [];
    for (let index = 0; index < differentPayloadRounds; index += 1) {
      const row = await task(`different-${index}`);
      const runId = `batch2f32-different-run-${index}`;
      const firstKey = `different-${index}-a`;
      const secondKey = `different-${index}-b`;
      const first = await article(firstKey, '', true);
      const second = await article(secondKey, '', true);
      const injected = barrierEnv(env);
      const responses = await Promise.all([submit(row, runId, [first], 'completed', injected.env), submit(row, runId, [second], 'completed', injected.env)]);
      assertBarrier(injected.events, 'fingerprint-bind');
      assertBarrier(injected.events, 'article-commit');
      const statuses = responses.map((response) => response.status).sort((a, b) => a - b);
      const final = await state(row.taskId, runId, [firstKey, secondKey]);
      const savedKeys = (final.articles as Array<{ articleKey: string }>).map((item) => item.articleKey);
      const savedLedger = (final.ledger as Array<{ articleKey: string }>).map((item) => item.articleKey);
      const savedLinks = (final.links as Array<{ articleKey: string; count: number }>).map((item) => `${item.articleKey}:${item.count}`);
      if (!injected.releasedByCount || injected.timedOut || statuses.join(',') !== '200,409' || savedKeys.length !== 1 || savedLedger.length !== 1 || savedLinks.length !== 1
        || savedKeys[0] !== savedLedger[0] || savedLinks[0] !== `${savedKeys[0]}:1` || (final.task as { status?: string })?.status !== 'succeeded'
        || (final.run as { status?: string })?.status !== 'completed') {
        failures.push({ index, statuses, savedKeys, savedLedger, savedLinks, final, events: injected.events, releasedByCount: injected.releasedByCount, timedOut: injected.timedOut });
      }
    }
    expect(failures).toEqual([]);
  }, 900_000);

  it('protects partial multi-article Results and persists only the winning resume state', async () => {
    const failures: Array<Record<string, unknown>> = [];
    for (let index = 0; index < partialRounds; index += 1) {
      const row = await task(`partial-${index}`);
      const runId = `batch2f32-partial-run-${index}`;
      const firstKeys = [`partial-${index}-a`, `partial-${index}-b`];
      const secondKeys = [`partial-${index}-c`, `partial-${index}-d`];
      const first = await Promise.all(firstKeys.map((key) => article(key, '', true)));
      const second = await Promise.all(secondKeys.map((key) => article(key, '', true)));
      const injected = barrierEnv(env);
      const responses = await Promise.all([submit(row, runId, first, 'partial', injected.env), submit(row, runId, second, 'partial', injected.env)]);
      assertBarrier(injected.events, 'fingerprint-bind');
      assertBarrier(injected.events, 'article-commit');
      const statuses = responses.map((response) => response.status).sort((a, b) => a - b);
      const final = await state(row.taskId, runId, [...firstKeys, ...secondKeys]);
      const savedKeys = (final.articles as Array<{ articleKey: string }>).map((item) => item.articleKey);
      const savedLedger = (final.ledger as Array<{ articleKey: string }>).map((item) => item.articleKey);
      if (!injected.releasedByCount || injected.timedOut || statuses.join(',') !== '200,409' || savedKeys.length !== 2 || savedLedger.length !== 2
        || savedKeys.join(',') !== savedLedger.join(',') || (final.task as { status?: string })?.status !== 'queued'
        || (final.run as { status?: string })?.status !== 'partial' || !(final.run as { resumeState?: string | null })?.resumeState) {
        failures.push({ index, statuses, savedKeys, savedLedger, final, events: injected.events, releasedByCount: injected.releasedByCount, timedOut: injected.timedOut });
      }
    }
    expect(failures).toEqual([]);
  }, 600_000);

  it('keeps legal identical Result concurrency idempotent under the same forced barrier', async () => {
    const failures: Array<Record<string, unknown>> = [];
    for (let index = 0; index < identicalPayloadRounds; index += 1) {
      const row = await task(`identical-${index}`);
      const runId = `batch2f32-identical-run-${index}`;
      const key = `identical-${index}`;
      const payload = await article(key, '', true);
      const injected = barrierEnv(env);
      const responses = await Promise.all([submit(row, runId, [payload], 'completed', injected.env), submit(row, runId, [payload], 'completed', injected.env)]);
      assertBarrier(injected.events, 'fingerprint-bind');
      assertBarrier(injected.events, 'article-commit');
      const final = await state(row.taskId, runId, [key]);
      if (!injected.releasedByCount || injected.timedOut || responses.some((response) => response.status !== 200)
        || (final.articles as unknown[]).length !== 1 || (final.ledger as unknown[]).length !== 1 || (final.links as Array<{ count: number }>).length !== 1
        || (final.links as Array<{ count: number }>)[0].count !== 1 || (final.task as { status?: string })?.status !== 'succeeded'
        || (final.run as { status?: string })?.status !== 'completed') {
        failures.push({ index, statuses: responses.map((response) => response.status), final, events: injected.events, releasedByCount: injected.releasedByCount, timedOut: injected.timedOut });
      }
    }
    expect(failures).toEqual([]);
  }, 300_000);
});
