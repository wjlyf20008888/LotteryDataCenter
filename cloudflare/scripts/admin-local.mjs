import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import {
  hashAdminPassword, isAdminPassword, isAdminPepper, isAdminUsername, normalizeAdminUsername,
} from '../src/admin-password.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const wrangler = resolve(root, 'node_modules/wrangler/bin/wrangler.js');
const config = 'wrangler.admin-local.toml';
const [command, inputUsername, stateName = 'admin-local', portText = '8795'] = process.argv.slice(2);
if (stateName !== 'admin-local' && !/^admin-http-[a-f0-9]{16,32}$/.test(stateName)) {
  throw new Error('Invalid local state name.');
}
const state = '.wrangler/' + stateName;
const envFile = state + '/admin.env';

function runWrangler(args, options = {}) {
  return spawnSync(process.execPath, [wrangler, ...args, '--config', config], {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
    ...options,
  });
}

function assertSuccess(result, message) {
  if (result.error || result.status !== 0) throw new Error(message);
}

function prepare() {
  mkdirSync(resolve(root, state), { recursive: true });
  try {
    writeFileSync(resolve(root, envFile),
      'ADMIN_PASSWORD_PEPPER=' + randomBytes(32).toString('hex') + '\n' +
      'ADMIN_TOKEN=' + randomBytes(32).toString('hex') + '\n',
      { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  assertSuccess(runWrangler(['d1', 'migrations', 'apply', 'DB', '--local', '--persist-to', state]), 'Local D1 migration failed.');
}

async function initialize() {
  const username = normalizeAdminUsername(inputUsername ?? '');
  if (!isAdminUsername(username)) throw new Error('账号需为 3–64 位字母、数字、点、下划线或连字符，首位为字母或数字。');
  if (process.stdin.isTTY) throw new Error('请使用 Initialize-LocalAdmin.ps1 以隐藏方式输入密码。');
  process.stdin.setEncoding('utf8');
  let password = '';
  for await (const chunk of process.stdin) {
    password += chunk;
    if (password.length > 258) throw new Error('密码输入过长。');
  }
  password = password.replace(/\r?\n$/, '');
  if (!isAdminPassword(password)) throw new Error('密码至少 15 个字符，UTF-8 长度最多 256 字节。');
  prepare();
  const env = readFileSync(resolve(root, envFile), 'utf8');
  const pepper = /^ADMIN_PASSWORD_PEPPER=([a-f0-9]{64})$/m.exec(env)?.[1];
  if (!isAdminPepper(pepper)) throw new Error('Invalid local password pepper.');
  const salt = randomBytes(16).toString('hex');
  const hash = await hashAdminPassword(password, salt, pepper);
  const sql = "INSERT INTO admin_users(username,password_salt,password_hash,created_at) VALUES ('" +
    username + "','" + salt + "','" + hash + "',strftime('%Y-%m-%dT%H:%M:%fZ','now'))";
  const result = runWrangler(['d1', 'execute', 'DB', '--local', '--persist-to', state, '--command', sql],
    { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
  if (result.status !== 0 && /UNIQUE constraint failed/i.test(result.stderr)) throw new Error('该本地账号已存在，原密码保留。');
  assertSuccess(result, '本地管理员初始化失败。请检查本地迁移和账号状态。');
  process.stdout.write('本地管理员已创建：' + username + '\n');
}

switch (command) {
  case 'prepare': prepare(); break;
  case 'init': await initialize(); break;
  case 'dev': {
    const port = Number(portText);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid local HTTP port.');
    prepare();
    const result = runWrangler([
      'dev', '--local', '--ip', '127.0.0.1', '--port', String(port), '--persist-to', state, '--env-file', envFile,
      '--var', `ADMIN_ALLOWED_ORIGINS:http://127.0.0.1:${port},http://localhost:${port}`,
    ]);
    process.exitCode = result.status ?? 1;
    break;
  }
  default: throw new Error('Expected prepare, init or dev.');
}
