import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { getPlatformProxy, unstable_splitSqlQuery, type PlatformProxy } from 'wrangler';
import {
  buildManualRuleYearSnapshot,
  parseManualRuleYearSnapshot,
  validateManualRuleYearSelection,
} from '../src/article-organizer-rule-library';
import {
  readOrganizerRuleYearControl,
  restoreOrganizerManualRuleYear,
  setOrganizerManualRuleYear,
} from '../src/article-organizer';
import type { Env } from '../src/domain';

describe('manual annual rule year control', () => {
  it('round-trips an explicit selection without inventing a year', () => {
    const snapshot = buildManualRuleYearSnapshot({
      year: 2026,
      effectiveIssue: 364,
      selectedAt: '2026-12-28T00:00:00.000Z',
      selectedBy: 'admin',
      version: 'manual-fixture',
      source: 'manual',
    });
    expect(parseManualRuleYearSnapshot(snapshot)).toEqual(snapshot);
    expect(parseManualRuleYearSnapshot({ ...snapshot, year: 2027 })).toBeDefined();
    expect(() => validateManualRuleYearSelection(2026, 0)).toThrow('规则生效期号无效');
    expect(() => validateManualRuleYearSelection(2026, 10000)).toThrow('规则生效期号无效');
  });

  let platform: PlatformProxy<Env> | undefined;
  let env: Env;

  beforeAll(async () => {
    platform = await getPlatformProxy<Env>({
      configPath: fileURLToPath(new URL('../wrangler.admin-local.toml', import.meta.url)),
      persist: false,
      remoteBindings: false,
    });
    env = platform.env;
    const directory = new URL('../migrations/', import.meta.url);
    for (const file of (await readdir(directory)).filter((name) => name.endsWith('.sql')).sort()) {
      await env.DB.batch(unstable_splitSqlQuery(await readFile(new URL(file, directory), 'utf8')).map((sql) => env.DB.prepare(sql)));
    }
  }, 30_000);

  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM article_organizer_rule_versions WHERE change_reason IN ('手动切换规则年度','恢复年度规则配置')").run();
  });

  afterAll(async () => {
    await platform?.dispose();
  });

  it('uses the verified LotteryManager 2026 mapping and does not offer an unconfigured 2027 mapping', async () => {
    const control = await readOrganizerRuleYearControl(env);
    expect(control.currentYear).toBe(2026);
    expect(control.explicit).toBe(false);
    expect(control.candidates).toContain(2026);
    expect(control.candidates).not.toContain(2027);
    await expect(setOrganizerManualRuleYear(env, { year: 2027, effectiveIssue: 1, actor: 'admin' }))
      .rejects.toThrow('完整且已核验的生肖映射');
  });

  it('records a manual switch and restores an old version without rewriting organizer records', async () => {
    const before = await env.DB.prepare('SELECT COUNT(*) AS count FROM article_organizer_records').first<{ count: number }>();
    const selected = await setOrganizerManualRuleYear(env, { year: 2026, effectiveIssue: 364, actor: 'admin-a' });
    expect(selected).toMatchObject({ currentYear: 2026, effectiveIssue: 364, explicit: true, selectedBy: 'admin-a' });

    const second = await setOrganizerManualRuleYear(env, { year: 2026, effectiveIssue: 365, actor: 'admin-b' });
    expect(second.effectiveIssue).toBe(365);
    const oldVersion = second.history.find((entry) => entry.effectiveIssue === 364);
    expect(oldVersion).toBeDefined();

    const restored = await restoreOrganizerManualRuleYear(env, oldVersion!.id, 'admin-c');
    expect(restored).toMatchObject({ currentYear: 2026, effectiveIssue: 364, explicit: true, selectedBy: 'admin-c' });
    expect(restored.history.length).toBe(3);
    const after = await env.DB.prepare('SELECT COUNT(*) AS count FROM article_organizer_records').first<{ count: number }>();
    expect(after?.count).toBe(before?.count);
  });
});
