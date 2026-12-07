import { hashAdminPassword, isAdminPassword, isAdminPepper } from '../src/admin-password.ts';

let input = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) input += chunk;

try {
  const payload = JSON.parse(input);
  if (typeof payload.password !== 'string' ||
      typeof payload.pepper !== 'string' ||
      typeof payload.salt !== 'string' ||
      typeof payload.passwordHash !== 'string' ||
      !isAdminPassword(payload.password) ||
      !isAdminPepper(payload.pepper) ||
      !/^[0-9a-f]{32}$/.test(payload.salt) ||
      !/^[0-9a-f]{64}$/.test(payload.passwordHash)) {
    process.stdout.write('NO_MATCH');
    process.exit(1);
  }
  const actual = await hashAdminPassword(payload.password, payload.salt, payload.pepper);
  if (actual !== payload.passwordHash) {
    process.stdout.write('NO_MATCH');
    process.exit(1);
  }
  process.stdout.write('MATCH');
} catch {
  process.stdout.write('NO_MATCH');
  process.exit(1);
}
