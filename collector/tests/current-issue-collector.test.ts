import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { Collector, InMemoryCollectorStore, UrlPolicy, parseCollectorJob } from '../src/index.js';

test('collector accepts current article but refuses historical and unknown images', async () => {
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', `http://${request.headers.host}`).pathname;
    response.setHeader('content-type', 'text/html; charset=utf-8');
    if (path === '/list') return void response.end('<a class="detail" href="/article">341期</a>');
    if (path === '/article') return void response.end('<h1 class="title">341期文章</h1><div class="content">341期正文<img class="photo" alt="298期" src="/old.png"></div>');
    response.statusCode = 404;
    response.end('not found');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  const job = parseCollectorJob({ tasks: [{ taskId: 'issue', sourceId: 's', columnId: 'c', listUrl: `http://127.0.0.1:${port}/list`, currentIssue: 341, requireCurrentIssue: true,
    parsingRules: { articleLinkSelector: 'a.detail', titleSelector: 'h1.title', bodySelector: '.content', imageSelector: 'img.photo' } }] });
  try {
    const result = await new Collector({ urlPolicy: new UrlPolicy({ allowLoopbackForTests: true, allowedHosts: ['127.0.0.1'] }), store: new InMemoryCollectorStore() }).run(job);
    assert.equal(result.status, 'completed');
    assert.equal(result.statistics.articleCount, 1);
    assert.equal(result.results[0].articles[0].images.length, 0);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test('historical 2027-001 accepts approved post-draw HTML without a date selector', async () => {
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', `http://${request.headers.host}`).pathname;
    response.setHeader('content-type', 'text/html; charset=utf-8');
    if (path === '/list') return void response.end('<a class="detail" href="/article">001期</a>');
    if (path === '/article') return void response.end('<h1 class="title">001期 澳门六合彩资料</h1><div class="content"> 001 archive item 123 </div>');
    response.statusCode = 404;
    response.end('not found');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  const job = parseCollectorJob({ tasks: [{ taskId: 'historical-001', sourceId: 's', columnId: 'c', archiveDate: '2027-01-01', listUrl: `http://127.0.0.1:${port}/list`, currentIssue: 1, requireCurrentIssue: false,
    historicalTarget: { issueYear: 2027, issueNo: 1 },
    parsingRules: { articleLinkSelector: 'a.detail', titleSelector: 'h1.title', bodySelector: '.content', contentPolicy: 'current-lottery' } }] });
  try {
    const result = await new Collector({ urlPolicy: new UrlPolicy({ allowLoopbackForTests: true, allowedHosts: ['127.0.0.1'] }), store: new InMemoryCollectorStore() }).run(job);
    assert.equal(result.status, 'completed');
    assert.equal(result.statistics.issueMismatchCount, 0);
    assert.equal(result.statistics.articleCount, 1);
    assert.equal(result.results[0].articles[0].issueNo, 1);
    assert.equal(result.results[0].articles[0].publishedAt, undefined);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
