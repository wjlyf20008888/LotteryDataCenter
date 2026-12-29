import assert from 'node:assert/strict';
import test from 'node:test';
import { executeCommentRunnerCycle } from '../src/comment-runner.js';
import { scanRunnerHeadComments, type CommentCursor } from '../src/comment-runner-scan.js';
import type { RunnerComment } from '../src/comment-runner-parser.js';
import type { CommentRunnerConfig } from '../src/comment-runner-preflight.mjs';
import { JINNIU_BASE_URL } from '../src/parsing/jinniu-rules.js';

const listUrl = JINNIU_BASE_URL + 'pinglun.html';
const iso = (time: number) => new Date(time).toISOString();
function comment(id: number): RunnerComment {
  return { sourceCommentId: String(id), identityKind: 'native-id', author: 'author', postedAt: iso(Date.now()),
    bodyText: 'comment ' + id, category: 'conversation', imageUrls: [], sourceUrl: listUrl };
}

test('server-initialized pending state survives the next head and starts a due reconciliation', async (t) => {
  const time = Date.parse('2026-12-30T00:00:00.000Z');
  t.mock.timers.enable({ apis: ['Date'], now: time });
  let cursor: CommentCursor = { schemaVersion: 1, runnerVersion: 1, pageUrl: listUrl, lastCommentKey: 'native:5' };
  const slots: string[] = [];
  const headPayloads: CommentCursor[] = [];
  let headNumber = 0;
  const cutoff = iso(time - 4 * 86400000);
  const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
  const fetchImpl: typeof fetch = async (input, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const endpoint = new URL(String(input)).pathname.split('/').at(-1);
    const slot = String(body.slotKey);
    if (body.mode === 'preflight') {
      const due = !slot.endsWith(':reconcile') || (cursor.reconciliation?.state !== 'blocked'
        && !!cursor.reconciliation && Date.parse(cursor.reconciliation.nextDueAt) <= Date.now());
      return json({ ok: true, enabled: true, hasWork: due, targets: due ? [{ sourceId: 1, columnId: 2 }] : [] });
    }
    if (body.mode === 'claim') {
      slots.push(slot);
      return json({ ok: true, enabled: true, claims: [{ sourceId: 1, columnId: 2, runId: 'run-' + slot,
        leaseToken: 'lease-' + slot, leaseExpiresAt: iso(Date.now() + 600000), listUrl, currentIssue: 349,
        rules: {}, rulesVersion: 1, cursor, legacyRetentionCutoff: cutoff, reconciliationMigrationAt: iso(Date.now()),
        ...(slot.endsWith(':reconcile') ? { reconciliationStartedAt: iso(Date.now()), reconciliationRetentionCutoff: cutoff } : {}),
        maxPages: 3, maxComments: 50, timeBudgetSeconds: 25, imageAllowedHosts: [] }] });
    }
    if (body.mode === 'lookup') return json({ ok: true, existingComments: [] });
    if (endpoint === 'commit') {
      const proposed = body.cursor as CommentCursor;
      if (!slot.endsWith(':reconcile')) {
        headPayloads.push(proposed);
        // Match the Worker contract. A completed head initializes a pending
        // reconciliation without declaring a traversal end.
        cursor = { ...proposed, reconciliation: cursor.reconciliation ?? {
          version: 1, state: 'pending', nextDueAt: iso(Date.now() + 15 * 60000),
        } };
      } else cursor = proposed;
      return json({ ok: true, status: body.status });
    }
    throw new Error('unexpected request');
  };
  const config: CommentRunnerConfig = { token: 'test', trigger: 'scheduled', workerId: 'test',
    slotKey: 'comments:slot:2026-12-30T00:00:00.000Z' };
  const deps = { fetchImpl, sourceFactory: () => {
    const n = headNumber++;
    return { readPage: async (page: number) => ({ page,
      comments: n === 0 ? [comment(7), comment(5)] : n === 1 ? [comment(8), comment(7)] : [comment(8), comment(7), comment(5)],
      hasNext: false }), close: async () => undefined };
  } };
  const first = await executeCommentRunnerCycle(config, deps);
  assert.equal(first.status, 'completed');
  assert.equal(headPayloads[0].reconciliation, undefined);
  assert.equal(cursor.reconciliation?.state, 'pending');
  assert.equal(cursor.reconciliation?.lastTraversalEndedAt, undefined);
  assert.deepEqual(slots, [config.slotKey]);

  t.mock.timers.setTime(time + 15 * 60000 + 1);
  const next = { ...config, slotKey: 'comments:slot:2026-12-30T00:15:00.000Z' };
  const second = await executeCommentRunnerCycle(next, deps);
  assert.equal(second.status, 'completed');
  assert.equal(headPayloads[1].reconciliation?.state, 'pending');
  assert.equal(headPayloads[1].reconciliation?.lastTraversalEndedAt, undefined);
  assert.deepEqual(slots, [config.slotKey, next.slotKey, next.slotKey + ':reconcile']);
  assert.equal(cursor.lastCommentKey, 'native:8');
  assert.equal(cursor.reconciliation?.state, 'pending');
  assert.equal(cursor.reconciliation?.lastTraversalEndedAt, iso(Date.now()));
});

test('head partial and legacy search preserve the incoming reconciliation state', async () => {
  const time = Date.now();
  const reconciliation = { version: 1 as const, state: 'pending' as const, nextDueAt: iso(time + 900000) };
  const base: CommentCursor = { schemaVersion: 1, runnerVersion: 1, pageUrl: listUrl,
    lastCommentKey: 'native:5', reconciliation };
  const common = { listUrl, maxPages: 1, maxComments: 1, deadline: time + 10000,
    legacyRetentionCutoff: iso(time - 4 * 86400000), lookupKnown: async () => new Map() };
  const partial = await scanRunnerHeadComments({ ...common, cursor: base, readPage: async (page) => ({
    page, comments: [comment(7), comment(6), comment(5)], hasNext: false,
  }) });
  assert.equal(partial.status, 'partial');
  assert.deepEqual(partial.cursor.reconciliation, reconciliation);

  const legacy: CommentCursor = { ...base, updatedAt: iso(time), scan: { page: 1, offset: 0,
    legacy: true, searchingBoundary: true, retentionCutoff: common.legacyRetentionCutoff } };
  const searching = await scanRunnerHeadComments({ ...common, cursor: legacy,
    lookupKnown: async () => new Map([['native:5', { contentHash: 'a'.repeat(64), likeCount: null, imageUrls: [] }]]),
    readPage: async (page) => ({ page, comments: [comment(7)], hasNext: true, nextLastId: '7' }) });
  assert.equal(searching.status, 'partial');
  assert.deepEqual(searching.cursor.reconciliation, reconciliation);
});
