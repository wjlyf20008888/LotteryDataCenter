import { type Env, sha256Hex } from './domain';
import { hashAdminPassword, hexEncode, isAdminPassword, isAdminPepper, isAdminUsername, matchesPasswordHash } from './admin-password';

export const DEFAULT_SESSION_SECONDS = 8 * 60 * 60;
export const REMEMBERED_SESSION_SECONDS = 30 * 24 * 60 * 60;
const attemptsPerWindow = 8;
const windowSeconds = 15 * 60;
const dummySalt = '0'.repeat(32);
const dummyHash = '0'.repeat(64);

export interface AdminSession {
  adminId: number;
  username: string;
  expiresAt: number;
  tokenHash: string;
}

type LoginResult =
  | { status: 'ok'; cookie: string }
  | { status: 'invalid' | 'limited' | 'unavailable' };

const unixSeconds = (): number => Math.floor(Date.now() / 1_000);

function sessionCookieName(request: Request, env: Env): string | undefined {
  const url = new URL(request.url);
  if (url.protocol === 'https:') return '__Host-ldc_admin';
  if (env.ADMIN_ALLOW_INSECURE_LOCAL === 'true' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    return 'ldc_admin_local';
  }
  return undefined;
}

function cookieHeader(name: string, value: string, maxAge: number): string {
  const secure = name.startsWith('__Host-') ? '; Secure' : '';
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`;
}

export function clearAdminCookie(request: Request, env: Env): string | undefined {
  const name = sessionCookieName(request, env);
  return name ? cookieHeader(name, '', 0) : undefined;
}

export async function getAdminSession(request: Request, env: Env): Promise<AdminSession | null> {
  const name = sessionCookieName(request, env);
  if (!name) return null;
  const cookie = (request.headers.get('cookie') ?? '').split(';').map((value) => value.trim())
    .find((value) => value.startsWith(name + '='));
  const token = cookie?.slice(name.length + 1);
  if (!token || !/^[0-9a-f]{64}$/.test(token)) return null;
  const tokenHash = await sha256Hex(token);
  return env.DB.prepare(`
    SELECT u.id AS adminId, u.username, s.expires_at AS expiresAt, s.token_hash AS tokenHash
    FROM admin_sessions s
    JOIN admin_users u ON u.id = s.admin_id
    WHERE s.token_hash = ? AND s.expires_at > ? AND u.enabled = 1
  `).bind(tokenHash, unixSeconds()).first<AdminSession>();
}

export async function revokeAdminSession(env: Env, session: AdminSession): Promise<void> {
  await env.DB.prepare('DELETE FROM admin_sessions WHERE token_hash = ?').bind(session.tokenHash).run();
}

async function claimLoginAttempt(request: Request, env: Env, now: number): Promise<boolean> {
  const client = request.headers.get('cf-connecting-ip') ?? 'loopback';
  const key = await sha256Hex('admin-login:' + client);
  const [, attempt] = await env.DB.batch<{ attempts: number }>([
    env.DB.prepare(`
      DELETE FROM admin_login_limits
      WHERE client_hash IN (SELECT client_hash FROM admin_login_limits WHERE expires_at <= ? LIMIT 32)
    `).bind(now),
    env.DB.prepare(`
      INSERT INTO admin_login_limits(client_hash, attempts, expires_at) VALUES(?, 1, ?)
      ON CONFLICT(client_hash) DO UPDATE SET
        attempts = CASE WHEN expires_at <= ? THEN 1 ELSE attempts + 1 END,
        expires_at = CASE WHEN expires_at <= ? THEN excluded.expires_at ELSE expires_at END
      WHERE expires_at <= ? OR attempts < ?
      RETURNING attempts
    `).bind(key, now + windowSeconds, now, now, now, attemptsPerWindow),
  ]);
  return attempt.results.length > 0;
}

export async function signInAdmin(request: Request, env: Env, username: string, password: string, remember = false): Promise<LoginResult> {
  const name = sessionCookieName(request, env);
  const pepper = env.ADMIN_PASSWORD_PEPPER;
  if (!name || !isAdminPepper(pepper)) return { status: 'unavailable' };
  const now = unixSeconds();
  if (!await claimLoginAttempt(request, env, now)) return { status: 'limited' };
  if (!isAdminUsername(username) || !isAdminPassword(password)) return { status: 'invalid' };

  const admin = await env.DB.prepare(`
    SELECT id, password_salt AS salt, password_hash AS hash
    FROM admin_users WHERE username = ? AND enabled = 1
  `).bind(username).first<{ id: number; salt: string; hash: string }>();
  const actual = await hashAdminPassword(password, admin?.salt ?? dummySalt, pepper);
  const valid = matchesPasswordHash(actual, admin?.hash ?? dummyHash);
  if (!admin || !valid) return { status: 'invalid' };

  const token = hexEncode(crypto.getRandomValues(new Uint8Array(32)));
  const tokenHash = await sha256Hex(token);
  const sessionSeconds = remember ? REMEMBERED_SESSION_SECONDS : DEFAULT_SESSION_SECONDS;
  await env.DB.batch([
    env.DB.prepare(`
      DELETE FROM admin_sessions
      WHERE token_hash IN (SELECT token_hash FROM admin_sessions WHERE expires_at <= ? LIMIT 32)
    `).bind(now),
    env.DB.prepare('INSERT INTO admin_sessions(token_hash, admin_id, expires_at) VALUES(?, ?, ?)')
      .bind(tokenHash, admin.id, now + sessionSeconds),
  ]);
  return { status: 'ok', cookie: cookieHeader(name, token, sessionSeconds) };
}
