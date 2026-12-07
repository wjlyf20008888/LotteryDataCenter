import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import test from 'node:test';
import { CloudflareCollectorClient, type LeasedCollectorTask } from '../src/control-plane/client.js';
import type { DownloadedImage } from '../src/images/image-downloader.js';

const baseTask = {
  taskId: '3',
  sourceId: '2',
  columnId: '3',
  taskKey: 'd63-image-upload',
  taskType: 'listing',
  archiveDate: '2026-12-07',
  status: 'queued',
  progress: 'queued',
  sourceUrl: 'https://993345.com/',
  listUrl: 'https://993345.com/list.aspx?id=102',
  baseUrl: 'https://993345.com/',
  category: 'gold-color',
  rulesVersion: 1,
  payload: {},
  executionMode: 'normal',
  fixtureId: null,
  leaseToken: 'lease-token',
  leaseExpiresAt: '2026-12-07T05:00:00.000Z',
  leaseGeneration: 1,
} as unknown as LeasedCollectorTask;

function image(bytes = Buffer.from([1, 2, 3, 4])): DownloadedImage {
  return {
    sourceUrl: 'https://xamtu.49tu.vip/UploadFiles/pic/2/3763.jpg',
    finalUrl: 'https://xamtu.49tu.vip/UploadFiles/pic/2/3763.jpg',
    contentType: 'image/jpeg',
    byteLength: bytes.byteLength,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    bytes,
  };
}

function uploader(client: CloudflareCollectorClient): (task: LeasedCollectorTask, value: DownloadedImage, runId: string) => Promise<unknown> {
  return (client as unknown as { uploadImage: (task: LeasedCollectorTask, value: DownloadedImage, runId: string) => Promise<unknown> }).uploadImage.bind(client);
}

function parseDiagnostic(error: unknown): Record<string, unknown> {
  assert.ok(error instanceof Error);
  assert.match(error.message, /^COLLECTOR_DIAGNOSTIC:/);
  return JSON.parse(error.message.slice('COLLECTOR_DIAGNOSTIC:'.length)) as Record<string, unknown>;
}

async function captureRejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
    assert.fail('expected rejection');
  } catch (error) {
    return error;
  }
}

function grantPayload(baseUrl: string): string {
  return JSON.stringify({ grants: [{ grantId: 'grant-d63', uploadToken: 'opaque-test-grant', uploadUrl: `${baseUrl}/upload`, completeUrl: `${baseUrl}/complete`, objectKey: 'images/d6/test' }] });
}

test('normal image PUT uses automatic Content-Length and confirms a 377028-byte body', async () => {
  let received: Buffer | undefined;
  let contentLength: string | undefined;
  let contentType: string | undefined;
  let grantHeader: string | undefined;
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    if (request.url?.endsWith('/image-grants')) {
      response.setHeader('content-type', 'application/json');
      response.end(grantPayload(`http://127.0.0.1:${(server.address() as { port: number }).port}`));
      return;
    }
    if (request.method === 'PUT' && request.url === '/upload') {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
      request.on('end', () => {
        received = Buffer.concat(chunks);
        const lengthHeader = request.headers['content-length'];
        const typeHeader = request.headers['content-type'];
        const grantHeaderValue = request.headers['x-image-grant'];
        contentLength = Array.isArray(lengthHeader) ? lengthHeader[0] : lengthHeader;
        contentType = Array.isArray(typeHeader) ? typeHeader[0] : typeHeader;
        grantHeader = Array.isArray(grantHeaderValue) ? grantHeaderValue[0] : grantHeaderValue;
        response.statusCode = 200;
        response.end();
      });
      return;
    }
    if (request.method === 'POST' && request.url === '/complete') {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ storageStatus: 'uploaded', objectKey: 'images/d6/test' }));
      return;
    }
    response.statusCode = 404;
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = (server.address() as { port: number }).port;
    const client = new CloudflareCollectorClient({ baseUrl: `http://127.0.0.1:${port}`, token: 'test-token', maxRequestRetries: 0 });
    const bytes = Buffer.alloc(377028, 0x5a);
    const result = await uploader(client)(baseTask, image(bytes), 'run-d63');
    assert.deepEqual(result, { storageStatus: 'uploaded', r2ObjectKey: 'images/d6/test' });
    assert.equal(received?.byteLength, 377028);
    assert.equal(Number(contentLength), 377028);
    assert.equal(contentType, 'image/jpeg');
    assert.equal(grantHeader, 'opaque-test-grant');
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test('normal image PUT does not retry and preserves DNS/network diagnostics without secrets', async () => {
  let putCalls = 0;
  const cause = Object.assign(new Error('socket reset'), { code: 'ECONNRESET', name: 'SocketError' });
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith('/image-grants')) return new Response(grantPayload('https://lottery-data-center-preview.liming12345688.workers.dev'), { status: 200 });
    if (init?.method === 'PUT') { putCalls += 1; throw Object.assign(new TypeError('fetch failed'), { cause }); }
    throw new Error('unexpected request');
  };
  const client = new CloudflareCollectorClient({ baseUrl: 'https://lottery-data-center-preview.liming12345688.workers.dev', token: 'test-token', fetchImpl, maxRequestRetries: 3 });
  const error = await captureRejection(uploader(client)(baseTask, image(), 'run-d63'));
  const diagnostic = parseDiagnostic(error);
  assert.equal(putCalls, 1);
  assert.equal(diagnostic.stage, 'image-put');
  assert.equal(diagnostic.code, 'ECONNRESET');
  assert.equal(diagnostic.networkClass, 'NETWORK');
  assert.equal(diagnostic.bodyBytes, 4);
  assert.equal(diagnostic.expectedBytes, 4);
  assert.equal(String(error).includes('test-token'), false);
  assert.equal(String(error).includes('opaque-test-grant'), false);
  assert.equal(String(error).includes('https://'), false);
});

