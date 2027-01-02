import assert from 'node:assert/strict';
import test from 'node:test';
import { scanRunnerHeadComments, scanRunnerReconciliation, type CommentCursor, type ScanOptions } from '../src/comment-runner-scan.js';
import { runnerCommentHash, runnerCommentKey, type RunnerComment } from '../src/comment-runner-parser.js';
import { executeCommentRunnerCycle } from '../src/comment-runner.js';
import type { CommentRunnerConfig } from '../src/comment-runner-preflight.mjs';
import { JINNIU_BASE_URL } from '../src/parsing/jinniu-rules.js';

const url = 'https://example.com/pinglun.html';
const start = Date.parse('2026-12-30T00:00:00.000Z');
const iso = (time: number) => new Date(time).toISOString();
const cutoff = iso(start - 4 * 86400000);
function item(id: number, postedAt = iso(start)): RunnerComment {
  return { sourceCommentId: String(id), identityKind: 'native-id', author: 'author', postedAt,
    bodyText: 'body ' + id, category: 'conversation', imageUrls: [], sourceUrl: url };
}
function head(reconciliation?: CommentCursor['reconciliation']): CommentCursor {
  return { schemaVersion: 1, runnerVersion: 1, pageUrl: url, lastCommentKey: 'native:5', reconciliation };
}
function options(cursor: CommentCursor | null, readPage: ScanOptions['readPage']): ScanOptions {
  return { cursor, listUrl: url, maxPages: 3, maxComments: 50, deadline: start + 86400000,
    now: () => start, legacyRetentionCutoff: cutoff, lookupKnown: async () => new Map(), readPage };
}
const pending = () => ({ version: 1 as const, state: 'pending' as const, nextDueAt: iso(start) });

test('head stops after the entire boundary page and preserves independent reconciliation', async () => {
  const cursor = head(pending());
  const result = await scanRunnerHeadComments(options(cursor, async (page) => ({
    page, comments: [item(7), item(5), { ...item(4), replyToSourceCommentId: '5' }],
    hasNext: true, nextLastId: '4',
  })));
  assert.equal(result.status, 'completed');
  assert.equal(result.statistics.pagesScanned, 1);
  assert.equal(result.cursor.lastCommentKey, 'native:7');
  assert.deepEqual(result.comments.map(runnerCommentKey), ['native:7', 'native:5', 'native:4']);
  assert.deepEqual(result.cursor.reconciliation, cursor.reconciliation);
});

test('missing head boundary never promotes a watermark', async () => {
  await assert.rejects(scanRunnerHeadComments(options(head(pending()), async (page) => ({
    page, comments: [item(7)], hasNext: false,
  }))), /comment_head_boundary_missing/);
});

test('new head bootstraps one page without importing expired entries', async () => {
  const result = await scanRunnerHeadComments(options(null, async (page) => ({
    page, comments: [item(7, iso(start - 5 * 86400000))], hasNext: true, nextLastId: '7',
  })));
  assert.equal(result.status, 'completed');
  assert.equal(result.cursor.lastCommentKey, 'native:7');
  assert.equal(result.comments.length, 0);
});

