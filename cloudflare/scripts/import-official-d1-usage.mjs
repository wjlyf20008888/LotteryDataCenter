import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const cloudflareRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const configPath = join(cloudflareRoot, 'wrangler.admin-preview.toml');
const workerName = 'lottery-data-center-preview';
const apiBaseUrl = 'https://api.cloudflare.com/client/v4';
const graphqlUrl = `${apiBaseUrl}/graphql`;
const appData = process.env.LOCALAPPDATA || join(process.env.USERPROFILE || '', 'AppData', 'Local');
const monitorTokenPath = join(appData, 'LotteryDataCenter', 'monitor-token.dpapi');
const deployTokenPath = join(appData, 'LotteryDataCenter', 'deploy-token.dpapi');

function configValue(name) {
  const content = readFileSync(configPath, 'utf8');
  const match = content.match(new RegExp(`^\\s*${name}\\s*=\\s*["']([^"']+)["']\\s*$`, 'mu'));
  if (!match?.[1]) throw new Error(`wrangler 配置缺少 ${name}。`);
  return match[1];
}

function powershellModulePath() {
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  return [
    process.env.USERPROFILE ? join(process.env.USERPROFILE, 'Documents', 'WindowsPowerShell', 'Modules') : undefined,
    process.env.ProgramFiles ? join(process.env.ProgramFiles, 'WindowsPowerShell', 'Modules') : undefined,
    join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules'),
  ].filter(Boolean).join(';');
}

function decryptDpapiFile(filePath, label) {
  if (process.platform !== 'win32') throw new Error(`${label}仅支持当前 Windows 用户 DPAPI。`);
  if (!existsSync(filePath)) throw new Error(`缺少 DPAPI ${label}文件；未回退到 Wrangler OAuth。`);
  const powershell = process.env.SystemRoot
    ? join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : 'powershell.exe';
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '$encrypted = [IO.File]::ReadAllText($env:LOTTERY_MONITOR_TOKEN_FILE).Trim()',
    '$secure = ConvertTo-SecureString -String $encrypted',
    '$pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)',
    'try { [Console]::Out.Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)) }',
    'finally { if ($pointer -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) } }',
  ].join('\n');
  const result = spawnSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
    cwd: cloudflareRoot,
    env: { ...process.env, LOTTERY_MONITOR_TOKEN_FILE: filePath, PSModulePath: powershellModulePath() },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (result.status !== 0) throw new Error(`DPAPI ${label}解密失败；未回退到 Wrangler OAuth。`);
  const token = String(result.stdout ?? '').trim();
  if (!token) throw new Error(`DPAPI ${label}为空；未回退到 Wrangler OAuth。`);
  return token;
}

function readMonitorToken() {
  return decryptDpapiFile(monitorTokenPath, '监控 Token');
}

function readDeploymentToken() {
  return decryptDpapiFile(deployTokenPath, '部署 Token');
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

function integer(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : null;
}

function errorCodes(body) {
  const errors = Array.isArray(body?.errors) ? body.errors : [];
  return errors.map((item) => Number.isInteger(item?.code) ? String(item.code) : 'unknown').slice(0, 5).join(',') || 'unknown';
}

function permissionHint(path) {
  if (path.includes('/subscriptions')) return 'Billing Read';
  if (path.includes('/r2/metrics')) return 'Workers R2 Storage Metadata Read（或能覆盖该接口的账户只读权限）';
  if (/^\/accounts\/[^/]+$/.test(path)) return 'Account Settings Read（账户详情接口）';
  return 'Account Analytics Read';
}

function unavailable(path, status, body) {
  return { ok: false, path, status, errorCodes: errorCodes(body), missingPermission: status === 401 || status === 403 ? permissionHint(path) : undefined };
}

async function cloudflareGet(token, path, query = {}) {
  const url = new URL(`${apiBaseUrl}${path}`);
  for (const [key, value] of Object.entries(query)) if (value !== undefined) url.searchParams.set(key, String(value));
  const response = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
  const body = await response.json().catch(() => null);
  if (!response.ok || !body?.success) {
    const error = new Error(`Cloudflare 官方接口 ${path} 返回 HTTP ${response.status}（错误码 ${errorCodes(body)}）。`);
    error.apiResult = unavailable(path, response.status, body);
    throw error;
  }
  return body;
}

async function cloudflareGraphql(token, query, variables) {
  const response = await fetch(graphqlUrl, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  });
  const body = await response.json().catch(() => null);
  const graphErrors = Array.isArray(body?.errors) ? body.errors : [];
  if (!response.ok || graphErrors.length || !body?.data) {
    const error = new Error(`Cloudflare GraphQL 官方接口返回 HTTP ${response.status}（错误码 ${graphErrors.length ? 'graphql' : errorCodes(body)}）。`);
    error.apiResult = unavailable('/graphql', response.status, body);
    if (graphErrors.length) {
      error.apiResult.errorCodes = graphErrors.map((item) => {
        const code = item?.extensions?.code ?? item?.code ?? 'graphql';
        const message = String(item?.message ?? '').replaceAll(/\s+/gu, ' ').slice(0, 160);
        return message ? `${code}:${message}` : String(code);
      }).slice(0, 3).join(' | ');
    }
    throw error;
  }
  return body.data;
}

