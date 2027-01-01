import assert from 'node:assert/strict';
import test from 'node:test';
import { parseRunnerCommentPage, runnerCommentHash, runnerCommentKey, type RunnerComment } from '../src/comment-runner-parser.js';
import { scanRunnerComments, type CommentCursor } from '../src/comment-runner-scan.js';
import { CommentSource, commentRecordUrl, commentServiceCandidates, validateCommentListUrl } from '../src/comment-runner-source.js';
import { executeCommentRunner, parseCommentClaim, type CommentClaim } from '../src/comment-runner.js';
import { JINNIU_BASE_URL } from '../src/parsing/jinniu-rules.js';
import type { CommentRunnerConfig } from '../src/comment-runner-preflight.mjs';
import { CommentImages } from '../src/comment-runner-images.js';
import { createHash } from 'node:crypto';

const shared = await import(new URL('../../../collector/src/comment-runner-preflight.mjs', import.meta.url).href) as typeof import('../src/comment-runner-preflight.mjs');
const listUrl = JINNIU_BASE_URL + 'pinglun.html';
const retentionCutoff = '2020-01-01T00:00:00.000Z';
const config: CommentRunnerConfig = {
  token: 'local-test-token', trigger: 'scheduled', slotKey: 'comments:slot:2026-12-30T00:00:00.000Z', workerId: 'test-runner',
};
function comment(id: number, imageUrls: string[] = []): RunnerComment {
  return { sourceCommentId: String(id), identityKind: 'native-id', author: '作者',
    postedAt: '2026-12-30T00:00:00.000Z', bodyText: '349期 特码 ' + id, category: 'current-lottery', imageUrls, sourceUrl: listUrl };
}
function claim(): CommentClaim {
  return { sourceId: 1, columnId: 2, runId: 'server-run', leaseToken: 'signed-lease',
    leaseExpiresAt: new Date(Date.now() + 600000).toISOString(), listUrl, currentIssue: 349,
    rules: {}, rulesVersion: 1, cursor: { schemaVersion: 1, runnerVersion: 1, pageUrl: listUrl }, legacyRetentionCutoff: retentionCutoff,
    maxPages: 3, maxComments: 50, timeBudgetSeconds: 25,
    imageAllowedHosts: ['images.example.com'] };
}
function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
}

test('configuration rejects other origins, incomplete manual targets and mixed triggers', () => {
  const env = { COMMENT_RUNNER_ENABLED: 'true', COLLECTOR_API_BASE_URL: shared.COMMENT_RUNNER_ORIGIN,
    COLLECTOR_INGEST_TOKEN: 'test', COMMENT_RUNNER_TRIGGER: 'manual',
    COMMENT_RUNNER_SLOT_KEY: 'comments:manual:123', COMMENT_RUNNER_SOURCE_ID: '1', COMMENT_RUNNER_COLUMN_ID: '2' };
  assert.equal(shared.readCommentRunnerConfig(env).columnId, 2);
  assert.equal(shared.readCommentRunnerConfig({ ...env, COMMENT_RUNNER_SLOT_KEY: 'comments:manual:123e4567-e89b-42d3-a456-426614174000' }).sourceId, 1);
  for (const change of [
    { COLLECTOR_API_BASE_URL: 'https://other.example' }, { COMMENT_RUNNER_ENABLED: 'false' },
    { COLLECTOR_INGEST_TOKEN: '' }, { COMMENT_RUNNER_COLUMN_ID: '' }, { COMMENT_RUNNER_SOURCE_ID: '1e2' },
    { COMMENT_RUNNER_TRIGGER: 'scheduled' }, { COMMENT_RUNNER_SLOT_KEY: 'comments:slot:123' },
  ]) assert.throws(() => shared.readCommentRunnerConfig({ ...env, ...change }));
  assert.equal(shared.commentInvocationId(config.slotKey, 1, 2), shared.commentInvocationId(config.slotKey, 1, 2));
  assert.notEqual(shared.commentInvocationId(config.slotKey, 1, 2), shared.commentInvocationId(config.slotKey, 1, 3));
});

