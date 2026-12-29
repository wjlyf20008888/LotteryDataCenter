import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { assertOrganizerRuleTriggerMigration } from '../src/organizer-rule-migration-guard';

describe('rule trigger migration', () => {
  it('blocks old expensive triggers and removes only the nine rule triggers', async () => {
    const raw = new DatabaseSync(':memory:');
    try {
      const directory = new URL('../migrations/', import.meta.url);
      const files = readdirSync(directory).filter(name => name.endsWith('.sql')).sort();
      const migration = files.find(name => name === '0042_defer_organizer_rule_trigger_work.sql');
      expect(migration).toBeTruthy();
      for (const name of files) {
        if (name === migration) continue;
        raw.exec(readFileSync(new URL(name, directory), 'utf8'));
      }
      const db = { prepare(sql: string) { return { async first() { return raw.prepare(sql).get() ?? null; } }; } } as unknown as D1Database;
      const triggers = () => raw.prepare("SELECT name FROM sqlite_master WHERE type='trigger' ORDER BY name").all().map(row => String(row.name));
      const before = triggers();
      const ruleTriggers = before.filter(name => name.startsWith('draw_cache_article_organizer_rule'));
      expect(ruleTriggers).toHaveLength(9);
      await expect(assertOrganizerRuleTriggerMigration(db)).rejects.toThrow('0042');
      const sql = readFileSync(new URL(migration!, directory), 'utf8');
      raw.exec(sql);
      await expect(assertOrganizerRuleTriggerMigration(db)).resolves.toBeUndefined();
      expect(triggers()).toEqual(before.filter(name => !ruleTriggers.includes(name)));
      expect(triggers().length).toBeGreaterThan(0);
      raw.exec(sql);
      expect(triggers()).toEqual(before.filter(name => !ruleTriggers.includes(name)));
    } finally { raw.close(); }
  });
});
