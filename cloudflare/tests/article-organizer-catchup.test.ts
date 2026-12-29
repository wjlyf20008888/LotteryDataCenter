import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { organizeArticles, readOrganizerCatchUpTarget } from '../src/article-organizer';

const authority = 'https://macaumarksix.com/api/macaujc2.com';
const priorDraw = '2026-12-28T13:32:32.000Z';
const targetDraw = '2026-12-29T13:32:32.000Z';
const collected = '2026-12-29T12:33:00.000Z';

function fixture(count = 3) {
  const sqlite = new DatabaseSync(':memory:');
  const directory = new URL('../migrations/', import.meta.url);
  for (const name of readdirSync(fileURLToPath(directory)).filter(n => n.endsWith('.sql')).sort())
    sqlite.exec(readFileSync(new URL(name, directory), 'utf8'));
  const source = Number(sqlite.prepare(`INSERT INTO sources(source_key,name,base_url,lottery_id,license_status,access_status,is_enabled,created_at,updated_at)
    VALUES('catchup','测试来源','https://fixture.test','new_macau_mark_six','approved','allowed',1,?,?) RETURNING id`).get(collected,collected)!.id);
  const column = Number(sqlite.prepare(`INSERT INTO source_columns(source_id,column_key,name,list_url,rules_json,schedule_json,is_enabled,created_at,updated_at)
    VALUES(?,'catchup','测试栏目','https://fixture.test/list','{}','{}',1,?,?) RETURNING id`).get(source,collected,collected)!.id);
  sqlite.prepare(`INSERT INTO collection_issue_state(lottery_id,issue_no,issue_epoch,latest_draw_issue,open_time,effective_at,observed_at,source,status,updated_at)
    VALUES('new_macau_mark_six',364,15,363,?,?,?,?,'confirmed',?)`).run(targetDraw,collected,collected,authority,collected);
  sqlite.prepare("INSERT INTO archives(archive_date,lottery_id,updated_at) VALUES('2026-12-29','new_macau_mark_six',?)").run(collected);
  const draw = sqlite.prepare(`INSERT INTO issues(lottery_id,issue_year,issue_no,draw_date,draw_time,numbers_json,source_ref,source_verified,status,created_at,updated_at)
    VALUES('new_macau_mark_six',2026,?,?,?,?,?,0,'source_reported',?,?)`);
  for (const [issue, date, time] of [[362,'2026-12-28',priorDraw],[363,'2026-12-29',targetDraw]] as const)
    draw.run(issue,date,time,'[1,2,3,4,5,6,7]',authority,collected,collected);
  const resolution = { targetIssue: 363, latestDrawIssue: 362, openTime: priorDraw, source: authority,
    basis: 'next-scheduled-after-latest-draw', issueEpoch: 14 };
  const task = Number(sqlite.prepare(`INSERT INTO collection_tasks(task_key,task_type,source_id,column_id,issue_epoch,payload_json,created_at,updated_at)
    VALUES('task','listing',?,?,14,?,?,?) RETURNING id`).get(source,column,JSON.stringify({ currentIssue: 363, issueEpoch: 14,
      currentIssueResolution: resolution }),collected,collected)!.id);
  const insert = sqlite.prepare(`INSERT INTO articles(lottery_id,source_id,source_column_id,archive_date,issue_no,source_article_id,title,body_text,source_url,collected_at,updated_at,content_hash,review_status)
    VALUES('new_macau_mark_six',?,?,'2026-12-29',?,?,?,?,?,?,?,?,'approved') RETURNING id`);
  const ledger = sqlite.prepare(`INSERT INTO collector_ingest_ledger(ingest_idempotency_key,task_id,source_id,column_id,source_article_id,content_hash,status,created_at,updated_at)
    VALUES(?,?,?,?,?,?,'committed',?,?)`);
  for (let i=0;i<count;i++) {
    const key = `article-${i}`, hash = `hash-${i}`, title = `系列${String(i).padStart(4,'0')}`;
    insert.get(source,column,363,key,`2026年363期 ${title}`,`363期 ${title}：【4尾】开 ??`,'https://fixture.test',collected,collected,hash);
    ledger.run(key,task,source,column,key,hash,collected,collected);
  }
  let failFinal = false;
  let beforeBatch: (() => void) | undefined;
  function execute(sql: string, params: SQLInputValue[]) {
    const before = Number(sqlite.prepare('SELECT total_changes() n').get()!.n);
    const results = sqlite.prepare(sql).all(...params);
    const changes = Number(sqlite.prepare('SELECT total_changes() n').get()!.n) - before;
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
    if (summary) { const hook = beforeBatch; beforeBatch = undefined; hook?.(); }
    if (failFinal && typeof summary === 'string' && summary.includes('"operation":"catch_up"')) {
      failFinal = false; throw new Error('SQLITE_CONSTRAINT injected final page failure');
    }
    sqlite.exec('SAVEPOINT batch');
    try { const result = statements.map(s => execute(s.sql,s.params)); sqlite.exec('RELEASE batch'); return result; }
    catch (error) { sqlite.exec('ROLLBACK TO batch; RELEASE batch'); throw error; }
  }} as unknown as D1Database;
  return { sqlite, env: { DB: db }, task, source, column, insert, ledger,
    failFinal: () => { failFinal = true; }, onBatch: (hook: () => void) => { beforeBatch = hook; } };
}

