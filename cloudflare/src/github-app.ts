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

export type GitHubDiagnosticStage =
  | 'jwt_signing'
  | 'installation_token'
  | 'repository_access'
  | 'workflow_access'
  | 'workflow_dispatch';

export type GitHubDiagnosticCode =
  | 'invalid_app_id'
  | 'invalid_installation_id'
  | 'invalid_private_key'
  | 'jwt_invalid'
  | 'installation_token_forbidden'
  | 'repository_access_forbidden'
  | 'workflow_access_forbidden'
  | 'actions_permission_denied'
  | 'workflow_dispatch_forbidden'
  | 'github_rate_limited'
  | 'github_network_error'
  | 'github_timeout'
  | 'unknown_github_error';

export interface GitHubApiDiagnostic {
  operation: string;
  stage: GitHubDiagnosticStage;
  httpStatus?: number;
  githubRequestId?: string;
  githubErrorType?: string;
  githubErrorMessage?: string;
  documentationUrl?: string;
  timestamp: string;
  durationMs: number;
  code: GitHubDiagnosticCode;
}

export interface GitHubApiErrorDetails {
  operation?: string;
  stage?: GitHubDiagnosticStage;
  requestId?: string;
  githubErrorType?: string;
  githubErrorMessage?: string;
  documentationUrl?: string;
  timestamp?: string;
  durationMs?: number;
  code?: GitHubDiagnosticCode;
  retryAfterSeconds?: number;
}

export class GitHubApiError extends Error {
  readonly category: GitHubApiErrorCategory;
  readonly status: number | undefined;
  readonly retryAfterSeconds: number | undefined;
  readonly diagnosticDetails: GitHubApiDiagnostic | undefined;

  constructor(category: GitHubApiErrorCategory, message: string, status?: number, retryAfterSeconds?: number, details?: GitHubApiErrorDetails) {
    super(message);
    this.name = 'GitHubApiError';
    this.category = category;
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
    this.diagnosticDetails = details?.stage && details.operation ? {
      operation: details.operation,
      stage: details.stage,
      ...(status === undefined ? {} : { httpStatus: status }),
      ...(details.requestId ? { githubRequestId: details.requestId } : {}),
      ...(details.githubErrorType ? { githubErrorType: details.githubErrorType } : {}),
      ...(details.githubErrorMessage ? { githubErrorMessage: details.githubErrorMessage } : {}),
      ...(details.documentationUrl ? { documentationUrl: details.documentationUrl } : {}),
      timestamp: details.timestamp ?? new Date().toISOString(),
      durationMs: details.durationMs ?? 0,
      code: details.code ?? diagnosticCode(category, details.stage),
    } : undefined;
  }

  diagnostic(): GitHubApiDiagnostic | undefined { return this.diagnosticDetails; }
}

function diagnosticCode(category: GitHubApiErrorCategory, stage: GitHubDiagnosticStage): GitHubDiagnosticCode {
  if (category === 'rate_limited') return 'github_rate_limited';
  if (category === 'network') return 'github_network_error';
  if (stage === 'jwt_signing') return 'jwt_invalid';
  if (stage === 'installation_token' && category === 'forbidden') return 'installation_token_forbidden';
  if (stage === 'repository_access' && category === 'forbidden') return 'repository_access_forbidden';
  if (stage === 'workflow_access' && category === 'forbidden') return 'workflow_access_forbidden';
  if (stage === 'workflow_dispatch' && category === 'forbidden') return 'workflow_dispatch_forbidden';
  return 'unknown_github_error';
}

function configurationDiagnosticCode(message: string, stage: GitHubDiagnosticStage): GitHubDiagnosticCode {
  if (/app id/iu.test(message)) return 'invalid_app_id';
  if (/installation id/iu.test(message)) return 'invalid_installation_id';
  if (/private key/iu.test(message)) return 'invalid_private_key';
  return diagnosticCode('configuration', stage);
}

function safeDiagnosticText(value: unknown, limit = 300): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  return value.replace(/Bearer\s+[^\s]+/giu, 'Bearer [redacted]')
    .replace(/-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/gu, '[redacted-key]')
    .replace(/[\r\n\t]+/gu, ' ')
    .trim()
    .slice(0, limit);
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
  repository_selection?: unknown;
  permissions?: unknown;
  repositories?: unknown;
}

