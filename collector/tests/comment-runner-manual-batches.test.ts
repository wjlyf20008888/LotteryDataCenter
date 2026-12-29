import assert from 'node:assert/strict';
import test from 'node:test';
import { executeManualCommentBatches, manualCommentBatchSlotKey } from '../src/comment-runner.js';
import { runnerCommentHash, runnerCommentKey, type RunnerComment } from '../src/comment-runner-parser.js';
import type { CommentCursor } from '../src/comment-runner-scan.js';
import type { CommentRunnerConfig } from '../src/comment-runner-preflight.mjs';
import { JINNIU_BASE_URL } from '../src/parsing/jinniu-rules.js';

const listUrl = JINNIU_BASE_URL + 'pinglun.html';
const config: CommentRunnerConfig = {
  token: 'test-token', trigger: 'manual', slotKey: 'comments:manual:123',
  workerId: 'test-runner', sourceId: 1, columnId: 2,
};
const uuid = /^comments:manual:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status });
}

function fixture(count: number, options: { loseCommit?: boolean; failClaim?: number; staleCursor?: boolean } = {}) {
  const comments: RunnerComment[] = Array.from({ length: count + 1 }, (_, index) => ({
    sourceCommentId: String(count + 1 - index), identityKind: 'native-id', author: 'author',
    postedAt: '2026-12-30T00:00:00.000Z', bodyText: 'comment ' + (count + 1 - index),
    category: 'current-lottery', imageUrls: [], sourceUrl: listUrl,
  }));
  const stored = new Map([[runnerCommentKey(comments.at(-1)!), comments.at(-1)!]]);
  let cursor: CommentCursor = { schemaVersion: 1, runnerVersion: 1, pageUrl: listUrl, lastCommentKey: 'native:1' };
  const initialCursor = cursor;
  const claims: string[] = [];
  const commits: Array<Record<string, unknown>> = [];
  const failures: Array<Record<string, unknown>> = [];
  const clientRunIds = new Map<string, unknown>();
  const writes: string[] = [];
  const receipts = new Map<string, string>();
  let lost = false;
  const fetchImpl: typeof fetch = async (input, init) => {
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer test-token');
    const endpoint = new URL(String(input)).pathname.split('/').at(-1);
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    if (body.mode === 'preflight') {
      clientRunIds.set(String(body.slotKey), body.runId);
      return json({ ok: true, enabled: true, hasWork: true, targets: [{ sourceId: 1, columnId: 2 }] });
    }
    if (body.mode === 'claim') {
      const slot = String(body.slotKey);
      assert.equal(body.runId, clientRunIds.get(slot));
      claims.push(slot);
      if (claims.length === options.failClaim) return json({ ok: false }, 409);
      return json({ ok: true, enabled: true, claims: [{
        sourceId: 1, columnId: 2, runId: 'run-' + slot, leaseToken: 'lease-' + slot,
        leaseExpiresAt: new Date(Date.now() + 600000).toISOString(), listUrl, currentIssue: 349,
        rules: {}, rulesVersion: 1, cursor: options.staleCursor ? initialCursor : cursor,
        maxPages: 3, maxComments: 1, timeBudgetSeconds: 25, imageAllowedHosts: [],
      }] });
    }
    if (body.mode === 'lookup') {
      const keys = body.keys as string[];
      return json({ ok: true, existingComments: keys.flatMap((key) => {
        const item = stored.get(key);
        return item ? [{ commentKey: key, contentHash: runnerCommentHash(item), likeCount: null, imageUrls: [] }] : [];
      }) });
    }
    if (endpoint === 'commit') {
      commits.push(body);
      const slot = String(body.slotKey);
      assert.equal(body.leaseToken, 'lease-' + slot);
      assert.equal(body.runId, 'run-' + slot);
      const receipt = receipts.get(slot);
      if (receipt) return json({ ok: true, status: receipt });
      for (const item of body.comments as RunnerComment[]) {
        const key = runnerCommentKey(item);
        assert.equal(stored.has(key), false, 'no duplicate writes');
        stored.set(key, item);
        writes.push(key);
      }
      cursor = body.cursor as CommentCursor;
      receipts.set(slot, String(body.status));
      if (options.loseCommit && !lost) { lost = true; throw new Error('lost response'); }
      return json({ ok: true, status: body.status });
    }
    if (endpoint === 'fail') {
      failures.push(body);
      return json({ ok: true, status: 'failed' });
    }
    throw new Error('unexpected request');
  };
  const deps = { fetchImpl, sourceFactory: () => ({
    readPage: async () => ({ page: 1, comments, hasNext: false }), close: async () => undefined,
  }) };
  return { deps, claims, commits, writes, failures };
}

