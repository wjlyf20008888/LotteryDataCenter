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

test('decodes the source site eight-byte XOR image envelope', async () => {
  const key = Buffer.from([0x32, 0x30, 0x38, 0x35, 0x38, 0x30, 0x30, 0x39]);
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
  const encoded = Buffer.concat([
    key,
    Buffer.from(jpeg.map((value, index) => value ^ key[index % key.length])),
  ]);
  const fakeHttp = {
    requestWithRetry: async () => ({
      response: new Response(encoded, { status: 200, headers: { 'content-type': 'application/octet-stream', 'content-length': String(encoded.length) } }),
      finalUrl: 'https://images.example.invalid/encoded',
      release: () => undefined,
    }),
  };
  const result = await new ImageDownloader(fakeHttp as never).download('https://images.example.invalid/encoded');
  assert.equal(result.contentType, 'image/jpeg');
  assert.deepEqual(result.bytes, jpeg);
  assert.equal(result.byteLength, jpeg.length);
});
