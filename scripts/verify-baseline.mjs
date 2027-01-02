import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const root = resolve(process.cwd());
const errors = [];
const warnings = [];
const errorSet = new Set();
const warningSet = new Set();
const modeArgument = process.argv.find((argument) => argument.startsWith('--mode='));
const mode = modeArgument ? modeArgument.slice('--mode='.length) : (process.env.BASELINE_GUARD_MODE || 'ci-merge');
const modes = new Set(['freeze', 'development', 'ci-merge']);

if (!modes.has(mode)) {
  console.error('Unknown baseline guard mode: ' + mode + '. Use freeze, development, or ci-merge.');
  process.exitCode = 2;
}

const freezeMode = mode === 'freeze';
const ciMode = mode === 'ci-merge';

function addError(message) {
  if (!errorSet.has(message)) {
    errorSet.add(message);
    errors.push(message);
  }
}

function addWarning(message) {
  if (!warningSet.has(message)) {
    warningSet.add(message);
    warnings.push(message);
  }
}

function runGitAt(cwd, ...args) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch (error) {
    const stderr = error?.stderr ? redactSensitiveText(String(error.stderr).trim()) : '';
    throw new Error('git ' + args.join(' ') + ' failed in ' + cwd + (stderr ? ': ' + stderr : ''));
  }
}

function redactSensitiveText(value) {
  return String(value)
    .replace(/Bearer\s+\S+/giu, 'Bearer [REDACTED]')
    .replace(/https?:\/\/[^\s/@]+:[^\s/@]+@/giu, 'https://[REDACTED]@')
    .replace(/-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/gu, '[REDACTED KEY]')
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}\b/gu, '[REDACTED TOKEN]')
    .replace(/((?:token|secret|password|private[_ -]?key)\s*[:=]\s*)([^\s,;]+)/giu, '$1[REDACTED]');
}

function runGit(...args) {
  return runGitAt(root, ...args);
}

function normalizePath(value) {
  return value.replaceAll('\\', '/');
}

function existsFile(path) {
  return existsSync(path) && statSync(path).isFile();
}

function parseNameStatus(raw, source) {
  const result = [];
  for (const line of raw.split(/\r?\n/).filter(Boolean)) {
    const parts = line.split('\t');
    const status = parts[0] ?? '';
    const paths = parts.slice(1).filter(Boolean);
    for (const path of paths) result.push({ path: normalizePath(path), status, source });
  }
  return result;
}

function parsePorcelain(raw) {
  const result = [];
  for (const line of raw.split(/\r?\n/).filter(Boolean)) {
    const status = line.slice(0, 2);
    const payload = line.slice(2).trimStart();
    if (status === '??') {
      result.push({ path: normalizePath(payload), status: '??', source: 'working-tree-untracked' });
      continue;
    }
    if (status === '!!') continue;
    for (const path of payload.split(' -> ').filter(Boolean)) {
      result.push({ path: normalizePath(path), status, source: 'working-tree' });
    }
  }
  return result;
}

function readText(path) {
  return readFileSync(path, 'utf8');
}

function listFiles(dir) {
  if (!existsSync(dir)) return [];
  const output = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) output.push(...listFiles(path));
    else if (entry.isFile()) output.push(path);
  }
  return output;
}

function migrationFiles(worktree) {
  const directory = join(worktree, 'cloudflare', 'migrations');
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
    .map((entry) => entry.name)
    .sort();
}

