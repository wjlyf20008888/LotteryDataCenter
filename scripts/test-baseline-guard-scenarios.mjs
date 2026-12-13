import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const sourceRoot = resolve(process.cwd());
const candidateRoot = sourceRoot;
const verifyName = 'verify-baseline.mjs';
const requiredFiles = [
  'AGENTS.md',
  'docs/REQUIREMENTS.md',
  'docs/BUG_HISTORY.md',
  'docs/DECISIONS.md',
  'docs/baseline/MIGRATION_MANIFEST.json',
  'scripts/verify-baseline.mjs',
  'scripts/create-build-metadata.mjs',
  'scripts/test-baseline-guard-scenarios.mjs',
  'tests/baseline-invariants.test.mjs',
  '.github/workflows/baseline-guard.yml',
];

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function copyBaselineFile(target, relativePath) {
  const source = join(sourceRoot, relativePath);
  const destination = join(target, relativePath);
  mkdirSync(join(destination, '..'), { recursive: true });
  cpSync(source, destination);
}

function createFixture() {
  const target = mkdtempSync(join(tmpdir(), 'lottery-baseline-guard-'));
  for (const relativePath of requiredFiles) copyBaselineFile(target, relativePath);
  mkdirSync(join(target, 'cloudflare/src'), { recursive: true });
  for (const file of ['collection-schedule.ts', 'collection-tasks.ts', 'collection-admin.ts', 'collection-control.ts']) {
    writeFileSync(join(target, 'cloudflare/src', file), 'export const baselineFixture = true;\n');
  }
  mkdirSync(join(target, 'collector/src'), { recursive: true });
  mkdirSync(join(target, 'collector/tests'), { recursive: true });
  writeFileSync(join(target, 'package.json'), '{"private":true}\n');
  writeFileSync(join(target, 'collector/src/current-issue.ts'), 'export const currentIssueFixture = true;\n');
  writeFileSync(join(target, 'collector/tests/collector.test.ts'), [
    'test("Auto mode discovers current candidates and resumes at a safety boundary", () => {});',
    'test("resumes at the next pagination page without losing or duplicating articles", () => {});',
  ].join('\n'));
  mkdirSync(join(target, 'cloudflare/tests'), { recursive: true });
  writeFileSync(join(target, 'cloudflare/tests/collection-management.test.ts'), 'const no_update = true; const duplicate = true;\n');
  writeFileSync(join(target, 'cloudflare/tests/github-dispatch.test.ts'), 'const startupTimeout = true; const unknownDispatchOutcome = true;\n');
  writeFileSync(join(target, 'cloudflare/src/collector-api.ts'), 'const taskStatus = status === "completed"; const runnerStatus = true; const timed_out = true;\n');
  writeFileSync(join(target, '.github/workflows/collector-production.yml'), [
    'name: existing production deployment',
    'on:',
    '  push:',
    '    branches: [main]',
    'jobs:',
    '  deploy:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - run: wrangler deploy',
  ].join('\n'));
  mkdirSync(join(target, 'cloudflare/migrations'), { recursive: true });
  const migrationSource = join(candidateRoot, 'cloudflare/migrations');
  for (const file of ['0001_init.sql', '0013_auto_collection_modes.sql', '0013_dispatch_status_tracking.sql']) {
    cpSync(join(migrationSource, file), join(target, 'cloudflare/migrations', file));
  }
  git(target, 'init', '-b', 'main');
  git(target, 'config', 'user.email', 'baseline-test@example.invalid');
  git(target, 'config', 'user.name', 'Baseline Test');
  git(target, 'config', 'core.autocrlf', 'false');
  git(target, 'add', '.');
  git(target, 'commit', '-m', 'isolated baseline fixture');
  git(target, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  return target;
}

function runGuard(target, mode = 'development') {
  const result = spawnSync(process.execPath, [join(target, 'scripts', verifyName), `--mode=${mode}`], {
    cwd: target,
    encoding: 'utf8',
    env: { ...process.env, BASELINE_GUARD_MODE: mode },
  });
  return { status: result.status, output: `${result.stdout}\n${result.stderr}` };
}

function scenario(name, mutate, expectedStatus) {
  const target = createFixture();
  try {
    mutate(target);
    const result = runGuard(target);
    assert.equal(result.status, expectedStatus, `${name} expected ${expectedStatus}, got ${result.status}\n${result.output}`);
    return { name, status: result.status, passed: true };
  } finally {
    rmSync(target, { recursive: true, force: true });
  }
}

const results = [];
results.push(scenario('clean baseline passes', () => {}, 0));
results.push(scenario('ordinary business file is allowed in development mode', (target) => {
  writeFileSync(join(target, 'business-change.ts'), 'export const businessChange = true;\n');
}, 0));
results.push(scenario('applied migration modification is blocked', (target) => {
  writeFileSync(join(target, 'cloudflare/migrations/0001_init.sql'), '-- modified applied migration\n');
}, 1));
results.push(scenario('new duplicate migration prefix is blocked', (target) => {
  writeFileSync(join(target, 'cloudflare/migrations/0013_new_feature.sql'), '-- unrecorded duplicate\n');
}, 1));
results.push(scenario('real-format test key is detected', (target) => {
  const begin = ['-----BEGIN', ' RSA', ' PRIVATE KEY-----'].join('');
  const end = ['-----END', ' RSA', ' PRIVATE KEY-----'].join('');
  writeFileSync(join(target, 'cloudflare/src/fake-secret.ts'), `const key = "${begin}\\nMIIEFAKEKEYMIIEFAKEKEYMIIEFAKEKEY\\n${end}";\n`);
}, 1));
results.push(scenario('dangerous workflow change is blocked', (target) => {
  writeFileSync(join(target, '.github/workflows/deploy.yml'), [
    'name: deploy',
    'on:',
    '  workflow_dispatch:',
    'permissions:',
    '  contents: write',
    'jobs:',
    '  deploy:',
    '    runs-on: ubuntu-latest',
    '    environment: production',
    '    steps:',
    '      - run: wrangler deploy',
    '        env:',
    '          TOKEN: ${{ secrets.DEPLOY_TOKEN }}',
  ].join('\n'));
}, 1));
results.push(scenario('required baseline deletion is blocked', (target) => {
  unlinkSync(join(target, 'AGENTS.md'));
}, 1));

console.log(JSON.stringify({ scenarioCount: results.length, passed: results.every((result) => result.passed), results }, null, 2));
