import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const cloudflareRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const configPath = join(cloudflareRoot, 'wrangler.admin-preview.toml');
const workerName = 'lottery-data-center-preview';
const apiBaseUrl = process.env.CLOUDFLARE_API_BASE_URL || 'https://api.cloudflare.com/client/v4';

function configValue(name) {
  const content = readFileSync(configPath, 'utf8');
  const match = content.match(new RegExp(`^\\s*${name}\\s*=\\s*["']([^"']+)["']\\s*$`, 'mu'));
  if (!match?.[1]) throw new Error(`wrangler 配置缺少 ${name}。`);
  return match[1];
}

function readWranglerOAuthToken() {
  const appData = process.env.APPDATA || join(homedir(), 'AppData', 'Roaming');
  const xdgConfig = process.env.XDG_CONFIG_HOME || join(appData, 'xdg.config');
  const candidates = [
    process.env.WRANGLER_CONFIG_FILE,
    join(xdgConfig, '.wrangler', 'config', 'default.toml'),
    join(homedir(), '.wrangler', 'config', 'default.toml'),
  ].filter(Boolean);
  for (const file of [...new Set(candidates)]) {
    try {
      const content = readFileSync(file, 'utf8');
      const match = content.match(/^\s*oauth_token\s*=\s*["']([^"']+)["']\s*$/mu);
      if (match?.[1]) return match[1];
    } catch {
      // Missing or unreadable local auth is handled below without exposing it.
    }
  }
  return undefined;
}

function authToken() {
  return process.env.CLOUDFLARE_API_TOKEN?.trim() || readWranglerOAuthToken();
}

function beijingDate(date) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

function quotaWindow(now = new Date()) {
  const beijing = beijingDate(now);
  const utcStart = new Date(`${beijing}T00:00:00.000Z`);
  if (now.getTime() < utcStart.getTime()) utcStart.setUTCDate(utcStart.getUTCDate() - 1);
  return { start: utcStart.toISOString(), end: now.toISOString() };
}

async function cloudflareRequest(path, query) {
  const token = authToken();
  if (!token) throw new Error('缺少 Cloudflare 只读认证；请设置 CLOUDFLARE_API_TOKEN 或完成本机 Wrangler login。');
  const url = new URL(`${apiBaseUrl}${path}`);
  for (const [key, value] of Object.entries(query ?? {})) if (value !== undefined) url.searchParams.set(key, String(value));
  const response = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
  if (!response.ok) throw new Error(`Cloudflare 官方 D1 用量接口返回 HTTP ${response.status}。`);
  const body = await response.json();
  if (!body?.success) throw new Error('Cloudflare 官方 D1 用量接口返回失败。');
  return body;
}

function integer(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : null;
}

function sqlString(value) {
  return value === null || value === undefined ? 'NULL' : `'${String(value).replaceAll("'", "''")}'`;
}

function snapshotSql(snapshot) {
  const fields = [
    snapshot.provider, snapshot.scope, snapshot.periodStart, snapshot.periodEnd,
    snapshot.d1RowsRead, snapshot.d1RowsWritten, snapshot.d1ReadLimit, snapshot.d1WriteLimit,
    null, null, null, null, null, null, null, null, null, null,
    snapshot.sourceLabel, new Date().toISOString(), new Date().toISOString(), JSON.stringify(snapshot.detail ?? {}),
  ];
  const values = fields.map((value) => typeof value === 'number' ? String(value) : sqlString(value)).join(',');
  return `INSERT INTO resource_official_snapshots(provider,scope,period_start,period_end,d1_rows_read,d1_rows_written,d1_read_limit,d1_write_limit,workers_requests,workers_cpu_ms,workers_errors,r2_objects,r2_bytes,r2_get_requests,r2_put_requests,github_runs,github_failed_runs,github_duration_ms,source_label,imported_at,verified_at,detail_json) VALUES(${values}) ON CONFLICT(provider,scope,period_start,period_end) DO UPDATE SET d1_rows_read=excluded.d1_rows_read,d1_rows_written=excluded.d1_rows_written,d1_read_limit=excluded.d1_read_limit,d1_write_limit=excluded.d1_write_limit,source_label=excluded.source_label,imported_at=excluded.imported_at,verified_at=excluded.verified_at,detail_json=excluded.detail_json;`;
}

function writePreviewSnapshots(snapshots) {
  const wrangler = join(cloudflareRoot, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
  if (!existsSync(wrangler)) throw new Error(`缺少项目 Wrangler：${wrangler}`);
  for (const snapshot of snapshots) {
    execFileSync(process.execPath, [wrangler, 'd1', 'execute', configValue('database_name'), '--remote', '--config', 'wrangler.admin-preview.toml', '--command', snapshotSql(snapshot)], {
      cwd: cloudflareRoot, stdio: 'ignore', env: { ...process.env, WRANGLER_HIDE_BANNER: 'true' },
    });
  }
}

export async function collectOfficialD1Usage(now = new Date()) {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID || configValue('account_id');
  const previewDatabaseId = configValue('database_id');
  const previewDatabaseName = configValue('database_name');
  const window = quotaWindow(now);
  const body = await cloudflareRequest(`/accounts/${accountId}/d1/insights/databases`, {
    since: window.start, until: window.end, order_by: 'rows_read', limit: 1000,
  });
  const databases = Array.isArray(body.result) ? body.result : [];
  const rowsRead = databases.reduce((sum, row) => sum + (integer(row.rows_read) ?? 0), 0);
  const rowsWritten = databases.reduce((sum, row) => sum + (integer(row.rows_written) ?? 0), 0);
  const snapshots = [{
    provider: 'cloudflare', scope: 'account', periodStart: window.start, periodEnd: window.end,
    d1RowsRead: rowsRead, d1RowsWritten: rowsWritten, sourceLabel: 'Cloudflare D1 usage API',
    detail: { databases: databases.map((row) => ({ databaseId: row.database_id, databaseName: row.database_name, rowsRead: row.rows_read, rowsWritten: row.rows_written, queries: row.queries })) },
  }];
  for (const row of databases) snapshots.push({
    provider: 'cloudflare', scope: row.database_id === previewDatabaseId ? `database:preview:${previewDatabaseName}` : `database:${String(row.database_name ?? row.database_id)}`,
    periodStart: window.start, periodEnd: window.end, d1RowsRead: integer(row.rows_read), d1RowsWritten: integer(row.rows_written), sourceLabel: 'Cloudflare D1 usage API',
    detail: { databaseId: row.database_id, databaseName: row.database_name, queries: row.queries, preview: row.database_id === previewDatabaseId },
  });
  return { window, snapshots, databaseCount: databases.length };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await collectOfficialD1Usage();
  const write = process.argv.includes('--write-preview');
  if (write) writePreviewSnapshots(result.snapshots);
  console.log(JSON.stringify({
    environment: 'preview', worker: workerName, window: result.window, databaseCount: result.databaseCount,
    scopes: result.snapshots.map((snapshot) => ({ scope: snapshot.scope, d1RowsRead: snapshot.d1RowsRead, d1RowsWritten: snapshot.d1RowsWritten })),
    persisted: write,
    note: write ? '已写入 Preview 资源监控表；未修改业务资料、Secrets、Cron 或迁移。' : '只读预览；如需写入 Preview 资源监控表，请显式加 --write-preview。',
  }, null, 2));
}
