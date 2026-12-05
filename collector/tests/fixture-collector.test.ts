import assert from 'node:assert/strict';
import test from 'node:test';
import { createFixtureFetch, loadFixture } from '../src/fixture-catalog.js';
import { FixtureCollectorClient } from '../src/fixture-client.js';

test('fixture catalog only serves the allowlisted local fixture and never external URLs', async () => {
  const fixture = await loadFixture('sample-page-v1');
  const requested: string[] = [];
  const fetchFixture = createFixtureFetch(fixture, requested);
  const page = await fetchFixture('https://fixture.invalid/fixtures/sample-page-v1/sample-page.html');
  assert.equal(page.status, 200);
  assert.match(await page.text(), /LOTTERY_DATA_CENTER_FIXTURE_SAMPLE_V1/);
  const image = await fetchFixture('https://fixture.invalid/fixtures/sample-page-v1/assets/sample-image.png');
  assert.equal(image.headers.get('content-type'), 'image/png');
  assert.ok((await image.arrayBuffer()).byteLength > 0);
  await assert.rejects(() => fetchFixture('https://example.com/real-site'), /external origin/);
  await assert.rejects(() => fetchFixture('https://fixture.invalid/../secret'), /not allowlisted/);
  assert.ok(requested.every((url) => url.startsWith('https://fixture.invalid/')));
});

test('fixture client uses only fixture control-plane routes and local fixture bytes', async () => {
  const calls: string[] = [];
  let submitted: Record<string, unknown> | undefined;
  const task = {
    taskId: 'fixture-task-1', executionMode: 'fixture', fixtureId: 'sample-page-v1', leaseToken: 'lease-1',
    leaseExpiresAt: '2099-01-01T00:00:00.000Z', leaseGeneration: 1, sourceId: 'fixture-source', columnId: 'fixture-column', rulesVersion: 1,
  };
  const controlFetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    calls.push(`${init?.method ?? 'GET'} ${url.pathname}`);
    if (url.pathname.endsWith('/fixture/tasks/claim')) return new Response(JSON.stringify({ tasks: [task] }), { status: 200, headers: { 'content-type': 'application/json' } });
    if (url.pathname.endsWith('/image-grants')) return new Response(JSON.stringify({ grants: [{ uploadToken: 'upload-1', uploadUrl: '/api/collector/fixture/images/grant-1', completeUrl: '/api/collector/fixture/images/grant-1/complete', objectKey: 'images/fixture' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    if (url.pathname.endsWith('/complete')) return new Response(JSON.stringify({ storageStatus: 'uploaded', objectKey: 'images/fixture' }), { status: 200, headers: { 'content-type': 'application/json' } });
    if (url.pathname.endsWith('/result')) { submitted = JSON.parse(String(init?.body)) as Record<string, unknown>; return new Response('{}', { status: 200 }); }
    if (url.pathname.includes('/fixture/images/')) return new Response('{}', { status: 200 });
    if (url.pathname.includes('/fixture/tasks/') && url.pathname.endsWith('/progress')) return new Response('{}', { status: 200 });
    return new Response(JSON.stringify({ error: 'unexpected route' }), { status: 500 });
  };
  const client = new FixtureCollectorClient({
    baseUrl: 'https://lottery-data-center-preview.liming12345688.workers.dev', token: 'fixture-token', fetchImpl: controlFetch,
  });
  const result = await client.runBatch(8);
  assert.equal(result.tasks.length, 1);
  assert.equal(result.results[0].status, 'completed');
  assert.equal(result.externalRequestCount, 0);
  assert.equal(submitted?.status, 'completed');
  assert.match(JSON.stringify(submitted), /LOTTERY_DATA_CENTER_FIXTURE_SAMPLE_V1|Fixture/);
  assert.ok(calls.every((call) => call.includes('/api/collector/fixture/')));
  assert.ok(!calls.some((call) => call.includes('/api/collector/tasks/claim')));
});
