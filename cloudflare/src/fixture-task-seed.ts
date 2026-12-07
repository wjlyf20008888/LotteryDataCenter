import { enqueueTask } from './collection-tasks';
import type { Env } from './domain';

export const FIXTURE_TASK_KEY = 'fixture-e2e-sample-page-v1';
export const FIXTURE_ID = 'sample-page-v1';
export const FIXTURE_SOURCE_KEY = 'fixture-preview';
export const FIXTURE_COLUMN_KEY = 'sample-page-v1';
export const FIXTURE_BASE_URL = 'https://fixture.invalid/';
export const FIXTURE_LIST_URL = 'https://fixture.invalid/fixtures/sample-page-v1/sample-page.html';
export const FIXTURE_ARCHIVE_DATE = '2099-01-01';

export interface FixtureTaskSeedResult {
  created: boolean;
  taskId: number;
  taskKey: string;
  fixtureId: typeof FIXTURE_ID;
}

interface ExistingFixtureTask {
  id: number;
  taskKey: string;
  executionMode: string;
  fixtureId: string | null;
  taskType: string;
  sourceId: number | null;
  columnId: number | null;
}

function requirePreview(env: Env): void {
  if (env.WORKER_ENVIRONMENT !== 'preview') throw new Error('Fixture task seed is restricted to preview');
}

export function validateSingleFixtureSeed(value: unknown): void {
  if (!value || typeof value !== 'object') throw new Error('Fixture task seed is invalid');
  const candidate = value as Record<string, unknown>;
  if (candidate.executionMode !== 'fixture') throw new Error('Only fixture execution mode is allowed');
  if (candidate.fixtureId !== FIXTURE_ID) throw new Error('Only sample-page-v1 is allowed');
  if (candidate.sourceUrl !== FIXTURE_LIST_URL) throw new Error('Fixture source URL is fixed');
}

async function existingTask(env: Env): Promise<ExistingFixtureTask[]> {
  const rows = await env.DB.prepare(`
    SELECT id,task_key AS taskKey,execution_mode AS executionMode,fixture_id AS fixtureId,
      task_type AS taskType,source_id AS sourceId,column_id AS columnId
    FROM collection_tasks WHERE execution_mode='fixture' ORDER BY id
  `).all<ExistingFixtureTask>();
  return rows.results ?? [];
}

async function fixtureSourceAndColumn(env: Env): Promise<{ sourceId: number; columnId: number; rulesVersion: number }> {
  const row = await env.DB.prepare(`
    SELECT s.id AS sourceId,c.id AS columnId,c.rules_version AS rulesVersion
    FROM sources s JOIN source_columns c ON c.source_id=s.id
    WHERE s.source_key=? AND s.base_url=? AND s.is_enabled=1
      AND c.column_key=? AND c.list_url=? AND c.is_enabled=1
  `).bind(FIXTURE_SOURCE_KEY, FIXTURE_BASE_URL, FIXTURE_COLUMN_KEY, FIXTURE_LIST_URL).first<{ sourceId: number; columnId: number; rulesVersion: number }>();
  if (!row) throw new Error('Dedicated preview Fixture source/column is not registered');
  return { sourceId: Number(row.sourceId), columnId: Number(row.columnId), rulesVersion: Number(row.rulesVersion) };
}

function validateExisting(task: ExistingFixtureTask): FixtureTaskSeedResult {
  if (task.taskKey !== FIXTURE_TASK_KEY || task.executionMode !== 'fixture' || task.fixtureId !== FIXTURE_ID || task.taskType !== 'listing') {
    throw new Error('Existing Fixture task does not match the fixed sample-page-v1 seed');
  }
  return { created: false, taskId: task.id, taskKey: FIXTURE_TASK_KEY, fixtureId: FIXTURE_ID };
}

/**
 * Creates at most one deterministic preview Fixture task. It never accepts a
 * caller-supplied fixture id and never updates or deletes an existing task.
 */
export async function createSinglePreviewFixtureTask(env: Env, now: string): Promise<FixtureTaskSeedResult> {
  requirePreview(env);
  const existing = await existingTask(env);
  if (existing.length > 0) {
    if (existing.length !== 1) throw new Error('Preview Fixture task store is not empty; refusing to create another task');
    return validateExisting(existing[0]);
  }
  const source = await fixtureSourceAndColumn(env);
  validateSingleFixtureSeed({ executionMode: 'fixture', fixtureId: FIXTURE_ID, sourceUrl: FIXTURE_LIST_URL });
  const result = await enqueueTask(env, {
    key: FIXTURE_TASK_KEY,
    type: 'listing',
    date: FIXTURE_ARCHIVE_DATE,
    sourceId: source.sourceId,
    columnId: source.columnId,
    rulesVersion: source.rulesVersion,
    payload: { fixtureId: FIXTURE_ID, executionMode: 'fixture', sourceUrl: FIXTURE_LIST_URL },
    executionMode: 'fixture',
    fixtureId: FIXTURE_ID,
  }, now).run();
  if (result.meta.changes !== 1) {
    const after = await existingTask(env);
    if (after.length === 1) return validateExisting(after[0]);
    throw new Error('Fixture task insert did not create exactly one task');
  }
  const created = await env.DB.prepare('SELECT id FROM collection_tasks WHERE task_key=?').bind(FIXTURE_TASK_KEY).first<{ id: number }>();
  if (!created) throw new Error('Fixture task was inserted but could not be read back');
  return { created: true, taskId: Number(created.id), taskKey: FIXTURE_TASK_KEY, fixtureId: FIXTURE_ID };
}
