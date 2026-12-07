import { randomBytes } from 'node:crypto';
import { hashAdminPassword, isAdminPassword } from '../src/admin-password.ts';

if (process.argv[2] !== 'generate') {
  process.stderr.write('Invalid recovery tool mode.\n');
  process.exit(2);
}

let input = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) input += chunk;
const password = input.replace(/\r?\n$/, '');

try {
  if (!isAdminPassword(password)) throw new Error('invalid password');
  const pepper = randomBytes(32).toString('hex');
  const salt = randomBytes(16).toString('hex');
  const passwordHash = await hashAdminPassword(password, salt, pepper);
  const material = { pepper, salt, passwordHash };
  // The caller captures this in memory and stores it only in a DPAPI-protected bundle.
  // Do not add logging here: these fields are sensitive recovery material.
  process.stdout.write(JSON.stringify(material));
} catch {
  process.stderr.write('Recovery material generation failed.\n');
  process.exit(1);
}