const workersQuery = `query ResourceMonitorWorkers($accountTag: string!, $startDate: Time!, $endDate: Time!, $scriptName: string!) {
  viewer { accounts(filter: { accountTag: $accountTag }) {
    workersInvocationsAdaptive(limit: 1000, filter: { scriptName: $scriptName, datetime_geq: $startDate, datetime_leq: $endDate }) {
      sum { requests errors subrequests }
      quantiles { cpuTimeP50 cpuTimeP99 }
      dimensions { datetime scriptName status }
    }
  } }
}`;

const r2Query = `query ResourceMonitorR2($accountTag: string!, $startDate: Time!, $endDate: Time!, $bucketName: string!) {
  viewer { accounts(filter: { accountTag: $accountTag }) {
    r2OperationsAdaptiveGroups(limit: 10000, filter: { datetime_geq: $startDate, datetime_leq: $endDate, bucketName: $bucketName }) {
      sum { requests }
      dimensions { actionType actionStatus bucketName }
    }
    r2StorageAdaptiveGroups(limit: 1000, filter: { datetime_geq: $startDate, datetime_leq: $endDate, bucketName: $bucketName }, orderBy: [datetime_DESC]) {
      max { objectCount uploadCount payloadSize metadataSize }
      dimensions { datetime bucketName }
    }
  } }
}`;

const d1Query = `query ResourceMonitorD1($accountTag: string!, $startDate: Date, $endDate: Date, $databaseId: string) {
  viewer { accounts(filter: { accountTag: $accountTag }) {
    d1AnalyticsAdaptiveGroups(limit: 10000, filter: { date_geq: $startDate, date_leq: $endDate, databaseId: $databaseId }, orderBy: [date_DESC]) {
      sum { readQueries writeQueries rowsRead rowsWritten }
      dimensions { date databaseId }
    }
    d1StorageAdaptiveGroups(limit: 10000, filter: { date_geq: $startDate, date_leq: $endDate, databaseId: $databaseId }, orderBy: [date_DESC]) {
      max { databaseSizeBytes }
      dimensions { date databaseId }
    }
  } }
}`;

function accountRows(data, key) {
  return data?.viewer?.accounts?.[0]?.[key] ?? [];
}

function sumRows(rows, field) {
  return rows.reduce((sum, row) => sum + (integer(row?.sum?.[field]) ?? 0), 0);
}

function databaseUsageRows(d1Data, databaseId, databaseName) {
  const analyticsRows = accountRows(d1Data, 'd1AnalyticsAdaptiveGroups');
  const storageRows = accountRows(d1Data, 'd1StorageAdaptiveGroups');
  const byId = new Map();
  for (const row of analyticsRows) {
    const id = row?.dimensions?.databaseId;
    if (!id) continue;
    const current = byId.get(id) ?? { databaseId: id, databaseName: id === databaseId ? databaseName : null, queries: 0, rowsRead: 0, rowsWritten: 0, queryBatchTimeMs: 0 };
    current.queries += (integer(row?.sum?.readQueries) ?? 0) + (integer(row?.sum?.writeQueries) ?? 0);
    current.rowsRead += integer(row?.sum?.rowsRead) ?? 0;
    current.rowsWritten += integer(row?.sum?.rowsWritten) ?? 0;
    current.queryBatchTimeMs += integer(row?.sum?.queryBatchTimeMs) ?? 0;
    byId.set(id, current);
  }
  for (const row of storageRows) {
    const id = row?.dimensions?.databaseId;
    if (!id) continue;
    const current = byId.get(id) ?? { databaseId: id, databaseName: id === databaseId ? databaseName : null, queries: 0, rowsRead: 0, rowsWritten: 0, queryBatchTimeMs: 0 };
    current.databaseSizeBytes = Math.max(current.databaseSizeBytes ?? 0, integer(row?.max?.databaseSizeBytes) ?? 0);
    byId.set(id, current);
  }
  return [...byId.values()];
}

