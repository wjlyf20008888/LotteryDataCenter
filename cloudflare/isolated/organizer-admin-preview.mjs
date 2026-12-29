// Read-only localhost rendering of the real organizer view against an isolated D1 copy.
import { createServer as httpServer } from 'node:http';
import { createServer as viteServer } from 'vite';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const root = process.env.ORGANIZER_BENCH_D1;
if (!root || !/admin-perf-sandbox/i.test(root)) throw Error('An isolated admin-perf-sandbox is required');
const options = convertV4MiniflareOptions({
  modules: true, script: 'export default {fetch(){return new Response("local")}}',
  d1Databases: { DB: 'organizer-perf-test' },
});
options.resourcePersistencePath = root;
const mf = new Miniflare(options);
const vite = await viteServer({ configFile: false, server: { middlewareMode: true, hmr: false }, appType: 'custom' });
const db = await mf.getD1Database('DB');
const { getArticleOrganizerData } = await vite.ssrLoadModule('/src/article-organizer.ts');
const { adminModules, adminPage, articleOrganizerContent } = await vite.ssrLoadModule('/src/admin-view.ts');
const readonly = { prepare(sql) {
  if (!/^\s*(SELECT|WITH)\b/i.test(sql) && !/^\s*PRAGMA\s+table_info\([a-z_]+\)\s*$/i.test(sql)) throw Error('read_only_preview');
  return db.prepare(sql);
} };
const server = httpServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method !== 'GET' || url.pathname !== '/admin/article-organizer') {
      res.writeHead(404).end(); return;
    }
    const data = await getArticleOrganizerData({ DB: readonly, WORKER_ENVIRONMENT: 'preview' }, url.searchParams);
    const tab = url.searchParams.get('tab') ?? 'overview';
    const content = articleOrganizerContent(data, 'local-preview', tab, '', url.searchParams);
    const page = adminModules.find(item => item.path === '/admin/article-organizer');
    const response = adminPage(page, { username: 'Local read-only preview', expiresAt: 2147483647 }, false, new Date().toISOString(), content, 'local-preview');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(await response.text());
  } catch (error) { res.writeHead(503).end(String(error)); }
});
server.listen(4179, '127.0.0.1', () => console.log('Local organizer preview: http://127.0.0.1:4179/admin/article-organizer'));
async function stop() { server.close(); await vite.close(); await mf.dispose(); process.exit(); }
process.on('SIGINT', stop); process.on('SIGTERM', stop);