let cachedToken: CachedInstallationToken | null = null;
let tokenRequest: { cacheKey: string; promise: Promise<GitHubInstallationTokenResult> } | null = null;
let importedKey: { pem: string; promise: Promise<CryptoKey> } | null = null;

const tokenRefreshSkewMs = 60_000;
const appJwtLifetimeSeconds = 540;
const githubUserAgent = 'LotteryDataCenter-Preview';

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

export function getGitHubAppConfig(env: Env, options: { allowDisabled?: boolean } = {}): GitHubAppConfig | null {
  if (env.GITHUB_ACTIONS_DISPATCH_ENABLED !== 'true' && !options.allowDisabled) return null;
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

export async function responseError(response: Response, operation: string, stage: GitHubDiagnosticStage, startedAt: number): Promise<GitHubApiError> {
  let body: unknown = null;
  try { body = await response.clone().json(); } catch { /* GitHub may return an empty or non-JSON body. */ }
  const record = body && typeof body === 'object' ? body as Record<string, unknown> : {};
  const category = categoryForStatus(response.status);
  const retryAfter = retryAfterSeconds(response);
  const details: GitHubApiErrorDetails = {
    operation,
    stage,
    requestId: safeDiagnosticText(response.headers.get('x-github-request-id'), 120),
    githubErrorType: safeDiagnosticText(record.type, 120),
    githubErrorMessage: safeDiagnosticText(record.message, 300),
    documentationUrl: safeDiagnosticText(record.documentation_url, 300),
    timestamp: new Date().toISOString(),
    durationMs: Math.max(0, Date.now() - startedAt),
    retryAfterSeconds: retryAfter,
    code: diagnosticCode(category, stage),
  };
  return new GitHubApiError(category, `${operation} failed`, response.status, retryAfter, details);
}

export function networkError(operation: string, stage: GitHubDiagnosticStage, error: unknown, startedAt: number): GitHubApiError {
  const timeout = error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
  return new GitHubApiError('network', `${operation} ${timeout ? 'timed out' : 'request failed'}`, undefined, undefined, {
    operation, stage, timestamp: new Date().toISOString(), durationMs: Math.max(0, Date.now() - startedAt),
    code: timeout ? 'github_timeout' : 'github_network_error',
    githubErrorType: safeDiagnosticText(error instanceof Error ? error.name : undefined),
  });
}

function cacheKey(config: GitHubAppConfig): string {
  return `${config.apiUrl}|${config.owner}|${config.repo}|${config.installationId}`;
}

export interface GitHubInstallationTokenResult {
  token: string;
  expiresAt: string;
  expiresAtMs: number;
  permissions: Record<string, string>;
  repositories: Array<{ fullName: string; id?: number }>;
  repositorySelection?: string;
  responseStatus: number;
  requestId?: string;
}

async function requestInstallationToken(config: GitHubAppConfig, fetchImpl: typeof fetch, nowMs: number, cacheResult = true): Promise<GitHubInstallationTokenResult> {
  const startedAt = Date.now();
  let jwt: string;
  try {
    jwt = await createGitHubAppJwtForConfig(config, nowMs);
  } catch (error) {
    if (error instanceof GitHubApiError && error.diagnosticDetails) throw error;
    const code = error instanceof Error && /private key/iu.test(error.message) ? 'invalid_private_key' : 'jwt_invalid';
    throw new GitHubApiError('configuration', 'GitHub App JWT signing failed', undefined, undefined, {
      operation: 'create_app_jwt', stage: 'jwt_signing', timestamp: new Date().toISOString(), durationMs: Date.now() - startedAt,
      code, githubErrorMessage: safeDiagnosticText(error instanceof Error ? error.message : String(error)),
    });
  }
  const endpoint = `${config.apiUrl}/app/installations/${encodeURIComponent(config.installationId)}/access_tokens`;
  let response: Response;
  try {
    response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { authorization: `Bearer ${jwt}`, accept: 'application/vnd.github+json', 'content-type': 'application/json', 'user-agent': githubUserAgent },
      body: JSON.stringify({ repositories: [config.repo] }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    throw networkError('create_installation_token', 'installation_token', error, startedAt);
  }
  if (!response.ok) throw await responseError(response, 'GitHub installation token request', 'installation_token', startedAt);
  let body: InstallationTokenResponse;
  try {
    body = await response.json() as InstallationTokenResponse;
  } catch {
    throw new GitHubApiError('invalid_response', 'GitHub installation token response is invalid', response.status, undefined, {
      operation: 'create_installation_token', stage: 'installation_token', timestamp: new Date().toISOString(),
      durationMs: Date.now() - startedAt, code: 'unknown_github_error', requestId: safeDiagnosticText(response.headers.get('x-github-request-id'), 120),
    });
  }
  if (typeof body.token !== 'string' || !body.token || typeof body.expires_at !== 'string') {
    throw new GitHubApiError('invalid_response', 'GitHub installation token response is incomplete', response.status, undefined, {
      operation: 'create_installation_token', stage: 'installation_token', timestamp: new Date().toISOString(),
      durationMs: Date.now() - startedAt, code: 'unknown_github_error', requestId: safeDiagnosticText(response.headers.get('x-github-request-id'), 120),
    });
  }
  const expiresAtMs = Date.parse(body.expires_at);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
    throw new GitHubApiError('invalid_response', 'GitHub installation token expiry is invalid', response.status, undefined, {
      operation: 'create_installation_token', stage: 'installation_token', timestamp: new Date().toISOString(),
      durationMs: Date.now() - startedAt, code: 'unknown_github_error', requestId: safeDiagnosticText(response.headers.get('x-github-request-id'), 120),
    });
  }
  const permissions = body.permissions && typeof body.permissions === 'object' ? Object.fromEntries(
    Object.entries(body.permissions as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
  ) : {};
  const repositories = Array.isArray(body.repositories) ? body.repositories.flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const value = item as Record<string, unknown>;
    return typeof value.full_name === 'string' ? [{ fullName: value.full_name, ...(typeof value.id === 'number' ? { id: value.id } : {}) }] : [];
  }) : [];
  if (cacheResult) cachedToken = { cacheKey: cacheKey(config), token: body.token, expiresAtMs };
  return {
    token: body.token,
    expiresAt: body.expires_at,
    expiresAtMs,
    permissions,
    repositories,
    ...(typeof body.repository_selection === 'string' ? { repositorySelection: body.repository_selection } : {}),
    responseStatus: response.status,
    requestId: safeDiagnosticText(response.headers.get('x-github-request-id'), 120),
  };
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
  if (tokenRequest?.cacheKey === key) return (await tokenRequest.promise).token;
  const promise = requestInstallationToken(config, fetchImpl, nowMs).finally(() => {
    if (tokenRequest?.promise === promise) tokenRequest = null;
  });
  tokenRequest = { cacheKey: key, promise };
  return (await promise).token;
}