test('JSONP parses native IDs, replies, filtered images and canonical source URL', () => {
  const payload = 'codexCommentResponse(' + JSON.stringify({ page: 1, page_total: 2, data: [{
    id: 10, username: ' 用户 ', time: 1760000000, top: 4,
    content: '349期 特码<br>内容<img data-src="https://images.example.com/p.png"><img src="https://images.example.com/avatar.png"><img src="https://evil.example/p.png">',
    images: '["https://images.example.com/p.png","https://images.example.com/q.jpg"]',
    reference_data: [{ id: 11, username: '回复', time: 1760000001, content: '回复' }],
  }] }) + ');';
  const page = parseRunnerCommentPage(payload, listUrl, 349, ['images.example.com'], 1);
  assert.equal(page.hasNext, true);
  assert.equal(page.nextLastId, '10');
  assert.equal(page.nextLastTop, 4);
  assert.equal(page.comments.length, 2);
  assert.equal(page.comments[0].category, 'current-lottery');
  assert.equal(page.comments[0].bodyText, '349期 特码\n内容');
  assert.deepEqual(page.comments[0].imageUrls, ['https://images.example.com/p.png', 'https://images.example.com/q.jpg']);
  assert.equal(page.comments[0].sourceUrl, listUrl);
  assert.equal(page.comments[1].replyToSourceCommentId, '10');
  assert.throws(() => parseRunnerCommentPage(payload, listUrl, 349, [], 2), /pagination/);
  assert.throws(() => parseRunnerCommentPage('evil({})', listUrl, 349, [], 1), /jsonp/);
});

test('source discovery restricts endpoints and pagination uses the source anchor', () => {
  const configUrls = Buffer.from(encodeURIComponent('https://service.example/,http://unsafe.example/')).toString('base64');
  assert.deepEqual(commentServiceCandidates('configUrls: decodeURIComponent(atob("' + configUrls + '"))'), ['https://service.example/com/']);
  assert.throws(() => commentServiceCandidates('configUrls: decodeURIComponent(atob("bad"))'));
  const configured = Buffer.from(encodeURIComponent('https://one.example:17466/,https://two.example/,https://three.example/,https://four.example/,https://five.example/,https://unsafe.example:1234/')).toString('base64');
  assert.deepEqual(commentServiceCandidates('configUrls: decodeURIComponent(atob("' + configured + '"))'), [
    'https://one.example:17466/com/', 'https://two.example/com/', 'https://three.example/com/',
    'https://four.example/com/', 'https://five.example/com/',
  ]);
  assert.throws(() => validateCommentListUrl('https://evil.example/pinglun.html'));
  const url = new URL(commentRecordUrl('https://service.example/com/', 2, '123', 9));
  assert.equal(url.pathname, '/com/record.html');
  assert.equal(url.searchParams.get('lastid'), '123');
  assert.equal(url.searchParams.get('last_top'), '9');
});

