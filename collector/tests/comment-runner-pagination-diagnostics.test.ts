import assert from 'node:assert/strict';
import test from 'node:test';
import { parseRunnerCommentPage } from '../src/comment-runner-parser.js';
import { executeCommentRunner, type CommentClaim } from '../src/comment-runner.js';
import type { CommentRunnerConfig } from '../src/comment-runner-preflight.mjs';
import { JINNIU_BASE_URL } from '../src/parsing/jinniu-rules.js';

const listUrl = JINNIU_BASE_URL + 'pinglun.html';
const jsonp = (fields: Record<string, unknown>) => 'codexCommentResponse(' + JSON.stringify({ data: [], ...fields }) + ')';
const cases = [
  [{ page: 1 }, 1, 'invalid_comment_pagination_total_missing'],
  [{ page: 'bad', page_total: 3 }, 1, 'invalid_comment_pagination_page_invalid'],
  [{ page_total: 3 }, 2, 'invalid_comment_pagination_page_missing'],
  [{ page: 1, page_total: 3 }, 2, 'invalid_comment_pagination_page_behind'],
  [{ page: 3, page_total: 3 }, 2, 'invalid_comment_pagination_page_ahead'],
  [{ page: 1, page_total: 'bad' }, 1, 'invalid_comment_pagination_total_invalid'],
  [{ page: 1, page_total: 10001 }, 1, 'invalid_comment_pagination_total_range'],
  [{ page: 2, page_total: 1 }, 2, 'invalid_comment_pagination_total_before_page'],
] as const;

test('pagination rejection identifies the failed invariant without source values', () => {
  for (const [fields, expected, code] of cases) {
    assert.throws(() => parseRunnerCommentPage(jsonp(fields), listUrl, 349, [], expected),
      (error: unknown) => error instanceof Error && error.message === code);
  }
});

test('valid empty and numeric-string pagination retain existing behavior', () => {
  assert.equal(parseRunnerCommentPage(jsonp({ page: 1, page_total: 0 }), listUrl, 349, [], 1).hasNext, false);
  assert.equal(parseRunnerCommentPage(jsonp({ page: '2', page_total: '3',
    data: [{ id: 1, username: 'test', time: 1700000000, content: 'test' }] }), listUrl, 349, [], 2).hasNext, true);
  assert.equal(parseRunnerCommentPage(jsonp({ page_total: 1 }), listUrl, 349, [], 1).page, 1);
});

test('runner reports only the allowlisted pagination code and releases the lease', async () => {
  const target = { sourceId: 1, columnId: 2 };
  const config: CommentRunnerConfig = { token: 'test-only', trigger: 'scheduled', slotKey: 'comments:slot:test', workerId: 'test' };
  const claim: CommentClaim = { ...target, runId: 'test-run', leaseToken: 'test-lease',
    leaseExpiresAt: new Date(Date.now() + 600000).toISOString(), listUrl, currentIssue: 349,
    rules: {}, rulesVersion: 1, cursor: null, legacyRetentionCutoff: '2020-01-01T00:00:00.000Z',
    maxPages: 3, maxComments: 50, timeBudgetSeconds: 25, imageAllowedHosts: [] };
  for (const [fields, expected, code] of cases) {
    const calls: Array<{ endpoint: string; body: Record<string, unknown> }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const endpoint = new URL(String(input)).pathname.split('/').at(-1)!;
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      calls.push({ endpoint, body });
      const data = body.mode === 'preflight' ? { ok: true, enabled: true, hasWork: true, targets: [target] }
        : body.mode === 'claim' ? { ok: true, enabled: true, claims: [claim] } : { ok: true };
      return Response.json(data);
    };
    const result = await executeCommentRunner(config, { fetchImpl, sourceFactory: () => ({
      readPage: async () => parseRunnerCommentPage(jsonp(fields), listUrl, 349, [], expected),
      close: async () => undefined,
    }) });
    assert.deepEqual(result.failures, [{ stage: 'scan', code }]);
    assert.equal(calls.at(-1)?.endpoint, 'fail');
    assert.equal(calls.at(-1)?.body.error, code);
    assert.ok(!calls.some((call) => call.endpoint === 'commit'));
  }
});
