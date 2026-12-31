import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { COMMENT_RUNNER_ORIGIN, commentPreflight, readCommentRunnerConfig } from '../../collector/src/comment-runner-preflight.mjs';
import { shouldRunOfficialResourceMonitor } from '../src/resource-monitor-scheduler';

const root = fileURLToPath(new URL('../../', import.meta.url));
const workflow = readFileSync(new URL('../../.github/workflows/collector-comments-preview.yml', import.meta.url), 'utf8');
const planStep = workflow.match(/id: plan[\s\S]*?node --experimental-strip-types --input-type=module <<'NODE'\r?\n([\s\S]*?)\r?\n          NODE/)?.[1];
if (!planStep) throw new Error('Missing workflow planning script');
const script = planStep.replace(/^          /gm, '');

function runPlan(now: string, created: string, extra: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'comment-schedule-'));
  try {
    const output = join(dir, 'output');
    const setup = `
      const RealDate = Date;
      globalThis.Date = class extends RealDate {
        constructor(...args) { super(...(args.length ? args : [${JSON.stringify(now)}])); }
        static now() { return RealDate.parse(${JSON.stringify(now)}); }
      };
      globalThis.fetch = async (url) => {
        if (url !== 'https://api.github.com/repos/test/repo/actions/runs/123') throw new Error('unexpected URL');
        return { ok: true, json: async () => ({ created_at: ${JSON.stringify(created)} }) };
      };
    `;
    const result = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', setup + script], {
      cwd: root, encoding: 'utf8', env: { ...process.env, EVENT_NAME: 'schedule', EVENT_SCHEDULE: '*/5 10-15 * * *',
        RUN_ID: '123', RUN_ATTEMPT: '1', GITHUB_REPOSITORY: 'test/repo', GITHUB_TOKEN: 'test-only',
        GITHUB_OUTPUT: output, ...extra },
    });
    let contents = '';
    try { contents = readFileSync(output, 'utf8'); } catch { /* failed before output */ }
    return { status: result.status, output: contents, stderr: result.stderr };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

describe('comment runner activation and queue boundaries', () => {
  it('uses one five-minute heartbeat while keeping resource monitoring on Beijing half-hours', () => {
    expect(shouldRunOfficialResourceMonitor(new Date('2026-12-31T00:00:00.000Z'))).toBe(true); // 08:00
    expect(shouldRunOfficialResourceMonitor(new Date('2026-12-31T00:05:00.000Z'))).toBe(false); // 08:05
    expect(shouldRunOfficialResourceMonitor(new Date('2026-12-31T00:30:00.000Z'))).toBe(true); // 08:30
    expect(shouldRunOfficialResourceMonitor(new Date('2026-12-31T15:00:00.000Z'))).toBe(true); // 23:00
  });

  it('uses the run creation anchor when the job starts after a slot boundary', () => {
    const within = runPlan('2026-12-30T10:09:59Z', '2026-12-30T10:05:01Z');
    expect(within.status).toBe(0);
    expect(within.output).toContain('key=comments:slot:2026-12-30T10:05:00.000Z');
    const delayed = runPlan('2026-12-30T10:20:00Z', '2026-12-30T10:05:01Z');
    expect(delayed.status).toBe(0);
    expect(delayed.output).toContain('key=comments:slot:2026-12-30T10:05:00.000Z');
    const expired = runPlan('2026-12-30T10:31:00Z', '2026-12-30T10:05:01Z');
    expect(expired.status).toBe(0);
    expect(expired.output).toBe('run=false\n');
    const invalid = runPlan('2026-12-30T10:10:00Z', 'invalid');
    expect(invalid.status).not.toBe(0);
    expect(invalid.output).toBe('');
    for (const created of ['2026-12-30T10:40:01Z', '2026-12-30T09:59:59Z']) {
      expect(runPlan('2026-12-30T10:10:00Z', created).output).toBe('run=false\n');
    }
    expect(runPlan('2026-12-30T00:01:00Z', '2026-12-29T23:40:01Z', { EVENT_SCHEDULE: '*/20 16-23 * * *' }).output)
      .toContain('key=comments:slot:2026-12-29T23:40:00.000Z');
    expect(runPlan('2026-12-30T10:01:00Z', '2026-12-30T09:50:01Z', { EVENT_SCHEDULE: '*/10 0-9 * * *' }).output)
      .toContain('key=comments:slot:2026-12-30T09:50:00.000Z');
    expect(runPlan('2026-12-30T16:01:00Z', '2026-12-30T15:55:01Z').output)
      .toContain('key=comments:slot:2026-12-30T15:55:00.000Z');
  });

  it('fails closed without metadata credentials and rejects scheduled reruns', () => {
    expect(runPlan('2026-12-30T10:05:01Z', '2026-12-30T10:05:00Z', { GITHUB_TOKEN: '' }).status).not.toBe(0);
    expect(runPlan('2026-12-30T10:05:01Z', '2026-12-30T10:05:00Z', { RUN_ATTEMPT: '2' }).output).toBe('run=false\n');
    const manual = runPlan('2026-12-30T10:05:01Z', 'invalid', { EVENT_NAME: 'workflow_dispatch', SOURCE_ID: '1', COLUMN_ID: '2', GITHUB_TOKEN: '' });
    expect(manual.status).toBe(0);
    expect(manual.output).toContain('key=comments:manual:123');
    expect(workflow).toContain('current = plan.run && plan.key === process.env.PLANNED_KEY');
    expect(workflow).toContain('if: steps.freshness.outputs.current == \'true\'');
  });

  it('accepts only canonical scheduled boundaries and matching manual keys', () => {
    const env = { COMMENT_RUNNER_ENABLED: 'true', COLLECTOR_API_BASE_URL: COMMENT_RUNNER_ORIGIN,
      COLLECTOR_INGEST_TOKEN: 'test', COMMENT_RUNNER_TRIGGER: 'scheduled',
      COMMENT_RUNNER_SLOT_KEY: 'comments:slot:2026-12-30T10:05:00.000Z' };
    expect(readCommentRunnerConfig(env).trigger).toBe('scheduled');
    for (const key of ['comments:slot:2026-12-30T00:05:00.000Z', 'comments:slot:2026-02-30T10:05:00.000Z',
      'comments:slot:2026-12-30T10:05:01.000Z', 'comments:manual:123', 'comments:slot:garbage']) {
      expect(() => readCommentRunnerConfig({ ...env, COMMENT_RUNNER_SLOT_KEY: key })).toThrow('invalid_slot_key');
    }
    expect(() => readCommentRunnerConfig({ ...env, COMMENT_RUNNER_TRIGGER: 'manual',
      COMMENT_RUNNER_SLOT_KEY: 'comments:manual:abc' })).toThrow('invalid_slot_key');
  });

  it('rejects inconsistent or duplicate preflight targets before collection', async () => {
    const config = { token: 'test', trigger: 'scheduled' as const, slotKey: 'comments:slot:2026-12-30T10:05:00.000Z', workerId: 'test' };
    const target = { sourceId: 1, columnId: 2 };
    for (const payload of [
      { enabled: false, hasWork: true, targets: [target] },
      { enabled: true, hasWork: false, targets: [target] },
      { enabled: true, hasWork: true, targets: [target, target] },
    ]) {
      const fetchImpl = (async () => Response.json({ ok: true, ...payload })) as typeof fetch;
      await expect(commentPreflight(config, fetchImpl)).rejects.toThrow('invalid_preflight_response');
    }
  });
});