test('source discovery validates record JSONP instead of trusting an HTTP-200 service root', async () => {
  const configured = Buffer.from(encodeURIComponent('https://bad.example/,https://good.example/')).toString('base64');
  const listPayload = 'configUrls: decodeURIComponent(atob("' + configured + '"))';
  const recordPayload = 'codexCommentResponse(' + JSON.stringify({ page: 1, page_total: 1, data: [] }) + ');';
  const requests: string[] = [];
  const fakeHttp = {
    request: async (url: string) => {
      requests.push(url);
      const body = url === listUrl ? listPayload : url.includes('bad.example') ? '<html>temporarily unavailable</html>' : recordPayload;
      return { response: new Response(body, { headers: { 'content-type': 'application/javascript; charset=utf-8' } }), finalUrl: url, release: () => undefined };
    },
    close: async () => undefined,
  };
  const source = Object.assign(Object.create(CommentSource.prototype) as object, {
    http: fakeHttp, listUrl, currentIssue: 349, allowedHosts: [], deadline: Date.now() + 10000,
  }) as unknown as CommentSource;
  const page = await source.readPage(1);
  assert.equal(page.comments.length, 0);
  assert.equal(page.hasNext, false);
  assert.ok(requests.some((url) => url.includes('bad.example/com/record.html')));
  assert.ok(requests.some((url) => url.includes('good.example/com/record.html')));
});
test('real multi-page scan resumes without promoting the old watermark until complete', async () => {
  const pages = [[comment(9), comment(8), comment(8), comment(7)], [comment(6), comment(5), comment(4)]];
  const old: CommentCursor = { schemaVersion: 1, runnerVersion: 1, pageUrl: listUrl, lastCommentKey: 'native:4' };
  const calls: Array<[number, string | undefined, number | undefined]> = [];
  const readPage = async (page: number, id?: string, top?: number) => {
    calls.push([page, id, top]);
    if (page === 2) assert.equal(id, '7');
    return { page, comments: pages[page - 1], hasNext: page < 2, nextLastId: '7', nextLastTop: 3 };
  };
  const first = await scanRunnerComments({ cursor: old, listUrl, maxPages: 3, maxComments: 2, deadline: Date.now() + 10000, readPage });
  assert.equal(first.status, 'partial');
  assert.equal(first.cursor.lastCommentKey, 'native:4');
  assert.equal(first.cursor.scan?.anchorKey, 'native:8');
  const second = await scanRunnerComments({ cursor: first.cursor, listUrl, maxPages: 3, maxComments: 50, deadline: Date.now() + 10000, readPage });
  assert.equal(second.status, 'completed');
  assert.equal(second.cursor.lastCommentKey, 'native:9');
  assert.equal(second.cursor.scan, undefined);
  assert.deepEqual(second.comments.map(runnerCommentKey), ['native:7', 'native:6', 'native:5', 'native:4']);
  assert.equal(second.statistics.deduplicated, 1);
  assert.deepEqual(calls.map((call) => call[0]), [1, 1, 2]);
  assert.deepEqual(calls[2], [2, '7', 3]);
});

test('missing resume anchor restarts from head and page budget remains partial', async () => {
  const cursor: CommentCursor = { schemaVersion: 1, runnerVersion: 1, pageUrl: listUrl, lastCommentKey: 'native:1',
    scan: { page: 2, lastId: '5', offset: 2, anchorKey: 'native:3', newestKey: 'native:9' } };
  const calls: number[] = [];
  const result = await scanRunnerComments({ cursor, listUrl, maxPages: 2, maxComments: 50, deadline: Date.now() + 10000,
    lookupKnown: async () => new Map(),
    readPage: async (page) => {
      calls.push(page);
      return { page, comments: [comment(10), comment(9)], hasNext: true, nextLastId: '9', nextLastTop: 1 };
    } });
  assert.deepEqual(calls, [2, 1]);
  assert.equal(result.status, 'partial');
  assert.equal(result.cursor.lastCommentKey, 'native:1');
  assert.equal(result.cursor.scan?.page, 2);
  assert.equal(result.cursor.scan?.newestKey, 'native:10');
});

test('legacy migration with retention checks the whole retained window for gaps', async () => {
  const pages = [[comment(10), comment(9), comment(8)], [comment(7), comment(6), comment(5)], [comment(4)]];
  const stored = new Set(['native:10', 'native:9', 'native:8', 'native:7']);
  const prepared: string[] = [];
  const emitted: string[] = [];
  let cursor: CommentCursor = { schemaVersion: 1, pageUrl: listUrl, lastCommentKey: 'native:8' };
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const result = await scanRunnerComments({ cursor, listUrl, legacyRetentionCutoff: retentionCutoff,
      maxPages: 3, maxComments: 2, deadline: Date.now() + 10000,
      readPage: async (page) => ({ page, comments: pages[page - 1], hasNext: page < pages.length,
        nextLastId: String(pages[page - 1].at(-1)?.sourceCommentId) }),
      lookupKnown: async (keys) => new Map(keys.filter((key) => stored.has(key)).map((key) => [key, {
        contentHash: runnerCommentHash(comment(Number(key.split(':')[1]))), likeCount: null, imageUrls: [],
      }])),
      prepareComment: async (item) => { prepared.push(runnerCommentKey(item)); return true; },
    });
    for (const item of result.comments) { const key = runnerCommentKey(item); emitted.push(key); stored.add(key); }
    cursor = result.cursor;
    assert.equal(cursor.runnerVersion, 1);
    if (result.status === 'completed') break;
    assert.equal(cursor.scan?.legacy, true);
    assert.equal(cursor.lastCommentKey, 'native:8');
  }
  assert.equal(cursor.scan, undefined);
  assert.equal(cursor.lastCommentKey, 'native:10');
  assert.deepEqual(emitted, ['native:6', 'native:5', 'native:4']);
  assert.deepEqual(prepared, emitted);
  // The next normal pass stops at the new high-water mark.
  const next = await scanRunnerComments({ cursor, listUrl, maxPages: 3, maxComments: 50, deadline: Date.now() + 10000,
    readPage: async () => ({ page: 1, comments: [comment(11), ...pages[0]], hasNext: true, nextLastId: '8' }) });
  assert.equal(next.status, 'completed');
  assert.deepEqual(next.comments.map(runnerCommentKey), ['native:11', 'native:10']);
});

