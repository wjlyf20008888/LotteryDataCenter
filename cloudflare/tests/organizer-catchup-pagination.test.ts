import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { readCatchUpCandidatePage } from '../src/organizer-catchup-pagination';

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
    return { bind(...params: SQLInputValue[]) {
      return { async all() { queries.push({ sql, params }); return { results: sqlite.prepare(sql).all(...params) }; } };
    } };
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
    const { sql, params } = f.queries[1];
    const plan = f.sqlite.prepare('EXPLAIN QUERY PLAN ' + sql).all(...params).map(r => String(r.detail)).join(' ');
    expect(plan).toContain('idx_articles_source_column');
    expect(plan).not.toMatch(/SCAN a(?: |$)/u);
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
});
