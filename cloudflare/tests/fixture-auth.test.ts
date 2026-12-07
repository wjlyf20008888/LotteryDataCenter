import { describe, expect, it } from 'vitest';
import { createFixtureAuthProbeState, createFixtureAuthSignature, FIXTURE_AUTH_CHALLENGE_PATH, FIXTURE_AUTH_VERIFY_PATH, handleFixtureAuthProbe } from '../src/fixture-auth';
import type { Env } from '../src/domain';

const token = 'fixture-auth-test-token';

function testEnv(overrides: Partial<Env> = {}): Env {
  const env = { WORKER_ENVIRONMENT: 'preview', FIXTURE_AUTH_PROBE_ENABLED: 'true', COLLECTOR_FIXTURE_TOKEN: token, ...overrides } as Env;
  Object.defineProperty(env, 'DB', { get: () => { throw new Error('DB must not be accessed by the auth probe'); } });
  Object.defineProperty(env, 'IMAGES_BUCKET', { get: () => { throw new Error('R2 must not be accessed by the auth probe'); } });
  return env;
}

async function challenge(state: ReturnType<typeof createFixtureAuthProbeState>, now = 1_000_000) {
  const response = await handleFixtureAuthProbe(new Request(`https://preview.test${FIXTURE_AUTH_CHALLENGE_PATH}`, { headers: { 'CF-Connecting-IP': 'test-client' } }), testEnv(), new URL(`https://preview.test${FIXTURE_AUTH_CHALLENGE_PATH}`), state, now);
  expect(response.status).toBe(200);
  return await response.json() as { nonce: string; expiresAt: number };
}

async function verify(state: ReturnType<typeof createFixtureAuthProbeState>, nonce: string, timestamp: number, signature: string, now = timestamp) {
  return handleFixtureAuthProbe(new Request(`https://preview.test${FIXTURE_AUTH_VERIFY_PATH}`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'CF-Connecting-IP': 'test-client' },
    body: JSON.stringify({ nonce, timestamp, signature }),
  }), testEnv(), new URL(`https://preview.test${FIXTURE_AUTH_VERIFY_PATH}`), state, now);
}

describe('fixture token challenge-response', () => {
  it('accepts the matching token without returning a token or fingerprint', async () => {
    const state = createFixtureAuthProbeState();
    const issued = await challenge(state);
    const response = await verify(state, issued.nonce, 1_000_000, await createFixtureAuthSignature(token, issued.nonce, 1_000_000));
    expect(response.status).toBe(200);
    const body = JSON.stringify(await response.json());
    expect(body).toContain('authenticated');
    expect(body).not.toContain(token);
  });

  it('rejects a mismatched token and invalid signatures', async () => {
    const mismatchState = createFixtureAuthProbeState();
    const mismatch = await challenge(mismatchState);
    expect((await verify(mismatchState, mismatch.nonce, 1_000_000, await createFixtureAuthSignature('different-token', mismatch.nonce, 1_000_000))).status).toBe(401);
    const invalidState = createFixtureAuthProbeState();
    const invalid = await challenge(invalidState);
    expect((await verify(invalidState, invalid.nonce, 1_000_000, 'invalid')).status).toBe(401);
  });

  it('rejects replay and stale timestamps', async () => {
    const replayState = createFixtureAuthProbeState();
    const replay = await challenge(replayState);
    const signature = await createFixtureAuthSignature(token, replay.nonce, 1_000_000);
    expect((await verify(replayState, replay.nonce, 1_000_000, signature)).status).toBe(200);
    expect((await verify(replayState, replay.nonce, 1_000_000, signature)).status).toBe(401);
    const staleState = createFixtureAuthProbeState();
    const stale = await challenge(staleState, 1_000_000);
    const staleSignature = await createFixtureAuthSignature(token, stale.nonce, 1_000_000);
    expect((await verify(staleState, stale.nonce, 1_000_000, staleSignature, 1_000_001 + 60_000)).status).toBe(401);
  });

  it('is preview-only and rate-limited', async () => {
    const disabled = await handleFixtureAuthProbe(new Request(`https://preview.test${FIXTURE_AUTH_CHALLENGE_PATH}`), testEnv({ WORKER_ENVIRONMENT: 'production' }), new URL(`https://preview.test${FIXTURE_AUTH_CHALLENGE_PATH}`), createFixtureAuthProbeState(), 1_000_000);
    expect(disabled.status).toBe(404);
    const state = createFixtureAuthProbeState();
    for (let index = 0; index < 5; index += 1) await challenge(state, 2_000_000 + index);
    const limited = await handleFixtureAuthProbe(new Request(`https://preview.test${FIXTURE_AUTH_CHALLENGE_PATH}`, { headers: { 'CF-Connecting-IP': 'test-client' } }), testEnv(), new URL(`https://preview.test${FIXTURE_AUTH_CHALLENGE_PATH}`), state, 2_000_010);
    expect(limited.status).toBe(429);
  });

  it('is closed unless the dedicated probe flag is exactly true', async () => {
    const response = await handleFixtureAuthProbe(new Request(`https://preview.test${FIXTURE_AUTH_CHALLENGE_PATH}`), testEnv({ FIXTURE_AUTH_PROBE_ENABLED: 'false' }), new URL(`https://preview.test${FIXTURE_AUTH_CHALLENGE_PATH}`), createFixtureAuthProbeState(), 1_000_000);
    expect(response.status).toBe(404);
  });
});
