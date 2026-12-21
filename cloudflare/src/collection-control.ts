import { nowIso, type Env } from './domain';

export const controlKeys = ['auto_scheduler', 'github_dispatch', 'preview_collector', 'auto_retry', 'fixture'] as const;
export type ControlKey = typeof controlKeys[number];

export interface CommentSchedulerControlSetting {
  key: 'comment_scheduler';
  enabled: boolean;
  effective: boolean;
  updatedAt: string;
  updatedBy: string;
  lastResult: string;
  lastError: string | null;
}

export interface CollectionControlSetting {
  key: ControlKey;
  enabled: boolean;
  effective: boolean;
  updatedAt: string;
  updatedBy: string;
  lastResult: string;
  lastError: string | null;
}

const environmentKeys: Record<ControlKey, keyof Env> = {
  auto_scheduler: 'SCHEDULED_JOBS_ENABLED',
  github_dispatch: 'GITHUB_ACTIONS_DISPATCH_ENABLED',
  preview_collector: 'COLLECTOR_PREVIEW_ENABLED',
  auto_retry: 'DYNAMIC_SCHEDULER_ENABLED',
  fixture: 'FIXTURE_API_ENABLED',
};

function isTrue(value: unknown): boolean { return value === 'true'; }

function fallbackEnabled(env: Env, key: ControlKey): boolean {
  // runScheduled() is also exercised directly by local callers; preserve its
  // historical enabled-by-default behavior when no deployment ceiling was
  // declared, while an explicit Wrangler value of false remains closed.
  if (key === 'auto_scheduler' && env[environmentKeys[key]] === undefined) return true;
  return isTrue(env[environmentKeys[key]]);
}

function asKey(value: string): ControlKey | null {
  return (controlKeys as readonly string[]).includes(value) ? value as ControlKey : null;
}

export async function getCollectionControls(env: Env): Promise<CollectionControlSetting[]> {
  let rows: { results?: Array<{ key: string; enabled: number; updatedAt: string; updatedBy: string; lastResult: string; lastError: string | null }> };
  try {
    rows = await env.DB.prepare(`SELECT setting_key AS key,enabled,updated_at AS updatedAt,updated_by AS updatedBy,
        last_result AS lastResult,last_error AS lastError FROM collection_control_settings ORDER BY setting_key`).all();
  } catch {
    // The source can be rolled out before 0014 only if an operator explicitly
    // accepts a degraded state. Fail closed in the UI while retaining the
    // historical environment-gated behavior for scheduled callers.
    return controlKeys.map((key) => ({
      key, enabled: fallbackEnabled(env, key), effective: fallbackEnabled(env, key),
      updatedAt: nowIso(), updatedBy: 'system', lastResult: 'migration_required',
      lastError: 'collection_control_settings 表尚未迁移',
    }));
  }
  const byKey = new Map((rows.results ?? []).map((row) => [row.key, row]));
  return controlKeys.map((key) => {
    const row = byKey.get(key);
    const explicit = Boolean(row && row.updatedBy !== 'system');
    const requested = explicit ? row!.enabled === 1 : fallbackEnabled(env, key);
    const deploymentGate = fallbackEnabled(env, key);
    return {
      key,
      enabled: requested,
      // An explicit environment value of false is a hard deployment safety
      // ceiling. A system default keeps backward compatibility with older
      // deployments while an administrator's row records the requested state.
      effective: explicit ? requested && deploymentGate : requested,
      updatedAt: row?.updatedAt ?? nowIso(),
      updatedBy: row?.updatedBy ?? 'environment',
      lastResult: row?.lastResult ?? 'environment_default',
      lastError: row?.lastError ?? null,
    };
  });
}

export async function getCollectionControl(env: Env, key: ControlKey): Promise<CollectionControlSetting> {
  const settings = await getCollectionControls(env);
  return settings.find((item) => item.key === key)!;
}

export async function isControlEffective(env: Env, key: ControlKey): Promise<boolean> {
  return (await getCollectionControl(env, key)).effective;
}

export async function isExplicitControlDisabled(env: Env, key: ControlKey): Promise<boolean> {
  const setting = await getCollectionControl(env, key);
  return setting.updatedBy !== 'system' && !setting.effective;
}

