import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const cloudflareRoot = join(repositoryRoot, 'cloudflare');
const configFile = 'wrangler.admin-preview.toml';
const configPath = join(cloudflareRoot, configFile);
const workerName = 'lottery-data-center-preview';
const accountId = '3e0ba8165b1c80d43e80eb7bf397ca22';
const databaseId = 'd648ac78-5e57-44b8-9e08-d275d9a58104';
const databaseName = 'lottery-data-admin-cpu-preview';
const migrationName = '0044_article_organizer_full_ten_archive.sql';
const migrationSha256 = 'aa6b15d2a80c49f36db797f72473a24f1ce05cf37aaae3b4d70dea33d7265b23';
const apiBaseUrl = 'https://api.cloudflare.com/client/v4';
const d1TokenPath = join(process.env.LOCALAPPDATA || join(process.env.USERPROFILE || '', 'AppData', 'Local'), 'LotteryDataCenter', 'd1-migrate-token.dpapi');

function configValue(name) {
  const content = readFileSync(configPath, 'utf8');
  const match = content.match(new RegExp(`^\\s*${name}\\s*=\\s*["']([^"']+)["']\\s*$`, 'mu'));
  if (!match?.[1]) throw new Error(`部署配置缺少 ${name}。`);
  return match[1];
}

if (configValue('name') !== workerName || configValue('account_id') !== accountId) {
  throw new Error('D1 迁移配置不是固定的 Preview Worker/account，已阻止操作。');
}

function decryptDpapiToken() {
  if (process.platform !== 'win32') throw new Error('D1 迁移 Token 仅支持 Windows 当前用户 DPAPI；已阻止 OAuth 回退。');
  if (!existsSync(d1TokenPath)) throw new Error(`缺少 D1 迁移 DPAPI 文件：${d1TokenPath}。已阻止 OAuth 回退。`);
  const powershell = process.env.SystemRoot ? join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : 'powershell.exe';
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '$encrypted = [IO.File]::ReadAllText($env:LOTTERY_D1_TOKEN_FILE).Trim()',
    '$secure = ConvertTo-SecureString -String $encrypted',
    '$pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)',
    'try { [Console]::Out.Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)) }',
    'finally { if ($pointer -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) } }',
  ].join('\n');
  const result = spawnSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
    cwd: cloudflareRoot,
    env: {
      ...process.env,
      LOTTERY_D1_TOKEN_FILE: d1TokenPath,
      PSModulePath: [
        process.env.USERPROFILE ? join(process.env.USERPROFILE, 'Documents', 'WindowsPowerShell', 'Modules') : undefined,
        process.env.ProgramFiles ? join(process.env.ProgramFiles, 'WindowsPowerShell', 'Modules') : undefined,
        join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'Modules'),
      ].filter(Boolean).join(';'),
    },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (result.status !== 0 || !String(result.stdout ?? '').trim()) throw new Error('D1 迁移 DPAPI 解密失败；已阻止 OAuth 回退。');
  return String(result.stdout).trim();
}

let d1Token;
function authToken() {
  if (!d1Token) d1Token = decryptDpapiToken();
  return d1Token;
}

