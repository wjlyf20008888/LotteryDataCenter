import { describe, expect, it } from 'vitest';
import { resolveCurrentIssue } from '../src/current-issue';

const env = { CURRENT_ISSUE_API_URL: 'https://issue.example.test/latest', WORKER_ENVIRONMENT: 'preview' as const };

function feed(expectValue: string, openTime: string): typeof fetch {
  return async () => new Response(JSON.stringify([{ expect: expectValue, openTime }]), { status: 200, headers: { 'content-type': 'application/json' } });
}

describe('active collection issue resolution', () => {
  it('targets the next issue when the latest completed draw is from yesterday', async () => {
    const result = await resolveCurrentIssue(env, new Date('2026-12-16T08:00:00+08:00'), feed('2026349', '2026-12-15 21:32:32'));
    expect(result).toMatchObject({ latestDrawIssue: 349, targetIssue: 350, basis: 'next-scheduled-after-latest-draw' });
  });

  it('still targets the next issue when the feed has already confirmed today\'s draw', async () => {
    const result = await resolveCurrentIssue(env, new Date('2026-12-16T22:00:00+08:00'), feed('2026350', '2026-12-16 21:36:00'));
    expect(result).toMatchObject({ latestDrawIssue: 350, targetIssue: 351, basis: 'next-scheduled-after-latest-draw' });
  });

  it('fails closed when the feed claims a draw in the future', async () => {
    await expect(resolveCurrentIssue(env, new Date('2026-12-16T20:00:00+08:00'), feed('2026350', '2026-12-16 21:36:00'))).resolves.toBeUndefined();
  });
});
