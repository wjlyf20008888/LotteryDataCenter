import test from 'node:test';
import assert from 'node:assert/strict';
import { scanRunnerComments, type CommentCursor } from '../src/comment-runner-scan.js';
import { runnerCommentHash, type RunnerComment, type RunnerCommentPage } from '../src/comment-runner-parser.js';

const listUrl = 'https://example.test/pinglun.html';
const cutoff = '2026-12-27T16:00:00.000Z';
const now = () => Date.parse('2026-12-30T00:00:00.000Z');
const comment = (id: string, postedAt: string, parent?: string): RunnerComment => ({
  sourceCommentId: id, ...(parent ? { replyToSourceCommentId: parent } : {}),
  identityKind: 'native-id', author: 'test', postedAt, bodyText: id,
  category: 'unknown', imageUrls: [], sourceUrl: listUrl,
});
const head = comment('head', '2026-12-29T10:00:00.000Z');
const oldParent = comment('old-parent', '2026-12-01T10:00:00.000Z');
const reply = comment('new-reply', '2026-12-29T11:00:00.000Z', 'old-parent');
const pages: RunnerCommentPage[] = [
  { page: 1, comments: [head], hasNext: true, nextLastId: 'head', nextLastTop: 4 },
  { page: 2, comments: [oldParent, reply], hasNext: false },
];
const cursor: CommentCursor = { schemaVersion: 1, runnerVersion: 1, pageUrl: listUrl, lastCommentKey: 'native:head' };
const lookupKnown = async (keys: string[]) => new Map(keys.includes('native:head')
  ? [['native:head', { contentHash: runnerCommentHash(head), likeCount: null, imageUrls: [] }]] : []);

test('retained scans visit older parents after the saved head and collect their recent replies', async () => {
  const visited: number[] = [];
  const result = await scanRunnerComments({
    cursor, listUrl, maxPages: 3, maxComments: 50, deadline: now() + 1000, now,
    legacyRetentionCutoff: cutoff, lookupKnown,
    readPage: async (page, lastId, lastTop) => {
      visited.push(page);
      if (page === 2) { assert.equal(lastId, 'head'); assert.equal(lastTop, 4); }
      return pages[page - 1];
    },
  });
  assert.deepEqual(visited, [1, 2]);
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.comments.map((c) => c.sourceCommentId), ['new-reply']);
  assert.deepEqual(result.statistics, { pagesScanned: 2, discovered: 2, deduplicated: 1 });
});

test('retained scans resume past the saved head without advancing the high-water mark early', async () => {
  const options = { listUrl, maxPages: 1, maxComments: 50, deadline: now() + 1000, now,
    legacyRetentionCutoff: cutoff, lookupKnown,
    readPage: async (page: number) => pages[page - 1] };
  const first = await scanRunnerComments({ ...options, cursor });
  assert.equal(first.status, 'partial');
  assert.equal(first.cursor.lastCommentKey, 'native:head');
  assert.equal(first.cursor.scan?.page, 2);
  assert.equal(first.cursor.scan?.retentionCutoff, cutoff);
  const second = await scanRunnerComments({ ...options, cursor: first.cursor });
  assert.equal(second.status, 'completed');
  assert.deepEqual(second.comments.map((c) => c.sourceCommentId), ['new-reply']);
});

test('without a retention cutoff the existing boundary behavior is preserved', async () => {
  const visited: number[] = [];
  const result = await scanRunnerComments({ cursor, listUrl, maxPages: 3, maxComments: 50,
    deadline: now() + 1000, now, lookupKnown,
    readPage: async (page) => { visited.push(page); return pages[page - 1]; } });
  assert.equal(result.status, 'completed');
  assert.deepEqual(visited, [1]);
});
