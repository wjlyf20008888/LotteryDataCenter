import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import test from 'node:test';
import { createFixtureFetch, loadFixture } from '../src/fixture-catalog.js';
import { FixtureCollectorClient } from '../src/fixture-client.js';
import { fixtureRunExitCode } from '../src/fixture-runner.js';

const previewOrigin = 'https://lottery-data-center-preview.liming12345688.workers.dev';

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
  const requestBodies: Array<{ path: string; body: unknown }> = [];
  let submitted: Record<string, unknown> | undefined;
  const task = {
    taskId: 'fixture-task-1', executionMode: 'fixture', fixtureId: 'sample-page-v1', leaseToken: 'lease-1',
    leaseExpiresAt: '2099-01-01T00:00:00.000Z', leaseGeneration: 1, sourceId: 'fixture-source', columnId: 'fixture-column', rulesVersion: 1,
  };
  const controlFetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    calls.push(`${init?.method ?? 'GET'} ${url.pathname}`);
    if (init?.body && typeof init.body === 'string') {
      try { requestBodies.push({ path: url.pathname, body: JSON.parse(init.body) }); } catch { /* binary upload */ }
    }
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
  const runIds = requestBodies
    .map((item) => item.body)
    .filter((body): body is Record<string, unknown> => Boolean(body) && typeof body === 'object' && typeof (body as Record<string, unknown>).runId === 'string')
    .map((body) => body.runId);
  assert.ok(runIds.length >= 2);
  assert.equal(new Set(runIds).size, 1);
  assert.match(JSON.stringify(submitted), /LOTTERY_DATA_CENTER_FIXTURE_SAMPLE_V1|Fixture/);
  assert.ok(calls.every((call) => call.includes('/api/collector/fixture/')));
  assert.ok(!calls.some((call) => call.includes('/api/collector/tasks/claim')));
});

