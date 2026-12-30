import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { organizerPage, readAdminEvidencePage, readAdminRecordPage, readAdminSeriesPage, readAdminScope, readAdminVisibility, invalidateAdminVisibility } from '../src/organizer-admin-queries';
import { getArticleOrganizerData, OrganizerReadBusyError } from '../src/article-organizer';
import { ORGANIZER_RULE_GATE_ID } from '../src/organizer-rule-impact';
import type { Env } from '../src/domain';

const databases: DatabaseSync[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); vi.useRealTimers(); });

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  databases.push(sqlite);
  sqlite.exec(`
    CREATE TABLE audit_logs(id INTEGER PRIMARY KEY,action TEXT,target_type TEXT,target_id TEXT,detail_json TEXT);
    INSERT INTO audit_logs VALUES(${ORGANIZER_RULE_GATE_ID},'article_organizer_rule_gate_v1','article_organizer_rule','gate-v1',
      '{"version":1,"latest":0,"completed":0,"seriesCursor":0,"baselineRequired":0,"legacyEventId":0,"legacyProbeId":0}');
    CREATE TABLE sources(id INTEGER PRIMARY KEY,name TEXT);
    CREATE TABLE articles(id INTEGER PRIMARY KEY,is_deleted INTEGER);
    CREATE TABLE source_columns(id INTEGER PRIMARY KEY,name TEXT);
    CREATE TABLE article_organizer_series(id INTEGER PRIMARY KEY,source_id INTEGER,column_id INTEGER,
      current_article_id INTEGER,raw_article_deleted INTEGER,normalized_title TEXT,gameplay TEXT,sub_play TEXT,
      direction TEXT,recognition_status TEXT,reason TEXT,window_span INTEGER,real_count INTEGER,gap_count INTEGER,
      is_ready INTEGER,updated_at TEXT);
    CREATE TABLE article_organizer_scope(id INTEGER PRIMARY KEY,raw_materials INTEGER,valid_text_materials INTEGER,
      excluded_image_materials INTEGER,excluded_comment_materials INTEGER);
    INSERT INTO article_organizer_scope VALUES(1,0,0,0,0);
    CREATE TABLE article_organizer_records(id INTEGER PRIMARY KEY,series_id INTEGER,issue_no INTEGER,issue_key TEXT,
      issue_epoch INTEGER,issue_year INTEGER,mark TEXT,missing_kind TEXT,pick_text TEXT,numbers_json TEXT,
      source_label TEXT,verification_status TEXT,verified_hit_count INTEGER);
    CREATE TABLE article_organizer_evidence_snapshots(id INTEGER PRIMARY KEY,record_id INTEGER,article_id INTEGER,
      issue_no INTEGER,issue_key TEXT,issue_year INTEGER,raw_title TEXT,evidence_hash TEXT,captured_at TEXT,
      raw_article_deleted INTEGER,body_fragment TEXT);
    CREATE VIEW article_organizer_draw_check_current AS SELECT id AS record_id,
      NULL AS check_status,NULL AS hit_count,NULL AS expected_hit_count,NULL AS collection_timing,
      NULL AS source_unverified FROM article_organizer_records WHERE 0;
    INSERT INTO sources VALUES(1,'来源');
    INSERT INTO source_columns VALUES(1,'栏目');
  `);
  const series = sqlite.prepare('INSERT INTO article_organizer_series VALUES(?,1,1,NULL,0,?,\'生肖\',\'一肖\',\'正选\',\'recognized\',\'\',10,10,0,1,?)');
  const record = sqlite.prepare("INSERT INTO article_organizer_records VALUES(?,?,360,'2026-360',NULL,2026,'observed',NULL,'鼠','[1]','', 'verified_hit',1)");
  const snapshot = sqlite.prepare("INSERT INTO article_organizer_evidence_snapshots VALUES(?,?,1,360,'2026-360',2026,'标题','hash','2026-01-01',0,'正文片段')");
  for (let i = 1; i <= 127; i++) {
    series.run(i, `系列${i}`, String(i).padStart(4, '0')); record.run(i, i); snapshot.run(i, i);
  }
  const queries: string[] = [];
  const db = { prepare(sql: string) {
    let values: unknown[] = [];
    const statement = { bind(...args: unknown[]) { values = args; return statement; },
      async all() { queries.push(sql); return { results: sqlite.prepare(sql).all(...values as never[]) }; },
      async first() { return (await statement.all()).results[0] ?? null; } };
    return statement;
  } } as unknown as Env['DB'];
  return { env: { DB: db }, queries, sqlite };
}

