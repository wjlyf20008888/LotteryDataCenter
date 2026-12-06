import { FixtureCollectorClient, type FixtureBatchResult } from './fixture-client.js';

export const PREVIEW_CONTROL_PLANE_ORIGIN = 'https://lottery-data-center-preview.liming12345688.workers.dev';

export function fixtureRunExitCode(result: Pick<FixtureBatchResult, 'status' | 'tasks' | 'results'>): number {
  return result.status === 'completed'
    && result.tasks.length === result.results.length
    && result.results.every((item) => item.status === 'completed')
    ? 0 : 1;
}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

export async function runFixtureBatch(): Promise<number> {
  const enabled = process.env.COLLECTOR_FIXTURE_ENABLED === 'true';
  if (!enabled) throw new Error('COLLECTOR_FIXTURE_ENABLED is not exactly true; refusing to contact Cloudflare');
  const baseUrl = required('COLLECTOR_API_BASE_URL');
  if (new URL(baseUrl).origin !== PREVIEW_CONTROL_PLANE_ORIGIN) throw new Error('Fixture collector requires the approved preview origin');
  const maxTasks = Number(process.env.COLLECTOR_MAX_TASKS ?? '8');
  if (!Number.isInteger(maxTasks) || maxTasks < 1 || maxTasks > 8) throw new Error('COLLECTOR_MAX_TASKS must be an integer from 1 to 8');
  const client = new FixtureCollectorClient({ baseUrl, token: required('COLLECTOR_FIXTURE_TOKEN'), workerId: `fixture-actions-${process.env.GITHUB_RUN_ID ?? 'local'}` });
  const result = await client.runBatch(maxTasks);
  console.log(JSON.stringify({ status: result.status, claimedTaskCount: result.tasks.length, resultCounts: result.results.reduce<Record<string, number>>((counts, item) => ({ ...counts, [item.status]: (counts[item.status] ?? 0) + 1 }), {}), externalRequestCount: result.externalRequestCount }));
  return fixtureRunExitCode(result);
}

if (process.argv[1] && new URL(`file://${process.argv[1].replaceAll('\\', '/')}`).href === import.meta.url) {
  try { process.exitCode = await runFixtureBatch(); } catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
