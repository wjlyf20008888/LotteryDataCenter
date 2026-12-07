import type { Env } from './domain';

export type GitHubApiErrorCategory =
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'rate_limited'
  | 'server'
  | 'bad_request'
  | 'network'
  | 'invalid_response'
  | 'configuration';

export class GitHubApiError extends Error {
  readonly category: GitHubApiErrorCategory;
  readonly status: number | undefined;
  readonly retryAfterSeconds: number | undefined;

  constructor(category: GitHubApiErrorCategory, message: string, status?: number, retryAfterSeconds?: number) {
    super(message);
    this.name = 'GitHubApiError';
    this.category = category;
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export interface GitHubAppConfig {
  apiUrl: string;
  owner: string;
  repo: string;
  workflow: string;
  ref: string;
  appId: string;
  installationId: string;
  privateKey: string;
}

interface CachedInstallationToken {
  cacheKey: string;
  token: string;
  expiresAtMs: number;
}

interface InstallationTokenResponse {
  token?: unknown;
  expires_at?: unknown;
}

let cachedToken: CachedInstallationToken | null = null;
let tokenRequest: { cacheKey: string; promise: Promise<string> } | null = null;
let importedKey: { pem: string; promise: Promise<CryptoKey> } | null = null;

const tokenRefreshSkewMs = 60_000;
const appJwtLifetimeSeconds = 540;

function configurationError(message: string): never {
  throw new GitHubApiError('configuration', message);
}

function normalisePrivateKey(value: string): string {
  return value.replaceAll('\\n', '\n').replace(/\r\n/g, '\n').trim();
}

function base64UrlBytes(value: Uint8Array): string {
  let binary = '';
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
}

function base64UrlText(value: string): string {
  return base64UrlBytes(new TextEncoder().encode(value));
}

function derLength(length: number): Uint8Array {
  if (length < 0x80) return Uint8Array.of(length);
  const bytes: number[] = [];
  let remaining = length;
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff);
    remaining >>>= 8;
  }
  return Uint8Array.of(0x80 | bytes.length, ...bytes);
}

function derTlv(tag: number, value: Uint8Array): Uint8Array {
  const length = derLength(value.byteLength);
  const output = new Uint8Array(1 + length.byteLength + value.byteLength);
  output[0] = tag;
  output.set(length, 1);
  output.set(value, 1 + length.byteLength);
  return output;
}

function joinBytes(...parts: Uint8Array[]): Uint8Array {
  const output = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.byteLength;
  }
  return output;
}

function pkcs1ToPkcs8(pkcs1: Uint8Array): Uint8Array {
  const rsaEncryptionAlgorithm = Uint8Array.from([
    0x30, 0x0d,
    0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01,
    0x05, 0x00,
  ]);
  return derTlv(0x30, joinBytes(
    derTlv(0x02, Uint8Array.of(0x00)),
    rsaEncryptionAlgorithm,
    derTlv(0x04, pkcs1),
  ));
}

function pemToDer(pem: string): ArrayBuffer {
  const normalised = normalisePrivateKey(pem);
  const match = normalised.match(/-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END \1-----/u);
  if (!match) configurationError('GitHub App private key PEM is invalid');
  const label = match[1];
  const encoded = match[2].replace(/\s+/gu, '');
  let binary: string;
  try {
    binary = atob(encoded);
  } catch {
    configurationError('GitHub App private key encoding is invalid');
  }
  const raw = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  const der = label === 'RSA PRIVATE KEY' ? pkcs1ToPkcs8(raw) : label === 'PRIVATE KEY' ? raw : null;
  if (!der) configurationError('GitHub App private key must be RSA PKCS#1 or PKCS#8');
  return der.buffer as ArrayBuffer;
}

function importSigningKey(pem: string): Promise<CryptoKey> {
  if (importedKey?.pem === pem) return importedKey.promise;
  const promise = crypto.subtle.importKey(
    'pkcs8',
    pemToDer(pem),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  ).catch(() => {
    throw new GitHubApiError('configuration', 'GitHub App private key cannot be imported');
  });
  importedKey = { pem, promise };
  return promise;
}

function validateSegment(value: string | undefined, name: string): string {
  if (!value || !/^[A-Za-z0-9_.-]+$/u.test(value)) configurationError(`${name} is invalid`);
  return value;
}

function validateWorkflow(value: string | undefined): string {
  if (!value || value.length > 200 || value.includes('..') || !/^[A-Za-z0-9_./-]+$/u.test(value)) {
    configurationError('GitHub workflow is invalid');
  }
  return value;
}

function validateRef(value: string | undefined): string {
  if (!value || value.length > 255 || /[\r\n]/u.test(value)) configurationError('GitHub workflow ref is invalid');
  return value;
}

function validateId(value: string | undefined, name: string): string {
  if (!value || !/^\d{1,20}$/u.test(value)) configurationError(`${name} is invalid`);
  return value;
}

