import { readFile, readdir } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { getPlatformProxy, unstable_splitSqlQuery } from 'wrangler';
import { handleCollectorApi } from '../src/collector-api';
import { getDispatchDetailData } from '../src/collection-admin';
import { buildGithubRunUrl, normalizeStoredGithubRunUrl } from '../src/github-run-url';
import type { Env } from '../src/domain';

describe('GitHub Actions run links', () => {
  const base = 'https://github.com/example/lottery/actions/runs/52521298071';

  it('separates the run ID and attempt without treating arbitrary identities as GitHub IDs', () => {
    expect(buildGithubRunUrl('example', 'lottery', '52521298071-1')).toBe(`${base}/attempts/1`);
    expect(buildGithubRunUrl('example', 'lottery', '52521298071-12')).toBe(`${base}/attempts/12`);
    expect(buildGithubRunUrl('example', 'lottery', '52521298071')).toBe(base);
    for (const id of ['local-1', '123-0', '123-1-extra', '123/attempts/1', '']) {
      expect(buildGithubRunUrl('example', 'lottery', id)).toBeNull();
    }
    expect(buildGithubRunUrl('', 'lottery', '123-1')).toBeNull();
  });

  it('normalizes only the legacy GitHub Actions route', () => {
    expect(normalizeStoredGithubRunUrl(`${base}-1?check=1#summary`)).toBe(`${base}/attempts/1?check=1#summary`);
    for (const url of [null, base, `${base}/attempts/2`, 'https://example.com/a/b/actions/runs/123-1', 'not a URL']) {
      expect(normalizeStoredGithubRunUrl(url)).toBe(url);
    }
  });

  it('writes a valid link and returns legacy links without changing stored identities or states', async () => {
    const local = await getPlatformProxy<Env>({ configPath: 'wrangler.collector-local.toml', persist: false, remoteBindings: false });
    try {
      const migrationDir = new URL('../migrations/', import.meta.url);
      for (const file of (await readdir(migrationDir)).filter((name) => name.endsWith('.sql')).sort()) {
        const sql = await readFile(new URL(file, migrationDir), 'utf8');
        await local.env.DB.batch(unstable_splitSqlQuery(sql).map((statement) => local.env.DB.prepare(statement)));
      }
      const env = { ...local.env, COLLECTOR_API_TOKEN: 'test-token', GITHUB_OWNER: 'example', GITHUB_REPO: 'lottery' };
      const now = '2026-12-29T00:00:00.000Z';
      await env.DB.prepare(`INSERT INTO collection_tasks(task_key,task_type,created_at,updated_at) VALUES('link-test','listing',?,?)`).bind(now, now).run();
      const task = await env.DB.prepare(`SELECT id FROM collection_tasks WHERE task_key='link-test'`).first<{ id: number }>();
      expect(task).not.toBeNull();
      const dispatchKey = 'collector:link-test';
      await env.DB.prepare(`INSERT INTO collector_dispatches(dispatch_key,status,task_ids_json,created_at,updated_at)
        VALUES(?,'accepted',?,?,?)`).bind(dispatchKey, JSON.stringify([task!.id]), now, now).run();
      await env.DB.prepare('INSERT INTO dispatch_task_links(dispatch_key,task_id,created_at) VALUES(?,?,?)').bind(dispatchKey, task!.id, now).run();

      async function post(path: string) {
        const url = new URL(`https://worker.example.test${path}`);
        const request = new Request(url, { method: 'POST', headers: { authorization: 'Bearer test-token' },
          body: JSON.stringify({ dispatchKey, runId: '52521298071-1', runnerId: 'runner-test' }) });
        return handleCollectorApi(request, env, url);
      }
      const queued = await post('/api/collector/runs/queued');
      expect(queued.status).toBe(200);
      expect(await queued.json()).toMatchObject({ runId: '52521298071-1', githubRunUrl: `${base}/attempts/1`, status: 'queued' });
      expect((await post('/api/collector/runs/start')).status).toBe(200);
      const stored = await env.DB.prepare(`SELECT external_run_id AS runId,github_run_url AS url,dispatch_state AS state
        FROM collector_dispatches WHERE dispatch_key=?`).bind(dispatchKey).first();
      expect(stored).toEqual({ runId: '52521298071-1', url: `${base}/attempts/1`, state: 'starting' });

      await env.DB.prepare('UPDATE collector_dispatches SET github_run_url=? WHERE dispatch_key=?').bind(`${base}-1`, dispatchKey).run();
      const detail = await getDispatchDetailData(env, task!.id) as { dispatch: { githubRunUrl: string; actionsRunId: string; dispatchState: string } };
      expect(detail.dispatch).toMatchObject({ githubRunUrl: `${base}/attempts/1`, actionsRunId: '52521298071-1', dispatchState: 'starting' });
      // The legacy JSON lookup uses the same display normalization.
      await env.DB.prepare('DELETE FROM dispatch_task_links WHERE dispatch_key=?').bind(dispatchKey).run();
      const legacy = await getDispatchDetailData(env, task!.id) as typeof detail;
      expect(legacy.dispatch.githubRunUrl).toBe(`${base}/attempts/1`);
      expect(await env.DB.prepare('SELECT github_run_url AS url FROM collector_dispatches WHERE dispatch_key=?').bind(dispatchKey).first()).toEqual({ url: `${base}-1` });
    } finally {
      await local.dispose();
    }
  }, 60_000);
});
