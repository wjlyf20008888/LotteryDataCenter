import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { consumeDrawRecheckQueue } from '../src/draw-recheck-queue';

const verify = vi.hoisted(() => vi.fn());
vi.mock('../src/draw-reverification', () => ({ reverifyAffectedDraws: verify }));

const verified = (ids: number[]) => ({ recordBatch: {
  requestedIds: ids, processedIds: ids, missingIds: [], retryIds: [], unresolvedIds: [],
} });

beforeEach(() => {
  verify.mockReset();
  verify.mockImplementation(async (_db: unknown, _issues: unknown, options: { recordIds: number[] }) => verified(options.recordIds));
});

function fixture(count = 3) {
  const sql = new DatabaseSync(':memory:');
  try {
    const dir = new URL('../migrations/', import.meta.url);
    const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
    if (!files.includes('0039_draw_recheck_progress.sql')) throw new Error('missing_queue_migration');
    for (const file of files.filter((f) => Number(f.slice(0, 4)) <= 39)) sql.exec(readFileSync(new URL(file, dir), 'utf8'));
    sql.exec(`
      INSERT INTO sources(id,source_key,name,base_url,lottery_id,created_at,updated_at)
        VALUES(1,'fixture','fixture','https://example.test','new_macau_mark_six','t','t');
      INSERT INTO source_columns(id,source_id,column_key,name,list_url,rules_json,schedule_json,created_at,updated_at)
        VALUES(1,1,'fixture','fixture','https://example.test','{}','{}','t','t');
      INSERT INTO article_organizer_series(id,source_id,column_id,series_key,raw_title,normalized_title,gameplay,sub_play,direction,updated_at)
        VALUES(1,1,1,'fixture','fixture','fixture','号码','','正选','t');
      INSERT INTO issues(id,lottery_id,issue_year,issue_no,draw_date,numbers_json,source_verified,status,created_at,updated_at)
        VALUES(1,'new_macau_mark_six',2026,361,'2026-12-27','[1,2,3,4,5,6,49]',1,'confirmed','t','t');
    `);
    const record = sql.prepare(`INSERT INTO article_organizer_records(id,series_id,issue_no,issue_key,mark,updated_at)
      VALUES(?,1,361,?,'observed','t')`);
    const enqueue = sql.prepare(`INSERT INTO draw_recheck_pending_records(record_id,issue_no,queued_at,reason)
      VALUES(?,361,'t','multiline_year_context_retry')`);
    for (let id = 1; id <= count; id++) { record.run(id, `legacy-${id}`); enqueue.run(id); }
    let hook: ((query: string) => void) | undefined;
    function statement(query: string, args: SQLInputValue[] = []) {
      const execute = () => { hook?.(query); return sql.prepare(query).all(...args); };
      return { bind: (...values: SQLInputValue[]) => statement(query, values), execute,
        all: async () => ({ success: true, results: execute() }),
        first: async () => execute()[0] ?? null };
    }
    const db = { prepare: (query: string) => statement(query), async batch(statements: ReturnType<typeof statement>[]) {
      sql.exec('BEGIN');
      try {
        const results = statements.map((s) => ({ success: true, results: s.execute() }));
        sql.exec('COMMIT');
        return results;
      } catch (error) { sql.exec('ROLLBACK'); throw error; }
    } } as unknown as Pick<D1Database, 'prepare' | 'batch'>;
    return { sql, db, hook: (fn?: (query: string) => void) => { hook = fn; },
      ready: () => sql.exec('UPDATE draw_recheck_pending_records SET retry_at=0,lease_until=0'),
      queue: () => sql.prepare('SELECT * FROM draw_recheck_pending_records ORDER BY record_id').all() };
  } catch (error) { sql.close(); throw error; }
}

