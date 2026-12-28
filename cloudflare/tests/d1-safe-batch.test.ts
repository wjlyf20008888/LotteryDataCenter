import { describe, expect, it, vi } from 'vitest';
import {
  D1_MAX_PARAMS,
  D1_SAFE_BATCH_SIZE,
  prepareD1BoundStatement,
  runD1SafeBatch,
  safeParameterChunks,
} from '../src/d1-safe-batch';

describe('safeParameterChunks', () => {
  it('accounts for fixed and per-row parameters, including the exact limit', () => {
    const rows = Array.from({ length: 67 }, (_, index) => index);
    const chunks = safeParameterChunks(rows, { fixedParams: 4, paramsPerRow: 3 });
    expect(D1_MAX_PARAMS).toBe(100);
    expect(chunks.map((chunk) => chunk.length)).toEqual([32, 32, 3]);
    expect(chunks.flat()).toEqual(rows);
    expect(4 + chunks[0].length * 3).toBe(100);
    expect(rows).toHaveLength(67);
    expect(chunks[0]).not.toBe(rows);
  });

  it('supports a lower limit and single-row chunks', () => {
    expect(safeParameterChunks([1, 2, 3], { fixedParams: 2, paramsPerRow: 3, maxParams: 7 }))
      .toEqual([[1], [2], [3]]);
    expect(safeParameterChunks(Array.from({ length: 101 }, (_, i) => i), { paramsPerRow: 1 })
      .map((chunk) => chunk.length)).toEqual([100, 1]);
    expect(safeParameterChunks([], { paramsPerRow: 1 })).toEqual([]);
  });

  it.each([
    { paramsPerRow: 0 },
    { paramsPerRow: -1 },
    { paramsPerRow: 1.5 },
    { paramsPerRow: NaN },
    { paramsPerRow: Infinity },
    { paramsPerRow: 101 },
    { fixedParams: -1, paramsPerRow: 1 },
    { fixedParams: 0.5, paramsPerRow: 1 },
    { fixedParams: 100, paramsPerRow: 1 },
    { fixedParams: 99, paramsPerRow: 2 },
    { maxParams: 101, paramsPerRow: 1 },
    { maxParams: 0, paramsPerRow: 1 },
    { maxParams: 1.5, paramsPerRow: 1 },
    { maxParams: 4, fixedParams: 4, paramsPerRow: 1 },
  ])('rejects invalid options even for no rows: %o', (options) => {
    expect(() => safeParameterChunks([], options)).toThrow(RangeError);
  });
});

describe('prepareD1BoundStatement', () => {
  it('binds dynamic values at the limit and rejects excess before preparing', () => {
    const bound = {} as D1PreparedStatement;
    const bind = vi.fn(() => bound);
    const prepared = { bind } as unknown as D1PreparedStatement;
    const prepare = vi.fn(() => prepared);
    const db = { prepare } as unknown as D1Database;
    const values = Array.from({ length: 100 }, (_, i) => i);
    const sql = `SELECT ${values.map(() => '?').join(',')}`;
    expect(prepareD1BoundStatement(db, sql, values)).toBe(bound);
    expect(prepare).toHaveBeenCalledWith(sql);
    expect(bind).toHaveBeenCalledWith(...values);
    expect(() => prepareD1BoundStatement(db, sql, [...values, 101])).toThrow(RangeError);
    expect(prepare).toHaveBeenCalledTimes(1);
  });

  it('returns an unbound prepared statement when there are no parameters', () => {
    const bind = vi.fn();
    const statement = { bind } as unknown as D1PreparedStatement;
    const db = { prepare: vi.fn(() => statement) } as unknown as D1Database;
    expect(prepareD1BoundStatement(db, 'SELECT 1')).toBe(statement);
    expect(bind).not.toHaveBeenCalled();
  });
});

describe('runD1SafeBatch', () => {
  const statements = (count: number) =>
    Array.from({ length: count }, (_, id) => ({ id }) as unknown as D1PreparedStatement);

  it('runs batches sequentially and preserves result order', async () => {
    const input = statements(5);
    let active = 0;
    let peak = 0;
    const batch = vi.fn(async (items: D1PreparedStatement[]) => {
      active += 1;
      peak = Math.max(peak, active);
      await Promise.resolve();
      active -= 1;
      return items.map((item) => ({ results: [(item as unknown as { id: number }).id] }));
    });
    const result = await runD1SafeBatch<number>({ batch } as unknown as D1Database, input, 2);
    expect(batch.mock.calls.map(([items]) => items.length)).toEqual([2, 2, 1]);
    expect(result.flatMap((item) => item.results)).toEqual([0, 1, 2, 3, 4]);
    expect(peak).toBe(1);
  });

  it('uses the default batch size and never submits an empty batch', async () => {
    const batch = vi.fn(async () => []);
    const db = { batch } as unknown as D1Database;
    expect(await runD1SafeBatch(db, [])).toEqual([]);
    expect(batch).not.toHaveBeenCalled();
    await runD1SafeBatch(db, statements(D1_SAFE_BATCH_SIZE + 1));
    expect(batch.mock.calls).toHaveLength(2);
  });

  it.each([0, -1, 1.5, 101, NaN, Infinity])('rejects invalid batch size %s', async (size) => {
    const batch = vi.fn();
    await expect(runD1SafeBatch({ batch } as unknown as D1Database, statements(1), size))
      .rejects.toThrow(RangeError);
    expect(batch).not.toHaveBeenCalled();
  });

  it('propagates failure and stops before later batches', async () => {
    const error = new Error('D1 failure');
    const batch = vi.fn().mockResolvedValueOnce([]).mockRejectedValueOnce(error);
    await expect(runD1SafeBatch({ batch } as unknown as D1Database, statements(5), 2))
      .rejects.toBe(error);
    expect(batch).toHaveBeenCalledTimes(2);
  });
});
describe('local D1 integration', () => {
  it('executes parameter-aware SQL and rolls back a failed batch', async () => {
    const { getPlatformProxy } = await import('wrangler');
    const local = await getPlatformProxy<{ DB: D1Database }>({
      configPath: 'wrangler.collector-local.toml',
      persist: false,
      remoteBindings: false,
    });
    try {
      const db = local.env.DB;
      await db.prepare('CREATE TABLE safe_batch_test (group_id TEXT NOT NULL, value INTEGER PRIMARY KEY)').run();
      const rows = Array.from({ length: 200 }, (_, i) => i + 1);
      const chunks = safeParameterChunks(rows, { fixedParams: 1, paramsPerRow: 1 });
      const statements = chunks.map((chunk) => prepareD1BoundStatement(
        db,
        `INSERT INTO safe_batch_test (group_id, value) SELECT ?, column1 FROM (VALUES ${chunk.map(() => '(?)').join(',')})`,
        ['group-a', ...chunk],
      ));
      expect((await runD1SafeBatch(db, statements, 2))).toHaveLength(3);
      expect(await db.prepare('SELECT COUNT(*) AS count FROM safe_batch_test WHERE group_id = ?')
        .bind('group-a').first<number>('count')).toBe(200);

      const duplicate = () => prepareD1BoundStatement(db,
        'INSERT INTO safe_batch_test (group_id, value) VALUES (?, ?)', ['group-b', 1000]);
      await expect(runD1SafeBatch(db, [duplicate(), duplicate()], 2)).rejects.toThrow();
      expect(await db.prepare('SELECT COUNT(*) AS count FROM safe_batch_test WHERE group_id = ?')
        .bind('group-b').first<number>('count')).toBe(0);
    } finally {
      await local.dispose();
    }
  }, 30000);
});