import assert from 'node:assert/strict';
import test from 'node:test';
import { createHmac } from 'node:crypto';
import { verifyPreviewFixtureToken, PREVIEW_CONTROL_PLANE_ORIGIN } from '../src/fixture-auth-probe.js';

function sign(token: string, nonce: string, timestamp: number): string {
  return createHmac('sha256', token).update(`ldc-fixture-auth-v1\n${nonce}\n${timestamp}`, 'utf8').digest('base64url');
}

test('fixture auth probe sends only HMAC proof and accepts a matching token', async () => {
  const token = 'fixture-token-test-only';
  const nonce = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
  const timestamp = 1_700_000_000_000;
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    requests.push({ url, init });
    if (url.endsWith('/auth/challenge')) return new Response(JSON.stringify({ nonce, expiresAt: timestamp + 60_000 }), { status: 200 });
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    assert.equal(init?.headers && new Headers(init.headers).get('authorization'), null);
    assert.equal(body.signature, sign(token, nonce, timestamp));
    assert.equal(body.nonce, nonce);
    assert.equal(body.timestamp, timestamp);
    assert.doesNotMatch(String(init?.body), new RegExp(token));
    return new Response(JSON.stringify({ ok: true, authenticated: true, expiresAt: timestamp + 60_000 }), { status: 200 });
  };
  const result = await verifyPreviewFixtureToken(PREVIEW_CONTROL_PLANE_ORIGIN, token, fetchImpl, timestamp);
  assert.equal(result.authenticated, true);
  assert.equal(requests.length, 2);
});

test('fixture auth probe rejects non-preview origins and failed verification', async () => {
  await assert.rejects(() => verifyPreviewFixtureToken('https://example.com', 'fixture-token', async () => new Response('{}')),
    /approved preview origin/);
  await assert.rejects(() => verifyPreviewFixtureToken(PREVIEW_CONTROL_PLANE_ORIGIN, 'fixture-token', async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith('/auth/challenge')) return new Response(JSON.stringify({ nonce: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', expiresAt: Date.now() + 60_000 }), { status: 200 });
    assert.ok(init?.body);
    return new Response('{}', { status: 401 });
  }), /HTTP 401/);
});
