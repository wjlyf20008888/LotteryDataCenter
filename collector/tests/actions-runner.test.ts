import assert from 'node:assert/strict';
import test from 'node:test';
import { actionsExitCode, parseMaxTasks, PREVIEW_CONTROL_PLANE_ORIGIN, readActionsRunnerConfig } from '../src/actions-runner.js';
import { ControlPlaneError, resolveControlPlaneUrl } from '../src/control-plane/client.js';

const baseEnv = {
  COLLECTOR_API_BASE_URL: 'https://collector.example.test',
  COLLECTOR_INGEST_TOKEN: 'test-token',
  COLLECTOR_PRODUCTION_ENABLED: 'true',
  COLLECTOR_DISPATCH_KEY: 'collector:1-2',
  COLLECTOR_MAX_TASKS: '8',
  GITHUB_RUN_ID: '123',
  GITHUB_RUN_ATTEMPT: '1',
};

test('production runner requires explicit HTTPS configuration and never falls back to defaults', () => {
  assert.throws(() => readActionsRunnerConfig({ ...baseEnv, COLLECTOR_API_BASE_URL: '' }), /COLLECTOR_API_BASE_URL is required/);
  assert.throws(() => readActionsRunnerConfig({ ...baseEnv, COLLECTOR_API_BASE_URL: 'http://localhost:8787' }), /HTTPS/);
  assert.throws(() => readActionsRunnerConfig({ ...baseEnv, COLLECTOR_PRODUCTION_ENABLED: 'false' }), /Exactly one/);
  assert.throws(() => readActionsRunnerConfig({ ...baseEnv, COLLECTOR_INGEST_TOKEN: '' }), /COLLECTOR_INGEST_TOKEN is required/);
});

test('production runner limits one batch to at most eight tasks', () => {
  assert.equal(parseMaxTasks(undefined), 8);
  assert.equal(parseMaxTasks('1'), 1);
  assert.equal(parseMaxTasks('8'), 8);
  assert.throws(() => parseMaxTasks('0'), /1 to 8/);
  assert.throws(() => parseMaxTasks('9'), /1 to 8/);
  assert.throws(() => parseMaxTasks('eight'), /1 to 8/);
  const config = readActionsRunnerConfig(baseEnv);
  assert.equal(config.maxTasks, 8);
  assert.equal(config.workerId, 'github-actions-123-1');
  assert.equal(config.dispatchKey, 'collector:1-2');
  assert.equal(config.runId, '123-1');
  assert.equal(config.mode, 'production');
});

test('preview runner requires the dedicated preview origin and explicit preview enablement', () => {
  const previewEnv = {
    ...baseEnv,
    COLLECTOR_API_BASE_URL: PREVIEW_CONTROL_PLANE_ORIGIN,
    COLLECTOR_PRODUCTION_ENABLED: 'false',
    COLLECTOR_PREVIEW_ENABLED: 'true',
  };
  const config = readActionsRunnerConfig(previewEnv);
  assert.equal(config.mode, 'preview');
  assert.throws(() => readActionsRunnerConfig({ ...previewEnv, COLLECTOR_API_BASE_URL: 'https://lottery-data-center.liming12345688.workers.dev' }), /approved Cloudflare preview origin/);
  assert.throws(() => readActionsRunnerConfig({ ...previewEnv, COLLECTOR_PREVIEW_ENABLED: 'false' }), /Exactly one/);
  assert.throws(() => readActionsRunnerConfig({ ...previewEnv, COLLECTOR_PRODUCTION_ENABLED: 'true' }), /Exactly one/);
});

test('control-plane grants cannot redirect the collector token to another origin', () => {
  const base = new URL('https://collector.example.test');
  assert.equal(resolveControlPlaneUrl(base, '/api/collector/images/grant'), 'https://collector.example.test/api/collector/images/grant');
  assert.throws(() => resolveControlPlaneUrl(base, 'https://evil.example.test/upload'), (error: unknown) => error instanceof ControlPlaneError && error.status === 502);
  assert.throws(() => resolveControlPlaneUrl(base, '//evil.example.test/upload'), (error: unknown) => error instanceof ControlPlaneError && error.status === 502);
});

test('partial and failed normal collector results return non-zero exit codes', () => {
  assert.equal(actionsExitCode([]), 0);
  assert.equal(actionsExitCode([{ status: 'completed' }]), 0);
  assert.equal(actionsExitCode([{ status: 'partial' }]), 1);
  assert.equal(actionsExitCode([{ status: 'failed' }]), 1);
  assert.equal(actionsExitCode([{ status: 'completed' }, { status: 'partial' }]), 1);
});
