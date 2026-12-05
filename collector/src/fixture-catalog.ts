import { readFile } from 'node:fs/promises';
import { join, resolve, relative, isAbsolute } from 'node:path';
import type { ParsingRules } from './types.js';

export const FIXTURE_ALLOWLIST = ['sample-page-v1'] as const;
export type FixtureId = typeof FIXTURE_ALLOWLIST[number];

interface ManifestEntry {
  marker: string;
  htmlFile: string;
  imageFile: string;
  imagePath: string;
  rules: ParsingRules;
}

interface FixtureManifest {
  version: number;
  fixtures: Record<string, ManifestEntry>;
}

export interface LoadedFixture {
  id: FixtureId;
  marker: string;
  html: string;
  imageBytes: Buffer;
  imagePath: string;
  rules: ParsingRules;
}

function safeRelativePath(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value || isAbsolute(value) || value.includes('\\') || value.split('/').includes('..')) {
    throw new Error(`${field} is not an allowed fixture path`);
  }
  return value;
}

function fixtureRoot(root?: string): string {
  return resolve(root ?? join(process.cwd(), 'collector', 'fixtures'));
}

function allowlistedFixtureId(value: string): value is FixtureId {
  return (FIXTURE_ALLOWLIST as readonly string[]).includes(value);
}

export async function loadFixture(fixtureId: string, root?: string): Promise<LoadedFixture> {
  if (!allowlistedFixtureId(fixtureId)) throw new Error('Fixture id is not allowlisted');
  const base = fixtureRoot(root);
  const raw = JSON.parse(await readFile(join(base, 'fixture-manifest.json'), 'utf8')) as FixtureManifest;
  const entry = raw.fixtures?.[fixtureId];
  if (!entry || typeof entry.marker !== 'string' || !entry.marker.startsWith('LOTTERY_DATA_CENTER_FIXTURE_')) throw new Error('Fixture manifest entry is invalid');
  const htmlFile = safeRelativePath(entry.htmlFile, 'htmlFile');
  const imageFile = safeRelativePath(entry.imageFile, 'imageFile');
  const imagePath = safeRelativePath(entry.imagePath, 'imagePath');
  const htmlPath = resolve(base, htmlFile);
  const imagePathOnDisk = resolve(base, imageFile);
  if (relative(base, htmlPath).startsWith('..') || relative(base, imagePathOnDisk).startsWith('..')) throw new Error('Fixture path escapes fixture root');
  const html = await readFile(htmlPath, 'utf8');
  const encodedImage = (await readFile(imagePathOnDisk, 'utf8')).trim();
  const imageBytes = Buffer.from(encodedImage, 'base64');
  if (imageBytes.length === 0) throw new Error('Fixture image is empty');
  if (!html.includes(entry.marker)) throw new Error('Fixture HTML marker is missing');
  return { id: fixtureId, marker: entry.marker, html, imageBytes, imagePath, rules: entry.rules };
}

export function fixtureUrl(fixture: LoadedFixture): string {
  return `https://fixture.invalid/fixtures/${fixture.id}/sample-page.html`;
}

export function createFixtureFetch(fixture: LoadedFixture, requestLog: string[] = []): typeof fetch {
  return async (input: RequestInfo | URL): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.origin !== 'https://fixture.invalid') throw new Error('Fixture fetch attempted an external origin');
    requestLog.push(url.href);
    if (url.pathname === `/fixtures/${fixture.id}/sample-page.html` || url.pathname === `/fixtures/${fixture.id}/article/sample-1`) {
      return new Response(fixture.html, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
    }
    if (url.pathname === `/fixtures/${fixture.id}/${fixture.imagePath}`) {
      return new Response(fixture.imageBytes as unknown as BodyInit, { status: 200, headers: { 'content-type': 'image/png', 'content-length': String(fixture.imageBytes.length) } });
    }
    throw new Error('Fixture URL is not allowlisted');
  };
}
