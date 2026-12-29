import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { readCatchUpCandidatePage, readCatchUpHistoricalBindings, readCatchUpLegacyAliasSnapshots } from '../src/organizer-catchup-pagination';

const databases: DatabaseSync[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  databases.push(sqlite);
  const directory = new URL('../migrations/', import.meta.url);
  for (const name of readdirSync(fileURLToPath(directory)).filter(n => n.endsWith('.sql')).sort())
    sqlite.exec(readFileSync(new URL(name, directory), 'utf8'));
  const time = '2026-12-29T12:00:00.000Z';
  const source = sqlite.prepare(`INSERT INTO sources(source_key,name,base_url,lottery_id,created_at,updated_at)
    VALUES(?,?, 'https://fixture.test',?,?,?) RETURNING id`);
  source.get('one','one','lottery',time,time); source.get('two','two','other',time,time);
  const column = sqlite.prepare(`INSERT INTO source_columns(source_id,column_key,name,list_url,rules_json,created_at,updated_at)
    VALUES(?,?,'column','https://fixture.test','{}',?,?) RETURNING id`);
  column.get(1,'one',time,time); column.get(1,'two',time,time); column.get(2,'one',time,time);
  const article = sqlite.prepare(`INSERT INTO articles(source_id,source_column_id,issue_no,source_article_id,title,
    source_url,collected_at,updated_at,content_hash,is_deleted,lottery_id)
    VALUES(?,?,?,?,'title','https://fixture.test',?,?,?,?,?) RETURNING id`);
  const add = (sourceId: number, columnId: number | null, issue: number, key: string, deleted = 0, lottery: string | null = null) =>
    Number(article.get(sourceId,columnId,issue,key,time,time,'hash-' + key,deleted,lottery)!.id);
  const queries: Array<{ sql: string; params: SQLInputValue[] }> = [];
  const db = { prepare(sql: string) {
    const statement = (params: SQLInputValue[] = []) => ({
        async all() { queries.push({ sql, params }); return { results: sqlite.prepare(sql).all(...params) }; },
        async first() { queries.push({ sql, params }); return sqlite.prepare(sql).get(...params) ?? null; },
    });
    return { ...statement(), bind(...params: SQLInputValue[]) { return statement(params); } };
  } } as unknown as D1Database;
  return { sqlite, db, add, queries };
}

const scope = { lotteryId: 'lottery', issueNo: 363, limit: 2 };