test('legacy traversal restarts at page one with a fresh cutoff; unverified search is retained', async () => {
  const old: CommentCursor = { ...head(), lastCommentKey: 'native:5', updatedAt: iso(start - 1000),
    scan: { page: 2, lastId: '8', lastTop: 3, offset: 1, anchorKey: 'native:7',
      newestKey: 'native:9', newestPostedAt: iso(start), legacy: true, boundarySeen: true,
      boundaryPage: 1, retentionCutoff: cutoff, restartCount: 2 } };
  const currentCutoff = iso(start - 3 * 86400000);
  const result = await scanRunnerHeadComments({ ...options(old, async (page) => ({
    page, comments: [item(10), item(9)], hasNext: true, nextLastId: '9',
  })), legacyRetentionCutoff: currentCutoff, reconciliationMigrationAt: iso(start) });
  assert.equal(result.cursor.lastCommentKey, 'native:10');
  assert.deepEqual(result.cursor.reconciliation?.scan, { page: 1, offset: 0, restartCount: 0 });
  assert.equal(result.cursor.reconciliation?.cycleStartedAt, iso(start));
  assert.equal(result.cursor.reconciliation?.retentionCutoff, currentCutoff);
  assert.equal(result.cursor.reconciliation?.coverageGapBefore, currentCutoff);
  assert.equal(result.cursor.reconciliation?.lastTraversalEndedAt, undefined);
  const searching = { ...old, scan: { ...old.scan!, searchingBoundary: true as const, boundarySeen: undefined } };
  const retained = await scanRunnerHeadComments({ ...options(searching, async (page) => ({
    page, comments: [item(6)], hasNext: true, nextLastId: '6',
  })), maxPages: 1, reconciliationMigrationAt: iso(start),
  lookupKnown: async () => new Map([['native:5', { contentHash: 'a'.repeat(64), likeCount: null, imageUrls: [] }]]) });
  assert.equal(retained.cursor.scan?.legacy, true);
  assert.equal(retained.cursor.reconciliation, undefined);
});

test('migration without a current retention cutoff preserves the old checkpoint', async () => {
  const old: CommentCursor = { ...head(), updatedAt: iso(start - 1000),
    scan: { page: 2, lastId: '8', offset: 1, anchorKey: 'native:7', newestKey: 'native:9',
      legacy: true, boundaryPage: 1, boundarySeen: true, retentionCutoff: cutoff } };
  const result = await scanRunnerHeadComments({ ...options(old, async (page) => ({
    page, comments: [item(7), item(6)], hasNext: true, nextLastId: '6',
  })), maxPages: 1, legacyRetentionCutoff: undefined, reconciliationMigrationAt: iso(start) });
  assert.equal(result.status, 'partial');
  assert.equal(result.cursor.scan?.page, 3);
  assert.equal(result.cursor.scan?.legacy, true);
  assert.equal(result.cursor.reconciliation, undefined);
});

test('611 pages reconcile in bounded slices, preserving head and due time', async () => {
  let time = start;
  let cursor = head(pending());
  let slices = 0;
  const seen = new Set<string>();
  while (slices < 205) {
    const result = await scanRunnerReconciliation({
      ...options(cursor, async (page, lastId) => {
        assert.equal(lastId, page === 1 ? undefined : String(page - 1));
        return { page, comments: [item(10000 - page)], hasNext: page < 611, nextLastId: String(page) };
      }), now: () => time, deadline: time + 10000,
      reconciliationStartedAt: cursor.reconciliation?.cycleStartedAt ?? iso(time),
      reconciliationRetentionCutoff: cutoff,
    });
    slices += 1;
    assert.ok(result.statistics.pagesScanned <= 3);
    assert.ok(result.comments.length <= 50);
    for (const comment of result.comments) {
      assert.equal(seen.has(runnerCommentKey(comment)), false);
      seen.add(runnerCommentKey(comment));
    }
    cursor = result.cursor;
    assert.equal(cursor.lastCommentKey, 'native:5');
    assert.equal(cursor.reconciliation?.nextDueAt, iso(time + 15 * 60000));
    if (cursor.reconciliation?.state === 'pending') break;
    time += 15 * 60000;
  }
  assert.equal(slices, 204);
  assert.equal(seen.size, 611);
  assert.equal(cursor.reconciliation?.lastTraversalEndedAt, iso(time));
});

test('deep cap and missing retention block without promoting head or claiming source end', async () => {
  const cursor = head({ ...pending(), state: 'scanning', cycleStartedAt: iso(start), retentionCutoff: cutoff,
    scan: { page: 10000, lastId: '9999', offset: 0 } });
  const result = await scanRunnerReconciliation({ ...options(cursor, async (page) => ({
    page, comments: [item(9)], hasNext: true, nextLastId: '10000',
  })), reconciliationStartedAt: iso(start), reconciliationRetentionCutoff: cutoff });
  assert.equal(result.cursor.reconciliation?.state, 'blocked');
  assert.equal(result.cursor.reconciliation?.scan?.page, 10000);
  assert.equal(result.cursor.reconciliation?.lastTraversalEndedAt, undefined);
  const blocked = await scanRunnerReconciliation({ ...options(head(pending()), async () => { throw new Error('must not read'); }),
    legacyRetentionCutoff: undefined, reconciliationStartedAt: iso(start) });
  assert.equal(blocked.cursor.reconciliation?.state, 'blocked');
});

