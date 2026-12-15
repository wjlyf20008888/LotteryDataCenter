import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { Collector, InMemoryCollectorStore, UrlPolicy, parseCollectorJob } from '../src/index.js';

test('stops before the next page when the control-plane issue changes at a page boundary', async () => {
  const requested: string[] = [];
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', `http://${request.headers.host}`).pathname;
    requested.push(path);
    response.setHeader('content-type', 'text/html; charset=utf-8');
    if (path === '/list') return void response.end('<a class="detail" href="/article-346">346期</a><a class="next" href="/list-2">下一页</a>');
    if (path === '/list-2') return void response.end('<a class="detail" href="/article-346-2">346期第二页</a>');
    if (path === '/article-346') return void response.end('<h1 class="title">346期文章</h1><div class="content">正文</div>');
    if (path === '/article-346-2') return void response.end('<h1 class="title">346期第二页文章</h1><div class="content">正文</div>');
    response.statusCode = 404;
    response.end('not found');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  let issueChanged = false;
  const job = parseCollectorJob({ tasks: [{
    taskId: 'issue-boundary', sourceId: 's', columnId: 'c', listUrl: `http://127.0.0.1:${port}/list`, currentIssue: 346, requireCurrentIssue: true,
    parsingRules: { articleLinkSelector: 'a.detail', titleSelector: 'h1.title', bodySelector: '.content', nextPageSelector: 'a.next' },
  }] });
  try {
    const result = await new Collector({
      urlPolicy: new UrlPolicy({ allowLoopbackForTests: true, allowedHosts: ['127.0.0.1'] }),
      store: new InMemoryCollectorStore(),
      onPageBoundary: async ({ pageNumber }) => {
        if (pageNumber === 1) {
          issueChanged = true;
          throw new Error('current_issue_changed');
        }
      },
    }).run(job);
    assert.equal(issueChanged, true);
    assert.equal(result.status, 'failed');
    assert.equal(result.results[0].status, 'failed');
    assert.equal(result.results[0].articles.length, 1);
    assert.equal(requested.includes('/list-2'), false);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
