import type { Env } from './domain';
import { createD1UsageTracker, recordResourceUsage } from './resource-monitor';

export interface CollectionBudgetStats {
  kind: 'cron' | 'queue';
  queries: number;
  limit: number;
}

// Count binding calls actually issued. A D1 batch is a single invocation query.
export async function withCollectionBudget<T>(
  env: Env, kind: 'cron' | 'queue', work: (counted: Env) => Promise<T>, onComplete?: (stats: CollectionBudgetStats) => void,
): Promise<T> {
  // A cron invocation may inspect and enqueue several enabled columns in one
  // window. Keep the tighter queue budget, but allow the seven-column dynamic
  // scheduler to finish its per-column read/insert/update sequence instead of
  // stopping after the fourth column.
  const limit = kind === 'cron' ? 64 : 16;
  let queries = 0;
  const startedAt = new Date().toISOString();
  let status = 'completed';
  function spend() {
    if (queries >= limit) throw new Error('Collection invocation D1 budget exhausted');
    queries++;
  }
  const tracker = createD1UsageTracker(env.DB, spend);
  const db = tracker.db;
  try {
    return await work({ ...env, DB: db });
  } catch (error) {
    status = 'failed';
    throw error;
  } finally {
    const stats = { kind, queries, limit } as const;
    console.info('collection.d1', stats);
    onComplete?.(stats);
    await recordResourceUsage(env, `collection.${kind}`, tracker.results, startedAt, status, { budgetQueries: queries, budgetLimit: limit });
  }
}
