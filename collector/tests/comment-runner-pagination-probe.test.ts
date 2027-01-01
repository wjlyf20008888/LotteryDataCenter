import assert from 'node:assert/strict';
import test from 'node:test';
import { probeCommentPagination } from '../src/comment-runner-pagination-probe.js';

const entry = 'configUrls: decodeURIComponent(atob("' + Buffer.from('https://service.example/').toString('base64') + '"))';
const jsonp = (page: number, ids: string[], total = 3) => 'codexCommentResponse(' + JSON.stringify({
  page, page_total: total, data: ids.map((id) => ({ id, top: 7, content: 'private fixture content' })),
}) + ')';
function fixture(pages: string[]) {
  const calls: URL[] = [];
  return { calls, read: async (url: string, limit: number) => {
    calls.push(new URL(url));
    assert.ok(limit > 0 && limit <= 8 * 1024 * 1024);
    return calls.length === 1 ? entry : pages[calls.length - 2];
  } };
}

test('reported page one with a progressing cursor is distinguished from the no-cursor control', async () => {
  const f = fixture([jsonp(1, ['a', 'b']), jsonp(1, ['c', 'd']), jsonp(2, ['e', 'f'])]);
  const result = await probeCommentPagination(f.read);
  assert.equal(f.calls.length, 4);
  assert.equal(f.calls[1].searchParams.get('orderby'), 'plid');
  assert.equal(f.calls[2].searchParams.get('page'), '2');
  assert.equal(f.calls[2].searchParams.get('lastid'), 'b');
  assert.equal(f.calls[2].searchParams.get('last_top'), '7');
  assert.equal(f.calls[3].searchParams.has('lastid'), false);
  assert.equal(f.calls[3].searchParams.has('last_top'), false);
  assert.deepEqual(result.cursor, { expectedPage: 2, actualPage: 1, total: 3, count: 2,
    tailMatchesFirst: false, firstTailPresent: false });
  assert.equal(result.control?.tailMatchesCursor, false);
  assert.ok(!JSON.stringify(result).includes('private fixture content'));
  assert.ok(!JSON.stringify(result).includes('service.example'));
});

test('an ignored cursor is visible in tail comparisons', async () => {
  const f = fixture([jsonp(1, ['a', 'b']), jsonp(1, ['a', 'b']), jsonp(2, ['c', 'd'])]);
  const result = await probeCommentPagination(f.read);
  assert.equal(result.cursor?.tailMatchesFirst, true);
  assert.equal(result.cursor?.firstTailPresent, true);
  assert.equal(result.control?.tailMatchesCursor, false);
});

test('a normal second page needs no control request', async () => {
  const f = fixture([jsonp(1, ['a', 'b']), jsonp(2, ['c', 'd'])]);
  const result = await probeCommentPagination(f.read);
  assert.equal(f.calls.length, 3);
  assert.equal(result.cursor?.actualPage, 2);
  assert.equal(result.control, undefined);
});

test('skips an unavailable configured service and probes the next candidate', async () => {
  const multiEntry = 'configUrls: decodeURIComponent(atob("'
    + Buffer.from('https://offline.example/,https://service.example/').toString('base64') + '"))';
  const calls: URL[] = [];
  const read = async (url: string, limit: number) => {
    calls.push(new URL(url));
    assert.ok(limit > 0 && limit <= 8 * 1024 * 1024);
    if (calls.length === 1) return multiEntry;
    if (calls.at(-1)?.host === 'offline.example') throw new Error('ECONNRESET');
    return calls.length === 3 ? jsonp(1, ['a', 'b']) : jsonp(2, ['c', 'd']);
  };
  const result = await probeCommentPagination(read);
  assert.equal(calls[1].host, 'offline.example');
  assert.equal(calls[2].host, 'service.example');
  assert.equal(result.cursor?.actualPage, 2);
});

test('a single page or missing tail does not trigger more requests', async () => {
  const single = fixture([jsonp(1, ['a'], 1)]);
  assert.equal((await probeCommentPagination(single.read)).cursor, undefined);
  assert.equal(single.calls.length, 2);
  const empty = fixture([jsonp(1, [])]);
  assert.equal((await probeCommentPagination(empty.read)).cursor, undefined);
  assert.equal(empty.calls.length, 2);
  const missingTop = fixture(['codexCommentResponse({"page":1,"page_total":3,"data":[{"id":"a"}]})']);
  assert.equal((await probeCommentPagination(missingTop.read)).cursor, undefined);
  assert.equal(missingTop.calls.length, 2);
});

test('invalid payloads fail without including source data in errors', async () => {
  const f = fixture(['private fixture content']);
  await assert.rejects(probeCommentPagination(f.read),
    (error: unknown) => error instanceof Error && error.message === 'probe_invalid_jsonp');
  assert.equal(f.calls.length, 2);
});

test('bounded cursor chain compares logical pages to unanchored controls without exposing IDs', async () => {
  const f = fixture([jsonp(1, ['a', 'b'], 5), jsonp(1, ['c', 'd'], 4), jsonp(2, ['c', 'd'], 5),
    jsonp(2, ['e', 'f'], 3), jsonp(3, ['e', 'f'], 5), jsonp(3, ['g', 'h'], 2), jsonp(4, ['g', 'h'], 5)]);
  const result = await probeCommentPagination(f.read, 3);
  assert.equal(f.calls.length, 8);
  assert.deepEqual(result.chain?.map(p => [p.expectedPage, p.actualPage, p.tailMatchesControl]), [[3, 2, true], [4, 3, true]]);
  assert.equal(f.calls[4].searchParams.get('lastid'), 'd');
  assert.equal(f.calls[4].searchParams.get('page'), '2');
  assert.equal(f.calls[6].searchParams.get('lastid'), 'f');
  assert.equal(f.calls[6].searchParams.get('page'), '2');
  await assert.rejects(probeCommentPagination(f.read, 4), /probe_invalid_depth/);
});
