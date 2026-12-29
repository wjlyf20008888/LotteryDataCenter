import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readOrganizerRuleCatalog } from '../src/article-organizer';
import { lotteryManagerBaselineAttributes } from '../src/article-organizer-rule-library';
import type { Env } from '../src/domain';

describe('deployed rule seed read model', () => {
  it('reads the actual 0030 reference mappings without treating them as unscoped custom rules', async () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      for (const name of ['0029_article_organizer_rule_library.sql', '0030_lotterymanager_verified_number_attributes_2026.sql',
        '0033_article_organizer_rule_value_source_key.sql']) {
        sqlite.exec(readFileSync(new URL('../migrations/' + name, import.meta.url), 'utf8'));
      }
      class Statement {
        constructor(readonly sql: string, readonly params: (string | number | null)[] = []) {}
        bind(...params: (string | number | null)[]) { return new Statement(this.sql, params); }
        async all() { return { results: sqlite.prepare(this.sql).all(...this.params) }; }
        async first() { return sqlite.prepare(this.sql).get(...this.params) ?? null; }
      }
      const DB = { prepare: (sql: string) => new Statement(sql) } as unknown as Env['DB'];
      const { numberAttributes, provenance } = await readOrganizerRuleCatalog({ DB }, 2026, undefined, true);
      const reference = lotteryManagerBaselineAttributes(2026);
      expect(numberAttributes).toHaveLength(49);
      for (const row of reference) for (const [category, value] of Object.entries(row.values)) {
        expect(numberAttributes[row.number - 1].values[category], `${row.number} ${category}`).toBe(value);
      }
      expect(provenance?.[0].attributes.波色.rules[0].version).toBe('lotterymanager-2026-v1');
      expect(numberAttributes[0].statuses.五行).toBe('pending_review');
      sqlite.exec("UPDATE article_organizer_rule_catalog SET is_enabled=0 WHERE rule_key='builtin.波色'");
      const disabled = await readOrganizerRuleCatalog({ DB }, 2026);
      expect(disabled.numberAttributes[0].statuses.波色).not.toBe('verified');
      expect(disabled.numberAttributes[0].statuses.半波).not.toBe('verified');
    } finally { sqlite.close(); }
  });
});
