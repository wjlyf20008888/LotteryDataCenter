import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_FLAT_COMMENT_PAGE, parseRunnerCommentPage, runnerCommentHash, runnerCommentKey, type RunnerComment } from '../src/comment-runner-parser.js';
import { scanRunnerComments, type CommentCursor, type KnownComment, type ScanOptions } from '../src/comment-runner-scan.js';

const listUrl = 'https://source.example/pinglun.html';
const now = Date.parse('2026-12-30T12:00:00.000Z');
const cutoff = '2026-12-26T16:00:00.000Z'; // Beijing midnight, four retained calendar days.
function comment(id: number, postedAt = '2026-12-30T00:00:00.000Z'): RunnerComment {
  return { sourceCommentId: String(id), identityKind: 'native-id', author: 'author', postedAt,
    bodyText: 'comment ' + id, category: 'conversation', imageUrls: [], sourceUrl: listUrl };
}
function setup(pages: RunnerComment[][], known: RunnerComment[] = []) {
  const calls: number[] = [];
  const stored = new Map<string, KnownComment>(known.map((item) => [runnerCommentKey(item), {
    contentHash: runnerCommentHash(item), likeCount: null, imageUrls: [],
  }]));
  const options: Omit<ScanOptions, 'cursor'> = {
    listUrl, maxPages: 2, maxComments: 50, deadline: now + 10000, now: () => now,
    readPage: async (page) => {
      calls.push(page);
      const items = pages[page - 1];
      assert.ok(items, 'unexpected page');
      return { page, comments: items, hasNext: page < pages.length, nextLastId: items.at(-1)?.sourceCommentId };
    },
    lookupKnown: async (keys) => new Map(keys.flatMap((key) => stored.has(key) ? [[key, stored.get(key)!] as const] : [])),
  };
  return { options, calls };
}
const legacy = (key?: string): CommentCursor => ({ schemaVersion: 1, pageUrl: listUrl, lastCommentKey: key });

test('legacy migration verifies the saved boundary and stops without visiting older pages', async () => {
  const boundary = comment(3);
  const { options, calls } = setup([[comment(5), comment(4)], [boundary, comment(2)], [comment(1)]], [comment(4), boundary]);
  const search = await scanRunnerComments({ ...options, cursor: legacy('native:3'), maxPages: 1 });
  assert.equal(search.cursor.scan?.searchingBoundary, true);
  assert.deepEqual(search.comments, []);
  const verified = await scanRunnerComments({ ...options, cursor: search.cursor, maxPages: 1 });
  assert.equal(verified.cursor.scan?.boundaryPage, 2);
  assert.deepEqual(verified.comments, []);
  const first = await scanRunnerComments({ ...options, cursor: verified.cursor, maxPages: 1 });
  assert.equal(first.status, 'partial');
  assert.equal(first.cursor.lastCommentKey, 'native:3');
  assert.equal(first.cursor.scan?.legacy, true);
  assert.deepEqual(first.comments.map(runnerCommentKey), ['native:5']);
  const second = await scanRunnerComments({ ...options, cursor: first.cursor });
  assert.equal(second.status, 'completed');
  assert.equal(second.cursor.lastCommentKey, 'native:5');
  assert.deepEqual(second.comments.map(runnerCommentKey), []);
  assert.deepEqual(calls, [1, 2, 1, 2]);
});

test('a known row alone cannot replace the saved boundary or hide a gap', async () => {
  const { options, calls } = setup([[comment(5), comment(4)], [comment(3), comment(2)]], [comment(4), comment(1)]);
  await assert.rejects(scanRunnerComments({ ...options, cursor: legacy('native:1') }), /comment_legacy_source_boundary_missing/);
  assert.deepEqual(calls, [1, 2]);
  const missing = setup([[comment(1)]]);
  await assert.rejects(scanRunnerComments({ ...missing.options, cursor: legacy('native:1') }), /comment_legacy_key_not_stored/);
});

test('missing boundary and retention policy fails before accessing the source', async () => {
  const { options, calls } = setup([[comment(1)]]);
  for (const cursor of [null, legacy()]) {
    await assert.rejects(scanRunnerComments({ ...options, cursor }), /comment_legacy_scope_missing/);
  }
  await assert.rejects(scanRunnerComments({ ...options, cursor: legacy('unrecognized') }), /comment_legacy_key_invalid/);
  assert.deepEqual(calls, []);
});

