import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleAdminApi } from '../src/admin';
import type { Env } from '../src/domain';

const origin = 'https://admin.test';
const mocks = vi.hoisted(() => ({
  session: { adminId: 1, username: 'admin', expiresAt: 9999999999, tokenHash: 'a'.repeat(64) },
  review: {
    targetId: 10602, duplicateId: 10644, classification: 'manual_pending_conflict',
    reviewStatus: 'manual_pending', canMerge: false, reason: 'identity_or_evidence_unproven',
    target: { id: 10602, sourceId: 3, columnId: 22, seriesKey: 'target', normalizedTitle: '系列', gameplay: '生肖', subPlay: '一肖', direction: '正选' },
    duplicate: { id: 10644, sourceId: 3, columnId: 22, seriesKey: 'duplicate', normalizedTitle: '系列', gameplay: '生肖', subPlay: '一肖', direction: '正选' },
    records: { target: [], duplicate: [] },
    evidenceComparison: { matchingSnapshotHashes: [], conflictingIssueKeys: ['2026:362'], sharedArticleObservations: 0, recordsWithoutSnapshot: [9] },
  },
}));

vi.mock('../src/admin-auth', async (original) => ({
  ...await original<typeof import('../src/admin-auth')>(),
  getAdminSession: vi.fn().mockResolvedValue(mocks.session),
}));
vi.mock('../src/admin-csrf', async (original) => ({
  ...await original<typeof import('../src/admin-csrf')>(),
  verifySessionCsrf: vi.fn().mockResolvedValue(true),
}));
vi.mock('../src/organizer-closure-merge', () => ({
  executeOrganizerClosureMerge: vi.fn(),
  planOrganizerClosureMerge: vi.fn(),
  reviewOrganizerClosureCandidates: vi.fn().mockResolvedValue([mocks.review]),
  rollbackOrganizerClosureMerge: vi.fn(),
}));

function env(): Env {
  const statement = (sql: string, params: unknown[] = []) => ({
    bind: (...values: unknown[]) => statement(sql, values),
    async all<T>() { return { results: [] as T[], meta: { rows_read: 0, rows_written: 0 } }; },
    async first<T>() { return null as T | null; },
    async run() { return { meta: { changes: 1, rows_read: 0, rows_written: 1 }, sql, params }; },
  });
  return { DB: { prepare: (sql: string) => statement(sql) }, ADMIN_ALLOWED_ORIGINS: origin } as unknown as Env;
}

afterEach(() => vi.clearAllMocks());

describe('admin closure review API', () => {
  it('returns read-only evidence classification and does not call merge execution', async () => {
    const response = await handleAdminApi(new Request(origin + '/api/admin/article-organizer/closure-merge', {
      method: 'POST', headers: { origin, 'x-csrf-token': 'csrf', 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'review', targetId: 10602, duplicateId: 10644 }),
    }), env(), '/api/admin/article-organizer/closure-merge');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ result: [{ classification: 'manual_pending_conflict', reviewStatus: 'manual_pending', canMerge: false }] });
    const merge = await import('../src/organizer-closure-merge');
    expect(merge.reviewOrganizerClosureCandidates).toHaveBeenCalledWith(expect.anything(), [{ targetId: 10602, duplicateId: 10644 }]);
    expect(merge.planOrganizerClosureMerge).not.toHaveBeenCalled();
    expect(merge.executeOrganizerClosureMerge).not.toHaveBeenCalled();
  });

  it('rejects unknown actions before any review call', async () => {
    const response = await handleAdminApi(new Request(origin + '/api/admin/article-organizer/closure-merge', {
      method: 'POST', headers: { origin, 'x-csrf-token': 'csrf', 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'force', targetId: 1, duplicateId: 2 }),
    }), env(), '/api/admin/article-organizer/closure-merge');
    expect(response.status).toBe(400);
    const merge = await import('../src/organizer-closure-merge');
    expect(merge.reviewOrganizerClosureCandidates).not.toHaveBeenCalled();
  });
});
