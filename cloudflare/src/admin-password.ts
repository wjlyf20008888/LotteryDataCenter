const encoder = new TextEncoder();
const usernamePattern = /^[a-z0-9][a-z0-9_.-]{2,63}$/;
const passwordWorkFactor = 100_000;

export function normalizeAdminUsername(username: string): string {
  return username.trim().toLowerCase();
}

export function isAdminUsername(username: string): boolean {
  return usernamePattern.test(username);
}

export function isAdminPassword(password: string): boolean {
  return [...password].length >= 15 && encoder.encode(password).byteLength <= 256;
}

export function isAdminPepper(value: string | undefined): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

export function hexEncode(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function hexDecode(hex: string): Uint8Array<ArrayBuffer> {
  if (hex.length % 2 || !/^[0-9a-f]+$/.test(hex)) throw new Error('Invalid credential encoding');
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

export async function hashAdminPassword(password: string, salt: string, pepper: string): Promise<string> {
  if (!isAdminPepper(pepper)) throw new Error('Admin password pepper is not configured');
  // Use a separate Worker secret and stay within the hosted Web Crypto PBKDF2 limit.
  const pepperKey = await crypto.subtle.importKey('raw', hexDecode(pepper), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const passwordKey = await crypto.subtle.sign('HMAC', pepperKey, encoder.encode(password));
  const key = await crypto.subtle.importKey('raw', passwordKey, 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({
    name: 'PBKDF2', salt: hexDecode(salt), iterations: passwordWorkFactor, hash: 'SHA-256',
  }, key, 256);
  return hexEncode(new Uint8Array(bits));
}

export function matchesPasswordHash(actual: string, expected: string): boolean {
  if (actual.length !== 64 || expected.length !== 64) return false;
  let diff = 0;
  for (let i = 0; i < 64; i++) diff |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}
