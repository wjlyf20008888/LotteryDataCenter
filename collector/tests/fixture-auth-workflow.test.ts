import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const workflowPath = new URL('../../../.github/workflows/collector-preview-fixture-auth.yml', import.meta.url);

test('fixture auth workflow is manual-only and preview-scoped', async () => {
  const workflow = await readFile(workflowPath, 'utf8');

  assert.match(workflow, /workflow_dispatch:\s*\{\}/);
  assert.match(workflow, /if:\s*github\.ref\s*==\s*['"]refs\/heads\/main['"]/);
  assert.match(workflow, /environment:\s*collector-preview/);
  assert.match(workflow, /secrets\.COLLECTOR_FIXTURE_TOKEN/);
  assert.match(workflow, /https:\/\/lottery-data-center-preview\.liming12345688\.workers\.dev/);
  assert.match(workflow, /redirect:\s*['"]error['"]/);
  assert.match(workflow, /AbortController/);
  assert.match(workflow, /timeout-minutes:\s*5/);
  assert.match(workflow, /permissions:\s*\{\}/);

  for (const forbiddenTrigger of ['push:', 'schedule:', 'pull_request:', 'workflow_run:', 'repository_dispatch:', 'workflow_call:']) {
    assert.doesNotMatch(workflow, new RegExp(`^\\s*${forbiddenTrigger.replace(':', '\\:')}`, 'm'));
  }

  for (const forbiddenReference of [
    'COLLECTOR_INGEST_TOKEN',
    'COLLECTOR_API_TOKEN',
    'COLLECTOR_PREVIEW_ENABLED',
    'COLLECTOR_FIXTURE_ENABLED',
    'collector:fixture',
    '/tasks/claim',
    '/runs/start',
    'admin-cpu-lottery-data-center-preview',
    'production',
    'Authorization',
  ]) {
    assert.doesNotMatch(workflow, new RegExp(forbiddenReference.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'));
  }

  assert.doesNotMatch(workflow, /inputs:/);
  assert.doesNotMatch(workflow, /console\.log\([^)]*(process\.env\.COLLECTOR_FIXTURE_TOKEN|\bsignature\b)/i);
});
