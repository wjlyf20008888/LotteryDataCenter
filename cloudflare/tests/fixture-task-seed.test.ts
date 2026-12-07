import { readFile, readdir } from 'node:fs/promises';
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { getPlatformProxy, unstable_splitSqlQuery, type PlatformProxy } from 'wrangler';
import { createColumn, createSource } from '../src/collection-config';
import { createSinglePreviewFixtureTask, FIXTURE_ID, FIXTURE_LIST_URL, validateSingleFixtureSeed } from '../src/fixture-task-seed';
import type { Env } from '../src/domain';
import worker from '../src/index';

describe('single preview Fixture task seed', () => {
  let local: PlatformProxy<Env>;
  let env: Env;

  beforeEach(async () => {
    local = await getPlatformProxy<Env>({ configPath: 'wrangler.collector-local.toml', persist: false, remoteBindings: false });
    const migrationDir = new URL('../migrations/', import.meta.url);
    for (const file of (await readdir(migrationDir)).filter((name) => name.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(file, migrationDir), 'utf8');
      await local.env.DB.batch(unstable_splitSqlQuery(sql).map((statement) => local.env.DB.prepare(statement)));
    }
    env = { ...local.env, WORKER_ENVIRONMENT: 'preview' };
    const sourceId = await createSource(env, { sourceKey: 'fixture-preview', name: 'Preview Fixture', baseUrl: 'https://fixture.invalid', homepageUrl: 'https://fixture.invalid' });
    await createColumn(env, sourceId, {
      columnKey: 'sample-page-v1', name: 'sample-page-v1', listUrl: FIXTURE_LIST_URL,
      parsingRules: { articleLinkSelector: 'a.article', titleSelector: 'h1', bodySelector: '.body' },
    });
  }, 30_000);

  afterEach(async () => { await local?.dispose(); });

  it('creates exactly one fixed sample-page-v1 task and is idempotent', async () => {
    const first = await createSinglePreviewFixtureTask(env, '2026-12-05T00:00:00.000Z');
    expect(first.created).toBe(true);
    expect(first.fixtureId).toBe(FIXTURE_ID);
    const second = await createSinglePreviewFixtureTask(env, '2026-12-05T00:01:00.000Z');
    expect(second.created).toBe(false);
    expect(second.taskId).toBe(first.taskId);
    expect(await env.DB.prepare("SELECT COUNT(*) AS count FROM collection_tasks WHERE execution_mode='fixture'").first<number>('count')).toBe(1);
    const row = await env.DB.prepare('SELECT execution_mode AS executionMode,fixture_id AS fixtureId,status FROM collection_tasks WHERE id=?').bind(first.taskId).first<{ executionMode: string; fixtureId: string; status: string }>();
    expect(row).toEqual({ executionMode: 'fixture', fixtureId: FIXTURE_ID, status: 'queued' });
    const claimEnv = { ...env, COLLECTOR_FIXTURE_TOKEN: 'fixture-only-test-token', FIXTURE_API_ENABLED: 'true' };
    const claim = await worker.fetch(new Request('https://preview.test/api/collector/fixture/tasks/claim', {
      method: 'POST', headers: { authorization: 'Bearer fixture-only-test-token', 'content-type': 'application/json' },
      body: JSON.stringify({ workerId: 'fixture-seed-test', maxTasks: 1 }),
    }), claimEnv);
    expect(claim.status).toBe(200);
    const claimed = await claim.json() as { tasks: Array<{ executionMode: string; fixtureId: string }> };
    expect(claimed.tasks).toHaveLength(1);
    expect(claimed.tasks[0]).toMatchObject({ executionMode: 'fixture', fixtureId: FIXTURE_ID });
  });

  it('rejects normal mode, unknown fixture ids, and external URLs', () => {
    expect(() => validateSingleFixtureSeed({ executionMode: 'normal', fixtureId: FIXTURE_ID, sourceUrl: FIXTURE_LIST_URL })).toThrow('Only fixture execution mode is allowed');
    expect(() => validateSingleFixtureSeed({ executionMode: 'fixture', fixtureId: 'other', sourceUrl: FIXTURE_LIST_URL })).toThrow('Only sample-page-v1 is allowed');
    expect(() => validateSingleFixtureSeed({ executionMode: 'fixture', fixtureId: FIXTURE_ID, sourceUrl: 'https://example.com' })).toThrow('Fixture source URL is fixed');
  });

  it('rejects production and refuses an unexpected existing Fixture task', async () => {
    await expect(createSinglePreviewFixtureTask({ ...env, WORKER_ENVIRONMENT: 'production' } as Env, '2026-12-06T00:00:00.000Z')).rejects.toThrow('restricted to preview');
    await env.DB.prepare(`INSERT INTO collection_tasks(task_key,task_type,archive_date,status,progress,created_at,updated_at,execution_mode,fixture_id)
      VALUES('other-fixture','listing','2099-01-01','queued','queued','2026-12-06T00:00:00.000Z','2026-12-06T00:00:00.000Z','fixture','not-allowlisted')`).run();
    await expect(createSinglePreviewFixtureTask(env, '2026-12-06T00:00:00.000Z')).rejects.toThrow('does not match the fixed sample-page-v1 seed');
  });
});
