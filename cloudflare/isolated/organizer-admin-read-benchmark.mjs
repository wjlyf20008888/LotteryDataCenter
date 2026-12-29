// Local-only benchmark. Point ORGANIZER_BENCH_D1 at an isolated Miniflare
// persistence directory containing a copy of the database. Never use a remote binding.
import { createServer } from 'vite';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';

const root = process.env.ORGANIZER_BENCH_D1;
if (!root || !/admin-perf-sandbox/i.test(root)) throw Error('Set ORGANIZER_BENCH_D1 to an isolated admin-perf-sandbox directory');
const opts = convertV4MiniflareOptions({
  modules: true, script: 'export default {fetch(){return new Response("local")}}',
  d1Databases: { DB: 'organizer-perf-test' },
});
opts.resourcePersistencePath = root;
const mf = new Miniflare(opts);
const vite = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false }, appType: 'custom' });
const originalFetch = globalThis.fetch;
try {
  const d1 = await mf.getD1Database('DB');
  const source = process.env.ORGANIZER_BENCH_MODULE || '/src/article-organizer.ts';
  const { getArticleOrganizerData } = await vite.ssrLoadModule(source);
  const { articleOrganizerContent } = await vite.ssrLoadModule('/src/admin-view.ts');
  const { attachAdminDrawEvidence } = await vite.ssrLoadModule('/src/admin.ts');
  // The legacy GET otherwise resolves an external feed and may persist state.
  globalThis.fetch = async () => new Response('{}', { status: 503 });
  for (const tab of (process.env.ORGANIZER_BENCH_TABS?.split(',') ?? ['overview', 'titles', 'records', 'history', 'evidence', 'frequency', 'rules'])) {
    const queries = [];
    const db = { prepare(sql) {
      let args = [];
      const run = async () => {
        const started = performance.now();
        const result = await d1.prepare(sql).bind(...args).all();
        queries.push({ ...(process.env.ORGANIZER_BENCH_PLANS ? { sql, args } : {}), hash: createHash('sha256').update(sql).digest('hex').slice(0, 12),
          reads: result.meta.rows_read, writes: result.meta.rows_written,
          ms: Math.round(performance.now() - started), rows: result.results?.length ?? 0 });
        return result;
      };
      const stmt = { bind(...values) { args = values; return stmt; },
        all: run, async first() { return (await run()).results?.[0] ?? null; } };
      return stmt;
    } };
    const env = { DB: db, WORKER_ENVIRONMENT: 'preview' };
    const search = new URLSearchParams({ tab });
    const start = performance.now();
    let result;
    try {
      result = await getArticleOrganizerData(env, search);
      if (tab === 'history' || tab === 'records') result.records = await attachAdminDrawEvidence(env, result.records);
      const html = articleOrganizerContent(result, 'local-test-csrf', tab, '', search);
      if (process.env.ORGANIZER_BENCH_PLANS) {
        const largest = [...queries].filter(q => !q.sql.includes('article_organizer_closure_operations'))
          .sort((a, b) => b.reads - a.reads).slice(0, 2);
        for (const q of largest) {
          const plan = await d1.prepare('EXPLAIN QUERY PLAN ' + q.sql).bind(...q.args).all();
          console.log(JSON.stringify({ tab, hash: q.hash, plan: plan.results?.map(row => row.detail) }));
        }
      }
      console.log(JSON.stringify({ tab, ms: Math.round(performance.now() - start), bytes: Buffer.byteLength(html),
        series: result.series.length, records: result.records.length, evidence: result.evidence?.length ?? 0,
        calls: queries.length, reads: queries.reduce((a, q) => a + q.reads, 0),
        writes: queries.reduce((a, q) => a + q.writes, 0),
        top: queries.sort((a, b) => b.reads - a.reads).slice(0, 3).map(({ sql: _sql, args: _args, ...metrics }) => metrics) }));
    } catch (error) {
      console.log(JSON.stringify({ tab, error: String(error), calls: queries.length }));
    }
  }
} finally {
  globalThis.fetch = originalFetch;
  await vite.close();
  await mf.dispose();
}
