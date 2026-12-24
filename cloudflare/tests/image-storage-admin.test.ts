import { describe, expect, it } from 'vitest';
import { auditImageStorage } from '../src/image-storage-admin';

describe('image storage audit contracts', () => {
  it('exposes the audit categories without treating unreferenced D1 rows as R2 orphans', async () => {
    const dbRows: Record<string, unknown>[] = [
      { id: 1, objectKey: 'images/aa/a', sha256: 'a', byteSize: 10, deleted: 0 },
      { id: 2, objectKey: 'images/bb/b', sha256: 'b', byteSize: 20, deleted: 0 },
    ];
    const env = {
      DB: {
        prepare(sql: string) {
          return { all: async () => ({ results: sql.includes('FROM images') ? dbRows : (sql.includes('article_images') ? [{ imageId: 1, count: 1 }] : []) }) };
        },
      },
      IMAGES_BUCKET: {
        list: async () => ({ objects: [
          { key: 'images/aa/a', size: 10, uploaded: new Date('2026-12-19T00:00:00Z'), etag: 'a', customMetadata: { sha256: 'a' } },
          { key: 'test/orphan.jpg', size: 30, uploaded: new Date('2026-12-19T00:00:00Z'), etag: 'o', customMetadata: {} },
          { key: 'test/round3/256kb.jpg', size: 40, uploaded: new Date('2026-12-19T00:00:00Z'), etag: 'fixture', customMetadata: {} },
        ], truncated: false }),
      },
    } as never;
    const result = await auditImageStorage(env);
    expect(result.r2.objectCount).toBe(3);
    expect(result.orphanObjects.map((item) => item.key)).toEqual(['test/orphan.jpg']);
    expect(result.protectedUploadObjects).toEqual(expect.arrayContaining([{ objectKey: 'test/round3/256kb.jpg', sha256: null, status: 'test-fixture' }]));
    expect(result.unreferencedImageRows.map((item) => item.imageId)).toEqual([2]);
    expect(result.missingObjects).toHaveLength(1);
  });

  it('stops safely when R2 returns a repeated pagination cursor', async () => {
    const env = {
      DB: {
        prepare(sql: string) {
          return { all: async () => ({ results: sql.includes('FROM images') ? [] : [] }) };
        },
      },
      IMAGES_BUCKET: {
        list: async () => ({
          objects: [],
          truncated: true,
          cursor: 'same-cursor',
        }),
      },
    } as never;
    const result = await auditImageStorage(env);
    expect(result.r2.complete).toBe(false);
    expect(result.r2.objectCount).toBe(0);
  });
});
