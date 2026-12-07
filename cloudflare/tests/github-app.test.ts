import { createVerify, generateKeyPairSync } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GitHubApiError,
  createGitHubAppJwt,
  getGitHubInstallationToken,
  resetGitHubAppAuthCache,
} from '../src/github-app';
import type { Env } from '../src/domain';

const keyPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
const privateKey = keyPair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const publicKey = keyPair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
const nowMs = Date.parse('2026-12-05T00:00:00.000Z');

function env(): Env {
  return {
    GITHUB_ACTIONS_DISPATCH_ENABLED: 'true',
    GITHUB_API_BASE_URL: 'https://api.github.test',
    GITHUB_OWNER: 'liming12345688',
    GITHUB_REPO: 'LotteryDataCenter',
    GITHUB_WORKFLOW_ID: 'collector-production.yml',
    GITHUB_WORKFLOW_REF: 'main',
    GITHUB_APP_ID: '123456',
    GITHUB_APP_INSTALLATION_ID: '987654',
    GITHUB_APP_PRIVATE_KEY: privateKey,
  } as Env;
}

function tokenResponse(token: string, expiresAt = '2026-12-05T01:00:00.000Z'): Response {
  return new Response(JSON.stringify({ token, expires_at: expiresAt }), {
    status: 201,
    headers: { 'content-type': 'application/json' },
  });
}

describe('GitHub App authentication', () => {
  beforeEach(() => resetGitHubAppAuthCache());

  it('creates a signed RS256 JWT with a clock-skew-safe lifetime', async () => {
    const jwt = await createGitHubAppJwt(env(), nowMs);
    const [encodedHeader, encodedPayload, encodedSignature] = jwt.split('.');
    const header = JSON.parse(Buffer.from(encodedHeader, 'base64url').toString('utf8')) as { alg: string; typ: string };
    const payload = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8')) as { iss: string; iat: number; exp: number };
    const verifier = createVerify('RSA-SHA256');
    verifier.update(`${encodedHeader}.${encodedPayload}`);
    verifier.end();

    expect(header).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(payload.iss).toBe('123456');
    expect(payload.iat).toBe(Math.floor(nowMs / 1_000) - 60);
    expect(payload.exp - payload.iat).toBe(540);
    expect(verifier.verify(publicKey, Buffer.from(encodedSignature, 'base64url'))).toBe(true);
  });

  it('accepts the RSA PKCS#1 PEM format emitted by GitHub App downloads', async () => {
    const pkcs1Env = env();
    pkcs1Env.GITHUB_APP_PRIVATE_KEY = keyPair.privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
    const jwt = await createGitHubAppJwt(pkcs1Env, nowMs);
    const [header, payload, signature] = jwt.split('.');
    const verifier = createVerify('RSA-SHA256');
    verifier.update(`${header}.${payload}`);
    verifier.end();
    expect(verifier.verify(publicKey, Buffer.from(signature, 'base64url'))).toBe(true);
  });

  it('requests one installation token, caches it, and refreshes before expiry', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(tokenResponse('token-1'))
      .mockResolvedValueOnce(tokenResponse('token-2', '2026-12-05T02:00:00.000Z'));

    const first = await getGitHubInstallationToken(env(), fetchImpl, nowMs);
    const cached = await getGitHubInstallationToken(env(), fetchImpl, nowMs + 30_000);
    const refreshed = await getGitHubInstallationToken(env(), fetchImpl, nowMs + 3_541_000);

    expect(first).toBe('token-1');
    expect(cached).toBe('token-1');
    expect(refreshed).toBe('token-2');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(String(fetchImpl.mock.calls[0][0])).toContain('/app/installations/987654/access_tokens');
    expect(new Headers(fetchImpl.mock.calls[0][1]?.headers).get('authorization')).toMatch(/^Bearer eyJ/);
  });

  it.each([
    [401, 'unauthorized'],
    [403, 'forbidden'],
    [404, 'not_found'],
    [429, 'rate_limited'],
    [503, 'server'],
  ] as const)('classifies GitHub HTTP %s as %s without exposing response data', async (status, category) => {
    const fetchImpl = vi.fn(async () => new Response('private response body', {
      status,
      headers: status === 429 ? { 'retry-after': '17' } : undefined,
    }));

    const promise = getGitHubInstallationToken(env(), fetchImpl, nowMs);
    await expect(promise).rejects.toMatchObject({ category, status });
    try {
      await promise;
    } catch (error) {
      expect(error).toBeInstanceOf(GitHubApiError);
      expect(String(error)).not.toContain('private response body');
      if (status === 429) expect((error as GitHubApiError).retryAfterSeconds).toBe(17);
    }
  });

  it('classifies a network failure without falling back to a static token', async () => {
    const fetchImpl = vi.fn(async () => { throw new Error('socket details must not escape'); });
    const promise = getGitHubInstallationToken(env(), fetchImpl, nowMs);
    await expect(promise).rejects.toMatchObject({ category: 'network' });
    try {
      await promise;
    } catch (error) {
      expect(String(error)).not.toContain('socket details');
    }
  });
});
