import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { executeCommentRunner, parseCommentClaim, type CommentClaim } from '../src/comment-runner.js';
import { JINNIU_BASE_URL } from '../src/parsing/jinniu-rules.js';
import type { CommentRunnerConfig } from '../src/comment-runner-preflight.mjs';

const config: CommentRunnerConfig = {
  token: 'private-token', trigger: 'scheduled', slotKey: 'comments:slot:test', workerId: 'test',
};
const target = { sourceId: 1, columnId: 2 };
const claim: CommentClaim = {
  ...target, runId: 'run', leaseToken: 'private-lease', leaseExpiresAt: new Date(Date.now() + 600000).toISOString(),
  listUrl: JINNIU_BASE_URL + 'pinglun.html', currentIssue: 349, rules: {}, rulesVersion: 1, cursor: null,
  legacyRetentionCutoff: '2020-01-01T00:00:00.000Z',
  maxPages: 3, maxComments: 50, timeBudgetSeconds: 25, imageAllowedHosts: [],
};
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

function harness(handle: (endpoint: string, body: Record<string, unknown>) => Response | Promise<Response> | undefined) {
  const calls: Array<{ endpoint: string; body: Record<string, unknown> }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const endpoint = new URL(String(input)).pathname.split('/').at(-1)!;
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ endpoint, body });
    const response = await handle(endpoint, body);
    if (response) return response;
    if (body.mode === 'preflight') return json({ ok: true, enabled: true, hasWork: true, targets: [target] });
    if (body.mode === 'claim') return json({ ok: true, enabled: true, claims: [claim] });
    if (body.mode === 'lookup') return json({ ok: true, existingComments: [] });
    if (endpoint === 'fail') return json({ ok: true });
    if (endpoint === 'commit') return json({ ok: true, status: 'completed' });
    throw new Error('unexpected request');
  };
  return { fetchImpl, calls };
}

const sourceFactory = () => ({
  readPage: async () => ({ page: 1, comments: [], hasNext: false }), close: async () => undefined,
});

test('claim accepts only a canonical past retention cutoff', () => {
  const cutoff = '2020-01-01T00:00:00.000Z';
  assert.equal(parseCommentClaim({ ...claim, legacyRetentionCutoff: cutoff }, target).legacyRetentionCutoff, cutoff);
  for (const invalid of ['2020-01-01', 'not-a-date', '9999-01-01T00:00:00.000Z', 123]) {
    assert.throws(() => parseCommentClaim({ ...claim, legacyRetentionCutoff: invalid }, target));
  }
});

test('claim failures retain a safe stage and HTTP code without accessing the source', async () => {
  const { fetchImpl, calls } = harness((_endpoint, body) => body.mode === 'claim' ? json({ error: 'private-token' }, 403) : undefined);
  const result = await executeCommentRunner(config, { fetchImpl, sourceFactory: () => { throw new Error('must not run'); } });
  assert.deepEqual(result, { status: 'failed', completed: 0, partial: 0, failed: 1,
    failures: [{ stage: 'claim', code: 'control_plane_http_403' }] });
  assert.equal(calls.length, 2);
});

test('scan reports the known server config error and releases the lease', async () => {
  const { fetchImpl, calls } = harness(() => undefined);
  const result = await executeCommentRunner(config, { fetchImpl, sourceFactory: () => ({
    readPage: async () => { throw new Error('invalid_comment_server_config'); }, close: async () => undefined,
  }) });
  assert.deepEqual(result.failures, [{ stage: 'scan', code: 'invalid_comment_server_config' }]);
  assert.equal(calls.at(-1)?.endpoint, 'fail');
  assert.equal(calls.at(-1)?.body.error, 'invalid_comment_server_config');
  assert.equal(calls.at(-1)?.body.retryable, true);
  assert.ok(!calls.some((call) => call.endpoint === 'commit'));
});

