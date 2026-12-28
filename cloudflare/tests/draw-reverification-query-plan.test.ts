import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { LOTTERY_ID } from '../src/domain';
import { reverifyAffectedDraws } from '../src/draw-reverification';

/** Capture the production query, including its bound parameters, without writes. */
async function captureCandidateQuery(recordIds?: number[]) {
  let query = '';
  let parameters: SQLInputValue[] = [];
  let cacheQuery = '';
  let cacheParameters: SQLInputValue[] = [];
  const db = {
    prepare(sql: string) {
      return { bind(...values: SQLInputValue[]) {
        return { sql, values, async all() { query = sql; parameters = values; return { results: [] }; } };
      } };
    },
    async batch(statements: Array<{ sql: string; values: SQLInputValue[] }>) {
      if (statements[0].sql.includes('INSERT INTO article_organizer_year_evidence_cache')) {
        cacheQuery = statements[0].sql; cacheParameters = statements[0].values;
      }
      return [{ success: true, meta: { changes: 0 } }];
    },
  } as unknown as Pick<D1Database, 'prepare' | 'batch'>;
  await reverifyAffectedDraws(db, [{ issueYear: 2026, issueNo: 361 }, { issueYear: 2025, issueNo: 360 }], { recordIds });
  if (!query || !query.includes('WITH candidates AS') || !cacheQuery.includes('article_organizer_year_evidence_cache')) {
    throw new Error('candidate_query_not_captured');
  }
  return { query, parameters, cacheQuery, cacheParameters };
}

function migratedDatabase() {
  const sqlite = new DatabaseSync(':memory:', { enableForeignKeyConstraints: false });
  try {
    const migrations = new URL('../migrations/', import.meta.url);
    for (const name of readdirSync(migrations).filter((file) => file.endsWith('.sql')).sort()) {
      sqlite.exec(readFileSync(new URL(name, migrations), 'utf8'));
    }
    sqlite.exec('PRAGMA foreign_keys=OFF');
    return sqlite;
  } catch (error) {
    sqlite.close();
    throw error;
  }
}

function seedLegacyCases(sqlite: DatabaseSync) {
  const source = sqlite.prepare(`INSERT INTO sources(id,source_key,name,base_url,lottery_id,created_at,updated_at)
    VALUES(?,?,?,?,?,'t','t')`);
  source.run(1, 'test', 'test', 'https://example.test', LOTTERY_ID);
  source.run(2, 'other', 'other', 'https://other.test', 'other_lottery');
  const series = sqlite.prepare(`INSERT INTO article_organizer_series
    (id,source_id,column_id,series_key,raw_title,normalized_title,gameplay,sub_play,direction,recognition_status,updated_at)
    VALUES(?,?,1,?,'title','title','号码','特码','正选','recognized','t')`);
  const record = sqlite.prepare(`INSERT INTO article_organizer_records
    (id,series_id,issue_no,issue_key,issue_year,mark,numbers_json,pick_text,source_label,evidence_json,updated_at)
    VALUES(?,?,?,?,?,'observed','[49]','49','特码','{}','t')`);
  const snapshot = sqlite.prepare(`INSERT INTO article_organizer_evidence_snapshots
    (id,record_id,source_id,column_id,issue_key,issue_no,issue_year,raw_title,body_fragment,pick_text,numbers_json,direction,evidence_hash,captured_at)
    VALUES(?,?,?,1,?,?,?,'title',?,?,?,'正选',?,?)`);
  const cases: Array<[number, number, number | null, number]> = [
    [1, 361, null, 1], // Consistent legacy year with matching evidence.
    [2, 361, null, 1], // Conflicting explicit years.
    [3, 361, null, 1], // Year exists but pick evidence differs.
    [4, 361, null, 1], // No evidence.
    [5, 361, 2026, 1], // Explicit year, undated pre-draw snapshot.
    [6, 361, 2025, 1], // Same issue number in a different year.
    [7, 361, 2026, 1], // Snapshot after the draw.
    [8, 361, null, 1], // Legacy year outside requested keys.
    [9, 361, 2026, 2], // Another lottery.
    [10, 360, null, 1], // Legacy year for the second requested issue.
    [11, 361, null, 1], // Evidence belongs to another source.
  ];
  for (const [id, no, year, sourceId] of cases) {
    series.run(id, sourceId, `series-${id}`);
    record.run(id, id, no, `issue-${no}`, year);
  }
  let sid = 0;
  const add = (recordId: number, no: number, year: number | null, pick = '49', sourceId = 1, date = '2026-12-20T00:00:00Z') => {
    sid++;
    snapshot.run(sid, recordId, sourceId, `issue-${no}`, no, year, year === null ? '' : `${year}年${no}期`, pick, '[49]', `hash-${sid}`, date);
  };
  add(1, 361, 2026);
  add(2, 361, 2026); add(2, 361, 2025);
  add(3, 361, 2026, 'different');
  add(5, 361, 2026, '49', 1, '2026-12-20 00:00:00');
  add(6, 361, 2025);
  add(7, 361, 2026, '49', 1, '2026-12-28T00:00:00Z');
  add(8, 361, 2024);
  add(10, 360, 2025, '49', 1, '2025-12-20T00:00:00Z');
  add(11, 361, 2026, '49', 2);
  const draw = sqlite.prepare(`INSERT INTO issues
    (lottery_id,issue_year,issue_no,draw_date,numbers_json,source_ref,source_verified,status,created_at,updated_at)
    VALUES(?,?,?,?, '[1,2,3,4,5,6,49]','source',1,'confirmed','t','t')`);
  draw.run(LOTTERY_ID, 2026, 361, '2026-12-27');
  draw.run(LOTTERY_ID, 2025, 360, '2025-12-27');
}

