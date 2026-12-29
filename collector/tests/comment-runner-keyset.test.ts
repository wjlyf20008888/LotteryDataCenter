import assert from 'node:assert/strict';
import test from 'node:test';
import { parseRunnerCommentPage } from '../src/comment-runner-parser.js';
import { CommentSource } from '../src/comment-runner-source.js';

const listUrl = 'https://example.test/pinglun.html';
const payload = (page: number | undefined, total: number, ids: unknown[]) => 'codexCommentResponse(' + JSON.stringify({
  page, page_total: total, data: ids.map((id) => ({ id, top: 7, username: 'test', time: 1700000000, content: 'test' })),
}) + ')';
const parse = (page: number | undefined, total: number, ids: unknown[], expected: number, lastId?: string) =>
  parseRunnerCommentPage(payload(page, total, ids), listUrl, 349, [], expected, lastId);

test('progressing keyset pages use logical page numbers and remaining totals', () => {
  const second = parse(1, 609, ['c', 'd'], 2, 'b');
  assert.equal(second.page, 2);
  assert.equal(second.hasNext, true);
  assert.equal(second.nextLastId, 'd');
  assert.equal(parse(1, 2, ['e'], 610, 'd').hasNext, true);
  assert.equal(parse(1, 1, ['f'], 611, 'e').hasNext, false);
});

test('ordinary pagination remains strict and uses absolute totals', () => {
  assert.equal(parse(2, 3, ['c'], 2).hasNext, true);
  assert.equal(parse(3, 3, ['d'], 3, 'c').hasNext, false);
  assert.throws(() => parse(1, 3, ['a'], 2), /page_behind/);
  assert.throws(() => parse(undefined, 3, ['a'], 2, 'b'), /page_missing/);
  assert.throws(() => parse(3, 4, ['d'], 2, 'b'), /page_ahead/);
  assert.throws(() => parse(1, 10001, ['c'], 2, 'b'), /total_range/);
});

test('empty, missing and repeated cursor anchors fail closed', () => {
  assert.throws(() => parse(1, 2, ['c'], 2, ''), /cursor_anchor_missing/);
  assert.throws(() => parse(1, 2, ['c'], 2, '  '), /cursor_anchor_missing/);
  for (const ids of [[], [null], [' '], [{}]]) {
    assert.throws(() => parse(1, 1, ids, 2, 'b'), /cursor_tail_missing/);
  }
  assert.throws(() => parse(1, 2, ['b'], 2, 'b'), /cursor_stalled/);
  assert.throws(() => parse(2, 3, [' b '], 2, 'b'), /cursor_stalled/);
});

test('source passes the requested lastid and last_top through to the parser', async () => {
  const urls: URL[] = [];
  const source = Object.assign(Object.create(CommentSource.prototype) as object, {
    server: 'https://service.example/com/', listUrl, currentIssue: 349, allowedHosts: [],
    get: async (url: string) => { urls.push(new URL(url)); return payload(1, 2, ['c']); },
  }) as unknown as CommentSource;
  const result = await source.readPage(7, 'b', 7);
  assert.equal(result.page, 7);
  assert.equal(result.hasNext, true);
  assert.equal(urls[0].searchParams.get('page'), '2');
  assert.equal(urls[0].searchParams.get('lastid'), 'b');
  assert.equal(urls[0].searchParams.get('last_top'), '7');
  await assert.rejects(source.readPage(7), /missing_comment_page_anchor/);
});
