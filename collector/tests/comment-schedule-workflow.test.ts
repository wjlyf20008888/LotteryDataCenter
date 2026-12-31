import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import test from 'node:test';

const workflowCandidates = [
  new URL('../../.github/workflows/collector-comments-preview.yml', import.meta.url),
  new URL('../../../.github/workflows/collector-comments-preview.yml', import.meta.url),
];

async function resolveWorkflowPath(): Promise<URL> {
  const existing: URL[] = [];
  for (const candidate of workflowCandidates) {
    try {
      await access(candidate);
      existing.push(candidate);
    } catch { /* The source and built layouts have different relative roots. */ }
  }
  if (existing.length !== 1) throw new Error(`Expected exactly one workflow path, found ${existing.length}`);
  return existing[0];
}

test('comment schedule keeps scheduled runs independent and leaves dedupe to the control plane', async () => {
  const workflow = await readFile(await resolveWorkflowPath(), 'utf8');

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
