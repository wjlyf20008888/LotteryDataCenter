import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { describe, expect, it } from 'vitest';
import { LOTTERY_ID } from '../src/domain';
import { recheckStoredDraws } from '../src/draw-recheck';
import { consumeDrawRecheckQueue, eligibleDrawRecheckRecord } from '../src/draw-recheck-queue';

// Execute the actual D1 SQL against SQLite. This adapter models atomic batches
// and captures SQL for EXPLAIN. Its counters are not Cloudflare billing metrics.
function localDatabase(sqlite = new DatabaseSync(':memory:')) {
  const trace: Array<{ sql: string; args: SQLInputValue[] }> = [];
  let calls = 0;
  let hook: ((sql: string) => void) | undefined;
  function statement(sql: string, args: SQLInputValue[] = []) {
    const execute = () => {
      hook?.(sql);
      trace.push({ sql, args });
      const prepared = sqlite.prepare(sql);
      // Recheck materializes the visibility CTE before some writes.
      const write = /^\s*(INSERT|UPDATE|DELETE)\b/iu.test(sql)
        || (/^\s*WITH\b/iu.test(sql) && /\)\s*(INSERT|UPDATE|DELETE)\b/iu.test(sql));
      const results = prepared.columns().length ? prepared.all(...args) : [];
      const changes = write && prepared.columns().length
        ? Number(sqlite.prepare('SELECT changes() AS n').get()?.n ?? 0)
        : write ? Number(prepared.run(...args).changes) : 0;
      return { success: true, results, meta: { changes } };
    };
    return {
      bind: (...values: SQLInputValue[]) => statement(sql, values),
      all: async () => { calls++; return execute(); },
      run: async () => { calls++; return execute(); },
      first: async () => { calls++; return execute().results[0] ?? null; },
      execute,
    };
  }
  const db = {
    prepare: (sql: string) => statement(sql),
    async batch(statements: ReturnType<typeof statement>[]) {
      calls++;
      sqlite.exec('BEGIN');
      try {
        const results = statements.map((s) => s.execute());
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  } as unknown as Pick<D1Database, 'prepare' | 'batch'>;
  return { db, sqlite, trace, get calls() { return calls; }, setHook: (fn?: (sql: string) => void) => { hook = fn; } };
}

function migrated() {
  const sqlite = new DatabaseSync(':memory:', { enableForeignKeyConstraints: false });
  const directory = new URL('../migrations/', import.meta.url);
  try {
    for (const name of readdirSync(directory).filter((f) => f.endsWith('.sql')).sort())
      sqlite.exec(readFileSync(new URL(name, directory), 'utf8'));
    sqlite.exec('PRAGMA foreign_keys=ON');
    return localDatabase(sqlite);
  } catch (error) {
    sqlite.close();
    throw error;
  }
}

function seed(sqlite: DatabaseSync, count: number) {
  sqlite.prepare(`INSERT INTO sources(id,source_key,name,base_url,lottery_id,created_at,updated_at)
    VALUES(1,'fixture','fixture','https://example.test',?,'t','t')`).run(LOTTERY_ID);
  sqlite.exec(`INSERT INTO source_columns(id,source_id,column_key,name,list_url,rules_json,created_at,updated_at)
    VALUES(1,1,'fixture','fixture','https://example.test','{}','t','t')`);
  sqlite.prepare(`INSERT INTO issues(lottery_id,issue_year,issue_no,draw_date,numbers_json,source_ref,source_verified,status,created_at,updated_at)
    VALUES(?,2026,361,'2026-12-27','[1,2,3,4,5,6,49]','fixture',1,'confirmed','t','t')`).run(LOTTERY_ID);
  const series = sqlite.prepare(`INSERT INTO article_organizer_series
    (id,source_id,column_id,series_key,raw_title,normalized_title,gameplay,sub_play,direction,recognition_status,updated_at)
    VALUES(?,1,1,?,'title','title','号码','特码','正选','recognized','t')`);
  const record = sqlite.prepare(`INSERT INTO article_organizer_records
    (id,series_id,issue_no,issue_key,issue_year,mark,numbers_json,pick_text,source_label,evidence_json,updated_at)
    VALUES(?,?,361,'2026-361',2026,'observed','[49]','49','特码','{}','t')`);
  sqlite.exec('BEGIN');
  for (let id = 1; id <= count; id++) {
    series.run(id, `series-${id}`);
    record.run(id, id);
  }
  sqlite.exec('COMMIT');
}

const issue = { issueYear: 2026, issueNo: 361 };
function enqueue(sqlite: DatabaseSync, id: number, at = 'same') {
  sqlite.prepare(`INSERT INTO draw_recheck_pending_records(record_id,issue_no,queued_at,reason)
    VALUES(?,361,?,'organizer') ON CONFLICT(record_id) DO UPDATE SET queued_at=excluded.queued_at,reason=excluded.reason`)
    .run(id, at);
}

describe('bounded draw recheck and organizer queue', () => {
  it('reports a sanitized failure and retains queued records for retry', async () => {
    const local = migrated();
    try {
      seed(local.sqlite, 1);
      enqueue(local.sqlite, 1);
      local.setHook((sql) => {
        if (sql.includes('SELECT r.id,r.issue_no AS issueNo')) throw new Error('D1: too many subrequests');
      });
      expect(await consumeDrawRecheckQueue(local.db, { recordBudget: 20 }))
        .toMatchObject({ error: true, failureStage: 'eligibility', failureCode: 'eligibility_runtime_limit', processedRecords: 0, pendingRecords: true });
      expect(local.sqlite.prepare('SELECT state,attempts FROM draw_recheck_pending_records').get())
        .toMatchObject({ state: 'pending', attempts: 0 });
    } finally { local.sqlite.close(); }
  });

  it('verifies eligible source evidence and never caches ineligible records', async () => {
    const local = migrated();
    try {
      seed(local.sqlite, 3);
      local.sqlite.exec(`UPDATE article_organizer_records SET mark='missing' WHERE id=2;
        UPDATE article_organizer_series SET recognition_status='pending_review' WHERE id=3;
        INSERT INTO article_organizer_evidence_snapshots
          (record_id,source_id,column_id,issue_key,issue_no,issue_year,raw_title,body_fragment,pick_text,numbers_json,direction,evidence_hash,captured_at)
          VALUES(1,1,1,'2026-361',361,2026,'2026年361期','2026年361期','49','[49]','正选','proof','2026-12-20T00:00:00Z')`);
      const result = await recheckStoredDraws(local.db, [issue]);
      expect(result).toMatchObject({ checkedIssues: 1, processedRecords: 1, updated: 1 });
      expect(local.sqlite.prepare('SELECT verification_status FROM article_organizer_records WHERE id=1').get()?.verification_status)
        .toBe('verified_hit');
      expect(local.sqlite.prepare('SELECT record_id FROM article_organizer_year_evidence_cache ORDER BY record_id').all()
        .map((r) => r.record_id)).toEqual([1]);
      const cache = local.trace.find((q) => q.sql.includes('INSERT INTO article_organizer_year_evidence_cache'))!;
      const plan = local.sqlite.prepare(`EXPLAIN QUERY PLAN ${cache.sql}`).all(...cache.args);
      expect(plan.some((r) => String(r.detail).includes('SEARCH r USING INTEGER PRIMARY KEY'))).toBe(true);
      enqueue(local.sqlite, 2);
      expect(await consumeDrawRecheckQueue(local.db)).toMatchObject({ processedRecords: 0, pendingRecords: false });
    } finally { local.sqlite.close(); }
  });

  it('persists a keyset cursor, completes once and uses the cursor index', async () => {
    const local = migrated();
    try {
      seed(local.sqlite, 5);
      const first = await recheckStoredDraws(local.db, [issue], false, { recordBudget: 2 });
      expect(first).toMatchObject({ checkedIssues: 0, processedRecords: 2, pendingRecords: true, remainingIssues: 1 });
      expect(local.sqlite.prepare('SELECT cursor_id FROM draw_recheck_progress').get()?.cursor_id).toBe(2);
      const second = await recheckStoredDraws(local.db, [issue], false, { recordBudget: 2 });
      expect(second).toMatchObject({ processedRecords: 2, pendingRecords: true });
      const third = await recheckStoredDraws(local.db, [issue], false, { recordBudget: 2 });
      expect(third).toMatchObject({ checkedIssues: 1, processedRecords: 1, pendingRecords: false });
      const again = await recheckStoredDraws(local.db, [issue]);
      expect(again).toMatchObject({ checkedIssues: 0, skippedIssues: 1, processedRecords: 0 });
      const cursor = local.trace.find((t) => t.sql.includes('SELECT r.id,q.queue_token'))!;
      const plan = local.sqlite.prepare(`EXPLAIN QUERY PLAN ${cursor.sql}`).all(...cursor.args);
      expect(plan.some((r) => String(r.detail).includes('idx_organizer_records_recheck_cursor'))).toBe(true);
      expect(plan.some((r) => String(r.detail).includes('TEMP B-TREE FOR ORDER BY'))).toBe(false);
      await expect(recheckStoredDraws(local.db, [issue], false, { recordBudget: 101 })).rejects.toThrow('invalid_draw_recheck_budget');
    } finally { local.sqlite.close(); }
  });

  it('restarts the first in-progress range when earlier evidence changes', async () => {
    const local = migrated();
    try {
      seed(local.sqlite, 3);
      local.sqlite.exec(`INSERT INTO article_organizer_evidence_snapshots
        (record_id,source_id,column_id,issue_key,issue_no,issue_year,raw_title,body_fragment,pick_text,numbers_json,direction,evidence_hash,captured_at)
        VALUES(1,1,1,'2026-361',361,2026,'2026年361期','2026年361期','49','[49]','正选','proof','2026-12-20T00:00:00Z')`);
      await recheckStoredDraws(local.db, [issue], false, { recordBudget: 1 });
      const before = local.sqlite.prepare('SELECT generation,cursor_id FROM draw_recheck_progress').get();
      expect(before?.cursor_id).toBe(1);
      local.sqlite.exec("UPDATE article_organizer_evidence_snapshots SET body_fragment='changed' WHERE record_id=1");
      await recheckStoredDraws(local.db, [issue], false, { recordBudget: 1 });
      const after = local.sqlite.prepare('SELECT generation,cursor_id FROM draw_recheck_progress').get();
      expect(after?.generation).not.toBe(before?.generation);
      expect(after?.cursor_id).toBe(1);
    } finally { local.sqlite.close(); }
  });

  it('does not acknowledge a refreshed queue entry, even with the same timestamp', async () => {
    const local = migrated();
    try {
      seed(local.sqlite, 2);
      enqueue(local.sqlite, 1);
      enqueue(local.sqlite, 2);
      const before = local.sqlite.prepare('SELECT queue_token FROM draw_recheck_pending_records WHERE record_id=1').get()?.queue_token;
      let refreshed = false;
      local.setHook((sql) => {
        if (!refreshed && sql.includes('DELETE FROM draw_recheck_pending_records')) {
          refreshed = true;
          enqueue(local.sqlite, 1);
        }
      });
      expect(await consumeDrawRecheckQueue(local.db, { recordBudget: 2 })).toMatchObject({ processedRecords: 2, pendingRecords: true });
      const after = local.sqlite.prepare('SELECT queue_token FROM draw_recheck_pending_records WHERE record_id=1').get()?.queue_token;
      expect(after).toBeTruthy();
      expect(after).not.toBe(before);
      local.setHook();
      expect(await consumeDrawRecheckQueue(local.db)).toMatchObject({ processedRecords: 1, pendingRecords: false, failedRecords: 0 });
      expect(local.sqlite.prepare('SELECT count(*) AS n FROM draw_recheck_queue_counts').get()?.n).toBe(0);
    } finally { local.sqlite.close(); }
  });

  it('backs off and retains failed work after five attempts; reenqueue resets it', async () => {
    const local = migrated();
    try {
      seed(local.sqlite, 1);
      enqueue(local.sqlite, 1);
      local.sqlite.exec('DELETE FROM issues');
      for (let attempt = 0; attempt < 5; attempt++) {
        await consumeDrawRecheckQueue(local.db);
        local.sqlite.exec('UPDATE draw_recheck_pending_records SET retry_at=0');
      }
      expect(await consumeDrawRecheckQueue(local.db)).toMatchObject({ processedRecords: 0, pendingRecords: false, failedRecords: 1 });
      enqueue(local.sqlite, 1);
      expect(local.sqlite.prepare('SELECT state,attempts FROM draw_recheck_pending_records').get())
        .toMatchObject({ state: 'pending', attempts: 0 });
      expect(local.sqlite.prepare('SELECT pending_count,failed_count FROM draw_recheck_queue_counts').get())
        .toMatchObject({ pending_count: 1, failed_count: 0 });
    } finally { local.sqlite.close(); }
  });
});

// Opt in with DRAW_RECHECK_BACKUP pointing to the unmodified 0032 SQL export.
// The original implementation is loaded from the immutable baseline commit.
// All mutations occur in temporary copies. Python's progress handler estimates
// VM instructions in blocks of 1000, and total_changes includes trigger writes.
// These measurements do not represent D1 billed rows.
const baseline = '3a8891a24e7acdc868e61eae39c65956e945d506';
async function baselineRechecker() {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const bundled = await build({
    entryPoints: [fileURLToPath(new URL('../src/draw-recheck.ts', import.meta.url))],
    bundle: true, platform: 'node', format: 'esm', write: false,
    plugins: [{ name: 'baseline-source', setup(builder) {
      builder.onLoad({ filter: /[\\/]cloudflare[\\/]src[\\/].*\.ts$/ }, (args) => {
        const path = relative(root, args.path).replaceAll('\\', '/');
        const contents = execFileSync('git', ['show', `${baseline}:${path}`], { cwd: root, encoding: 'utf8' });
        return { contents, loader: 'ts', resolveDir: fileURLToPath(new URL('../src/', import.meta.url)) };
      });
    } }],
  });
  const url = 'data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].contents).toString('base64');
  return (await import(/* @vite-ignore */ url)).recheckStoredDraws as typeof recheckStoredDraws;
}

const replayPython = String.raw`
import json, sqlite3, sys, time, hashlib, re
c = sqlite3.connect(':memory:', isolation_level=None)
with open(sys.argv[1], 'rb') as f: c.deserialize(f.read())
c.execute('PRAGMA temp_store=MEMORY')
c.execute('PRAGMA foreign_keys=ON')
steps = 0
groups = {}
def tick():
 global steps
 steps += 1000
 return 0
c.set_progress_handler(tick, 1000)
start = time.perf_counter()
with open(sys.argv[2], encoding='utf8') as f:
 for q in json.load(f):
  before_changes, before_steps = c.total_changes, steps
  c.execute(q['sql'], q['args']).fetchall()
  sql = q['sql']
  key = hashlib.sha256(sql.encode()).hexdigest()[:12]
  target = re.match(r'\s*(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(\w+)', sql, re.I)
  label = ' '.join(target.groups()) if target else 'read'
  group = groups.setdefault(key, dict(sqlHash=key, target=label, calls=0, changedRows=0, vmStepsApprox=0))
  group['calls'] += 1
  group['changedRows'] += c.total_changes-before_changes
  group['vmStepsApprox'] += steps-before_steps
c.set_progress_handler(None, 0)
top = sorted(groups.values(), key=lambda g: (g['changedRows'],g['vmStepsApprox']), reverse=True)[:8]
print(json.dumps(dict(vmStepsApprox=steps, changedRows=c.total_changes, replayMs=round((time.perf_counter()-start)*1000), topStatements=top)))
c.close()
`;

it.runIf(Boolean(process.env.DRAW_RECHECK_BACKUP))('compares the same real backup range with the baseline', async () => {
  const backup = process.env.DRAW_RECHECK_BACKUP!;
  const dir = mkdtempSync(join(tmpdir(), 'draw-recheck-benchmark-'));
  try {
    const original = join(dir, 'original.sqlite');
    const importPython = `import pathlib,sqlite3,sys
c=sqlite3.connect(':memory:')
c.execute('PRAGMA temp_store=MEMORY')
c.executescript(pathlib.Path(sys.argv[1]).read_text(encoding='utf-8-sig'))
sys.stdout.buffer.write(c.serialize())
c.close()`;
    writeFileSync(original, execFileSync('python', ['-c', importPython, backup], { timeout: 120_000, maxBuffer: 512 * 1024 * 1024 }));
    const oldRecheck = await baselineRechecker();
    const oldPath = join(dir, 'old.sqlite');
    const newPath = join(dir, 'new.sqlite');
    const oldReplay = join(dir, 'old-replay.sqlite');
    const newReplay = join(dir, 'new-replay.sqlite');
    for (const path of [oldPath, newPath, oldReplay, newReplay]) copyFileSync(original, path);
    const migrations = new URL('../migrations/', import.meta.url);
    for (const path of [newPath, newReplay]) {
      const sql = new DatabaseSync(path);
      try {
        sql.exec('PRAGMA temp_store=MEMORY');
        const additions = readdirSync(migrations).filter((name) => name.endsWith('.sql') && Number(name.slice(0, 4)) > 32).sort();
        expect(additions.some((name) => name.endsWith('_draw_year_evidence_cache.sql'))).toBe(true);
        expect(additions.some((name) => name.endsWith('_draw_recheck_progress.sql'))).toBe(true);
        for (const name of additions)
          sql.exec(readFileSync(new URL(name, migrations), 'utf8'));
      } finally { sql.close(); }
    }
    const old = localDatabase(new DatabaseSync(oldPath));
    const next = localDatabase(new DatabaseSync(newPath));
    const key = { issueYear: Number(process.env.DRAW_RECHECK_YEAR ?? 2026), issueNo: Number(process.env.DRAW_RECHECK_ISSUE ?? 361) };
    const keys = Array.from({ length: Number(process.env.DRAW_RECHECK_ISSUES ?? 10) }, (_, i) => ({ ...key, issueNo: key.issueNo - i }));
    const numbers = JSON.stringify(keys.map((k) => k.issueNo));
    const count = Number(next.sqlite.prepare(`SELECT count(*) AS n FROM article_organizer_records
      WHERE issue_no IN (SELECT value FROM json_each(?))`).get(numbers)?.n);
    const eligible = Number(next.sqlite.prepare(`SELECT count(*) AS n FROM article_organizer_records r
      WHERE r.issue_no IN (SELECT value FROM json_each(?)) AND (r.issue_year=? OR r.issue_year IS NULL)
      AND ${eligibleDrawRecheckRecord('r')}`).get(numbers, key.issueYear, LOTTERY_ID)?.n);
    expect(count).toBeGreaterThan(100);
    const oldStart = performance.now();
    const oldResult = await oldRecheck(old.db, keys, true);
    const oldMs = Math.round(performance.now() - oldStart);
    const newStart = performance.now();
    let result = await recheckStoredDraws(next.db, keys, true, { recordBudget: 100 });
    const firstMs = Math.round(performance.now() - newStart);
    const firstCalls = next.calls;
    const firstSql = next.trace.length;
    expect(result.processedRecords).toBeLessThanOrEqual(100);
    let processed = result.processedRecords ?? 0;
    for (let n = 0; result.pendingRecords && n < 1000; n++) {
      result = await recheckStoredDraws(next.db, keys, false, { recordBudget: 100 });
      processed += result.processedRecords ?? 0;
    }
    expect(result.pendingRecords).toBe(false);
    expect(result.failedIssues).toBe(0);
    const newMs = Math.round(performance.now() - newStart);
    const measure = (name: string, path: string, replay: string, local: ReturnType<typeof localDatabase>) => {
      const traceFile = join(dir, name + '.json');
      writeFileSync(traceFile, JSON.stringify(local.trace));
      return JSON.parse(execFileSync('python', ['-c', replayPython, replay, traceFile], { encoding: 'utf8', timeout: 300_000 }));
    };
    try {
      const report = {
        backupSha256: createHash('sha256').update(readFileSync(backup)).digest('hex'), baseline, keys, candidateRecords: count, eligibleRecords: eligible,
        old: { apiCalls: old.calls, sqlStatements: old.trace.length, elapsedMs: oldMs, ...measure('old', oldPath, oldReplay, old) },
        newFirstRequest: { apiCalls: firstCalls, sqlStatements: firstSql, elapsedMs: firstMs },
        newComplete: { apiCalls: next.calls, sqlStatements: next.trace.length, elapsedMs: newMs, processed,
          ...measure('new', newPath, newReplay, next) },
        oldCheckedIssues: oldResult.checkedIssues,
      };
      console.log('DRAW_RECHECK_BENCHMARK ' + JSON.stringify(report));
      expect(processed).toBe(eligible);
      expect(result.checkedIssues).toBeGreaterThan(0);
    } finally { old.sqlite.close(); next.sqlite.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 600_000);
