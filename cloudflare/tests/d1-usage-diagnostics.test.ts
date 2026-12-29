import { describe, expect, it } from 'vitest';
import { createD1UsageTracker, summarizeD1Usage } from '../src/resource-monitor';

describe('request-local D1 diagnostics', () => {
  it('captures first and batch metadata without exposing bindings or SQL literals', async () => {
    class Statement {
      constructor(readonly sql: string, readonly values: unknown[] = []) {}
      bind(...values: unknown[]) { return new Statement(this.sql, values); }
      async all() { return { results: [{ value: this.values[0] }], meta: { rows_read: 12, rows_written: 0 } }; }
      async first() { return { value: this.values[0] }; }
      async run() { return { meta: { rows_read: 2, rows_written: 1 } }; }
    }
    const db = { prepare: (sql: string) => new Statement(sql),
      batch: async (statements: Statement[]) => Promise.all(statements.map(s => s.run())) } as unknown as D1Database;
    const tracker = createD1UsageTracker(db, undefined, true);
    expect(await tracker.db.prepare("SELECT ? AS value WHERE 'private-literal'='private-literal'").bind('private-binding').first('value')).toBe('private-binding');
    await tracker.db.batch([tracker.db.prepare('UPDATE example SET value=?').bind('private-binding')]);
    expect(summarizeD1Usage(tracker.results)).toEqual({ rowsRead: 14, rowsWritten: 1 });
    expect(tracker.querySamples).toHaveLength(2);
    expect(JSON.stringify(tracker.querySamples)).not.toContain('private-');
    expect(tracker.calls).toBe(2);
  });
});
