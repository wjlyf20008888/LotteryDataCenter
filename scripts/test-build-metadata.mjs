import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const temp = mkdtempSync(join(tmpdir(), 'lottery-data-center-build-metadata-'));
const artifact = join(temp, 'artifact.bin');
const output = join(temp, 'metadata.json');
const artifactBytes = Buffer.from('traceability-test-artifact\n', 'utf8');

try {
  writeFileSync(artifact, artifactBytes);
  execFileSync(process.execPath, ['scripts/create-build-metadata.mjs', '--artifact', artifact, '--out', output], {
    cwd: root,
    stdio: 'pipe',
  });
  const metadata = JSON.parse(readFileSync(output, 'utf8'));
  const expectedCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const expectedTree = execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: root, encoding: 'utf8' }).trim();
  const expectedArtifact = createHash('sha256').update(artifactBytes).digest('hex');
  assert.equal(metadata.schemaVersion, 3);
  assert.equal(metadata.gitCommit, expectedCommit);
  assert.equal(metadata.gitTreeSha, expectedTree);
  assert.equal(typeof metadata.collectorGitTreeSha, 'string');
  assert.equal(metadata.artifactSha256, expectedArtifact);
  assert.equal(metadata.artifactPath, relative(root, artifact).replaceAll('\\', '/'));
  assert.match(metadata.buildAt, /^\d{4}-\d{2}-\d{2}T/);
} finally {
  rmSync(temp, { recursive: true, force: true });
}

console.log('build metadata traceability test passed');
