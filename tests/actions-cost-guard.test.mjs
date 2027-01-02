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


test('optional Preview compression cannot extend the existing collector timeout budget', () => {
  for (const file of ['collector-preview.yml','collector-comments-preview.yml']) {
    const workflow = readWorkflow(file);
    assert.match(workflow, /^    timeout-minutes: 15$/m);
    assert.match(workflow, /IMAGE_VARIANT_JOB_START=\$\(date \+%s\)/);
    const optional = workflow.slice(workflow.indexOf('name: Check whether Preview compressed copies are missing'));
    assert.equal((optional.match(/continue-on-error: true/g) ?? []).length, 3);
    assert.equal((optional.match(/IMAGE_VARIANT_JOB_START >= 11 \* 60/g) ?? []).length, 2);
    assert.match(optional, /has_work=false/);
    assert.match(optional, /prepared=false/);
    assert.match(optional, /prepared=true/);
    assert.match(optional, /steps\.variant_encoder\.outputs\.prepared == 'true'/);
    assert.match(optional, /IMAGE_VARIANT_JOB_START >= 12 \* 60/);
    assert.match(optional, /--automatic --max-images 24 --max-seconds 80/);
    assert.equal((optional.match(/timeout-minutes: 1/g) ?? []).length, 2);
    assert.equal((optional.match(/timeout-minutes: 2/g) ?? []).length, 1);
  }
  const manual = readWorkflow('image-variants-preview.yml');
  assert.match(manual, /^on:\n  workflow_dispatch:/m);
  assert.doesNotMatch(manual, /^  (?:push|schedule|pull_request|workflow_run|repository_dispatch):/m);
  assert.match(manual, /github\.ref == 'refs\/heads\/main'/);
  assert.match(manual, /environment: collector-preview/);
  assert.match(manual, /permissions:\n  contents: read/);
});


test('manual compression evaluates the environment gate before checkout or credential use', () => {
  const workflow = readWorkflow('image-variants-preview.yml');
  assert.match(workflow, /^    if: github\.ref == 'refs\/heads\/main'$/m);
  assert.doesNotMatch(workflow, /^    if:.*COLLECTOR_PREVIEW_ENABLED/m);
  const steps = workflow.slice(workflow.indexOf('    steps:'));
  const gate = steps.slice(0, steps.indexOf('      - uses: actions/checkout'));
  assert.match(gate, /id: preview_gate/);
  assert.match(gate, /CONFIGURED_ENABLE_FLAG: \$\{\{ vars\.COLLECTOR_PREVIEW_ENABLED \}\}/);
  assert.match(gate, /if \[\[ "\$\{CONFIGURED_ENABLE_FLAG:-\}" != "true" \]\]; then/);
  assert.match(gate, /echo "enabled=false" >> "\$GITHUB_OUTPUT"\s+exit 0/);
  assert.match(gate, /echo "enabled=true" >> "\$GITHUB_OUTPUT"/);
  assert.doesNotMatch(gate, /secrets\.|COLLECTOR_INGEST_TOKEN|https?:\/\//);
  assert.equal((steps.match(/^        if: steps\.preview_gate\.outputs\.enabled == 'true'$/gm) ?? []).length, 3);
  for (const name of ['uses: actions/checkout@v4','name: Install only the pinned WebP encoder','name: Generate existing Preview image copies only']) {
    const step = steps.slice(steps.indexOf('      - ' + name));
    assert.match(step.split('\n').slice(0,2).join('\n'), /if: steps\.preview_gate\.outputs\.enabled == 'true'/);
  }
  assert.match(workflow, /^    timeout-minutes: 20$/m);
});