function migrationPrefix(name) {
  return name.match(/^(\d+)_/)?.[1] ?? null;
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

// Git may materialize text migrations as CRLF on Windows when core.autocrlf
// is enabled, while the origin blob is LF.  Keep the raw working-tree hash
// for evidence, but use Git-normalized UTF-8 text for immutable comparison.
// This prevents line-ending-only changes from being reported as SQL edits.
function normalizedMigrationBytes(bytes) {
  if (bytes.includes(0)) return bytes;
  return Buffer.from(bytes.toString('utf8').replaceAll('\r\n', '\n'), 'utf8');
}

function gitBlobSha(worktree, relativePath, bytes) {
  return execFileSync('git', ['hash-object', '--path=' + relativePath, '--stdin'], {
    cwd: worktree,
    input: bytes,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}

function migrationIdentity(entry) {
  return entry.name + '\u0000' + entry.sha256;
}

function migrationSnapshot(worktree) {
  return migrationFiles(worktree).map((name) => {
    const path = join(worktree, 'cloudflare', 'migrations', name);
    const rawBytes = readFileSync(path);
    const bytes = normalizedMigrationBytes(rawBytes);
    return { name, prefix: migrationPrefix(name), sha256: sha256(bytes), rawSha256: sha256(rawBytes), gitBlobSha: gitBlobSha(worktree, 'cloudflare/migrations/' + name, rawBytes) };
  });
}

function readMigrationManifest() {
  const path = join(root, 'docs', 'baseline', 'MIGRATION_MANIFEST.json');
  if (!existsFile(path)) return { entries: [], approvedDeletions: [] };
  try {
    const manifest = JSON.parse(readText(path));
    if (!Array.isArray(manifest.entries)) throw new Error('entries must be an array');
    return {
      entries: manifest.entries.filter((entry) => entry && typeof entry.name === 'string' && typeof entry.sha256 === 'string'),
      approvedDeletions: Array.isArray(manifest.approvedDeletions) ? manifest.approvedDeletions : [],
    };
  } catch (error) {
    addError('Migration manifest is invalid: ' + error.message);
    return { entries: [], approvedDeletions: [] };
  }
}

function checkMigrationDirectory(worktree, label, knownIdentities) {
  const entries = migrationSnapshot(worktree);
  const byPrefix = new Map();
  for (const entry of entries) {
    if (!entry.prefix) {
      addError(label + ' migration has no numeric prefix: ' + entry.name);
      continue;
    }
    const group = byPrefix.get(entry.prefix) ?? [];
    group.push(entry);
    byPrefix.set(entry.prefix, group);
  }
  for (const [prefix, group] of byPrefix) {
    if (group.length < 2) continue;
    const names = group.map((entry) => entry.name).join(', ');
    if (group.every((entry) => knownIdentities.has(migrationIdentity(entry)))) {
      addWarning(label + ' retains known historical duplicate migration prefix ' + prefix + ': ' + names + ' (identity is full filename plus SHA-256)');
    } else {
      addError(label + ' introduces an unrecorded duplicate migration prefix ' + prefix + ': ' + names);
    }
  }
  return { label, entries, byPrefix };
}

const migrationManifest = readMigrationManifest();
const knownMigrationIdentities = new Set(migrationManifest.entries.map(migrationIdentity));

for (const file of [
  'AGENTS.md',
  'docs/REQUIREMENTS.md',
  'docs/BUG_HISTORY.md',
  'docs/DECISIONS.md',
  'scripts/verify-baseline.mjs',
  'scripts/create-build-metadata.mjs',
  'scripts/test-baseline-guard-scenarios.mjs',
  'tests/baseline-invariants.test.mjs',
  '.github/workflows/baseline-guard.yml',
  'docs/baseline/MIGRATION_MANIFEST.json',
]) {
  if (!existsFile(join(root, file))) addError('Required baseline file is missing: ' + file);
}

let originMain;
let head;
let branch;
try {
  const top = resolve(runGit('rev-parse', '--show-toplevel'));
  if (top !== root) addError('Current directory is not the repository root: ' + top);
  originMain = runGit('rev-parse', '--verify', 'origin/main^{commit}');
  head = runGit('rev-parse', 'HEAD');
  branch = runGit('branch', '--show-current') || 'detached';
} catch (error) {
  addError(error.message);
}

if (branch === 'main' && originMain && head && head !== originMain) {
  const message = 'Local main is not at origin/main: HEAD=' + head + ', origin/main=' + originMain;
  if (freezeMode || ciMode) addError(message);
  else addWarning(message + ' (development mode permits a working branch but keeps security checks active)');
}

const changed = [];
if (originMain && head) {
  try {
    changed.push(...parseNameStatus(runGit('diff', '--name-status', '--no-renames', originMain + '...HEAD'), 'committed-range'));
  } catch (error) {
    const message = 'Unable to compute committed diff against origin/main: ' + error.message;
    if (freezeMode || ciMode) addError(message);
    else addWarning(message + ' (development mode will inspect the direct two-point diff)');
    try {
      changed.push(...parseNameStatus(runGit('diff', '--name-status', '--no-renames', originMain, head), 'committed-range-no-merge-base'));
    } catch (fallbackError) {
      addError('Unable to compute direct committed diff against origin/main: ' + fallbackError.message);
    }
  }
}
try {
  changed.push(...parseNameStatus(runGit('diff', '--name-status', '--no-renames'), 'working-tree-unstaged'));
  changed.push(...parseNameStatus(runGit('diff', '--cached', '--name-status', '--no-renames'), 'working-tree-staged'));
  changed.push(...parsePorcelain(runGit('status', '--porcelain=v1', '--untracked-files=all')));
} catch (error) {
  addError('Unable to inspect Git changes: ' + error.message);
}

const changeMap = new Map();
for (const item of changed) {
  const existing = changeMap.get(item.path);
  if (!existing) changeMap.set(item.path, item);
  else if (existing.status !== item.status) existing.status = existing.status + '+' + item.status;
}

const allowedBaselinePath = [
  /^AGENTS\.md$/,
  /^docs\/(?:REQUIREMENTS|BUG_HISTORY|DECISIONS)\.md$/,
  /^docs\/baseline\/[^/]+$/,
  /^docs\/audit\/[^/]+\.md$/,
  /^scripts\/(?:verify-baseline|create-build-metadata|audit-worktrees|test-baseline-guard-scenarios)\.mjs$/,
  /^tests\/baseline-invariants\.test\.mjs$/,
  /^\.github\/workflows\/baseline-guard\.yml$/,
];

for (const [path, item] of changeMap) {
  const isBaselinePath = allowedBaselinePath.some((pattern) => pattern.test(path));
  if (freezeMode && !isBaselinePath) {
    addError('Changed path is outside the Phase 1 freeze allowlist: ' + path + ' [' + item.source + ']');
  } else if (!freezeMode && !isBaselinePath) {
    addWarning('Development change outside the Phase 1 freeze allowlist: ' + path + ' [' + item.source + ']');
  }
  if (item.status.startsWith('D') && isBaselinePath) addError('Baseline files may not be deleted without an explicit migration review: ' + path);
  if (freezeMode && /^cloudflare\/migrations\//.test(path)) addError('Migration change is not allowed in freeze mode: ' + path);
  if (freezeMode && /^cloudflare\/wrangler[^/]*\.toml$/i.test(path)) addError('Wrangler deployment configuration is not allowed in freeze mode: ' + path);
}

const nestedCollector = join(root, 'github-collector');
if (existsSync(join(nestedCollector, '.git'))) {
  try {
    const nestedStatus = runGitAt(nestedCollector, 'status', '--porcelain=v1', '--untracked-files=all');
    if (nestedStatus) addWarning('Nested Collector checkout is independently dirty; CI does not inspect sibling Worktrees. Run scripts/audit-worktrees.mjs for the local multi-Worktree report.');
  } catch (error) {
    addError('Unable to inspect nested collector checkout: ' + error.message);
  }
}

const collectorLayouts = [
  { name: 'root/collector', checkoutRoot: root, sourceRoot: join(root, 'collector'), package: join(root, 'package.json') },
  { name: 'nested/github-collector', checkoutRoot: nestedCollector, sourceRoot: join(nestedCollector, 'collector'), package: join(nestedCollector, 'package.json') },
].filter((candidate) => existsFile(candidate.package) && existsSync(join(candidate.sourceRoot, 'src')));
const requestedCollectorLayout = process.env.COLLECTOR_LAYOUT;
const selectedCollectorLayouts = requestedCollectorLayout
  ? collectorLayouts.filter((item) => item.name === (requestedCollectorLayout === 'root' ? 'root/collector' : requestedCollectorLayout === 'nested' ? 'nested/github-collector' : 'invalid'))
  : collectorLayouts;
if (requestedCollectorLayout && !['root', 'nested'].includes(requestedCollectorLayout)) {
  addError('COLLECTOR_LAYOUT must be root or nested when set');
}
if (selectedCollectorLayouts.length !== 1) {
  addError('Collector layout is ambiguous or missing; expected exactly one selected package-backed layout, found: ' + (selectedCollectorLayouts.map((item) => item.name).join(', ') || 'none') + (collectorLayouts.length > 1 && !requestedCollectorLayout ? '. Set COLLECTOR_LAYOUT=root or COLLECTOR_LAYOUT=nested when both layouts are present.' : ''));
}

const textScanPaths = [...changeMap.keys()]
  .map((path) => join(root, path))
  .filter((path) => existsFile(path));
const placeholder = /^(?:test|fake|dummy|fixture|placeholder|redacted|replace[_-]?me|example|local-only)(?:[-_].*)?$/i;
const secretPatterns = [
  /-----BEGIN(?: [A-Z]+)? PRIVATE KEY-----/,
  /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}\b/,
  /(?:AWS_SECRET_ACCESS_KEY|CF_API_TOKEN|CLOUDFLARE_API_TOKEN|GITHUB_APP_PRIVATE_KEY|COLLECTOR_INGEST_TOKEN|COLLECTOR_INGEST_SECRET)\s*[:=]\s*['"\u0060]([^'"\u0060\r\n]{8,})['"\u0060]/i,
  /(?:api[_-]?key|access[_-]?token|refresh[_-]?token|private[_-]?key|client[_-]?secret|password|secret)\s*[:=]\s*(['"\u0060])([^'"\u0060\r\n]{16,})\1/i,
];
function containsSensitiveMaterial(text) {
  for (const pattern of secretPatterns) {
    const match = text.match(pattern);
    if (!match) continue;
    const candidate = match[2] || match[1] || '';
    if (!candidate || !placeholder.test(candidate)) return true;
  }
  return false;
}
for (const path of textScanPaths) {
  const bytes = readFileSync(path);
  if (bytes.includes(0)) {
    addError('Changed binary file requires explicit review and is not accepted by the baseline guard: ' + relative(root, path));
    continue;
  }
  const text = bytes.toString('utf8');
  if (containsSensitiveMaterial(text)) {
    addError('Possible secret material in changed file: ' + relative(root, path));
  }
}

function originMigrationSnapshot(ref) {
  const names = runGit('ls-tree', '-r', '--name-only', ref, '--', 'cloudflare/migrations')
    .split(/\r?\n/).filter(Boolean).map((path) => path.split('/').at(-1));
  return names.map((name) => {
    const bytes = execFileSync('git', ['show', ref + ':cloudflare/migrations/' + name], { cwd: root, encoding: null, stdio: ['ignore', 'pipe', 'pipe'] });
    const blobBytes = Buffer.from(bytes);
    return { name, prefix: migrationPrefix(name), sha256: sha256(blobBytes), rawSha256: sha256(blobBytes), gitBlobSha: runGit('rev-parse', ref + ':cloudflare/migrations/' + name) };
  });
}

function approvedDeletion(approvedDeletions, entry) {
  return approvedDeletions.some((item) => item && item.name === entry.name && item.sha256 === entry.sha256);
}

let originMigrations = [];
if (originMain) {
  try {
    originMigrations = originMigrationSnapshot(originMain);
    for (const entry of originMigrations) knownMigrationIdentities.add(migrationIdentity(entry));
  } catch (error) {
    addError('Unable to build immutable migration inventory from origin/main: ' + error.message);
  }
}

const currentMigrationSnapshot = checkMigrationDirectory(root, 'current checkout', knownMigrationIdentities);
if (originMigrations.length) {
  const originByName = new Map(originMigrations.map((entry) => [entry.name, entry]));
  const currentByName = new Map(currentMigrationSnapshot.entries.map((entry) => [entry.name, entry]));
  const originPrefixes = new Set(originMigrations.map((entry) => entry.prefix).filter(Boolean));
  for (const entry of currentMigrationSnapshot.entries) {
    const originEntry = originByName.get(entry.name);
    if (originEntry) {
      if (originEntry.gitBlobSha !== entry.gitBlobSha) addError('Applied migration content differs from origin/main and must not be edited in place: ' + entry.name + ' (Git-normalized blob differs; SHA-256 evidence is retained separately)');
      continue;
    }
    if (knownMigrationIdentities.has(migrationIdentity(entry))) {
      addWarning('Migration is a known historical identity not present in origin/main: ' + entry.name);
    } else if (entry.prefix && originPrefixes.has(entry.prefix)) {
      addError('New migration reuses an existing migration prefix ' + entry.prefix + ': ' + entry.name + ' (known duplicate history is not permission to add another)');
    } else {
      addWarning('New migration requires normal schema review: ' + entry.name + ' (' + entry.sha256 + ')');
    }
  }
  for (const entry of originMigrations) {
    if (currentByName.has(entry.name)) continue;
    if (approvedDeletion(migrationManifest.approvedDeletions, entry)) addWarning('Approved migration deletion: ' + entry.name);
    else addError('Migration deletion is not approved: ' + entry.name + ' [' + entry.sha256 + ']');
  }
}

function currentFileDiffersFromOrigin(path, item) {
  if (!originMain) return true;
  if (item.source.startsWith('working-tree')) return true;
  const currentPath = join(root, path);
  try {
    const currentBytes = readFileSync(currentPath);
    const originBytes = execFileSync('git', ['show', originMain + ':' + path], { cwd: root, encoding: null, stdio: ['ignore', 'pipe', 'pipe'] });
    return !Buffer.from(originBytes).equals(currentBytes);
  } catch {
    return true;
  }
}

// Exact Preview-only workflows after review: existing article/comment
// triggers remain unchanged; the bounded derivative-only tasks use the
// approved collector environment and read-only repository permissions.
// No workflow path or digest wildcard; any subsequent byte change requires review.
const reviewedPreviewWorkflows = new Map([
  ['.github/workflows/collector-comments-preview.yml','572ce3d95428b31520b037d240c8d398e20d09f906047a023daec09bd05a6835'],
  ['.github/workflows/collector-preview.yml','c611c5519387d40c86b8c2ff1dce5077c1d9954dad53aca8ce9612652edf0305'],
  ['.github/workflows/image-variants-preview.yml','18be264894f07229f0b16d7eb645b5f2ad6561cb9cda1c80104cfed828a06c91'],
]);

for (const [path, item] of changeMap) {
  if (!/^\.github\/workflows\/(?!baseline-guard\.yml$)/i.test(path)) continue;
  if (!currentFileDiffersFromOrigin(path, item)) continue;
  const workflowPath = join(root, path);
  if (!existsFile(workflowPath)) {
    addError('Changed workflow was deleted and requires explicit review: ' + path);
    continue;
  }
  const text = readText(workflowPath).split(/\r?\n/).filter((line) => !/^\s*#/.test(line)).join('\n');
  const findings = [];
  if (/wrangler\s+(deploy|versions\s+deploy)|cloudflare.*deploy/i.test(text)) findings.push('deployment command');
  if (/\bsecrets\./i.test(text)) findings.push('Secrets reference');
  if (/permissions[\s\S]{0,500}\b(?:write|id-token)\s*:/i.test(text)) findings.push('write deployment permission');
  if (/\b(?:workflow_dispatch|repository_dispatch|schedule)\s*:/i.test(text)) findings.push('dispatch or schedule trigger');
  if (/\bproduction\b/i.test(text) && /\bdeploy\b/i.test(text)) findings.push('Production deployment');
  const reviewed = reviewedPreviewWorkflows.has(path) &&
    createHash('sha256').update(readFileSync(workflowPath, 'utf8').replace(/\r\n/g, '\n')).digest('hex') === reviewedPreviewWorkflows.get(path) &&
    findings.every((finding) => finding === 'Secrets reference' || finding === 'dispatch or schedule trigger');
  if (findings.length && !reviewed) addError('Changed workflow requires strict review: ' + path + ' (' + findings.join(', ') + ')');
}

for (const warning of warnings) console.warn('Baseline guard warning: ' + warning);
if (errors.length) {
  console.error('Baseline guard failed:');
  for (const error of errors) console.error('- ' + error);
  process.exitCode = 1;
} else {
  console.log('Baseline guard passed in ' + mode + ' mode: origin/main verified, current-checkout changes checked, ' + currentMigrationSnapshot.entries.length + ' migrations checked, and no secret/deployment violations found.');
}