test('rollover skips expired comments and records a possible coverage gap', async () => {
  const cursor = head({ ...pending(), state: 'scanning', cycleStartedAt: iso(start), retentionCutoff: cutoff,
    scan: { page: 1, offset: 0 } });
  const result = await scanRunnerReconciliation({ ...options(cursor, async (page) => ({
    page, comments: [item(2, cutoff), item(3)], hasNext: false,
  })), legacyRetentionCutoff: iso(start - 3 * 86400000), reconciliationStartedAt: iso(start),
  reconciliationRetentionCutoff: cutoff });
  assert.deepEqual(result.comments.map(runnerCommentKey), ['native:3']);
  assert.equal(result.cursor.reconciliation?.coverageGapBefore, iso(start - 3 * 86400000));
  assert.equal(result.cursor.reconciliation?.state, 'pending');
});

test('deep slices cannot run before due and bound lookups and examined entries', async () => {
  await assert.rejects(scanRunnerReconciliation(options(head({ ...pending(), nextDueAt: iso(start + 1000) }),
    async () => { throw new Error('must not read'); })), /comment_reconciliation_not_due/);
  const lookups: number[] = [];
  const result = await scanRunnerReconciliation({ ...options(head(pending()), async (page) => ({
    page, comments: Array.from({ length: 300 }, (_, i) => item(i + 1)), hasNext: false,
  })), reconciliationStartedAt: iso(start), reconciliationRetentionCutoff: cutoff,
  lookupKnown: async (keys) => {
    lookups.push(keys.length);
    return new Map(keys.map((key) => [key, { contentHash: runnerCommentHash(item(Number(key.slice(7)))), likeCount: null, imageUrls: [] }]));
  } });
  assert.equal(result.cursor.reconciliation?.state, 'scanning');
  assert.equal(result.comments.length, 0);
  assert.equal(result.cursor.reconciliation?.scan?.offset, 250);
  assert.ok(lookups.every((n) => n <= 50));
});

test('scheduled cycle uses a separate reconciliation slot and lease without replacing the head', async () => {
  const listUrl = JINNIU_BASE_URL + 'pinglun.html';
  const time = Date.now() - 1000;
  const currentCutoff = iso(time - 4 * 86400000);
  let cursor: CommentCursor = { schemaVersion: 1, runnerVersion: 1, pageUrl: listUrl, lastCommentKey: 'native:5',
    reconciliation: { version: 1, state: 'pending', nextDueAt: iso(time) } };
  const slots: string[] = [];
  const commits: Array<Record<string, unknown>> = [];
  const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
  const fetchImpl: typeof fetch = async (input, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const endpoint = new URL(String(input)).pathname.split('/').at(-1);
    const slot = String(body.slotKey);
    if (body.mode === 'preflight') return json({ ok: true, enabled: true, hasWork: true, targets: [{ sourceId: 1, columnId: 2 }] });
    if (body.mode === 'claim') {
      slots.push(slot);
      return json({ ok: true, enabled: true, claims: [{ sourceId: 1, columnId: 2, runId: 'run-' + slot,
        leaseToken: 'lease-' + slot, leaseExpiresAt: iso(Date.now() + 600000), listUrl, currentIssue: 349,
        rules: {}, rulesVersion: 1, cursor, legacyRetentionCutoff: currentCutoff,
        reconciliationStartedAt: iso(time), reconciliationRetentionCutoff: currentCutoff,
        reconciliationMigrationAt: iso(time), maxPages: 3, maxComments: 50, timeBudgetSeconds: 25, imageAllowedHosts: [] }] });
    }
    if (body.mode === 'lookup') return json({ ok: true, existingComments: [] });
    if (endpoint === 'commit') {
      assert.equal(body.leaseToken, 'lease-' + slot);
      commits.push(body);
      cursor = body.cursor as CommentCursor;
      return json({ ok: true, status: body.status });
    }
    throw new Error('unexpected request');
  };
  const config: CommentRunnerConfig = { token: 'test', trigger: 'scheduled',
    slotKey: 'comments:slot:2026-12-30T00:00:00.000Z', workerId: 'test' };
  let sources = 0;
  const result = await executeCommentRunnerCycle(config, { fetchImpl, sourceFactory: () => {
    const isHead = sources++ === 0;
    return { readPage: async (page) => isHead
      ? { page, comments: [{ ...item(7), sourceUrl: listUrl }, { ...item(5), sourceUrl: listUrl }], hasNext: true, nextLastId: '5' }
      : { page, comments: [{ ...item(100 - page), sourceUrl: listUrl }], hasNext: true, nextLastId: String(page) },
    close: async () => undefined };
  } });
  assert.equal(result.status, 'partial');
  assert.deepEqual(slots, [config.slotKey, config.slotKey + ':reconcile']);
  assert.equal(commits.length, 2);
  assert.equal(cursor.lastCommentKey, 'native:7');
  assert.equal(cursor.reconciliation?.state, 'scanning');
  assert.equal(cursor.reconciliation?.scan?.page, 4);
});


