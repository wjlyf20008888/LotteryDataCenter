/** Per-request D1 metadata for the authenticated organizer page. No SQL,
 * values, or credentials are logged, and no monitoring-table writes occur. */
export function trackOrganizerPageUsage(db: D1Database) {
  const usage = { rowsRead: 0, rowsWritten: 0, statements: 0, incomplete: false };
  const originals = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
  const collect = (result: unknown) => {
    if (Array.isArray(result)) { result.forEach(collect); return; }
    const meta = (result as { meta?: { rows_read?: number; rows_written?: number } } | null)?.meta;
    if (typeof meta?.rows_read !== 'number' || typeof meta?.rows_written !== 'number') {
      usage.incomplete = true;
      return;
    }
    usage.rowsRead += meta.rows_read;
    usage.rowsWritten += meta.rows_written;
  };
  const wrap = (statement: D1PreparedStatement): D1PreparedStatement => {
    const proxy = new Proxy(statement, {
      get(target, key) {
        if (key === 'bind') return (...values: unknown[]) => wrap(target.bind(...values));
        if (key === 'first') return async (column?: string) => {
          // D1 first() omits metadata. all() executes the same statement once.
          usage.statements++;
          const result = await target.all<Record<string, unknown>>();
          collect(result);
          const row = result.results?.[0] ?? null;
          if (row === null || column === undefined) return row;
          if (!(column in row)) throw new Error(`D1 column not found: ${column}`);
          return row[column];
        };
        if (key === 'all' || key === 'run') return async (...args: unknown[]) => {
          usage.statements++;
          const result = await Reflect.apply(target[key], target, args);
          collect(result);
          return result;
        };
        if (key === 'raw') return async (...args: unknown[]) => {
          usage.statements++;
          usage.incomplete = true;
          return Reflect.apply(target.raw, target, args);
        };
        return Reflect.get(target, key, target);
      },
    });
    originals.set(proxy, statement);
    return proxy;
  };
  const tracked = new Proxy(db, {
    get(target, key) {
      if (key === 'prepare') return (sql: string) => wrap(target.prepare(sql));
      if (key === 'batch') return async (statements: D1PreparedStatement[]) => {
        usage.statements += statements.length;
        const result = await target.batch(statements.map(item => originals.get(item) ?? item));
        collect(result);
        return result;
      };
      return Reflect.get(target, key, target);
    },
  }) as D1Database;
  return { db: tracked, usage };
}
