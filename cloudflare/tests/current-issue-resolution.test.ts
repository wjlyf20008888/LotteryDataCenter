import { describe, expect, it } from 'vitest';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { persistCurrentIssueState, resolveCurrentIssue } from '../src/current-issue';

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

  it('wraps the annual issue number from 365 to 1 at the Beijing new year', async () => {
    const result = await resolveCurrentIssue(env, new Date('2027-01-01T12:00:00+08:00'), feed('2026365', '2026-12-31 21:32:32'));
    expect(result).toMatchObject({ latestDrawIssue: 365, targetIssue: 1, basis: 'next-scheduled-after-latest-draw' });
  });

  it('wraps a leap-year final issue without assuming a fixed annual count', async () => {
    const result = await resolveCurrentIssue(env, new Date('2029-01-01T12:00:00+08:00'), feed('2028366', '2028-12-31 21:32:32'));
    expect(result).toMatchObject({ latestDrawIssue: 366, targetIssue: 1, basis: 'next-scheduled-after-latest-draw' });
  });

  it('does not wrap a stale prior-year issue just because the date crossed New Year', async () => {
    const result = await resolveCurrentIssue(env, new Date('2027-01-01T12:00:00+08:00'), feed('2026345', '2026-12-30 21:32:32'));
    expect(result).toMatchObject({ latestDrawIssue: 345, targetIssue: 346, basis: 'next-scheduled-after-latest-draw' });
  });

  it('fails closed when the feed claims a draw in the future', async () => {
    await expect(resolveCurrentIssue(env, new Date('2026-12-16T20:00:00+08:00'), feed('2026350', '2026-12-16 21:36:00'))).resolves.toBeUndefined();
  });

  it('corrects an erroneous same-year 366 state to authoritative 001 and advances the epoch', async () => {
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(`CREATE TABLE collection_issue_state (
      lottery_id TEXT PRIMARY KEY, issue_no INTEGER NOT NULL, issue_epoch INTEGER NOT NULL,
      latest_draw_issue INTEGER, open_time TEXT, effective_at TEXT NOT NULL, observed_at TEXT NOT NULL,
      source TEXT NOT NULL, source_payload_hash TEXT NOT NULL, status TEXT NOT NULL, updated_at TEXT NOT NULL
    )`);
    sqlite.prepare(`INSERT INTO collection_issue_state VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
      'new_macau_mark_six', 366, 17, 365, '2026-12-31T13:32:32.000Z',
      '2027-01-01T04:00:00.000Z', '2027-01-01T04:00:00.000Z', 'fixture', 'old', 'confirmed', '2027-01-01T04:00:00.000Z',
    );
    const DB = { prepare(sql: string) {
      return { bind(...args: SQLInputValue[]) {
        return {
          run: async () => sqlite.prepare(sql).run(...args),
          first: async <T>() => sqlite.prepare(sql).get(...args) as T | undefined,
        };
      } };
    } } as never;
    const corrected = await persistCurrentIssueState({ DB } as never, {
      latestDrawIssue: 365, targetIssue: 1, openTime: '2026-12-31T13:32:32.000Z',
      latestDrawDate: '2026-12-31', resolvedAt: '2027-01-01T04:10:00.000Z',
      basis: 'next-scheduled-after-latest-draw', source: 'fixture',
    });
    expect(corrected).toMatchObject({ targetIssue: 1, issueEpoch: 18 });
    const row = sqlite.prepare('SELECT issue_no AS issueNo,issue_epoch AS issueEpoch FROM collection_issue_state').get() as { issueNo: number; issueEpoch: number };
    expect(row).toEqual({ issueNo: 1, issueEpoch: 18 });

    sqlite.prepare('UPDATE collection_issue_state SET issue_no=366,issue_epoch=17').run();
    const afterFirstDraw = await persistCurrentIssueState({ DB } as never, {
      latestDrawIssue: 1, targetIssue: 2, openTime: '2027-01-01T13:32:32.000Z',
      latestDrawDate: '2027-01-01', resolvedAt: '2027-01-01T14:00:00.000Z',
      basis: 'next-scheduled-after-latest-draw', source: 'fixture',
    });
    expect(afterFirstDraw).toMatchObject({ targetIssue: 2, issueEpoch: 18 });

    const stale = await persistCurrentIssueState({ DB } as never, {
      latestDrawIssue: 365, targetIssue: 366, openTime: '2026-12-31T13:32:32.000Z',
      latestDrawDate: '2026-12-31', resolvedAt: '2027-01-01T04:20:00.000Z',
      basis: 'next-scheduled-after-latest-draw', source: 'fixture',
    });
    expect(stale.targetIssue).toBe(2);
    expect(stale.issueEpoch).toBe(18);
  });
});
