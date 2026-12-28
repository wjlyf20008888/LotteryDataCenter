// Explicit, local-only incident replay. Requires the pinned private backup and prepared payloads.
// Run separately with vitest; normal CI uses the synthetic D1 regression tests.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { organizeArticles } from '../src/article-organizer';
import type { Env } from '../src/domain';
import { snapshotStatements, inputStatements } from '../../scripts/organizer-p0-statements.mjs';
import { CURRENT_SHA256 } from '../../scripts/organizer-recovery-inputs.mjs';
import { retireStaleRunsStatement } from '../../scripts/organizer-p0-retire-runs.mjs';
import { compareFrequencyReplay } from '../../scripts/organizer-362-frequency-replay.mjs';
import { compareHistoryReplay } from '../../scripts/organizer-362-history-replay.mjs';

// The private incident backup is kept outside this checkout. Never write to it.
const dir = process.env.ORGANIZER_362_BACKUP_DIR;
const sha = (v: Buffer) => createHash('sha256').update(v).digest('hex').toUpperCase();

async function replay(strategy: 'legacy' | 'optimized') {
  if (!dir) throw new Error('Set ORGANIZER_362_BACKUP_DIR to the pinned incident backup directory');
  const bytes = readFileSync(join(dir, 'preview-d1.sql'));
  expect(sha(bytes)).toBe(CURRENT_SHA256);
  const sourceUrl = new URL('../src/article-organizer.ts', import.meta.url);
  const sourceSha256 = sha(readFileSync(sourceUrl));
  const manifest = JSON.parse(readFileSync(join(dir, 'p0-payloads/manifest.json'), 'utf8'));
  const sqlite = new DatabaseSync(':memory:');
  let calls = 0, maxBatch = 0, fullViewReads = 0, rolloverReads = 0, atomicBatches = 0;
  let phase = 'setup';
  const measurements = new Map<string, Map<string, { calls: number; changes: number; elapsedMs: number }>>();
  vi.stubGlobal('fetch', async () => { throw new Error('Network disabled in local replay'); });
  try {
    sqlite.exec('PRAGMA foreign_keys=OFF'); sqlite.exec(bytes.toString('utf8'));
    // The Preview database has since applied 0031. Reproduce that schema only
    // in this isolated copy; the pinned incident backup remains unchanged.
    const migration = fileURLToPath(new URL('../migrations/0031_draw_results_by_year.sql', import.meta.url));
    expect(sqlite.prepare("SELECT 1 FROM sqlite_master WHERE name='draw_results'").get()).toBeUndefined();
    sqlite.exec(readFileSync(migration, 'utf8'));
    for (const name of ['0032_draw_source_corroborations.sql', '0033_article_organizer_rule_value_source_key.sql']) {
      sqlite.exec(readFileSync(new URL('../migrations/' + name, import.meta.url), 'utf8'));
    }
    sqlite.exec('PRAGMA foreign_keys=ON');
    function execute(sql: string, params: unknown[]) {
      calls++;
      // Reproduce the prior persistence SQL against an independent copy of
      // exactly the same backup. Recognition and all other SQL stay identical.
      if (strategy === 'legacy' && phase === 'first') {
        if (sql.startsWith('INSERT INTO article_organizer_series(')) {
          // Newly quarantined series have no frequency rows to rebuild. Keep
          // their explicitly materialized zero vector in both strategies.
          sql = sql.replace("json_extract(j.value,'$[17]')", "CASE WHEN json_extract(j.value,'$[8]')='conflict' THEN json_extract(j.value,'$[17]') ELSE '[]' END");
        } else if (sql.startsWith('UPDATE article_organizer_series AS s SET ')) {
          sql = sql.replace("frequency_json=COALESCE(json_extract(j.value,'$[17]'),s.frequency_json)", 'frequency_json=s.frequency_json');
        } else if (sql.startsWith('WITH RECURSIVE nums(n)') && sql.includes("UPDATE article_organizer_runs SET status='invalid'")) {
          sql = `WITH RECURSIVE nums(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM nums WHERE n<49)
            UPDATE article_organizer_series AS s SET frequency_json=(SELECT json_group_array(json_object('number',n,'count',cnt)) FROM
              (SELECT n,COALESCE(f.count,0) AS cnt FROM nums LEFT JOIN article_organizer_frequency f
                ON f.series_id=s.id AND f.number=n ORDER BY cnt DESC,n))
            WHERE s.id IN (SELECT CASE WHEN json_type(j.value,'$[0]')='integer' THEN json_extract(j.value,'$[0]')
              ELSE (SELECT x.id FROM article_organizer_series x WHERE x.source_id=json_extract(j.value,'$[0][0]')
                AND x.column_id=json_extract(j.value,'$[0][1]') AND x.series_key=json_extract(j.value,'$[0][2]') ORDER BY x.id LIMIT 1)
              END FROM json_each(?) j)`;
        }
      }
      const started = performance.now();
      const before = Number(sqlite.prepare('SELECT total_changes() n').get()?.n ?? 0);
      const results = sqlite.prepare(sql).all(...params as never[]);
      const changes = Number(sqlite.prepare('SELECT total_changes() n').get()?.n ?? 0) - before;
      const write = sql.match(/\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(article_organizer_\w+)/i);
      const key = write ? write[1].toUpperCase().replace(/\s+/g, ' ') + ' ' + write[2] : 'read';
      const phaseStats = measurements.get(phase) ?? new Map();
      const stat = phaseStats.get(key) ?? { calls: 0, changes: 0, elapsedMs: 0 };
      stat.calls++; stat.changes += changes; stat.elapsedMs += performance.now() - started;
      phaseStats.set(key, stat); measurements.set(phase, phaseStats);
      return { success: true, results, meta: { changes, rows_read: 0, rows_written: changes, duration: 0, last_row_id: 0 } };
    }
    class Statement {
      constructor(readonly sql: string, readonly params: unknown[] = []) {}
      bind(...params: unknown[]) { return new Statement(this.sql, params); }
      async all() { return execute(this.sql, this.params); }
      async run() { return execute(this.sql, this.params); }
      async first(column?: string) { const row = execute(this.sql, this.params).results[0]; return row ? column ? row[column] : row : null; }
      async raw() { return execute(this.sql, this.params).results.map((r) => Object.values(r)); }
    }
    const db = {
      prepare: (sql: string) => {
        if (sql.startsWith('SELECT id,source_id,column_id,series_key,raw_title') && !/\bWHERE\b/i.test(sql)) fullViewReads++;
        if (sql.includes('FROM articles a') && sql.includes('a.issue_no>=?')) rolloverReads++;
        return new Statement(sql);
      },
      async batch(stmts: Statement[]) {
        maxBatch = Math.max(maxBatch, stmts.length);
        if (stmts.some((s) => s.sql.includes("SELECT ?,'manual','invalid'"))) atomicBatches++;
        sqlite.exec('BEGIN');
        try { const result = stmts.map((s, index) => {
          try { return execute(s.sql, s.params); }
          catch (error) { throw new Error(`batch statement ${index}: ${s.sql.slice(0, 300)}: ${String(error)}`); }
        }); sqlite.exec('COMMIT'); return result; }
        catch (e) { sqlite.exec('ROLLBACK'); throw e; }
      },
    };
    for (const b of manifest.batches) {
      const data = readFileSync(join(dir, 'p0-payloads', b.file)); expect(sha(data)).toBe(b.sha256.toUpperCase());
      const rows = JSON.parse(data.toString('utf8'));
      const statements = b.kind === 'snapshots' ? snapshotStatements(rows) : inputStatements(rows);
      const result = statements.map((s: {sql: string; params: unknown[]}) => execute(s.sql, s.params));
      expect(result[1].results[0].matched).toBe(b.count);
    }
    const retirement = retireStaleRunsStatement(new Date().toISOString());
    expect(execute(retirement.sql, retirement.params).meta.changes).toBe(2);
    expect(execute(retirement.sql, retirement.params).meta.changes).toBe(0);
    const count = (table: string) => Number(sqlite.prepare(`SELECT count(*) n FROM ${table}`).get()?.n);
    const oldSeries = count('article_organizer_series');
    const oldSnapshots = sqlite.prepare('SELECT * FROM article_organizer_evidence_snapshots ORDER BY id').all();
    const oldEvidence = sqlite.prepare('SELECT * FROM article_organizer_evidence ORDER BY id').all();
    const oldFrequency = sqlite.prepare('SELECT * FROM article_organizer_frequency ORDER BY series_id,number').all();
    const oldRecords = sqlite.prepare('SELECT * FROM article_organizer_records ORDER BY id').all();
    const oldSeriesRows = sqlite.prepare('SELECT * FROM article_organizer_series ORDER BY id').all();
    const touches = new Map<string, Map<string, Map<string, { insert: number; update: number; delete: number }>>>();
    sqlite.function('organizer_362_touch', (table: string, op: string, key: string) => {
      const tables = touches.get(phase) ?? new Map();
      const keys = tables.get(table) ?? new Map();
      const entry = keys.get(key) ?? { insert: 0, update: 0, delete: 0 };
      if (op === 'insert' || op === 'update' || op === 'delete') entry[op]++;
      keys.set(key, entry); tables.set(table, keys); touches.set(phase, tables);
      return 0;
    });
    for (const table of ['series', 'records', 'evidence', 'evidence_snapshots', 'frequency']) {
      for (const op of ['insert', 'update', 'delete']) {
        const alias = op === 'delete' ? 'OLD' : 'NEW';
        const key = table === 'frequency' ? `${alias}.series_id || ':' || ${alias}.number` : `CAST(${alias}.id AS TEXT)`;
        sqlite.exec(`CREATE TEMP TRIGGER audit_${table}_${op} AFTER ${op} ON main.article_organizer_${table}
          BEGIN SELECT organizer_362_touch('${table}','${op}',${key}); END`);
      }
    }
    const assertHistory = () => {
      const snapshots = new Map(sqlite.prepare('SELECT * FROM article_organizer_evidence_snapshots').all().map((r) => [r.id, r]));
      const evidence = new Map(sqlite.prepare('SELECT * FROM article_organizer_evidence').all().map((r) => [r.id, r]));
      expect(oldSnapshots.map((r) => snapshots.get(r.id))).toEqual(oldSnapshots);
      expect(oldEvidence.map((r) => evidence.get(r.id))).toEqual(oldEvidence);
    };
    const env = { DB: db, CURRENT_ISSUE_API_URL: 'https://macaumarksix.com/api/macaujc2.com', WORKER_ENVIRONMENT: 'preview' } as unknown as Env;
    phase = 'first';
    const first = await organizeArticles(env, 'manual');
    expect(first, first.error).toMatchObject({ completed: true, currentIssue: 362 });
    expect(fullViewReads).toBe(0);
    expect(rolloverReads).toBeGreaterThan(0);
    expect(atomicBatches, JSON.stringify(first.changeSummary)).toBe(1);
    const storedSeries = count('article_organizer_series');
    expect(first.seriesCount).toBe(storedSeries);
    expect(storedSeries).toBe(oldSeries + Number(first.changeSummary?.newSeries ?? 0));
    expect(sqlite.prepare('SELECT series_count FROM article_organizer_scope WHERE id=1').get()?.series_count).toBe(storedSeries);
    expect(sqlite.prepare('SELECT series_count FROM article_organizer_runs WHERE run_id=?').get(first.runId)?.series_count).toBe(storedSeries);
    assertHistory();
    const frequencyComparison = compareFrequencyReplay(oldFrequency,
      sqlite.prepare('SELECT * FROM article_organizer_frequency ORDER BY series_id,number').all());
    const historyComparison = {
      evidence: compareHistoryReplay(oldEvidence, sqlite.prepare('SELECT * FROM article_organizer_evidence ORDER BY id').all(), 'evidence'),
      snapshots: compareHistoryReplay(oldSnapshots, sqlite.prepare('SELECT * FROM article_organizer_evidence_snapshots ORDER BY id').all(), 'snapshot'),
    };
    const firstTouches = touches.get('first');
    const newRecords = new Map(sqlite.prepare('SELECT * FROM article_organizer_records').all().map((row) => [String(row.id), row]));
    const newSeriesRows = new Map(sqlite.prepare('SELECT * FROM article_organizer_series').all().map((row) => [String(row.id), row]));
    // A contract upgrade may have a bounded cursor. Finish those batches before
    // asserting the true no-change path, keeping their writes separate.
    phase = 'upgrade';
    let upgradeRuns = 0;
    for (; upgradeRuns < 100; upgradeRuns++) {
      const version = String(sqlite.prepare('SELECT updated_by FROM article_organizer_scope WHERE id=1').get()?.updated_by ?? '');
      if (version === 'organizer-v8-scoped-segments') break;
      const next = await organizeArticles(env, 'manual');
      expect(next.completed, next.error).toBe(true);
    }
    expect(upgradeRuns, 'bounded upgrade did not converge').toBeLessThan(100);
    const before = count('article_organizer_evidence_snapshots');
    const seriesBeforeRepeat = count('article_organizer_series');
    const batchesBeforeRepeat = atomicBatches;
    phase = 'unchanged';
    const second = await organizeArticles(env, 'manual');
    expect(second, second.error).toMatchObject({ completed: true, currentIssue: 362, seriesCount: seriesBeforeRepeat });
    expect(count('article_organizer_evidence_snapshots')).toBe(before);
    expect(count('article_organizer_series')).toBe(seriesBeforeRepeat);
    expect(fullViewReads).toBe(0);
    expect(atomicBatches, JSON.stringify(second.changeSummary)).toBe(batchesBeforeRepeat);
    assertHistory();
    const frequencyOperations = [...(firstTouches?.get('frequency')?.values() ?? [])]
      .reduce((n, r) => n + r.insert + r.update + r.delete, 0);
    expect(frequencyOperations, 'frequency writes exceed the business-key delta').toBe(frequencyComparison.delta.rowChanges);
    for (const [table, expected] of [['evidence', historyComparison.evidence], ['evidence_snapshots', historyComparison.snapshots]] as const) {
      const rows = [...(firstTouches?.get(table)?.values() ?? [])];
      expect(rows.reduce((n, r) => n + r.insert, 0), table).toBe(expected.prefiltered.inserted);
      expect(rows.reduce((n, r) => n + r.update + r.delete, 0), table).toBe(0);
    }
    const recordBusiness = (row: Record<string, unknown>) => JSON.stringify(Object.entries(row).filter(([k]) => k !== 'updated_at'));
    const unchangedRecordUpdates = oldRecords.filter((row) => {
      const touch = touches.get('first')?.get('records')?.get(String(row.id));
      const next = newRecords.get(String(row.id));
      return !!touch?.update && !!next && recordBusiness(row) === recordBusiness(next);
    }).length;
    const seriesMetadata = (row: Record<string, unknown>) => JSON.stringify(Object.entries(row)
      .filter(([k]) => k !== 'updated_at' && k !== 'frequency_json'));
    const unchangedSeriesMetadataTouched = oldSeriesRows.filter((row) => {
      const touch = touches.get('first')?.get('series')?.get(String(row.id));
      const next = newSeriesRows.get(String(row.id));
      return !!touch?.update && !!next && seriesMetadata(row) === seriesMetadata(next);
    }).length;
    const businessDigests: Record<string, string> = {};
    for (const table of ['series ORDER BY id', 'records ORDER BY id', 'evidence ORDER BY id',
      'evidence_snapshots ORDER BY id', 'frequency ORDER BY series_id,number', 'inputs ORDER BY article_id']) {
      const hash = createHash('sha256');
      for (const row of sqlite.prepare('SELECT * FROM article_organizer_' + table).all()) {
        hash.update(JSON.stringify(Object.entries(row).filter(([key]) =>
          !['updated_at','created_at','captured_at','updated_checkpoint_at'].includes(key))));
        hash.update('\n');
      }
      businessDigests[table] = hash.digest('hex');
    }
    expect(sqlite.prepare('PRAGMA foreign_key_check').all()).toHaveLength(0);
    expect(sha(readFileSync(sourceUrl)), 'organizer changed during replay; rerun against a stable source').toBe(sourceSha256);
    const stats = Object.fromEntries([...measurements].filter(([name]) => name !== 'setup')
      .map(([name, values]) => [name, Object.fromEntries([...values].map(([key, value]) => [key, { ...value, elapsedMs: Math.round(value.elapsedMs) }]))]));
    for (const [key, stat] of measurements.get('unchanged') ?? []) {
      if (/ (article_organizer_(records|evidence|evidence_snapshots|frequency))$/.test(key)) expect(stat.changes, key).toBe(0);
    }
    const touchStats = Object.fromEntries([...touches].map(([name, tables]) => [name,
      Object.fromEntries([...tables].map(([table, keys]) => {
        const rows = [...keys.values()];
        return [table, { distinctKeys: rows.length, insert: rows.reduce((n, r) => n + r.insert, 0),
          update: rows.reduce((n, r) => n + r.update, 0), delete: rows.reduce((n, r) => n + r.delete, 0),
          multiplyTouchedKeys: rows.filter((r) => r.insert + r.update + r.delete > 1).length,
          insertedThenUpdated: rows.filter((r) => r.insert > 0 && r.update > 0).length }];
      }))]));
    return { first, second, upgradeRuns, oldSeries, storedSeries, oldSnapshots: oldSnapshots.length,
      oldEvidence: oldEvidence.length, fullViewReads, rolloverReads, atomicBatches, sqlCalls: calls, maxBatch,
      sourceSha256, frequencyComparison, historyComparison, unchangedRecordUpdates, unchangedSeriesMetadataTouched,
      touchStats, sqliteStatementStats: stats, businessDigests, localOnly: true, d1BillingMetrics: false };
  } finally { sqlite.close(); vi.unstubAllGlobals(); }
}

it('compares legacy and optimized persistence on the same recovered 362 backup', async () => {
  const legacy = await replay('legacy');
  const optimized = await replay('optimized');
  expect(optimized.sourceSha256).toBe(legacy.sourceSha256);
  expect(optimized.businessDigests).toEqual(legacy.businessDigests);
  expect(optimized.first.changeSummary).toEqual(legacy.first.changeSummary);
  const oldSeries = legacy.touchStats.first?.series;
  const newSeries = optimized.touchStats.first?.series;
  expect(oldSeries?.insertedThenUpdated).toBeGreaterThan(0);
  expect(newSeries?.insertedThenUpdated).toBe(0);
  expect(newSeries?.update).toBeLessThan(oldSeries!.update);
  console.log(JSON.stringify({ sourceSha256: optimized.sourceSha256, legacy, optimized,
    equalBusinessValues: true, ignoredTimestampColumns: ['updated_at','created_at','captured_at','updated_checkpoint_at'] }));
}, 180_000);
