import { readdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const testsDir = join(root, 'tests');
const requested = (process.env.CI_TEST_FILES ?? '').split(',').map((name) => name.trim()).filter(Boolean);
const available = (await readdir(testsDir))
  .filter((name) => /\.test\.(?:ts|mjs)$/.test(name))
  .sort();
const requestedNames = requested.map((name) => name.replace(/^tests\//u, ''));
const missingRequested = requestedNames.filter((name) => !available.includes(name));
if (missingRequested.length > 0) {
  console.error(`Requested Cloudflare test file(s) do not exist: ${missingRequested.join(', ')}`);
  process.exit(2);
}
const testFiles = available.filter((name) => requested.length === 0 || requestedNames.includes(name));

if (testFiles.length === 0) {
  console.error('No Cloudflare test files were found.');
  process.exit(2);
}

const vitest = join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'vitest.cmd' : 'vitest');
let failed = 0;

for (const file of testFiles) {
  console.log(`\n===== isolated Cloudflare test: ${file} =====`);
  const result = spawnSync(vitest, ['run', '--no-file-parallelism', join('tests', file)], {
    cwd: root,
    env: process.env,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (result.error) {
    console.error(result.error);
    failed += 1;
  } else if (result.status !== 0) {
    failed += 1;
  }
}

console.log(`\n===== isolated Cloudflare test summary: files=${testFiles.length}, failed=${failed} =====`);
process.exit(failed === 0 ? 0 : 1);
