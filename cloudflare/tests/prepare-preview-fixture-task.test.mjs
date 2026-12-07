import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  assertReadOnlyResult,
  buildWindowsCommandLine,
  buildWranglerInvocation,
  parseApplyArgs,
  parseWranglerOutput,
  runProcess,
} from '../scripts/Prepare-PreviewFixtureTask.mjs';

describe('Prepare-PreviewFixtureTask Windows executor', () => {
  it('builds a Windows cmd wrapper for npx.cmd without shell concatenation', () => {
    const invocation = buildWranglerInvocation('SELECT "中文";', {
      platform: 'win32',
      wranglerEntryPath: 'C:\\missing\\wrangler.js',
      comSpec: 'C:\\Windows\\System32\\cmd.exe',
    });
    expect(invocation.mode).toBe('cmd-wrapper');
    expect(invocation.command).toContain('cmd.exe');
    expect(invocation.args.slice(0, 2)).toEqual(['/d', '/c']);
    expect(invocation.args[2]).toContain('npx.cmd');
    expect(invocation.args[2]).toContain('中文');
    expect(invocation.shell).toBe(false);
    expect(invocation.windowsVerbatimArguments).toBe(true);
  });

  it('quotes Windows arguments and preserves UTF-8 text', () => {
    const commandLine = buildWindowsCommandLine('npx.cmd', ['wrangler', '--command', 'SELECT "澳门";']);
    expect(commandLine).toContain('npx.cmd');
    expect(commandLine).toContain('澳门');
    expect(commandLine).toContain('\\"');
  });

  it('passes stdin, captures stdout/stderr, and sends EOF', async () => {
    const result = await runProcess(process.execPath, ['-e', "let s='';process.stdin.setEncoding('utf8');process.stdin.on('data',c=>s+=c);process.stdin.on('end',()=>{process.stdout.write(s);process.stderr.write('stderr-ok')})"], { stdinText: '中文输入' });
    expect(result.code).toBe(0);
    expect(result.stdout).toBe('中文输入');
    expect(result.stderr).toBe('stderr-ok');
  });

  it('recognizes non-zero exit codes', async () => {
    await expect(runProcess(process.execPath, ['-e', "process.stderr.write('failed');process.exit(7)"])).rejects.toMatchObject({ code: 'PROCESS_EXIT_NONZERO' });
  });

  it('handles timeout and missing commands without retrying', async () => {
    await expect(runProcess(process.execPath, ['-e', 'setTimeout(()=>{},1000)'], { timeoutMs: 20 })).rejects.toMatchObject({ code: 'PROCESS_TIMEOUT' });
    await expect(runProcess('definitely-not-a-real-command-lottery', [])).rejects.toMatchObject({ code: 'PROCESS_START_FAILED' });
  });

  it('rejects help, empty, and invalid Wrangler output', () => {
    expect(() => parseWranglerOutput('[{"success":true}]')).not.toThrow();
    expect(() => parseWranglerOutput('Wrangler 4.0\nUsage: wrangler ...')).toThrow(/WRANGLER_HELP_OUTPUT/);
    expect(() => parseWranglerOutput('')).toThrow(/WRANGLER_EMPTY_OUTPUT/);
    expect(() => parseWranglerOutput('{not-json}')).toThrow(/WRANGLER_INVALID_JSON/);
  });

  it('rejects any unexpected database change during read-only preflight', () => {
    expect(() => assertReadOnlyResult([{ meta: { changed_db: false, changes: 0, rows_written: 0 } }])).not.toThrow();
    expect(() => assertReadOnlyResult([{ meta: { changed_db: true, changes: 1, rows_written: 1 } }])).toThrow(/READ_ONLY_VIOLATION/);
  });

  it('requires explicit confirmation before apply', () => {
    expect(parseApplyArgs([])).toBe(false);
    expect(() => parseApplyArgs(['--apply'])).toThrow(/CONFIRMATION_REQUIRED/);
    expect(parseApplyArgs(['--apply', '--confirm-preview-only'])).toBe(true);
  });

  it('can execute a local mock npx.cmd through cmd.exe on Windows', async () => {
    if (process.platform !== 'win32') return;
    const dir = await mkdtemp(join(tmpdir(), 'fixture-task-executor-'));
    const mock = join(dir, 'mock npx.cmd');
    try {
      await writeFile(mock, '@echo off\r\nnode -e "process.stdout.write(\'MOCK_NPX_OK \'+process.argv.slice(1).join(String.fromCharCode(32)))" %*\r\n', 'utf8');
      const invocation = buildWranglerInvocation('SELECT "测试";', {
        platform: 'win32',
        wranglerEntryPath: join(dir, 'missing-wrangler.js'),
        npxCommand: mock,
        comSpec: process.env.ComSpec,
      });
      const result = await runProcess(invocation.command, invocation.args, { windowsVerbatimArguments: invocation.windowsVerbatimArguments });
      expect(result.stdout).toContain('MOCK_NPX_OK');
      expect(result.stdout).toContain('测试');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
