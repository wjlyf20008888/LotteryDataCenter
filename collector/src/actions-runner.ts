import { CloudflareCollectorClient } from './control-plane/client.js';

export interface ActionsRunnerConfig {
  baseUrl: string;
  token: string;
  maxTasks: number;
  workerId: string;
  dispatchKey: string;
  runId: string;
  mode: 'production' | 'preview';
}

export const PREVIEW_CONTROL_PLANE_ORIGIN = 'https://lottery-data-center-preview.liming12345688.workers.dev';

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

export function parseMaxTasks(raw: string | undefined): number {
  const value = Number(raw ?? '8');
  if (!Number.isInteger(value) || value < 1 || value > 8) {
    throw new Error('COLLECTOR_MAX_TASKS must be an integer from 1 to 8');
  }
  return value;
}

export function actionsExitCode(results: Array<{ status: 'completed' | 'partial' | 'failed' | 'rejected' }>): number {
  return results.length > 0 && results.some((result) => result.status !== 'completed') ? 1 : 0;
}

export function readActionsRunnerConfig(env: NodeJS.ProcessEnv = process.env): ActionsRunnerConfig {
  const baseUrl = required(env, 'COLLECTOR_API_BASE_URL');
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error('COLLECTOR_API_BASE_URL must be a valid HTTPS URL');
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.hash) {
    throw new Error('COLLECTOR_API_BASE_URL must use HTTPS without embedded credentials or fragments');
  }
  const productionEnabled = env.COLLECTOR_PRODUCTION_ENABLED === 'true';
  const previewEnabled = env.COLLECTOR_PREVIEW_ENABLED === 'true';
  if (productionEnabled === previewEnabled) {
    throw new Error('Exactly one of COLLECTOR_PRODUCTION_ENABLED or COLLECTOR_PREVIEW_ENABLED must be exactly true');
  }
  const mode = previewEnabled ? 'preview' : 'production';
  if (mode === 'preview' && parsed.origin !== PREVIEW_CONTROL_PLANE_ORIGIN) {
    throw new Error('Preview collector must use the approved Cloudflare preview origin');
  }
  const token = required(env, 'COLLECTOR_INGEST_TOKEN');
  const dispatchKey = required(env, 'COLLECTOR_DISPATCH_KEY');
  const runId = env.GITHUB_RUN_ID?.trim() || 'local';
  const attempt = env.GITHUB_RUN_ATTEMPT?.trim() || '1';
  return {
    baseUrl: parsed.toString().replace(/\/$/, ''),
    token,
    maxTasks: parseMaxTasks(env.COLLECTOR_MAX_TASKS),
    workerId: `github-actions-${runId}-${attempt}`.slice(0, 100),
    dispatchKey,
    runId: `${runId}-${attempt}`,
    mode,
  };
}

export async function runActionsBatch(config?: ActionsRunnerConfig): Promise<number> {
  const started = performance.now();
  try {
    const resolvedConfig = config ?? readActionsRunnerConfig();
    const client = new CloudflareCollectorClient({
      baseUrl: resolvedConfig.baseUrl,
      token: resolvedConfig.token,
      workerId: resolvedConfig.workerId,
      dispatchKey: resolvedConfig.dispatchKey,
      runId: resolvedConfig.runId,
      maxRequestRetries: 2,
    });
    const batch = await client.runBatch(resolvedConfig.maxTasks);
    const counts = batch.results.reduce<Record<string, number>>((summary, result) => {
      summary[result.status] = (summary[result.status] ?? 0) + 1;
      return summary;
    }, {});
    console.log(JSON.stringify({
      status: Object.keys(counts).length === 0 ? 'no_tasks' : counts.failed || counts.rejected ? 'failed' : counts.partial ? 'partial' : 'completed',
      claimedTaskCount: batch.tasks.length,
      resultCounts: counts,
      wallTimeMs: Math.round(performance.now() - started),
    }));
    return actionsExitCode(batch.results);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (process.argv[1] && new URL(`file://${process.argv[1].replaceAll('\\', '/')}`).href === import.meta.url) {
  process.exitCode = await runActionsBatch();
}
