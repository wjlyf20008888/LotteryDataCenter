import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('fixture workflow is manual-only, independently gated, and never uses the normal collector token', async () => {
  const workflow = await readFile(new URL('../../../.github/workflows/collector-preview-fixture.yml', import.meta.url), 'utf8');
  assert.match(workflow, /workflow_dispatch:/);
  assert.doesNotMatch(workflow, /^\s+(push|schedule|pull_request):/mu);
  assert.match(workflow, /environment:\s+collector-preview/);
  assert.match(workflow, /timeout-minutes:\s+15/);
  assert.match(workflow, /COLLECTOR_FIXTURE_ENABLED/);
  assert.match(workflow, /COLLECTOR_FIXTURE_TOKEN/);
  assert.match(workflow, /vars\.COLLECTOR_API_BASE_URL/);
  assert.doesNotMatch(workflow, /COLLECTOR_INGEST_TOKEN/);
  assert.doesNotMatch(workflow, /collector-preview\.yml/);
  assert.doesNotMatch(workflow, /collector-production\.yml/);
  assert.match(workflow, /contents:\s*read/);
  assert.match(workflow, /COLLECTOR_MAX_TASKS/);
});
