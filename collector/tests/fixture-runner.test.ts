import assert from 'node:assert/strict';
import test from 'node:test';
import { fixtureRunExitCode } from '../src/fixture-runner.js';

const task = { taskId: '1', executionMode: 'fixture' as const, fixtureId: 'sample-page-v1', leaseToken: 'lease', leaseExpiresAt: '2099-01-01T00:00:00.000Z', leaseGeneration: 1, sourceId: '1', columnId: '1', rulesVersion: 1 };
const result = (status: 'completed' | 'partial' | 'failed' | 'rejected') => ({ taskId: '1', runId: 'run-1', status });

test('fixture runner exits zero only when every task completes', () => {
  assert.equal(fixtureRunExitCode({ status: 'completed', tasks: [task], results: [result('completed')] }), 0);
  assert.equal(fixtureRunExitCode({ status: 'partial', tasks: [task], results: [result('partial')] }), 1);
  assert.equal(fixtureRunExitCode({ status: 'failed', tasks: [task], results: [result('failed')] }), 1);
  assert.equal(fixtureRunExitCode({ status: 'failed', tasks: [task], results: [result('rejected')] }), 1);
  assert.equal(fixtureRunExitCode({ status: 'running', tasks: [task], results: [] }), 1);
  assert.equal(fixtureRunExitCode({ status: 'partial', tasks: [task, { ...task, taskId: '2' }], results: [result('completed')] }), 1);
  assert.equal(fixtureRunExitCode({ status: 'partial', tasks: [task], results: [{ ...result('partial'), diagnostic: { stage: 'image-put', name: 'TypeError', code: 'ECONNRESET' } }] }), 1);
});