test('manual claim resumes the persisted migration cursor and sends only unknown comments', async () => {
  const calls: Array<Record<string, unknown>> = [];
  const manual: CommentRunnerConfig = { ...config, trigger: 'manual', slotKey: 'comments:manual:123', sourceId: 1, columnId: 2 };
  const fetchImpl: typeof fetch = async (input, init) => {
    const endpoint = new URL(String(input)).pathname.split('/').at(-1);
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push(body);
    if (body.mode === 'preflight') return json({ ok: true, enabled: true, hasWork: true, targets: [{ sourceId: 1, columnId: 2 }] });
    if (body.mode === 'claim') return json({ ok: true, enabled: true, claims: [{ ...claim(),
      cursor: { schemaVersion: 1, runnerVersion: 1, pageUrl: listUrl,
        scan: { page: 2, lastId: '8', offset: 0, newestKey: 'native:10', legacy: true, retentionCutoff } } }] });
    if (body.mode === 'lookup') return json({ ok: true, existingComments: [{ commentKey: 'native:7',
      contentHash: runnerCommentHash(comment(7)), likeCount: null, imageUrls: [] }] });
    if (endpoint === 'commit') return json({ ok: true, status: 'completed' });
    throw new Error('unexpected request');
  };
  const result = await executeCommentRunner(manual, { fetchImpl, sourceFactory: () => ({
    readPage: async (page, lastId) => {
      assert.equal(page, 2); assert.equal(lastId, '8');
      return { page, comments: [comment(7), comment(6)], hasNext: false };
    }, close: async () => undefined,
  }) });
  assert.equal(result.status, 'completed');
  const commit = calls.at(-1)!;
  assert.deepEqual((commit.comments as RunnerComment[]).map(runnerCommentKey), ['native:6']);
  assert.equal((commit.cursor as CommentCursor).lastCommentKey, 'native:10');
  assert.equal(commit.trigger, undefined);
  assert.equal(calls[1].trigger, 'manual');
});

test('changed existing comments are emitted while unchanged image links are reused', async () => {
  const url = 'https://images.example.com/a.png';
  const original = comment(7, [url]);
  const changed = { ...original, bodyText: '349期 修改后的内容' };
  const result = await scanRunnerComments({ cursor: { schemaVersion: 1, pageUrl: listUrl }, listUrl, legacyRetentionCutoff: retentionCutoff,
    maxPages: 3, maxComments: 50, deadline: Date.now() + 10000,
    readPage: async () => ({ page: 1, comments: [changed, comment(6)], hasNext: false }),
    lookupKnown: async () => new Map([
      ['native:7', { contentHash: runnerCommentHash(original), likeCount: null, imageUrls: [url] }],
      ['native:6', { contentHash: runnerCommentHash(comment(6)), likeCount: null, imageUrls: [] }],
    ]),
  });
  assert.deepEqual(result.comments.map(runnerCommentKey), ['native:7']);
  assert.equal(result.statistics.deduplicated, 1);
});

test('image and payload limits checkpoint before uncommitted comments', async () => {
  const urls = Array.from({ length: 11 }, (_, i) => 'https://images.example.com/' + i);
  const page = [comment(3, urls.slice(0, 6)), comment(2, urls.slice(6, 10)), comment(1, [urls[10]])];
  const result = await scanRunnerComments({ cursor: null, listUrl, legacyRetentionCutoff: retentionCutoff, maxPages: 3, maxComments: 50, deadline: Date.now() + 10000, lookupKnown: async () => new Map(),
    readPage: async () => ({ page: 1, comments: page, hasNext: false }) });
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.comments.map(runnerCommentKey), ['native:3', 'native:2']);
  assert.equal(result.cursor.scan?.anchorKey, 'native:2');
  await assert.rejects(scanRunnerComments({ cursor: null, listUrl, legacyRetentionCutoff: retentionCutoff, maxPages: 3, maxComments: 50, deadline: Date.now() + 10000, lookupKnown: async () => new Map(),
    readPage: async () => ({ page: 1, comments: [comment(4, urls)], hasNext: false }) }), /attachment_limit/);
});

