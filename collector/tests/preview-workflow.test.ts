import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('preview workflow is manual-only and gated to the preview environment', async () => {
  const workflow = await readFile(new URL('../../../.github/workflows/collector-preview.yml', import.meta.url), 'utf8');
  assert.match(workflow, /workflow_dispatch:/);
  assert.doesNotMatch(workflow, /^\s+(push|schedule|pull_request):/mu);
  assert.match(workflow, /environment:\s+collector-preview/);
  assert.match(workflow, /timeout-minutes:\s+15/);
  assert.match(workflow, /COLLECTOR_PREVIEW_ENABLED/);
  assert.match(workflow, /COLLECTOR_INGEST_TOKEN/);
  assert.match(workflow, /lottery-data-center-preview\.liming12345688\.workers\.dev/);
  assert.match(workflow, /maxTasks.*1.*8|Maximum number of authorized preview tasks/s);
  assert.match(workflow, /permissions:\s*\n\s*contents:\s*read/);
  assert.doesNotMatch(workflow, /COLLECTOR_PRODUCTION_ENABLED/);
});
