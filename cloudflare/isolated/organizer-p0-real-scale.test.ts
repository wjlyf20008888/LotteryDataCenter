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

const dir = fileURLToPath(new URL('../../backups/preview-d1-p0-before-recovery-20261228-0519/', import.meta.url));
const sha = (v: Buffer) => createHash('sha256').update(v).digest('hex').toUpperCase();

it('replays the recovered real-scale 362 increment without losing history', async () => {
  const bytes = readFileSync(join(dir, 'preview-d1.sql'));
  expect(sha(bytes)).toBe(CURRENT_SHA256);
  const manifest = JSON.parse(readFileSync(join(dir, 'p0-payloads/manifest.json'), 'utf8'));
  const sqlite = new DatabaseSync(':memory:');
  let calls = 0, maxBatch = 0, fullViewReads = 0, rolloverReads = 0, atomicBatches = 0;
  vi.stubGlobal('fetch', async () => { throw new Error('Network disabled in local replay'); });
  try {
    sqlite.exec('PRAGMA foreign_keys=OFF'); sqlite.exec(bytes.toString('utf8'));
    // The Preview database has since applied 0031. Reproduce that schema only
    // in this isolated copy; the pinned incident backup remains unchanged.
    const migration = fileURLToPath(new URL('../migrations/0031_draw_results_by_year.sql', import.meta.url));
    expect(sqlite.prepare("SELECT 1 FROM sqlite_master WHERE name='draw_results'").get()).toBeUndefined();
    sqlite.exec(readFileSync(migration, 'utf8')); sqlite.exec('PRAGMA foreign_keys=ON');
    function execute(sql: string, params: unknown[]) {
      calls++;
      const before = Number(sqlite.prepare('SELECT total_changes() n').get()?.n ?? 0);
      const results = sqlite.prepare(sql).all(...params as never[]);
      const changes = Number(sqlite.prepare('SELECT total_changes() n').get()?.n ?? 0) - before;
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
        try { const result = stmts.map((s) => execute(s.sql, s.params)); sqlite.exec('COMMIT'); return result; }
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
    const assertHistory = () => {
      const snapshots = new Map(sqlite.prepare('SELECT * FROM article_organizer_evidence_snapshots').all().map((r) => [r.id, r]));
      const evidence = new Map(sqlite.prepare('SELECT * FROM article_organizer_evidence').all().map((r) => [r.id, r]));
      expect(oldSnapshots.map((r) => snapshots.get(r.id))).toEqual(oldSnapshots);
      expect(oldEvidence.map((r) => evidence.get(r.id))).toEqual(oldEvidence);
    };
    const env = { DB: db, CURRENT_ISSUE_API_URL: 'http://127.0.0.1:1/unavailable', WORKER_ENVIRONMENT: 'preview' } as unknown as Env;
    const first = await organizeArticles(env, 'manual');
    expect(first, first.error).toMatchObject({ completed: true, currentIssue: 362 });
    expect(fullViewReads).toBe(0);
    expect(rolloverReads).toBeGreaterThan(0);
    expect(atomicBatches).toBe(1);
    const storedSeries = count('article_organizer_series');
    expect(first.seriesCount).toBe(storedSeries);
    expect(storedSeries).toBe(oldSeries + Number(first.changeSummary?.newSeries ?? 0));
    expect(sqlite.prepare('SELECT series_count FROM article_organizer_scope WHERE id=1').get()?.series_count).toBe(storedSeries);
    expect(sqlite.prepare('SELECT series_count FROM article_organizer_runs WHERE run_id=?').get(first.runId)?.series_count).toBe(storedSeries);
    assertHistory();
    const before = count('article_organizer_evidence_snapshots');
    const second = await organizeArticles(env, 'manual');
    expect(second, second.error).toMatchObject({ completed: true, currentIssue: 362, seriesCount: storedSeries });
    expect(count('article_organizer_evidence_snapshots')).toBe(before);
    expect(count('article_organizer_series')).toBe(storedSeries);
    expect(fullViewReads).toBe(0);
    expect(atomicBatches).toBe(1);
    assertHistory();
    expect(sqlite.prepare('PRAGMA foreign_key_check').all()).toHaveLength(0);
    console.log(JSON.stringify({ first, second, oldSeries, storedSeries, oldSnapshots: oldSnapshots.length,
      oldEvidence: oldEvidence.length, fullViewReads, rolloverReads, atomicBatches, sqlCalls: calls, maxBatch, localOnly: true }));
  } finally { sqlite.close(); vi.unstubAllGlobals(); }
}, 180_000);
