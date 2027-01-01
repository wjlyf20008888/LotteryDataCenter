import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const script = join(process.cwd(), 'scripts', 'ci-test-scope.mjs');
function git(cwd, ...args) { return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); }
function runScope(cwd, base, head) {
  const output = join(cwd, 'github-output.txt');
  writeFileSync(output, '');
  execFileSync(process.execPath, [script, base, head], { cwd, env: { ...process.env, GITHUB_OUTPUT: output }, encoding: 'utf8' });
  return readFileSync(output, 'utf8');
}

test('scope classifier is conservative for trusted test-only, source, delete, and invalid trees', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'ldc-ci-scope-'));
  git(cwd, 'init', '-q');
  git(cwd, 'config', 'user.email', 'ci@example.invalid');
  git(cwd, 'config', 'user.name', 'CI test');
  mkdirSync(join(cwd, 'cloudflare', 'tests'), { recursive: true });
  mkdirSync(join(cwd, 'cloudflare', 'src'), { recursive: true });
  writeFileSync(join(cwd, 'cloudflare/tests/example.test.ts'), 'test');
  git(cwd, 'add', '.'); git(cwd, 'commit', '-qm', 'base');
  const base = git(cwd, 'rev-parse', 'HEAD');
  writeFileSync(join(cwd, 'cloudflare/tests/example.test.ts'), 'test2');
  git(cwd, 'commit', '-qam', 'test change');
  const testHead = git(cwd, 'rev-parse', 'HEAD');
  assert.match(runScope(cwd, base, testHead), /scope=targeted/);
  writeFileSync(join(cwd, 'cloudflare/src/collector-api.ts'), 'core');
  git(cwd, 'add', '.'); git(cwd, 'commit', '-qm', 'core change');
  const coreHead = git(cwd, 'rev-parse', 'HEAD');
  assert.match(runScope(cwd, testHead, coreHead), /scope=full/);
  git(cwd, 'rm', '-q', 'cloudflare/tests/example.test.ts'); git(cwd, 'commit', '-qm', 'delete test');
  const deleteHead = git(cwd, 'rev-parse', 'HEAD');
  assert.match(runScope(cwd, coreHead, deleteHead), /scope=full/);
  assert.match(runScope(cwd, '0'.repeat(40), deleteHead), /scope=full/);
});

test('presentation label scope targets existing admin tests, while a mixed core deletion or rename is full', () => {
  const cwd=mkdtempSync(join(tmpdir(),'ldc-ci-label-scope-'));
  git(cwd,'init','-q');git(cwd,'config','user.email','ci@example.invalid');git(cwd,'config','user.name','CI test');
  mkdirSync(join(cwd,'cloudflare','src'),{recursive:true});mkdirSync(join(cwd,'cloudflare','tests'),{recursive:true});
  writeFileSync(join(cwd,'cloudflare/src/admin-labels.ts'),'display');
  writeFileSync(join(cwd,'cloudflare/src/collector-api.ts'),'core');
  writeFileSync(join(cwd,'cloudflare/tests/admin-labels.test.ts'),'test');
  git(cwd,'add','.');git(cwd,'commit','-qm','base');const base=git(cwd,'rev-parse','HEAD');
  writeFileSync(join(cwd,'cloudflare/src/admin-labels.ts'),'new display');git(cwd,'commit','-qam','label change');const head=git(cwd,'rev-parse','HEAD');
  assert.match(runScope(cwd,base,head),/scope=targeted\nfiles=tests\/admin-labels\.test\.ts/);
  git(cwd,'rm','-q','cloudflare/src/collector-api.ts');writeFileSync(join(cwd,'cloudflare/src/admin-labels.ts'),'new display again');git(cwd,'commit','-qam','mixed deletion');const deleted=git(cwd,'rev-parse','HEAD');
  assert.match(runScope(cwd,head,deleted),/scope=full/);
  git(cwd,'mv','cloudflare/tests/admin-labels.test.ts','cloudflare/tests/renamed.test.ts');git(cwd,'commit','-qm','rename');assert.match(runScope(cwd,deleted,git(cwd,'rev-parse','HEAD')),/scope=full/);
});
