import { appendFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const [base, head] = process.argv.slice(2);
const output = process.env.GITHUB_OUTPUT;
const full = (reason) => {
  console.log(`CI test scope: full (${reason})`);
  if (output) appendFileSync(output, 'scope=full\nfiles=\n');
};
if (!base || !head || /^0+$/.test(base) || /^0+$/.test(head)) { full('missing or zero base/head'); process.exit(0); }
let changed;
try {
  changed = execFileSync('git', ['diff', '--name-status', '--find-renames', base, head], { encoding: 'utf8' })
    .split(/\r?\n/u).map((line) => line.trim()).filter(Boolean).map((line) => {
      const [status, ...paths] = line.split(/\s+/u);
      return { status, path: paths.at(-1) };
    });
} catch { full('unable to inspect exact tree diff'); process.exit(0); }
const selected = new Set();
let safe = true;
for (const entry of changed) {
  if (entry.status !== 'A' && entry.status !== 'M') { safe = false; break; }
  if (/^cloudflare\/tests\/[\w.-]+\.test\.ts$/u.test(entry.path)) { selected.add(entry.path.replace(/^cloudflare\//u, '')); continue; }
  if (/^(?:README(?:\.[^/]*)?|docs\/|\.github\/dependabot\.yml$)/u.test(entry.path)) continue;
  if (entry.status === 'M' && entry.path === 'cloudflare/src/admin-labels.ts') {
    const available = execFileSync('git', ['ls-files', 'cloudflare/tests'], { encoding: 'utf8' })
      .split(/\r?\n/u).filter(name => /^cloudflare\/tests\/(?:admin-[\w.-]+|article-admin|batch2d-collector-fixes)\.test\.ts$/u.test(name));
    if (!available.includes('cloudflare/tests/admin-labels.test.ts')) { safe = false; break; }
    for (const name of available) selected.add(name.replace(/^cloudflare\//u, ''));
    continue;
  }
  safe = false; break;
}
if (!safe || selected.size === 0) { full(!safe ? 'unmapped or cross-module change' : 'no trusted test mapping'); process.exit(0); }
const files = [...selected].sort();
console.log(`CI test scope: targeted (${files.join(', ')})`);
if (output) appendFileSync(output, `scope=targeted\nfiles=${files.join(',')}\n`);
