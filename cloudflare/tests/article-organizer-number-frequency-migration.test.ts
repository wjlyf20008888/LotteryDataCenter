import { readNumberFrequencyReadModel } from '../src/article-organizer-number-frequency';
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

  it('reads real SQLite 363 before first run, retains 364 existing 218 participation, and switches periods without writes', async () => {
    const db=createDatabase();
    try {
      db.exec('CREATE TABLE article_organizer_ten_plus_archive (id INTEGER PRIMARY KEY, archive_date TEXT, current_issue_no INTEGER)');
      const insert=db.prepare('INSERT INTO article_organizer_ten_plus_archive(archive_date,current_issue_no) VALUES(?,?)');
      for(const [date,issue,count] of [['2026-12-28',362,292],['2026-12-29',363,287],['2026-12-30',364,287],['2027-01-01',1,1]] as const) {
        for(let n=0;n<count;n++)insert.run(date,issue);
      }
      for(const [scope,count] of [['front_six',0],['seventh',178],['all_7',40]] as const) {
        const key='2026-12-30:364:'+scope;
        insertRun(db,{runKey:key,archiveDate:'2026-12-30',issueNo:364,scope});
        db.prepare('UPDATE article_organizer_number_frequency_runs SET archive_article_count=287, participating_article_count=?, positive_article_count=? WHERE run_key=?').run(count,count,key);
        const row=db.prepare("INSERT INTO article_organizer_number_frequency_rows VALUES(?,?,?,0,0,0,'[]','[]')");
        for(let n=1;n<=49;n++)row.run(key,n,n);
      }
      const before=db.prepare('SELECT * FROM article_organizer_number_frequency_runs ORDER BY run_key').all();
      const adapter={prepare(sql:string){
        const statement=db.prepare(sql);
        const bound=(args:any[]=[])=>({first:async()=>statement.get(...args)??null,all:async()=>({results:statement.all(...args)})});
        return {...bound(),bind:(...args:any[])=>bound(args)};
      },batch:async()=>{throw Error('read model must never write');}} as unknown as Pick<D1Database,'prepare'|'batch'>;
      const missing=await readNumberFrequencyReadModel(adapter,{archiveDate:'2026-12-29',issueNo:363});
      expect(missing.cacheState).toBe('not_run');
      expect(missing.period).toEqual({archiveDate:'2026-12-29',issueNo:363});
      expect(missing.periods).toEqual(expect.arrayContaining([{archiveDate:'2026-12-29',issueNo:363,count:287},{archiveDate:'2026-12-28',issueNo:362,count:292},{archiveDate:'2027-01-01',issueNo:1,count:1}]));
      const ready=await readNumberFrequencyReadModel(adapter,{archiveDate:'2026-12-30',issueNo:364});
      expect(ready.cacheState).toBe('ready');
      expect(ready.period).toEqual({archiveDate:'2026-12-30',issueNo:364});
      expect(ready.participatingArticleCount).toBe(218);
      expect(ready.scopes.front_six?.participatingArticleCount).toBe(0);
      expect(ready.scopes.seventh?.participatingArticleCount).toBe(178);
      expect(ready.scopes.all_7?.participatingArticleCount).toBe(40);
      expect((await readNumberFrequencyReadModel(adapter,{archiveDate:'2027-01-01',issueNo:1})).period).toEqual({archiveDate:'2027-01-01',issueNo:1});
      expect(db.prepare('SELECT * FROM article_organizer_number_frequency_runs ORDER BY run_key').all()).toEqual(before);
    } finally {db.close();}
  });

});
