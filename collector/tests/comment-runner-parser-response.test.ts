import assert from 'node:assert/strict';
import test from 'node:test';
import { CommentResponseParseError, parseRunnerCommentPage } from '../src/comment-runner-parser.js';
import { JINNIU_BASE_URL } from '../src/parsing/jinniu-rules.js';

const listUrl = `${JINNIU_BASE_URL}pinglun.html`;

function parse(payload: string) {
  return parseRunnerCommentPage(payload, listUrl, 349, ['images.example.com'], 1);
}

function jsonPayload(value: unknown): string {
  return JSON.stringify(value);
}

test('accepts a plain JSON response with native ids and replies', () => {
  const page = parse(jsonPayload({ page: 1, page_total: 2, total: 2, data: [{
    id: 10,
    username: ' 用户 ',
    time: 1760000000,
    top: 4,
    content: '349期 特码<br>内容',
    reference_data: [{ id: 11, username: '回复', time: 1760000001, content: '回复内容' }],
  }] }));
  assert.equal(page.comments.length, 2);
  assert.equal(page.comments[0].sourceCommentId, '10');
  assert.equal(page.comments[0].bodyText, '349期 特码\n内容');
  assert.equal(page.comments[1].replyToSourceCommentId, '10');
  assert.equal(page.hasNext, true);
  assert.equal(page.nextLastId, '10');
});

test('accepts BOM, anti-hijacking prefix and JSONP with parentheses in strings', () => {
  const body = JSON.stringify({ page: 1, page_total: 1, data: [{
    id: 12, username: '测试用户', time: '1760000000', content: '349期 内容（括号） ()',
  }] });
  const page = parse(`\uFEFF)]}',\n/**/codexCommentResponse(${body});`);
  assert.equal(page.comments.length, 1);
  assert.equal(page.comments[0].bodyText, '349期 内容（括号） ()');
});

test('accepts harmless whitespace and a single trailing semicolon only', () => {
  const page = parse(`\n  codexCommentResponse(${jsonPayload({ page: 1, page_total: 1, data: [] })});\n`);
  assert.deepEqual(page.comments, []);
  assert.equal(page.hasNext, false);
});

test('accepts the source end envelope one page after page_total', () => {
  const page = parseRunnerCommentPage(jsonPayload({ page: 657, page_total: 656, total: 19656, data: [] }), listUrl, 349, [], 657);
  assert.deepEqual(page.comments, []);
  assert.equal(page.page, 657);
  assert.equal(page.hasNext, false);
});

test('accepts only non-executable trailing comments and repeated semicolons', () => {
  const page = parse(`codexCommentResponse(${jsonPayload({ page: 1, page_total: 1, data: [] })});/**/;;/*transport marker*/`);
  assert.deepEqual(page.comments, []);
});

test('does not accept an unexpected JSONP callback name', () => {
  assert.throws(() => parse(`otherCallback(${jsonPayload({ page: 1, page_total: 1, data: [] })})`),
    (error: unknown) => error instanceof CommentResponseParseError
      && error.message === 'invalid_comment_jsonp'
      && error.failure === 'callback'
      && error.position === 0,
  );
});

test('classifies malformed and truncated JSONP without exposing response data', () => {
  assert.throws(
    () => parse('codexCommentResponse({"page":1,"page_total":1,"data":['),
    (error: unknown) => error instanceof Error && error.message === 'invalid_comment_jsonp_truncated',
  );
  assert.throws(
    () => parse('codexCommentResponse({"page":1,"page_total":1,"data":[]}garbage)'),
    (error: unknown) => error instanceof CommentResponseParseError
      && error.message === 'invalid_comment_jsonp'
      && error.failure === 'malformed'
      && typeof error.position === 'number',
  );
  assert.throws(
    () => parse('codexCommentResponse({"page":1,"page_total":1,"data":[]})garbage'),
    (error: unknown) => error instanceof CommentResponseParseError
      && error.message === 'invalid_comment_jsonp'
      && error.failure === 'trailing'
      && typeof error.position === 'number',
  );
  assert.throws(
    () => parse('codexCommentResponse({not-json})'),
    (error: unknown) => error instanceof Error && error.message === 'invalid_comment_jsonp',
  );
});

test('rejects empty responses and HTML error pages instead of returning no comments', () => {
  assert.throws(
    () => parse(' \uFEFF\n '),
    (error: unknown) => error instanceof Error && error.message === 'comment_response_empty',
  );
  assert.throws(
    () => parse('<html><head><title>502 Bad Gateway</title></head><body>temporary error</body></html>'),
    (error: unknown) => error instanceof Error && error.message === 'invalid_comment_html',
  );
  assert.throws(
    () => parse('\uFEFF\n<!-- gateway -->\n<html><body>temporary error</body></html>'),
    (error: unknown) => error instanceof CommentResponseParseError
      && error.message === 'invalid_comment_html'
      && error.failure === 'html',
  );
});

test('rejects HTML/JavaScript injection outside the JSONP envelope', () => {
  const payload = `codexCommentResponse(${jsonPayload({ page: 1, page_total: 1, data: [] })});<script>alert('x')</script>`;
  assert.throws(
    () => parse(payload),
    (error: unknown) => error instanceof Error && error.message === 'invalid_comment_jsonp',
  );
});

test('classifies an unterminated callback envelope as truncated with a stable offset', () => {
  const payload = 'codexCommentResponse({"page":1,"page_total":1,"data":[{"content":"unterminated';
  assert.throws(
    () => parse(payload),
    (error: unknown) => error instanceof CommentResponseParseError
      && error.message === 'invalid_comment_jsonp_truncated'
      && error.failure === 'truncated'
      && error.position === payload.length,
  );
});

test('distinguishes truncated and trailing plain JSON without evaluating it', () => {
  assert.throws(
    () => parse('{"page":1,"page_total":1,"data":['),
    (error: unknown) => error instanceof CommentResponseParseError
      && error.message === 'invalid_comment_json_truncated'
      && error.failure === 'truncated'
      && typeof error.position === 'number',
  );
  assert.throws(
    () => parse('{"page":1,"page_total":1,"data":[]}window.alert(1)'),
    (error: unknown) => error instanceof CommentResponseParseError
      && error.message === 'invalid_comment_json'
      && error.failure === 'trailing'
      && typeof error.position === 'number',
  );
  assert.throws(
    () => parse('{"page":1,"page_total":1,"data":[]}/*unterminated'),
    (error: unknown) => error instanceof CommentResponseParseError
      && error.message === 'invalid_comment_json'
      && error.failure === 'trailing',
  );
});

test('accepts a valid empty JSON page but malformed data is not treated as no update', () => {
  assert.deepEqual(parse(jsonPayload({ page: 1, page_total: 1, data: [] })).comments, []);
  assert.throws(
    () => parse('null'),
    (error: unknown) => error instanceof Error && error.message === 'invalid_comment_data',
  );
  assert.throws(
    () => parse(jsonPayload({ page: 1, page_total: 1, data: {} })),
    (error: unknown) => error instanceof Error && error.message === 'invalid_comment_data',
  );
});

