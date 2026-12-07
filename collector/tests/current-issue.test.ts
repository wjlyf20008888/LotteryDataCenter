import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateIssue, resolveIssue, resolveLatestIssue } from '../src/current-issue.js';

test('resolves current issue from Chinese issue labels', () => {
  assert.equal(resolveIssue('341期开心特码'), 341);
  assert.equal(resolveIssue('Issue No. 342'), 342);
  assert.equal(resolveIssue('https://tk.tutu.finance/aomen/2026/col/298/djyc.jpg'), 298);
  assert.equal(resolveIssue('没有期数'), undefined);
});

test('resolves the latest visible issue for multi-period text', () => {
  assert.equal(resolveLatestIssue('319期旧文\n340期旧文\n341期当前'), 341);
  assert.equal(resolveLatestIssue('https://tk.tutu.finance/aomen/2026/col/298/djyc.jpg'), 298);
});

test('accepts only the configured issue and keeps unknown content pending', () => {
  assert.equal(evaluateIssue({ currentIssue: 341, detectedIssue: 341, requireCurrentIssue: true }).accepted, true);
  assert.equal(evaluateIssue({ currentIssue: 341, detectedIssue: 334, requireCurrentIssue: true }).reason, 'issue-mismatch');
  assert.equal(evaluateIssue({ currentIssue: 341, requireCurrentIssue: true }).reason, 'unknown-content-issue');
  assert.equal(evaluateIssue({ requireCurrentIssue: true }).reason, 'missing-current-issue');
});
