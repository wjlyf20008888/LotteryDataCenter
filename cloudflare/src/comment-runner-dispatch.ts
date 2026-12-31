import type { Env } from './domain';
import { getGitHubAppConfig, getGitHubInstallationToken } from './github-app';

const workflow = 'collector-comments-preview.yml';

export function parseCommentRunnerTarget(value: unknown): { sourceId: number; columnId: number } {
  const match = typeof value === 'string' ? /^([1-9]\d*):([1-9]\d*)$/.exec(value) : null;
  if (!match || !Number.isSafeInteger(Number(match[1])) || !Number.isSafeInteger(Number(match[2]))) throw new Error('invalid_comment_target');
  return { sourceId: Number(match[1]), columnId: Number(match[2]) };
}

/** Dispatch only the Preview comment workflow. No token is returned to the caller. */
export async function dispatchCommentRunner(env: Env, sourceId: number, columnId: number, fetchImpl: typeof fetch = fetch,
  requestedRequestId?: string): Promise<{ workflowUrl: string; requestId: string }> {
  if (env.WORKER_ENVIRONMENT !== 'preview') throw new Error('comment_runner_preview_only');
  if (!Number.isSafeInteger(sourceId) || sourceId < 1 || !Number.isSafeInteger(columnId) || columnId < 1) throw new Error('invalid_comment_target');
  const target = await env.DB.prepare(`SELECT c.id FROM source_columns c JOIN sources s ON s.id=c.source_id
    WHERE c.source_id=? AND c.id=? AND c.column_key='多说评论' AND c.is_enabled=1 AND s.is_enabled=1 AND s.license_status='approved'`)
    .bind(sourceId, columnId).first();
  if (!target) throw new Error('comment_target_unavailable');
  // Comment dispatch is independent of the article dispatch switch. Reuse the
  // existing GitHub App installation and its narrowly scoped installation token.
  const appEnv = { ...env, GITHUB_ACTIONS_DISPATCH_ENABLED: 'true' };
  const config = getGitHubAppConfig(appEnv);
  if (!config || config.owner !== 'wjlyf20008888' || config.repo !== 'LotteryDataCenter' || config.ref !== 'main') {
    throw new Error('comment_runner_github_configuration');
  }
  const token = await getGitHubInstallationToken(appEnv, fetchImpl);
  const requestId = requestedRequestId ?? crypto.randomUUID();
  let response: Response;
  try {
    response = await fetchImpl(`${config.apiUrl}/repos/${config.owner}/${config.repo}/actions/workflows/${workflow}/dispatches`, {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(15000),
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'content-type': 'application/json', 'x-github-api-version': '2022-11-28', 'user-agent': 'LotteryDataCenter-Preview' },
      body: JSON.stringify({ ref: config.ref, inputs: { sourceId: String(sourceId), columnId: String(columnId), requestId } }),
    });
  } catch { throw new Error('comment_runner_dispatch_network'); }
  if (!response.ok) throw new Error(`comment_runner_dispatch_http_${response.status}`);
  return { workflowUrl: `https://github.com/${config.owner}/${config.repo}/actions/workflows/${workflow}`, requestId };
}

/** Look up only a dispatch created by the admin UI, using the workflow's run-name. */
export async function getCommentRunnerStatus(env: Env, requestId: string, fetchImpl: typeof fetch = fetch): Promise<{ status: string; conclusion: string | null; url: string | null }> {
  if (env.WORKER_ENVIRONMENT !== 'preview' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(requestId)) throw new Error('invalid_comment_request');
  const appEnv = { ...env, GITHUB_ACTIONS_DISPATCH_ENABLED: 'true' };
  const config = getGitHubAppConfig(appEnv);
  if (!config || config.owner !== 'wjlyf20008888' || config.repo !== 'LotteryDataCenter' || config.ref !== 'main') throw new Error('comment_runner_github_configuration');
  const token = await getGitHubInstallationToken(appEnv, fetchImpl);
  const response = await fetchImpl(`${config.apiUrl}/repos/${config.owner}/${config.repo}/actions/workflows/${workflow}/runs?event=workflow_dispatch&branch=main&per_page=30`, {
    redirect: 'manual', signal: AbortSignal.timeout(15000),
    headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'LotteryDataCenter-Preview' },
  });
  if (!response.ok) throw new Error(`comment_runner_status_http_${response.status}`);
  const body = await response.json() as { workflow_runs?: Array<{ display_title?: string; status?: string; conclusion?: string | null; html_url?: string }> };
  const run = body.workflow_runs?.find((item) => item.display_title === `Collector comments preview [${requestId}]`);
  const url = run?.html_url && /^https:\/\/github\.com\/wjlyf20008888\/LotteryDataCenter\/actions\/runs\/\d+$/i.test(run.html_url) ? run.html_url : null;
  return { status: run?.status ?? 'queued', conclusion: run?.conclusion ?? null, url };
}
