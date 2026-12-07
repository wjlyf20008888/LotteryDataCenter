import { readFile, readdir } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getPlatformProxy, unstable_splitSqlQuery, type PlatformProxy } from 'wrangler';
import { getCollectionControls, setCollectionControl } from '../src/collection-control';
import type { Env } from '../src/domain';

describe('durable collection control center', () => {
  let local: PlatformProxy<Env>;
  let env: Env;

  beforeEach(async () => {
    local = await getPlatformProxy<Env>({ configPath: 'wrangler.collector-local.toml', persist: false, remoteBindings: false });
    const migrationDir = new URL('../migrations/', import.meta.url);
    for (const file of (await readdir(migrationDir)).filter((name) => name.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(file, migrationDir), 'utf8');
      await local.env.DB.batch(unstable_splitSqlQuery(sql).map((statement) => local.env.DB.prepare(statement)));
    }
    env = { ...local.env, SCHEDULED_JOBS_ENABLED: 'false', GITHUB_ACTIONS_DISPATCH_ENABLED: 'false', FIXTURE_API_ENABLED: 'false' };
  }, 30_000);

  afterEach(async () => { await local?.dispose(); });

  it('keeps defaults closed and records an environment-blocked enable attempt', async () => {
    const initial = await getCollectionControls(env);
    expect(initial).toHaveLength(5);
    expect(initial.every((item) => !item.enabled && !item.effective)).toBe(true);

    const blocked = await setCollectionControl(env, 'github_dispatch', true, 'tester');
    expect(blocked).toMatchObject({ enabled: true, effective: false, lastResult: 'blocked_by_environment', updatedBy: 'tester' });
    expect(blocked.lastError).toContain('GITHUB_ACTIONS_DISPATCH_ENABLED=false');
  });

  it('keeps each control independent and honors an explicit deployment gate', async () => {
    const enabledEnv = { ...env, GITHUB_ACTIONS_DISPATCH_ENABLED: 'true' } as Env;
    const dispatch = await setCollectionControl(enabledEnv, 'github_dispatch', true, 'tester');
    const retry = await setCollectionControl(enabledEnv, 'auto_retry', true, 'tester');
    const fixture = await setCollectionControl(enabledEnv, 'fixture', false, 'tester');
    expect(dispatch.effective).toBe(true);
    expect(retry.enabled).toBe(true);
    expect(fixture.enabled).toBe(false);
    expect((await getCollectionControls(enabledEnv)).find((item) => item.key === 'github_dispatch')?.effective).toBe(true);
    expect((await getCollectionControls(enabledEnv)).find((item) => item.key === 'auto_scheduler')?.enabled).toBe(false);
  });
});
