import { describe, expect, it, vi } from 'vitest';
import {
  applyPreviewAdminRecovery,
  buildPreviewAdminRecoveryStatements,
  createPreviewAdminRecoveryMaterial,
  PREVIEW_ADMIN_USERNAME,
  verifyPreviewAdminRecoveryPassword,
  type PreviewAdminRecoveryMaterial,
  type RecoveryDatabase,
} from '../src/preview-admin-recovery';
import { hashAdminPassword } from '../src/admin-password';

const password = 'preview recovery password';

function fakeDb(options: {
  rows?: Array<{ id: number; username: string; enabled: number }>;
  updateChanges?: number;
  revokeChanges?: number;
} = {}): RecoveryDatabase & { batchCalls: Array<unknown[]> } {
  const batchCalls: Array<unknown[]> = [];
  const rows = options.rows ?? [{ id: 7, username: PREVIEW_ADMIN_USERNAME, enabled: 1 }];
  return {
    batchCalls,
    prepare(sql: string) {
      return {
        bind(...params: unknown[]) {
          return {
            async all<T>() {
              return sql.includes('SELECT id, username, enabled') ? { results: rows as T[] } : { results: [] };
            },
            async run() { return { meta: { changes: 0 }, sql, params }; },
          };
        },
      };
    },
    async batch(statements) {
      batchCalls.push(statements);
      return [
        { meta: { changes: options.updateChanges ?? 1 } },
        { meta: { changes: options.revokeChanges ?? 2 } },
      ];
    },
  };
}

describe('preview admin recovery material', () => {
  it('uses the existing password algorithm and verifies the original password', async () => {
    const material = await createPreviewAdminRecoveryMaterial(password);
    expect(await verifyPreviewAdminRecoveryPassword(password, material)).toBe(true);
    expect(await verifyPreviewAdminRecoveryPassword('wrong password', material)).toBe(false);
    expect(material.pepper).toMatch(/^[0-9a-f]{64}$/);
    expect(material.salt).toMatch(/^[0-9a-f]{32}$/);
    expect(material.passwordHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('rejects a wrong pepper and a changed salt', async () => {
    const material = await createPreviewAdminRecoveryMaterial(password);
    const wrongPepper: PreviewAdminRecoveryMaterial = { ...material, pepper: 'ab'.repeat(32) };
    expect(await verifyPreviewAdminRecoveryPassword(password, wrongPepper)).toBe(false);
    const changedSalt: PreviewAdminRecoveryMaterial = { ...material, salt: 'cd'.repeat(16) };
    changedSalt.passwordHash = await hashAdminPassword(password, changedSalt.salt, changedSalt.pepper);
    expect(changedSalt.passwordHash).not.toBe(material.passwordHash);
    expect(await verifyPreviewAdminRecoveryPassword(password, changedSalt)).toBe(true);
  });

  it('builds parameterized updates scoped to the exact preview account', () => {
    const material: PreviewAdminRecoveryMaterial = { pepper: 'ab'.repeat(32), salt: 'cd'.repeat(16), passwordHash: 'ef'.repeat(32) };
    const statements = buildPreviewAdminRecoveryStatements(7, material);
    expect(statements[0].sql).toContain('WHERE id=? AND username=? AND enabled=1');
    expect(statements[0].params).toEqual([material.salt, material.passwordHash, 7, PREVIEW_ADMIN_USERNAME]);
    expect(statements[1].sql).toContain('DELETE FROM admin_sessions');
    expect(statements[1].params).toEqual([7, 7, PREVIEW_ADMIN_USERNAME]);
  });

  it('updates exactly one enabled account and revokes its sessions', async () => {
    const db = fakeDb({ revokeChanges: 3 });
    const result = await applyPreviewAdminRecovery(db, await createPreviewAdminRecoveryMaterial(password));
    expect(result).toEqual({ adminId: 7, sessionsRevoked: 3 });
    expect(db.batchCalls).toHaveLength(1);
  });

  it('stops without writing when the account is missing or not unique', async () => {
    for (const rows of [[], [{ id: 1, username: PREVIEW_ADMIN_USERNAME, enabled: 1 }, { id: 2, username: PREVIEW_ADMIN_USERNAME, enabled: 1 }]]) {
      const db = fakeDb({ rows });
      await expect(applyPreviewAdminRecovery(db, await createPreviewAdminRecoveryMaterial(password))).rejects.toThrow();
      expect(db.batchCalls).toHaveLength(0);
    }
  });

  it('stops when the target account is disabled', async () => {
    const db = fakeDb({ rows: [{ id: 7, username: PREVIEW_ADMIN_USERNAME, enabled: 0 }] });
    await expect(applyPreviewAdminRecovery(db, await createPreviewAdminRecoveryMaterial(password))).rejects.toThrow();
    expect(db.batchCalls).toHaveLength(0);
  });

  it('reports a failed database update without claiming success', async () => {
    const db = fakeDb({ updateChanges: 0 });
    await expect(applyPreviewAdminRecovery(db, await createPreviewAdminRecoveryMaterial(password))).rejects.toThrow('更新未完成');
  });

  it('does not log recovery material', async () => {
    const spy = vi.spyOn(console, 'log');
    await createPreviewAdminRecoveryMaterial(password);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});
