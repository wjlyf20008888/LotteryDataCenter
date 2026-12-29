import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { organizeArticles } from '../src/article-organizer';
import type { Env } from '../src/domain';

// Entirely synthetic, in-memory D1. No Wrangler bindings or network access.
// The long fragment exercises the legacy fallback when a source contains NUL;
// 900 independent series then exceed the former 8 MiB atomic plan ceiling.
it('preserves checkpoints and historical evidence across a failed large rollover and retry', async () => {
  const sqlite = new DatabaseSync(':memory:');
  const migrations = new URL('../migrations/', import.meta.url);
  const total = 900;
  let checkpointCountdown = 0, injected = false;
  let checkpointBeforeFailure: Array<Record<string, unknown>> | undefined;
  const execute = (sql: string, params: SQLInputValue[]) => {
    if (params.length > 100) throw new Error('D1 parameter limit');
    const before = Number(sqlite.prepare('SELECT total_changes() n').get()?.n ?? 0);
    const results = sqlite.prepare(sql).all(...params);
    const changes = Number(sqlite.prepare('SELECT total_changes() n').get()?.n ?? 0) - before;
    return { success: true, results, meta: { changes, rows_read: 0, rows_written: changes, duration: 0, last_row_id: 0 } };
  };
  class Statement {
    constructor(readonly sql: string, readonly params: SQLInputValue[] = []) {}
    bind(...params: SQLInputValue[]) { return new Statement(this.sql, params); }
    async all() { return execute(this.sql, this.params); }
    async run() { return execute(this.sql, this.params); }
    async first(column?: string) { const row = execute(this.sql, this.params).results[0]; return row ? column ? row[column] : row : null; }
    async raw() { return execute(this.sql, this.params).results.map(row => Object.values(row)); }
  }
  const db = {
    prepare: (sql: string) => new Statement(sql),
    async batch(statements: Statement[]) {
      if (statements.length > 100) throw new Error('D1 batch limit');
      const checkpoint = statements.findIndex(s => s.sql.startsWith('INSERT INTO article_organizer_inputs('));
      if (checkpoint >= 0 && checkpointCountdown > 0 && --checkpointCountdown === 0) {
        checkpointBeforeFailure = sqlite.prepare('SELECT * FROM article_organizer_inputs ORDER BY article_id').all();
      }
      sqlite.exec('SAVEPOINT d1_batch');
      try {
        const results = statements.map((s, index) => {
          const result = execute(s.sql, s.params);
          if (checkpointBeforeFailure && !injected && index === checkpoint) {
            injected = true;
            // A constraint failure after the checkpoint write must roll back
            // the entire transaction, including preceding history writes.
            sqlite.exec("UPDATE article_organizer_runs SET status='invalid' WHERE status='running'");
            throw new Error('missing running run for injection');
          }
          return result;
        });
        sqlite.exec('RELEASE d1_batch');
        return results;
      } catch (error) { sqlite.exec('ROLLBACK TO d1_batch; RELEASE d1_batch'); throw error; }
    },
  };
  vi.stubGlobal('fetch', async () => { throw new Error('Network disabled'); });
  try {
    sqlite.exec('PRAGMA foreign_keys=OFF');
    for (const file of readdirSync(migrations).filter(f => f.endsWith('.sql')).sort()) sqlite.exec(readFileSync(new URL(file, migrations), 'utf8'));
    sqlite.exec('PRAGMA foreign_keys=ON');
    const now = new Date().toISOString();
    sqlite.prepare(`INSERT INTO sources(id,source_key,name,base_url,lottery_id,license_status,access_status,is_enabled,created_at,updated_at)
      VALUES(1,'scale','测试','https://scale.test','new_macau_mark_six','approved','allowed',1,?,?)`).run(now, now);
    sqlite.prepare(`INSERT INTO source_columns(id,source_id,column_key,name,list_url,rules_json,schedule_json,is_enabled,created_at,updated_at)
      VALUES(2,1,'scale','测试','https://scale.test','{}','{}',1,?,?)`).run(now, now);
    sqlite.prepare("INSERT INTO archives(archive_date,lottery_id,updated_at) VALUES('2026-12-22','new_macau_mark_six',?)").run(now);
    sqlite.prepare(`INSERT INTO collection_issue_state(lottery_id,issue_no,issue_epoch,latest_draw_issue,open_time,effective_at,observed_at,source,source_payload_hash,status,updated_at)
      VALUES('new_macau_mark_six',356,1,355,'2026-12-22T13:30:00Z',?,?,?,'fixture','confirmed',?)`)
      .run(now, now, 'https://macaumarksix.com/api/macaujc2.com', now);
    const addIssue = (issue: number, epoch: number, large: boolean) => {
      const task = sqlite.prepare(`INSERT INTO collection_tasks(task_key,task_type,source_id,column_id,status,progress,payload_json,issue_epoch,created_at,updated_at)
        VALUES(?,'collect',1,2,'completed','completed',?,?,?,?) RETURNING id`)
        .get(`task-${issue}`, JSON.stringify({ currentIssue: issue }), epoch, now, now)!;
      const article = sqlite.prepare(`INSERT INTO articles(lottery_id,source_id,source_column_id,archive_date,issue_no,source_article_id,
        title,body_html,body_text,source_url,collected_at,updated_at,content_hash,review_status,is_prediction,is_deleted)
        VALUES('new_macau_mark_six',1,2,'2026-12-22',?,?,?,'',?,'https://scale.test',?,?,?,'approved',1,0)`);
      const ledger = sqlite.prepare(`INSERT INTO collector_ingest_ledger(ingest_idempotency_key,task_id,source_id,column_id,source_article_id,content_hash,status,created_at,updated_at)
        VALUES(?,?,1,2,?,?,'committed',?,?)`);
      sqlite.exec('BEGIN');
      try {
        for (let i = 0; i < total; i++) {
          const name = `系列${String.fromCodePoint(0x4e00 + i)}`;
          const key = `${issue}-${i}`;
          const body = `${issue}期：${name}\n${issue}期 ${name}号码：【3尾】开 ??` + (large ? `\n${'文'.repeat(4000)}\0` : '');
          article.run(issue, key, `${issue}期：${name}`, body, now, now, key);
          ledger.run(key, task.id, key, key, now, now);
        }
        sqlite.exec('COMMIT');
      } catch (error) { sqlite.exec('ROLLBACK'); throw error; }
    };
    const env = { DB: db, WORKER_ENVIRONMENT: 'preview' } as unknown as Env;
    addIssue(356, 1, false);
    const initial = await organizeArticles(env, 'manual');
    expect(initial.completed, initial.error).toBe(true);
    expect(initial.seriesCount).toBe(total);
    const rows = (table: string, order: string) => sqlite.prepare(`SELECT * FROM ${table} ORDER BY ${order}`).all();
    const inputs = rows('article_organizer_inputs', 'article_id');
    const snapshots = rows('article_organizer_evidence_snapshots', 'id');
    const evidence = rows('article_organizer_evidence', 'id');
    const historicalRecords = () => sqlite.prepare(`SELECT id,series_id,issue_key,pick_text,numbers_json
      FROM article_organizer_records WHERE issue_no=356 ORDER BY id`).all();
    const records = historicalRecords();
    expect(inputs).toHaveLength(total);
    expect(snapshots).toHaveLength(total);
    expect(records).toHaveLength(total);
    sqlite.prepare(`UPDATE collection_issue_state SET issue_no=357,issue_epoch=2,latest_draw_issue=356,
      open_time='2026-12-23T13:30:00Z'`).run();
    addIssue(357, 2, true);
    // Fail the second page after the first has committed.
    checkpointCountdown = 2;
    const failed = await organizeArticles(env, 'manual');
    expect(failed.completed).toBe(false);
    expect(injected, failed.error).toBe(true);
    // No input checkpoint may claim the rollover before all its writes succeed.
    expect(checkpointBeforeFailure).toBeDefined();
    expect(rows('article_organizer_inputs', 'article_id')).toEqual(checkpointBeforeFailure);
    expect(historicalRecords()).toEqual(records);
    expect(Number(sqlite.prepare(`SELECT count(*) n FROM article_organizer_runs WHERE status='completed' AND current_issue=357
      AND (CASE WHEN json_valid(change_summary_json) THEN json_extract(change_summary_json,'$.operation') END) IS NOT 'roll_window_page'`)
      .get()?.n)).toBe(0);
    const preserves = (table: string, original: ReturnType<typeof rows>) => {
      const current = new Map(rows(table, 'id').map(r => [r.id, r]));
      expect(original.map(r => current.get(r.id))).toEqual(original);
    };
    preserves('article_organizer_evidence_snapshots', snapshots);
    preserves('article_organizer_evidence', evidence);
    expect(historicalRecords()).toEqual(records);
    // Bounded pages may require several calls. Only the final page may
    // publish the new overall issue identity.
    let retry = await organizeArticles(env, 'manual');
    for (let attempt = 0; retry.pending && attempt < 12; attempt++) {
      expect(retry.error).toBe('article_organizer_rollover_pending');
      const completed = sqlite.prepare(`SELECT current_issue FROM article_organizer_runs WHERE status='completed'
        AND (CASE WHEN json_valid(change_summary_json) THEN json_extract(change_summary_json,'$.operation') END) IS NOT 'roll_window_page'
        ORDER BY rowid DESC LIMIT 1`).get();
      expect(completed?.current_issue).toBe(356);
      preserves('article_organizer_evidence_snapshots', snapshots);
      preserves('article_organizer_evidence', evidence);
      retry = await organizeArticles(env, 'manual');
    }
    expect(retry.completed, retry.error).toBe(true);
    expect(retry.seriesCount).toBe(total);
    expect(Number(sqlite.prepare("SELECT count(*) n FROM article_organizer_records WHERE issue_no=357 AND mark='prediction'").get()?.n)).toBe(total);
    expect(rows('article_organizer_inputs', 'article_id')).toHaveLength(total * 2);
    preserves('article_organizer_evidence_snapshots', snapshots);
    preserves('article_organizer_evidence', evidence);
    const fragmentBytes = Number(sqlite.prepare(`SELECT sum(length(CAST(body_fragment AS BLOB))) AS n
      FROM article_organizer_evidence_snapshots WHERE issue_no=357`).get()?.n);
    expect(fragmentBytes).toBeGreaterThan(8 * 1024 * 1024);
    expect(sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  } finally { sqlite.close(); vi.unstubAllGlobals(); }
}, 180_000);
