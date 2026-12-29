import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { organizeArticles } from '../src/article-organizer';

const authority = 'https://macaumarksix.com/api/macaujc2.com';
const collected = '2026-12-29T12:33:00.000Z';
function fixture(count: number) {
  const sqlite = new DatabaseSync(':memory:');
  const directory = new URL('../migrations/', import.meta.url);
  for (const name of readdirSync(fileURLToPath(directory)).filter(n => n.endsWith('.sql')).sort())
    sqlite.exec(readFileSync(new URL(name, directory), 'utf8'));
  const source = Number(sqlite.prepare(`INSERT INTO sources(source_key,name,base_url,lottery_id,license_status,access_status,is_enabled,created_at,updated_at)
    VALUES('budget','测试来源','https://fixture.test','new_macau_mark_six','approved','allowed',1,?,?) RETURNING id`).get(collected,collected)!.id);
  const column = Number(sqlite.prepare(`INSERT INTO source_columns(source_id,column_key,name,list_url,rules_json,schedule_json,is_enabled,created_at,updated_at)
    VALUES(?,'budget','测试栏目','https://fixture.test/list','{}','{}',1,?,?) RETURNING id`).get(source,collected,collected)!.id);
  sqlite.prepare(`INSERT INTO collection_issue_state(lottery_id,issue_no,issue_epoch,latest_draw_issue,open_time,effective_at,observed_at,source,status,updated_at)
    VALUES('new_macau_mark_six',364,15,363,?,?,?,?,'confirmed',?)`).run('2026-12-29T13:32:32.000Z',collected,collected,authority,collected);
  sqlite.prepare("INSERT INTO archives(archive_date,lottery_id,updated_at) VALUES('2026-12-29','new_macau_mark_six',?)").run(collected);
  const draw = sqlite.prepare(`INSERT INTO issues(lottery_id,issue_year,issue_no,draw_date,draw_time,numbers_json,source_ref,source_verified,status,created_at,updated_at)
    VALUES('new_macau_mark_six',2026,?,?,?,?,?,0,'source_reported',?,?)`);
  for (const [issue,date] of [[362,'2026-12-28'],[363,'2026-12-29']] as const)
    draw.run(issue,date,date+'T13:32:32.000Z','[1,2,3,4,5,6,7]',authority,collected,collected);
  const resolution = { targetIssue: 363, latestDrawIssue: 362, openTime: '2026-12-28T13:32:32.000Z', source: authority,
    basis: 'next-scheduled-after-latest-draw', issueEpoch: 14 };
  const task = Number(sqlite.prepare(`INSERT INTO collection_tasks(task_key,task_type,source_id,column_id,issue_epoch,payload_json,created_at,updated_at)
    VALUES('task','listing',?,?,14,?,?,?) RETURNING id`).get(source,column,JSON.stringify({ currentIssue: 363, issueEpoch: 14,
      currentIssueResolution: resolution }),collected,collected)!.id);
  const insert = sqlite.prepare(`INSERT INTO articles(lottery_id,source_id,source_column_id,archive_date,issue_no,source_article_id,title,body_text,source_url,collected_at,updated_at,content_hash,review_status)
    VALUES('new_macau_mark_six',?,?,'2026-12-29',?,?,?,?,?,?,?,?,'approved')`);
  const ledger = sqlite.prepare(`INSERT INTO collector_ingest_ledger(ingest_idempotency_key,task_id,source_id,column_id,source_article_id,content_hash,status,created_at,updated_at)
    VALUES(?,?,?,?,?,?,'committed',?,?)`);
  for (let i=0; i<count; i++) {
    const key = 'article-'+i, hash = 'hash-'+i, title = '系列'+String(i).padStart(4,'0');
    insert.run(source,column,363,key,'2026年363期 '+title,'363期 '+title+'：【4尾】开 ??','https://fixture.test',collected,collected,hash);
    ledger.run(key,task,source,column,key,hash,collected,collected);
  }
  const queries: Array<{ sql: string; plan: string[] }> = [];
  let failPage = false;
  function execute(sql: string, params: SQLInputValue[]) {
    const before = Number(sqlite.prepare('SELECT total_changes() n').get()!.n);
    if (sql.includes('FROM articles a NOT INDEXED')) {
      const plan = sqlite.prepare('EXPLAIN QUERY PLAN '+sql).all(...params).map(r => String(r.detail));
      queries.push({ sql, plan });
    } else queries.push({ sql, plan: [] });
    const results = sqlite.prepare(sql).all(...params);
    const changes = Number(sqlite.prepare('SELECT total_changes() n').get()!.n)-before;
    return { success: true, results, meta: { changes, rows_read: 0, rows_written: changes, duration: 0 } };
  }
  class Statement {
    constructor(readonly sql: string, readonly params: SQLInputValue[] = []) {}
    bind(...params: SQLInputValue[]) { return new Statement(this.sql,params); }
    async all() { return execute(this.sql,this.params); }
    async run() { return execute(this.sql,this.params); }
    async first() { return execute(this.sql,this.params).results[0] ?? null; }
  }
  const db = { prepare: (sql: string) => new Statement(sql), async batch(statements: Statement[]) {
    const summary = statements.at(-1)?.params.find(p => typeof p === 'string' && p.includes('"operation":"catch_up'));
    if (failPage && summary) { failPage = false; throw new Error('SQLITE_CONSTRAINT injected'); }
    sqlite.exec('SAVEPOINT batch');
    try { const result = statements.map(s => execute(s.sql,s.params)); sqlite.exec('RELEASE batch'); return result; }
    catch (error) { sqlite.exec('ROLLBACK TO batch; RELEASE batch'); throw error; }
  }} as unknown as D1Database;
  return { sqlite, env: { DB: db }, queries, fail: () => { failPage = true; } };
}
afterEach(() => vi.unstubAllGlobals());

