import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

const root = resolve(process.cwd());
const outputIndex = process.argv.indexOf('--out');
const output = outputIndex >= 0 ? process.argv[outputIndex + 1] : null;

function gitAt(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function resolveCollectorRoot() {
  const candidates = [
    {
      name: 'root/collector',
      checkoutRoot: root,
      sourceRoot: join(root, 'collector'),
      package: join(root, 'package.json'),
    },
    {
      name: 'nested/github-collector',
      checkoutRoot: join(root, 'github-collector'),
      sourceRoot: join(root, 'github-collector', 'collector'),
      package: join(root, 'github-collector', 'package.json'),
    },
  ].filter((candidate) => existsSync(candidate.package) && existsSync(join(candidate.sourceRoot, 'src')));
  const requested = process.env.COLLECTOR_LAYOUT;
  if (requested && !['root', 'nested'].includes(requested)) {
    throw new Error('COLLECTOR_LAYOUT must be root or nested when set');
  }
  const selected = requested
    ? candidates.filter((item) => item.name === (requested === 'root' ? 'root/collector' : 'nested/github-collector'))
    : candidates;
  if (selected.length !== 1) {
    throw new Error('Expected exactly one selected collector checkout; found: ' + selected.map((item) => item.name).join(', ') + '. Set COLLECTOR_LAYOUT=root or COLLECTOR_LAYOUT=nested when both layouts are present.');
  }
  return selected[0];
}

function hashFiles(files, base) {
  const hash = createHash('sha256');
  for (const file of files.sort()) {
    hash.update(relative(base, file).replaceAll('\\', '/'));
    hash.update('\0');
    hash.update(readFileSync(file));
    hash.update('\0');
  }
  return hash.digest('hex');
}

function walk(dir) {
  if (!existsSync(dir)) return [];
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory() && !['.git', 'node_modules', 'dist', '.wrangler'].includes(entry.name)) files.push(...walk(path));
    else if (entry.isFile()) files.push(path);
  }
  return files;
}

function trackedHash(cwd, base) {
  const names = gitAt(cwd, 'ls-files', '-z').split('\0').filter(Boolean);
  const files = names.map((name) => join(cwd, name)).filter((file) => existsSync(file) && statSync(file).isFile());
  return hashFiles(files, base);
}

const collector = resolveCollectorRoot();
const gitCommit = process.env.GITHUB_SHA || gitAt(root, 'rev-parse', 'HEAD');
const gitRef = process.env.GITHUB_REF_NAME || process.env.GITHUB_REF || gitAt(root, 'branch', '--show-current') || 'detached';
const sourceTreeSha256 = trackedHash(root, root);
const collectorCheckoutSha = gitAt(collector.checkoutRoot, 'rev-parse', 'HEAD');
const collectorTreeSha256 = hashFiles(walk(collector.sourceRoot), collector.checkoutRoot);
const missingEvidence = [];
for (const [name, value] of [
  ['artifactSha256', process.env.ARTIFACT_SHA256],
  ['workerVersionId', process.env.CLOUDFLARE_WORKER_VERSION_ID],
  ['deploymentId', process.env.CLOUDFLARE_DEPLOYMENT_ID],
]) {
  if (!value) missingEvidence.push(name);
}

const metadata = {
  schemaVersion: 2,
  gitCommit,
  gitRef,
  sourceTreeSha256,
  collectorRoot: collector.name,
  collectorCheckoutSha,
  collectorTreeSha256,
  artifactSha256: process.env.ARTIFACT_SHA256 || null,
  workerName: process.env.WORKER_NAME || 'lottery-data-center-preview',
  workerVersionId: process.env.CLOUDFLARE_WORKER_VERSION_ID || null,
  deploymentId: process.env.CLOUDFLARE_DEPLOYMENT_ID || null,
  actionsRunId: process.env.GITHUB_RUN_ID || null,
  environment: process.env.DEPLOY_ENVIRONMENT || 'offline',
  missingEvidence,
  createdAt: new Date().toISOString(),
};

const text = JSON.stringify(metadata, null, 2) + '\n';
if (output) {
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, text, 'utf8');
} else {
  process.stdout.write(text);
}
