import { describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/domain';
import { dispatchCommentRunner, getCommentRunnerStatus } from '../src/comment-runner-dispatch';
import { adminScript } from '../src/admin-view';

vi.mock('../src/github-app', () => ({
  getGitHubAppConfig: () => ({ apiUrl: 'https://api.github.com', owner: 'wjlyf20008888', repo: 'LotteryDataCenter', ref: 'main' }),
  getGitHubInstallationToken: async () => 'test-only-token',
}));

describe('Workers-compatible comment dispatch', () => {
  it('uses manual redirects for both GitHub calls and never follows redirects', async () => {
    const env = { WORKER_ENVIRONMENT: 'preview', DB: { prepare: () => ({ bind: () => ({ first: async () => ({ id: 22 }) }) }) } } as unknown as Env;
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      if (init?.redirect !== 'manual') throw new TypeError('Unsupported redirect');
      return init.method === 'POST' ? new Response(null, { status: 204 }) : Response.json({ workflow_runs: [] });
    });
    const result = await dispatchCommentRunner(env, 3, 22, fetchImpl);
    await expect(getCommentRunnerStatus(env, result.requestId, fetchImpl)).resolves.toEqual({ status: 'queued', conclusion: null, url: null });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const redirect = vi.fn(async () => new Response(null, { status: 302 }));
    await expect(dispatchCommentRunner(env, 3, 22, redirect)).rejects.toThrow('comment_runner_dispatch_http_302');
  });

  it('serves the comment handler through the CSP-compatible same-origin script', async () => {
    const script = await adminScript().text();
    expect(script).toContain("document.getElementById('comment-sync-form')");
    expect(script).toContain('/api/admin/comment-sync');
    expect(script).toContain('/api/admin/comment-runner/status');
    expect(() => new Function(script)).not.toThrow();
  });
});