async function apiRequest(path, options = {}) {
  const response = await fetch(`${apiBaseUrl}${path}`, {
    method: options.method || 'GET',
    headers: { Authorization: `Bearer ${authToken()}`, Accept: 'application/json', 'Content-Type': 'application/json' },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body?.success === false) {
    const code = Array.isArray(body?.errors) && body.errors[0]?.code ? ` (${body.errors[0].code})` : '';
    throw new Error(`D1 API ${options.method || 'GET'} ${path} 失败：HTTP ${response.status}${code}`);
  }
  return body;
}

async function verifyD1Identity() {
  const database = await apiRequest(`/accounts/${accountId}/d1/database/${databaseId}`);
  const actual = database?.result;
  if (actual?.uuid !== databaseId || actual?.name !== databaseName) throw new Error('D1 身份与 Preview 配置不一致，已停止。');
  const query = await apiRequest(`/accounts/${accountId}/d1/database/${databaseId}/query`, {
    method: 'POST', body: { sql: 'SELECT id,name,applied_at FROM d1_migrations ORDER BY id DESC LIMIT 1' },
  });
  return { database: actual, query };
}

function wranglerPath() {
  const value = join(cloudflareRoot, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
  if (!existsSync(value)) throw new Error(`缺少项目 Wrangler：${value}`);
  return value;
}

function runWrangler(args) {
  const childEnv = { ...process.env, CLOUDFLARE_API_TOKEN: authToken(), CLOUDFLARE_ACCOUNT_ID: accountId, WRANGLER_HIDE_BANNER: 'true' };
  delete childEnv.CLOUDFLARE_ENV;
  const result = spawnSync(process.execPath, [wranglerPath(), ...args], { cwd: cloudflareRoot, env: childEnv, encoding: 'utf8', stdio: ['inherit', 'pipe', 'pipe'] });
  if (result.status !== 0) throw new Error(`Wrangler D1 命令失败，退出码 ${result.status ?? 'unknown'}。`);
  return result;
}

function migrationPath() {
  const path = join(cloudflareRoot, 'migrations', migrationName);
  if (!existsSync(path)) throw new Error(`缺少迁移文件：${migrationName}`);
  const actual = createHash('sha256').update(readFileSync(path)).digest('hex');
  if (actual !== migrationSha256) throw new Error(`迁移文件 SHA-256 不匹配：${migrationName}`);
  return path;
}

function listLocalMigrations() {
  const names = readdirSync(join(cloudflareRoot, 'migrations'));
  return names.filter((name) => /^[0-9]{4}_.+\.sql$/u.test(name)).sort();
  return readdirSync(join(cloudflareRoot, 'migrations')).filter((name) => /^\\d{4}_.+\\.sql$/u.test(name)).sort();
}

async function appliedMigrations() {
  const response = await apiRequest(`/accounts/${accountId}/d1/database/${databaseId}/query`, {
    method: 'POST', body: { sql: 'SELECT name FROM d1_migrations ORDER BY id' },
  });
  const result = Array.isArray(response?.result) ? response.result[0] : response?.result;
  return new Set((result?.results ?? []).map((row) => String(row.name ?? '')).filter(Boolean));
}

async function queryD1(sql, params = []) {
  const response = await apiRequest(`/accounts/${accountId}/d1/database/${databaseId}/query`, {
    method: 'POST', body: { sql, params },
  });
  return Array.isArray(response?.result) ? response.result[0] : response?.result;
}

const fullTenArchiveUpsertSql = [
  'INSERT INTO article_organizer_full_ten_archive(',
  'archive_date,issue_key,issue_no,issue_year,issue_epoch,series_id,record_id,run_id,source_id,column_id,',
  'source_name,column_name,series_title,gameplay,sub_play,direction,pick_text,verification_status,updated_at)',
  "SELECT COALESCE(NULLIF(a.archive_date,''),substr(datetime(a.collected_at,'+8 hours'),1,10),substr(datetime(r.updated_at,'+8 hours'),1,10)),",
  'r.issue_key,r.issue_no,r.issue_year,r.issue_epoch,s.id,r.id,NULL,s.source_id,s.column_id,',
  "COALESCE(src.name,''),COALESCE(c.name,''),s.normalized_title,s.gameplay,s.sub_play,s.direction,",
  'r.pick_text,r.verification_status,?',
  'FROM article_organizer_records r',
  'JOIN article_organizer_series s ON s.id=r.series_id',
  'LEFT JOIN articles a ON a.id=r.article_id',
  'LEFT JOIN sources src ON src.id=s.source_id',
  'LEFT JOIN source_columns c ON c.id=s.column_id',
  "WHERE r.issue_no=? AND r.mark='prediction' AND length(trim(r.pick_text))>0",
  'AND s.window_span=10 AND s.real_count=10 AND s.gap_count=0 AND s.is_ready=1',
  'ON CONFLICT(issue_key,series_id) DO UPDATE SET',
  'archive_date=excluded.archive_date,issue_no=excluded.issue_no,issue_year=excluded.issue_year,',
  'issue_epoch=excluded.issue_epoch,record_id=excluded.record_id,run_id=excluded.run_id,',
  'source_id=excluded.source_id,column_id=excluded.column_id,source_name=excluded.source_name,',
  'column_name=excluded.column_name,series_title=excluded.series_title,gameplay=excluded.gameplay,',
  'sub_play=excluded.sub_play,direction=excluded.direction,pick_text=excluded.pick_text,',
  'verification_status=excluded.verification_status,updated_at=excluded.updated_at',
  'WHERE article_organizer_full_ten_archive.archive_date IS NOT excluded.archive_date',
  'OR article_organizer_full_ten_archive.issue_no IS NOT excluded.issue_no',
  'OR article_organizer_full_ten_archive.issue_year IS NOT excluded.issue_year',
  'OR article_organizer_full_ten_archive.issue_epoch IS NOT excluded.issue_epoch',
  'OR article_organizer_full_ten_archive.record_id IS NOT excluded.record_id',
  'OR article_organizer_full_ten_archive.source_name IS NOT excluded.source_name',
  'OR article_organizer_full_ten_archive.column_name IS NOT excluded.column_name',
  'OR article_organizer_full_ten_archive.series_title IS NOT excluded.series_title',
  'OR article_organizer_full_ten_archive.gameplay IS NOT excluded.gameplay',
  'OR article_organizer_full_ten_archive.sub_play IS NOT excluded.sub_play',
  'OR article_organizer_full_ten_archive.direction IS NOT excluded.direction',
  'OR article_organizer_full_ten_archive.pick_text IS NOT excluded.pick_text',
  'OR article_organizer_full_ten_archive.verification_status IS NOT excluded.verification_status',
].join(String.fromCharCode(10));

const fullTenArchiveStaleDeleteSql = [
  'DELETE FROM article_organizer_full_ten_archive AS archive',
  'WHERE archive.issue_no=?',
  'AND NOT EXISTS (',
  'SELECT 1 FROM article_organizer_records r',
  'JOIN article_organizer_series s ON s.id=r.series_id',
  'WHERE r.issue_key=archive.issue_key AND r.issue_no=archive.issue_no AND s.id=archive.series_id',
  "AND r.mark='prediction' AND length(trim(r.pick_text))>0",
  'AND s.window_span=10 AND s.real_count=10 AND s.gap_count=0 AND s.is_ready=1',
  ')',
].join(String.fromCharCode(10));

async function backfillFullTenArchive(issueNos) {
  let rowsRead = 0;
  let rowsWritten = 0;
  const issues = [];
  for (const issueNo of issueNos) {
    const before = await queryD1('SELECT COUNT(*) AS count FROM article_organizer_full_ten_archive WHERE issue_no=?', [issueNo]);
    const beforeCount = Number(before?.results?.[0]?.count ?? 0);
    const upsert = await queryD1(fullTenArchiveUpsertSql, [new Date().toISOString(), issueNo]);
    const remove = await queryD1(fullTenArchiveStaleDeleteSql, [issueNo]);
    const after = await queryD1('SELECT COUNT(*) AS count FROM article_organizer_full_ten_archive WHERE issue_no=?', [issueNo]);
    const afterCount = Number(after?.results?.[0]?.count ?? 0);
    for (const result of [before, upsert, remove, after]) {
      rowsRead += Number(result?.meta?.rows_read ?? 0);
      rowsWritten += Number(result?.meta?.rows_written ?? 0);
    }
    issues.push({ issueNo, before: beforeCount, after: afterCount });
  }
  return { issues, rowsRead, rowsWritten };
}

function backupPath() {
  const stamp = new Date().toISOString().replace(/[-:]/gu, '').replace(/\..+$/u, '').replace('T', '-');
  const directory = join(repositoryRoot, 'backups', `preview-d1-before-0044-full-ten-${stamp}`);
  mkdirSync(directory, { recursive: true });
  return { directory, sql: join(directory, 'preview-d1.sql') };
}

function backupD1() {
  const output = backupPath();
  runWrangler(['d1', 'export', databaseName, '--remote', '--config', configFile, '--output', output.sql, '--skip-confirmation']);
  const hash = createHash('sha256').update(readFileSync(output.sql)).digest('hex');
  writeFileSync(join(output.directory, 'SHA256SUM.txt'), `${hash}  preview-d1.sql\\n`, 'utf8');
  return { ...output, hash };
}

async function applyMigration() {
  migrationPath();
  await verifyD1Identity();
  const applied = await appliedMigrations();
  const pending = listLocalMigrations().filter((name) => !applied.has(name));
  if (pending.length && (pending.length !== 1 || pending[0] !== migrationName)) {
    throw new Error(`检测到非预期未应用迁移，已停止：${pending.join(', ')}`);
  }
  const backup = backupD1();
  if (!pending.length) return { applied: false, backup };
  runWrangler(['d1', 'migrations', 'apply', databaseName, '--remote', '--config', configFile]);
  const after = await appliedMigrations();
  if (!after.has(migrationName)) throw new Error('0044 命令返回成功但迁移记录未出现，已停止验收。');
  return { applied: true, backup };
}

async function main() {
  if (process.env.CLOUDFLARE_ENV && process.env.CLOUDFLARE_ENV !== 'preview') throw new Error('仅允许 Preview 环境。');
  const command = process.argv.slice(2).find((arg) => arg.startsWith('--')) || '--verify-auth';
  migrationPath();
  if (command === '--verify-auth') {
    const result = await verifyD1Identity();
    const latest = result.query?.result?.[0]?.results?.[0];
    console.log(`D1 DPAPI 认证通过：Preview 数据库 ${databaseName}（${databaseId}）；最新迁移 ${latest?.name ?? '未确认'}；未执行写入。`);
  } else if (command === '--backup') {
    await verifyD1Identity();
    const backup = backupD1();
    console.log(`Preview D1 备份完成：${backup.directory}；SHA-256 ${backup.hash}。`);
  } else if (command.startsWith('--backfill-full-ten=')) {
    await verifyD1Identity();
    const applied = await appliedMigrations();
    if (!applied.has(migrationName)) throw new Error('0044 尚未在 Preview D1 应用，已阻止满十期归档写入。');
    const issueNos = command.slice('--backfill-full-ten='.length).split(',').map((value) => Number(value.trim()))
      .filter((value) => Number.isSafeInteger(value) && value > 0);
    if (!issueNos.length || issueNos.length > 10) throw new Error('满十期回填必须提供 1-10 个有效期号。');
    const result = await backfillFullTenArchive([...new Set(issueNos)]);
    console.log('满十期归档定向回填完成：' + JSON.stringify(result.issues) + '；rows_read=' + result.rowsRead + '；rows_written=' + result.rowsWritten + '。');
  } else if (command === '--apply') {
    const result = await applyMigration();
    console.log(`0044 迁移${result.applied ? '已执行' : '已存在，无需重复执行'}；备份 ${result.backup.directory}；备份 SHA-256 ${result.backup.hash}。`);
  } else {
    throw new Error('用法：--verify-auth | --backup | --apply');
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : 'D1 受保护迁移失败。');
    process.exitCode = 1;
  }).finally(() => { d1Token = undefined; });
}

export { appliedMigrations, backfillFullTenArchive, migrationPath, verifyD1Identity };
