import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateIssue, resolveIssue } from '../src/current-issue.js';

test('resolves current issue from Chinese issue labels', () => {
  assert.equal(resolveIssue('341期开心特码'), 341);
  assert.equal(resolveIssue('Issue No. 342'), 342);
  assert.equal(resolveIssue('没有期数'), undefined);
});

test('accepts only the configured issue and keeps unknown content pending', () => {
  assert.equal(evaluateIssue({ currentIssue: 341, detectedIssue: 341, requireCurrentIssue: true }).accepted, true);
  assert.equal(evaluateIssue({ currentIssue: 341, detectedIssue: 334, requireCurrentIssue: true }).reason, 'issue-mismatch');
  assert.equal(evaluateIssue({ currentIssue: 341, requireCurrentIssue: true }).reason, 'unknown-content-issue');
  assert.equal(evaluateIssue({ requireCurrentIssue: true }).reason, 'missing-current-issue');
});
