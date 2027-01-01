import assert from 'node:assert/strict';
import test from 'node:test';
import { CommentSource, type CommentResponseDiagnostic } from '../src/comment-runner-source.js';
import { scanRunnerHeadComments } from '../src/comment-runner-scan.js';
import { JINNIU_BASE_URL } from '../src/parsing/jinniu-rules.js';

const listUrl = JINNIU_BASE_URL + 'pinglun.html';
const candidate = 'https://comment.example/';
const listBody = 'configUrls: decodeURIComponent(atob("'
  + Buffer.from(encodeURIComponent(candidate)).toString('base64') + '"))';

function response(body: string, contentType: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: {
      'content-type': contentType,
      'content-length': String(Buffer.byteLength(body, 'utf8')),
    },
  });
}

function sourceFor(
  record: Response | Error | Array<Response | Error>,
  diagnostics: CommentResponseDiagnostic[],
): CommentSource {
  let call = 0;
  const fakeHttp = {
    request: async (url: string) => {
      call += 1;
      if (call === 1) return { response: response(listBody, 'text/html; charset=utf-8'), finalUrl: url, release: () => undefined };
      const item = Array.isArray(record) ? record[Math.min(call - 2, record.length - 1)] : record;
      if (item instanceof Error) throw item;
      return { response: item, finalUrl: url, release: () => undefined };
    },
    close: async () => undefined,
  };
  return Object.assign(Object.create(CommentSource.prototype) as object, {
    http: fakeHttp,
    listUrl,
    currentIssue: 349,
    allowedHosts: [],
    deadline: Date.now() + 10000,
    onDiagnostic: (event: CommentResponseDiagnostic) => { diagnostics.push(event); },
  }) as unknown as CommentSource;
}

function validJsonp(): string {
  return 'codexCommentResponse(' + JSON.stringify({ page: 1, page_total: 1, data: [] }) + ');';
}

function pageJsonp(page: number, pageTotal: number, data: unknown[], sourceTotal?: number): string {
  return 'codexCommentResponse(' + JSON.stringify({ page, page_total: pageTotal, data,
    ...(sourceTotal === undefined ? {} : { total: sourceTotal }) }) + ');';
}

function comment(id: number): Record<string, unknown> {
  return { id, username: 'user', time: '1760000000', content: 'comment' };
}

function recentComment(id: number): Record<string, unknown> {
  return { id, username: 'user', time: '1799000000', content: 'comment' };
}

test('diagnoses a valid JSONP response without exposing source data', async () => {
  const diagnostics: CommentResponseDiagnostic[] = [];
  const source = sourceFor(response(validJsonp(), 'application/javascript; charset=utf-8'), diagnostics);
  const page = await source.readPage(1);

  assert.equal(page.comments.length, 0);
  assert.deepEqual(diagnostics.map((event) => [event.stage, event.outcome, event.format]), [
    ['source-list', 'success', 'unknown'],
    ['record', 'success', 'jsonp'],
  ]);
  const record = diagnostics[1];
  assert.equal(record.status, 200);
  assert.equal(record.contentType, 'application/javascript; charset=utf-8');
  assert.equal(record.declaredBytes, Buffer.byteLength(validJsonp(), 'utf8'));
  assert.equal(record.actualBytes, Buffer.byteLength(validJsonp(), 'utf8'));
  assert.equal(record.candidateIndex, 1);
  assert.equal(record.logicalPage, 1);
  assert.equal(record.requestPage, 1);
  assert.equal(JSON.stringify(diagnostics).includes(listUrl), false);
  assert.equal(JSON.stringify(diagnostics).includes('codexCommentResponse'), false);
});

test('classifies empty and HTML responses with safe parser diagnostics', async (t) => {
  for (const [name, body, expectedFormat, expectedCode] of [
    ['empty', '', 'empty', 'comment_response_empty'],
    ['HTML error page', '<html>rate limited</html>', 'html', 'invalid_comment_html'],
  ] as const) {
    await t.test(name, async () => {
      const diagnostics: CommentResponseDiagnostic[] = [];
      const source = sourceFor(response(body, 'text/html; charset=utf-8'), diagnostics);
      await assert.rejects(() => source.readPage(1));
      const record = diagnostics.find((event) => event.stage === 'record');
      assert.ok(record);
      assert.equal(record.outcome, 'failure');
      assert.equal(record.format, expectedFormat);
      assert.equal(record.failureCode, expectedCode);
      assert.equal(record.status, 200);
      assert.equal(record.actualBytes, Buffer.byteLength(body, 'utf8'));
      if (body) assert.equal(JSON.stringify(record).includes(body), false);
    });
  }
});

