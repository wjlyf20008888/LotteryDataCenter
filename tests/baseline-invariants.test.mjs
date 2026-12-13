import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import test from 'node:test';

const root = resolve(process.cwd());
const resolveInput = (file) => isAbsolute(file) ? file : join(root, file);
const read = (file) => {
  const path = resolveInput(file);
  assert.ok(existsSync(path), 'Required baseline test input is missing: ' + file);
  return readFileSync(path, 'utf8');
};
const assertFile = (file) => assert.ok(existsSync(resolveInput(file)), 'Required file is missing: ' + file);
const assertSource = (file, pattern, label) => assert.match(read(file), pattern, label);

function findCollectorRoot() {
  const candidates = [
    { name: 'root/collector', checkoutRoot: root, sourceRoot: join(root, 'collector'), package: join(root, 'package.json') },
    { name: 'nested/github-collector', checkoutRoot: join(root, 'github-collector'), sourceRoot: join(root, 'github-collector', 'collector'), package: join(root, 'github-collector', 'package.json') },
  ].filter((candidate) => existsSync(candidate.package) && existsSync(join(candidate.sourceRoot, 'src')));
  assert.ok(candidates.length > 0, 'At least one collector checkout must be present');
  assert.ok(!existsSync(join(root, 'collector', 'collector', 'src')), 'Invalid collector/collector/src layout must never be selected');
  const requested = process.env.COLLECTOR_LAYOUT;
  if (requested === 'root') return candidates.find((item) => item.name === 'root/collector') ?? assert.fail('Requested root collector layout is missing');
  if (requested === 'nested') return candidates.find((item) => item.name === 'nested/github-collector') ?? assert.fail('Requested nested collector layout is missing');
  return candidates.find((item) => item.name === 'root/collector') ?? candidates[0];
}

test('baseline sources exist in the selected layout; missing files fail closed', () => {
  assertFile('cloudflare/src/collection-schedule.ts');
  assertFile('cloudflare/src/collection-tasks.ts');
  assertFile('cloudflare/src/collection-admin.ts');
  assertFile('cloudflare/src/collection-control.ts');
  const collector = findCollectorRoot();
  assert.ok(existsSync(join(collector.sourceRoot, 'src/current-issue.ts')), 'Collector source path must be <checkout>/collector/src, never collector/collector/src');
});

test('collector layout resolution keeps checkout root and source root separate', () => {
  const metadata = read('scripts/create-build-metadata.mjs');
  const workflow = read('.github/workflows/baseline-guard.yml');
  assert.match(metadata, /sourceRoot: join\(root, 'collector'\)/);
  assert.match(metadata, /sourceRoot: join\(root, 'github-collector', 'collector'\)/);
  assert.doesNotMatch(metadata, /join\(candidate\.path, 'collector', 'src'\)/);
  assert.match(workflow, /-d collector\/src/);
  assert.match(workflow, /-d github-collector\/collector\/src/);
});

test('automatic scheduling keeps explicit window and safety-limit behavior', () => {
  assertSource('cloudflare/src/collection-schedule.ts', /dynamic:/, 'dynamic schedule key is required');
  assertSource('cloudflare/src/collection-schedule.ts', /rulesVersion/, 'rules version is part of the schedule key');
  for (const field of ['maxPages', 'maxRequests', 'maxImages', 'maxArticles']) {
    assertSource('cloudflare/src/collection-schedule.ts', new RegExp(field), field + ' must be propagated');
  }
});

test('collector behavior tests are present for Auto discovery, safety resume, and issue filtering', () => {
  const collector = findCollectorRoot();
  const collectorTests = read(join(collector.sourceRoot, 'tests/collector.test.ts'));
  assert.match(collectorTests, /Auto mode discovers current candidates and resumes at a safety boundary/);
  assert.match(collectorTests, /resumes at the next pagination page without losing or duplicating articles/);
  const issueTests = read(join(collector.sourceRoot, 'tests/current-issue.test.ts'));
  assert.match(issueTests, /issue-mismatch/);
  assert.match(issueTests, /unknown-content-issue/);
});

test('control-plane source preserves no_update and existing tests cover duplicate and dispatch timeout boundaries', () => {
  const management = read('cloudflare/tests/collection-management.test.ts');
  assert.match(management, /duplicate/);
  const publication = read('cloudflare/src/collection-publication.ts');
  assert.match(publication, /const noUpdate = !isNewArticle && !isUpdatedArticle/);
  assert.match(publication, /'no_update'/);
  const noUpdateBehaviorTests = [
    'cloudflare/tests/collection-management.test.ts',
    'cloudflare/tests/collection-publication.test.ts',
  ].filter((file) => existsSync(resolveInput(file)) && /no_update/.test(read(file)));
  if (noUpdateBehaviorTests.length === 0) {
    const gaps = read('docs/baseline/BATCH1_REMEDIATION.md');
    assert.match(gaps, /no_update[\s\S]*测试缺口/);
  }
  const dispatch = read('cloudflare/tests/github-dispatch.test.ts');
  assert.match(dispatch, /startup[- ]timeout/);
  assert.match(dispatch, /unknown dispatch outcome/);
});

test('task result and dispatch state remain independently represented', () => {
  const api = read('cloudflare/src/collector-api.ts');
  assert.match(api, /taskStatus = status === 'completed'/);
  assert.match(api, /runnerStatus/);
  assert.match(api, /timed_out/);
});

test('migration history uses filename plus SHA-256 identity and preserves known duplicate prefixes', () => {
  const manifest = JSON.parse(read('docs/baseline/MIGRATION_MANIFEST.json'));
  const duplicateEntries = manifest.entries.filter((entry) => entry.prefix === '0013');
  assert.equal(duplicateEntries.length, 2, 'known 0013 history must retain both full filenames');
  assert.notEqual(duplicateEntries[0].name, duplicateEntries[1].name);
  assert.match(duplicateEntries[0].sha256, /^[a-f0-9]{64}$/);
  assert.match(duplicateEntries[1].sha256, /^[a-f0-9]{64}$/);
  const guard = read('scripts/verify-baseline.mjs');
  assert.match(guard, /migrationIdentity/);
  assert.doesNotMatch(guard, /new Map\(originMigrationNames\.map\(\(name\) => \[migrationPrefix\(name\)/);
});