describe('draw recheck queue recovery', () => {
  it('isolates a bad record after a batch failure and retains it after retries are exhausted', async () => {
    const f = fixture(4);
    try {
      verify.mockImplementation(async (_db: unknown, _issues: unknown, options: { recordIds: number[] }) => {
        if (options.recordIds.includes(2)) throw new Error('UNIQUE constraint failed: private evidence');
        return verified(options.recordIds);
      });
      const first = await consumeDrawRecheckQueue(f.db, { recordBudget: 4 });
      expect(first).toMatchObject({ error: true, failureCode: 'verify_sqlite_constraint_unique', processedRecords: 0 });
      expect(f.queue().map((r) => r.attempts)).toEqual([1, 1, 1, 1]);
      for (let i = 0; i < 12 && f.queue().some((r) => r.state === 'pending'); i++) {
        f.ready();
        await consumeDrawRecheckQueue(f.db, { recordBudget: 4 });
      }
      expect(verify.mock.calls.slice(1).every((call) => call[2].recordIds.length === 1)).toBe(true);
      expect(f.queue().map((r) => [r.record_id, r.state, r.attempts])).toEqual([[2, 'failed', 5]]);
      expect(await consumeDrawRecheckQueue(f.db)).toMatchObject({ error: true, failureCode: 'queue_retry_exhausted', failedRecords: 1 });
    } finally { f.sql.close(); }
  });

  it('defers quota failures without consuming record attempts or exposing error details', async () => {
    const f = fixture();
    try {
      verify.mockRejectedValueOnce(new Error('wrapper', { cause: new Error('D1 daily quota exceeded: secret-token') }));
      const result = await consumeDrawRecheckQueue(f.db);
      expect(result).toMatchObject({ error: true, failureStage: 'verify', failureCode: 'verify_d1_quota', pendingRecords: true });
      expect(JSON.stringify(result)).not.toContain('secret-token');
      expect(f.queue().every((r) => r.attempts === 0 && Number(r.retry_at) > Date.now() && r.lease_owner === null)).toBe(true);
      f.ready();
      expect(await consumeDrawRecheckQueue(f.db)).toMatchObject({ error: false, processedRecords: 3, pendingRecords: false });
      expect(f.queue()).toEqual([]);
    } finally { f.sql.close(); }
  });

  it('defers a single record on runtime limits without exhausting its attempts', async () => {
    const f = fixture(1);
    try {
      verify.mockRejectedValueOnce(new Error('too many subrequests'));
      expect(await consumeDrawRecheckQueue(f.db)).toMatchObject({ error: true, failureCode: 'verify_runtime_limit' });
      expect(f.queue()[0]).toMatchObject({ state: 'pending', attempts: 0, lease_owner: null });
      expect(Number(f.queue()[0].retry_at)).toBeGreaterThan(Date.now());
    } finally { f.sql.close(); }
  });

  it.each([
    ['draw_year_context_body_limit', 'verify_year_context_data_limit'],
    ['draw_year_context_changed', 'verify_year_context_data_conflict'],
    ['draw_identity_backfill_failed', 'verify_identity_unknown'],
    ['draw_reverification_update_failed', 'verify_writes_unknown'],
  ])('reports only the known verification step for %s', async (message, code) => {
    const f = fixture(1);
    try {
      verify.mockRejectedValueOnce(new Error(message));
      expect(await consumeDrawRecheckQueue(f.db)).toMatchObject({ error: true, failureStage: 'verify', failureCode: code });
      expect(f.queue()[0]).toMatchObject({ state: 'pending', attempts: 1 });
    } finally { f.sql.close(); }
  });

  it.each([
    [new Error('D1_ERROR: PRIVATE_SECRET SELECT x LIMIT 1'), 'd1_error'],
    [new Error('D1_TYPE_ERROR: PRIVATE_SECRET'), 'd1_type_error'],
    [new Error('D1_EXEC_ERROR: PRIVATE_SECRET'), 'd1_exec_error'],
    [new Error('D1_ERROR: no such table: PRIVATE_SECRET'), 'sqlite_no_table'],
    [new Error('D1_ERROR: no such column: limit_PRIVATE_SECRET'), 'sqlite_no_column'],
    [new Error('SQLITE_BUSY_SNAPSHOT: PRIVATE_SECRET'), 'sqlite_busy'],
    [new Error('SQLITE_LOCKED: PRIVATE_SECRET'), 'sqlite_locked'],
    [new Error('SQLITE_READONLY: PRIVATE_SECRET'), 'sqlite_readonly'],
    [new Error('SQLITE_FULL: PRIVATE_SECRET'), 'sqlite_full'],
    [new Error('SQLITE_IOERR_READ: PRIVATE_SECRET'), 'sqlite_ioerr'],
    [new Error('SQLITE_CORRUPT: PRIVATE_SECRET'), 'sqlite_corrupt'],
    [new Error('SQLITE_CANTOPEN: PRIVATE_SECRET'), 'sqlite_cantopen'],
    [new Error('SQLITE_SCHEMA: PRIVATE_SECRET'), 'sqlite_schema'],
    [new Error('SQLITE_CONSTRAINT_FOREIGNKEY: PRIVATE_SECRET'), 'sqlite_constraint_foreign_key'],
    [new Error('SQLITE_CONSTRAINT_NOTNULL: PRIVATE_SECRET'), 'sqlite_constraint_not_null'],
    [new Error('SQLITE_CONSTRAINT_CHECK: PRIVATE_SECRET'), 'sqlite_constraint_check'],
    [{ code: 'ERR_SQLITE_ERROR', errcode: 2067, message: 'PRIVATE_SECRET' }, 'sqlite_constraint_unique'],
    [{ code: 'ERR_SQLITE_ERROR', errcode: 1, message: 'no such table: PRIVATE_SECRET' }, 'sqlite_no_table'],
    [new Error('D1_ERROR: near "PRIVATE_SECRET": syntax error'), 'sqlite_syntax'],
    [new TypeError('PRIVATE_SECRET timeout'), 'js_type_error'],
    [new RangeError('PRIVATE_SECRET'), 'js_range_error'],
    [new SyntaxError('PRIVATE_SECRET'), 'js_syntax_error'],
    [new ReferenceError('PRIVATE_SECRET'), 'js_reference_error'],
    [new URIError('PRIVATE_SECRET'), 'js_uri_error'],
    [new EvalError('PRIVATE_SECRET'), 'js_eval_error'],
    ['TypeError: PRIVATE_SECRET', 'js_type_error'],
    [new Error('PRIVATE_SECRET SELECT x LIMIT 1'), 'unknown'],
  ])('classifies nested errors using fixed categories and hides their contents', async (cause, category) => {
    const f = fixture(1);
    try {
      verify.mockRejectedValueOnce(new Error('draw_recheck_step_corroboration', { cause }));
      const result = await consumeDrawRecheckQueue(f.db);
      expect(result).toMatchObject({ error: true, failureStage: 'verify', failureCode: 'verify_corroboration_' + category });
      expect(JSON.stringify(result)).not.toContain('PRIVATE_SECRET');
      expect(JSON.stringify(result)).not.toContain('SELECT');
    } finally { f.sql.close(); }
  });

  it.each(['year_context', 'year_evidence', 'identity', 'candidates', 'corroboration', 'writes'])(
    'uses the deepest recognized %s wrapper and its underlying category', async (step) => {
      const f = fixture(1);
      try {
        const inner = new Error('draw_recheck_step_' + step, { cause: new TypeError('PRIVATE_SECRET') });
        verify.mockRejectedValueOnce(new Error('draw_recheck_step_writes', { cause: new Error('outer', { cause: inner }) }));
        const result = await consumeDrawRecheckQueue(f.db);
        expect(result).toMatchObject({ error: true, failureCode: 'verify_' + step + '_js_type_error' });
        expect(JSON.stringify(result)).not.toContain('PRIVATE_SECRET');
      } finally { f.sql.close(); }
    },
  );

  it('handles cyclic causes and ignores unrecognized step and code strings', async () => {
    const f = fixture(1);
    try {
      const cause: { message: string; code: string; cause?: unknown } = {
        message: 'draw_recheck_step_PRIVATE_SECRET', code: 'PRIVATE_SECRET',
      };
      cause.cause = cause;
      verify.mockRejectedValueOnce(cause);
      const result = await consumeDrawRecheckQueue(f.db);
      expect(result).toMatchObject({ error: true, failureCode: 'verify_unknown' });
      expect(JSON.stringify(result)).not.toContain('PRIVATE_SECRET');
    } finally { f.sql.close(); }
  });

  it('retries missing and unaccounted records instead of acknowledging them', async () => {
    const f = fixture();
    try {
      verify.mockImplementationOnce(async () => ({ recordBatch: {
        requestedIds: [1, 2, 3], processedIds: [1, 2], missingIds: [2], retryIds: [],
      } }));
      expect(await consumeDrawRecheckQueue(f.db)).toMatchObject({ processedRecords: 1, pendingRecords: true });
      expect(f.queue().map((r) => [r.record_id, r.attempts])).toEqual([[2, 1], [3, 1]]);
    } finally { f.sql.close(); }
  });

  it('rejects a malformed verification response without deleting any claimed record', async () => {
    const f = fixture();
    try {
      verify.mockResolvedValueOnce(verified([1, 2, 99]));
      expect(await consumeDrawRecheckQueue(f.db)).toMatchObject({ error: true, failureCode: 'verify_invalid_result', processedRecords: 0 });
      expect(f.queue().map((r) => [r.record_id, r.state])).toEqual([[1, 'pending'], [2, 'pending'], [3, 'pending']]);
    } finally { f.sql.close(); }
  });

  it('rolls back acknowledgments together when rescheduling fails', async () => {
    const f = fixture(2);
    try {
      verify.mockResolvedValueOnce({ recordBatch: { requestedIds: [1, 2], processedIds: [1], missingIds: [2], retryIds: [] } });
      f.hook((query) => { if (query.includes('SET attempts=attempts+1')) throw new Error('D1 timeout'); });
      expect(await consumeDrawRecheckQueue(f.db)).toMatchObject({ error: true, failureCode: 'acknowledge_timeout', processedRecords: 0 });
      expect(f.queue().map((r) => r.record_id)).toEqual([1, 2]);
      f.hook();
      f.ready();
      expect(await consumeDrawRecheckQueue(f.db)).toMatchObject({ processedRecords: 2, pendingRecords: false });
    } finally { f.sql.close(); }
  });

  it('does not defer or acknowledge a refreshed queue token after a failure', async () => {
    const f = fixture(1);
    try {
      verify.mockImplementationOnce(async () => {
        f.sql.exec(`UPDATE draw_recheck_pending_records SET queued_at='new' WHERE record_id=1`);
        throw new Error('D1 quota exceeded');
      });
      expect(await consumeDrawRecheckQueue(f.db)).toMatchObject({ error: true, failureCode: 'verify_d1_quota' });
      expect(f.queue()[0]).toMatchObject({ state: 'pending', attempts: 0, retry_at: 0, lease_owner: null });
      expect(await consumeDrawRecheckQueue(f.db)).toMatchObject({ processedRecords: 1, pendingRecords: false });
    } finally { f.sql.close(); }
  });

  it.each([
    ['claim', 'WITH candidates AS MATERIALIZED'],
    ['eligibility', 'SELECT r.id,r.issue_no AS issueNo'],
    ['draw_read', 'SELECT issue_year AS issueYear'],
    ['acknowledge', 'DELETE FROM draw_recheck_pending_records'],
    ['counts', 'FROM draw_recheck_queue_counts'],
  ])('reports %s failures safely and retains unacknowledged work', async (stage, match) => {
    const f = fixture(1);
    try {
      f.hook((query) => { if (query.includes(match)) throw new Error('D1 timeout with private SQL'); });
      const result = await consumeDrawRecheckQueue(f.db);
      expect(result).toMatchObject({ error: true, failureStage: stage, failureCode: `${stage}_timeout`, pendingRecords: true });
      expect(JSON.stringify(result)).not.toContain('private SQL');
      if (stage !== 'counts') expect(f.queue()).toHaveLength(1);
      f.hook();
      f.ready();
      await consumeDrawRecheckQueue(f.db);
      expect(f.queue()).toEqual([]);
    } finally { f.sql.close(); }
  });
});