interface GitHubRepositoryResponse {
  full_name?: unknown;
  html_url?: unknown;
  default_branch?: unknown;
  permissions?: unknown;
}

interface GitHubWorkflowResponse {
  id?: unknown;
  name?: unknown;
  path?: unknown;
  state?: unknown;
  html_url?: unknown;
}

export interface GitHubPreflightResult {
  ok: boolean;
  dispatchEnabled: boolean;
  appId?: string;
  installationId?: string;
  repository?: { fullName: string; url?: string; permissions: Record<string, boolean> };
  workflow?: { id: string; path: string; state?: string; url?: string; workflowDispatch: boolean };
  installationToken?: { responseStatus: number; expiresAt: string; repositorySelection?: string; repositories: string[]; permissions: Record<string, string>; requestId?: string };
  diagnostic?: GitHubApiDiagnostic;
}

async function readJsonResponse<T>(response: Response): Promise<T> {
  return await response.json() as T;
}

function toBooleanPermissions(value: unknown): Record<string, boolean> {
  if (!value || typeof value !== 'object') return {};
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, permission]) => [key, permission === true || permission === 'write' || permission === 'admin'])) as Record<string, boolean>;
}

function preflightFailure(error: unknown, fallbackStage: GitHubDiagnosticStage, startedAt: number): GitHubPreflightResult {
  if (error instanceof GitHubApiError && error.diagnosticDetails) {
    return { ok: false, dispatchEnabled: false, diagnostic: error.diagnosticDetails };
  }
  const diagnostic: GitHubApiDiagnostic = {
    operation: 'github_preflight',
    stage: fallbackStage,
    timestamp: new Date().toISOString(),
    durationMs: Math.max(0, Date.now() - startedAt),
    code: error instanceof GitHubApiError ? diagnosticCode(error.category, fallbackStage)
      : error instanceof Error ? configurationDiagnosticCode(error.message, fallbackStage) : 'unknown_github_error',
    ...(error instanceof GitHubApiError && error.status === undefined ? {} : { httpStatus: error instanceof GitHubApiError ? error.status : undefined }),
    ...(error instanceof Error ? { githubErrorMessage: safeDiagnosticText(error.message) } : {}),
  };
  return { ok: false, dispatchEnabled: false, diagnostic };
}