test('manual slots are stable UUIDv4-shaped IDs and keep the original first slot', () => {
  const original = 'comments:manual:123';
  const slots = Array.from({ length: 10 }, (_, i) => manualCommentBatchSlotKey(original, i));
  assert.equal(slots[0], original);
  assert.equal(new Set(slots).size, 10);
  for (let i = 1; i < slots.length; i += 1) {
    assert.match(slots[i], uuid);
    assert.equal(manualCommentBatchSlotKey(original, i), slots[i]);
    assert.notEqual(manualCommentBatchSlotKey('comments:manual:124', i), slots[i]);
  }
  assert.throws(() => manualCommentBatchSlotKey(original, 10), /invalid_slot_key/);
  assert.throws(() => manualCommentBatchSlotKey('comments:slot:bad', 0), /invalid_slot_key/);
});

test('partial batches complete with distinct leases and an identical ambiguous commit retry', async () => {
  const state = fixture(3, { loseCommit: true });
  const result = await executeManualCommentBatches(config, state.deps);
  assert.equal(result.status, 'completed');
  assert.equal(result.batches, 4);
  assert.deepEqual(state.writes, ['native:4', 'native:3', 'native:2']);
  assert.deepEqual(state.commits[0], state.commits[1]);
  assert.equal(new Set(state.claims).size, 4);
  assert.deepEqual(state.claims, Array.from({ length: 4 }, (_, i) => manualCommentBatchSlotKey(config.slotKey, i)));
});

test('manual continuation stops after ten committed partial batches', async () => {
  const state = fixture(12);
  const result = await executeManualCommentBatches(config, state.deps);
  assert.equal(result.status, 'partial');
  assert.equal('stopReason' in result && result.stopReason, 'batch_limit');
  assert.equal(state.claims.length, 10);
  assert.equal(state.writes.length, 10);
});

test('a failed claim stops continuation and scheduled triggers cannot enter the loop', async () => {
  const state = fixture(5, { failClaim: 2 });
  const result = await executeManualCommentBatches(config, state.deps);
  assert.equal(result.status, 'failed');
  assert.equal(state.claims.length, 2);
  assert.equal(state.writes.length, 1);
  await assert.rejects(executeManualCommentBatches({ ...config, trigger: 'scheduled' }, state.deps), /invalid_target/);
  assert.equal(state.claims.length, 2);
});

test('a missing persisted checkpoint stops before scanning or writing the next batch', async () => {
  const state = fixture(5, { staleCursor: true });
  const result = await executeManualCommentBatches(config, state.deps);
  assert.equal(result.status, 'failed');
  assert.equal(state.claims.length, 2);
  assert.equal(state.commits.length, 1);
  assert.equal(state.writes.length, 1);
  assert.equal(state.failures[0].error, 'comment_cursor_changed');
  assert.equal(result.failures?.[0].code, 'comment_cursor_changed');
});

test('time budget stops before starting another batch', async () => {
  const state = fixture(5);
  const start = Date.now();
  let ticks = 0;
  const result = await executeManualCommentBatches(config, state.deps, () => {
    ticks += 1;
    return start + (state.commits.length ? 300000 : 0);
  });
  assert.ok(ticks > 1);
  assert.equal(result.status, 'partial');
  assert.equal('stopReason' in result && result.stopReason, 'time_limit');
  // No later claim is made once the budget has elapsed.
  assert.equal(state.claims.length, 1);
});
