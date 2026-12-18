import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HttpClient } from '../src/http/client.js';
import { assertArticleLimit, Collector, InMemoryCollectorStore, JsonFileCollectorStore, UrlPolicy, UnsafeUrlError, parseCollectorJob } from '../src/index.js';

interface MockServer {
  baseUrl: string;
  server: Server;
  requests: Map<string, number>;
  maxArticleInflight: number;
  close: () => Promise<void>;
}

const sharedPng = Buffer.from('shared-image-content');
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
const webp = Buffer.from('RIFFwebp');

function send(res: ServerResponse, status: number, body: Buffer | string, contentType: string, contentLength = true): void {
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body);
  res.statusCode = status;
  res.setHeader('content-type', contentType);
  if (contentLength) {
    res.setHeader('content-length', bytes.length);
  }
  res.end(bytes);
}

function articleHtml(title: string, body: string, imageUrls: string[] = [], date = '2026-12-05'): string {
  return `<html><body><h1 class="title">${title}</h1><div class="content">${body}</div><time class="date">${date}</time>${imageUrls.map((url) => `<img class="photo" src="${url}">`).join('')}</body></html>`;
}

async function startMockServer(): Promise<MockServer> {
  const requests = new Map<string, number>();
  let articleInflight = 0;
  let maxArticleInflight = 0;
  let server!: Server;

  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const path = new URL(req.url ?? '/', `http://${req.headers.host}`).pathname;
    requests.set(path, (requests.get(path) ?? 0) + 1);
    const count = requests.get(path) ?? 1;

    if (path === '/site-a/list') {
      const page = new URL(req.url ?? '/', `http://${req.headers.host}`).searchParams.get('page');
      if (page === '2') {
        send(res, 200, '<a class="a-link" href="./a3">第三篇 &amp; 中文</a>', 'text/html; charset=utf-8');
      } else {
        send(res, 200, '<a class="a-link" href="/site-a/a1">第一篇</a><a class="a-link" href="/site-a/a2">第二篇</a><a class="next" href="/site-a/list?page=2">下一页</a>', 'text/html; charset=utf-8');
      }
      return;
    }
    if (path === '/site-a/a1') {
      send(res, 200, articleHtml('A &amp; 中文标题', '正文一 <p>段落二</p>', ['/images/shared.png']), 'text/html; charset=utf-8');
      return;
    }
    if (path === '/site-a/a2') {
      send(res, 200, articleHtml('A2', '第二篇正文', ['/images/shared.png']), 'text/html; charset=utf-8');
      return;
    }
    if (path === '/site-a/a3') {
      send(res, 200, articleHtml('A3', '第三篇正文'), 'text/html; charset=utf-8');
      return;
    }

    if (path === '/limit/list') {
      const links = Array.from({ length: 10 }, (_, index) => `<a class="a-link" href="/limit/article-${index + 1}">限制测试${index + 1}</a>`).join('');
      send(res, 200, links, 'text/html; charset=utf-8');
      return;
    }
    if (/^\/limit\/article-\d+$/.test(path)) {
      const number = path.slice('/limit/article-'.length);
      send(res, 200, articleHtml(`限制测试${number}`, `限制测试正文${number}`), 'text/html; charset=utf-8');
      return;
    }

    if (path === '/site-b/list') {
      send(res, 200, '<div class="card"><a data-detail="/site-b/b1">B1</a></div><div class="card"><a data-detail="/site-b/b2">B2</a></div>', 'text/html; charset=utf-8');
      return;
    }
    if (path === '/site-b/b1') {
      send(res, 200, articleHtml('B1', 'B站正文', ['/images/shared-alt.png']), 'text/html; charset=utf-8');
      return;
    }
    if (path === '/site-b/b2') {
      if (count === 1) {
        send(res, 503, 'temporary failure', 'text/plain');
      } else {
        send(res, 200, articleHtml('B2', 'B站第二篇'), 'text/html; charset=utf-8');
      }
      return;
    }

    if (path === '/formats/list') {
      send(res, 200, '<a class="detail" href="/formats/article">formats</a>', 'text/html');
      return;
    }
    if (path === '/formats/article') {
      send(res, 200, articleHtml('formats', 'formats body', ['/images/jpeg', '/images/png', '/images/webp', '/images/no-length']), 'text/html');
      return;
    }

    if (path === '/fail/list') {
      send(res, 200, '<a class="detail" href="/fail/bad">bad</a><a class="detail" href="/fail/good">good</a>', 'text/html');
      return;
    }
    if (path === '/fail/bad') {
      send(res, 503, 'always bad', 'text/plain');
      return;
    }
    if (path === '/fail/good') {
      send(res, 200, articleHtml('good', 'good body'), 'text/html');
      return;
    }

    if (path === '/malformed/list') {
      send(res, 200, '<a class="detail" href="/malformed/empty">empty</a><a class="detail" href="/malformed/good">good</a>', 'text/html');
      return;
    }
    if (path === '/malformed/empty') {
      send(res, 200, '<html><body><div class="advertisement">推广内容</div></body></html>', 'text/html');
      return;
    }
    if (path === '/malformed/good') {
      send(res, 200, articleHtml('valid', 'valid body'), 'text/html');
      return;
    }

    if (path === '/slow/list') {
      send(res, 200, '<a class="detail" href="/slow/one">one</a><a class="detail" href="/slow/two">two</a>', 'text/html');
      return;
    }
    if (path === '/slow/one' || path === '/slow/two') {
      articleInflight += 1;
      maxArticleInflight = Math.max(maxArticleInflight, articleInflight);
      await new Promise((resolve) => setTimeout(resolve, 35));
      articleInflight -= 1;
      send(res, 200, articleHtml(path.endsWith('one') ? 'one' : 'two', 'slow body'), 'text/html');
      return;
    }

    if (path === '/image-error/list') {
      send(res, 200, '<a class="detail" href="/image-error/article">image</a>', 'text/html');
      return;
    }
    if (path === '/image-error/article') {
      send(res, 200, articleHtml('image error', 'body', ['/images/oversized']), 'text/html');
      return;
    }
    if (path === '/non-image/list') {
      send(res, 200, '<a class="detail" href="/non-image/article">non-image</a>', 'text/html');
      return;
    }
    if (path === '/non-image/article') {
      send(res, 200, articleHtml('non-image', 'body', ['/images/non-image']), 'text/html');
      return;
    }
    if (path === '/timeout-image/list') {
      send(res, 200, '<a class="detail" href="/timeout-image/article">timeout</a>', 'text/html');
      return;
    }
    if (path === '/timeout-image/article') {
      send(res, 200, articleHtml('timeout', 'body', ['/images/slow']), 'text/html');
      return;
    }
    if (path === '/bad-length/list') {
      send(res, 200, '<a class="detail" href="/bad-length/article">bad length</a>', 'text/html');
      return;
    }
    if (path === '/bad-length/article') {
      send(res, 200, articleHtml('bad length', 'body', ['/images/bad-length']), 'text/html');
      return;
    }
    if (path === '/broken-image/list') {
      send(res, 200, '<a class="detail" href="/broken-image/article">broken</a>', 'text/html');
      return;
    }
    if (path === '/broken-image/article') {
      send(res, 200, articleHtml('broken', 'body', ['/images/broken']), 'text/html');
      return;
    }
    if (path === '/retry-image/list') {
      send(res, 200, '<a class="detail" href="/retry-image/article">retry image</a>', 'text/html');
      return;
    }
    if (path === '/retry-image/article') {
      send(res, 200, articleHtml('retry image', 'body', ['/images/retry']), 'text/html');
      return;
    }

    if (path === '/redirect-image') {
      res.statusCode = 302;
      res.setHeader('location', '/images/shared.png');
      res.end();
      return;
    }
    if (path === '/bad-redirect') {
      res.statusCode = 302;
      res.setHeader('location', 'http://169.254.169.254/latest/meta-data');
      res.end();
      return;
    }

    if (path === '/images/shared.png' || path === '/images/shared-alt.png') {
      send(res, 200, sharedPng, 'image/png');
      return;
    }
    if (path === '/images/jpeg') {
      send(res, 200, jpeg, 'image/jpeg');
      return;
    }
    if (path === '/images/png') {
      send(res, 200, sharedPng, 'image/png');
      return;
    }
    if (path === '/images/webp') {
      send(res, 200, webp, 'image/webp');
      return;
    }
    if (path === '/images/no-length') {
      send(res, 200, Buffer.from('no-length'), 'image/png', false);
      return;
    }
    if (path === '/images/oversized') {
      res.statusCode = 200;
      res.setHeader('content-type', 'image/png');
      res.setHeader('content-length', 10 * 1024 * 1024 + 1);
      res.end(Buffer.from('small body despite oversized declaration'));
      return;
    }
    if (path === '/images/retry') {
      if (count === 1) {
        send(res, 503, 'retry', 'text/plain');
      } else {
        send(res, 200, sharedPng, 'image/png');
      }
      return;
    }
    if (path === '/images/non-image') {
      send(res, 200, 'not image', 'text/plain');
      return;
    }
    if (path === '/images/bad-length') {
      res.statusCode = 200;
      res.setHeader('content-type', 'image/png');
      res.setHeader('content-length', 100);
      res.end(Buffer.from('short body'));
      return;
    }
    if (path === '/images/broken') {
      res.statusCode = 200;
      res.setHeader('content-type', 'image/png');
      res.write('partial');
      setTimeout(() => res.destroy(), 5);
      return;
    }
    if (path === '/images/slow') {
      await new Promise((resolve) => setTimeout(resolve, 250));
      send(res, 200, sharedPng, 'image/png');
      return;
    }

    send(res, 404, 'not found', 'text/plain');
  };

  server = createServer((req, res) => {
    void handler(req, res).catch(() => {
      if (!res.headersSent) {
        send(res, 500, 'mock handler error', 'text/plain');
      } else {
        res.destroy();
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return {
    baseUrl,
    server,
    requests,
    get maxArticleInflight() { return maxArticleInflight; },
    close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

function testPolicy(): UrlPolicy {
  return new UrlPolicy({
    allowLoopbackForTests: true,
    allowedHosts: ['127.0.0.1'],
  });
}

function task(baseUrl: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    taskId: 'task-a',
    sourceId: 'site-a',
    columnId: 'column-a',
    listUrl: `${baseUrl}/site-a/list`,
    parsingRules: {
      articleLinkSelector: 'a.a-link',
      titleSelector: 'h1.title',
      bodySelector: '.content',
      dateSelector: '.date',
      imageSelector: 'img.photo',
      nextPageSelector: 'a.next',
    },
    concurrencyLimit: 2,
    timeBudgetSeconds: 10,
    requestTimeoutMs: 500,
    maxRetries: 1,
    retryBaseDelayMs: 5,
    ...overrides,
  };
}

test('parses structured multi-site jobs and rejects incomplete task data', () => {
  const job = parseCollectorJob({ tasks: [task('http://example.com'), { ...task('http://example.com'), taskId: 'b', sourceId: 'site-b', columnId: 'column-b' }] });
  assert.equal(job.tasks.length, 2);
  assert.throws(() => parseCollectorJob({ tasks: [{ taskId: 'missing' }] }), /sourceId/);
});

test('collects multiple sites and columns with independent selectors, relative URLs and images', async () => {
  const mock = await startMockServer();
  try {
    const store = new InMemoryCollectorStore();
    const collector = new Collector({ urlPolicy: testPolicy(), store });
    const result = await collector.run({
      taskConcurrencyLimit: 2,
      tasks: [
        parseCollectorJob({ tasks: [task(`${mock.baseUrl}`)] }).tasks[0],
        parseCollectorJob({ tasks: [task(`${mock.baseUrl}`, {
          taskId: 'task-b', sourceId: 'site-b', columnId: 'column-b', listUrl: `${mock.baseUrl}/site-b/list`,
          parsingRules: { articleLinkSelector: 'a[data-detail]', articleLinkAttribute: 'data-detail', titleSelector: 'h1.title', bodySelector: '.content', imageSelector: 'img.photo',
          },
        })] }).tasks[0],
      ],
    });
    assert.equal(result.status, 'completed');
    assert.equal(result.statistics.articleCount, 5);
    assert.equal(result.statistics.imageCount, 2);
    assert.ok(result.statistics.reusedImageCount >= 1);
    assert.equal(result.statistics.failedCount, 0);
    assert.equal(result.results[0].articles[0].title, 'A & 中文标题');
    assert.match(result.results[0].articles[0].body, /正文一/);
    assert.equal(result.results[0].articles[0].images[0].sha256, createHash('sha256').update(sharedPng).digest('hex'));
    assert.equal(result.results[0].articles[0].images[0].storageStatus, 'local-only');
    assert.equal(result.results[0].articles[0].images[0].r2ObjectKey, undefined);
    assert.match(result.results[0].articles[0].ingestIdempotencyKey, /^[a-f0-9]{64}$/);
  } finally {
    await mock.close();
  }
});

test('hydrates a detail script shell before parsing its static article body', async () => {
  const articleFragment = '<h1 class="title">350期挂牌解析</h1><div class="content">350期有效挂牌资料 特码 12</div>';
  const encoded = Buffer.from(articleFragment, 'utf8').toString('base64');
  let payloadRequests = 0;
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', `http://${req.headers.host}`).pathname;
    if (path === '/site-a/list') {
      send(res, 200, '<a class="a-link" href="/site-a/detail">350期挂牌解析</a><a class="a-link" href="/site-a/detail-2">350期挂牌解析二</a>', 'text/html');
      return;
    }
    if (path === '/site-a/detail' || path === '/site-a/detail-2') {
      send(res, 200, '<script src="/site-a/article-payload.js"></script>', 'text/html');
      return;
    }
    if (path === '/site-a/article-payload.js') {
      payloadRequests += 1;
      send(res, 200, `document.writeln(utf8to16(strdecode("${encoded}")));`, 'application/javascript');
      return;
    }
    send(res, 404, 'not found', 'text/plain');
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const parsedTask = parseCollectorJob({ tasks: [task(baseUrl, {
      currentIssue: 350,
      requireCurrentIssue: true,
      parsingRules: {
        articleLinkSelector: 'a.a-link',
        titleSelector: 'h1.title',
        bodySelector: '.content',
        contentPolicy: 'current-lottery',
      },
    })] }).tasks[0];
    const result = await new Collector({ urlPolicy: testPolicy(), store: new InMemoryCollectorStore() }).run({ tasks: [parsedTask] });
    assert.equal(result.status, 'completed');
    assert.equal(result.results[0].articles.length, 2);
    assert.equal(result.results[0].articles[0].title, '350期挂牌解析');
    assert.deepEqual(result.statistics.detectedIssueCounts, { '350': 2 });
    assert.equal(payloadRequests, 1);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('honors a task articleLimit without scheduling the remaining listing links', async () => {
  const mock = await startMockServer();
  try {
    const collector = new Collector({ urlPolicy: testPolicy(), store: new InMemoryCollectorStore() });
    const limitedTask = parseCollectorJob({ tasks: [task(`${mock.baseUrl}`, { articleLimit: 1 })] }).tasks[0];
    const result = await collector.run({ tasks: [limitedTask] });
    assert.equal(result.status, 'completed');
    assert.equal(result.statistics.articleCount, 1);
    assert.equal(result.results[0].articles.length, 1);
    assert.equal(result.statistics.skippedArticleCount, 0);
    assert.equal(mock.requests.get('/site-a/a1') ?? 0, 1);
    assert.equal(mock.requests.get('/site-a/a2') ?? 0, 0);
  } finally {
    await mock.close();
  }
});

test('D74 regression: ten valid candidates with articleLimit one submit only one article', async () => {
  const mock = await startMockServer();
  try {
    const collector = new Collector({ urlPolicy: testPolicy(), store: new InMemoryCollectorStore() });
    const limitedTask = parseCollectorJob({ tasks: [task(`${mock.baseUrl}`, {
      listUrl: `${mock.baseUrl}/limit/list`,
      articleLimit: 1,
      parsingRules: { articleLinkSelector: 'a.a-link', titleSelector: 'h1.title', bodySelector: '.content' },
    })] }).tasks[0];
    const result = await collector.run({ taskConcurrencyLimit: 4, tasks: [limitedTask] });
    assert.equal(result.status, 'completed');
    assert.equal(result.statistics.articleCount, 1);
    assert.equal(result.statistics.imageCount, 0);
    assert.equal(result.results[0].articles.length, 1);
    assert.equal(mock.requests.get('/limit/article-1') ?? 0, 1);
    for (let index = 2; index <= 10; index += 1) assert.equal(mock.requests.get(`/limit/article-${index}`) ?? 0, 0);
    assert.doesNotThrow(() => assertArticleLimit(limitedTask.taskId, limitedTask.articleLimit, result.results[0].articles));
    assert.throws(() => assertArticleLimit(limitedTask.taskId, 1, new Array(10).fill({})), /ARTICLE_LIMIT_EXCEEDED/);
  } finally {
    await mock.close();
  }
});

test('enforces the articleLimit matrix independently of maxTasks', async () => {
  const mock = await startMockServer();
  try {
    for (const limit of [1, 2, 5, 10]) {
      const collector = new Collector({ urlPolicy: testPolicy(), store: new InMemoryCollectorStore() });
      const limitedTask = parseCollectorJob({ tasks: [task(`${mock.baseUrl}`, {
        taskId: `limit-${limit}`,
        listUrl: `${mock.baseUrl}/limit/list`,
        articleLimit: limit,
        parsingRules: { articleLinkSelector: 'a.a-link', titleSelector: 'h1.title', bodySelector: '.content', maxPages: 3 },
      })] }).tasks[0];
      const result = await collector.run({ taskConcurrencyLimit: 1, tasks: [limitedTask] });
      assert.equal(result.status, 'completed');
      assert.equal(result.statistics.articleCount, limit);
      assert.equal(result.results[0].articles.length, limit);
      assert.equal(result.statistics.skippedArticleCount, 0);
    }
  } finally {
    await mock.close();
  }
});

test('Auto mode discovers current candidates and resumes at a safety boundary', async () => {
  const mock = await startMockServer();
  try {
    const collector = new Collector({ urlPolicy: testPolicy(), store: new InMemoryCollectorStore() });
    const autoTask = parseCollectorJob({ tasks: [task(`${mock.baseUrl}`, {
      articleLimitMode: 'auto', imageLimitMode: 'auto', maxPages: 3, maxArticles: 2, maxRequests: 30, maxImages: 10,
    })] }).tasks[0];
    const first = await collector.run({ tasks: [autoTask] });
    assert.equal(first.status, 'partial');
    assert.equal(first.results[0].articles.length, 2);
    assert.equal(first.results[0].resumeState?.reason, 'page-limit');

    const continuation = parseCollectorJob({ tasks: [task(`${mock.baseUrl}`, {
      taskId: 'auto-continuation', articleLimitMode: 'auto', imageLimitMode: 'auto', maxPages: 3, maxArticles: 100, maxRequests: 30, maxImages: 10,
      incrementalCursor: first.results[0].incrementalCursor, knownArticles: first.results[0].articles,
    })] }).tasks[0];
    const second = await collector.run({ tasks: [continuation] });
    assert.equal(second.status, 'completed');
    assert.equal(second.results[0].articles.length, 1);
    assert.equal(second.results[0].articles[0].title, 'A3');
  } finally {
    await mock.close();
  }
});

test('incremental rerun skips processed articles and does not redownload images', async () => {
  const mock = await startMockServer();
  try {
    const store = new InMemoryCollectorStore();
    const collector = new Collector({ urlPolicy: testPolicy(), store });
    const firstTask = parseCollectorJob({ tasks: [task(`${mock.baseUrl}`)] }).tasks[0];
    const first = await collector.run({ tasks: [firstTask] });
    const before = mock.requests.get('/images/shared.png') ?? 0;
    const second = await collector.run({ tasks: [firstTask] });
    assert.equal(first.status, 'completed');
    assert.equal(second.status, 'completed');
    assert.equal(second.statistics.articleCount, 0);
    assert.equal(second.statistics.skippedArticleCount, 3);
    assert.equal(second.statistics.imageCount, 0);
    assert.equal(mock.requests.get('/images/shared.png') ?? 0, before);
  } finally {
    await mock.close();
  }
});

test('persists incremental article and image state in the optional local JSON store', async () => {
  const mock = await startMockServer();
  const stateDir = await mkdtemp(join(tmpdir(), 'lottery-collector-state-'));
  try {
    const statePath = join(stateDir, 'state.collector-state.json');
    const firstStore = await JsonFileCollectorStore.open(statePath);
    const first = await new Collector({ urlPolicy: testPolicy(), store: firstStore }).run({ tasks: [parseCollectorJob({ tasks: [task(`${mock.baseUrl}`)] }).tasks[0]] });
    const before = mock.requests.get('/images/shared.png') ?? 0;
    const secondStore = await JsonFileCollectorStore.open(statePath);
    const second = await new Collector({ urlPolicy: testPolicy(), store: secondStore }).run({ tasks: [parseCollectorJob({ tasks: [task(`${mock.baseUrl}`)] }).tasks[0]] });
    assert.equal(first.status, 'completed');
    assert.equal(second.statistics.articleCount, 0);
    assert.equal(second.statistics.skippedArticleCount, 3);
    assert.equal(mock.requests.get('/images/shared.png') ?? 0, before);
  } finally {
    await mock.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('resumes at the next pagination page without losing or duplicating articles', async () => {
  const mock = await startMockServer();
  try {
    const store = new InMemoryCollectorStore();
    const collector = new Collector({ urlPolicy: testPolicy(), store });
    const firstTask = parseCollectorJob({ tasks: [task(`${mock.baseUrl}`, {
      taskId: 'page-budget',
      timeBudgetSeconds: 10,
      parsingRules: {
        articleLinkSelector: 'a.a-link', titleSelector: 'h1.title', bodySelector: '.content',
        imageSelector: 'img.photo', nextPageSelector: 'a.next', maxPages: 1,
      },
    })] }).tasks[0];
    const first = await collector.run({ tasks: [firstTask] });
    assert.equal(first.status, 'partial');
    assert.equal(first.results[0].articles.length, 2);
    assert.equal(first.results[0].resumeState?.reason, 'page-limit');
    assert.equal(first.results[0].resumeState?.articleIndex, 0);
    assert.match(first.results[0].resumeState?.pageUrl ?? '', /page=2/);

    const continuationTask = parseCollectorJob({ tasks: [task(`${mock.baseUrl}`, {
      taskId: 'page-continuation',
      incrementalCursor: JSON.stringify(first.results[0].resumeState),
      parsingRules: {
        articleLinkSelector: 'a.a-link', titleSelector: 'h1.title', bodySelector: '.content',
        imageSelector: 'img.photo', nextPageSelector: 'a.next', maxPages: 1,
      },
    })] }).tasks[0];
    const second = await collector.run({ tasks: [continuationTask] });
    assert.equal(second.status, 'completed');
    assert.equal(second.results[0].articles.length, 1);
    assert.equal(second.results[0].articles[0].title, 'A3');
    assert.equal(second.statistics.skippedArticleCount, 0);
  } finally {
    await mock.close();
  }
});

test('retries temporary HTTP failures and isolates a failed article', async () => {
  const mock = await startMockServer();
  try {
    const collector = new Collector({ urlPolicy: testPolicy() });
    const retryTask = parseCollectorJob({ tasks: [task(`${mock.baseUrl}`, {
      listUrl: `${mock.baseUrl}/site-b/list`, sourceId: 'site-b', columnId: 'retry', taskId: 'retry-task',
      parsingRules: { articleLinkSelector: 'a[data-detail]', articleLinkAttribute: 'data-detail', titleSelector: 'h1.title', bodySelector: '.content' },
    })] }).tasks[0];
    const retryResult = await collector.run({ tasks: [retryTask] });
    assert.equal(retryResult.status, 'completed');
    assert.equal(retryResult.statistics.retryCount, 1);

    const failureTask = parseCollectorJob({ tasks: [task(`${mock.baseUrl}`, {
      listUrl: `${mock.baseUrl}/fail/list`, taskId: 'failure-task',
      parsingRules: { articleLinkSelector: 'a.detail', titleSelector: 'h1.title', bodySelector: '.content' },
    })] }).tasks[0];
    const failureResult = await collector.run({ tasks: [failureTask] });
    assert.equal(failureResult.status, 'partial');
    assert.equal(failureResult.statistics.articleCount, 1);
    assert.equal(failureResult.failures[0].stage, 'article');
    assert.equal(failureResult.results[0].incrementalCursor, JSON.stringify({ pageUrl: `${mock.baseUrl}/fail/list`, articleIndex: 0 }));
    assert.equal(failureResult.results[0].resumeState?.schemaVersion, 1);
    assert.equal(failureResult.results[0].resumeState?.reason, 'article-failure');
    assert.equal(failureResult.results[0].resumeState?.attempt, 0);
  } finally {
    await mock.close();
  }
});

test('classifies detail pages without title or body as filtered content and continues scanning', async () => {
  const mock = await startMockServer();
  try {
    const collector = new Collector({ urlPolicy: testPolicy() });
    const malformedTask = parseCollectorJob({ tasks: [task(`${mock.baseUrl}`, {
      listUrl: `${mock.baseUrl}/malformed/list`, taskId: 'malformed-content',
      parsingRules: { articleLinkSelector: 'a.detail', titleSelector: 'h1.title', bodySelector: '.content' },
    })] }).tasks[0];
    const result = await collector.run({ tasks: [malformedTask] });
    assert.equal(result.status, 'completed');
    assert.equal(result.statistics.articleCount, 1);
    assert.equal(result.statistics.skippedArticleCount, 1);
    assert.equal(result.statistics.failedCount, 0);
    assert.equal(result.statistics.contentFilterCount, 1);
    assert.equal(result.statistics.noSubstantiveCount, 1);
    assert.equal(result.failures.length, 0);
  } finally {
    await mock.close();
  }
});

test('enforces article concurrency and resumes from a time-budget cursor', async () => {
  const mock = await startMockServer();
  try {
    const collector = new Collector({ urlPolicy: testPolicy() });
    const concurrentTask = parseCollectorJob({ tasks: [task(`${mock.baseUrl}`, {
      listUrl: `${mock.baseUrl}/slow/list`, taskId: 'concurrent', concurrencyLimit: 2,
      parsingRules: { articleLinkSelector: 'a.detail', titleSelector: 'h1.title', bodySelector: '.content' },
    })] }).tasks[0];
    const concurrent = await collector.run({ tasks: [concurrentTask] });
    assert.equal(concurrent.status, 'completed');
    assert.ok(mock.maxArticleInflight <= 2);
    assert.ok(mock.maxArticleInflight >= 2);

    const budgetCollector = new Collector({ urlPolicy: testPolicy() });
    const budgetTask = parseCollectorJob({ tasks: [task(`${mock.baseUrl}`, {
      listUrl: `${mock.baseUrl}/slow/list`, taskId: 'budget', concurrencyLimit: 1, timeBudgetSeconds: 0.04,
      parsingRules: { articleLinkSelector: 'a.detail', titleSelector: 'h1.title', bodySelector: '.content' },
    })] }).tasks[0];
    const budget = await budgetCollector.run({ tasks: [budgetTask] });
    assert.equal(budget.status, 'partial');
    assert.ok(budget.results[0].incrementalCursor);
    assert.match(budget.results[0].incrementalCursor ?? '', /articleIndex/);
    assert.equal(budget.results[0].resumeState?.reason, 'time-budget');
  } finally {
    await mock.close();
  }
});

test('records a request safety limit separately from the time budget', async () => {
  const mock = await startMockServer();
  try {
    const collector = new Collector({ urlPolicy: testPolicy() });
    const requestLimitedTask = parseCollectorJob({ tasks: [task(`${mock.baseUrl}`, {
      listUrl: `${mock.baseUrl}/limit/list`, taskId: 'request-limit', concurrencyLimit: 1,
      articleLimitMode: 'auto', imageLimitMode: 'auto', maxRequests: 2, maxArticles: 100, maxImages: 100,
      parsingRules: { articleLinkSelector: 'a.a-link', titleSelector: 'h1.title', bodySelector: '.content' },
    })] }).tasks[0];
    const result = await collector.run({ tasks: [requestLimitedTask] });
    assert.equal(result.status, 'partial');
    assert.equal(result.statistics.requestCount, 2);
    assert.equal(result.results[0].articles.length, 1);
    assert.equal(result.results[0].resumeState?.reason, 'max-requests');
  } finally {
    await mock.close();
  }
});

test('downloads JPEG, PNG, WebP and unknown-length images with SHA-256 integrity', async () => {
  const mock = await startMockServer();
  try {
    const collector = new Collector({ urlPolicy: testPolicy() });
    const formats = parseCollectorJob({ tasks: [task(`${mock.baseUrl}`, {
      listUrl: `${mock.baseUrl}/formats/list`, taskId: 'formats',
      parsingRules: { articleLinkSelector: 'a.detail', titleSelector: 'h1.title', bodySelector: '.content', imageSelector: 'img.photo' },
    })] }).tasks[0];
    const result = await collector.run({ tasks: [formats] });
    assert.equal(result.status, 'completed');
    assert.equal(result.results[0].articles[0].images.length, 4);
    assert.deepEqual(result.results[0].articles[0].images.map((image) => image.contentType), ['image/jpeg', 'image/png', 'image/webp', 'image/png']);
    assert.equal(result.statistics.downloadBytes, jpeg.length + sharedPng.length + webp.length + Buffer.byteLength('no-length'));
  } finally {
    await mock.close();
  }
});

test('enforces imageLimit independently from articleLimit', async () => {
  const mock = await startMockServer();
  try {
    const collector = new Collector({ urlPolicy: testPolicy() });
    const limitedImages = parseCollectorJob({ tasks: [task(`${mock.baseUrl}`, {
      listUrl: `${mock.baseUrl}/formats/list`,
      taskId: 'image-limit',
      articleLimit: 1,
      imageLimit: 1,
      parsingRules: { articleLinkSelector: 'a.detail', titleSelector: 'h1.title', bodySelector: '.content', imageSelector: 'img.photo' },
    })] }).tasks[0];
    const result = await collector.run({ tasks: [limitedImages] });
    assert.equal(result.status, 'completed');
    assert.equal(result.statistics.articleCount, 1);
    assert.equal(result.statistics.imageCount, 1);
    assert.equal(result.results[0].articles[0].images.length, 1);
  } finally {
    await mock.close();
  }
});

test('rejects oversized and non-image responses before publishing the article', async () => {
  const mock = await startMockServer();
  try {
    const collector = new Collector({ urlPolicy: testPolicy() });
    const oversized = parseCollectorJob({ tasks: [task(`${mock.baseUrl}`, {
      listUrl: `${mock.baseUrl}/image-error/list`, taskId: 'oversized',
      parsingRules: { articleLinkSelector: 'a.detail', titleSelector: 'h1.title', bodySelector: '.content', imageSelector: 'img.photo' },
    })] }).tasks[0];
    const result = await collector.run({ tasks: [oversized] });
    assert.equal(result.status, 'partial');
    assert.equal(result.statistics.articleCount, 0);
    assert.equal(result.failures[0].stage, 'image');
    assert.equal((collector as unknown as { store: InMemoryCollectorStore }).store.snapshot().articles.length, 0);
  } finally {
    await mock.close();
  }
});

test('handles invalid MIME, inaccurate length, timeout, interrupted body and image retry', async () => {
  const mock = await startMockServer();
  try {
    const makeTask = (path: string, taskId: string, requestTimeoutMs = 500, maxRetries = 1, extra: Record<string, unknown> = {}) => parseCollectorJob({ tasks: [task(`${mock.baseUrl}`, {
      listUrl: `${mock.baseUrl}${path}`,
      taskId,
      requestTimeoutMs,
      maxRetries,
      parsingRules: { articleLinkSelector: 'a.detail', titleSelector: 'h1.title', bodySelector: '.content', imageSelector: 'img.photo' },
      ...extra,
    })] }).tasks[0];

    for (const [path, taskId] of [['/non-image/list', 'non-image'], ['/bad-length/list', 'bad-length'], ['/broken-image/list', 'broken-image']] as const) {
      const result = await new Collector({ urlPolicy: testPolicy() }).run({ tasks: [makeTask(path, taskId)] });
      assert.equal(result.status, 'partial');
      assert.equal(result.results[0].failures[0].stage, 'image');
      assert.equal(result.results[0].articles.length, 0);
    }

    const timeout = await new Collector({ urlPolicy: testPolicy() }).run({ tasks: [makeTask('/timeout-image/list', 'timeout-image', 100)] });
    assert.equal(timeout.status, 'partial');
    assert.equal(timeout.results[0].failures[0].stage, 'image');

    const budgetStarted = performance.now();
    const budget = await new Collector({ urlPolicy: testPolicy() }).run({ tasks: [makeTask('/timeout-image/list', 'budget-cancel', 500, 0, { timeBudgetSeconds: 0.1 })] });
    const budgetElapsed = performance.now() - budgetStarted;
    assert.equal(budget.status, 'partial');
    assert.equal(budget.results[0].articles.length, 0);
    assert.ok(budget.results[0].incrementalCursor);
    assert.ok(budgetElapsed < 220, `budget cancellation took ${budgetElapsed.toFixed(1)}ms`);

    const retried = await new Collector({ urlPolicy: testPolicy() }).run({ tasks: [makeTask('/retry-image/list', 'retry-image')] });
    assert.equal(retried.status, 'completed');
    assert.equal(retried.statistics.retryCount, 1);
  } finally {
    await mock.close();
  }
});

test('blocks loopback and metadata targets, and revalidates redirect destinations', async () => {
  const strict = new UrlPolicy();
  for (const blocked of [
    'http://127.0.0.1:80',
    'http://10.0.0.1',
    'http://172.16.0.1',
    'http://192.168.0.1',
    'http://169.254.169.254/latest/meta-data',
    'http://[::1]',
    'http://[fe80::1]',
    'http://[fd00::1]',
    'http://[ff02::1]',
    'http://[::ffff:127.0.0.1]',
    'http://[2001:db8::1]',
    'http://metadata.google.internal',
  ]) {
    await assert.rejects(strict.validate(blocked), UnsafeUrlError);
  }
  await assert.rejects(new UrlPolicy({ lookupHost: async () => ['10.0.0.9'] }).validate('https://public.example'), UnsafeUrlError);

  let requestInit: RequestInit | undefined;
  let lookupCount = 0;
  const pinnedPolicy = new UrlPolicy({ lookupHost: async () => { lookupCount += 1; return ['93.184.216.34']; } });
  const fakeClient = new HttpClient({
    urlPolicy: pinnedPolicy,
    fetchImpl: async (_input, init) => {
      requestInit = init;
      return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } });
    },
  });
  const managed = await fakeClient.request('https://public.example/resource');
  managed.release();
  await fakeClient.close();
  assert.equal(lookupCount, 1);
  assert.ok((requestInit as RequestInit & { dispatcher?: unknown }).dispatcher, 'request must use a pinned dispatcher');

  const mock = await startMockServer();
  try {
    const collector = new Collector({ urlPolicy: testPolicy() });
    const redirectTask = parseCollectorJob({ tasks: [task(`${mock.baseUrl}`, {
      listUrl: `${mock.baseUrl}/bad-redirect`, taskId: 'redirect',
    })] }).tasks[0];
    const result = await collector.run({ tasks: [redirectTask] });
    assert.equal(result.status, 'failed');
    assert.match(result.failures[0].message, /Metadata|internal|not allowed/i);
  } finally {
    await mock.close();
  }
});

test('keeps a failed task isolated from a successful task in the same job', async () => {
  const mock = await startMockServer();
  try {
    const collector = new Collector({ urlPolicy: testPolicy() });
    const failed = parseCollectorJob({ tasks: [task(`${mock.baseUrl}`, { listUrl: `${mock.baseUrl}/fail/list`, taskId: 'failed-task', parsingRules: { articleLinkSelector: 'a.detail', titleSelector: 'h1.title', bodySelector: '.content' } })] }).tasks[0];
    const successful = parseCollectorJob({ tasks: [task(`${mock.baseUrl}`, { taskId: 'successful-task' })] }).tasks[0];
    const result = await collector.run({ tasks: [failed, successful] });
    assert.equal(result.status, 'partial');
    assert.equal(result.statistics.completedTaskCount, 1);
    assert.ok(result.results.some((item) => item.taskId === 'successful-task' && item.status === 'completed'));
    assert.ok(result.results.some((item) => item.taskId === 'failed-task' && item.status === 'partial'));
  } finally {
    await mock.close();
  }
});