test('retention skips expired content, preserves the cutoff across slots and handles unordered timestamps', async () => {
  const old = comment(4, '2026-12-26T15:59:59.999Z');
  const edge = comment(3, cutoff);
  const { options, calls } = setup([[old, comment(5)], [edge, comment(2, '2026-12-26T15:00:00.000Z')]]);
  const first = await scanRunnerComments({ ...options, cursor: null, legacyRetentionCutoff: cutoff, maxPages: 1 });
  assert.equal(first.status, 'partial');
  assert.equal(first.cursor.scan?.retentionCutoff, cutoff);
  assert.deepEqual(first.comments.map(runnerCommentKey), ['native:5']);
  assert.equal(first.statistics.discovered, 1);
  const second = await scanRunnerComments({ ...options, cursor: first.cursor, legacyRetentionCutoff: '2026-12-27T16:00:00.000Z' });
  assert.equal(second.status, 'completed');
  assert.deepEqual(second.comments.map(runnerCommentKey), []);
  assert.equal(second.statistics.discovered, 0);
  assert.deepEqual(calls, [1, 2]);
});

test('a known legacy boundary cannot hide missing retained comments behind it', async () => {
  const boundary = comment(4);
  const { options, calls } = setup([[comment(5), boundary], [comment(3), comment(2, '2026-12-26T15:00:00.000Z')]], [boundary]);
  const search = await scanRunnerComments({ ...options, cursor: legacy('native:4'), legacyRetentionCutoff: cutoff });
  const result = await scanRunnerComments({ ...options, cursor: search.cursor, legacyRetentionCutoff: cutoff });
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.comments.map(runnerCommentKey), ['native:5', 'native:3']);
  assert.deepEqual(calls, [1, 1, 2]);
});

test('normal scans do not reinsert expired comments after the saved boundary disappears', async () => {
  const { options, calls } = setup([[comment(5)], [comment(4, '2026-12-26T15:00:00.000Z'), comment(3, cutoff)]]);
  const cursor: CommentCursor = { schemaVersion: 1, runnerVersion: 1, pageUrl: listUrl, lastCommentKey: 'native:99' };
  const first = await scanRunnerComments({ ...options, cursor, legacyRetentionCutoff: cutoff, maxPages: 1 });
  assert.equal(first.status, 'partial');
  assert.equal(first.cursor.scan?.retentionCutoff, cutoff);
  const second = await scanRunnerComments({ ...options, cursor: first.cursor, legacyRetentionCutoff: cutoff });
  assert.equal(second.status, 'completed');
  assert.deepEqual(second.comments.map(runnerCommentKey), ['native:3']);
  assert.deepEqual(calls, [1, 2]);
});

test('normal scans also stop at the persistent fallback limit when the boundary is missing', async () => {
  const { options, calls } = setup(Array.from({ length: 101 }, (_, i) => [comment(1000 - i, '2026-12-26T15:00:00.000Z')]));
  let cursor: CommentCursor = { schemaVersion: 1, runnerVersion: 1, pageUrl: listUrl, lastCommentKey: 'native:1' };
  for (let i = 0; i < 33; i += 1) {
    const result = await scanRunnerComments({ ...options, cursor, maxPages: 3, legacyRetentionCutoff: cutoff });
    assert.equal(result.status, 'partial');
    assert.deepEqual(result.comments, []);
    cursor = result.cursor;
  }
  await assert.rejects(scanRunnerComments({ ...options, cursor, legacyRetentionCutoff: cutoff }), /comment_resume_anchor_missing/);
  assert.equal(cursor.scan?.page, 100);
  assert.equal(Math.max(...calls), 100);
});

test('missing or invalid persisted retention metadata fails closed', async () => {
  const { options } = setup([[comment(5)], [comment(4)]]);
  const first = await scanRunnerComments({ ...options, cursor: null, legacyRetentionCutoff: cutoff, maxPages: 1 });
  const broken: CommentCursor = { ...first.cursor, scan: { ...first.cursor.scan!, retentionCutoff: undefined } };
  await assert.rejects(scanRunnerComments({ ...options, cursor: broken, legacyRetentionCutoff: cutoff }), /comment_legacy_retention_unverified/);
  for (const invalid of ['invalid', '2027-01-01T00:00:00.000Z']) {
    await assert.rejects(scanRunnerComments({ ...options, cursor: null, legacyRetentionCutoff: invalid }), /comment_legacy_retention_unverified/);
  }
  const invalidDate = setup([[comment(1, '')]]);
  await assert.rejects(scanRunnerComments({ ...invalidDate.options, cursor: null, legacyRetentionCutoff: cutoff }), /comment_legacy_retention_unverified/);
});