test('HTTP confirmation failure is classified as image-confirm and never reported uploaded', async () => {
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith('/image-grants')) return new Response(grantPayload('https://lottery-data-center-preview.liming12345688.workers.dev'), { status: 200 });
    if (init?.method === 'PUT') return new Response(null, { status: 200 });
    if (init?.method === 'POST') return new Response(JSON.stringify({ error: 'confirmation unavailable' }), { status: 502, statusText: 'Bad Gateway' });
    throw new Error('unexpected request');
  };
  const client = new CloudflareCollectorClient({ baseUrl: 'https://lottery-data-center-preview.liming12345688.workers.dev', token: 'test-token', fetchImpl, maxRequestRetries: 0 });
  const error = await captureRejection(uploader(client)(baseTask, image(), 'run-d63'));
  const diagnostic = parseDiagnostic(error);
  assert.equal(diagnostic.stage, 'image-confirm');
  assert.equal(diagnostic.code, 'HTTP_502');
  assert.equal(diagnostic.httpStatus, 502);
  assert.equal(diagnostic.networkClass, 'HTTP');
});

test('body length mismatch is rejected before PUT and timeout is classified explicitly', async () => {
  let putCalls = 0;
  const mismatchFetch: typeof fetch = async (input) => {
    if (String(input).endsWith('/image-grants')) return new Response(grantPayload('https://lottery-data-center-preview.liming12345688.workers.dev'), { status: 200 });
    putCalls += 1;
    return new Response(null, { status: 200 });
  };
  const mismatchClient = new CloudflareCollectorClient({ baseUrl: 'https://lottery-data-center-preview.liming12345688.workers.dev', token: 'test-token', fetchImpl: mismatchFetch, maxRequestRetries: 0 });
  const wrong = { ...image(), byteLength: 5 };
  const mismatch = await captureRejection(uploader(mismatchClient)(baseTask, wrong, 'run-d63'));
  const mismatchDiagnostic = parseDiagnostic(mismatch);
  assert.equal(mismatchDiagnostic.code, 'INVALID_BODY_LENGTH');
  assert.equal(putCalls, 0);

  const timeoutFetch: typeof fetch = async (input, init) => {
    if (String(input).endsWith('/image-grants')) return new Response(grantPayload('https://lottery-data-center-preview.liming12345688.workers.dev'), { status: 200 });
    return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
  };
  const timeoutClient = new CloudflareCollectorClient({ baseUrl: 'https://lottery-data-center-preview.liming12345688.workers.dev', token: 'test-token', fetchImpl: timeoutFetch, imageTransferTimeoutMs: 100, maxRequestRetries: 0 });
  const timeout = await captureRejection(uploader(timeoutClient)(baseTask, image(), 'run-d63'));
  const timeoutDiagnostic = parseDiagnostic(timeout);
  assert.equal(timeoutDiagnostic.stage, 'image-put');
  assert.equal(timeoutDiagnostic.code, 'TIMEOUT');
  assert.equal(timeoutDiagnostic.networkClass, 'TIMEOUT');
});
