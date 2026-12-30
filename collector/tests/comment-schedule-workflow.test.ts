import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const workflowPath = new URL('../../.github/workflows/collector-comments-preview.yml', import.meta.url);

test('comment schedule keeps scheduled runs independent and leaves dedupe to the control plane', async () => {
  const workflow = await readFile(workflowPath, 'utf8');

  assert.deepEqual(
    [...workflow.matchAll(/^    - cron: '([^']+)'$/gm)].map((match) => match[1]),
    ['*/20 16-23 * * *', '*/10 0-9 * * *', '*/5 10-15 * * *'],
  );
  assert.match(workflow, /^  workflow_dispatch:/m);
  assert.doesNotMatch(workflow, /^\s+(push|pull_request|pull_request_target|workflow_run|repository_dispatch):/mu);
  assert.match(workflow, /github\.event_name == 'schedule' && vars\.COMMENT_RUNNER_SCHEDULE_ENABLED == 'true'/);
  assert.match(workflow, /^      group: collector-comments-preview-\$\{\{ github\.run_id \}\}$/m);
  assert.doesNotMatch(workflow, /^      group: collector-comments-preview$/m);
  assert.match(workflow, /D1\/Worker claim and/);
  assert.match(workflow, /lease remain the authoritative idempotency guard/);
  assert.match(workflow, /persisted/);
  assert.match(workflow, /Worker cursor/);
  assert.match(workflow, /environment: collector-preview/);
  assert.match(workflow, /COLLECTOR_INGEST_TOKEN/);
  assert.doesNotMatch(workflow, /pull_request_target[\s\S]*COLLECTOR_INGEST_TOKEN/);
});