afterEach(() => vi.unstubAllGlobals());

// Model the migrated legacy window: numeric keys, no year/epoch or matching
// historical ingest ledger, with durable snapshots whose raw articles are gone.
async function legacyFixture() {
  const f = fixture(3);
  for (let i = 0; i < 3; i++) {
    const title = `平码尾数系列${String(i).padStart(4,'0')}`;
    f.sqlite.prepare('UPDATE articles SET title=?,body_text=? WHERE source_article_id=?')
      .run(`2026年363期 ${title}`, `363期 ${title}：【4尾】开 ??`, `article-${i}`);
  }
  expect(await organizeArticles(f.env,'manual',{ catchUp: true })).toMatchObject({ completed: true });
  const series = f.sqlite.prepare('SELECT * FROM article_organizer_series ORDER BY id').all();
  expect(series).toHaveLength(3);
  const current = f.sqlite.prepare('SELECT * FROM article_organizer_records WHERE issue_no=363 AND mark=\'prediction\'').all();
  expect(current).toHaveLength(3);
  f.sqlite.exec('DELETE FROM article_organizer_records; DELETE FROM article_organizer_inputs; DELETE FROM article_organizer_runs');
  const insert = f.sqlite.prepare(`INSERT INTO article_organizer_records(series_id,issue_no,issue_key,issue_year,issue_epoch,
    article_id,mark,numbers_json,pick_text,source_label,verification_status,evidence_json,updated_at)
    VALUES(?,?,?,NULL,NULL,NULL,'observed',?,?,?,'unverified','{}',?) RETURNING id`);
  const snapshot = f.sqlite.prepare(`INSERT INTO article_organizer_evidence_snapshots(record_id,source_id,column_id,
    issue_key,issue_no,issue_year,issue_epoch,article_id,raw_title,body_fragment,pick_text,numbers_json,direction,evidence_hash,captured_at)
    VALUES(?,?,?,?,?,NULL,NULL,NULL,?,?,?,?,?,?,?)`);
  for (const [i, s] of series.entries()) {
    const r = current.find(row => row.series_id === s.id)!;
    expect(String(s.series_key)).toContain('|尾数|');
    for (let no = i === 0 ? 353 : 354; no <= 362; no++) {
      const id = Number(insert.get(s.id,no,String(no),r.numbers_json,r.pick_text,r.source_label,collected)!.id);
      snapshot.run(id,f.source,f.column,String(no),no,s.raw_title,'旧正文',r.pick_text,r.numbers_json,s.direction,`legacy-${i}-${no}`,collected);
    }
    f.sqlite.prepare(`UPDATE article_organizer_series SET first_issue=?,last_issue=362,window_span=?,real_count=?,
      gap_count=0,is_ready=0,current_article_id=NULL WHERE id=?`).run(i === 0 ? 353 : 354,i === 0 ? 10 : 9,i === 0 ? 10 : 9,s.id);
  }
  // A historical spelling of the same canonical gameplay must reuse its ID.
  const first = series[0];
  f.sqlite.prepare(`UPDATE article_organizer_series SET series_key=?,gameplay='平尾' WHERE id=?`)
    .run(String(first.series_key).replace('|尾数|','|平尾|'),first.id);
  return { ...f, series };
}

