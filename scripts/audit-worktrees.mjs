import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

// Read-only local diagnostic. This is deliberately not imported by the CI merge gate:
// a developer's sibling Worktrees are local state, not part of a GitHub checkout.
const root = resolve(process.cwd());
const errors = [];

function git(cwd, ...args) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch (error) {
    const stderr = error?.stderr ? String(error.stderr).trim() : '';
    errors.push(`git ${args.join(' ')} failed in ${cwd}${stderr ? `: ${stderr}` : ''}`);
    return null;
  }
}

function worktreePaths(raw) {
  return [...new Set(raw.split(/\r?\n/).filter((line) => line.startsWith('worktree ')).map((line) => resolve(line.slice('worktree '.length))))];
}

function migrations(cwd) {
  const directory = join(cwd, 'cloudflare', 'migrations');
  if (!existsSync(directory)) return { files: [], duplicatePrefixes: [] };
  const files = readdirSync(directory).filter((name) => name.endsWith('.sql')).sort();
  const byPrefix = new Map();
  for (const name of files) {
    const prefix = name.match(/^(\d+)_/)?.[1] ?? 'NO_PREFIX';
    const names = byPrefix.get(prefix) ?? [];
    names.push(name);
    byPrefix.set(prefix, names);
  }
  return {
    files,
    duplicatePrefixes: [...byPrefix.entries()]
      .filter(([, names]) => names.length > 1)
      .map(([prefix, names]) => ({ prefix, names })),
  };
}

function layout(cwd) {
  const rootLayout = existsSync(join(cwd, 'package.json')) && existsSync(join(cwd, 'collector', 'src'));
  const nested = join(cwd, 'github-collector');
  const nestedLayout = existsSync(join(nested, 'package.json')) && existsSync(join(nested, 'collector', 'src'));
  return { rootCollector: rootLayout, nestedCollector: nestedLayout, ambiguous: rootLayout && nestedLayout };
}

const originMain = git(root, 'rev-parse', '--verify', 'origin/main^{commit}');
const listed = git(root, 'worktree', 'list', '--porcelain');
const paths = listed ? worktreePaths(listed) : [root];
const worktrees = paths.map((path) => {
  const head = git(path, 'rev-parse', 'HEAD');
  const branch = git(path, 'branch', '--show-current') || 'detached';
  const status = git(path, 'status', '--short', '--untracked-files=all') || '';
  return {
    path,
    head,
    branch,
    clean: status.length === 0,
    changedFileCount: status ? status.split(/\r?\n/).filter(Boolean).length : 0,
    layout: layout(path),
    migrations: migrations(path),
  };
});

const prefixOwners = new Map();
for (const worktree of worktrees) {
  for (const duplicate of worktree.migrations.duplicatePrefixes) {
    const owners = prefixOwners.get(duplicate.prefix) ?? [];
    owners.push({ path: worktree.path, names: duplicate.names });
    prefixOwners.set(duplicate.prefix, owners);
  }
  for (const file of worktree.migrations.files) {
    const prefix = file.match(/^(\d+)_/)?.[1];
    if (!prefix) continue;
    const owners = prefixOwners.get(prefix) ?? [];
    if (!owners.some((item) => item.path === worktree.path && item.names?.includes(file))) owners.push({ path: worktree.path, names: [file] });
    prefixOwners.set(prefix, owners);
  }
}
const migrationConflicts = [...prefixOwners.entries()]
  .map(([prefix, owners]) => ({ prefix, owners, names: [...new Set(owners.flatMap((owner) => owner.names))] }))
  .filter((item) => item.names.length > 1);

const nestedCollector = join(root, 'github-collector');
const nestedCollectorEvidence = existsSync(join(nestedCollector, '.git')) ? {
  path: nestedCollector,
  head: git(nestedCollector, 'rev-parse', 'HEAD'),
  branch: git(nestedCollector, 'branch', '--show-current') || 'detached',
  clean: !(git(nestedCollector, 'status', '--short', '--untracked-files=all') || ''),
  status: git(nestedCollector, 'status', '--short', '--untracked-files=all') || '',
} : null;

const recommendedCandidates = worktrees.filter((item) => item.clean && item.head && originMain && item.head === originMain);
const result = {
  generatedAt: new Date().toISOString(),
  repositoryRoot: root,
  originMain,
  worktrees,
  nestedCollector: nestedCollectorEvidence,
  migrationConflicts,
  recommendedCandidates: recommendedCandidates.map(({ path, branch, head }) => ({ path, branch, head })),
  conclusion: recommendedCandidates.length === 1
    ? 'One clean Worktree matches origin/main; it is a candidate reference, not an automatic selection.'
    : recommendedCandidates.length > 1
      ? 'Multiple clean Worktrees match origin/main; do not guess a unique development baseline.'
      : 'No clean Worktree matching origin/main was found.',
  errors,
};

console.log(JSON.stringify(result, null, 2));
if (errors.length || migrationConflicts.length || recommendedCandidates.length !== 1) process.exitCode = 1;