test('image bytes are verified, hashed, deduplicated and bounded before checkpoint', async () => {
  const url = 'https://images.example.com/a.png';
  const bytes = Buffer.alloc(5 * 1024 * 1024);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(bytes);
  const downloaded: string[] = [];
  const images = new CommentImages(['images.example.com'], Date.now() + 10000, async (sourceUrl) => {
    downloaded.push(sourceUrl);
    return { sourceUrl, finalUrl: sourceUrl, bytes, byteLength: bytes.length, contentType: 'image/png', sha256: 'ignored' };
  });
  assert.equal(await images.prepare(comment(1, [url])), true);
  assert.equal(await images.prepare(comment(2, [url])), true);
  assert.equal(await images.prepare(comment(3, ['https://images.example.com/b.png'])), false);
  assert.equal(images.payload().length, 1);
  assert.equal(images.payload()[0].sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.equal(Buffer.from(images.payload()[0].base64, 'base64').length, bytes.length);
  assert.deepEqual(downloaded, [url, 'https://images.example.com/b.png']);
  await assert.rejects(images.prepare(comment(4, ['https://evil.example/a.png'])), /url_rejected/);
  const invalid = new CommentImages(['images.example.com'], Date.now() + 10000, async (sourceUrl) =>
    ({ sourceUrl, finalUrl: sourceUrl, bytes: Buffer.from('not an image'), byteLength: 12, contentType: 'image/png', sha256: '' }));
  await assert.rejects(invalid.prepare(comment(5, [url])), /image_invalid/);
  await images.close();
  await invalid.close();
});

test('image budget checkpoint does not advance past the next comment', async () => {
  const result = await scanRunnerComments({ cursor: null, listUrl, legacyRetentionCutoff: retentionCutoff, maxPages: 3, maxComments: 50, deadline: Date.now() + 10000, lookupKnown: async () => new Map(),
    readPage: async () => ({ page: 1, comments: [comment(2), comment(1)], hasNext: false }),
    prepareComment: async (item) => item.sourceCommentId !== '1' });
  assert.equal(result.status, 'partial');
  assert.equal(result.cursor.scan?.anchorKey, 'native:2');
  assert.deepEqual(result.comments.map(runnerCommentKey), ['native:2']);
});

test('runner rechecks claim, commits canonical cursor, and retries an ambiguous commit identically', async () => {
  const calls: Array<{ endpoint: string; body: Record<string, unknown> }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const endpoint = new URL(String(input)).pathname.split('/').at(-1)!;
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ endpoint, body });
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer local-test-token');
    if (endpoint === 'claim' && body.mode === 'preflight') return json({ ok: true, enabled: true, hasWork: true, targets: [{ sourceId: 1, columnId: 2 }] });
    if (endpoint === 'claim' && body.mode === 'lookup') return json({ ok: true, existingComments: [] });
    if (endpoint === 'claim') return json({ ok: true, enabled: true, claims: [claim()] });
    if (endpoint === 'commit' && calls.filter((c) => c.endpoint === 'commit').length === 1) throw new Error('secret-bearing network error');
    if (endpoint === 'commit') return json({ ok: true, status: 'completed' });
    throw new Error('unexpected fail');
  };
  const result = await executeCommentRunner(config, { fetchImpl, sourceFactory: () => ({
    readPage: async () => ({ page: 1, comments: [comment(1)], hasNext: false }), close: async () => undefined,
  }) });
  assert.equal(result.status, 'completed');
  assert.deepEqual(calls.map((c) => c.endpoint), ['claim', 'claim', 'claim', 'commit', 'commit']);
  assert.equal(calls[2].body.mode, 'lookup');
  assert.deepEqual(calls[3].body, calls[4].body);
  assert.equal(calls[3].body.leaseToken, 'signed-lease');
  assert.equal(calls[3].body.slotKey, config.slotKey);
  assert.equal((calls[3].body.cursor as CommentCursor).lastCommentKey, 'native:1');
});

