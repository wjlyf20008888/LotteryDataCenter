import { hashAdminPassword, hexEncode, isAdminPassword, isAdminPepper } from './admin-password';

export const PREVIEW_ADMIN_USERNAME = 'cpu-preview-admin';
export const PREVIEW_WORKER_NAME = 'lottery-data-center-preview';
export const PREVIEW_DATABASE_NAME = 'lottery-data-admin-cpu-preview';
export const PREVIEW_DATABASE_ID = 'd648ac78-5e57-44b8-9e08-d275d9a58104';

export interface PreviewAdminRecoveryMaterial {
  pepper: string;
  salt: string;
  passwordHash: string;
}

export interface RecoveryStatement {
  sql: string;
  params: unknown[];
}

export interface RecoveryPreparedStatement {
  all<T>(): Promise<{ results?: T[] }>;
}

export interface RecoveryDatabase {
  prepare(sql: string): {
    bind(...params: unknown[]): RecoveryPreparedStatement;
  };
  batch(statements: RecoveryPreparedStatement[]): Promise<Array<{ meta?: { changes?: number } }>>;
}

function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return hexEncode(bytes);
}

export async function createPreviewAdminRecoveryMaterial(password: string): Promise<PreviewAdminRecoveryMaterial> {
  if (!isAdminPassword(password)) throw new Error('管理员密码不符合长度要求。');
  const pepper = randomHex(32);
  const salt = randomHex(16);
  const passwordHash = await hashAdminPassword(password, salt, pepper);
  return { pepper, salt, passwordHash };
}

export async function verifyPreviewAdminRecoveryPassword(
  password: string,
  material: PreviewAdminRecoveryMaterial,
): Promise<boolean> {
  if (!isAdminPassword(password) || !isAdminPepper(material.pepper)) return false;
  const actual = await hashAdminPassword(password, material.salt, material.pepper);
  return actual === material.passwordHash;
}

export function buildPreviewAdminRecoveryStatements(
  adminId: number,
  material: PreviewAdminRecoveryMaterial,
): RecoveryStatement[] {
  if (!Number.isSafeInteger(adminId) || adminId <= 0) throw new Error('管理员 ID 无效。');
  if (!isAdminPepper(material.pepper) || !/^[0-9a-f]{32}$/.test(material.salt) || !/^[0-9a-f]{64}$/.test(material.passwordHash)) {
    throw new Error('恢复材料格式无效。');
  }
  return [
    {
      sql: `UPDATE admin_users
        SET password_salt=?, password_hash=?
        WHERE id=? AND username=? AND enabled=1`,
      params: [material.salt, material.passwordHash, adminId, PREVIEW_ADMIN_USERNAME],
    },
    {
      sql: `DELETE FROM admin_sessions
        WHERE admin_id=?
          AND EXISTS (
            SELECT 1 FROM admin_users
            WHERE id=? AND username=? AND enabled=1
          )`,
      params: [adminId, adminId, PREVIEW_ADMIN_USERNAME],
    },
  ];
}

/**
 * Applies the recovery plan to a D1-compatible database adapter.
 * The adapter is intentionally injected so local tests cannot touch a remote D1.
 */
export async function applyPreviewAdminRecovery(
  db: RecoveryDatabase,
  material: PreviewAdminRecoveryMaterial,
): Promise<{ adminId: number; sessionsRevoked: number }> {
  const account = await db.prepare(`
    SELECT id, username, enabled
    FROM admin_users
    WHERE username=?
  `).bind(PREVIEW_ADMIN_USERNAME).all<{ id: number; username: string; enabled: number }>();
  const rows = account.results ?? [];
  if (rows.length !== 1) throw new Error('预览管理员账号不存在或不唯一。');
  const row = rows[0];
  if (row.username !== PREVIEW_ADMIN_USERNAME || row.enabled !== 1) throw new Error('预览管理员账号未启用。');

  const statements = buildPreviewAdminRecoveryStatements(row.id, material)
    .map((statement) => db.prepare(statement.sql).bind(...statement.params));
  const result = await db.batch(statements);
  if (result[0]?.meta?.changes !== 1) throw new Error('预览管理员更新未完成。');
  return { adminId: row.id, sessionsRevoked: result[1]?.meta?.changes ?? 0 };
}
