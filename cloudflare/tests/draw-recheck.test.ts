import { readFile, readdir } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPlatformProxy, unstable_splitSqlQuery, type PlatformProxy } from 'wrangler';
import { LOTTERY_ID } from '../src/domain';
import { persistDrawResult } from '../src/draw-persistence';
import { recheckStoredDrawPage, recheckStoredDraws } from '../src/draw-recheck';
import { createD1UsageTracker } from '../src/resource-monitor';

describe('stored draw recheck checkpoints', () => {
  let local: PlatformProxy<{ DB: D1Database }>;
  beforeAll(async () => {
    local = await getPlatformProxy({ configPath: 'wrangler.collector-local.toml', persist: false, remoteBindings: false });
    for (const file of (await readdir(new URL('../migrations/', import.meta.url))).filter((f) => f.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(`../migrations/${file}`, import.meta.url), 'utf8');
      await local.env.DB.batch(unstable_splitSqlQuery(sql).map((s) => local.env.DB.prepare(s)));
    }
  }, 60_000);
  afterAll(async () => { if (local) await local.dispose(); });
  it('bounds a single issue by an exclusive record cursor without claiming full completion', async () => {
    const db = local.env.DB;
    const source = await db.prepare(`INSERT INTO sources(source_key,name,base_url,lottery_id,license_status,access_status,is_enabled,created_at,updated_at)
      VALUES('draw-page-test','测试','https://example.test',?,'approved','allowed',1,'t','t') RETURNING id`).bind(LOTTERY_ID).first<{id:number}>();
    const column = await db.prepare(`INSERT INTO source_columns(source_id,column_key,name,list_url,rules_json,schedule_json,is_enabled,created_at,updated_at)
      VALUES(?,'draw-page-test','测试','https://example.test','{}','{}',1,'t','t') RETURNING id`).bind(source!.id).first<{id:number}>();
    await db.batch(Array.from({length: 11}, (_, i) => db.prepare(`INSERT INTO article_organizer_series
      (source_id,column_id,series_key,raw_title,normalized_title,gameplay,sub_play,direction,updated_at)
      VALUES(?,?,?,'标题','标题','号码','特码','正选','t')`).bind(source!.id,column!.id,`draw-page-${i}`)));
    await db.prepare(`INSERT INTO article_organizer_records(series_id,issue_no,issue_key,mark,updated_at)
      SELECT id,348,'348','missing','t' FROM article_organizer_series WHERE source_id=?`).bind(source!.id).run();
    const key = { issueYear: 2026, issueNo: 348 };
    await persistDrawResult(db, {...key,lotteryId:LOTTERY_ID,drawDate:'2026-12-18',numbers:[1,2,3,4,5,6,49],source:'test:page',sourceVerified:true});
    await expect(recheckStoredDraws(db, Array(1).fill(key))).resolves.toMatchObject({checkedIssues:1});
    // A forced full check is bounded separately; the page path remains available.
    const first = await recheckStoredDrawPage(db, key);
    expect(first).toMatchObject({hasMore:true,retry:false});
    expect(first.nextAfterRecordId).toBeGreaterThan(0);
    const last = await recheckStoredDrawPage(db, key, first.nextAfterRecordId!);
    expect(last).toMatchObject({hasMore:false,retry:false,nextAfterRecordId:null});
    await expect(recheckStoredDrawPage(db, key, -1)).rejects.toThrow('invalid_draw_recheck_scope');
  }, 30_000);
  it('resumes after success and invalidates on new corroboration', async () => {
    const db = local.env.DB;
    const key = { issueYear: 2026, issueNo: 361 };
    await persistDrawResult(db, { ...key, lotteryId: LOTTERY_ID, drawDate: '2026-12-27',
      numbers: [5,31,24,6,17,12,30], source: 'test:draw', sourceVerified: false });
    expect(await recheckStoredDraws(db, [key])).toMatchObject({ checkedIssues: 1, skippedIssues: 0 });
    expect(await recheckStoredDraws(db, [key])).toMatchObject({ checkedIssues: 0, skippedIssues: 1 });
    await db.prepare(`INSERT INTO draw_source_corroborations
      SELECT id,lottery_id,issue_year,issue_no,draw_date,json(numbers_json),'https://example.test/361',
      'public_corroboration','2026-12-28T00:00:00.000Z' FROM issues WHERE lottery_id=? AND issue_year=? AND issue_no=?`)
      .bind(LOTTERY_ID, 2026, 361).run();
    expect(await recheckStoredDraws(db, [key])).toMatchObject({ checkedIssues: 1 });
    expect(await recheckStoredDraws(db, [key], true)).toMatchObject({ checkedIssues: 1 });
    await expect(recheckStoredDraws(db, Array(11).fill(key))).rejects.toThrow('invalid_draw_recheck_scope');
  }, 30_000);
  it('checks a ten-draw window without scanning or writing other identities', async () => {
    const db = local.env.DB;
    const keys = Array.from({ length: 10 }, (_, index) => ({ issueYear: 2026, issueNo: 350 + index }));
    for (const key of keys) await persistDrawResult(db, { ...key, lotteryId: LOTTERY_ID, drawDate: '2026-12-20',
      numbers: [1,2,3,4,5,6,49], source: 'test:draw', sourceVerified: false });
    const tracker = createD1UsageTracker(db);
    expect(await recheckStoredDraws(tracker.db, keys)).toMatchObject({ checkedIssues: 10 });
    expect(await recheckStoredDraws(tracker.db, keys)).toMatchObject({ skippedIssues: 10 });
  }, 30_000);

  it('does not overwrite an organizer invalidation that races a recheck', async () => {
    const db = local.env.DB;
    const key = { issueYear: 2026, issueNo: 349 };
    await persistDrawResult(db, { ...key, lotteryId: LOTTERY_ID, drawDate: '2026-12-19',
      numbers: [1,2,3,4,5,6,49], source: 'test:race', sourceVerified: false });
    await recheckStoredDraws(db, [key]);
    let injected = false;
    const racing = {
      prepare: db.prepare.bind(db),
      batch: async (statements: D1PreparedStatement[]) => {
        const claim = await db.prepare(`SELECT checked_at FROM draw_recheck_checkpoints p JOIN issues d ON d.id=p.issue_id
          WHERE d.lottery_id=? AND d.issue_year=? AND d.issue_no=?`).bind(LOTTERY_ID, key.issueYear, key.issueNo).first<{ checked_at: string }>();
        if (!injected && claim?.checked_at.startsWith('checking:')) {
          injected = true;
          await db.prepare(`UPDATE draw_recheck_checkpoints SET draw_updated_at='organizer_invalidated',checked_at='organizer:race'
          WHERE issue_id=(SELECT id FROM issues WHERE lottery_id=? AND issue_year=? AND issue_no=?)`)
          .bind(LOTTERY_ID, key.issueYear, key.issueNo).run();
        }
        return db.batch(statements);
      },
    } as Pick<D1Database, 'prepare' | 'batch'>;
    await expect(recheckStoredDraws(racing, [key], true)).rejects.toThrow('draw_recheck_checkpoint_changed');
    const checkpoint = await db.prepare(`SELECT checked_at FROM draw_recheck_checkpoints p JOIN issues d ON d.id=p.issue_id
      WHERE d.lottery_id=? AND d.issue_year=? AND d.issue_no=?`).bind(LOTTERY_ID, key.issueYear, key.issueNo).first<{checked_at: string}>();
    expect(checkpoint?.checked_at).toBe('organizer:race');
  }, 30_000);
  it('uses returned checkpoint rows even when triggers perform additional writes', async () => {
    const db = local.env.DB;
    const key = { issueYear: 2026, issueNo: 347 };
    await persistDrawResult(db, { ...key, lotteryId: LOTTERY_ID, drawDate: '2026-12-17',
      numbers: [1,2,3,4,5,6,49], source: 'test:trigger', sourceVerified: false });
    await db.prepare('CREATE TABLE fixture_checkpoint_writes (issue_id INTEGER NOT NULL)').run();
    try {
      for (const action of ['INSERT', 'UPDATE']) {
        await db.prepare(`CREATE TRIGGER fixture_checkpoint_${action} AFTER ${action} ON draw_recheck_checkpoints
          BEGIN INSERT INTO fixture_checkpoint_writes(issue_id) VALUES(NEW.issue_id); END`).run();
      }
      let triggerInclusiveResults = 0;
      const triggerInclusiveDb = {
        prepare: db.prepare.bind(db),
        async batch(statements: D1PreparedStatement[]) {
          const results = await db.batch(statements);
          return results.map((result) => {
            if (result.results?.length === 1 && Object.hasOwn(result.results[0] as object, 'issue_id')) {
              // Model D1 metadata that includes the trigger's additional write.
              triggerInclusiveResults++;
              return { ...result, meta: { ...result.meta, changes: 2 } };
            }
            return result;
          });
        },
      } as unknown as Pick<D1Database, 'prepare' | 'batch'>;
      expect(await recheckStoredDraws(triggerInclusiveDb, [key])).toMatchObject({ checkedIssues: 1 });
      expect(await recheckStoredDraws(triggerInclusiveDb, [key])).toMatchObject({ skippedIssues: 1 });
      expect(await recheckStoredDraws(triggerInclusiveDb, [key], true)).toMatchObject({ checkedIssues: 1 });
      expect(triggerInclusiveResults).toBe(4);
      const writes = await db.prepare(`SELECT count(*) AS n FROM fixture_checkpoint_writes w
        JOIN draw_results d ON d.id=w.issue_id WHERE d.lottery_id=? AND d.issue_year=? AND d.issue_no=?`)
        .bind(LOTTERY_ID, key.issueYear, key.issueNo).first<{ n: number }>();
      // Initial claim/finalization and forced claim/finalization each fire a trigger.
      expect(writes?.n).toBe(4);
    } finally {
      for (const action of ['INSERT', 'UPDATE']) await db.prepare(`DROP TRIGGER IF EXISTS fixture_checkpoint_${action}`).run();
      await db.prepare('DROP TABLE fixture_checkpoint_writes').run();
    }
  }, 30_000);
});