describe('organizer admin read model', () => {
  it('groups legacy identified plays without changing their identity or hiding conflicts', async () => {
    const { env, sqlite } = fixture();
    sqlite.exec(`UPDATE article_organizer_series SET gameplay='前后肖',recognition_status='pending_review',reason='前后肖规则未核验' WHERE id=1;
      UPDATE article_organizer_series SET gameplay='号码段',recognition_status='pending_review',reason='号码段映射规则未核验' WHERE id=2;
      UPDATE article_organizer_series SET gameplay='生肖号码组合',recognition_status='conflict',reason='规则冲突' WHERE id=3;
      UPDATE article_organizer_series SET gameplay='待识别',recognition_status='pending_review',reason='未知规则' WHERE id=4;
      UPDATE article_organizer_series SET gameplay='波色',recognition_status='pending_review',reason='规则未核验' WHERE id=5;
      UPDATE article_organizer_series SET gameplay='生肖号码组合',recognition_status='pending_review',reason='同一期文章内容冲突' WHERE id=6;
      UPDATE article_organizer_series SET gameplay='前后肖',recognition_status='pending_review',reason='其他规则待人工确认' WHERE id=7;
      UPDATE article_organizer_series SET gameplay='生肖号码组合',recognition_status='pending_review',reason='生肖与号码组合规则未核验' WHERE id=8;`);
    const list = (query: string) => readAdminSeriesPage(env, new URLSearchParams(query), [], organizerPage(new URLSearchParams('pageSize=100')));
    const other = await list('ruleCategory=其他');
    expect(other.map(r => [r.id, r.gameplay, r.ruleCategory, r.recognitionStatus])).toEqual([
      [8, '生肖号码组合', '其他', 'recognized'], [7, '前后肖', '其他', 'pending_review'],
      [6, '生肖号码组合', '其他', 'pending_review'], [3, '生肖号码组合', '其他', 'conflict'],
      [2, '号码段', '其他', 'recognized'], [1, '前后肖', '其他', 'recognized'],
    ]);
    expect((await list('ruleCategory=其他&recognitionStatus=recognized')).map(r => r.id)).toEqual([8, 2, 1]);
    expect((await list('recognitionStatus=pending_rule')).map(r => r.id)).toEqual([5, 4]);
    expect((await list('recognitionStatus=unknown')).map(r => r.id)).toEqual([4]);
    expect((await readAdminScope(env, [])).pendingRuleSeriesCount).toBe(2);
    expect(sqlite.prepare('SELECT gameplay,recognition_status FROM article_organizer_series WHERE id=1').get())
      .toMatchObject({ gameplay: '前后肖', recognition_status: 'pending_review' });
  });

  it('coalesces in-flight visibility reads, retries invalidated reads and does not retain completed results', async () => {
    let resolveFirst!: (value: { results: { duplicate_id: number }[] }) => void;
    const first = new Promise<{ results: { duplicate_id: number }[] }>(resolve => { resolveFirst = resolve; });
    const all = vi.fn().mockReturnValueOnce(first).mockResolvedValue({ results: [{ duplicate_id: 2 }] });
    const db = { prepare: () => ({ all }) } as unknown as Env['DB'];
    const a = readAdminVisibility({ DB: db }, true), b = readAdminVisibility({ DB: db }, true);
    await Promise.resolve();
    expect(all).toHaveBeenCalledTimes(1);
    invalidateAdminVisibility(db);
    resolveFirst({ results: [{ duplicate_id: 1 }] });
    expect(await a).toEqual([2]); expect(await b).toEqual([2]);
    const calls = all.mock.calls.length;
    const ids = await readAdminVisibility({ DB: db }, true); ids.push(9);
    expect(all).toHaveBeenCalledTimes(calls + 1);
    expect(await readAdminVisibility({ DB: db }, true)).toEqual([2]);
  });
  it('bounds page size and applies series filters before pagination', async () => {
    const { env } = fixture();
    expect(organizerPage(new URLSearchParams('pageSize=999&page=-1'))).toEqual({ page: 1, size: 50, hasNext: false });
    const page = organizerPage(new URLSearchParams('pageSize=25&page=2'));
    const rows = await readAdminSeriesPage(env, new URLSearchParams(), [], page);
    expect(rows).toHaveLength(25);
    expect(page.hasNext).toBe(true);
    expect(rows[0].id).toBe(102);
    const filtered = await readAdminSeriesPage(env, new URLSearchParams('seriesId=7'), [7], organizerPage(new URLSearchParams()));
    expect(filtered).toHaveLength(0);
    const staleHistory = await readAdminRecordPage(env, new URLSearchParams('seriesId=7'), [7], organizerPage(new URLSearchParams()), 'history');
    expect(staleHistory.some(row => Number(row.seriesId) === 7)).toBe(true);
    const found = await readAdminSeriesPage(env, new URLSearchParams('q=系列127'), [], organizerPage(new URLSearchParams()));
    expect(found.map(row => row.id)).toEqual([127]);
  });

  it('hides historical verification counts while the rule gate is pending', async () => {
    const { env, sqlite } = fixture();
    const list = () => readAdminSeriesPage(env, new URLSearchParams(), [], organizerPage(new URLSearchParams()));
    expect((await list())[0]).toMatchObject({ hitCount: 1, missCount: 0 });
    sqlite.exec(`UPDATE audit_logs SET detail_json=json_set(detail_json,'$.latest',1) WHERE id=${ORGANIZER_RULE_GATE_ID}`);
    expect((await list())[0]).toMatchObject({ hitCount: null, missCount: null, hitRate: null });
  });
  it('pages records and only loads evidence text on explicit selection', async () => {
    const { env, queries } = fixture();
    const page = organizerPage(new URLSearchParams('pageSize=100&page=2'));
    const records = await readAdminRecordPage(env, new URLSearchParams(), [], page, 'history');
    expect(records).toHaveLength(27);
    expect(page.hasNext).toBe(false);
    expect(records[0].id).toBe(27);
    expect(queries.some(sql => sql.includes('body_fragment'))).toBe(false);
    const list = await readAdminEvidencePage(env, new URLSearchParams('recordId=7'), [], organizerPage(new URLSearchParams()));
    expect(list[0].bodyFragment).toBeUndefined();
    const detail = await readAdminEvidencePage(env, new URLSearchParams('snapshotId=7'), [], organizerPage(new URLSearchParams()));
    expect(detail[0].bodyFragment).toBe('正文片段');
  });
  it('retries overload once and backs off without writing or returning an empty page', async () => {
    vi.useFakeTimers();
    const prepare = vi.fn(() => ({ bind() { return this; }, async first() { throw Error('D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.'); } }));
    const env = { DB: { prepare } } as unknown as Parameters<typeof getArticleOrganizerData>[0];
    const first = getArticleOrganizerData(env, new URLSearchParams('tab=overview'));
    const rejection = expect(first).rejects.toBeInstanceOf(OrganizerReadBusyError);
    await vi.runAllTimersAsync();
    await rejection;
    expect(prepare).toHaveBeenCalledTimes(2);
    await expect(getArticleOrganizerData(env, new URLSearchParams('tab=overview'))).rejects.toBeInstanceOf(OrganizerReadBusyError);
    expect(prepare).toHaveBeenCalledTimes(2);
  });
});