export function getGitHubAppConfig(env: Env): GitHubAppConfig | null {
  if (env.GITHUB_ACTIONS_DISPATCH_ENABLED !== 'true') return null;
  if (!env.GITHUB_API_BASE_URL || !env.GITHUB_OWNER || !env.GITHUB_REPO || !env.GITHUB_WORKFLOW_ID || !env.GITHUB_WORKFLOW_REF) {
    configurationError('GitHub Actions dispatch configuration is incomplete');
  }
  let api: URL;
  try {
    api = new URL(env.GITHUB_API_BASE_URL);
  } catch {
    configurationError('GitHub API base URL is invalid');
  }
  if (api.protocol !== 'https:' || api.username || api.password || api.pathname !== '/' || api.search || api.hash) {
    configurationError('GitHub API base URL must be a clean HTTPS origin');
  }
  if (api.hostname !== 'api.github.com' && api.hostname !== 'api.github.test') {
    configurationError('GitHub API base URL is not an approved endpoint');
  }
  const privateKey = normalisePrivateKey(env.GITHUB_APP_PRIVATE_KEY ?? '');
  if (!privateKey) configurationError('GitHub App private key is not configured');
  return {
    apiUrl: api.origin,
    owner: validateSegment(env.GITHUB_OWNER, 'GitHub owner'),
    repo: validateSegment(env.GITHUB_REPO, 'GitHub repository'),
    workflow: validateWorkflow(env.GITHUB_WORKFLOW_ID),
    ref: validateRef(env.GITHUB_WORKFLOW_REF),
    appId: validateId(env.GITHUB_APP_ID, 'GitHub App ID'),
    installationId: validateId(env.GITHUB_APP_INSTALLATION_ID, 'GitHub App installation ID'),
    privateKey,
  };
}

export async function createGitHubAppJwt(env: Env, nowMs = Date.now()): Promise<string> {
  const config = getGitHubAppConfig(env);
  if (!config) configurationError('GitHub Actions dispatch is disabled');
  return createGitHubAppJwtForConfig(config, nowMs);
}

function categoryForStatus(status: number): GitHubApiErrorCategory {
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 429) return 'rate_limited';
  if (status >= 500 && status <= 599) return 'server';
  return 'bad_request';
}

function retryAfterSeconds(response: Response): number | undefined {
  const header = response.headers.get('retry-after');
  if (!header?.trim()) return undefined;
  const raw = Number(header);
  return Number.isFinite(raw) && raw >= 0 ? Math.min(3_600, Math.ceil(raw)) : undefined;
}

function responseError(response: Response, operation: string): GitHubApiError {
  return new GitHubApiError(categoryForStatus(response.status), `${operation} failed`, response.status, retryAfterSeconds(response));
}

function cacheKey(config: GitHubAppConfig): string {
  return `${config.apiUrl}|${config.owner}|${config.repo}|${config.installationId}`;
}

async function requestInstallationToken(config: GitHubAppConfig, fetchImpl: typeof fetch, nowMs: number): Promise<string> {
  const jwt = await createGitHubAppJwtForConfig(config, nowMs);
  const endpoint = `${config.apiUrl}/app/installations/${encodeURIComponent(config.installationId)}/access_tokens`;
  let response: Response;
  try {
    response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { authorization: `Bearer ${jwt}`, accept: 'application/vnd.github+json', 'content-type': 'application/json' },
      body: JSON.stringify({ repositories: [config.repo] }),
    });
  } catch {
    throw new GitHubApiError('network', 'GitHub installation token request failed');
  }
  if (!response.ok) throw responseError(response, 'GitHub installation token request');
  let body: InstallationTokenResponse;
  try {
    body = await response.json() as InstallationTokenResponse;
  } catch {
    throw new GitHubApiError('invalid_response', 'GitHub installation token response is invalid');
  }
  if (typeof body.token !== 'string' || !body.token || typeof body.expires_at !== 'string') {
    throw new GitHubApiError('invalid_response', 'GitHub installation token response is incomplete');
  }
  const expiresAtMs = Date.parse(body.expires_at);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
    throw new GitHubApiError('invalid_response', 'GitHub installation token expiry is invalid');
  }
  cachedToken = { cacheKey: cacheKey(config), token: body.token, expiresAtMs };
  return body.token;
}

async function createGitHubAppJwtForConfig(config: GitHubAppConfig, nowMs: number): Promise<string> {
  const nowSeconds = Math.floor(nowMs / 1_000);
  const header = base64UrlText(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64UrlText(JSON.stringify({
    iss: config.appId,
    iat: nowSeconds - 60,
    exp: nowSeconds - 60 + appJwtLifetimeSeconds,
  }));
  const signingInput = `${header}.${payload}`;
  const key = await importSigningKey(config.privateKey);
  const signature = await crypto.subtle.sign(
    { name: 'RSASSA-PKCS1-v1_5' },
    key,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${base64UrlBytes(new Uint8Array(signature))}`;
}

export async function getGitHubInstallationToken(env: Env, fetchImpl: typeof fetch = fetch, nowMs = Date.now()): Promise<string> {
  const config = getGitHubAppConfig(env);
  if (!config) configurationError('GitHub Actions dispatch is disabled');
  const key = cacheKey(config);
  if (cachedToken?.cacheKey === key && cachedToken.expiresAtMs - tokenRefreshSkewMs > nowMs) return cachedToken.token;
  if (tokenRequest?.cacheKey === key) return tokenRequest.promise;
  const promise = requestInstallationToken(config, fetchImpl, nowMs).finally(() => {
    if (tokenRequest?.promise === promise) tokenRequest = null;
  });
  tokenRequest = { cacheKey: key, promise };
  return promise;
}

export function invalidateGitHubInstallationToken(): void {
  cachedToken = null;
}

export function resetGitHubAppAuthCache(): void {
  cachedToken = null;
  tokenRequest = null;
  importedKey = null;
}
