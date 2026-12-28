// Private pinned backup, SQLite in memory only. No remote bindings or network.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { organizeArticles } from '../src/article-organizer';
import { canonicalGameplayName } from '../src/article-organizer-rule-library';
import type { Env } from '../src/domain';
import { snapshotStatements, inputStatements } from '../../scripts/organizer-p0-statements.mjs';
import { retireStaleRunsStatement } from '../../scripts/organizer-p0-retire-runs.mjs';

const backup = process.env.ORGANIZER_362_BACKUP_DIR;
const sha = (v: Buffer) => createHash('sha256').update(v).digest('hex').toUpperCase();
const pinned = 'F2FAF854F36ABDF427AF83998B0F37749A8C8EB4C907C7811935BD4AA33B7051';
const manifestHash = '650B35E21CFB1B452499F63D31BD9580637F8B0375217CC6CCAEC8BE028573E2';

type Race = 'record' | 'evidence' | 'tombstone' | 'sibling';
async function replay(race?: Race) {
  if (!backup) throw new Error('Set ORGANIZER_362_BACKUP_DIR');
  const sqlite = new DatabaseSync(':memory:');
  let injected = false;
  const execute = (sql: string, params: unknown[] = []) => {
    if (params.length > 100) throw new Error('D1 parameter limit');
    const before = Number(sqlite.prepare('SELECT total_changes() n').get()?.n);
    const results = sqlite.prepare(sql).all(...params as never[]);
    const changes = Number(sqlite.prepare('SELECT total_changes() n').get()?.n) - before;
    return { success: true, results, meta: { changes, rows_read: 0, rows_written: changes, duration: 0, last_row_id: 0 } };
  };
  class Statement {
    constructor(readonly sql: string, readonly params: unknown[] = []) {}
    bind(...params: unknown[]) { return new Statement(this.sql, params); }
    async all() { return execute(this.sql, this.params); }
    async run() { return execute(this.sql, this.params); }
    async first(column?: string) { const r = execute(this.sql, this.params).results[0]; return r ? column ? r[column] : r : null; }
    async raw() { return execute(this.sql, this.params).results.map(Object.values); }
  }
  const db = {
    prepare: (sql: string) => new Statement(sql),
    async batch(statements: Statement[]) {
      if (race && !injected) {
        const guard = statements.find((s) => s.sql.includes('AND r.source_label IS')
          && s.sql.includes('article_organizer_evidence e WHERE e.record_id='));
        if (guard) {
          const rows = JSON.parse(String(guard.params[0])) as unknown[][];
          const recordId = rows[0][0] as number, seriesId = rows[0][1] as number;
          if (race === 'record') {
            sqlite.prepare("UPDATE article_organizer_records SET pick_text=pick_text || 'race' WHERE id=?").run(recordId);
          } else if (race === 'evidence') {
            const change = sqlite.prepare("UPDATE article_organizer_evidence SET pick_text=pick_text || 'race' WHERE record_id=?").run(recordId);
            if (!change.changes) throw new Error('Expected evidence on guarded record');
          } else if (race === 'tombstone') {
            sqlite.prepare(`INSERT INTO article_organizer_tombstones(series_key,source_id,column_id,deleted_at,deleted_by,reason)
              SELECT series_key,source_id,column_id,'2099-01-01T00:00:00Z','fixture','manual_delete'
              FROM article_organizer_series WHERE id=?`).run(seriesId);
          } else if (race === 'sibling') {
            const columns = sqlite.prepare('PRAGMA table_info(article_organizer_series)').all()
              .map((r) => String(r.name)).filter((name) => name !== 'id').join(',');
            sqlite.prepare(`INSERT INTO article_organizer_series(${columns})
              SELECT ${columns} FROM article_organizer_series WHERE id=?`).run(seriesId);
          }
          injected = true;
        }
      }
      sqlite.exec('BEGIN');
      try { const rows = statements.map((s) => execute(s.sql,s.params)); sqlite.exec('COMMIT'); return rows; }
      catch (e) { sqlite.exec('ROLLBACK'); throw e; }
    },
  };
  try {
    const bytes = readFileSync(join(backup,'preview-d1.sql'));
    expect(sha(bytes)).toBe(pinned);
    const manifestBytes = readFileSync(join(backup,'p0-payloads/manifest.json'));
    expect(sha(manifestBytes)).toBe(manifestHash);
    const manifest = JSON.parse(manifestBytes.toString('utf8'));
    sqlite.exec('PRAGMA foreign_keys=OFF'); sqlite.exec(bytes.toString('utf8'));
    sqlite.exec(readFileSync(new URL('../migrations/0031_draw_results_by_year.sql', import.meta.url),'utf8'));
    sqlite.exec('PRAGMA foreign_keys=ON');
    for (const b of manifest.batches) {
      const data = readFileSync(join(backup,'p0-payloads',b.file));
      expect(sha(data)).toBe(b.sha256.toUpperCase());
      const statements = (b.kind === 'snapshots' ? snapshotStatements : inputStatements)(JSON.parse(data.toString('utf8')));
      sqlite.exec('BEGIN');
      try {
        execute(statements[0].sql,statements[0].params);
        expect(Number(execute(statements[1].sql,statements[1].params).results[0].matched)).toBe(b.count);
        sqlite.exec('COMMIT');
      } catch (e) { sqlite.exec('ROLLBACK'); throw e; }
    }
    const retirement = retireStaleRunsStatement(new Date().toISOString());
    expect(execute(retirement.sql,retirement.params).meta.changes).toBe(2);
    const series = () => sqlite.prepare('SELECT id,series_key,gameplay,direction,recognition_status FROM article_organizer_series ORDER BY id').all();
    const before = series(), beforeById = new Map(before.map((r) => [r.id,r.series_key]));
    const snapshots = sqlite.prepare('SELECT * FROM article_organizer_evidence_snapshots ORDER BY id').all();
    vi.stubGlobal('fetch', async () => { throw new Error('Network disabled'); });
    const result = await organizeArticles({ DB: db, CURRENT_ISSUE_API_URL: 'https://macaumarksix.com/api/macaujc2.com',
      WORKER_ENVIRONMENT: 'preview' } as unknown as Env, 'manual');
    const after = series();
    const renamed = after.filter((r) => beforeById.has(r.id) && beforeById.get(r.id) !== r.series_key);
    const snapshotById = new Map(sqlite.prepare('SELECT * FROM article_organizer_evidence_snapshots').all().map((r) => [r.id,r]));
    expect(snapshots.map((r) => snapshotById.get(r.id))).toEqual(snapshots);
    expect(sqlite.prepare('PRAGMA foreign_key_check').all()).toHaveLength(0);
    if (race) {
      expect(injected).toBe(true);
      expect(result.completed, result.error).toBe(false);
      expect(after).toHaveLength(before.length + (race === 'sibling' ? 1 : 0));
      expect(after.slice(0,before.length)).toEqual(before);
    } else {
      expect(result.completed, result.error).toBe(true);
      expect(renamed.length).toBeGreaterThan(0);
      expect(new Set(after.map((r) => r.series_key)).size).toBe(after.length);
      const beforeRows = new Map(before.map((r) => [r.id,r]));
      const recognizedAliases = renamed.filter((r) => {
        const old = beforeRows.get(r.id)!;
        const a = String(old.series_key).split('|'), b = String(r.series_key).split('|');
        return old.recognition_status === 'recognized' && r.recognition_status === 'recognized'
          && a.slice(0,-2).join('|') === b.slice(0,-2).join('|') && a.at(-1) === b.at(-1)
          && canonicalGameplayName(String(old.gameplay)) === canonicalGameplayName(String(r.gameplay));
      });
      expect(recognizedAliases.length).toBeGreaterThan(0);
      for (const row of recognizedAliases) {
        const parts = String(row.series_key).split('|');
        const prefix = parts.slice(0,-2).join('|'), direction = parts.at(-1);
        const matching = after.filter((other) => {
          const p = String(other.series_key).split('|');
          return p.slice(0,-2).join('|') === prefix && p.at(-1) === direction
            && canonicalGameplayName(p.at(-2) ?? '') === canonicalGameplayName(parts.at(-2) ?? '');
        });
        expect(matching).toHaveLength(1);
      }
      process.stdout.write(JSON.stringify({ before: before.length, after: after.length, renamed: renamed.length,
        recognizedAliases: recognizedAliases.length, newSeries: result.changeSummary?.newSeries,
        preservedSnapshots: snapshots.length, localOnly: true }) + '\n');
    }
  } finally { vi.unstubAllGlobals(); sqlite.close(); }
}

it('reuses old IDs on the recovered real-scale backup and preserves history', async () => replay(), 180_000);
for (const race of ['record','evidence','tombstone','sibling'] as const) {
  it('rolls back the atomic plan when alias ' + race + ' changes after planning', async () => replay(race), 180_000);
}
