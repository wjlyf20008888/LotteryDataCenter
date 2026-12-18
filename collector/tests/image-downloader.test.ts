import assert from 'node:assert/strict';
import test from 'node:test';
import { ImageDownloader } from '../src/images/image-downloader.js';

test('accepts a real image served as application/octet-stream by sniffing its signature', async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
  const fakeHttp = {
    requestWithRetry: async () => ({
      response: new Response(png, { status: 200, headers: { 'content-type': 'application/octet-stream', 'content-length': String(png.length) } }),
      finalUrl: 'https://images.example.invalid/current',
      release: () => undefined,
    }),
  };
  const result = await new ImageDownloader(fakeHttp as never).download('https://images.example.invalid/current');
  assert.equal(result.contentType, 'image/png');
  assert.equal(result.byteLength, png.length);
});