describe('catch-up read budget', () => {
  it('uses rowid probes for selected and recent articles, and resumes after a failed page', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    const f = fixture(55);
    try {
      // Exercise the legacy lookup as well as materialized column links.
      f.sqlite.exec('UPDATE articles SET source_column_id=NULL WHERE id=1');
      // A dirty, unrelated historical issue must never enter the repair pass.
      f.sqlite.exec('UPDATE articles SET issue_no=362 WHERE id=2');
      const first = await organizeArticles(f.env,'manual',{ catchUp: true });
      expect(first).toMatchObject({ completed: false, pending: true });
      expect(Number(f.sqlite.prepare("SELECT count(*) n FROM article_organizer_runs WHERE status='completed' AND json_extract(change_summary_json,'$.operation')='catch_up_page'").get()!.n)).toBe(1);
      expect(f.queries.some(q => q.sql.includes('INSERT INTO article_organizer_scope(id,raw_materials'))).toBe(false);
      const cursor = f.sqlite.prepare("SELECT json_extract(change_summary_json,'$._catchUp.cursor') cursor FROM article_organizer_runs WHERE status='completed' AND json_extract(change_summary_json,'$.operation')='catch_up_page'").get()!.cursor;
      f.fail();
      expect(await organizeArticles(f.env,'manual',{ catchUp: true })).toMatchObject({ completed: false });
      const resumed = await organizeArticles(f.env,'manual',{ catchUp: true });
      expect(resumed, resumed.error).toMatchObject({ completed: true });
      expect(Number(cursor)).toBeGreaterThan(0);
      expect(Number(f.sqlite.prepare("SELECT count(*) n FROM article_organizer_records WHERE issue_no=363 AND mark='prediction'").get()!.n)).toBe(54);
      expect(Number(f.sqlite.prepare('SELECT valid_text_materials FROM article_organizer_scope WHERE id=1').get()!.valid_text_materials)).toBe(54);
      expect(resumed.changeSummary?.newSeries).toBe(54);
      expect(resumed.changeSummary?.newCurrentRecords).toBe(54);
      const repeated = await organizeArticles(f.env,'manual',{ catchUp: true });
      expect(repeated, repeated.error).toMatchObject({ completed: true });
      expect(repeated.changeSummary?.newSeries).toBe(54);
      const plans = f.queries.filter(q => q.sql.includes('FROM articles a NOT INDEXED'));
      expect(f.queries.some(q => q.sql.includes('WITH wanted AS (SELECT value AS scope'))).toBe(true);
      expect(plans.some(q => q.sql.includes('collector_ingest_ledger l'))).toBe(true);
      for (const q of plans) {
        expect(q.plan.some(p => /SEARCH a USING INTEGER PRIMARY KEY/.test(p)), q.plan.join('\n')).toBe(true);
        expect(q.plan.some(p => /SCAN (?:TABLE )?a(?:\s|$)/.test(p)), q.plan.join('\n')).toBe(false);
      }
      expect(f.queries.some(q => /ROW_NUMBER\(\) OVER \(PARTITION BY l.source_id,l.source_article_id/.test(q.sql))).toBe(false);
    } finally { f.sqlite.close(); }
  }, 120000);
});
