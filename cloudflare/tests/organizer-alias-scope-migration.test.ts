import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('corrects only the three unchanged misclassified aliases, idempotently', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE article_organizer_rules(id INTEGER PRIMARY KEY,rule_type TEXT,rule_scope TEXT,
      pattern TEXT,replacement TEXT,gameplay TEXT,updated_at TEXT,is_enabled INTEGER);
      INSERT INTO article_organizer_rules VALUES
      (1,'gameplay_alias','单双','大小|大数|小数','大小','大小','old',1),
      (2,'gameplay_alias','头数','尾数|尾数预测','尾数','尾数','old',1),
      (3,'gameplay_alias','头数','合数|合数预测','合数','合数','old',1),
      (4,'gameplay_alias','头数','合数|自定义','合数','合数','old',0);`);
    const sql = readFileSync(new URL('../migrations/0041_correct_organizer_alias_scopes.sql', import.meta.url), 'utf8');
    db.exec(sql);
    expect(db.prepare('SELECT rule_scope FROM article_organizer_rules ORDER BY id').all().map(r => r.rule_scope))
      .toEqual(['大小','尾数','合数','头数']);
    const first = db.prepare('SELECT * FROM article_organizer_rules ORDER BY id').all();
    db.exec(sql);
    expect(db.prepare('SELECT * FROM article_organizer_rules ORDER BY id').all()).toEqual(first);
  } finally { db.close(); }
});
