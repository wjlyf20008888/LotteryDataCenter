import { errorResponse, jsonResponse, type Env } from './domain';

export const FIXTURE_AUTH_CHALLENGE_PATH = '/api/collector/fixture/auth/challenge';
export const FIXTURE_AUTH_VERIFY_PATH = '/api/collector/fixture/auth/verify';

const protocolVersion = 'ldc-fixture-auth-v1';
const challengeTtlMs = 60_000;
const clockSkewMs = 30_000;
const rateWindowMs = 60_000;
const maxAttemptsPerWindow = 5;

interface RateWindow { startedAt: number; count: number }

export interface FixtureAuthProbeState {
  issued: Map<string, number>;
  used: Map<string, number>;
  attempts: Map<string, RateWindow>;
}

export function createFixtureAuthProbeState(): FixtureAuthProbeState {
  return { issued: new Map(), used: new Map(), attempts: new Map() };
}

const defaultState = createFixtureAuthProbeState();

function base64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
}

function decodeBase64Url(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]{43}$/u.test(value)) return null;
  try {
    const padding = '='.repeat((4 - (value.length % 4)) % 4);
    const binary = atob(value.replaceAll('-', '+').replaceAll('_', '/') + padding);
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
  } catch {
    return null;
  }
}

function constantTimeEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) difference |= left[index] ^ right[index];
  return difference === 0;
}

function clientKey(request: Request): string {
  return request.headers.get('CF-Connecting-IP')?.slice(0, 128) || 'unknown';
}

function prune(state: FixtureAuthProbeState, now: number): void {
  for (const [nonce, expiresAt] of state.issued) if (expiresAt <= now) state.issued.delete(nonce);
  for (const [nonce, expiresAt] of state.used) if (expiresAt <= now) state.used.delete(nonce);
  for (const [key, window] of state.attempts) if (window.startedAt + rateWindowMs <= now) state.attempts.delete(key);
}

function consumeRateLimit(state: FixtureAuthProbeState, request: Request, now: number): boolean {
  const key = clientKey(request);
  const current = state.attempts.get(key);
  if (!current || current.startedAt + rateWindowMs <= now) {
    state.attempts.set(key, { startedAt: now, count: 1 });
    return true;
  }
  if (current.count >= maxAttemptsPerWindow) return false;
  current.count += 1;
  return true;
}

async function sign(token: string, nonce: string, timestamp: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(token), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const message = `${protocolVersion}\n${nonce}\n${timestamp}`;
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message)));
}

async function readBody(request: Request): Promise<Record<string, unknown> | null> {
  const length = Number(request.headers.get('content-length') ?? '0');
  if (length > 4096) return null;
  try {
    const value: unknown = JSON.parse(await request.text());
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function disabled(env: Env): boolean {
  return env.WORKER_ENVIRONMENT !== 'preview' || env.FIXTURE_AUTH_PROBE_ENABLED !== 'true';
}

export async function handleFixtureAuthProbe(
  request: Request,
  env: Env,
  url: URL,
  state: FixtureAuthProbeState = defaultState,
  now = Date.now(),
): Promise<Response> {
  if (disabled(env)) return errorResponse('fixture auth probe is disabled', 404);
  prune(state, now);
  if (!consumeRateLimit(state, request, now)) return errorResponse('fixture auth probe rate limited', 429);

  if (url.pathname === FIXTURE_AUTH_CHALLENGE_PATH && request.method === 'GET') {
    if (!env.COLLECTOR_FIXTURE_TOKEN) return errorResponse('fixture auth probe is not configured', 503);
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    const nonce = base64Url(bytes);
    const expiresAt = now + challengeTtlMs;
    state.issued.set(nonce, expiresAt);
    return jsonResponse({ ok: true, nonce, issuedAt: now, expiresAt });
  }

  if (url.pathname === FIXTURE_AUTH_VERIFY_PATH && request.method === 'POST') {
    if (!env.COLLECTOR_FIXTURE_TOKEN) return errorResponse('fixture auth probe is not configured', 503);
    const body = await readBody(request);
    const nonce = typeof body?.nonce === 'string' ? body.nonce : '';
    const timestamp = typeof body?.timestamp === 'number' ? body.timestamp : NaN;
    const signature = typeof body?.signature === 'string' ? body.signature : '';
    const expiry = state.issued.get(nonce);
    if (!expiry || expiry <= now || state.used.has(nonce)) return errorResponse('fixture auth challenge is expired or already used', 401);
    if (!Number.isSafeInteger(timestamp) || Math.abs(now - timestamp) > clockSkewMs) return errorResponse('fixture auth timestamp is outside the allowed window', 401);
    const supplied = decodeBase64Url(signature);
    if (!supplied) return errorResponse('fixture auth signature is invalid', 401);
    const expected = await sign(env.COLLECTOR_FIXTURE_TOKEN, nonce, timestamp);
    if (!constantTimeEqual(supplied, expected)) return errorResponse('fixture auth signature is invalid', 401);
    state.issued.delete(nonce);
    state.used.set(nonce, expiry);
    return jsonResponse({ ok: true, authenticated: true, expiresAt: expiry });
  }

  return errorResponse('fixture auth probe endpoint not found', 404);
}

export async function createFixtureAuthSignature(token: string, nonce: string, timestamp: number): Promise<string> {
  return base64Url(await sign(token, nonce, timestamp));
}
