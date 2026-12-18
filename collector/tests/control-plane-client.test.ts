import assert from 'node:assert/strict';
import test from 'node:test';
import { assertArticleLimit, CloudflareCollectorClient, ControlPlaneError } from '../src/index.js';

test('fails closed when a claimed task omits articleLimit', async () => {
  const client = new CloudflareCollectorClient({
    baseUrl: 'https://preview.example.invalid',
    token: 'local-test-token',
    fetchImpl: async () => new Response(JSON.stringify({ tasks: [{
      taskId: '6',
      leaseToken: 'local-lease',
      leaseExpiresAt: '2026-12-07T08:30:00.000Z',
      leaseGeneration: 1,
      rulesVersion: 1,
      sourceId: '993345',
      columnId: 'mystery-gallery',
      listUrl: 'https://993345.com/list.aspx?id=89',
      parsingRules: { articleLinkSelector: 'a[href*="article.aspx"]', titleSelector: 'h1', bodySelector: 'body' },
    }] }), { status: 200, headers: { 'content-type': 'application/json' } }),
  });

  await assert.rejects(() => client.runBatch(1), (error: unknown) => {
    return error instanceof ControlPlaneError && error.status === 502 && /explicit articleLimit/.test(error.message);
  });
});

test('final submission guard rejects a result that exceeds articleLimit', () => {
  assert.doesNotThrow(() => assertArticleLimit('6', 1, [{}]));
  assert.throws(() => assertArticleLimit('6', 1, new Array(10).fill({})), /ARTICLE_LIMIT_EXCEEDED/);
  assert.throws(() => assertArticleLimit('6', 0, []), /INVALID_ARTICLE_LIMIT/);
});

test('dispatch runner records queued before starting and carries dispatchKey into claim', async () => {
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const client = new CloudflareCollectorClient({
    baseUrl: 'https://preview.example.invalid',
    token: 'local-test-token',
    workerId: 'runner-1',
    runId: 'github-run-1',
    dispatchKey: 'collector:9',
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
      calls.push({ path: url.pathname, body });
      if (url.pathname.endsWith('/tasks/claim')) return new Response(JSON.stringify({ tasks: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  const result = await client.runBatch(1);
  assert.equal(result.tasks.length, 0);
  assert.deepEqual(calls.map((call) => call.path), [
    '/api/collector/runs/queued', '/api/collector/runs/start', '/api/collector/tasks/claim', '/api/collector/runs/status',
  ]);
  assert.equal(calls[2].body.dispatchKey, 'collector:9');
  assert.equal(calls[2].body.maxTasks, 1);
});

test('finalizes a failed Run when the Worker rejects a valid Result', async () => {
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const task = {
    taskId: '743', leaseToken: 'lease-743', leaseExpiresAt: '2099-12-16T08:30:00.000Z', leaseGeneration: 1, rulesVersion: 1,
    sourceId: 'jinniu-17466', columnId: '挂牌解析', listUrl: 'https://example.com/list',
    articleLimitMode: 'fixed', articleLimit: 1, imageLimitMode: 'fixed', imageLimit: 1, maxPages: 1, maxRequests: 10, maxArticles: 1, maxImages: 1,
    parsingRules: { articleLinkSelector: 'a.detail', titleSelector: 'h1', bodySelector: '.body' },
  };
  let resultAttempts = 0;
  const client = new CloudflareCollectorClient({
    baseUrl: 'https://example.com', token: 'local-test-token', dispatchKey: 'collector:743', runId: 'github-run-743',
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
      calls.push({ path: url.pathname, body });
      if (url.pathname.endsWith('/runs/queued') || url.pathname.endsWith('/runs/start') || url.pathname.endsWith('/runs/status')) return new Response(JSON.stringify({ ok: true }), { status: 200 });
      if (url.pathname.endsWith('/tasks/claim')) return new Response(JSON.stringify({ tasks: [task] }), { status: 200 });
      if (url.pathname.startsWith('/list')) return new Response('<a class="detail" href="/article-743">文章</a>', { status: 200 });
      if (url.pathname.startsWith('/article-743')) return new Response('<h1>350期挂牌</h1><div class="body">350期有效挂牌正文</div>', { status: 200 });
      if (url.pathname.endsWith('/result')) {
        resultAttempts += 1;
        return new Response(JSON.stringify({ error: resultAttempts === 1 ? 'Article source URL is outside the configured source' : 'collector reported failed' }), { status: resultAttempts === 1 ? 422 : 200 });
      }
      if (url.pathname.endsWith('/progress')) return new Response(JSON.stringify({ ok: true }), { status: 200 });
      throw new Error(`unexpected request ${url.pathname}`);
    },
    collectorOptions: { fetchImpl: async (input) => {
      const url = new URL(String(input));
      if (url.pathname.startsWith('/list')) return new Response('<a class="detail" href="/article-743">文章</a>', { status: 200 });
      if (url.pathname.startsWith('/article-743')) return new Response('<h1>350期挂牌</h1><div class="body">350期有效挂牌正文</div>', { status: 200 });
      throw new Error(`unexpected collector request ${url.pathname}`);
    } },
  });

  const batch = await client.runBatch(1);
  assert.equal(batch.results[0]?.status, 'failed');
  assert.equal(resultAttempts, 2);
  assert.deepEqual(calls.filter((call) => call.path.endsWith('/result')).map((call) => call.body.status), ['completed', 'failed']);
});

test('renews the task lease while a collection is still running', async () => {
  let progressCalls = 0;
  const task = {
    taskId: 'heartbeat-1', leaseToken: 'lease-heartbeat', leaseExpiresAt: '2099-12-16T08:30:00.000Z', leaseGeneration: 1, rulesVersion: 1,
    sourceId: 'source', columnId: 'column', listUrl: 'https://example.com/list',
    articleLimitMode: 'fixed', articleLimit: 1, imageLimitMode: 'fixed', imageLimit: 1, maxPages: 1, maxRequests: 10, maxArticles: 1, maxImages: 1,
    parsingRules: { articleLinkSelector: 'a.detail', titleSelector: 'h1', bodySelector: '.body' },
  };
  const client = new CloudflareCollectorClient({
    baseUrl: 'https://example.com', token: 'local-test-token', maxRequestRetries: 0, leaseHeartbeatMs: 5,
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/runs/queued') || url.pathname.endsWith('/runs/start') || url.pathname.endsWith('/runs/status')) return new Response(JSON.stringify({ ok: true }), { status: 200 });
      if (url.pathname.endsWith('/tasks/claim')) return new Response(JSON.stringify({ tasks: [task] }), { status: 200 });
      if (url.pathname.endsWith('/progress')) { progressCalls += 1; return new Response(JSON.stringify({ ok: true }), { status: 200 }); }
      if (url.pathname.endsWith('/result')) return new Response(JSON.stringify({ ok: true }), { status: 200 });
      if (init?.method) throw new Error(`unexpected control-plane request ${url.pathname}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
      return new Response('<a class="detail" href="/article">文章</a>', { status: 200 });
    },
    collectorOptions: { fetchImpl: async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/list')) { await new Promise((resolve) => setTimeout(resolve, 25)); return new Response('<a class="detail" href="/article">文章</a>', { status: 200 }); }
      return new Response('<h1>350期文章</h1><div class="body">350期正文</div>', { status: 200 });
    } },
  });
  const batch = await client.runBatch(1);
  assert.equal(batch.results[0]?.status, 'completed');
  assert.ok(progressCalls >= 2, `expected initial and heartbeat progress calls, got ${progressCalls}`);
});