test('fixture image PUT uses native Fetch content length with a real local HTTP server', async () => {
  const fixture = await loadFixture('sample-page-v1');
  const fixtureFetch = createFixtureFetch(fixture, []);
  const task = {
    taskId: 'fixture-task-real-http', executionMode: 'fixture' as const, fixtureId: 'sample-page-v1', leaseToken: 'lease-real-http',
    leaseExpiresAt: '2099-01-01T00:00:00.000Z', leaseGeneration: 1, sourceId: 'fixture-source', columnId: 'fixture-column', rulesVersion: 1,
  };
  const expectedHash = createHash('sha256').update(fixture.imageBytes).digest('hex');
  let serverFailure: Error | undefined;
  let putSeen = false;
  let confirmSeen = false;
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    request.on('end', () => {
      try {
        const body = Buffer.concat(chunks);
        if (request.method === 'PUT' && request.url === '/upload') {
          putSeen = true;
          const contentLength = request.headers['content-length'];
          assert.match(contentLength ?? '', /^\d+$/);
          assert.equal(Number(contentLength), body.byteLength);
          assert.equal(body.byteLength, fixture.imageBytes.byteLength);
          assert.equal(createHash('sha256').update(body).digest('hex'), expectedHash);
          assert.equal(request.headers['content-type'], 'image/png');
          assert.equal(request.headers['x-image-grant'], 'upload-real-http');
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end('{}');
          return;
        }
        if (request.method === 'POST' && request.url === '/complete') {
          confirmSeen = true;
          assert.equal(request.headers['x-image-grant'], 'upload-real-http');
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ storageStatus: 'uploaded', objectKey: 'images/real-http' }));
          return;
        }
        response.writeHead(404);
        response.end('{}');
      } catch (error) {
        serverFailure = error instanceof Error ? error : new Error(String(error));
        response.writeHead(500);
        response.end('{}');
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const localBase = `http://127.0.0.1:${address.port}`;
    let submittedStatus: unknown;
    const controlFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.origin === 'https://fixture.invalid') return fixtureFetch(url, init);
      if (url.pathname.endsWith('/fixture/tasks/claim')) return new Response(JSON.stringify({ tasks: [task] }), { status: 200 });
      if (url.pathname.endsWith('/image-grants')) {
        return new Response(JSON.stringify({ grants: [{
          uploadToken: 'upload-real-http',
          uploadUrl: `${previewOrigin}/api/collector/fixture/images/grant-real-http`,
          completeUrl: `${previewOrigin}/api/collector/fixture/images/grant-real-http/complete`,
          objectKey: 'images/real-http',
        }] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.pathname.includes('/fixture/images/') && init?.method === 'PUT') return fetch(`${localBase}/upload`, { ...init, headers: init?.headers });
      if (url.pathname.endsWith('/complete')) return fetch(`${localBase}/complete`, { ...init, headers: init?.headers });
      if (url.pathname.endsWith('/progress')) return new Response('{}', { status: 200 });
      if (url.pathname.endsWith('/result')) {
        submittedStatus = (JSON.parse(String(init?.body)) as Record<string, unknown>).status;
        return new Response('{}', { status: 200 });
      }
      return new Response(JSON.stringify({ error: 'unexpected route' }), { status: 500 });
    };
    const client = new FixtureCollectorClient({ baseUrl: previewOrigin, token: 'fixture-token', fetchImpl: controlFetch, maxRequestRetries: 0 });
    const batch = await client.runBatch(1);
    assert.equal(batch.status, 'completed');
    assert.equal(batch.results[0].status, 'completed');
    assert.equal(batch.externalRequestCount, 0);
    assert.equal(submittedStatus, 'completed');
    assert.equal(putSeen, true);
    assert.equal(confirmSeen, true);
    assert.equal(serverFailure, undefined);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('fixture image failure produces partial business status and a non-zero runner result', async () => {
  const fixture = await loadFixture('sample-page-v1');
  const fixtureFetch = createFixtureFetch(fixture, []);
  const task = {
    taskId: 'fixture-task-partial', executionMode: 'fixture', fixtureId: 'sample-page-v1', leaseToken: 'lease-partial',
    leaseExpiresAt: '2099-01-01T00:00:00.000Z', leaseGeneration: 1, sourceId: 'fixture-source', columnId: 'fixture-column', rulesVersion: 1,
  };
  let submittedStatus: unknown;
  const controlFetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.origin === 'https://fixture.invalid') return fixtureFetch(url, init);
    if (url.pathname.endsWith('/fixture/tasks/claim')) return new Response(JSON.stringify({ tasks: [task] }), { status: 200 });
    if (url.pathname.endsWith('/image-grants')) return new Response(JSON.stringify({ grants: [{ uploadToken: 'upload-partial', uploadUrl: '/api/collector/fixture/images/grant-partial', completeUrl: '/api/collector/fixture/images/grant-partial/complete', objectKey: 'images/partial' }] }), { status: 200 });
    if (url.pathname.includes('/fixture/images/') && init?.method === 'PUT') return new Response(JSON.stringify({ error: 'R2 unavailable' }), { status: 502 });
    if (url.pathname.endsWith('/progress')) return new Response('{}', { status: 200 });
    if (url.pathname.endsWith('/result')) { submittedStatus = (JSON.parse(String(init?.body)) as Record<string, unknown>).status; return new Response('{}', { status: 200 }); }
    return new Response(JSON.stringify({ error: 'unexpected route' }), { status: 500 });
  };
  const client = new FixtureCollectorClient({ baseUrl: 'https://lottery-data-center-preview.liming12345688.workers.dev', token: 'fixture-token', fetchImpl: controlFetch, maxRequestRetries: 0 });
  const batch = await client.runBatch(1);
  assert.equal(batch.status, 'partial');
  assert.equal(batch.results[0].status, 'partial');
  assert.equal(submittedStatus, 'partial');
  assert.equal(fixtureRunExitCode(batch), 1);
});

test('fixture image PUT preserves a safe stage and network cause code without credentials', async () => {
  const fixture = await loadFixture('sample-page-v1');
  const fixtureFetch = createFixtureFetch(fixture, []);
  const task = {
    taskId: 'fixture-task-diagnostic', executionMode: 'fixture', fixtureId: 'sample-page-v1', leaseToken: 'lease-diagnostic',
    leaseExpiresAt: '2099-01-01T00:00:00.000Z', leaseGeneration: 1, sourceId: 'fixture-source', columnId: 'fixture-column', rulesVersion: 1,
  };
  let submittedStatus: unknown;
  let putCalls = 0;
  const controlFetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.origin === 'https://fixture.invalid') return fixtureFetch(url, init);
    if (url.pathname.endsWith('/fixture/tasks/claim')) return new Response(JSON.stringify({ tasks: [task] }), { status: 200 });
    if (url.pathname.endsWith('/image-grants')) return new Response(JSON.stringify({ grants: [{ uploadToken: 'upload-diagnostic', uploadUrl: '/api/collector/fixture/images/grant-diagnostic', completeUrl: '/api/collector/fixture/images/grant-diagnostic/complete', objectKey: 'images/diagnostic' }] }), { status: 200 });
    if (url.pathname.includes('/fixture/images/') && init?.method === 'PUT') {
      putCalls += 1;
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET', message: 'socket hang up Bearer fixture-token' } });
    }
    if (url.pathname.endsWith('/progress')) return new Response('{}', { status: 200 });
    if (url.pathname.endsWith('/result')) { submittedStatus = (JSON.parse(String(init?.body)) as Record<string, unknown>).status; return new Response('{}', { status: 200 }); }
    return new Response(JSON.stringify({ error: 'unexpected route' }), { status: 500 });
  };
  const client = new FixtureCollectorClient({ baseUrl: 'https://lottery-data-center-preview.liming12345688.workers.dev', token: 'fixture-token', fetchImpl: controlFetch, maxRequestRetries: 3, imageTransferTimeoutMs: 100 });
  const batch = await client.runBatch(1);
  assert.equal(batch.status, 'partial');
  assert.equal(batch.results[0].status, 'partial');
  assert.equal(batch.results[0].diagnostic?.stage, 'image-put');
  assert.equal(batch.results[0].diagnostic?.code, 'ECONNRESET');
  assert.equal(putCalls, 1);
  assert.equal(submittedStatus, 'partial');
  assert.equal(fixtureRunExitCode(batch), 1);
  const serialized = JSON.stringify(batch);
  assert.doesNotMatch(serialized, /fixture-token|upload-diagnostic/);
  assert.match(serialized, /ECONNRESET/);
  assert.match(serialized, /REDACTED/);
});

