import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const configPath = resolve(scriptDir, '..', 'wrangler.admin-preview.toml');
const wranglerEntryPath = resolve(scriptDir, '..', 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const defaultTimeoutMs = 60_000;
const maxOutputBytes = 2 * 1024 * 1024;
const expected = {
  worker: 'lottery-data-center-preview',
  database: 'lottery-data-admin-cpu-preview',
  databaseId: 'd648ac78-5e57-44b8-9e08-d275d9a58104',
  taskKey: 'fixture-e2e-sample-page-v1',
  fixtureId: 'sample-page-v1',
  sourceKey: 'fixture-preview',
  columnKey: 'sample-page-v1',
  baseUrl: 'https://fixture.invalid/',
  listUrl: 'https://fixture.invalid/fixtures/sample-page-v1/sample-page.html',
  archiveDate: '2099-01-01',
};

function sql(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function assertPreviewConfig(text) {
  const checks = [
    [`name = "${expected.worker}"`, 'preview Worker name'],
    [`database_name = "${expected.database}"`, 'preview D1 name'],
    [`database_id = "${expected.databaseId}"`, 'preview D1 id'],
  ];
  for (const [needle, label] of checks) if (!text.includes(needle)) throw new Error(`Preview-only config check failed: ${label}`);
  if (text.includes('name = "lottery-data-center"')) throw new Error('Production Worker reference detected');
  if (text.includes('database_name = "lottery-data"')) throw new Error('Production D1 reference detected');
}

function buildPreflightSql() {
  return `SELECT
    (SELECT COUNT(*) FROM collection_tasks WHERE execution_mode='fixture') AS fixtureTaskCount,
    (SELECT COUNT(*) FROM collection_tasks WHERE task_key=${sql(expected.taskKey)}) AS deterministicTaskCount,
    (SELECT COUNT(*) FROM sources WHERE source_key=${sql(expected.sourceKey)} AND base_url=${sql(expected.baseUrl)} AND is_enabled=1) AS fixtureSourceCount,
    (SELECT COUNT(*) FROM source_columns c JOIN sources s ON s.id=c.source_id
      WHERE s.source_key=${sql(expected.sourceKey)} AND c.column_key=${sql(expected.columnKey)}
        AND c.list_url=${sql(expected.listUrl)} AND c.is_enabled=1) AS fixtureColumnCount;`;
}

function buildSingleTaskSql(now) {
  return `INSERT INTO collection_tasks(
    task_key,task_type,archive_date,source_id,column_id,rules_version,payload_json,status,progress,next_run_at,created_at,updated_at,execution_mode,fixture_id
  )
  SELECT ${sql(expected.taskKey)},'listing',${sql(expected.archiveDate)},s.id,c.id,c.rules_version,
    ${sql(JSON.stringify({ fixtureId: expected.fixtureId, executionMode: 'fixture', sourceUrl: expected.listUrl }))},
    'queued','queued',${sql(now)},${sql(now)},${sql(now)},'fixture',${sql(expected.fixtureId)}
  FROM sources s JOIN source_columns c ON c.source_id=s.id
  WHERE s.source_key=${sql(expected.sourceKey)} AND s.base_url=${sql(expected.baseUrl)} AND s.is_enabled=1
    AND c.column_key=${sql(expected.columnKey)} AND c.list_url=${sql(expected.listUrl)} AND c.is_enabled=1
    AND NOT EXISTS (SELECT 1 FROM collection_tasks WHERE execution_mode='fixture');`;
}

function safeExcerpt(value, maxLength = 800) {
  return String(value)
    .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/g, '[REDACTED KEY]')
    .replace(/((?:token|secret|password|private[_ -]?key)\s*[:=]\s*)\S+/gi, '$1[REDACTED]')
    .slice(-maxLength);
}

function codedError(code, message) {
  const error = new Error(`${code}: ${message}`);
  error.code = code;
  return error;
}

function quoteWindowsCommandArg(value) {
  const text = String(value);
  if (text.length > 0 && !/[\s"&|<>^]/.test(text)) return text;
  return `"${text.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, '$1$1')}"`;
}

export function buildWindowsCommandLine(command, args) {
  return [command, ...args].map(quoteWindowsCommandArg).join(' ');
}

function wranglerArgs(sqlText) {
  return ['d1', 'execute', expected.database, '--remote', '--yes', '--json', '--config', configPath, '--command', sqlText];
}

export function buildWranglerInvocation(sqlText, options = {}) {
  const platform = options.platform ?? process.platform;
  const nodePath = options.nodePath ?? process.execPath;
  const localEntry = options.wranglerEntryPath ?? wranglerEntryPath;
  const args = wranglerArgs(sqlText);
  if (existsSync(localEntry)) {
    return { command: nodePath, args: [localEntry, ...args], shell: false, windowsVerbatimArguments: false, mode: 'node-entry' };
  }
  if (platform === 'win32') {
    const npxCommand = options.npxCommand ?? 'npx.cmd';
    const comSpec = options.comSpec ?? process.env.ComSpec ?? 'cmd.exe';
    const commandLine = buildWindowsCommandLine(npxCommand, ['wrangler', ...args]);
    return {
      command: comSpec,
      args: ['/d', '/c', commandLine.startsWith('"') ? `"${commandLine}"` : commandLine],
      shell: false,
      windowsVerbatimArguments: true,
      mode: 'cmd-wrapper',
    };
  }
  return { command: 'npx', args: ['wrangler', ...args], shell: false, windowsVerbatimArguments: false, mode: 'npx' };
}

export function runProcess(command, args, options = {}) {
  return new Promise((resolvePromise, reject) => {
    const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
    const child = spawn(command, args, {
      cwd: options.cwd ?? resolve(scriptDir, '..'),
      env: options.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
      windowsVerbatimArguments: options.windowsVerbatimArguments ?? false,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      callback(value);
    };
    const append = (current, chunk) => {
      const next = current + chunk.toString('utf8');
      if (Buffer.byteLength(next, 'utf8') > maxOutputBytes) throw codedError('PROCESS_OUTPUT_TOO_LARGE', '子进程输出超过安全上限');
      return next;
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* process may already be gone */ }
      finish(reject, codedError('PROCESS_TIMEOUT', `子进程超过 ${timeoutMs}ms 未结束`));
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      try { stdout = append(stdout, chunk); } catch (error) { try { child.kill(); } catch { /* noop */ } finish(reject, error); }
    });
    child.stderr.on('data', (chunk) => {
      try { stderr = append(stderr, chunk); } catch (error) { try { child.kill(); } catch { /* noop */ } finish(reject, error); }
    });
    child.once('error', (error) => finish(reject, codedError('PROCESS_START_FAILED', safeExcerpt(error.message))));
    child.once('close', (code) => {
      if (settled) return;
      if (code !== 0) {
        finish(reject, codedError('PROCESS_EXIT_NONZERO', `退出码 ${code}: ${safeExcerpt(stderr || stdout)}`));
        return;
      }
      finish(resolvePromise, { code, stdout, stderr });
    });
    child.stdin.setDefaultEncoding('utf8');
    child.stdin.end(options.stdinText ?? '');
  });
}

export function parseWranglerOutput(stdout, stderr = '') {
  const text = String(stdout).trim();
  if (!text) throw codedError('WRANGLER_EMPTY_OUTPUT', `Wrangler 未返回 JSON${safeExcerpt(stderr) ? `: ${safeExcerpt(stderr)}` : ''}`);
  if (/^(wrangler\b|usage\b|options?:)/i.test(text)) throw codedError('WRANGLER_HELP_OUTPUT', 'Wrangler 返回帮助信息而不是 D1 JSON 结果');
  try {
    return JSON.parse(text);
  } catch {
    throw codedError('WRANGLER_INVALID_JSON', `Wrangler 输出不是有效 JSON: ${safeExcerpt(text)}${stderr ? `; stderr: ${safeExcerpt(stderr)}` : ''}`);
  }
}

async function runWrangler(sqlText) {
  const invocation = buildWranglerInvocation(sqlText);
  const result = await runProcess(invocation.command, invocation.args, {
    cwd: resolve(scriptDir, '..'),
    windowsVerbatimArguments: invocation.windowsVerbatimArguments,
  });
  return parseWranglerOutput(result.stdout, result.stderr);
}

export function assertReadOnlyResult(result) {
  const parts = Array.isArray(result) ? result : [result];
  for (const part of parts) {
    const meta = part?.meta ?? {};
    if (meta.changed_db === true || Number(meta.changes ?? 0) !== 0 || Number(meta.rows_written ?? 0) !== 0) {
      throw codedError('READ_ONLY_VIOLATION', '预检查询报告了数据库变化，已停止');
    }
  }
}

export function parseApplyArgs(argv) {
  const apply = argv.includes('--apply');
  if (apply && !argv.includes('--confirm-preview-only')) throw codedError('CONFIRMATION_REQUIRED', '应用任务种子必须同时提供 --confirm-preview-only');
  return apply;
}

function rows(result) {
  const resultSet = result?.[0]?.results ?? result?.results ?? [];
  return Array.isArray(resultSet) ? resultSet : [];
}

export { assertPreviewConfig, buildPreflightSql, buildSingleTaskSql, expected };

export async function main(argv = process.argv.slice(2)) {
  const config = await readFile(configPath, 'utf8');
  assertPreviewConfig(config);
  const apply = parseApplyArgs(argv);
  const preflightResult = await runWrangler(buildPreflightSql());
  if (!apply) assertReadOnlyResult(preflightResult);
  const preflight = rows(preflightResult)[0] ?? {};
  const fixtureTaskCount = Number(preflight.fixtureTaskCount ?? -1);
  const deterministicTaskCount = Number(preflight.deterministicTaskCount ?? -1);
  const sourceCount = Number(preflight.fixtureSourceCount ?? -1);
  const columnCount = Number(preflight.fixtureColumnCount ?? -1);
  if ([fixtureTaskCount, deterministicTaskCount, sourceCount, columnCount].some((value) => value < 0)) throw new Error('Preview Fixture preflight returned an invalid result');
  if (fixtureTaskCount > 1 || deterministicTaskCount > 1) throw new Error('Preview Fixture task state is not singular; refusing to continue');
  if (fixtureTaskCount === 1) {
    if (deterministicTaskCount !== 1) throw new Error('An unexpected Fixture task already exists; refusing to continue');
    console.log('PREVIEW_FIXTURE_TASK=EXISTS');
    return;
  }
  if (sourceCount !== 1 || columnCount !== 1) throw new Error('Dedicated preview Fixture source/column is not registered');
  if (!apply) {
    console.log('PREVIEW_FIXTURE_TASK=READY');
    return;
  }
  const writeResult = await runWrangler(buildSingleTaskSql(new Date().toISOString()));
  const changes = Number(writeResult?.[0]?.meta?.changes ?? writeResult?.meta?.changes ?? -1);
  if (changes !== 1) throw new Error('Preview Fixture task seed did not insert exactly one row');
  console.log('PREVIEW_FIXTURE_TASK=CREATED');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
