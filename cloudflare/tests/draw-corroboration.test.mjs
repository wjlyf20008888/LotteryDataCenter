import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { prepareCorroborationSql } from '../scripts/prepare-draw-corroboration.mjs';

const document = JSON.parse(readFileSync(new URL('../data/draw-corroborations/2026-352-361.json', import.meta.url), 'utf8'));
const migration = readFileSync(new URL('../migrations/0032_draw_source_corroborations.sql', import.meta.url), 'utf8');

describe('reviewed draw corroborations', () => {
  it('attaches only exact existing draws and is idempotent without changing source flags', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`CREATE TABLE issues(id INTEGER PRIMARY KEY,lottery_id TEXT,issue_year INTEGER,issue_no INTEGER,
        draw_date TEXT,numbers_json TEXT,source_ref TEXT,source_verified INTEGER,status TEXT);
        CREATE VIEW article_organizer_draw_check_current AS SELECT 1;`);
      db.exec(migration);
      const insert = db.prepare('INSERT INTO issues VALUES(?,?,?,?,?,?,?,?,?)');
      for (const [index, draw] of document.draws.entries()) insert.run(index + 1, document.lotteryId, draw.year, draw.issue,
        draw.date, JSON.stringify(index === 0 ? [1,2,3,4,5,6,7] : draw.numbers),
        'https://history.macaumarksix.com/history/macaujc2/y/2026', 0, 'source_reported');
      const sql = prepareCorroborationSql(document);
      db.exec(sql);
      db.exec(sql);
      expect(db.prepare('SELECT count(*) AS n FROM draw_source_corroborations').get().n).toBe(18);
      expect(db.prepare('SELECT count(*) AS n FROM issues WHERE source_verified<>0').get().n).toBe(0);
      expect(db.prepare('SELECT count(*) AS n FROM draw_source_corroborations WHERE issue_id=1').get().n).toBe(0);
    } finally { db.close(); }
  });

  it('rejects duplicate identities, invalid numbers and upstream self-corroboration', () => {
    expect(() => prepareCorroborationSql({ ...document, draws: [document.draws[0], document.draws[0]] })).toThrow();
    expect(() => prepareCorroborationSql({ ...document, draws: [{ ...document.draws[0], numbers: [1,1,2,3,4,5,6] }] })).toThrow();
    expect(() => prepareCorroborationSql({ ...document, evidenceUrls: ['https://macaumarksix.com/a','https://example.com/b'] })).toThrow();
  });
});
