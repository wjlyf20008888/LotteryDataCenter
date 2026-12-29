// Local SQLite only. Usage: node isolated/organizer-admin-closure-benchmark.mjs <SQL dump> [python executable]
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const [, , dump, python = 'python'] = process.argv;
if (!dump) throw Error('Pass a local SQL backup path');
const root = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({ root, configFile: false, server: { middlewareMode: true, hmr: false }, appType: 'custom' });
let sandbox;
function localD1(path) {
  const options = convertV4MiniflareOptions({ modules: true, script: 'export default {fetch(){return new Response("local")}}',
    d1Databases: { DB: 'organizer-perf-test' } });
  options.resourcePersistencePath = path;
  return new Miniflare(options);
}
try {
  const { durableOrganizerClosureSql } = await vite.ssrLoadModule('/src/organizer-closure-visibility.ts');
  const { adminClosureVisibilitySql } = await vite.ssrLoadModule('/src/organizer-admin-queries.ts');
  let target;
  if (process.env.ORGANIZER_BENCH_LOCAL_D1 === '1') {
    sandbox = mkdtempSync(join(tmpdir(), 'admin-perf-sandbox-'));
    const mf = localD1(sandbox);
    try { await (await mf.getD1Database('DB')).prepare('CREATE TABLE local_benchmark_marker(id INTEGER PRIMARY KEY)').run(); }
    finally { await mf.dispose(); }
    const files = readdirSync(sandbox, { recursive: true }).filter(name => /d1[\\/]miniflare-D1DatabaseObject[\\/][a-f0-9]{64}\.sqlite$/u.test(name));
    if (files.length !== 1) throw Error('Unexpected local D1 storage layout');
    target = join(sandbox, files[0]);
  }
  const baseline = durableOrganizerClosureSql(), optimized = adminClosureVisibilitySql();
  const result = spawnSync(python, ['-X', 'utf8', fileURLToPath(new URL('./organizer-admin-closure-benchmark.py', import.meta.url))], {
    input: JSON.stringify({ dump, baseline, optimized, exportDatabase: Boolean(target), fullPlan: process.env.ORGANIZER_BENCH_PLANS === '1' }),
    encoding: target ? undefined : 'utf8', maxBuffer: 300 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.stdout && !target) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.status !== 0) process.exitCode = result.status ?? 1;
  else if (target) {
    // The Python runtime may not have filesystem write access. It serializes
    // its in-memory SQLite database; Node writes only this newly created D1.
    for (const suffix of ['-wal', '-shm']) rmSync(target + suffix, { force: true });
    writeFileSync(target, result.stdout);
    const mf = localD1(sandbox);
    try {
      const db = await mf.getD1Database('DB');
      const read = async sql => {
        const start = performance.now();
        const result = await db.prepare(sql).all();
        return { rows: (result.results ?? []).map(row => JSON.stringify(row)).sort(),
          reads: result.meta.rows_read, writes: result.meta.rows_written, ms: Math.round(performance.now() - start) };
      };
      const a = await read(baseline), b = await read(optimized);
      if (process.env.ORGANIZER_BENCH_DIAGNOSTICS === '1') {
        for (const [name, sql] of [
          ['activeView', "SELECT duplicate_id,target_id,operation_id FROM article_organizer_closure_hidden_series WHERE state='active'"],
          ['baselineStale', baseline + " AND op.state='stale'"],
          ['optimizedStale', optimized + " AND op.state='stale'"],
        ]) {
          const m = await read(sql);
          console.log(JSON.stringify({ engine: 'local Miniflare D1', name, reads: m.reads, writes: m.writes, ms: m.ms, rows: m.rows.length }));
        }
      }
      if (process.env.ORGANIZER_BENCH_PLANS === '1') {
        for (const [name, sql] of [['baseline', baseline], ['optimized', optimized]]) {
          const plan = await db.prepare('EXPLAIN QUERY PLAN ' + sql).all();
          console.log(JSON.stringify({ engine: 'local Miniflare D1', name, plan: plan.results?.map(row => row.detail) }));
        }
      }
      const sameRows = JSON.stringify(a.rows) === JSON.stringify(b.rows);
      console.log(JSON.stringify({ engine: 'local Miniflare D1', baseline: { reads: a.reads, writes: a.writes, ms: a.ms },
        optimized: { reads: b.reads, writes: b.writes, ms: b.ms }, hiddenCount: b.rows.length, sameRows, localOnly: true }));
      if (!sameRows) throw Error('Local D1 results differ');
    } finally { await mf.dispose(); }
  }
} finally {
  await vite.close();
  if (sandbox && resolve(sandbox).startsWith(resolve(tmpdir()) + sep) && /^admin-perf-sandbox-[a-zA-Z0-9]+$/u.test(basename(sandbox))) {
    rmSync(sandbox, { recursive: true, force: true });
  }
}