describe('catch-up candidate pagination', () => {
  it('merges source columns and legacy rows in ID order with bounded pages', async () => {
    const f = fixture();
    const a = f.add(1,1,363,'a');
    const b = f.add(1,null,363,'legacy');
    const c = f.add(1,2,363,'c');
    f.add(2,3,363,'other-lottery'); f.add(1,1,362,'other-issue'); f.add(1,1,363,'deleted',1);
    const d = f.add(2,3,363,'explicit-lottery',0,'lottery');
    const first = await readCatchUpCandidatePage(f.db,scope);
    expect(first).toEqual({ ids: [a,b], hasMore: true, nextCursor: b });
    const last = await readCatchUpCandidatePage(f.db,{ ...scope, afterId: first.nextCursor! });
    expect(last).toEqual({ ids: [c,d], hasMore: false, nextCursor: d });
    expect(await readCatchUpCandidatePage(f.db,{ ...scope, afterId: d })).toEqual({ ids: [], hasMore: false, nextCursor: null });
    const plans = f.queries.map(({ sql, params }) => f.sqlite.prepare('EXPLAIN QUERY PLAN ' + sql)
      .all(...params).map(r => String(r.detail)).join(' '));
    expect(plans.some(plan => plan.includes('INTEGER PRIMARY KEY (rowid>? AND rowid<?)'))).toBe(true);
    for (const plan of plans) expect(plan).not.toMatch(/SCAN a(?: |$)/u);
  });

  it('supports a separate inclusive dirty-prefix scan and includes unbound legacy rows', async () => {
    const f = fixture();
    const a = f.add(1,1,363,'a');
    const b = f.add(1,null,363,'unbound');
    const c = f.add(1,2,363,'c');
    const page = await readCatchUpCandidatePage(f.db,{ ...scope, throughId: b });
    expect(page).toEqual({ ids: [a,b], hasMore: false, nextCursor: b });
    expect(await readCatchUpCandidatePage(f.db,{ ...scope, afterId: a, throughId: c }))
      .toEqual({ ids: [b,c], hasMore: false, nextCursor: c });
    expect(await readCatchUpCandidatePage(f.db,{ ...scope, afterId: b, throughId: b }))
      .toEqual({ ids: [], hasMore: false, nextCursor: null });
  });

  it('rejects invalid scopes and cursors before querying', async () => {
    const f = fixture();
    for (const change of [{ limit: 49 }, { limit: 0 }, { lotteryId: '' }, { issueNo: 1.5 },
      { afterId: -1 }, { throughId: Number.MAX_SAFE_INTEGER + 1 }])
      await expect(readCatchUpCandidatePage(f.db,{ ...scope, ...change })).rejects.toThrow('organizer_catchup_page_invalid');
    expect(f.queries).toHaveLength(0);
  });

  it('preserves ordering across the bounded probe and sparse fallback at a deep cursor', async () => {
    const f = fixture();
    const first = f.add(1,1,363,'near');
    f.sqlite.prepare('UPDATE articles SET id=? WHERE id=?').run(456359,first);
    const far = f.add(1,null,363,'far');
    f.sqlite.prepare('UPDATE articles SET id=? WHERE id=?').run(600000,far);
    const last = f.add(1,2,363,'last');
    const page = await readCatchUpCandidatePage(f.db,{ ...scope, afterId: 456358, limit: 1 });
    expect(page).toEqual({ ids: [456359], hasMore: true, nextCursor: 456359 });
    expect(await readCatchUpCandidatePage(f.db,{ ...scope, afterId: 456359, throughId: last }))
      .toEqual({ ids: [600000,last], hasMore: false, nextCursor: last });
    expect(await readCatchUpCandidatePage(f.db,{ ...scope, afterId: 456359, throughId: 460000 }))
      .toEqual({ ids: [], hasMore: false, nextCursor: null });
    const fallback = f.queries.find(q => q.sql.includes('INDEXED BY idx_articles_source_column'))!;
    const plan = f.sqlite.prepare('EXPLAIN QUERY PLAN ' + fallback.sql).all(...fallback.params).map(r => String(r.detail)).join('\n');
    expect(plan).toContain('idx_articles_source_column');
  });

  it('probes committed ledger by exact content and checks the historical task identity', async () => {
    const f = fixture();
    const linked = f.add(1,1,363,'linked');
    const legacy = f.add(1,null,363,'legacy');
    const stale = f.add(1,1,363,'stale');
    const openTime = '2026-12-28T13:32:32.000Z';
    const source = 'https://authority.test';
    const payload = JSON.stringify({ currentIssue: 363, issueEpoch: 14, currentIssueResolution: {
      basis: 'next-scheduled-after-latest-draw', targetIssue: 363, latestDrawIssue: 362,
      issueEpoch: 14, source, openTime } });
    const task = f.sqlite.prepare(`INSERT INTO collection_tasks(task_key,task_type,source_id,column_id,issue_epoch,payload_json,created_at,updated_at)
      VALUES(?,'listing',1,?,14,?,'now','now') RETURNING id`);
    const ledger = f.sqlite.prepare(`INSERT INTO collector_ingest_ledger(ingest_idempotency_key,task_id,source_id,column_id,source_article_id,content_hash,status,created_at,updated_at)
      VALUES(?,?,1,?,?,?,'committed','now','now')`);
    const t1 = Number(task.get('task1',1,payload)!.id);
    const t2 = Number(task.get('task2',2,payload)!.id);
    ledger.run('l1',t1,1,'linked','hash-linked');
    ledger.run('l2',t2,2,'legacy','hash-legacy');
    ledger.run('l3',t1,1,'stale','old-hash');
    const proof = { issueEpoch: 14, source, openTime };
    expect(await readCatchUpHistoricalBindings(f.db,[linked,legacy,stale],proof))
      .toEqual([{ id: linked, columnId: 1 },{ id: legacy, columnId: 2 }]);
    expect(await readCatchUpHistoricalBindings(f.db,[linked],{ ...proof, source: 'wrong' })).toEqual([]);
    const q = f.queries[0];
    const plan = f.sqlite.prepare('EXPLAIN QUERY PLAN ' + q.sql).all(...q.params).map(r => String(r.detail)).join('\n');
    expect(plan).toContain('idx_collector_ingest_article');
    expect(plan).toContain('SEARCH a USING INTEGER PRIMARY KEY');
  });

  it('reads only matching legacy evidence using the record index', async () => {
    const f = fixture();
    const time = '2026-12-29T12:00:00.000Z';
    const series = Number(f.sqlite.prepare(`INSERT INTO article_organizer_series(source_id,column_id,series_key,raw_title,normalized_title,gameplay,sub_play,direction,updated_at)
      VALUES(1,1,'key','title','title','game','sub','dir',?) RETURNING id`).get(time)!.id);
    const record = f.sqlite.prepare(`INSERT INTO article_organizer_records(series_id,issue_no,issue_key,mark,pick_text,numbers_json,updated_at)
      VALUES(?,?,?,?,'pick','[1]',?) RETURNING id`);
    const r = Number(record.get(series,362,'362','observed',time)!.id);
    const gap = Number(record.get(series,361,'361','missing',time)!.id);
    const snapshot = f.sqlite.prepare(`INSERT INTO article_organizer_evidence_snapshots(record_id,source_id,column_id,issue_key,issue_no,raw_title,pick_text,numbers_json,direction,evidence_hash,captured_at)
      VALUES(?,1,1,?,?,?,'pick',?,'dir',?,?)`);
    snapshot.run(r,'362',362,'good','[1]','good',time);
    snapshot.run(r,'362',362,'wrong','[2]','wrong',time);
    snapshot.run(gap,'361',361,'gap','[1]','gap',time);
    const rows = await readCatchUpLegacyAliasSnapshots(f.db,[series],360,362);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ record_id: r, series_id: series, raw_title: 'good' });
    const q = f.queries[0];
    const plan = f.sqlite.prepare('EXPLAIN QUERY PLAN ' + q.sql).all(...q.params).map(row => String(row.detail)).join('\n');
    expect(plan).toContain('idx_article_organizer_snapshots_record (record_id=?)');
    expect(plan).toContain('idx_article_organizer_records_series_issue (series_id=?)');
  });
});
