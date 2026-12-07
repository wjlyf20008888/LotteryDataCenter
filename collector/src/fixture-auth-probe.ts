import { createHmac } from 'node:crypto';

export const PREVIEW_CONTROL_PLANE_ORIGIN = 'https://lottery-data-center-preview.liming12345688.workers.dev';
export const FIXTURE_AUTH_CHALLENGE_PATH = '/api/collector/fixture/auth/challenge';
export const FIXTURE_AUTH_VERIFY_PATH = '/api/collector/fixture/auth/verify';

function signature(token: string, nonce: string, timestamp: number): string {
  return createHmac('sha256', token).update(`ldc-fixture-auth-v1\n${nonce}\n${timestamp}`, 'utf8').digest('base64url');
}

export interface FixtureAuthProbeResult {
  authenticated: true;
  expiresAt: number;
}

export async function verifyPreviewFixtureToken(
  baseUrl: string,
  token: string,
  fetchImpl: typeof fetch = fetch,
  now = Date.now(),
): Promise<FixtureAuthProbeResult> {
  const origin = new URL(baseUrl).origin;
  if (origin !== PREVIEW_CONTROL_PLANE_ORIGIN) throw new Error('Fixture auth probe requires the approved preview origin');
  if (!token) throw new Error('Fixture auth probe token is required');
  const challengeResponse = await fetchImpl(new URL(FIXTURE_AUTH_CHALLENGE_PATH, `${origin}/`), { headers: { accept: 'application/json' } });
  if (!challengeResponse.ok) throw new Error(`Fixture auth challenge failed with HTTP ${challengeResponse.status}`);
  const challenge = await challengeResponse.json() as { nonce?: unknown; expiresAt?: unknown };
  if (typeof challenge.nonce !== 'string' || typeof challenge.expiresAt !== 'number') throw new Error('Fixture auth challenge response is invalid');
  const body = { nonce: challenge.nonce, timestamp: now, signature: signature(token, challenge.nonce, now) };
  const verifyResponse = await fetchImpl(new URL(FIXTURE_AUTH_VERIFY_PATH, `${origin}/`), {
    method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  if (!verifyResponse.ok) throw new Error(`Fixture auth verification failed with HTTP ${verifyResponse.status}`);
  const result = await verifyResponse.json() as { authenticated?: unknown; expiresAt?: unknown };
  if (result.authenticated !== true || typeof result.expiresAt !== 'number') throw new Error('Fixture auth verification response is invalid');
  return { authenticated: true, expiresAt: result.expiresAt };
}
