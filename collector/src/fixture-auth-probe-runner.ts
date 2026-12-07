import { verifyPreviewFixtureToken } from './fixture-auth-probe.js';

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

export async function runFixtureAuthProbe(): Promise<number> {
  if (process.env.COLLECTOR_FIXTURE_AUTH_PROBE_ENABLED !== 'true') {
    throw new Error('COLLECTOR_FIXTURE_AUTH_PROBE_ENABLED is not exactly true; refusing to contact Cloudflare');
  }
  await verifyPreviewFixtureToken(required('COLLECTOR_API_BASE_URL'), required('COLLECTOR_FIXTURE_TOKEN'));
  console.log('FIXTURE_TOKEN_PROBE=OK');
  return 0;
}

if (process.argv[1] && new URL(`file://${process.argv[1].replaceAll('\\', '/')}`).href === import.meta.url) {
  try { process.exitCode = await runFixtureAuthProbe(); } catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