test('classifies truncated and tail-abnormal JSONP without recording the payload', async (t) => {
  for (const [name, body, expectedFormat] of [
    ['truncated', 'codexCommentResponse({"page":1,"page_total":1,"data":[', 'truncated'],
    ['tail-abnormal', validJsonp() + 'unexpected-tail', 'tail-abnormal'],
  ] as const) {
    await t.test(name, async () => {
      const diagnostics: CommentResponseDiagnostic[] = [];
      const source = sourceFor(response(body, 'application/javascript'), diagnostics);
      await assert.rejects(() => source.readPage(1));
      const record = diagnostics.find((event) => event.stage === 'record');
      assert.ok(record);
      assert.equal(record.outcome, 'failure');
      assert.equal(record.format, expectedFormat);
      assert.equal(record.failurePosition !== undefined, true);
      assert.equal(record.failurePosition! >= 0, true);
      assert.equal(record.actualBytes, Buffer.byteLength(body, 'utf8'));
      assert.equal(JSON.stringify(record).includes(body), false);
    });
  }
});

test('classifies network errors without leaking exception text or URL', async () => {
  const diagnostics: CommentResponseDiagnostic[] = [];
  const source = sourceFor(new Error('ECONNRESET https://secret.example/record.html?token=do-not-log'), diagnostics);
  await assert.rejects(() => source.readPage(1));
  const record = diagnostics.find((event) => event.stage === 'record');
  assert.ok(record);
  assert.equal(record.outcome, 'failure');
  assert.equal(record.format, 'network-error');
  assert.equal(record.failureCode, 'comment_source_network_error');
  assert.equal(JSON.stringify(record).includes('secret.example'), false);
  assert.equal(JSON.stringify(record).includes('do-not-log'), false);
  assert.equal(JSON.stringify(record).includes('ECONNRESET'), false);
});

test('retries one transient two-byte JSON placeholder without advancing the cursor', async () => {
  const diagnostics: CommentResponseDiagnostic[] = [];
  const source = sourceFor([
    response('[]', 'application/json'),
    response(validJsonp(), 'application/javascript; charset=utf-8'),
  ], diagnostics);
  const page = await source.readPage(1);
  assert.equal(page.comments.length, 0);
  const recordEvents = diagnostics.filter((event) => event.stage === 'record');
  assert.equal(recordEvents[0].outcome, 'failure');
  assert.equal(recordEvents[0].format, 'json');
  assert.equal(recordEvents[0].failureCode, 'invalid_comment_data');
  assert.equal(recordEvents[0].actualBytes, 2);
  assert.equal(recordEvents[1].outcome, 'success');
  assert.equal(recordEvents[1].retryAttempt, 1);
});

test('rejects a repeated raw empty array on a continuation without advancing the cursor', async () => {
  const diagnostics: CommentResponseDiagnostic[] = [];
  const source = sourceFor([
    response(pageJsonp(1, 2, [comment(10)]), 'application/javascript'),
    response('[]', 'application/json'),
    response('[]', 'application/json'),
    response(pageJsonp(2, 2, [comment(9)]), 'application/javascript'),
  ], diagnostics);
  await assert.rejects(() => source.readPage(2, '10', 0), (error: unknown) =>
    error instanceof Error && error.message === 'comment_cursor_source_empty');
  const recordEvents = diagnostics.filter((event) => event.stage === 'record');
  assert.equal(recordEvents.filter((event) => event.outcome === 'failure').length, 2);
  const failedEvents = recordEvents.filter((event) => event.outcome === 'failure');
  assert.equal(failedEvents.at(-1)?.failureCode, 'comment_cursor_source_empty');
  assert.equal(failedEvents.at(-1)?.retryAttempt, 1);
});

test('classifies a charset-tagged repeated empty placeholder before parser errors', async () => {
  const diagnostics: CommentResponseDiagnostic[] = [];
  const source = sourceFor([
    response(pageJsonp(1, 2, [comment(10)]), 'application/javascript'),
    response('[]', 'application/json; charset=utf-8'),
    response('[]', 'application/json; charset=utf-8'),
    response(pageJsonp(2, 2, []), 'application/javascript'),
  ], diagnostics);
  const result = await source.readPage(2, '10', 0);
  assert.deepEqual(result.comments, []);
  const failures = diagnostics.filter((event) => event.stage === 'record' && event.outcome === 'failure');
  assert.equal(failures.at(-1)?.failureCode, 'comment_cursor_source_empty');
  assert.equal(failures.at(-1)?.retryAttempt, 1);
});

