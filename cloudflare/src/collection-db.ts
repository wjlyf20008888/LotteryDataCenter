import type { Env } from './domain';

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
  function spend() {
    if (queries >= limit) throw new Error('Collection invocation D1 budget exhausted');
    queries++;
  }
  const prepared = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
  function wrapStatement(statement: D1PreparedStatement): D1PreparedStatement {
    const wrapped = new Proxy(statement, {
      get(target, key) {
        if (key === 'bind') return (...values: unknown[]) => wrapStatement(target.bind(...values));
        if (key === 'first' || key === 'all' || key === 'run' || key === 'raw') {
          return (...args: unknown[]) => {
            spend();
            return Reflect.apply(target[key], target, args);
          };
        }
        return Reflect.get(target, key, target);
      },
    });
    prepared.set(wrapped, statement);
    return wrapped;
  }
  const db = new Proxy(env.DB, {
    get(target, key) {
      if (key === 'prepare') return (sql: string) => wrapStatement(target.prepare(sql));
      if (key === 'batch') return (statements: D1PreparedStatement[]) => {
        spend();
        return target.batch(statements.map((statement) => prepared.get(statement) ?? statement));
      };
      return Reflect.get(target, key, target);
    },
  });
  try {
    return await work({ ...env, DB: db });
  } finally {
    const stats = { kind, queries, limit } as const;
    console.info('collection.d1', stats);
    onComplete?.(stats);
  }
}