test('source failure releases the lease with a safe code; no commit or raw error', async () => {
  const calls: Array<{ endpoint: string; body: Record<string, unknown> }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const endpoint = new URL(String(input)).pathname.split('/').at(-1)!;
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ endpoint, body });
    if (body.mode === 'preflight') return json({ ok: true, enabled: true, hasWork: true, targets: [{ sourceId: 1, columnId: 2 }] });
    if (body.mode === 'claim') return json({ ok: true, enabled: true, claims: [claim()] });
    return json({ ok: true, status: 'failed' });
  };
  const result = await executeCommentRunner(config, { fetchImpl, sourceFactory: () => ({
    readPage: async () => { throw new Error('Bearer private-value https://secret.example'); }, close: async () => undefined,
  }) });
  assert.equal(result.status, 'failed');
  assert.deepEqual(calls.map((c) => c.endpoint), ['claim', 'claim', 'fail']);
  assert.equal(calls[2].body.error, 'comment_source_failed');
  assert.throws(() => parseCommentClaim({ ...claim(), columnId: 99 }, { sourceId: 1, columnId: 2 }));
});

test('one target placeholder failure does not prevent the next target from committing', async () => {
  const target = { sourceId: 1, columnId: 2 };
  const target2 = { sourceId: 2, columnId: 3 };
  const claim2: CommentClaim = { ...claim(), ...target2, runId: 'run-2' };
  const calls: Array<{ endpoint: string; body: Record<string, unknown> }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const endpoint = new URL(String(input)).pathname.split('/').at(-1)!;
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ endpoint, body });
    if (body.mode === 'preflight') return json({ ok: true, enabled: true, hasWork: true, targets: [target, target2] });
    if (body.mode === 'claim') return json({ ok: true, enabled: true,
      claims: [body.sourceId === 1 ? claim() : claim2] });
    if (endpoint === 'fail') return json({ ok: true, status: 'failed' });
    if (endpoint === 'commit') return json({ ok: true, status: 'completed' });
    throw new Error('unexpected request');
  };
  const result = await executeCommentRunner(config, {
    fetchImpl,
    sourceFactory: (targetClaim) => targetClaim.sourceId === 1
      ? { readPage: async () => { throw new Error('comment_cursor_source_empty'); }, close: async () => undefined }
      : { readPage: async () => ({ page: 1, comments: [], hasNext: false }), close: async () => undefined },
  });
  assert.equal(result.failed, 1);
  assert.equal(result.completed, 1);
  assert.equal(calls.filter((call) => call.endpoint === 'fail').length, 1);
  assert.equal(calls.filter((call) => call.endpoint === 'commit').length, 1);
});

test('unsupported claimed source explicitly fails and releases without requesting source data', async () => {
  const failures: Array<Record<string, unknown>> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const endpoint = new URL(String(input)).pathname.split('/').at(-1);
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    if (body.mode === 'preflight') return json({ ok: true, enabled: true, hasWork: true, targets: [{ sourceId: 1, columnId: 2 }] });
    if (body.mode === 'claim') return json({ ok: true, enabled: true, claims: [{ ...claim(), listUrl: 'https://other.example/pinglun.html' }] });
    if (endpoint === 'fail') { failures.push(body); return json({ ok: true, status: 'failed' }); }
    throw new Error('unexpected request');
  };
  const result = await executeCommentRunner(config, { fetchImpl, sourceFactory: () => { throw new Error('must not collect'); } });
  assert.equal(result.status, 'failed');
  assert.equal(failures.length, 1);
  assert.equal(failures[0].error, 'unsupported_comment_source');
});

test('disabled preflight and denied claim never access source', async () => {
  let calls = 0;
  const fetchImpl: typeof fetch = async () => { calls += 1; return json({ ok: true, enabled: false, hasWork: false, targets: [] }); };
  const result = await executeCommentRunner(config, { fetchImpl, sourceFactory: () => { throw new Error('must not collect'); } });
  assert.equal(result.status, 'disabled');
  assert.equal(calls, 1);
});
