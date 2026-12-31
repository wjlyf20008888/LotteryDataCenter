import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const cloudflareRoot = join(repositoryRoot, 'cloudflare');
const configFile = 'wrangler.admin-preview.toml';
const configPath = join(cloudflareRoot, configFile);
const workerName = 'lottery-data-center-preview';
const apiBaseUrl = 'https://api.cloudflare.com/client/v4';
const resourceMonitorCron = '*/30 * * * *';
const commentWatchdogCron = '*/5 * * * *';
const dpapiTokenPath = join(process.env.LOCALAPPDATA || join(process.env.USERPROFILE || '', 'AppData', 'Local'), 'LotteryDataCenter', 'deploy-token.dpapi');
const requiredBindings = [
  ['CLIENT_READ_TOKEN', 'secret_text'],
  ['CF_MONITOR_API_TOKEN', 'secret_text'],
  ['DB', 'd1'],
  ['IMAGES_BUCKET', 'r2_bucket'],
];

function configValue(name) {
  const content = readFileSync(configPath, 'utf8');
  const match = content.match(new RegExp(`^\\s*${name}\\s*=\\s*["']([^"']+)["']\\s*$`, 'mu'));
  if (!match?.[1]) throw new Error(`部署配置缺少 ${name}。`);
  return match[1];
}

const accountId = configValue('account_id');
const configuredWorkerName = configValue('name');
if (configuredWorkerName !== workerName) {
  throw new Error(`部署配置目标必须是 ${workerName}，当前配置为 ${configuredWorkerName}。`);
}

let deploymentToken;