export async function setCollectionControl(env: Env, key: string, enabled: boolean, updatedBy: string): Promise<CollectionControlSetting> {
  const normalized = asKey(key);
  if (!normalized) throw new Error('未知的采集控制项。');
  if (typeof enabled !== 'boolean') throw new Error('enabled 必须是布尔值。');
  const actor = updatedBy.trim().slice(0, 120);
  if (!actor) throw new Error('修改人不能为空。');
  const now = nowIso();
  const envEnabled = fallbackEnabled(env, normalized);
  const effective = enabled && envEnabled;
  const result = enabled && !envEnabled ? 'blocked_by_environment' : 'applied';
  const error = enabled && !envEnabled ? `环境门禁 ${String(environmentKeys[normalized])}=false` : null;
  await env.DB.prepare(`INSERT INTO collection_control_settings(setting_key,enabled,updated_at,updated_by,last_result,last_error)
      VALUES(?,?,?,?,?,?)
      ON CONFLICT(setting_key) DO UPDATE SET enabled=excluded.enabled,updated_at=excluded.updated_at,
        updated_by=excluded.updated_by,last_result=excluded.last_result,last_error=excluded.last_error`)
    .bind(normalized, enabled ? 1 : 0, now, actor, result, error).run();
  return { ...(await getCollectionControl(env, normalized)), effective };
}

function commentSchedulerFallbackEnabled(env: Env): boolean {
  return isTrue(env.COMMENT_SYNC_ENABLED);
}

export async function getCommentSchedulerControl(env: Env): Promise<CommentSchedulerControlSetting> {
  try {
    const row = await env.DB.prepare(`SELECT enabled,updated_at AS updatedAt,updated_by AS updatedBy,
        last_result AS lastResult,last_error AS lastError FROM comment_scheduler_control WHERE id=1`)
      .first<{ enabled: number; updatedAt: string; updatedBy: string; lastResult: string; lastError: string | null }>();
    const deploymentGate = commentSchedulerFallbackEnabled(env);
    if (!row) {
      return {
        key: 'comment_scheduler', enabled: deploymentGate, effective: deploymentGate,
        updatedAt: nowIso(), updatedBy: 'environment', lastResult: 'migration_required',
        lastError: 'comment_scheduler_control 表尚未迁移',
      };
    }
    const explicit = row.updatedBy !== 'system';
    const requested = explicit ? row.enabled === 1 : deploymentGate;
    return {
      key: 'comment_scheduler', enabled: requested, effective: explicit ? requested && deploymentGate : requested,
      updatedAt: row.updatedAt, updatedBy: row.updatedBy, lastResult: row.lastResult, lastError: row.lastError,
    };
  } catch {
    const fallback = commentSchedulerFallbackEnabled(env);
    return {
      key: 'comment_scheduler', enabled: fallback, effective: fallback,
      updatedAt: nowIso(), updatedBy: 'environment', lastResult: 'migration_required',
      lastError: 'comment_scheduler_control 表尚未迁移',
    };
  }
}

export async function isCommentSchedulerEffective(env: Env): Promise<boolean> {
  return (await getCommentSchedulerControl(env)).effective;
}

export async function setCommentSchedulerControl(env: Env, enabled: boolean, updatedBy: string): Promise<CommentSchedulerControlSetting> {
  if (typeof enabled !== 'boolean') throw new Error('enabled 必须是布尔值。');
  const actor = updatedBy.trim().slice(0, 120);
  if (!actor) throw new Error('修改人不能为空。');
  const now = nowIso();
  const deploymentGate = commentSchedulerFallbackEnabled(env);
  const effective = enabled && deploymentGate;
  const result = enabled && !deploymentGate ? 'blocked_by_environment' : 'applied';
  const error = enabled && !deploymentGate ? '环境门禁 COMMENT_SYNC_ENABLED=false' : null;
  await env.DB.prepare(`INSERT INTO comment_scheduler_control(id,enabled,updated_at,updated_by,last_result,last_error)
      VALUES(1,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled,updated_at=excluded.updated_at,
        updated_by=excluded.updated_by,last_result=excluded.last_result,last_error=excluded.last_error`)
    .bind(enabled ? 1 : 0, now, actor, result, error).run();
  return await getCommentSchedulerControl(env);
}
