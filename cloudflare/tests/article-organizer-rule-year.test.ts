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
  readOrganizerRulePeriod,
  resolveOrganizerRulePeriod,
  readOrganizerVerificationContext,
  restoreOrganizerManualRuleYear,
  setOrganizerManualRuleYear,
} from '../src/article-organizer';
import { LOTTERY_ID, nowIso, type Env } from '../src/domain';
import { hashAdminPassword } from '../src/admin-password';
import worker from '../src/index';
import { persistDrawResult } from '../src/draw-persistence';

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

  it('keeps January 2027 on documented 2026 mapping and respects explicit calendar-period boundaries', async () => {
    const control = await readOrganizerRuleYearControl(env);
    const period = { issueYear: 2027, issueNo: 1, effectiveDate: '2027-01-01' };
    const selection = resolveOrganizerRulePeriod(control, period);
    expect(selection).toMatchObject({ ruleYear: 2026, ruleVersion: 'lotterymanager-2026-reference' });
    const attributes = await readOrganizerVerificationContext(env, period);
    expect(attributes.activeYear).toBe(2026);
    expect(attributes.numberAttributes).toHaveLength(49);
    expect(attributes.numberAttributes.every(row => row.statuses.生肖 === 'verified' && row.statuses.波色 === 'verified')).toBe(true);

    const later = { ...control, candidates: [2026, 2027], history: [{
      id: 2, version: 'manual-future', year: 2027, effectiveIssueYear: 2027, effectiveIssue: 32,
      changedBy: 'admin', changedAt: '2027-01-01T00:00:00Z', changeReason: 'manual',
    }] };
    expect(resolveOrganizerRulePeriod(later, period).ruleYear).toBe(2026);
    expect(resolveOrganizerRulePeriod(later, { issueYear: 2026, issueNo: 365 }).ruleYear).toBe(2026);
    expect(resolveOrganizerRulePeriod(later, { issueYear: 2027, issueNo: 32 }).ruleYear).toBe(2027);

    await persistDrawResult(env.DB, { lotteryId: LOTTERY_ID, issueYear: 2027, issueNo: 1, drawDate: '2027-01-01',
      numbers: [1,2,3,4,5,6,49], source: 'test:annual', ruleYear: 2026, ruleVersion: 'lotterymanager-2026-reference' });
    expect(await readOrganizerRulePeriod(env, period, later)).toMatchObject({ ruleYear: 2026, source: 'recorded' });
    expect(await readOrganizerRulePeriod(env, { ...period, issueNo: 32 }, later)).toMatchObject({ ruleYear: 2027, source: 'manual' });
  });

  it('renders 2027-001 with the recorded 2026 mapping through the authenticated local worker page', async () => {
    const origin = 'https://rule-year-test.invalid';
    const password = 'local-only-test-password';
    const pepper = '08'.repeat(32), salt = '12'.repeat(16);
    const bindings = { ...env, ADMIN_PASSWORD_PEPPER: pepper, ADMIN_ALLOWED_ORIGINS: origin };
    await env.DB.prepare("INSERT INTO admin_users(username,password_salt,password_hash,created_at) VALUES('rule-year-test',?,?,?)")
      .bind(salt, await hashAdminPassword(password, salt, pepper), nowIso()).run();
    await persistDrawResult(env.DB, { lotteryId: LOTTERY_ID, issueYear: 2027, issueNo: 1, drawDate: '2027-01-01',
      numbers: [1,2,3,4,5,6,49], source: 'test:annual', ruleYear: 2026, ruleVersion: 'lotterymanager-2026-reference' });
    const challenge = await worker.fetch(new Request(origin + '/admin/login'), bindings);
    const csrf = (await challenge.text()).match(/name="csrf" value="([a-f0-9]{64})"/)?.[1];
    const challengeCookie = challenge.headers.get('set-cookie')?.split(';')[0];
    expect(csrf && challengeCookie).toBeTruthy();
    const login = await worker.fetch(new Request(origin + '/admin/login', {
      method: 'POST', headers: { origin, cookie: challengeCookie!, 'cf-connecting-ip': '192.0.2.1' },
      body: new URLSearchParams({ username: 'rule-year-test', password, csrf: csrf! }),
    }), bindings);
    expect(login.status).toBe(303);
    const session = login.headers.get('set-cookie')?.split(';')[0];
    expect(session).toBeTruthy();
    const page = await worker.fetch(new Request(origin + '/admin/issues', { headers: { cookie: session! } }), bindings);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('2027-001');
    expect(html).toContain('开奖年度 2027；适用规则年度 2026（已记录规则绑定）');
    expect(html).toMatch(/number-ball wave-(red|green|blue)/);
    expect(html).toContain('管理生效规则年度');
  });

  it('records a manual switch and restores an old version without rewriting organizer records', async () => {
    const before = await env.DB.prepare('SELECT COUNT(*) AS count FROM article_organizer_records').first<{ count: number }>();
    const selected = await setOrganizerManualRuleYear(env, { year: 2026, effectiveIssueYear: 2026, effectiveIssue: 364, actor: 'admin-a' });
    expect(selected).toMatchObject({ currentYear: 2026, effectiveIssueYear: 2026, effectiveIssue: 364, explicit: true, selectedBy: 'admin-a' });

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