function git(...args) {
  return execFileSync('git', args, { cwd: repositoryRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function isDryRun() {
  return process.argv.includes('--dry-run');
}

function asBindingList(settings) {
  const bindings = settings?.result?.bindings;
  if (!Array.isArray(bindings)) throw new Error('Cloudflare settings 未返回 bindings 数组，已阻止部署。');
  return bindings.map((binding) => ({ name: String(binding.name), type: String(binding.type) })).sort((a, b) => a.name.localeCompare(b.name));
}

export function validateRequiredBindings(bindings) {
  const map = new Map(bindings.map((binding) => [binding.name, binding.type]));
  const errors = [];
  for (const [name, expectedType] of requiredBindings) {
    const actualType = map.get(name);
    if (!actualType) errors.push(`${name} 缺失`);
    else if (actualType !== expectedType) errors.push(`${name} 类型为 ${actualType}，要求 ${expectedType}`);
  }
  return errors;
}

export function assertPreservedBindings(before, after) {
  const afterMap = new Map(after.map((binding) => [binding.name, binding.type]));
  const changed = before
    .filter((binding) => afterMap.get(binding.name) !== binding.type)
    .map((binding) => `${binding.name}:${binding.type}->${afterMap.get(binding.name) ?? 'missing'}`);
  if (changed.length) throw new Error(`部署后发现已有绑定丢失或类型变化：${changed.join(', ')}`);
}

export function assertPreservedCronSchedules(before, after) {
  const allowedHeartbeatReplacement = before.includes(resourceMonitorCron)
    && !after.includes(resourceMonitorCron)
    && after.includes(commentWatchdogCron);
  const missing = before.filter((cron) => !after.includes(cron)
    && !(allowedHeartbeatReplacement && cron === resourceMonitorCron));
  const unexpected = after.filter((cron) => !before.includes(cron)
    && !(allowedHeartbeatReplacement && cron === commentWatchdogCron)
    && cron !== resourceMonitorCron);
  const monitorWasAdded = !before.includes(resourceMonitorCron) && after.includes(resourceMonitorCron);
  const monitorWasRemoved = before.includes(resourceMonitorCron) && !after.includes(resourceMonitorCron);
  const heartbeatCountChanged = after.filter((cron) => cron === commentWatchdogCron).length
    !== before.filter((cron) => cron === commentWatchdogCron).length
    && !allowedHeartbeatReplacement;
  if (missing.length || unexpected.length || monitorWasRemoved && !allowedHeartbeatReplacement
    || heartbeatCountChanged || (monitorWasAdded && after.filter((cron) => cron === resourceMonitorCron).length !== 1)) {
    throw new Error(`部署后 Cron 规则不符合保护策略：原有规则必须保留；只允许新增一次 ${resourceMonitorCron}，或将既有 ${resourceMonitorCron} 明确替换为 ${commentWatchdogCron}；${before.join(',')} -> ${after.join(',')}`);
  }
}

function decryptDpapiToken() {
  if (process.platform !== 'win32') throw new Error('部署 Token 仅支持 Windows 当前用户 DPAPI；已阻止非 Windows 部署。');
  if (!existsSync(dpapiTokenPath)) throw new Error(`缺少 DPAPI 部署 Token 文件：${dpapiTokenPath}。未回退到 Wrangler OAuth。`);
  const powershell = process.env.SystemRoot ? join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : 'powershell.exe';
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '$encrypted = [IO.File]::ReadAllText($env:LOTTERY_DEPLOY_TOKEN_FILE).Trim()',
    '$secure = ConvertTo-SecureString -String $encrypted',
    '$pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)',
    'try { [Console]::Out.Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)) }',
    'finally { if ($pointer -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) } }',
  ].join('\n');
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const powershellEnv = {
    ...process.env,
    LOTTERY_DEPLOY_TOKEN_FILE: dpapiTokenPath,
    // The host shell may inject PowerShell 7/Codex modules into PSModulePath.
    // Windows PowerShell's security module must load against its own module set
    // or duplicate type data can make ConvertTo-SecureString fail before it runs.
    PSModulePath: [
      process.env.USERPROFILE ? join(process.env.USERPROFILE, 'Documents', 'WindowsPowerShell', 'Modules') : undefined,
      process.env.ProgramFiles ? join(process.env.ProgramFiles, 'WindowsPowerShell', 'Modules') : undefined,
      join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules'),
    ].filter(Boolean).join(';'),
  };
  const result = spawnSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
    cwd: cloudflareRoot,
    env: powershellEnv,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (result.status !== 0) throw new Error('DPAPI 部署 Token 解密失败；未回退到 Wrangler OAuth。');
  const token = String(result.stdout ?? '').trim();
  if (!token) throw new Error('DPAPI 部署 Token 为空；未回退到 Wrangler OAuth。');
  return token;
}

function deploymentAuthToken() {
  if (!deploymentToken) deploymentToken = decryptDpapiToken();
  return deploymentToken;
}

async function cloudflareRequest(path) {
  const token = deploymentAuthToken();
  const response = await fetch(`${apiBaseUrl}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
  if (!response.ok) {
    const hint = response.status === 401 ? '；请核对 DPAPI 中的专用 Token 是否有效且仍具有目标 Worker Editor 权限' : '';
    throw new Error(`Cloudflare 绑定预检失败，HTTP ${response.status}${hint}。`);
  }
  const body = await response.json();
  if (!body?.success) throw new Error('Cloudflare 绑定预检返回失败。');
  return body;
}

async function readBindings() {
  const settings = await cloudflareRequest(`/accounts/${accountId}/workers/scripts/${workerName}/settings`);
  return asBindingList(settings);
}

function bindingReport(bindings) {
  return bindings.map(({ name, type }) => `${name}:${type}`).join(', ');
}

function runWrangler() {
  const wranglerPath = getWranglerPath();
  if (!existsSync(wranglerPath)) throw new Error(`缺少项目 Wrangler：${wranglerPath}`);
  const token = deploymentAuthToken();
  const args = ['deploy', '--config', configFile, '--name', workerName, '--keep-vars'];
  if (isDryRun()) {
    const outDir = join(cloudflareRoot, `.wrangler-protected-dry-run-${Date.now()}`);
    args.push('--dry-run', '--outdir', outDir);
  }
  // CLOUDFLARE_ENV is a guard variable for this script, but Wrangler treats it
  // as an environment selector and would turn the fixed Worker name into
  // lottery-data-center-preview-preview. Never pass it to the child process.
  const childEnv = { ...process.env };
  childEnv.CLOUDFLARE_API_TOKEN = token;
  childEnv.CLOUDFLARE_ACCOUNT_ID = accountId;
  delete childEnv.CLOUDFLARE_API_BASE_URL;
  delete childEnv.CLOUDFLARE_ENV;
  const result = spawnSync(process.execPath, [wranglerPath, ...args], {
    cwd: cloudflareRoot, env: childEnv, encoding: 'utf8', stdio: ['inherit', 'pipe', 'pipe'],
  });
  process.stdout.write(result.stdout ?? '');
  process.stderr.write(result.stderr ?? '');
  if (result.status !== 0) {
    const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
    // Cloudflare Free currently refuses a schedule PUT after the version has
    // uploaded when the account-wide five-cron limit is already reached. If
    // the protected pre/post schedule comparison is unchanged, the code
    // deployment is still safe; any schedule drift remains a hard failure.
    if (/reached the Workers Free limit of 5 cron triggers/iu.test(output)) return { cronLimitOnly: true };
    throw new Error(`Wrangler 部署命令失败，退出码 ${result.status ?? 'unknown'}。`);
  }
  return { cronLimitOnly: false };
}

function getWranglerPath() {
  return join(cloudflareRoot, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
}

function readWranglerJson(command, args) {
  const output = execFileSync(process.execPath, [getWranglerPath(), command, ...args, '--config', configFile, '--name', workerName, '--json'], {
    cwd: cloudflareRoot,
    encoding: 'utf8',
    env: { ...process.env, WRANGLER_HIDE_BANNER: 'true' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return JSON.parse(output);
}

function readLatestVersionId() {
  const versions = readWranglerJson('versions', ['list']);
  return [...versions]
    .sort((a, b) => Number(b.number ?? 0) - Number(a.number ?? 0))
    .find((version) => typeof version.id === 'string')?.id;
}

function readDeploymentForVersion(versionId) {
  const deployments = readWranglerJson('deployments', ['list']);
  return deployments
    .filter((deployment) => Array.isArray(deployment.versions)
      && deployment.versions.some((version) => version.version_id === versionId))
    .sort((a, b) => String(b.created_on ?? '').localeCompare(String(a.created_on ?? '')))[0];
}

async function readCronSchedules() {
  const body = await cloudflareRequest(`/accounts/${accountId}/workers/scripts/${workerName}/schedules`);
  const result = body?.result;
  const rows = Array.isArray(result) ? result : Array.isArray(result?.schedules) ? result.schedules : [];
  return rows.map((row) => String(row.cron ?? row.schedule ?? '')).filter(Boolean).sort();
}

function writeReport(before, after, dryRun, evidence = {}) {
  const reportPath = process.env.DEPLOYMENT_REPORT_PATH;
  if (!reportPath) return;
  const commit = git('rev-parse', 'HEAD');
  const tree = git('rev-parse', 'HEAD^{tree}');
  const report = {
    schemaVersion: 1,
    environment: 'preview',
    workerName,
    gitCommit: commit,
    gitTreeSha: tree,
    deploymentMode: dryRun ? 'dry-run' : 'deploy',
    keepVars: true,
    preBindings: before,
    postBindings: after,
    workerVersionId: evidence.workerVersionId ?? null,
    deploymentId: evidence.deploymentId ?? null,
    createdAt: new Date().toISOString(),
    missingEvidence: dryRun ? ['workerVersionId', 'deploymentId'] : [],
  };
  mkdirSync(dirname(resolve(reportPath)), { recursive: true });
  writeFileSync(resolve(reportPath), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
}

export async function main() {
  if (process.env.WORKER_NAME && process.env.WORKER_NAME !== workerName) throw new Error(`只允许部署 ${workerName}，拒绝目标 ${process.env.WORKER_NAME}。`);
  if (process.env.CLOUDFLARE_ENV && process.env.CLOUDFLARE_ENV !== 'preview') throw new Error('仅允许 Preview 环境。');

  const previousToken = process.env.CLOUDFLARE_API_TOKEN;
  process.env.CLOUDFLARE_API_TOKEN = deploymentAuthToken();
  try {
    if (process.argv.includes('--verify-auth')) {
      const bindings = await readBindings();
      const bindingErrors = validateRequiredBindings(bindings);
      if (bindingErrors.length) throw new Error(`DPAPI 认证已连接，但目标 Worker 绑定预检失败：${bindingErrors.join('；')}`);
      const schedules = await readCronSchedules();
      console.log(`DPAPI 认证验证通过：目标 ${workerName} 的 Worker 设置、必要绑定和 ${schedules.length} 条 Cron 只读接口均可访问；未执行部署。`);
      return;
    }

    const before = await readBindings();
    const requiredErrors = validateRequiredBindings(before);
    if (requiredErrors.length) {
      if (requiredErrors.some((error) => error.startsWith('CLIENT_READ_TOKEN 类型为'))) {
        throw new Error(`${requiredErrors.join('；')}。请先在 Preview 将 CLIENT_READ_TOKEN 转换为 Workers Secret（secret_text），不要删除或发送其值；转换前禁止线上部署验收。`);
      }
      throw new Error(`部署前必要绑定检查失败：${requiredErrors.join('；')}`);
    }

    console.log(`部署前绑定检查通过：${before.length} 个绑定，仅输出名称和类型。`);
    console.log(`绑定摘要：${bindingReport(before)}`);
    console.log('部署保护：DPAPI Token；Wrangler --keep-vars；已有 Secret 按 Wrangler 规则保留；目标固定为 Preview。');
    const schedulesBefore = await readCronSchedules();
    const previousVersionId = isDryRun() ? undefined : readLatestVersionId();
    const deployResult = runWrangler();
    if (isDryRun()) {
      console.log('dry-run 完成，未上传 Worker。');
      return;
    }

    const workerVersionId = readLatestVersionId();
    if (!workerVersionId || workerVersionId === previousVersionId) {
      throw new Error('Wrangler 未产生新的 Worker Version；本次发布未完成，可能在配置差异提示处选择了取消。');
    }
    const deployment = readDeploymentForVersion(workerVersionId);
    if (!deployment?.id) throw new Error('新 Worker Version 未找到对应 Deployment；本次发布证据不完整，已阻止验收。');
    const after = await readBindings();
    assertPreservedBindings(before, after);
    const postErrors = validateRequiredBindings(after);
    if (postErrors.length) throw new Error(`部署后必要绑定检查失败：${postErrors.join('；')}`);
    const schedulesAfter = await readCronSchedules();
    assertPreservedCronSchedules(schedulesBefore, schedulesAfter);
    if (deployResult.cronLimitOnly) console.warn('注意：版本已上传且现有 Cron 规则保持不变；账户免费计划拒绝了无变化的 Cron 更新，本次按保护规则继续完成绑定与版本验收。');
    console.log(`部署后绑定检查通过：${after.length} 个绑定，已有绑定名称和类型均保持不变。`);
    console.log(`部署证据：Worker Version ${workerVersionId}；Deployment ${deployment.id}。`);
    writeReport(before, after, false, { workerVersionId, deploymentId: deployment.id });
  } finally {
    if (previousToken === undefined) delete process.env.CLOUDFLARE_API_TOKEN;
    else process.env.CLOUDFLARE_API_TOKEN = previousToken;
    deploymentToken = undefined;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : '部署保护脚本失败。');
    process.exitCode = 1;
  });
}