test('the migration page cap applies across continuations and never marks an unverified scan complete', async () => {
  const pages = Array.from({ length: 101 }, (_, i) => [comment(1000 - i)]);
  const { options, calls } = setup(pages);
  let cursor = legacy();
  for (let i = 0; i < 33; i += 1) {
    const result = await scanRunnerComments({ ...options, cursor, maxPages: 3, legacyRetentionCutoff: cutoff });
    assert.equal(result.status, 'partial');
    cursor = result.cursor;
  }
  await assert.rejects(scanRunnerComments({ ...options, cursor, maxPages: 2, legacyRetentionCutoff: cutoff }), /comment_legacy_collection_limit/);
  assert.equal(cursor.scan?.page, 100);
  assert.equal(Math.max(...calls), 100);
  await assert.rejects(scanRunnerComments({ ...options, cursor: { ...cursor, scan: { page: 101, offset: 0, legacy: true, retentionCutoff: cutoff } }, legacyRetentionCutoff: cutoff }), /comment_legacy_collection_limit/);
});

test('retention scans can complete beyond ten pages in both modes', async () => {
  const { options } = setup(Array.from({ length: 15 }, (_, i) => [comment(1000 - i)]));
  for (const initial of [legacy(), { schemaVersion: 1, runnerVersion: 1, pageUrl: listUrl, lastCommentKey: 'native:1' } as CommentCursor]) {
    let cursor = initial;
    let completed = false;
    for (let i = 0; i < 5; i += 1) {
      const result = await scanRunnerComments({ ...options, cursor, maxPages: 10, legacyRetentionCutoff: cutoff });
      assert.ok(result.statistics.pagesScanned <= 3);
      cursor = result.cursor;
      if (result.status === 'completed') { completed = true; break; }
    }
    assert.equal(completed, true);
  }
});

test('unchanged and expired entries use the examination budget without writes or oversized lookups', async () => {
  const items = Array.from({ length: 300 }, (_, i) => comment(i + 1, i < 100 ? '2026-12-26T15:00:00.000Z' : undefined));
  const { options } = setup([items], items.slice(100, 230));
  const sizes: number[] = [];
  const prepared: string[] = [];
  const lookupKnown: NonNullable<ScanOptions['lookupKnown']> = async (keys) => {
    sizes.push(keys.length);
    return options.lookupKnown!(keys);
  };
  const prepareComment = async (item: RunnerComment) => { prepared.push(runnerCommentKey(item)); return true; };
  const first = await scanRunnerComments({ ...options, cursor: null, legacyRetentionCutoff: cutoff, lookupKnown, prepareComment });
  assert.equal(first.status, 'partial');
  assert.equal(first.cursor.scan?.offset, 250);
  assert.equal(first.comments.length, 20);
  const second = await scanRunnerComments({ ...options, cursor: first.cursor, legacyRetentionCutoff: cutoff, lookupKnown, prepareComment });
  assert.equal(second.status, 'completed');
  assert.equal(second.comments.length, 50);
  assert.equal(prepared.length, 70);
  assert.ok(sizes.every((size) => size > 0 && size <= 50));
});

test('a verified deep boundary allows more than ten pages with bounded writes per slot', async () => {
  const boundary = comment(1);
  const pages = Array.from({ length: 13 }, (_, i) => [i === 12 ? boundary : comment(100 - i)]);
  const { options } = setup(pages, [boundary]);
  let cursor = legacy('native:1');
  let result;
  for (let i = 0; i < 20; i += 1) {
    result = await scanRunnerComments({ ...options, cursor, maxPages: 2 });
    assert.ok(result.statistics.pagesScanned <= 2);
    cursor = result.cursor;
    if (result.status === 'completed') break;
  }
  assert.equal(result?.status, 'completed');
  assert.equal(cursor.lastCommentKey, 'native:100');
});

test('more than 100 flattened replies resume in batches of 50 without gaps', async () => {
  const reply = (id: number) => ({ id, username: 'author', time: now / 1000, content: 'comment ' + id });
  const payload = 'codexCommentResponse(' + JSON.stringify({ page: 1, page_total: 1,
    data: [{ ...reply(1), reference_data: Array.from({ length: 120 }, (_, i) => reply(i + 2)) }] }) + ')';
  const page = parseRunnerCommentPage(payload, listUrl, 349, [], 1);
  assert.equal(page.comments.length, 121);
  const { options } = setup([page.comments]);
  let cursor: CommentCursor | null = null;
  const emitted: string[] = [];
  for (let i = 0; i < 3; i += 1) {
    const result = await scanRunnerComments({ ...options, cursor, legacyRetentionCutoff: cutoff });
    assert.ok(result.comments.length <= 50);
    emitted.push(...result.comments.map(runnerCommentKey));
    cursor = result.cursor;
    if (i === 2) assert.equal(result.status, 'completed');
  }
  assert.equal(emitted.length, 121);
  assert.equal(new Set(emitted).size, 121);
});

