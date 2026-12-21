import { describe, expect, it } from 'vitest';
import { jinniuCommentIntervalSeconds } from '../src/comment-scheduler';
import { classifyCommentCategory, filterComment, nextCommentBackoffSeconds, parseJinniuRecordJsonp } from '../src/jinniu-comment-sync';

describe('Jinniu comment candidate intervals', () => {
  it.each([
    ['2026-12-16T00:00:00+08:00', 300],
    ['2026-12-16T09:00:00+08:00', 60],
    ['2026-12-16T20:00:00+08:00', 30],
    ['2026-12-16T22:00:00+08:00', 60],
  ])('%s -> %s seconds', (value, expected) => {
    expect(jinniuCommentIntervalSeconds(new Date(value))).toBe(expected);
  });
});

it('parses the observed record.html JSONP contract and preserves native comment IDs', () => {
  const payload = `cb(${JSON.stringify({ total: 1, page: 1, page_total: 2, data: [{ id: 35365978, username: '测试用户', time: 1797350677, top: 3, content: '349期 特码 12<br>正文<img data-src="https://img.example.test/a.jpg">', images: '[]', reference_data: [{ id: 35365977, username: '回复用户', time: 1797350670, top: 1, content: '回复内容', images: '[]' }] }] })})`;
  const parsed = parseJinniuRecordJsonp(payload, 'https://com.example/com/record.html', 349);
  expect(parsed.visibleTotal).toBe(1);
  expect(parsed.pageTotal).toBe(2);
  expect(parsed.nextPage).toBe(2);
  expect(parsed.comments[0]).toMatchObject({ sourceCommentId: '35365978', identityKind: 'native-id', issueNo: 349, likeCount: 3, category: 'current-lottery' });
  expect(parsed.comments[0].imageUrls).toEqual(['https://img.example.test/a.jpg']);
  expect(parsed.comments[1]).toMatchObject({ sourceCommentId: '35365977', replyToSourceCommentId: '35365978', identityKind: 'native-id' });
});

it('classifies comments against the effective issue without treating future or unknown issues as historical', () => {
  expect(classifyCommentCategory('355期 特码', 355, 355)).toBe('current-lottery');
  expect(classifyCommentCategory('350期 特码', 350, 355)).toBe('historical');
  expect(classifyCommentCategory('356期 特码', 356, 355)).toBe('unknown');
  expect(classifyCommentCategory('普通交流', undefined, 355)).toBe('unknown');
});

it('applies include/exclude regular expressions without turning invalid rules into accepted comments', () => {
  const draft = { identityKind: 'native-id' as const, author: '测试用户', postedAt: '2026-12-16T00:00:00.000Z', bodyText: '349期 特码 12', category: 'current-lottery' as const, imageUrls: [], sourceUrl: 'https://example.test/' };
  expect(filterComment(draft, { includeRegex: ['特码\\s*12'] }).state).toBe('accepted');
  expect(filterComment(draft, { excludeRegex: ['特码'] })).toMatchObject({ state: 'blocked', reason: 'exclude-regex' });
  expect(filterComment(draft, { includeRegex: ['['] })).toMatchObject({ state: 'pending', reason: 'invalid-regex' });
});

it('uses Retry-After or exponential backoff without exceeding one hour', () => {
  expect(nextCommentBackoffSeconds()).toBe(60);
  expect(nextCommentBackoffSeconds(60)).toBe(120);
  expect(nextCommentBackoffSeconds(120, 300)).toBe(300);
  expect(nextCommentBackoffSeconds(2400, 5000)).toBe(3600);
});
