import { readFile, readdir } from 'node:fs/promises';
import { generateKeyPairSync } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getPlatformProxy, unstable_splitSqlQuery, type PlatformProxy } from 'wrangler';
import { createColumn, createSource } from '../src/collection-config';
import { enqueueDueDynamicColumns } from '../src/collection-schedule';
import { enqueueTask } from '../src/collection-tasks';
import { dispatchCollectorTask, dispatchDueCollectorBatch } from '../src/github-dispatch';
import { resetGitHubAppAuthCache } from '../src/github-app';
import type { Env } from '../src/domain';

const testPrivateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey
  .export({ type: 'pkcs8', format: 'pem' }).toString();

function installationTokenResponse(token = 'local-installation-token'): Response {
  return new Response(JSON.stringify({ token, expires_at: '2026-12-05T01:00:00.000Z' }), {
    status: 201, headers: { 'content-type': 'application/json' },
  });
}

describe('GitHub Actions dispatch boundary', () => {
  let local: PlatformProxy<Env>;
  let env: Env;
  let sourceId: number;

  beforeEach(async () => {
    local = await getPlatformProxy<Env>({ configPath: 'wrangler.collector-local.toml', persist: false, remoteBindings: false });
    const migrations = new URL('../migrations/', import.meta.url);
    for (const file of (await readdir(migrations)).filter((name) => name.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(file, migrations), 'utf8');
      await local.env.DB.batch(unstable_splitSqlQuery(sql).map((statement) => local.env.DB.prepare(statement)));
    }
    env = {
      ...local.env,
      DYNAMIC_SCHEDULER_ENABLED: 'true',
      GITHUB_ACTIONS_DISPATCH_ENABLED: 'true',
      GITHUB_API_BASE_URL: 'https://api.github.test',
      GITHUB_OWNER: 'wjlyf20008888',
      GITHUB_REPO: 'LotteryDataCenter',
      GITHUB_WORKFLOW_ID: 'collector.yml',
      GITHUB_WORKFLOW_REF: 'main',
      GITHUB_APP_ID: '123456',
      GITHUB_APP_INSTALLATION_ID: '987654',
      GITHUB_APP_PRIVATE_KEY: testPrivateKey,
    };
    resetGitHubAppAuthCache();
    sourceId = await createSource(env, { sourceKey: 'dispatch-source', name: '分发测试来源', baseUrl: 'https://source.test', homepageUrl: 'https://source.test' });
  }, 30_000);

  afterEach(async () => { await local?.dispose(); });

  it('dispatches a durable batch once and rejects duplicate dispatches', async () => {
    const columnId = await createColumn(env, sourceId, {
      columnKey: 'first', name: '第一栏目', listUrl: 'https://source.test/first',
      parsingRules: { articleLinkSelector: 'a', titleSelector: 'h1', bodySelector: '.body' },
    });
    expect(await enqueueDueDynamicColumns(env, new Date('2026-12-05T00:00:00.000Z'), new Date('2026-12-05T00:00:00.000Z'))).toBe(1);
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/app/installations/987654/access_tokens')) {
        expect(new Headers(init?.headers).get('authorization')).toMatch(/^Bearer eyJ/);
        const body = JSON.parse(String(init?.body)) as { repositories: string[] };
        expect(body.repositories).toEqual(['LotteryDataCenter']);
        return installationTokenResponse();
      }
      expect(url).toContain('/repos/wjlyf20008888/LotteryDataCenter/actions/workflows/collector.yml/dispatches');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer local-installation-token');
      const body = JSON.parse(String(init?.body)) as { ref: string; inputs: { dispatchKey: string; maxTasks: string } };
      expect(body.ref).toBe('main');
      expect(body.inputs.maxTasks).toBe('1');
      return new Response(null, { status: 204 });
    });
    const clock = new Date('2026-12-05T00:00:00.000Z');
    const concurrent = await Promise.all([
      dispatchDueCollectorBatch(env, clock, fetchImpl),
      dispatchDueCollectorBatch(env, clock, fetchImpl),
    ]);
    expect(concurrent.map((item) => item.status).sort()).toEqual(['accepted', 'duplicate']);
    const accepted = concurrent.find((item) => item.status === 'accepted')!;
    expect(accepted.status).toBe('accepted');
    expect(accepted.taskIds).toHaveLength(1);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(await env.DB.prepare('SELECT status FROM collector_dispatches').first<string>('status')).toBe('accepted');
    expect(await env.DB.prepare('SELECT dispatch_after FROM collection_tasks WHERE column_id=?').bind(columnId).first<string>('dispatch_after')).toBeTruthy();

    const duplicate = await dispatchDueCollectorBatch(env, new Date(clock.getTime() + 121_000), fetchImpl);
    expect(duplicate.status).toBe('duplicate');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('dispatches one existing queued task without creating another task', async () => {
    const columnId = await createColumn(env, sourceId, {
      columnKey: 'manual-dispatch', name: '手动分发', listUrl: 'https://source.test/manual-dispatch?id=1',
      parsingRules: { articleLinkSelector: 'a', titleSelector: 'h1', bodySelector: '.body' },
    });
    await enqueueTask(env, {
      key: 'manual-dispatch-task', type: 'listing', date: '2026-12-05', sourceId, columnId, category: 'manual-dispatch', rulesVersion: 1,
      payload: { listUrl: 'https://source.test/manual-dispatch?id=1' },
    }, '2026-12-05T00:00:00.000Z').run();
    const task = await env.DB.prepare('SELECT id FROM collection_tasks WHERE task_key=?').bind('manual-dispatch-task').first<{ id: number }>();
    expect(task).toBeTruthy();
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(installationTokenResponse())
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const result = await dispatchCollectorTask(env, task!.id, new Date('2026-12-05T00:00:00.000Z'), fetchImpl);
    expect(result).toMatchObject({ status: 'accepted', taskIds: [task!.id], dispatchKey: `collector:${task!.id}` });
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM collection_tasks').first<number>('count')).toBe(1);
    expect(await env.DB.prepare('SELECT task_ids_json AS taskIdsJson FROM collector_dispatches').first()).toMatchObject({ taskIdsJson: JSON.stringify([task!.id]) });
    expect(columnId).toBeGreaterThan(0);
  });

  it('keeps a manual batch within the shared eight-task dispatch gate and ignores unrelated queued work', async () => {
    const eligibleTaskIds: number[] = [];
    for (let index = 0; index < 9; index += 1) {
      const columnId = await createColumn(env, sourceId, {
        columnKey: `manual-batch-${index}`, name: `批量栏目${index}`, listUrl: `https://source.test/manual-batch-${index}`,
        parsingRules: { articleLinkSelector: 'a', titleSelector: 'h1', bodySelector: '.body' },
      });
      await enqueueTask(env, {
        key: `manual-batch-task-${index}`, type: 'listing', date: '2026-12-05', sourceId, columnId, category: `manual-batch-${index}`, rulesVersion: 1,
        payload: { listUrl: `https://source.test/manual-batch-${index}` },
      }, '2026-12-05T00:00:00.000Z').run();
      const task = await env.DB.prepare('SELECT id FROM collection_tasks WHERE task_key=?').bind(`manual-batch-task-${index}`).first<{ id: number }>();
      eligibleTaskIds.push(task!.id);
    }
    const unrelatedColumnId = await createColumn(env, sourceId, {
      columnKey: 'unrelated-queued', name: '非本次栏目', listUrl: 'https://source.test/unrelated-queued',
      parsingRules: { articleLinkSelector: 'a', titleSelector: 'h1', bodySelector: '.body' },
    });
    await enqueueTask(env, {
      key: 'unrelated-queued-task', type: 'listing', date: '2026-12-05', sourceId, columnId: unrelatedColumnId, category: 'unrelated-queued', rulesVersion: 1,
      payload: { listUrl: 'https://source.test/unrelated-queued' },
    }, '2026-12-05T00:00:00.000Z').run();
    const unrelatedTask = await env.DB.prepare('SELECT id FROM collection_tasks WHERE task_key=?').bind('unrelated-queued-task').first<{ id: number }>();

    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(installationTokenResponse())
      .mockImplementationOnce(async (input: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { inputs: { maxTasks: string } };
        expect(String(input)).toContain('/actions/workflows/collector.yml/dispatches');
        expect(body.inputs.maxTasks).toBe('8');
        return new Response(null, { status: 204 });
      });
    const result = await dispatchDueCollectorBatch(env, new Date('2026-12-05T00:00:00.000Z'), fetchImpl, undefined, undefined, eligibleTaskIds);
    expect(result.status).toBe('accepted');
    expect(result.taskIds).toEqual(eligibleTaskIds.slice(0, 8));
    expect(await env.DB.prepare("SELECT COUNT(*) AS count FROM collection_tasks WHERE status='queued' AND dispatch_after IS NULL AND id IN (?,?)")
      .bind(eligibleTaskIds[8], unrelatedTask!.id).first<number>('count')).toBe(2);
    expect(await env.DB.prepare("SELECT COUNT(*) AS count FROM collection_tasks WHERE status='queued' AND dispatch_after IS NOT NULL AND id IN (?,?,?,?,?,?,?,?)")
      .bind(...eligibleTaskIds.slice(0, 8)).first<number>('count')).toBe(8);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('scopes scheduled dispatch to the current dynamic window', async () => {
    const oldColumn = await createColumn(env, sourceId, {
      columnKey: 'old-window', name: '旧窗口', listUrl: 'https://source.test/old-window',
      parsingRules: { articleLinkSelector: 'a', titleSelector: 'h1', bodySelector: '.body' },
      autoScheduleEnabled: false,
    });
    await enqueueTask(env, {
      key: 'dynamic:2026-12-04T23:30:column:old:v1', type: 'listing', date: '2026-12-04', sourceId,
      columnId: oldColumn, category: 'old-window', rulesVersion: 1, payload: { listUrl: 'https://source.test/old-window' },
    }, '2026-12-05T00:00:00.000Z').run();
    await createColumn(env, sourceId, {
      columnKey: 'current-window', name: '当前窗口', listUrl: 'https://source.test/current-window',
      parsingRules: { articleLinkSelector: 'a', titleSelector: 'h1', bodySelector: '.body' },
    });
    expect(await enqueueDueDynamicColumns(env, new Date('2026-12-05T00:00:00.000Z'), new Date('2026-12-05T00:00:00.000Z'))).toBe(1);
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(installationTokenResponse())
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const result = await dispatchDueCollectorBatch(
      env,
      new Date('2026-12-05T00:00:00.000Z'),
      fetchImpl,
      undefined,
      'dynamic:2026-12-05T08:00:column:',
    );
    expect(result.status).toBe('accepted');
    expect(result.taskIds).toHaveLength(1);
    const dispatched = await env.DB.prepare('SELECT task_key AS taskKey FROM collection_tasks WHERE id=?')
      .bind(result.taskIds![0]).first<{ taskKey: string }>();
    expect(dispatched?.taskKey).toContain('dynamic:2026-12-05T08:00:column:');
  });

  it('does not dispatch a queued task after its source becomes non-approved', async () => {
    const columnId = await createColumn(env, sourceId, {
      columnKey: 'blocked', name: '未授权栏目', listUrl: 'https://source.test/blocked',
      parsingRules: { articleLinkSelector: 'a', titleSelector: 'h1', bodySelector: '.body' },
    });
    await enqueueTask(env, {
      key: 'blocked-dispatch', type: 'listing', date: '2026-12-05', sourceId, columnId, category: 'blocked', rulesVersion: 1,
      payload: { listUrl: 'https://source.test/blocked' },
    }, '2026-12-05T00:00:00.000Z').run();
    await env.DB.prepare("UPDATE sources SET license_status='suspended' WHERE id=?").bind(sourceId).run();
    const fetchImpl = vi.fn();
    expect(await dispatchDueCollectorBatch(env, new Date('2026-12-05T00:00:00.000Z'), fetchImpl)).toMatchObject({ status: 'no_tasks' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('records API failure and retries only after the bounded backoff', async () => {
    await createColumn(env, sourceId, {
      columnKey: 'retry', name: '重试栏目', listUrl: 'https://source.test/retry',
      parsingRules: { articleLinkSelector: 'a', titleSelector: 'h1', bodySelector: '.body' },
    });
    expect(await enqueueDueDynamicColumns(env, new Date('2026-12-05T00:00:00.000Z'), new Date('2026-12-05T00:00:00.000Z'))).toBe(1);
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(installationTokenResponse())
      .mockResolvedValueOnce(new Response('unavailable', { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const clock = new Date('2026-12-05T00:00:00.000Z');
    const failed = await dispatchDueCollectorBatch(env, clock, fetchImpl);
    expect(failed).toMatchObject({ status: 'failed', error: 'github_server' });
    expect(await env.DB.prepare('SELECT status,next_attempt_at AS nextAttemptAt FROM collector_dispatches').first()).toMatchObject({ status: 'failed', nextAttemptAt: '2026-12-05T00:01:00.000Z' });
    expect(await env.DB.prepare('SELECT last_error AS lastError FROM collector_dispatches').first()).toMatchObject({ lastError: expect.stringContaining('stage=workflow_dispatch') });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const retryEarly = await dispatchDueCollectorBatch(env, new Date(clock.getTime() + 30_000), fetchImpl);
    expect(retryEarly).toMatchObject({ status: 'failed', error: 'retry_backoff' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const retry = await dispatchDueCollectorBatch(env, new Date(clock.getTime() + 61_000), fetchImpl);
    expect(retry.status).toBe('accepted');
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(await env.DB.prepare("SELECT COUNT(*) AS count FROM collector_dispatches WHERE status='accepted'").first<number>('count')).toBe(1);
    const dispatchRows = await env.DB.prepare('SELECT dispatch_key AS dispatchKey,status FROM collector_dispatches ORDER BY created_at').all<{ dispatchKey: string; status: string }>();
    expect(dispatchRows.results).toEqual([
      { dispatchKey: expect.stringMatching(/^collector:\d+$/), status: 'failed' },
      { dispatchKey: expect.stringMatching(/^collector:\d+:attempt-2$/), status: 'accepted' },
    ]);
  });

  it('reopens an accepted dispatch when no runner starts within the long startup window', async () => {
    await createColumn(env, sourceId, {
      columnKey: 'startup-timeout', name: '启动超时', listUrl: 'https://source.test/startup-timeout',
      parsingRules: { articleLinkSelector: 'a', titleSelector: 'h1', bodySelector: '.body' },
    });
    await enqueueDueDynamicColumns(env, new Date('2026-12-05T00:00:00.000Z'), new Date('2026-12-05T00:00:00.000Z'));
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(installationTokenResponse())
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const clock = new Date('2026-12-05T00:00:00.000Z');
    expect((await dispatchDueCollectorBatch(env, clock, fetchImpl)).status).toBe('accepted');
    const compensated = await dispatchDueCollectorBatch(env, new Date(clock.getTime() + 601_000), fetchImpl);
    expect(compensated.status).toBe('accepted');
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(await env.DB.prepare('SELECT runner_status AS runnerStatus,status FROM collector_dispatches').first<{ runnerStatus: string; status: string }>()).toMatchObject({ runnerStatus: 'not_started', status: 'accepted' });
  });

  it('keeps an unknown dispatch outcome pending before compensating safely', async () => {
    await createColumn(env, sourceId, {
      columnKey: 'unknown-outcome', name: '响应丢失', listUrl: 'https://source.test/unknown-outcome',
      parsingRules: { articleLinkSelector: 'a', titleSelector: 'h1', bodySelector: '.body' },
    });
    await enqueueDueDynamicColumns(env, new Date('2026-12-05T00:00:00.000Z'), new Date('2026-12-05T00:00:00.000Z'));
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(installationTokenResponse())
      .mockRejectedValueOnce(new Error('socket closed after request'))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const clock = new Date('2026-12-05T00:00:00.000Z');
    const uncertain = await dispatchDueCollectorBatch(env, clock, fetchImpl);
    expect(uncertain).toMatchObject({ status: 'failed', error: 'github_network_outcome_unknown' });
    expect(await env.DB.prepare('SELECT status,runner_status AS runnerStatus FROM collector_dispatches').first<{ status: string; runnerStatus: string }>()).toMatchObject({ status: 'requested', runnerStatus: 'not_started' });
    const compensated = await dispatchDueCollectorBatch(env, new Date(clock.getTime() + 601_000), fetchImpl);
    expect(compensated.status).toBe('accepted');
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });
});
