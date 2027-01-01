import assert from 'node:assert/strict';
import test from 'node:test';
import { scanRunnerComments } from '../src/comment-runner-scan.js';
import { JINNIU_BASE_URL } from '../src/parsing/jinniu-rules.js';

const listUrl = JINNIU_BASE_URL + 'pinglun.html';

function boundaryComment() {
  return {
    sourceCommentId: 'boundary', identityKind: 'native-id' as const, author: 'user',
    postedAt: '2026-12-30T00:00:00.000Z', bodyText: 'comment', category: 'conversation' as const,
    imageUrls: [], sourceUrl: listUrl,
  };
}

test('restarts from the saved boundary after a stale continuation empty placeholder', async () => {
  const calls: number[] = [];
  const result = await scanRunnerComments({
    cursor: {
      schemaVersion: 1, runnerVersion: 1, pageUrl: listUrl, lastCommentKey: 'native:boundary',
      scan: { page: 2, lastId: 'stale', offset: 0 },
    },
    listUrl, maxPages: 3, maxComments: 50, deadline: Date.now() + 10_000, phase: 'head',
    readPage: async (page) => {
      calls.push(page);
      if (page === 2) throw new Error('comment_cursor_source_empty');
      return { page: 1, comments: [boundaryComment()], hasNext: false };
    },
    lookupKnown: async (keys) => new Map(keys.map((key) => [key, {
      contentHash: '0'.repeat(64), likeCount: null, imageUrls: [],
    }])),
  });
  assert.deepEqual(calls, [2, 1]);
  assert.equal(result.status, 'completed');
  assert.equal(result.cursor.scan, undefined);
  assert.equal(result.cursor.lastCommentKey, 'native:boundary');
});

test('does not restart after the bounded source recovery budget is exhausted', async () => {
  await assert.rejects(() => scanRunnerComments({
    cursor: {
      schemaVersion: 1, runnerVersion: 1, pageUrl: listUrl, lastCommentKey: 'native:boundary',
      scan: { page: 2, lastId: 'stale', offset: 0, restartCount: 3 },
    },
    listUrl, maxPages: 3, maxComments: 50, deadline: Date.now() + 10_000, phase: 'head',
    readPage: async () => { throw new Error('comment_cursor_source_empty'); },
    lookupKnown: async () => new Map(),
  }), /comment_cursor_source_empty/);
});
