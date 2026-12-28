import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const args = process.argv.slice(2);
if (args.length !== 2 || args[0] !== '--backup-dir' || !isAbsolute(args[1])) {
  console.error('Usage: node scripts/organizer-362-benchmark.mjs --backup-dir <absolute incident backup directory>');
  process.exitCode = 2;
} else {
  const backup = resolve(args[1]);
  const runner = resolve(root, 'cloudflare/node_modules/vitest/vitest.mjs');
  if (![runner, resolve(backup, 'preview-d1.sql'), resolve(backup, 'p0-payloads/manifest.json')].every(existsSync)) {
    console.error('Missing local Vitest or incident backup / payload manifest.');
    process.exitCode = 2;
  } else {
    const child = spawnSync(process.execPath, [runner, 'run', 'cloudflare/isolated/organizer-362-performance.test.ts',
      '--disableConsoleIntercept', '--maxWorkers=1'], {
      cwd: root, stdio: 'inherit', env: { ...process.env, ORGANIZER_362_BACKUP_DIR: backup, WRANGLER_SEND_METRICS: 'false' },
    });
    if (child.error) console.error(child.error.message);
    process.exitCode = child.status ?? 1;
  }
}