test('a deep historical scan processes new first-page arrivals without moving either historical watermark', async () => {
  const cursor: CommentCursor = { ...head({ ...pending(), state: 'scanning', cycleStartedAt: iso(start), retentionCutoff: cutoff,
    scan: { page: 33, lastId: '61', offset: 0 } }),
    scan: { page: 234, lastId: '51', offset: 1, anchorKey: 'native:50', newestKey: 'native:90',
      newestPostedAt: iso(start - 3600000), retentionCutoff: cutoff, restartCount: 2 } };
  const known = new Map<string, { contentHash: string; likeCount: null; imageUrls: string[] }>();
  const remember = (comment: RunnerComment) => known.set(runnerCommentKey(comment), { contentHash: runnerCommentHash(comment), likeCount: null, imageUrls: [] });
  remember(item(90));
  let newest = [item(101), item(90)];
  const seenPages: number[] = [];
  const readPage: ScanOptions['readPage'] = async (page, lastId) => {
    seenPages.push(page);
    if (page === 1) return { page, comments: newest, hasNext: true, nextLastId: '90' };
    assert.equal(page, 234); assert.equal(lastId, '51');
    return { page, comments: [item(50), item(5)], hasNext: true, nextLastId: '5' };
  };
  const run = (value: CommentCursor) => scanRunnerHeadComments({ ...options(value, readPage),
    lookupKnown: async keys => new Map(keys.flatMap(key => known.has(key) ? [[key, known.get(key)!] as const] : [])) });
  const first = await run(cursor);
  assert.deepEqual(seenPages, [1]);
  assert.deepEqual(first.comments.map(runnerCommentKey), ['native:101']);
  assert.equal(first.status, 'partial');
  assert.deepEqual(first.cursor.scan, cursor.scan);
  assert.deepEqual(first.cursor.reconciliation, cursor.reconciliation);
  assert.equal(first.cursor.lastCommentKey, 'native:5');
  assert.deepEqual(first.cursor.freshHead, { version: 1, newestKey: 'native:101', newestPostedAt: iso(start), checkedAt: iso(start), pageComplete: true });
  first.comments.forEach(remember);
  newest = [item(102), item(101), item(90)];
  const second = await run(first.cursor);
  assert.deepEqual(second.comments.map(runnerCommentKey), ['native:102']);
  assert.equal(second.statistics.discovered, 3);
  assert.equal(second.statistics.deduplicated, 2);
  assert.deepEqual(second.cursor.scan, cursor.scan);
  second.comments.forEach(remember);
  const deep = await run(second.cursor);
  assert.deepEqual(seenPages, [1, 1, 1, 234]);
  assert.equal(deep.status, 'completed');
  assert.equal(deep.statistics.pagesScanned, 2);
  assert.equal(deep.statistics.discovered, deep.comments.length + deep.statistics.deduplicated);
  assert.deepEqual(deep.comments.map(runnerCommentKey), ['native:5']);
  assert.equal(deep.cursor.lastCommentKey, 'native:90'); // no promotion of a mere first-page observation
  assert.equal(deep.cursor.freshHead?.newestKey, 'native:102');
  assert.deepEqual(deep.cursor.reconciliation, cursor.reconciliation);
});

