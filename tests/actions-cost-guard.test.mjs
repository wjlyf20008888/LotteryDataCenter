import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

const directory = join(process.cwd(), '.github', 'workflows');
const readWorkflow = (name) => readFileSync(join(directory, name), 'utf8').replaceAll('\r\n', '\n');

function jobsOf(workflow) {
  const jobs = workflow.split(/^jobs:[ \t]*$/m)[1];
  assert.ok(jobs, 'Workflow must declare jobs');
  const headers = [...jobs.matchAll(/^  ([\w-]+):[ \t]*$/gm)];
  assert.ok(headers.length, 'Workflow must contain jobs');
  return headers.map((header, index) => ({
    name: header[1],
    body: jobs.slice(header.index, headers[index + 1]?.index ?? jobs.length),
  }));
}

test('all checked-in Actions jobs use a standard Linux runner and have a time limit', () => {
  const files = readdirSync(directory).filter((file) => /\.ya?ml$/.test(file));
  assert.ok(files.length > 0, 'Workflow files are required');
  for (const file of files) {
    for (const job of jobsOf(readWorkflow(file))) {
      assert.match(job.body, /^    runs-on: ubuntu-(?:latest|24\.04|22\.04)$/m, `${file}/${job.name}: standard Linux runner required`);
      const limit = job.body.match(/^    timeout-minutes: (\d+)$/m);
      assert.ok(limit && Number(limit[1]) >= 1 && Number(limit[1]) <= 60, `${file}/${job.name}: explicit timeout of at most 60 minutes required`);
      assert.doesNotMatch(job.body, /^    strategy:/m, `${file}/${job.name}: review matrix fan-out before adding it`);
    }
  }
});

test('preview remains manual, bounded, and grouped by dispatch key', () => {
  const workflow = readWorkflow('collector-preview.yml');
  assert.match(workflow, /^on:\n  workflow_dispatch:/m);
  assert.doesNotMatch(workflow, /^  (?:push|schedule|pull_request|workflow_run|repository_dispatch):/m);
  assert.match(workflow, /^  group: collector-preview-\$\{\{ inputs\.dispatchKey \|\| github\.run_id \}\}$/m);
  assert.match(workflow, /^  cancel-in-progress: false$/m);
  const jobs = jobsOf(workflow);
  assert.equal(jobs.length, 1);
  assert.match(jobs[0].body, /^    timeout-minutes: 15$/m);
  assert.match(workflow, /if ! \[\[ "\$\{CONFIGURED_MAX_TASKS:-\}" =~ \^\[1-8\]\$ \]\]/);
  assert.match(workflow, /name: Install dependencies\n        run: npm ci/);
  assert.match(workflow, /name: Build collector\n        run: npm run build/);
  assert.match(workflow, /run: npm run collector:run/);
});

test('only superseded pull-request baseline runs are cancelled', () => {
  const workflow = readWorkflow('baseline-guard.yml');
  assert.match(workflow, /group: baseline-guard-\$\{\{ github\.event_name == 'pull_request' && github\.ref \|\| github\.run_id \}\}/);
  assert.match(workflow, /cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}/);
  assert.match(workflow, /node --test tests\/baseline-invariants\.test\.mjs tests\/actions-cost-guard\.test\.mjs/);
});
