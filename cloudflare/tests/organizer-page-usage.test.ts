import { describe, expect, it } from 'vitest';
import { trackOrganizerPageUsage } from '../src/organizer-page-usage';

describe('organizer page D1 metadata', () => {
  it('collects actual result metadata for first, all and batch without additional statements', async () => {
    let calls = 0;
    const statement = {
      bind() { return this; },
      async all() { calls++; return { results: [{ n: 7 }], meta: { rows_read: 12, rows_written: 0 } }; },
    };
    const db = {
      prepare() { return statement; },
      async batch(items: typeof statement[]) { return Promise.all(items.map(item => item.all())); },
    };
    const tracker = trackOrganizerPageUsage(db as unknown as D1Database);
    expect(await tracker.db.prepare('SELECT').bind(1).first('n')).toBe(7);
    expect((await tracker.db.prepare('SELECT').all()).results).toEqual([{ n: 7 }]);
    await tracker.db.batch([tracker.db.prepare('SELECT'), tracker.db.prepare('SELECT')]);
    expect(calls).toBe(4);
    expect(tracker.usage).toEqual({ rowsRead: 48, rowsWritten: 0, statements: 4, incomplete: false });
  });
  it('does not invent counters when metadata is missing', async () => {
    const db = { prepare: () => ({ all: async () => ({ results: [] }) }) };
    const tracker = trackOrganizerPageUsage(db as unknown as D1Database);
    expect(await tracker.db.prepare('SELECT').first()).toBeNull();
    expect(tracker.usage.incomplete).toBe(true);
  });
});
