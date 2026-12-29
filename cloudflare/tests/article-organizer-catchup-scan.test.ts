import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { organizeArticles } from '../src/article-organizer';

const authority = 'https://macaumarksix.com/api/macaujc2.com';
const collected = '2026-12-29T12:33:00.000Z';

function fixture(count: number) {
  const sqlite = new DatabaseSync(':memory:');
  const directory = new URL('../migrations/', import.meta.url);
  for (const name of readdirSync(fileURLToPath(directory)).filter(n => n.endsWith('.sql')).sort())
    sqlite.exec(readFileSync(new URL(name, directory), 'utf8'));
  const source = Number(sqlite.prepare(`INSERT INTO sources(source_key,name,base_url,lottery_id,license_status,access_status,is_enabled,created_at,updated_at)
    VALUES('scan','source','https://fixture.test','new_macau_mark_six','approved','allowed',1,?,?) RETURNING id`).get(collected,collected)!.id);
  const column = Number(sqlite.prepare(`INSERT INTO source_columns(source_id,column_key,name,list_url,rules_json,schedule_json,is_enabled,created_at,updated_at)
    VALUES(?,'scan','column','https://fixture.test/list','{}','{}',1,?,?) RETURNING id`).get(source,collected,collected)!.id);
  sqlite.prepare(`INSERT INTO collection_issue_state(lottery_id,issue_no,issue_epoch,latest_draw_issue,open_time,effective_at,observed_at,source,status,updated_at)
    VALUES('new_macau_mark_six',364,15,363,?,?,?,?,'confirmed',?)`)
    .run('2026-12-29T13:32:32.000Z',collected,collected,authority,collected);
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
    const key = 'article-'+i, hash = 'hash-'+i, title = '系列'+String(i).padStart(5,'0');
    insert.run(source,column,363,key,'2026年363期 '+title,'363期 '+title+'：【4尾】开 ??','https://fixture.test',collected,collected,hash);
    ledger.run(key,task,source,column,key,hash,collected,collected);
  }
  const rankings: string[][] = [];
  function execute(sql: string, params: SQLInputValue[]) {
    if (sql.includes('WITH wanted AS (SELECT value AS scope'))
      rankings.push(sqlite.prepare('EXPLAIN QUERY PLAN '+sql).all(...params).map(r => String(r.detail)));
    const before = Number(sqlite.prepare('SELECT total_changes() n').get()!.n);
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
    sqlite.exec('SAVEPOINT batch');
    try { const result = statements.map(s => execute(s.sql,s.params)); sqlite.exec('RELEASE batch'); return result; }
    catch (error) { sqlite.exec('ROLLBACK TO batch; RELEASE batch'); throw error; }
  }} as unknown as D1Database;
  return { sqlite, env: { DB: db }, rankings };
}

describe('catch-up annual selection read budget', () => {
  it('ranks once per page and retains legacy and materialized articles', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    const f = fixture(55);
    try {
      f.sqlite.exec(`UPDATE articles SET title=(SELECT title FROM articles WHERE id=1),
        body_text=(SELECT body_text FROM articles WHERE id=1);
        UPDATE articles SET source_column_id=NULL WHERE id=1;`);
      const first = await organizeArticles(f.env,'manual',{ catchUp: true });
      expect(first, first.error).toMatchObject({ completed: false, pending: true });
      expect(f.rankings).toHaveLength(1);
      const last = await organizeArticles(f.env,'manual',{ catchUp: true });
      expect(last, last.error).toMatchObject({ completed: true });
      expect(f.rankings).toHaveLength(2);
      expect(f.rankings[1].some(p => p.includes('idx_article_organizer_inputs_series'))).toBe(true);
      expect(Number(f.sqlite.prepare('SELECT count(*) n FROM article_organizer_inputs').get()!.n)).toBe(55);
      expect(Number(f.sqlite.prepare('SELECT count(*) n FROM article_organizer_records WHERE issue_no=363').get()!.n)).toBeGreaterThan(0);
    } finally { f.sqlite.close(); vi.unstubAllGlobals(); }
  }, 120000);

  it('probes the series index with a large unrelated checkpoint history', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    const f = fixture(12055);
    try {
      f.sqlite.exec(`UPDATE articles SET issue_no=362 WHERE id<=12000;
        INSERT INTO article_organizer_inputs(article_id,source_id,column_id,issue_no,content_hash,series_key,
          is_eligible,updated_checkpoint_at,issue_key,issue_year)
        SELECT id,source_id,source_column_id,issue_no,content_hash,'history|' || id,1,updated_at,'2026-362',2026
        FROM articles WHERE id<=12000;`);
      const page = await organizeArticles(f.env,'manual',{ catchUp: true });
      expect(page, page.error).toMatchObject({ completed: false, pending: true });
      expect(f.rankings).toHaveLength(1);
      expect(f.rankings[0].some(p => /SEARCH x USING INDEX idx_article_organizer_inputs_series/.test(p))).toBe(true);
      expect(f.rankings[0].filter(p => /SEARCH x USING INDEX idx_article_organizer_inputs_series/.test(p))).toHaveLength(1);
      expect(f.rankings[0].some(p => /SCAN x(?:\s|$)/.test(p))).toBe(false);
      expect(Number(f.sqlite.prepare('SELECT count(*) n FROM article_organizer_inputs WHERE issue_no=362').get()!.n)).toBe(12000);
    } finally { f.sqlite.close(); vi.unstubAllGlobals(); }
  }, 120000);
});
