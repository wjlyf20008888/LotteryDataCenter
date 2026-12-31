import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const migration = readFileSync(new URL('../migrations/0048_article_organizer_number_frequency.sql', import.meta.url), 'utf8');

function createDatabase(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  // This is the legacy table shape from 0025. The migration must not alter it.
  db.exec(`
    CREATE TABLE article_organizer_frequency (
      series_id INTEGER NOT NULL,
      gameplay TEXT NOT NULL,
      sub_play TEXT NOT NULL,
      direction TEXT NOT NULL,
      number INTEGER NOT NULL,
      count INTEGER NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (series_id, number)
    );
    INSERT INTO article_organizer_frequency
      (series_id, gameplay, sub_play, direction, number, count, updated_at)
    VALUES (7, '号码', '平码', '正选', 1, 3, '2026-12-30T00:00:00Z');
  `);
  db.exec(migration);
  return db;
}

function insertRun(db: DatabaseSync, values: {
  runKey: string;
  archiveDate: string;
  issueNo: number;
  scope: 'front_six' | 'seventh' | 'all_7';
  skippedArticles?: unknown[];
}): void {
  db.prepare(`
    INSERT INTO article_organizer_number_frequency_runs(
      run_key, archive_date, issue_no, scope, archive_article_count,
      participating_article_count, positive_article_count, exclusion_article_count,
      skipped_article_count, skipped_by_reason_json, skipped_articles_json,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(run_key) DO UPDATE SET
      archive_article_count=excluded.archive_article_count,
      participating_article_count=excluded.participating_article_count,
      positive_article_count=excluded.positive_article_count,
      exclusion_article_count=excluded.exclusion_article_count,
      skipped_article_count=excluded.skipped_article_count,
      skipped_by_reason_json=excluded.skipped_by_reason_json,
      skipped_articles_json=excluded.skipped_articles_json,
      updated_at=excluded.updated_at
  `).run(
    values.runKey, values.archiveDate, values.issueNo, values.scope,
    10, 1, 1, 0, values.skippedArticles?.length ?? 0,
    JSON.stringify({ direction_pending: values.skippedArticles?.length ?? 0 }),
    JSON.stringify(values.skippedArticles ?? []),
    '2026-12-31T00:00:00Z', '2026-12-31T00:00:00Z',
  );
}

describe('0048 independent number-frequency persistence', () => {
  it('is additive and preserves the legacy frequency table exactly', () => {
    const db = createDatabase();
    const before = db.prepare('SELECT * FROM article_organizer_frequency').all();

    expect(db.prepare('SELECT COUNT(*) AS count FROM article_organizer_number_frequency_runs').get()).toMatchObject({ count: 0 });
    expect(db.prepare('SELECT COUNT(*) AS count FROM article_organizer_number_frequency_rows').get()).toMatchObject({ count: 0 });
    expect(db.prepare('SELECT * FROM article_organizer_frequency').all()).toEqual(before);
    expect(migration).not.toMatch(/(?:DROP|ALTER)\s+TABLE\s+article_organizer_frequency/iu);
    db.close();
  });

  it('uses archive_date + issue_no + scope as the bounded run identity', () => {
    const db = createDatabase();
    insertRun(db, { runKey: '2026-12-30:364:front_six', archiveDate: '2026-12-30', issueNo: 364, scope: 'front_six' });
    insertRun(db, { runKey: '2026-12-30:364:seventh', archiveDate: '2026-12-30', issueNo: 364, scope: 'seventh' });
    insertRun(db, { runKey: '2026-12-30:364:all_7', archiveDate: '2026-12-30', issueNo: 364, scope: 'all_7' });
    insertRun(db, { runKey: '2026-12-29:363:front_six', archiveDate: '2026-12-29', issueNo: 363, scope: 'front_six' });

    const selected = db.prepare(`
      SELECT run_key, scope FROM article_organizer_number_frequency_runs
      WHERE archive_date=? AND issue_no=? ORDER BY scope
    `).all('2026-12-30', 364) as Array<{ run_key: string; scope: string }>;
    expect(selected.map(row => row.scope)).toEqual(['all_7', 'front_six', 'seventh']);
    expect(selected.every(row => row.run_key.includes('2026-12-30:364:'))).toBe(true);

    const indexColumns = db.prepare('PRAGMA index_info(idx_article_organizer_number_frequency_period)').all() as Array<{ name: string }>;
    expect(indexColumns.map(column => column.name)).toEqual(['archive_date', 'issue_no', 'scope']);
    const plan = db.prepare(`
      EXPLAIN QUERY PLAN SELECT run_key
      FROM article_organizer_number_frequency_runs
      WHERE archive_date=? AND issue_no=? AND scope=?
    `).all('2026-12-30', 364, 'front_six') as Array<{ detail: string }>;
    const details = plan.map(row => row.detail).join('\n');
    // SQLite may prefer the UNIQUE(archive_date,issue_no,scope) index over the
    // explicit read index. Both are bounded composite lookups; a table scan is
    // the regression this migration is intended to prevent.
    expect(details).toMatch(/SEARCH .*\(archive_date=\? AND issue_no=\?/u);
    expect(details).not.toMatch(/SCAN article_organizer_number_frequency_runs/iu);
    db.close();
  });

  it('is idempotent for repeated runs, ranking rows, and skipped-article reasons', () => {
    const db = createDatabase();
    const skipped = [{ articleKey: 'pending-1', code: 'direction_pending', reason: '方向待核' }];
    const values = { runKey: '2026-12-30:364:front_six', archiveDate: '2026-12-30', issueNo: 364, scope: 'front_six' as const, skippedArticles: skipped };
    insertRun(db, values);
    insertRun(db, values);
    expect(db.prepare('SELECT COUNT(*) AS count FROM article_organizer_number_frequency_runs').get()).toMatchObject({ count: 1 });

    const run = db.prepare('SELECT run_key, skipped_articles_json FROM article_organizer_number_frequency_runs WHERE run_key=?').get(values.runKey) as { run_key: string; skipped_articles_json: string };
    expect(JSON.parse(run.skipped_articles_json)).toEqual(skipped);

    const upsertRow = () => db.prepare(`
      INSERT INTO article_organizer_number_frequency_rows(
        run_key, number, rank, direct_positive_count, exclusion_conversion_count,
        total_count, direct_positive_evidence_json, exclusion_conversion_evidence_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_key, number) DO UPDATE SET
        rank=excluded.rank, direct_positive_count=excluded.direct_positive_count,
        exclusion_conversion_count=excluded.exclusion_conversion_count,
        total_count=excluded.total_count,
        direct_positive_evidence_json=excluded.direct_positive_evidence_json,
        exclusion_conversion_evidence_json=excluded.exclusion_conversion_evidence_json
    `).run(values.runKey, 1, 1, 1, 0, 1, JSON.stringify([{ articleKey: 'a' }]), '[]');
    upsertRow();
    upsertRow();
    expect(db.prepare('SELECT COUNT(*) AS count FROM article_organizer_number_frequency_rows WHERE run_key=?').get(values.runKey)).toMatchObject({ count: 1 });
    expect(db.prepare('SELECT total_count FROM article_organizer_number_frequency_rows WHERE run_key=? AND number=1').get(values.runKey)).toMatchObject({ total_count: 1 });

    expect(db.prepare('SELECT series_id, number, count FROM article_organizer_frequency').all()).toEqual([{ series_id: 7, number: 1, count: 3 }]);
    db.close();
  });
});
