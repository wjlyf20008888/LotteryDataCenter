import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type { Env } from '../src/domain';
import { readAdminEvidencePage, readAdminRecordPage, readAdminSeriesPage, organizerPage } from '../src/organizer-admin-queries';
import { readOrganizerProvenFrequency } from '../src/organizer-frequency-proven';
import { ORGANIZER_RULE_GATE_ID } from '../src/organizer-rule-impact';

const databases: DatabaseSync[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

function fixture() {
  const db = new DatabaseSync(':memory:');
  databases.push(db);
  db.exec(`
    CREATE TABLE audit_logs(id INTEGER PRIMARY KEY,action TEXT,target_type TEXT,target_id TEXT,detail_json TEXT);
    INSERT INTO audit_logs VALUES(${ORGANIZER_RULE_GATE_ID},'article_organizer_rule_gate_v1','article_organizer_rule','gate-v1',
      '{"version":1,"latest":0,"completed":0,"seriesCursor":0,"baselineRequired":0,"legacyEventId":0,"legacyProbeId":0}');
    CREATE TABLE sources(id INTEGER PRIMARY KEY,name TEXT);
    CREATE TABLE source_columns(id INTEGER PRIMARY KEY,name TEXT);
    INSERT INTO sources VALUES(1,'来源'); INSERT INTO source_columns VALUES(2,'栏目');
    CREATE TABLE collection_issue_state(lottery_id TEXT,issue_no INTEGER,issue_epoch INTEGER,open_time TEXT,source TEXT,status TEXT,
      latest_draw_issue INTEGER,observed_at TEXT);
    INSERT INTO collection_issue_state VALUES('new_macau_mark_six',362,42,'2026-12-27T13:32:32Z',
      'https://macaumarksix.com/api/macaujc2.com','confirmed',361,'2026-12-29T12:00:00Z');
    CREATE TABLE article_organizer_series(id INTEGER PRIMARY KEY,source_id INTEGER,column_id INTEGER,series_key TEXT,
      normalized_title TEXT,gameplay TEXT,sub_play TEXT,direction TEXT,is_ready INTEGER,window_span INTEGER,real_count INTEGER,
      gap_count INTEGER,recognition_status TEXT,reason TEXT,current_article_id INTEGER,raw_article_deleted INTEGER,updated_at TEXT);
    CREATE TABLE article_organizer_records(id INTEGER PRIMARY KEY,series_id INTEGER,article_id INTEGER,issue_no INTEGER,
      issue_key TEXT,issue_year INTEGER,issue_epoch INTEGER,mark TEXT,pick_text TEXT,numbers_json TEXT,missing_kind TEXT,
      source_label TEXT,verification_status TEXT,verified_hit_count INTEGER);
    CREATE INDEX idx_article_organizer_records_no_year ON article_organizer_records(issue_no,issue_year,issue_key);
    CREATE TABLE articles(id INTEGER PRIMARY KEY,source_id INTEGER,source_column_id INTEGER,source_article_id TEXT,
      content_hash TEXT,issue_no INTEGER,is_deleted INTEGER,title TEXT,body_text TEXT,
      collected_at TEXT DEFAULT '2026-12-28T10:00:00Z',updated_at TEXT DEFAULT '2026-12-28T10:00:00Z');
    CREATE TABLE draw_results(lottery_id TEXT,issue_year INTEGER,issue_no INTEGER,draw_date TEXT,draw_time TEXT,
      source_ref TEXT,source_verified INTEGER);
    CREATE TABLE collector_ingest_ledger(task_id INTEGER,source_id INTEGER,column_id INTEGER,source_article_id TEXT,content_hash TEXT,status TEXT);
    CREATE TABLE collection_tasks(id INTEGER,source_id INTEGER,column_id INTEGER,issue_epoch INTEGER,payload_json TEXT);
    CREATE TABLE article_organizer_evidence_snapshots(id INTEGER PRIMARY KEY,record_id INTEGER,article_id INTEGER,source_id INTEGER,
      column_id INTEGER,issue_no INTEGER,issue_key TEXT,direction TEXT,pick_text TEXT,numbers_json TEXT,raw_article_deleted INTEGER,
      issue_year INTEGER,issue_epoch INTEGER,source_article_id TEXT,raw_title TEXT,body_fragment TEXT,evidence_hash TEXT,captured_at TEXT);
    CREATE VIEW article_organizer_draw_check_current AS SELECT id AS record_id,NULL AS check_status,NULL AS hit_count,
      NULL AS expected_hit_count,NULL AS collection_timing,NULL AS source_unverified FROM article_organizer_records WHERE 0;
  `);
  class Statement {
    constructor(readonly sql: string, readonly args: SQLInputValue[] = []) {}
    bind(...args: SQLInputValue[]) { return new Statement(this.sql, args); }
    async first() { return db.prepare(this.sql).get(...this.args) ?? null; }
    async all() { return { results: db.prepare(this.sql).all(...this.args) }; }
  }
  const env = { DB: { prepare: (sql: string) => new Statement(sql) } } as unknown as Pick<Env, 'DB'>;
  function add(id: number, status = 'recognized', epoch = 42, gapCount = 0) {
    db.prepare("INSERT INTO article_organizer_series VALUES(?,1,2,?,?,'号码直列','二码','正选',1,10,10,?,?, '',?,0,'v1')")
      .run(id, `series-${id}`, `系列${id}`, gapCount, status, id);
    db.prepare("INSERT INTO articles(id,source_id,source_column_id,source_article_id,content_hash,issue_no,is_deleted,title,body_text) VALUES(?,1,2,?,?,362,0,'2026年第362期','正文')").run(id, `article-${id}`, `hash-${id}`);
    db.prepare("INSERT INTO article_organizer_records VALUES(?,?,?,362,'2026-362',2026,?,'prediction','01,02','[1,2]',NULL,'','not_applicable',NULL)")
      .run(id, id, id, epoch);
    db.prepare('INSERT INTO collection_tasks VALUES(?,1,2,?,?)').run(id, epoch, '{"currentIssue":362}');
    db.prepare("INSERT INTO collector_ingest_ledger VALUES(?,1,2,?,?,'committed')").run(id, `article-${id}`, `hash-${id}`);
    db.prepare("INSERT INTO article_organizer_evidence_snapshots(id,record_id,article_id,source_id,column_id,issue_no,issue_key,direction,pick_text,numbers_json,raw_article_deleted,issue_year,issue_epoch,source_article_id,raw_title,body_fragment,evidence_hash,captured_at) VALUES(?,?,?,1,2,362,'2026-362','正选','01,02','[1,2]',0,2026,?,NULL,'标题','正文','hash','2026-01-01')")
      .run(id + 100, id, id, epoch);
  }
  function addWindow(seriesId: number) {
    for (let issue = 353; issue < 362; issue++) {
      const id = seriesId * 10000 + issue, epoch = issue - 320;
      db.prepare("INSERT INTO articles(id,source_id,source_column_id,source_article_id,content_hash,issue_no,is_deleted,title,body_text) VALUES(?,1,2,?,?,?,0,?,'正文')")
        .run(id, `article-${id}`, `hash-${id}`, issue, `2026年第${issue}期`);
      db.prepare("INSERT INTO article_organizer_records VALUES(?,?,?,?,?,?,?,'observed','01,02','[1,2]',NULL,'','unverified',NULL)")
        .run(id, seriesId, id, issue, `2026-${issue}`, 2026, epoch);
      db.prepare('INSERT INTO collection_tasks VALUES(?,1,2,?,?)').run(id, epoch, JSON.stringify({ currentIssue: issue }));
      db.prepare("INSERT INTO collector_ingest_ledger VALUES(?,1,2,?,?,'committed')").run(id, `article-${id}`, `hash-${id}`);
    }
  }
  return { db, env, add, addWindow };
}

describe('organizer frequency and evidence audit', () => {
  it('does not let an unproven old epoch hide a proven current series', async () => {
    const { db, env, add, addWindow } = fixture();
    add(1); add(2, 'recognized', 41);
    addWindow(1); addWindow(2);
    db.exec('DELETE FROM article_organizer_evidence_snapshots WHERE record_id=2');
    const read = await readOrganizerProvenFrequency(env, 362);
    expect(read.status).toBe('ok');
    expect(read.currentFrequency.series.map(row => row.seriesId)).toEqual([1]);
    expect(read.currentFrequency.totals[0].count).toBe(1);
    db.exec(`INSERT INTO article_organizer_evidence_snapshots
      (id,record_id,article_id,source_id,column_id,issue_no,issue_key,direction,pick_text,numbers_json,
        raw_article_deleted,issue_year,issue_epoch,raw_title,body_fragment,captured_at)
      VALUES(102,2,2,1,2,362,'2026-362','正选','01,02','[1,2]',0,2026,41,'2026年第362期','正文','2026-12-28T10:00:00Z')`);
    expect((await readOrganizerProvenFrequency(env, 362)).status).toBe('no_data');
  });

  it('does not display a snapshot under a different issue or year', async () => {
    const { db, env, add } = fixture();
    add(1); add(2); add(3); add(4);
    db.exec(`UPDATE article_organizer_evidence_snapshots SET issue_no=361 WHERE record_id=2;
      UPDATE article_organizer_evidence_snapshots SET issue_key='2025-362',issue_year=2025 WHERE record_id=3;
      UPDATE article_organizer_evidence_snapshots SET issue_year=2025 WHERE record_id=4;`);
    const list = (query: string) => readAdminEvidencePage(env, new URLSearchParams(query), [], organizerPage(new URLSearchParams()));
    expect((await list('')).map(row => row.recordId)).toEqual([1]);
    expect(await list('snapshotId=103')).toEqual([]);
    expect((await list('snapshotId=101'))[0]).toMatchObject({ recordId: 1, bodyFragment: '正文' });
  });

  it('filters the same observed results and gap counts that the series page displays', async () => {
    const { db, env, add } = fixture();
    add(1, 'recognized', 42, 3); add(2, 'pending_review', 42, 0); add(3, 'recognized', 42, 0);
    db.exec(`UPDATE article_organizer_records SET verification_status='verified_hit' WHERE id IN (1,2);
      UPDATE article_organizer_records SET mark='observed' WHERE id=2;
      INSERT INTO article_organizer_records VALUES(4,1,NULL,361,'2026-361',2026,41,'observed','03','[3]',NULL,'','verified_miss',0);`);
    const list = (query: string) => readAdminSeriesPage(env, new URLSearchParams(query), [], organizerPage(new URLSearchParams()));
    expect((await list('')).find(row => row.id === 1)).toMatchObject({ hitCount: 0, missCount: 1, historyGapCount: 3 });
    expect((await list('hits=1')).map(row => row.id)).toEqual([]);
    expect((await list('hits=0&misses=1')).map(row => row.id)).toEqual([1]);
    expect((await list('gaps=3')).map(row => row.id)).toEqual([1]);
    expect((await list('hitRateMax=0')).map(row => row.id)).toEqual([1]);
    const records = await readAdminRecordPage(env, new URLSearchParams('seriesId=1'), [], organizerPage(new URLSearchParams()), 'records');
    expect(records.find(row => row.id === 1)).toMatchObject({ verificationStatus: 'unverified', verifiedHitCount: null });
  });
});