describe('draw reverification candidate query', () => {
  it('materializes candidates and searches snapshots by record_id under the migration indexes', async () => {
    const { query, parameters, cacheQuery, cacheParameters } = await captureCandidateQuery();
    const sqlite = migratedDatabase();
    try {
      const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...parameters)
        .map((row) => String(row.detail));
      expect(plan.some((detail) => detail.includes('MATERIALIZE candidates'))).toBe(true);
      expect(plan.some((detail) => /SEARCH r USING (?:COVERING )?INDEX \S+ \(issue_no=\?\)/u.test(detail))).toBe(true);
      for (const [sql, params] of [[query, parameters], [cacheQuery, cacheParameters]] as const) {
        const details = sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map((row) => String(row.detail));
        expect(details.some((detail) => detail.includes('idx_article_organizer_snapshots_record'))).toBe(true);
      }
    } finally { sqlite.close(); }
  });

  it('resolves legacy candidates from source evidence without inferring a year', async () => {
    const { query, parameters, cacheQuery, cacheParameters } = await captureCandidateQuery();
    const sqlite = migratedDatabase();
    try {
      seedLegacyCases(sqlite);
      sqlite.prepare(cacheQuery).run(...cacheParameters);
      const optimized = sqlite.prepare(query).all(...parameters).sort((a, b) => Number(a.id) - Number(b.id));
      expect(optimized.map((row) => [row.id, row.resolvedYear, row.timingSnapshotId])).toEqual([
        [1, 2026, 1], [2, null, null], [3, null, null], [4, null, null],
        [5, 2026, null], [7, 2026, null], [10, 2025, 9], [11, null, null],
      ]);
    } finally { sqlite.close(); }
  });

  it('uses the record primary key for bounded cache resolution and candidate lookup', async () => {
    const { query, parameters, cacheQuery, cacheParameters } = await captureCandidateQuery([1, 2]);
    const sqlite = migratedDatabase();
    try {
      for (const [sql, params] of [[query, parameters], [cacheQuery, cacheParameters]] as const) {
        const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map((row) => String(row.detail));
        expect(plan.some((detail) => /SEARCH r USING INTEGER PRIMARY KEY \(rowid=\?\)/u.test(detail))).toBe(true);
      }
    } finally { sqlite.close(); }
  });
});
