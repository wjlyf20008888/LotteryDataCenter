import type { Env } from './domain';
import { hexEncode, isAdminPepper, matchesPasswordHash } from './admin-password';

const loginChallengeSeconds = 15 * 60;
const encoder = new TextEncoder();
const hexToken = /^[0-9a-f]{64}$/;

export function trustedAdminOrigin(request: Request, env: Env): string | undefined {
  const url = new URL(request.url);
  const host = request.headers.get('host');
  if (host !== null && host.toLowerCase() !== url.host) return undefined;
  if (!env.ADMIN_ALLOWED_ORIGINS?.split(',').some((allowed) => allowed.trim() === url.origin)) return undefined;
  if (url.protocol === 'https:') return url.origin;
  if (url.protocol === 'http:' && env.ADMIN_ALLOW_INSECURE_LOCAL === 'true' &&
      ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return url.origin;
  return undefined;
}

export function hasTrustedRequestSource(request: Request, expectedOrigin: string): boolean {
  const origin = request.headers.get('origin');
  // Only use Referer when the Origin header is absent. A present null or wrong Origin must fail.
  if (origin !== null) return origin === expectedOrigin;
  const referer = request.headers.get('referer');
  if (!referer) return false;
  try {
    const url = new URL(referer);
    return !url.username && !url.password && url.origin === expectedOrigin;
  } catch {
    return false;
  }
}

function loginCookieName(origin: string): string {
  return origin.startsWith('https:') ? '__Host-ldc_login_csrf' : 'ldc_login_csrf_local';
}

function loginNonce(request: Request, origin: string, now: number): string | undefined {
  const prefix = loginCookieName(origin) + '=';
  const cookie = (request.headers.get('cookie') ?? '').split(';').map((entry) => entry.trim())
    .find((entry) => entry.startsWith(prefix))?.slice(prefix.length);
  const match = /^([0-9a-f]{64})\.(\d{1,12})$/.exec(cookie ?? '');
  if (!match) return undefined;
  const expires = Number(match[2]);
  return expires > now && expires <= now + loginChallengeSeconds ? cookie : undefined;
}

async function sign(pepper: string, scope: 'login' | 'session', origin: string, binding: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(pepper), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signed = await crypto.subtle.sign('HMAC', key, encoder.encode(JSON.stringify(['ldc-admin-csrf-v1', scope, origin, binding])));
  return hexEncode(new Uint8Array(signed));
}

export async function issueLoginCsrf(request: Request, env: Env, origin: string): Promise<{ token: string; cookie?: string } | null> {
  if (!isAdminPepper(env.ADMIN_PASSWORD_PEPPER)) return null;
  const now = Math.floor(Date.now() / 1000);
  const existing = loginNonce(request, origin, now);
  const nonce = existing ?? (hexEncode(crypto.getRandomValues(new Uint8Array(32))) + '.' + (now + loginChallengeSeconds));
  const token = await sign(env.ADMIN_PASSWORD_PEPPER, 'login', origin, nonce);
  if (existing) return { token };
  const secure = origin.startsWith('https:') ? '; Secure' : '';
  return {
    token,
    cookie: `${loginCookieName(origin)}=${nonce}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${loginChallengeSeconds}${secure}`,
  };
}

export async function verifyLoginCsrf(request: Request, env: Env, origin: string, token: string): Promise<boolean> {
  if (!hexToken.test(token) || !isAdminPepper(env.ADMIN_PASSWORD_PEPPER)) return false;
  const nonce = loginNonce(request, origin, Math.floor(Date.now() / 1000));
  if (!nonce) return false;
  const expected = await sign(env.ADMIN_PASSWORD_PEPPER, 'login', origin, nonce);
  return matchesPasswordHash(token, expected);
}

export async function sessionCsrfToken(env: Env, origin: string, sessionHash: string): Promise<string | null> {
  return isAdminPepper(env.ADMIN_PASSWORD_PEPPER) ? sign(env.ADMIN_PASSWORD_PEPPER, 'session', origin, sessionHash) : null;
}

export async function verifySessionCsrf(env: Env, origin: string, sessionHash: string, token: string): Promise<boolean> {
  if (!hexToken.test(token)) return false;
  const expected = await sessionCsrfToken(env, origin, sessionHash);
  return expected !== null && matchesPasswordHash(token, expected);
}