function runWranglerD1Insights(token, databaseName) {
  const wrangler = join(cloudflareRoot, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
  if (!existsSync(wrangler)) throw new Error(`缺少项目 Wrangler：${wrangler}`);
  const result = spawnSync(process.execPath, [
    wrangler, 'd1', 'insights', databaseName,
    '--config', 'wrangler.admin-preview.toml',
    '--time-period', '1d', '--sort-type', 'sum', '--sort-by', 'reads', '--sort-direction', 'DESC', '--limit', '20', '--json',
  ], {
    cwd: cloudflareRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    maxBuffer: 10 * 1024 * 1024,
    env: { ...process.env, WRANGLER_HIDE_BANNER: 'true', CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: configValue('account_id') },
  });
  if (result.status !== 0) {
    const error = new Error(`Wrangler D1 insights 返回退出码 ${result.status ?? 'unknown'}。`);
    error.apiResult = { ok: false, path: 'wrangler d1 insights', status: result.status, errorCodes: 'wrangler_exit', missingPermission: 'Account Analytics Read' };
    throw error;
  }
  try {
    const parsed = JSON.parse(String(result.stdout ?? '').trim());
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    const error = new Error('Wrangler D1 insights 未返回可解析的 JSON。');
    error.apiResult = { ok: false, path: 'wrangler d1 insights', status: 200, errorCodes: 'invalid_json' };
    throw error;
  }
}

function flattenR2Storage(restMetrics, graphqlRows) {
  const result = restMetrics?.result;
  if (result && typeof result === 'object') {
    let objects = 0; let bytes = 0;
    for (const className of ['standard', 'infrequentAccess']) {
      for (const state of ['published', 'uploaded']) {
        const row = result[className]?.[state];
        objects += integer(row?.objects) ?? 0;
        bytes += integer(row?.payloadSize) ?? 0;
      }
    }
    return { objects, bytes, source: 'Cloudflare R2 account metrics API' };
  }
  const row = graphqlRows[0]?.max ?? {};
  return { objects: integer(row.objectCount), bytes: integer(row.payloadSize), source: 'Cloudflare R2 GraphQL storage analytics' };
}

async function attempt(label, fn, statuses) {
  try {
    const value = await fn();
    statuses[label] = { ok: true };
    return value;
  } catch (error) {
    statuses[label] = error?.apiResult ?? { ok: false, path: label, status: undefined, errorCodes: 'unavailable' };
    return null;
  }
}

export async function collectOfficialResourceUsage(now = new Date()) {
  const accountId = configValue('account_id');
  const databaseId = configValue('database_id');
  const databaseName = configValue('database_name');
  const bucketName = 'lottery-data-image-cpu-preview';
  const window = quotaWindow(now);
  const token = readMonitorToken();
  const statuses = {};
  const d1Data = await attempt('d1Graphql', () => cloudflareGraphql(token, d1Query, {
    accountTag: accountId,
    startDate: window.start.slice(0, 10),
    endDate: window.end.slice(0, 10),
    databaseId: null,
  }), statuses);
  const databases = d1Data ? databaseUsageRows(d1Data, databaseId, databaseName) : [];
  const queries = await attempt('d1Queries', () => runWranglerD1Insights(token, databaseName), statuses);
  const account = await attempt('account', () => cloudflareGet(token, `/accounts/${accountId}`), statuses);
  const r2Rest = await attempt('r2Metrics', () => cloudflareGet(token, `/accounts/${accountId}/r2/metrics`), statuses);
  const workers = await attempt('workersGraphql', () => cloudflareGraphql(token, workersQuery, { accountTag: accountId, startDate: window.start, endDate: window.end, scriptName: workerName }), statuses);
  const r2Graphql = await attempt('r2Graphql', () => cloudflareGraphql(token, r2Query, { accountTag: accountId, startDate: window.start, endDate: window.end, bucketName }), statuses);
  const subscriptions = await attempt('subscriptions', () => cloudflareGet(token, `/accounts/${accountId}/subscriptions`), statuses);
  const workerRows = accountRows(workers, 'workersInvocationsAdaptive');
  const r2Account = accountRows(r2Graphql, 'r2OperationsAdaptiveGroups');
  const r2StorageRows = accountRows(r2Graphql, 'r2StorageAdaptiveGroups');
  const r2Storage = flattenR2Storage(r2Rest, r2StorageRows);
  const rowsRead = databases.reduce((sum, row) => sum + (integer(row.rowsRead) ?? 0), 0);
  const rowsWritten = databases.reduce((sum, row) => sum + (integer(row.rowsWritten) ?? 0), 0);
  const previewDb = databases.find((row) => row.databaseId === databaseId);
  const workersRequests = sumRows(workerRows, 'requests');
  const workersErrors = sumRows(workerRows, 'errors');
  const r2GetRequests = r2Account.filter((row) => /get|read|head/iu.test(String(row?.dimensions?.actionType ?? ''))).reduce((sum, row) => sum + (integer(row?.sum?.requests) ?? 0), 0);
  const r2PutRequests = r2Account.filter((row) => /put|upload|write/iu.test(String(row?.dimensions?.actionType ?? ''))).reduce((sum, row) => sum + (integer(row?.sum?.requests) ?? 0), 0);
  const subscriptionRows = Array.isArray(subscriptions?.result) ? subscriptions.result : [];
  const plan = subscriptionRows[0]?.rate_plan ? { id: subscriptionRows[0].rate_plan.id ?? null, name: subscriptionRows[0].rate_plan.public_name ?? null, state: subscriptionRows[0].state ?? null } : null;
  const details = {
    capabilities: statuses,
    accountAuthenticated: Boolean(account),
    previewDatabaseId: databaseId,
    previewDatabaseName: databaseName,
    workerName,
    bucketName,
    databases: databases.map((row) => ({ databaseId: row.databaseId, databaseName: row.databaseName, queries: row.queries, rowsRead: row.rowsRead, rowsWritten: row.rowsWritten, queryBatchTimeMs: row.queryBatchTimeMs, databaseSizeBytes: row.databaseSizeBytes ?? null })),
    previewDatabase: previewDb ? { queries: previewDb.queries, rowsRead: previewDb.rowsRead, rowsWritten: previewDb.rowsWritten, queryBatchTimeMs: previewDb.queryBatchTimeMs, databaseSizeBytes: previewDb.databaseSizeBytes ?? null } : null,
    topQueries: Array.isArray(queries) ? queries.map((row) => ({ databaseId: row.database_id ?? row.databaseId, query: row.query, executions: row.executions ?? row.numberOfTimesRun, rowsRead: row.total_rows_read ?? row.totalRowsRead ?? row.rows_read, rowsWritten: row.total_rows_written ?? row.totalRowsWritten, durationMs: row.total_duration_ms ?? row.totalDurationMs })) : [],
    workerCpuQuantiles: workerRows.map((row) => row.quantiles).filter(Boolean),
    r2RequestBreakdown: r2Account.map((row) => ({ actionType: row?.dimensions?.actionType, actionStatus: row?.dimensions?.actionStatus, requests: row?.sum?.requests })),
    r2StorageSource: r2Storage.source,
    plan,
    accountType: account?.result?.type ?? null,
  };
  const snapshots = [{
    provider: 'cloudflare', scope: 'account', periodStart: window.start, periodEnd: window.end,
    d1RowsRead: rowsRead, d1RowsWritten: rowsWritten, d1ReadLimit: null, d1WriteLimit: null,
    workersRequests, workersCpuMs: null, workersErrors,
    r2Objects: r2Storage.objects, r2Bytes: r2Storage.bytes, r2GetRequests, r2PutRequests,
    sourceLabel: 'Cloudflare official D1/R2/GraphQL APIs', detail: details,
  }];
  if (previewDb) snapshots.push({
    provider: 'cloudflare', scope: `database:preview:${databaseName}`, periodStart: window.start, periodEnd: window.end,
    d1RowsRead: integer(previewDb.rowsRead), d1RowsWritten: integer(previewDb.rowsWritten), d1ReadLimit: null, d1WriteLimit: null,
    sourceLabel: 'Cloudflare official D1 GraphQL analytics', detail: { databaseId, databaseName, queries: previewDb.queries, capabilities: statuses },
  });
  return { environment: 'preview', worker: workerName, window, databaseCount: databases.length, snapshots, statuses, plan, topQueries: details.topQueries };
}

export async function verifyMonitorAuth(now = new Date()) {
  const result = await collectOfficialResourceUsage(now);
  return {
    environment: result.environment,
    worker: result.worker,
    window: result.window,
    dpapi: { path: 'monitor-token.dpapi', decrypted: true },
    capabilities: result.statuses,
    plan: result.plan ? { confirmed: true, id: result.plan.id, name: result.plan.name, state: result.plan.state } : { confirmed: false, reason: result.statuses.subscriptions?.missingPermission ? `需要权限：${result.statuses.subscriptions.missingPermission}` : '官方订阅接口未返回计划信息' },
    d1Available: result.statuses.d1Graphql?.ok === true,
    d1: result.statuses.d1Graphql?.ok === true
      ? result.snapshots.map((snapshot) => ({ scope: snapshot.scope, rowsRead: snapshot.d1RowsRead, rowsWritten: snapshot.d1RowsWritten }))
      : [],
    topQueryCount: result.topQueries.length,
    note: '只读验证；未写入 Worker、D1、R2 或 Secrets。',
  };
}

function sqlString(value) {
  return value === null || value === undefined ? 'NULL' : `'${String(value).replaceAll("'", "''")}'`;
}

function snapshotSql(snapshot) {
  const fields = [
    snapshot.provider, snapshot.scope, snapshot.periodStart, snapshot.periodEnd,
    snapshot.d1RowsRead, snapshot.d1RowsWritten, snapshot.d1ReadLimit, snapshot.d1WriteLimit,
    snapshot.workersRequests, snapshot.workersCpuMs, snapshot.workersErrors, snapshot.r2Objects, snapshot.r2Bytes, snapshot.r2GetRequests, snapshot.r2PutRequests,
    snapshot.githubRuns ?? null, snapshot.githubFailedRuns ?? null, snapshot.githubDurationMs ?? null,
    snapshot.sourceLabel, new Date().toISOString(), new Date().toISOString(), JSON.stringify(snapshot.detail ?? {}),
  ];
  const values = fields.map((value) => typeof value === 'number' ? String(value) : sqlString(value)).join(',');
  return `INSERT INTO resource_official_snapshots(provider,scope,period_start,period_end,d1_rows_read,d1_rows_written,d1_read_limit,d1_write_limit,workers_requests,workers_cpu_ms,workers_errors,r2_objects,r2_bytes,r2_get_requests,r2_put_requests,github_runs,github_failed_runs,github_duration_ms,source_label,imported_at,verified_at,detail_json) VALUES(${values}) ON CONFLICT(provider,scope,period_start,period_end) DO UPDATE SET d1_rows_read=excluded.d1_rows_read,d1_rows_written=excluded.d1_rows_written,d1_read_limit=excluded.d1_read_limit,d1_write_limit=excluded.d1_write_limit,workers_requests=excluded.workers_requests,workers_cpu_ms=excluded.workers_cpu_ms,workers_errors=excluded.workers_errors,r2_objects=excluded.r2_objects,r2_bytes=excluded.r2_bytes,r2_get_requests=excluded.r2_get_requests,r2_put_requests=excluded.r2_put_requests,source_label=excluded.source_label,imported_at=excluded.imported_at,verified_at=excluded.verified_at,detail_json=excluded.detail_json;`;
}

function writePreviewSnapshots(snapshots) {
  const wrangler = join(cloudflareRoot, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
  if (!existsSync(wrangler)) throw new Error(`缺少项目 Wrangler：${wrangler}`);
  const deploymentToken = readDeploymentToken();
  for (const snapshot of snapshots) {
    const result = spawnSync(process.execPath, [wrangler, 'd1', 'execute', configValue('database_name'), '--remote', '--config', 'wrangler.admin-preview.toml', '--command', snapshotSql(snapshot)], {
      cwd: cloudflareRoot,
      stdio: 'ignore',
      env: { ...process.env, WRANGLER_HIDE_BANNER: 'true', CLOUDFLARE_API_TOKEN: deploymentToken, CLOUDFLARE_ACCOUNT_ID: configValue('account_id') },
    });
    if (result.status !== 0) throw new Error('官方资源快照写入 Preview D1 失败；未输出认证详情。');
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const write = process.argv.includes('--write-preview');
  const verifyOnly = process.argv.includes('--verify-auth');
  try {
    const result = write ? await collectOfficialResourceUsage() : await verifyMonitorAuth();
    if (write) {
      if (result.statuses?.d1Graphql?.ok !== true) throw new Error('官方 D1 认证或读取未通过；已阻止将空值写入 Preview 监控缓存。');
      writePreviewSnapshots(result.snapshots);
    }
    console.log(JSON.stringify({ ...result, persisted: write, note: write ? '官方读取使用监控 DPAPI Token；缓存写入使用独立部署 DPAPI Token；未上传监控 Token 至 Worker。' : result.note }, null, 2));
    if (!write && !verifyOnly) console.log('未指定 --write-preview，保持只读验证。');
  } catch (error) {
    console.error(error instanceof Error ? error.message : '资源监控官方接口验证失败。');
    process.exitCode = 1;
  }
}
