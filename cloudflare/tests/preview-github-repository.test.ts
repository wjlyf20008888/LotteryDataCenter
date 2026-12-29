import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('Preview GitHub repository', () => {
  it('targets the transferred repository and its preview workflow', () => {
    const config = readFileSync(new URL('../wrangler.admin-preview.toml', import.meta.url), 'utf8');
    const workflow = readFileSync(new URL('../../.github/workflows/collector-preview.yml', import.meta.url), 'utf8');
    expect(config).toMatch(/^name\s*=\s*"lottery-data-center-preview"\s*$/mu);
    expect(config).toMatch(/^GITHUB_OWNER\s*=\s*"wjlyf20008888"\s*$/mu);
    expect(config).toMatch(/^GITHUB_REPO\s*=\s*"LotteryDataCenter"\s*$/mu);
    expect(config).toMatch(/^GITHUB_WORKFLOW_ID\s*=\s*"collector-preview\.yml"\s*$/mu);
    expect(config).toMatch(/^GITHUB_WORKFLOW_REF\s*=\s*"main"\s*$/mu);
    expect(workflow).toMatch(/^\s+workflow_dispatch\s*:/mu);
  });
});