test('untrusted messages and code-shaped secrets never enter diagnostics or fail reports', async () => {
  for (const message of ['Bearer private-token https://secret.example/comment text', 'invalid_comment_private_token']) {
    const { fetchImpl, calls } = harness(() => undefined);
    const result = await executeCommentRunner(config, { fetchImpl, sourceFactory: () => ({
      readPage: async () => { throw new Error(message); }, close: async () => undefined,
    }) });
    assert.deepEqual(result.failures, [{ stage: 'scan', code: 'comment_source_failed' }]);
    assert.equal(calls.at(-1)?.body.error, 'comment_source_failed');
    assert.ok(!JSON.stringify(result).includes(message));
  }
});

test('lookup and lease release failures remain distinguishable', async () => {
  const { fetchImpl } = harness((endpoint, body) => {
    if (body.mode === 'lookup') return json({ error: 'private-token' }, 503);
    if (endpoint === 'fail') return json({}, 401);
    return undefined;
  });
  const result = await executeCommentRunner(config, { fetchImpl, sourceFactory: () => ({
    readPage: async () => ({ page: 1, comments: [{ sourceCommentId: '1', identityKind: 'native-id', author: 'private',
      postedAt: '2026-12-30T00:00:00.000Z', bodyText: 'private text', category: 'current-lottery', imageUrls: [],
      sourceUrl: claim.listUrl }], hasNext: false }), close: async () => undefined,
  }) });
  assert.equal(result.failed, 1);
  assert.deepEqual(result.failures, [{ stage: 'fail', code: 'control_plane_http_401' },
    { stage: 'scan', code: 'control_plane_http_503' }]);
  assert.ok(!JSON.stringify(result).includes('private'));
});

test('commit rejection is reported and ambiguous commits replay identically without failing the lease', async () => {
  const rejected = harness((endpoint) => endpoint === 'commit' ? json({}, 409) : undefined);
  const result = await executeCommentRunner(config, { fetchImpl: rejected.fetchImpl, sourceFactory });
  assert.deepEqual(result.failures, [{ stage: 'commit', code: 'control_plane_http_409' }]);
  assert.equal(rejected.calls.at(-1)?.body.error, 'comment_commit_http_409');
  assert.equal(rejected.calls.at(-1)?.body.retryable, false);

  const ambiguous = harness((endpoint) => endpoint === 'commit' ? json({}, 503) : undefined);
  const failed = await executeCommentRunner(config, { fetchImpl: ambiguous.fetchImpl, sourceFactory });
  assert.deepEqual(failed.failures, [{ stage: 'commit', code: 'control_plane_http_503' }]);
  const commits = ambiguous.calls.filter((call) => call.endpoint === 'commit');
  assert.equal(commits.length, 2);
  assert.deepEqual(commits[0].body, commits[1].body);
  assert.ok(!ambiguous.calls.some((call) => call.endpoint === 'fail'));
});

test('preflight failure is sanitized and CLI reports config failures with a nonzero exit', async () => {
  const fetchImpl: typeof fetch = async () => { throw new Error('private-token https://secret.example'); };
  await assert.rejects(executeCommentRunner(config, { fetchImpl }), (error: unknown) =>
    error instanceof Error && error.message === 'control_plane_unavailable');
  const cli = fileURLToPath(new URL('../src/comment-runner.js', import.meta.url));
  const child = spawnSync(process.execPath, [cli], { encoding: 'utf8', env: {
    ...process.env, COMMENT_RUNNER_ENABLED: 'true', COLLECTOR_API_BASE_URL: 'https://private.example',
    COLLECTOR_INGEST_TOKEN: 'test-token',
  } });
  assert.equal(child.status, 1);
  assert.deepEqual(JSON.parse(child.stderr), { status: 'failed', failures: [{ stage: 'config', code: 'invalid_control_plane_origin' }] });
  assert.ok(!(child.stdout + child.stderr).includes('private'));
});
