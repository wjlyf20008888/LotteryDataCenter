import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

describe('official resource monitor authentication boundary', () => {
  it('uses the monitor DPAPI file and has no Wrangler OAuth fallback', async () => {
    const source = await readFile(new URL('../scripts/import-official-d1-usage.mjs', import.meta.url), 'utf8');
    expect(source).toContain('monitor-token.dpapi');
    expect(source).toContain('function readMonitorToken()');
    expect(source).toContain('const token = readMonitorToken();');
    expect(source).toContain('deploy-token.dpapi');
    expect(source).not.toContain('oauth_token');
    expect(source).not.toContain('readWranglerOAuthToken');
    expect(source).not.toContain('完成本机 Wrangler login');
  });

  it('keeps the official import read-only unless explicit cache writing is requested', async () => {
    const source = await readFile(new URL('../scripts/import-official-d1-usage.mjs', import.meta.url), 'utf8');
    expect(source).toContain("const write = process.argv.includes('--write-preview');");
    expect(source).toContain("const verifyOnly = process.argv.includes('--verify-auth');");
    expect(source).toContain('未指定 --write-preview，保持只读验证。');
    expect(source).toContain('缓存写入使用独立部署 DPAPI Token');
  });

  it('uses Account Analytics GraphQL for D1 and blocks cache writes when that capability fails', async () => {
    const source = await readFile(new URL('../scripts/import-official-d1-usage.mjs', import.meta.url), 'utf8');
    expect(source).toContain('d1AnalyticsAdaptiveGroups');
    expect(source).toContain("attempt('d1Graphql'");
    expect(source).toContain('result.statuses?.d1Graphql?.ok !== true');
  });

  it('keeps the Worker monitor independent from OAuth, DPAPI files and collection switches', async () => {
    const source = await readFile(new URL('../src/resource-monitor-scheduler.ts', import.meta.url), 'utf8');
    const index = (await readFile(new URL('../src/index.ts', import.meta.url), 'utf8')).replace(/\r\n/g, '\n');
    const config = await readFile(new URL('../wrangler.admin-preview.toml', import.meta.url), 'utf8');
    expect(source).toContain('CF_MONITOR_API_TOKEN');
    expect(source).toContain("RESOURCE_MONITOR_CRON = '*/30 * * * *'");
    expect(source).toContain('function shouldRunOfficialResourceMonitor');
    expect(index.replace(/\r\n/g, '\n')).toContain('await runOfficialResourceMonitor(env, now);');
    expect(index.replace(/\r\n/g, '\n')).toContain('shouldRunOfficialResourceMonitor(now)');
    expect(source).not.toContain('monitor-token.dpapi');
    expect(source).not.toContain('deploy-token.dpapi');
    expect(source).not.toContain('SCHEDULED_JOBS_ENABLED');
    expect(config).toContain('RESOURCE_MONITOR_ENABLED = "true"');
    expect(config).toContain('"*/5 * * * *"');
    expect(config).not.toContain('"*/30 * * * *"');
  });
});