test('fresh page budget remains partial; newly inserted comments ahead of that page are never skipped', async () => {
  const old: CommentCursor = { ...head(pending()), scan: { page: 20, lastId: '60', offset: 0,
    newestKey: 'native:90', newestPostedAt: iso(start - 1000), retentionCutoff: cutoff } };
  const known = new Map<string, { contentHash: string; likeCount: null; imageUrls: string[] }>();
  let values = [105,104,103,102,101,90].map(n => item(n));
  const run = (cursor: CommentCursor) => scanRunnerHeadComments({ ...options(cursor, async page => {
    assert.equal(page, 1); return { page, comments: values, hasNext: true, nextLastId: '90' };
  }), maxComments: 2, lookupKnown: async keys => new Map(keys.flatMap(key => known.has(key) ? [[key, known.get(key)!] as const] : [])) });
  const first = await run(old);
  assert.deepEqual(first.comments.map(runnerCommentKey), ['native:105','native:104']);
  assert.equal(first.cursor.freshHead?.pageComplete, false);
  assert.deepEqual(first.cursor.scan, old.scan);
  first.comments.forEach(c => known.set(runnerCommentKey(c), { contentHash: runnerCommentHash(c), likeCount: null, imageUrls: [] }));
  values = [item(106), ...values];
  const second = await run(first.cursor);
  assert.deepEqual(second.comments.map(runnerCommentKey), ['native:106','native:103']);
  assert.equal(second.cursor.freshHead?.newestKey, 'native:106');
  assert.deepEqual(second.cursor.scan, old.scan);
});

test('fresh source and historical failures cannot become successful collection', async () => {
  const old: CommentCursor = { ...head(pending()), scan: { page: 234, lastId: '60', offset: 0,
    newestKey: 'native:90', newestPostedAt: iso(start - 1000), retentionCutoff: cutoff } };
  const before = JSON.stringify(old);
  await assert.rejects(scanRunnerHeadComments(options(old, async () => { throw new Error('source_head_failed'); })), /source_head_failed/);
  await assert.rejects(scanRunnerHeadComments({ ...options(old, async page => {
    if (page === 1) return { page, comments: [item(90)], hasNext: true, nextLastId: '90' };
    throw new Error('old_anchor_failed');
  }),lookupKnown: async () => new Map([['native:90', { contentHash: runnerCommentHash(item(90)), likeCount: null, imageUrls: [] }]]) }), /old_anchor_failed/);
  assert.equal(JSON.stringify(old), before);
});

test('a deep bookmark does not treat pinned old posts as newest', async () => {
  const old: CommentCursor = { ...head(pending()), scan: { page: 234, lastId: '91', offset: 3, anchorKey: 'native:90',
    newestKey: 'native:95', newestPostedAt: iso(start - 1000), retentionCutoff: cutoff } };
  const pinned = item(95, iso(start - 1000));
  const newer = item(99, iso(start));
  const result = await scanRunnerHeadComments({ ...options(old, async page => ({ page, comments: [pinned, newer, item(90, iso(start - 2000))], hasNext: true, nextLastId: '90' })),
    lookupKnown: async keys => new Map(keys.filter(key => key !== 'native:99').map(key => { const c = key === 'native:95' ? pinned : item(90, iso(start - 2000)); return [key, { contentHash: runnerCommentHash(c), likeCount: null, imageUrls: [] }]; })) });
  assert.deepEqual(result.comments.map(runnerCommentKey), ['native:99']);
  assert.equal(result.cursor.freshHead?.newestKey, 'native:99');
  assert.equal(result.cursor.freshHead?.newestPostedAt, iso(start));
  assert.deepEqual(result.cursor.scan, old.scan);
});