test('fixture image PUT timeout is classified and is not retried', async () => {
  const fixture = await loadFixture('sample-page-v1');
  const fixtureFetch = createFixtureFetch(fixture, []);
  const task = {
    taskId: 'fixture-task-timeout', executionMode: 'fixture', fixtureId: 'sample-page-v1', leaseToken: 'lease-timeout',
    leaseExpiresAt: '2099-01-01T00:00:00.000Z', leaseGeneration: 1, sourceId: 'fixture-source', columnId: 'fixture-column', rulesVersion: 1,
  };
  let putCalls = 0;
  const controlFetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.origin === 'https://fixture.invalid') return fixtureFetch(url, init);
    if (url.pathname.endsWith('/fixture/tasks/claim')) return new Response(JSON.stringify({ tasks: [task] }), { status: 200 });
    if (url.pathname.endsWith('/image-grants')) return new Response(JSON.stringify({ grants: [{ uploadToken: 'upload-timeout', uploadUrl: '/api/collector/fixture/images/grant-timeout', completeUrl: '/api/collector/fixture/images/grant-timeout/complete', objectKey: 'images/timeout' }] }), { status: 200 });
    if (url.pathname.includes('/fixture/images/') && init?.method === 'PUT') {
      putCalls += 1;
      return await new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true }));
    }
    if (url.pathname.endsWith('/progress')) return new Response('{}', { status: 200 });
    if (url.pathname.endsWith('/result')) return new Response('{}', { status: 200 });
    return new Response(JSON.stringify({ error: 'unexpected route' }), { status: 500 });
  };
  const client = new FixtureCollectorClient({ baseUrl: 'https://lottery-data-center-preview.liming12345688.workers.dev', token: 'fixture-token', fetchImpl: controlFetch, maxRequestRetries: 3, imageTransferTimeoutMs: 100 });
  const batch = await client.runBatch(1);
  assert.equal(batch.results[0].diagnostic?.stage, 'image-put');
  assert.equal(batch.results[0].diagnostic?.code, 'TIMEOUT');
  assert.equal(putCalls, 1);
  assert.equal(fixtureRunExitCode(batch), 1);
});

test('fixture image confirmation keeps HTTP status and stage on failure', async () => {
  const fixture = await loadFixture('sample-page-v1');
  const fixtureFetch = createFixtureFetch(fixture, []);
  const task = {
    taskId: 'fixture-task-confirm', executionMode: 'fixture', fixtureId: 'sample-page-v1', leaseToken: 'lease-confirm',
    leaseExpiresAt: '2099-01-01T00:00:00.000Z', leaseGeneration: 1, sourceId: 'fixture-source', columnId: 'fixture-column', rulesVersion: 1,
  };
  const controlFetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.origin === 'https://fixture.invalid') return fixtureFetch(url, init);
    if (url.pathname.endsWith('/fixture/tasks/claim')) return new Response(JSON.stringify({ tasks: [task] }), { status: 200 });
    if (url.pathname.endsWith('/image-grants')) return new Response(JSON.stringify({ grants: [{ uploadToken: 'upload-confirm', uploadUrl: '/api/collector/fixture/images/grant-confirm', completeUrl: '/api/collector/fixture/images/grant-confirm/complete', objectKey: 'images/confirm' }] }), { status: 200 });
    if (url.pathname.includes('/fixture/images/') && init?.method === 'PUT') return new Response('{}', { status: 200 });
    if (url.pathname.endsWith('/complete')) return new Response(JSON.stringify({ error: 'R2 confirmation failed' }), { status: 502 });
    if (url.pathname.endsWith('/progress')) return new Response('{}', { status: 200 });
    if (url.pathname.endsWith('/result')) return new Response('{}', { status: 200 });
    return new Response(JSON.stringify({ error: 'unexpected route' }), { status: 500 });
  };
  const client = new FixtureCollectorClient({ baseUrl: 'https://lottery-data-center-preview.liming12345688.workers.dev', token: 'fixture-token', fetchImpl: controlFetch, maxRequestRetries: 0, imageTransferTimeoutMs: 100 });
  const batch = await client.runBatch(1);
  assert.equal(batch.results[0].diagnostic?.stage, 'image-confirm');
  assert.equal(batch.results[0].diagnostic?.code, 'HTTP_502');
  assert.equal(batch.results[0].diagnostic?.httpStatus, 502);
  assert.equal(fixtureRunExitCode(batch), 1);
});