test('flat page and byte limits fail before processing', async () => {
  const { options } = setup([Array.from({ length: MAX_FLAT_COMMENT_PAGE + 1 }, (_, i) => comment(i + 1))]);
  await assert.rejects(scanRunnerComments({ ...options, cursor: null, legacyRetentionCutoff: cutoff }), /comment_flat_page_limit_exceeded/);
  const payload = 'codexCommentResponse(' + JSON.stringify({ page: 1, page_total: 1,
    data: [{ reference_data: Array(MAX_FLAT_COMMENT_PAGE).fill({}) }] }) + ')';
  assert.throws(() => parseRunnerCommentPage(payload, listUrl, 349, [], 1), /comment_flat_page_limit_exceeded/);
  assert.throws(() => parseRunnerCommentPage('x'.repeat(8 * 1024 * 1024 + 1), listUrl, 349, [], 1), /comment_response_limit_exceeded/);
});

test('a moving page restarts from the head and deduplicates committed comments', async () => {
  let source = Array.from({ length: 70 }, (_, i) => comment(100 - i));
  const stored = new Map<string, KnownComment>();
  const written: string[] = [];
  const { options } = setup([]);
  const scanOptions = { ...options, maxPages: 1, legacyRetentionCutoff: cutoff,
    readPage: async (page: number) => ({ page, comments: source, hasNext: false }),
    lookupKnown: async (keys: string[]) => new Map(keys.flatMap((key) => stored.has(key) ? [[key, stored.get(key)!] as const] : [])),
  };
  let cursor: CommentCursor | null = null;
  const run = async () => {
    const result = await scanRunnerComments({ ...scanOptions, cursor });
    for (const item of result.comments) {
      const key = runnerCommentKey(item);
      assert.ok(!stored.has(key), 'duplicate write');
      written.push(key);
      stored.set(key, { contentHash: runnerCommentHash(item), likeCount: null, imageUrls: [] });
    }
    cursor = JSON.parse(JSON.stringify(result.cursor)) as CommentCursor;
    return result;
  };
  assert.equal((await run()).status, 'partial');
  source = [comment(101), ...source.filter((item) => item.sourceCommentId !== '51')];
  const restarted = await run();
  assert.equal(restarted.status, 'partial');
  assert.equal(restarted.cursor.scan?.restartCount, 1);
  assert.equal(restarted.cursor.scan?.retentionCutoff, cutoff);
  let completed = false;
  for (let i = 0; i < 4; i += 1) {
    if ((await run()).status === 'completed') { completed = true; break; }
  }
  assert.equal(completed, true);
  assert.equal(written.length, 71);
  assert.equal(new Set(written).size, written.length);
});

test('restart count survives serialization and fails after three shifts', async () => {
  const { options } = setup([[comment(5), comment(4)]]);
  const cursor: CommentCursor = { schemaVersion: 1, runnerVersion: 1, pageUrl: listUrl, lastCommentKey: 'native:1',
    scan: { page: 1, offset: 1, anchorKey: 'native:99', restartCount: 2, retentionCutoff: cutoff } };
  const restarted = await scanRunnerComments({ ...options, cursor, maxPages: 1, legacyRetentionCutoff: cutoff });
  assert.equal(restarted.status, 'partial');
  assert.equal(restarted.cursor.scan?.restartCount, 3);
  assert.equal(restarted.cursor.scan?.offset, 0);
  const shifted: CommentCursor = JSON.parse(JSON.stringify(restarted.cursor));
  shifted.scan = { ...shifted.scan!, offset: 1, anchorKey: 'native:99' };
  await assert.rejects(scanRunnerComments({ ...options, cursor: shifted, legacyRetentionCutoff: cutoff }), /comment_resume_anchor_missing/);
  await assert.rejects(scanRunnerComments({ ...options, cursor: { ...shifted, scan: { ...shifted.scan, restartCount: 4 } } }), /invalid_comment_scan/);
  await assert.rejects(scanRunnerComments({ ...options, cursor, lookupKnown: undefined }), /comment_resume_anchor_missing/);
});