describe('historical catch-up', () => {
  it('retains legacy IDs and snapshots while projecting the actual ten saved slots for each series', async () => {
    const f = await legacyFixture();
    try {
      const oldRows = f.sqlite.prepare('SELECT * FROM article_organizer_records ORDER BY id').all();
      const snapshots = f.sqlite.prepare('SELECT * FROM article_organizer_evidence_snapshots ORDER BY id').all();
      expect(await organizeArticles(f.env,'manual',{ catchUp: true })).toMatchObject({ completed: true, currentIssue: 363 });
      const series = f.sqlite.prepare('SELECT id,first_issue,last_issue,window_span,real_count,gap_count,is_ready FROM article_organizer_series ORDER BY id').all();
      expect(series).toHaveLength(3);
      expect(series.map(s => s.id)).toEqual(f.series.map(s => s.id));
      for (const s of series) expect(s).toMatchObject({ first_issue: 354, last_issue: 363, window_span: 10, real_count: 10, gap_count: 0, is_ready: 0 });
      expect(f.sqlite.prepare('SELECT * FROM article_organizer_records WHERE issue_no<363 ORDER BY id').all()).toEqual(oldRows);
      expect(f.sqlite.prepare('SELECT * FROM article_organizer_evidence_snapshots WHERE issue_no<363 ORDER BY id').all()).toEqual(snapshots);
      expect(Number(f.sqlite.prepare('SELECT count(*) n FROM article_organizer_records WHERE issue_no=353').get()!.n)).toBe(1);
      expect(await organizeArticles(f.env,'manual',{ catchUp: true })).toMatchObject({ completed: true });
      expect(f.sqlite.prepare('SELECT * FROM article_organizer_records WHERE issue_no<363 ORDER BY id').all()).toEqual(oldRows);
      expect(f.sqlite.prepare('SELECT * FROM article_organizer_evidence_snapshots WHERE issue_no<363 ORDER BY id').all()).toEqual(snapshots);
      expect(Number(f.sqlite.prepare('SELECT count(*) n FROM article_organizer_series').get()!.n)).toBe(3);
      // Replay the persistence path as well as the completed-run shortcut.
      const savedIds = f.sqlite.prepare('SELECT id,series_id,issue_key FROM article_organizer_records ORDER BY id').all();
      f.sqlite.exec('DELETE FROM article_organizer_inputs; DELETE FROM article_organizer_runs');
      expect(await organizeArticles(f.env,'manual',{ catchUp: true })).toMatchObject({ completed: true });
      expect(f.sqlite.prepare('SELECT id,series_id,issue_key FROM article_organizer_records ORDER BY id').all()).toEqual(savedIds);
      expect(f.sqlite.prepare('SELECT * FROM article_organizer_evidence_snapshots WHERE issue_no<363 ORDER BY id').all()).toEqual(snapshots);
      expect(f.sqlite.prepare('SELECT id,first_issue,last_issue,window_span,real_count,gap_count,is_ready FROM article_organizer_series ORDER BY id').all()).toEqual(series);
    } finally { f.sqlite.close(); }
  });

  it('keeps legacy data and series metadata intact on failure and resumes safely', async () => {
    const f = await legacyFixture();
    try {
      const read = () => ['article_organizer_series','article_organizer_records','article_organizer_evidence_snapshots']
        .map(table => f.sqlite.prepare(`SELECT * FROM ${table} ORDER BY id`).all());
      const before = read();
      f.failFinal();
      expect(await organizeArticles(f.env,'manual',{ catchUp: true })).toMatchObject({ completed: false });
      expect(read()).toEqual(before);
      expect(await organizeArticles(f.env,'manual',{ catchUp: true })).toMatchObject({ completed: true });
    } finally { f.sqlite.close(); }
  });

  it('blocks ambiguous annual and numeric records in the same window', async () => {
    const f = await legacyFixture();
    try {
      f.sqlite.prepare(`INSERT INTO article_organizer_records(series_id,issue_no,issue_key,issue_year,mark,updated_at)
        VALUES(?,362,'2026-362',2026,'observed',?)`).run(f.series[0].id,collected);
      const before = f.sqlite.prepare('SELECT * FROM article_organizer_records ORDER BY id').all();
      expect(await organizeArticles(f.env,'manual',{ catchUp: true })).toMatchObject({ completed: false });
      expect(f.sqlite.prepare('SELECT * FROM article_organizer_records ORDER BY id').all()).toEqual(before);
    } finally { f.sqlite.close(); }
  });

  it('blocks a legacy alias without a matching scoped snapshot', async () => {
    const f = await legacyFixture();
    try {
      f.sqlite.prepare(`UPDATE article_organizer_evidence_snapshots SET raw_title='其他系列' WHERE record_id IN
        (SELECT id FROM article_organizer_records WHERE series_id=?)`).run(f.series[0].id);
      const before = f.sqlite.prepare('SELECT * FROM article_organizer_series ORDER BY id').all();
      expect(await organizeArticles(f.env,'manual',{ catchUp: true })).toMatchObject({ completed: false });
      expect(f.sqlite.prepare('SELECT * FROM article_organizer_series ORDER BY id').all()).toEqual(before);
      expect(Number(f.sqlite.prepare('SELECT count(*) n FROM article_organizer_records WHERE issue_no=363').get()!.n)).toBe(0);
    } finally { f.sqlite.close(); }
  });

  it('rolls back an alias rename when its snapshot proof changes concurrently', async () => {
    const f = await legacyFixture();
    try {
      const before = f.sqlite.prepare('SELECT * FROM article_organizer_series ORDER BY id').all();
      f.onBatch(() => { f.sqlite.prepare(`UPDATE article_organizer_evidence_snapshots SET raw_title='changed' WHERE record_id IN
        (SELECT id FROM article_organizer_records WHERE series_id=?)`).run(f.series[0].id); });
      expect(await organizeArticles(f.env,'manual',{ catchUp: true })).toMatchObject({ completed: false });
      expect(f.sqlite.prepare('SELECT * FROM article_organizer_series ORDER BY id').all()).toEqual(before);
      expect(Number(f.sqlite.prepare('SELECT count(*) n FROM article_organizer_records WHERE issue_no=363').get()!.n)).toBe(0);
    } finally { f.sqlite.close(); }
  });

  it('rejects a concurrent legacy window change before publishing counts', async () => {
    const f = await legacyFixture();
    try {
      f.onBatch(() => { f.sqlite.prepare(`UPDATE article_organizer_records SET pick_text='changed' WHERE series_id=? AND issue_no=362`).run(f.series[0].id); });
      expect(await organizeArticles(f.env,'manual',{ catchUp: true })).toMatchObject({ completed: false });
      expect(Number(f.sqlite.prepare('SELECT count(*) n FROM article_organizer_records WHERE issue_no=363').get()!.n)).toBe(0);
      expect(f.sqlite.prepare('SELECT last_issue FROM article_organizer_series WHERE id=?').get(f.series[0].id)).toMatchObject({ last_issue: 362 });
    } finally { f.sqlite.close(); }
  });
  it('uses the committed prior epoch and pre-draw times without promoting source verification', async () => {
    const f = fixture();
    const fetch = vi.fn(() => { throw new Error('network forbidden'); }); vi.stubGlobal('fetch',fetch);
    try {
      expect(await readOrganizerCatchUpTarget(f.env,364)).toBe(363);
      const result = await organizeArticles(f.env,'manual',{ catchUp: true });
      expect(result).toMatchObject({ completed: true, currentIssue: 363 });
      const records = f.sqlite.prepare('SELECT mark,verification_status,issue_epoch,issue_year FROM article_organizer_records WHERE issue_no=363').all();
      expect(records).toHaveLength(3);
      for (const row of records) expect(row).toMatchObject({ mark: 'prediction', verification_status: 'not_applicable', issue_epoch: 14, issue_year: 2026 });
      expect(f.sqlite.prepare('SELECT DISTINCT source_verified FROM issues').all()).toEqual([{ source_verified: 0 }]);
      expect(f.sqlite.prepare('SELECT issue_no,issue_epoch FROM collection_issue_state').get()).toMatchObject({ issue_no: 364, issue_epoch: 15 });
      expect(fetch).not.toHaveBeenCalled();
    } finally { f.sqlite.close(); }
  });

  it('leaves late or unprovable content unverified', async () => {
    const f = fixture();
    try {
      f.sqlite.prepare("UPDATE articles SET updated_at=? WHERE source_article_id='article-1'").run('2026-12-29T13:33:00.000Z');
      f.sqlite.prepare("UPDATE articles SET collected_at='2026-12-29 12:33:00' WHERE source_article_id='article-2'").run();
      expect(await organizeArticles(f.env,'manual',{ catchUp: true })).toMatchObject({ completed: true });
      const rows = f.sqlite.prepare(`SELECT r.mark,r.verification_status,a.source_article_id AS id FROM article_organizer_records r
        JOIN articles a ON a.id=r.article_id WHERE r.issue_no=363 ORDER BY a.source_article_id`).all();
      expect(rows.map(r => [r.mark,r.verification_status])).toEqual([
        ['prediction','not_applicable'],['unverified','unverified'],['unverified','unverified']]);
    } finally { f.sqlite.close(); }
  });

  it('does not promote an article without a paired prediction', async () => {
    const f = fixture(1);
    try {
      f.sqlite.prepare("UPDATE articles SET title='2026年363期 无预测',body_text='363期 无预测：暂无内容'").run();
      expect(await organizeArticles(f.env,'manual',{ catchUp: true })).toMatchObject({ completed: true });
      expect(Number(f.sqlite.prepare("SELECT count(*) n FROM article_organizer_records WHERE issue_no=363 AND mark='prediction'").get()!.n)).toBe(0);
    } finally { f.sqlite.close(); }
  });

  it('resumes a committed page after a failed final page', async () => {
    const f = fixture(52);
    try {
      f.failFinal();
      expect(await organizeArticles(f.env,'manual',{ catchUp: true })).toMatchObject({ completed: false, pending: true });
      const count = () => Number(f.sqlite.prepare("SELECT count(*) n FROM article_organizer_records WHERE issue_no=363 AND mark='prediction'").get()!.n);
      expect(count()).toBe(48);
      expect(await organizeArticles(f.env,'manual',{ catchUp: true })).toMatchObject({ completed: false });
      expect(count()).toBe(48);
      expect(await organizeArticles(f.env,'manual',{ catchUp: true })).toMatchObject({ completed: true });
      expect(count()).toBe(52);
      expect(await organizeArticles(f.env,'manual',{ catchUp: true })).toMatchObject({ completed: true });
      expect(count()).toBe(52);
    } finally { f.sqlite.close(); }
  });

  it('continues a full 1,278 article catch-up across bounded requests', async () => {
    const f = fixture(1278);
    try {
      let result = await organizeArticles(f.env,'manual',{ catchUp: true });
      expect(result).toMatchObject({ completed: false, pending: true, error: 'article_organizer_catchup_pending' });
      let requests = 1;
      while (result.pending && requests < 40) {
        result = await organizeArticles(f.env,'manual',{ catchUp: true });
        requests++;
      }
      expect(result).toMatchObject({ completed: true, currentIssue: 363 });
      expect(requests).toBe(27);
      expect(Number(f.sqlite.prepare("SELECT count(*) n FROM article_organizer_records WHERE issue_no=363 AND mark='prediction'").get()!.n)).toBe(1278);
      expect(Number(f.sqlite.prepare("SELECT count(*) n FROM article_organizer_runs WHERE status='completed' AND json_extract(change_summary_json,'$.operation')='catch_up_page'").get()!.n)).toBe(26);
    } finally { f.sqlite.close(); }
  }, 120000);

  it('revisits changed target articles behind the cursor without including other issues', async () => {
    const f = fixture(52);
    try {
      expect(await organizeArticles(f.env,'manual',{ catchUp: true })).toMatchObject({ completed: false, pending: true });
      f.sqlite.prepare("UPDATE articles SET issue_no=362,updated_at=? WHERE id=1").run('2026-12-29T12:40:00.000Z');
      f.sqlite.prepare("UPDATE articles SET updated_at=? WHERE id=2").run('2026-12-29T12:40:00.000Z');
      let result = await organizeArticles(f.env,'manual',{ catchUp: true });
      for (let i=0; result.pending && i<5; i++) result = await organizeArticles(f.env,'manual',{ catchUp: true });
      expect(result).toMatchObject({ completed: true });
      expect(Number(f.sqlite.prepare("SELECT count(*) n FROM article_organizer_records WHERE issue_no=363 AND mark='prediction'").get()!.n)).toBe(52);
      expect(Number(f.sqlite.prepare("SELECT count(*) n FROM article_organizer_records WHERE issue_no=362 AND mark='prediction'").get()!.n)).toBe(0);
    } finally { f.sqlite.close(); }
  });

  it('rejects newer articles, a newer completed run, and changed control during commit', async () => {
    const f = fixture();
    try {
      f.insert.get(f.source,f.column,364,'new','364期 新','364期 新：【4尾】','https://fixture.test',collected,collected,'new');
      await expect(organizeArticles(f.env,'manual',{ catchUp: true })).rejects.toThrow('newer_articles');
      f.sqlite.prepare("DELETE FROM articles WHERE source_article_id='new'").run();
      f.sqlite.prepare(`INSERT INTO article_organizer_runs(run_id,mode,status,current_issue,started_at,finished_at,change_summary_json)
        VALUES('newer','manual','completed',364,?,?,?)`).run(collected,collected,JSON.stringify({ _issueIdentity: { issueNo: 364, issueEpoch: 15, openTime: targetDraw } }));
      await expect(organizeArticles(f.env,'manual',{ catchUp: true })).rejects.toThrow('previous_identity_unverified');
      f.sqlite.prepare("DELETE FROM article_organizer_runs WHERE run_id='newer'").run();
      f.onBatch(() => { f.sqlite.prepare('UPDATE collection_issue_state SET issue_no=365,issue_epoch=16,latest_draw_issue=364').run(); });
      expect(await organizeArticles(f.env,'manual',{ catchUp: true })).toMatchObject({ completed: false });
      expect(Number(f.sqlite.prepare('SELECT count(*) n FROM article_organizer_records').get()!.n)).toBe(0);
    } finally { f.sqlite.close(); }
  });

  it('rejects mismatched task resolution and source evidence', async () => {
    const f = fixture();
    try {
      f.sqlite.prepare("UPDATE collection_tasks SET payload_json=json_set(payload_json,'$.currentIssueResolution.basis','latest-draw-today') WHERE id=?").run(f.task);
      await expect(organizeArticles(f.env,'manual',{ catchUp: true })).rejects.toThrow('binding_unverified');
      f.sqlite.prepare('UPDATE issues SET source_ref=? WHERE issue_no=363').run('https://example.test');
      await expect(organizeArticles(f.env,'manual',{ catchUp: true })).rejects.toThrow('draw_unverified');
      await expect(organizeArticles(f.env,'automatic',{ catchUp: true })).rejects.toThrow('manual_only');
    } finally { f.sqlite.close(); }
  });

  it('rolls back if committed task evidence changes before the write', async () => {
    const f = fixture();
    try {
      f.onBatch(() => { f.sqlite.prepare("UPDATE collector_ingest_ledger SET status='rejected' WHERE source_article_id='article-1'").run(); });
      expect(await organizeArticles(f.env,'manual',{ catchUp: true })).toMatchObject({ completed: false });
      expect(Number(f.sqlite.prepare('SELECT count(*) n FROM article_organizer_records').get()!.n)).toBe(0);
    } finally { f.sqlite.close(); }
  });
});