test('recovers the exact logical page 614/request page 2 tiny JSON placeholder', async () => {
  const diagnostics: CommentResponseDiagnostic[] = [];
  const source = sourceFor([
    response(pageJsonp(1, 700, [recentComment(10)]), 'application/javascript'),
    response('\u0000\u0000', 'application/json; charset=utf-8'),
    response('\u0000\u0000', 'application/json; charset=utf-8'),
    response(pageJsonp(614, 613, [], 21000), 'application/javascript'),
  ], diagnostics);
  const result = await source.readPage(614, '10', 0);
  assert.deepEqual(result.comments, []);
  const failures = diagnostics.filter((event) => event.stage === 'record' && event.outcome === 'failure');
  assert.equal(failures.at(-1)?.logicalPage, 614);
  assert.equal(failures.at(-1)?.requestPage, 2);
  assert.equal(failures.at(-1)?.failureCode, 'comment_cursor_source_empty');
});

test('scan runner recovers a stale 614 cursor through CommentSource and deduplicates the replayed head', async () => {
  const diagnostics: CommentResponseDiagnostic[] = [];
  const fixedNow = Date.parse('2027-01-02T00:00:00.000Z');
  const source = sourceFor([
    response(pageJsonp(1, 700, [recentComment(10)]), 'application/javascript'),
    response('\u0000\u0000', 'application/json; charset=utf-8'),
    response('\u0000\u0000', 'application/json; charset=utf-8'),
    response(pageJsonp(614, 700, [comment(99)], 21000), 'application/javascript'),
    response(pageJsonp(1, 1, [recentComment(11), recentComment(10), recentComment(10)]), 'application/javascript'),
  ], diagnostics);
  const result = await scanRunnerHeadComments({
    cursor: {
      schemaVersion: 1, runnerVersion: 1, pageUrl: listUrl, lastCommentKey: 'native:10',
      scan: { page: 614, lastId: 'stale', offset: 9, anchorKey: 'native:10', restartCount: 1,
        retentionCutoff: '2026-12-26T16:00:00.000Z' },
    },
    listUrl, maxPages: 3, maxComments: 50, deadline: fixedNow + 10000,
    legacyRetentionCutoff: '2026-12-26T16:00:00.000Z',
    lookupKnown: async (keys) => new Map(keys.filter((key) => key === 'native:10')
      .map((key) => [key, { contentHash: 'known', likeCount: null, imageUrls: [] }])),
    readPage: (page, lastId, lastTop) => source.readPage(page, lastId, lastTop),
    now: () => fixedNow,
  });
  assert.deepEqual(result.comments.map((item) => item.sourceCommentId), ['11', '10']);
  assert.equal(result.statistics.deduplicated, 1);
  assert.equal(result.statistics.pagesScanned, 1);
  assert.equal(result.cursor.lastCommentKey, 'native:11');
  assert.equal(result.cursor.scan, undefined);
  const failures = diagnostics.filter((event) => event.stage === 'record' && event.outcome === 'failure');
  assert.equal(failures.filter((event) => event.failureCode === 'comment_cursor_source_empty').length, 1);
  assert.equal(failures.at(-1)?.logicalPage, 614);
  assert.equal(failures.at(-1)?.requestPage, 2);
});

test('a tiny JSON placeholder on page one never enters continuation recovery', async () => {
  const diagnostics: CommentResponseDiagnostic[] = [];
  const source = sourceFor([
    response('\u0000\u0000', 'application/json; charset=utf-8'),
    response('\u0000\u0000', 'application/json; charset=utf-8'),
  ], diagnostics);
  await assert.rejects(() => source.readPage(1), (error: unknown) => error instanceof Error);
  assert.equal(diagnostics.some((event) => event.failureCode === 'comment_cursor_source_empty'), false);
});

test('treats an explicit empty page after page_total as normal completion', async () => {
  const diagnostics: CommentResponseDiagnostic[] = [];
  const source = sourceFor([
    response(pageJsonp(1, 656, [comment(10)]), 'application/javascript'),
    response('[]', 'application/json'),
    response('[]', 'application/json'),
    response(pageJsonp(657, 656, [], 19656), 'application/javascript'),
  ], diagnostics);
  const result = await source.readPage(657, '10', 0);
  assert.deepEqual(result.comments, []);
  assert.equal(result.page, 657);
  assert.equal(result.hasNext, false);
  assert.equal(diagnostics.at(-1)?.outcome, 'success');
});