export async function runGitHubPreflight(env: Env, fetchImpl: typeof fetch = fetch, nowMs = Date.now()): Promise<GitHubPreflightResult> {
  const startedAt = Date.now();
  let config: GitHubAppConfig | null = null;
  let currentStage: GitHubDiagnosticStage = 'jwt_signing';
  try {
    config = getGitHubAppConfig(env, { allowDisabled: true });
    if (!config) return { ok: false, dispatchEnabled: false, diagnostic: {
      operation: 'github_preflight', stage: 'jwt_signing', timestamp: new Date().toISOString(), durationMs: Date.now() - startedAt, code: 'unknown_github_error',
      githubErrorMessage: 'GitHub App configuration is not available',
    } };
    currentStage = 'installation_token';
    const tokenResult = await requestInstallationToken(config, fetchImpl, nowMs, false);
    const expectedFullName = `${config.owner}/${config.repo}`;
    if (tokenResult.repositories.length > 0 && !tokenResult.repositories.some((item) => item.fullName === expectedFullName)) {
      throw new GitHubApiError('forbidden', 'GitHub installation token does not include the configured repository', undefined, undefined, {
        operation: 'check_installation_repository', stage: 'installation_token', timestamp: new Date().toISOString(), durationMs: Date.now() - startedAt, code: 'installation_token_forbidden',
      });
    }
    const headers = { authorization: `Bearer ${tokenResult.token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': githubUserAgent };
    currentStage = 'repository_access';
    const repositoryEndpoint = `${config.apiUrl}/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}`;
    let repositoryResponse: Response;
    try { repositoryResponse = await fetchImpl(repositoryEndpoint, { headers }); }
    catch (error) { throw networkError('read_repository', 'repository_access', error, startedAt); }
    if (!repositoryResponse.ok) throw await responseError(repositoryResponse, 'GitHub repository access', 'repository_access', startedAt);
    const repositoryBody = await readJsonResponse<GitHubRepositoryResponse>(repositoryResponse);
    if (repositoryBody.full_name !== expectedFullName) {
      throw new GitHubApiError('invalid_response', 'GitHub repository identity does not match configuration', repositoryResponse.status, undefined, {
        operation: 'read_repository', stage: 'repository_access', timestamp: new Date().toISOString(), durationMs: Date.now() - startedAt, code: 'repository_access_forbidden',
        requestId: safeDiagnosticText(repositoryResponse.headers.get('x-github-request-id'), 120),
      });
    }
    if (repositoryBody.default_branch !== undefined && repositoryBody.default_branch !== config.ref) {
      throw new GitHubApiError('bad_request', 'GitHub repository default branch does not match configuration', repositoryResponse.status, undefined, {
        operation: 'check_repository_default_branch', stage: 'repository_access', timestamp: new Date().toISOString(), durationMs: Date.now() - startedAt, code: 'repository_access_forbidden',
        requestId: safeDiagnosticText(repositoryResponse.headers.get('x-github-request-id'), 120),
      });
    }
    currentStage = 'workflow_access';
    const workflowEndpoint = `${config.apiUrl}/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}/actions/workflows/${encodeURIComponent(config.workflow)}`;
    let workflowResponse: Response;
    try { workflowResponse = await fetchImpl(workflowEndpoint, { headers }); }
    catch (error) { throw networkError('read_workflow', 'workflow_access', error, startedAt); }
    if (!workflowResponse.ok) throw await responseError(workflowResponse, 'GitHub workflow access', 'workflow_access', startedAt);
    const workflowBody = await readJsonResponse<GitHubWorkflowResponse>(workflowResponse);
    const workflowPath = typeof workflowBody.path === 'string' ? workflowBody.path : `.github/workflows/${config.workflow}`;
    const contentPath = workflowPath.split('/').map((segment) => encodeURIComponent(segment)).join('/');
    const contentEndpoint = `${config.apiUrl}/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}/contents/${contentPath}?ref=${encodeURIComponent(config.ref)}`;
    let contentResponse: Response;
    try { contentResponse = await fetchImpl(contentEndpoint, { headers }); }
    catch (error) { throw networkError('read_workflow_content', 'workflow_access', error, startedAt); }
    if (!contentResponse.ok) throw await responseError(contentResponse, 'GitHub workflow content access', 'workflow_access', startedAt);
    const contentBody = await readJsonResponse<{ content?: unknown; encoding?: unknown }>(contentResponse);
    const decodedWorkflow = typeof contentBody.content === 'string' && contentBody.encoding === 'base64' ? atob(contentBody.content.replace(/\s+/gu, '')) : '';
    const workflowDispatch = /(^|\n)\s*workflow_dispatch\s*:/u.test(decodedWorkflow);
    const repositoryPermissions = toBooleanPermissions(repositoryBody.permissions);
    const actionsWrite = tokenResult.permissions.actions === 'write' || repositoryPermissions.actions === true;
    if (!actionsWrite) {
      throw new GitHubApiError('forbidden', 'GitHub App installation token lacks Actions write permission', undefined, undefined, {
        operation: 'check_actions_permission', stage: 'workflow_access', timestamp: new Date().toISOString(), durationMs: Date.now() - startedAt, code: 'actions_permission_denied',
      });
    }
    if (!workflowDispatch) {
      throw new GitHubApiError('bad_request', 'Workflow does not declare workflow_dispatch', workflowResponse.status, undefined, {
        operation: 'check_workflow_dispatch', stage: 'workflow_access', timestamp: new Date().toISOString(), durationMs: Date.now() - startedAt, code: 'workflow_access_forbidden',
      });
    }
    return {
      ok: true,
      dispatchEnabled: env.GITHUB_ACTIONS_DISPATCH_ENABLED === 'true',
      appId: config.appId,
      installationId: config.installationId,
      installationToken: {
        responseStatus: tokenResult.responseStatus,
        expiresAt: tokenResult.expiresAt,
        ...(tokenResult.repositorySelection ? { repositorySelection: tokenResult.repositorySelection } : {}),
        repositories: tokenResult.repositories.map((item) => item.fullName),
        permissions: tokenResult.permissions,
        requestId: tokenResult.requestId,
      },
      repository: { fullName: expectedFullName, ...(typeof repositoryBody.html_url === 'string' ? { url: repositoryBody.html_url } : {}), permissions: repositoryPermissions },
      workflow: {
        id: typeof workflowBody.id === 'number' || typeof workflowBody.id === 'string' ? String(workflowBody.id) : config.workflow,
        path: workflowPath,
        ...(typeof workflowBody.state === 'string' ? { state: workflowBody.state } : {}),
        ...(typeof workflowBody.html_url === 'string' ? { url: workflowBody.html_url } : {}),
        workflowDispatch,
      },
    };
  } catch (error) {
    const failed = preflightFailure(error, currentStage, startedAt);
    return { ...failed, ...(config ? { appId: config.appId, installationId: config.installationId, dispatchEnabled: env.GITHUB_ACTIONS_DISPATCH_ENABLED === 'true' } : {}) };
  }
}

export function invalidateGitHubInstallationToken(): void {
  cachedToken = null;
}

export function resetGitHubAppAuthCache(): void {
  cachedToken = null;
  tokenRequest = null;
  importedKey = null;
}
