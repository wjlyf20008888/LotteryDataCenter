import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { readOrganizerProvenFrequency } from '../src/organizer-frequency-proven';
import { articleOrganizerContent } from '../src/admin-view';
import type { OrganizerData } from '../src/article-organizer';
import { ORGANIZER_RULE_GATE_ID } from '../src/organizer-rule-impact';
import type { Env } from '../src/domain';

const databases: DatabaseSync[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });
const source = 'https://macaumarksix.com/api/macaujc2.com';

function fixture() {
  const db = new DatabaseSync(':memory:');
  databases.push(db);
  db.exec(`
    CREATE TABLE audit_logs(id INTEGER PRIMARY KEY,action TEXT,target_type TEXT,target_id TEXT,detail_json TEXT);
    INSERT INTO audit_logs VALUES(${ORGANIZER_RULE_GATE_ID},'article_organizer_rule_gate_v1','article_organizer_rule','gate-v1',
      '{"version":1,"latest":0,"completed":0,"seriesCursor":0,"baselineRequired":0,"legacyEventId":0,"legacyProbeId":0}');
    CREATE TABLE collection_issue_state(lottery_id TEXT,issue_no INTEGER,issue_epoch INTEGER,latest_draw_issue INTEGER,
      open_time TEXT,observed_at TEXT,source TEXT,status TEXT);
    CREATE TABLE article_organizer_series(id INTEGER PRIMARY KEY,source_id INTEGER,column_id INTEGER,series_key TEXT,
      normalized_title TEXT,gameplay TEXT,sub_play TEXT,direction TEXT,is_ready INTEGER,window_span INTEGER,
      real_count INTEGER,recognition_status TEXT);
    CREATE TABLE article_organizer_records(id INTEGER PRIMARY KEY,series_id INTEGER,article_id INTEGER,issue_no INTEGER,
      issue_key TEXT,issue_year INTEGER,issue_epoch INTEGER,mark TEXT,pick_text TEXT,numbers_json TEXT);
    CREATE INDEX idx_article_organizer_records_no_year ON article_organizer_records(issue_no,issue_year,issue_key);
    CREATE TABLE articles(id INTEGER PRIMARY KEY,source_id INTEGER,source_column_id INTEGER,source_article_id TEXT,
      content_hash TEXT,issue_no INTEGER,is_deleted INTEGER,title TEXT,body_text TEXT,collected_at TEXT,updated_at TEXT);
    CREATE TABLE collector_ingest_ledger(task_id INTEGER,source_id INTEGER,column_id INTEGER,source_article_id TEXT,
      content_hash TEXT,status TEXT);
    CREATE TABLE collection_tasks(id INTEGER PRIMARY KEY,source_id INTEGER,column_id INTEGER,issue_epoch INTEGER,payload_json TEXT);
    CREATE TABLE article_organizer_evidence_snapshots(id INTEGER PRIMARY KEY,record_id INTEGER,article_id INTEGER,
      source_id INTEGER,column_id INTEGER,issue_no INTEGER,issue_key TEXT,direction TEXT,pick_text TEXT,numbers_json TEXT,
      raw_article_deleted INTEGER,issue_year INTEGER,issue_epoch INTEGER,source_article_id TEXT,raw_title TEXT,
      body_fragment TEXT,captured_at TEXT);
    CREATE TABLE draw_results(lottery_id TEXT,issue_year INTEGER,issue_no INTEGER,draw_date TEXT,draw_time TEXT,
      source_ref TEXT,source_verified INTEGER,PRIMARY KEY(lottery_id,issue_year,issue_no));
  `);
  db.prepare("INSERT INTO collection_issue_state VALUES('new_macau_mark_six',363,43,362,'2026-12-27T13:32:32Z','2026-12-29T12:00:00Z',?,'confirmed')").run(source);
  const draw = db.prepare("INSERT INTO draw_results VALUES('new_macau_mark_six',2026,?,?,?, ?,1)");
  draw.run(362, '2026-12-27', '2026-12-27T13:32:32Z', source);
  draw.run(361, '2026-12-26', '2026-12-26T13:32:32Z', source);
  const queries: string[] = [];
  class Statement {
    constructor(readonly sql: string, readonly params: SQLInputValue[] = []) {}
    bind(...params: SQLInputValue[]) { return new Statement(this.sql, params); }
    async first() { return db.prepare(this.sql).get(...this.params) ?? null; }
    async all() { return { results: db.prepare(this.sql).all(...this.params) }; }
  }
  const env = { DB: { prepare: (sql: string) => { queries.push(sql); return new Statement(sql); } } } as unknown as Pick<Env, 'DB'>;
  function addSeries(id: number, key = `series-${id}`, first = 353, last = 363) {
    db.prepare("INSERT INTO article_organizer_series VALUES(?,1,2,?,'系列','号码直列','二码','正选',0,3,2,'recognized')").run(id, key);
    for (let issue = first; issue <= last; issue++) {
      const record = id * 1000 + issue, epoch = issue - 320, key = `2026-${issue}`;
      const title = `2026年第${issue}期`, article = `article-${record}`, hash = `hash-${record}`;
      const captured = issue === 363 ? '2026-12-29T10:00:00Z' : '2026-12-25T10:00:00Z';
      db.prepare('INSERT INTO articles VALUES(?,1,2,?,?,?,0,?,?,?,?)')
        .run(record, article, hash, issue, title, '正选 01,02', captured, captured);
      db.prepare("INSERT INTO article_organizer_records VALUES(?,?,?,?,?,2026,?,?,'01,02','[1,2]')")
        .run(record, id, record, issue, key, epoch, issue === last ? 'prediction' : 'observed');
      db.prepare('INSERT INTO collection_tasks VALUES(?,1,2,?,?)').run(record, epoch, JSON.stringify({ currentIssue: issue }));
      db.prepare("INSERT INTO collector_ingest_ledger VALUES(?,1,2,?,?,'committed')").run(record, article, hash);
      db.prepare("INSERT INTO article_organizer_evidence_snapshots VALUES(?,?,?,1,2,?,?,'正选','01,02','[1,2]',0,2026,?,?,?,'正选 01,02',?)")
        .run(record, record, record, issue, key, epoch, article, title, captured);
    }
  }
  return { db, env, addSeries, queries };
}

describe('proven organizer frequency', () => {
  it('keeps the selected issue while distinguishing a pending rule gate from no qualified series', async () => {
    const { db, env, queries } = fixture();
    db.exec(`UPDATE collection_issue_state SET issue_no=364,issue_epoch=44;
      UPDATE audit_logs SET detail_json=json_set(detail_json,'$.latest',1) WHERE id=${ORGANIZER_RULE_GATE_ID}`);
    const render = (read: Awaited<ReturnType<typeof readOrganizerProvenFrequency>>, pending: boolean) => {
      const data: OrganizerData = {
        currentIssue: 364, frequencyIssue: read.issueNo, currentFrequency: read.currentFrequency,
        ruleStatisticsPending: pending, query: { q: '', sourceId: '', issueNo: '363' },
        lastRun: null, automaticEnabled: false, series: [], records: [], frequency: [], currentPredictions: [], rules: [],
        scopeStats: { rawMaterials: 0, validTextMaterials: 0, excludedImageMaterials: 0, excludedCommentMaterials: 0,
          recognizedGameplayCount: 0, seriesCount: 0, readySeriesCount: 0, insufficientSeriesCount: 0, pendingRecognitionSeriesCount: 0 },
      };
      return articleOrganizerContent(data, 'csrf', 'frequency', '', new URLSearchParams('tab=frequency&issueNo=363'));
    };
    const pending = await readOrganizerProvenFrequency(env, 364, 363);
    expect(pending).toMatchObject({ status: 'no_data', issueNo: 363, currentFrequency: { issueNo: 363, ruleGatePending: true } });
    expect(queries).toHaveLength(1);
    const pendingHtml = render(pending, true);
    expect(pendingHtml).toContain('号码次数（第363期）');
    expect(pendingHtml).toContain('规则待更新');
    expect(pendingHtml).not.toContain('号码次数（第364期）');
    expect(pendingHtml).not.toContain('暂无合格系列');
    expect(pendingHtml).not.toContain('01–49完整次数表');
    expect((await readOrganizerProvenFrequency(env, 364, 100)).status).toBe('invalid_issue');

    db.exec(`UPDATE audit_logs SET detail_json=json_set(detail_json,'$.latest',0) WHERE id=${ORGANIZER_RULE_GATE_ID}`);
    const empty = await readOrganizerProvenFrequency(env, 364, 363);
    expect(empty).toMatchObject({ status: 'no_data', issueNo: 363, currentFrequency: { issueNo: 363, ruleGatePending: false } });
    const emptyHtml = render(empty, false);
    expect(emptyHtml).toContain('号码次数（第363期）');
    expect(emptyHtml).toContain('暂无合格系列');
    expect(emptyHtml).toContain('01–49完整次数表');
    expect(emptyHtml).not.toContain('规则待更新');
  });

  function makeLegacyWindow(db: DatabaseSync) {
    db.exec(`DELETE FROM collector_ingest_ledger WHERE task_id BETWEEN 1354 AND 1362;
      DELETE FROM collection_tasks WHERE id BETWEEN 1354 AND 1362;
      UPDATE article_organizer_records SET issue_key=CAST(issue_no AS TEXT),issue_year=NULL,issue_epoch=NULL,mark='observed'
        WHERE id BETWEEN 1354 AND 1362;
      UPDATE articles SET title='第'||issue_no||'期',collected_at='2026-12-29T14:00:00Z',updated_at='2026-12-29T14:00:00Z'
        WHERE id BETWEEN 1354 AND 1362;
      UPDATE article_organizer_evidence_snapshots SET issue_key=CAST(issue_no AS TEXT),issue_year=NULL,issue_epoch=NULL,
        raw_title='第'||issue_no||'期',captured_at='2026-12-29T14:00:00Z' WHERE record_id BETWEEN 1354 AND 1362;`);
  }

  it('uses nine undated numeric legacy snapshots for coverage only, with a committed pre-draw target', async () => {
    const { db, env, addSeries } = fixture();
    addSeries(1); makeLegacyWindow(db);
    expect(db.prepare('SELECT count(*) AS n FROM collector_ingest_ledger WHERE task_id BETWEEN 1354 AND 1362').get()).toMatchObject({ n: 0 });
    const read = await readOrganizerProvenFrequency(env, 363, 363);
    expect(read).toMatchObject({ status: 'ok', issueNo: 363, issueYear: 2026, issueEpoch: 43 });
    expect(read.currentFrequency.series.map(row => row.recordId)).toEqual([1363]);
    expect(db.prepare('SELECT count(*) AS n FROM article_organizer_records WHERE id BETWEEN 1354 AND 1362 AND issue_year IS NULL AND issue_epoch IS NULL').get()).toMatchObject({ n: 9 });
    expect((await readOrganizerProvenFrequency(env, 363, 362)).status).toBe('no_data');
    db.exec("UPDATE collector_ingest_ledger SET status='received' WHERE task_id=1363");
    expect((await readOrganizerProvenFrequency(env, 363, 363)).status).toBe('no_data');
  });

  it('rejects missing or conflicting legacy snapshots, duplicate identities and explicit cross-year evidence', async () => {
    const { db, env, addSeries } = fixture();
    addSeries(1); makeLegacyWindow(db);
    for (const change of [
      'DELETE FROM article_organizer_evidence_snapshots WHERE record_id=1358',
      "UPDATE article_organizer_evidence_snapshots SET pick_text='other' WHERE record_id=1358",
      "UPDATE article_organizer_evidence_snapshots SET body_fragment='unrelated' WHERE record_id=1358",
      'UPDATE article_organizer_evidence_snapshots SET issue_year=2025 WHERE record_id=1358',
      "UPDATE articles SET title='2025年第358期' WHERE id=1358; UPDATE article_organizer_evidence_snapshots SET raw_title='2025年第358期' WHERE record_id=1358",
      "INSERT INTO article_organizer_records SELECT 99999,series_id,article_id,issue_no,'epoch-38-358',issue_year,issue_epoch,mark,pick_text,numbers_json FROM article_organizer_records WHERE id=1358",
    ]) {
      db.exec('SAVEPOINT legacy_mismatch'); db.exec(change);
      expect((await readOrganizerProvenFrequency(env, 363, 363)).status).toBe('no_data');
      db.exec('ROLLBACK TO legacy_mismatch; RELEASE legacy_mismatch');
    }
    db.exec("UPDATE articles SET collected_at='2026-12-29T13:00:00Z',updated_at='2026-12-29T13:00:00Z' WHERE id=1363; UPDATE article_organizer_evidence_snapshots SET captured_at='2026-12-29T13:00:00Z' WHERE record_id=1363");
    expect((await readOrganizerProvenFrequency(env, 363, 363)).status).toBe('no_data');
  });

  it('accepts a legacy issue section in a multi-issue article without assigning the article year', async () => {
    const { db, env, addSeries } = fixture();
    addSeries(1); makeLegacyWindow(db);
    db.prepare('UPDATE articles SET issue_no=363,title=?,body_text=? WHERE id=1358')
      .run('历史栏目', '前言'.repeat(1100) + '\n第358期\n正选 01,02');
    db.prepare('UPDATE article_organizer_evidence_snapshots SET raw_title=?,body_fragment=? WHERE record_id=1358')
      .run('历史栏目', '第358期\n正选 01,02');
    expect((await readOrganizerProvenFrequency(env, 363, 363)).status).toBe('ok');
    expect((await readOrganizerProvenFrequency(env, 363, 358)).status).toBe('no_data');
  });

  it('counts only the selected 363 records, once per stable series and number', async () => {
    const { env, addSeries } = fixture();
    addSeries(1, 'same'); addSeries(2, 'same'); addSeries(3);
    const result = await readOrganizerProvenFrequency(env, 363);
    expect(result).toMatchObject({ status: 'ok', issueNo: 363, issueYear: 2026, issueEpoch: 43 });
    expect(result.currentFrequency.series.map(row => row.seriesId)).toEqual([1, 3]);
    expect(result.currentFrequency.totals.slice(0, 3)).toEqual([{ number: 1, count: 2 }, { number: 2, count: 2 }, { number: 3, count: 0 }]);
    expect(result.rows.every(row => row.issueNo === 363)).toBe(true);
  });

  it('excludes hidden series and quarantines conflicting copies of a stable key', async () => {
    const { db, env, addSeries } = fixture();
    addSeries(1, 'same'); addSeries(2, 'same'); addSeries(3);
    db.exec(`UPDATE article_organizer_records SET numbers_json='[49]',pick_text='49' WHERE id=2363;
      UPDATE article_organizer_evidence_snapshots SET numbers_json='[49]',pick_text='49' WHERE record_id=2363;`);
    const result = await readOrganizerProvenFrequency(env, 363);
    expect(result.currentFrequency.series.map(row => row.seriesId)).toEqual([3]);
    expect((await readOrganizerProvenFrequency(env, 363, 363, [3])).status).toBe('no_data');
  });

  it('rejects ambiguous task epochs and conflicting source years', async () => {
    const { db, env, addSeries } = fixture();
    addSeries(1); addSeries(2);
    db.exec(`UPDATE collection_tasks SET issue_epoch=42 WHERE id=2363;
      UPDATE article_organizer_records SET issue_epoch=NULL WHERE id=2363;
      UPDATE article_organizer_evidence_snapshots SET issue_epoch=NULL WHERE record_id=2363;`);
    expect((await readOrganizerProvenFrequency(env, 363, 363)).status).toBe('no_data');
    db.exec(`UPDATE collection_tasks SET issue_epoch=43 WHERE id=2363;
      UPDATE articles SET title='2025年第363期' WHERE id=2363;
      UPDATE article_organizer_records SET issue_year=2025,issue_key='2025-363' WHERE id=2363;
      UPDATE article_organizer_evidence_snapshots SET issue_year=2025,issue_key='2025-363' WHERE record_id=2363;`);
    expect((await readOrganizerProvenFrequency(env, 363, 363)).status).toBe('ambiguous_issue');
  });

  it('requires pre-draw proof for observed and prediction marks and excludes uncertain marks', async () => {
    const { db, env, addSeries } = fixture();
    for (let id = 1; id <= 4; id++) addSeries(id);
    db.exec(`UPDATE article_organizer_records SET mark='observed' WHERE id IN (1000+363,2000+363);
      UPDATE article_organizer_records SET mark='unverified' WHERE id=3000+363;
      UPDATE article_organizer_evidence_snapshots SET captured_at='2026-12-29T13:00:00Z' WHERE record_id IN (2363,4363);
      UPDATE articles SET collected_at='2026-12-29T13:00:00Z',updated_at='2026-12-29T13:00:00Z' WHERE id IN (2363,4363);`);
    const result = await readOrganizerProvenFrequency(env, 363);
    expect(result.currentFrequency.series.map(row => row.seriesId)).toEqual([1]);
    expect(result.currentFrequency.totals[0].count).toBe(1);
  });

  it('uses original article timestamps only with matching source content and both times before cutoff', async () => {
    const { db, env, addSeries } = fixture();
    addSeries(1); addSeries(2); addSeries(3);
    db.exec(`UPDATE article_organizer_evidence_snapshots SET captured_at='2026-12-29T13:00:00Z' WHERE record_id IN (1363,2363,3363);
      UPDATE articles SET updated_at='2026-12-29T12:30:00Z' WHERE id=2363;
      UPDATE articles SET body_text='unrelated' WHERE id=3363;`);
    expect((await readOrganizerProvenFrequency(env, 363)).currentFrequency.series.map(row => row.seriesId)).toEqual([1]);
  });

  it('falls back to a proven historical issue without merging its numbers into 363', async () => {
    const { db, env, addSeries } = fixture();
    addSeries(1); addSeries(2);
    db.exec(`UPDATE collector_ingest_ledger SET status='received' WHERE task_id IN (1363,2363);
      UPDATE article_organizer_records SET numbers_json='[49]',pick_text='49' WHERE issue_no=362;
      UPDATE article_organizer_evidence_snapshots SET numbers_json='[49]',pick_text='49' WHERE issue_no=362;`);
    const result = await readOrganizerProvenFrequency(env, 363);
    expect(result).toMatchObject({ status: 'ok', issueNo: 362, issueYear: 2026, issueEpoch: 42 });
    expect(result.rows.map(row => row.number)).toEqual([49, 49]);
    expect((await readOrganizerProvenFrequency(env, 363, 363)).status).toBe('no_data');
    expect((await readOrganizerProvenFrequency(env, 363, 362)).issueNo).toBe(362);
    for (const issue of [353, 364, 0, -1, 362.5, NaN]) {
      expect((await readOrganizerProvenFrequency(env, 363, issue)).status).toBe('invalid_issue');
    }
  });

  it('rejects missing, duplicate, wrong-year and nonmonotonic window identities', async () => {
    const { db, env, addSeries } = fixture();
    for (let id = 1; id <= 5; id++) addSeries(id);
    db.exec(`DELETE FROM article_organizer_records WHERE id=1358;
      UPDATE article_organizer_records SET issue_year=2025,issue_key='2025-358' WHERE id=2358;
      UPDATE articles SET title='第358期',body_text='无年份' WHERE id=3358;
      UPDATE article_organizer_records SET issue_epoch=42 WHERE id=4358;
      INSERT INTO article_organizer_records SELECT 99999,series_id,article_id,issue_no,'epoch-38-358',issue_year,issue_epoch,mark,pick_text,numbers_json
        FROM article_organizer_records WHERE id=5358;`);
    expect((await readOrganizerProvenFrequency(env, 363, 363)).status).toBe('no_data');
  });

  it('requires matching committed source, task, evidence and a proven year for every window record', async () => {
    const { db, env, addSeries } = fixture();
    for (let id = 1; id <= 4; id++) addSeries(id);
    db.exec(`UPDATE collector_ingest_ledger SET content_hash='stale' WHERE task_id=1358;
      UPDATE collection_tasks SET payload_json='{"currentIssue":359}' WHERE id=2358;
      UPDATE article_organizer_evidence_snapshots SET pick_text='other' WHERE record_id=3363;
      UPDATE articles SET is_deleted=1 WHERE id=4358;`);
    expect((await readOrganizerProvenFrequency(env, 363, 363)).status).toBe('no_data');
  });

  it('does not infer an annual identity from numeric keys or collection dates', async () => {
    const { db, env, addSeries } = fixture();
    addSeries(1);
    db.exec(`UPDATE articles SET title='第358期',body_text='无年份' WHERE id=1358;
      UPDATE article_organizer_records SET issue_key='358',issue_year=NULL WHERE id=1358;`);
    expect((await readOrganizerProvenFrequency(env, 363)).status).toBe('no_data');
    const resolution = { targetIssue: 358, issueEpoch: 38, latestDrawIssue: 357,
      openTime: '2026-12-18T13:32:32Z', latestDrawDate: '2026-12-18',
      basis: 'next-scheduled-after-latest-draw', source };
    db.prepare('UPDATE collection_tasks SET payload_json=? WHERE id=1358')
      .run(JSON.stringify({ currentIssue: 358, currentIssueResolution: resolution }));
    expect((await readOrganizerProvenFrequency(env, 363)).issueNo).toBe(363);
    db.prepare('UPDATE collection_tasks SET payload_json=? WHERE id=1358')
      .run(JSON.stringify({ currentIssue: 358, currentIssueResolution: { ...resolution, issueEpoch: 39 } }));
    expect((await readOrganizerProvenFrequency(env, 363)).status).toBe('no_data');
  });

  it('rejects untrusted historical draws and requires a trusted observation for the current issue', async () => {
    const { db, env, addSeries } = fixture();
    addSeries(1);
    db.exec("UPDATE collection_issue_state SET source='https://example.test'");
    expect((await readOrganizerProvenFrequency(env, 363)).status).toBe('no_data');
    db.prepare('UPDATE collection_issue_state SET source=?,observed_at=?').run(source, '2026-12-29T09:00:00Z');
    expect((await readOrganizerProvenFrequency(env, 363, 363)).status).toBe('no_data');
    db.exec("UPDATE draw_results SET source_verified=0,source_ref='https://example.test' WHERE issue_no=362");
    expect((await readOrganizerProvenFrequency(env, 363, 362)).status).toBe('no_data');
  });

  it('does not accept a snapshot timestamp preceding the original article collection', async () => {
    const { db, env, addSeries } = fixture();
    addSeries(1);
    db.exec("UPDATE articles SET collected_at='2026-12-29T13:00:00Z',updated_at='2026-12-29T13:00:00Z' WHERE id=1363");
    expect((await readOrganizerProvenFrequency(env, 363, 363)).status).toBe('no_data');
  });

  it('uses the matching trusted latest-draw time for unverified 363 without changing its source status', async () => {
    const { db, env, addSeries } = fixture();
    addSeries(1); addSeries(2);
    db.prepare(`UPDATE collection_issue_state SET issue_no=364,issue_epoch=44,latest_draw_issue=363,
      open_time='2026-12-29T13:32:32Z',observed_at='2026-12-29T14:00:00Z'`).run();
    db.prepare("INSERT INTO draw_results VALUES('new_macau_mark_six',2026,363,'2026-12-29','2026-12-29T13:32:32Z',?,0)").run(source);
    db.exec(`UPDATE article_organizer_evidence_snapshots SET captured_at='2026-12-29T14:00:00Z' WHERE record_id=2363;
      UPDATE articles SET collected_at='2026-12-29T14:00:00Z',updated_at='2026-12-29T14:00:00Z' WHERE id=2363;`);
    const read = await readOrganizerProvenFrequency(env, 364, 363);
    expect(read).toMatchObject({ status: 'ok', issueNo: 363, issueYear: 2026, issueEpoch: 43 });
    expect(read.currentFrequency.series.map(row => row.seriesId)).toEqual([1]);
    expect(db.prepare('SELECT source_verified FROM draw_results WHERE issue_no=363').get()).toMatchObject({ source_verified: 0 });
    for (const change of [
      "UPDATE draw_results SET source_ref='https://example.test' WHERE issue_no=363",
      "UPDATE draw_results SET draw_time='2026-12-29T13:31:00Z' WHERE issue_no=363",
      "UPDATE draw_results SET draw_date='2026-12-28' WHERE issue_no=363",
      'UPDATE collection_issue_state SET latest_draw_issue=362',
      'UPDATE draw_results SET source_verified=NULL WHERE issue_no=363',
    ]) {
      db.exec('SAVEPOINT mismatch');
      db.exec(change);
      expect((await readOrganizerProvenFrequency(env, 364, 363)).status).toBe('no_data');
      db.exec('ROLLBACK TO mismatch; RELEASE mismatch');
    }
    db.exec('DELETE FROM draw_results WHERE issue_no=363');
    expect((await readOrganizerProvenFrequency(env, 364, 363)).issueNo).toBe(363);
    db.exec('UPDATE collection_issue_state SET latest_draw_issue=362');
    expect((await readOrganizerProvenFrequency(env, 364, 363)).status).toBe('no_data');
  });

  it('uses bounded indexed reads and one batch window query, with no correlated history scans', async () => {
    const { db, env, addSeries, queries } = fixture();
    for (let id = 1; id <= 8; id++) addSeries(id);
    await readOrganizerProvenFrequency(env, 363);
    expect(queries).toHaveLength(5);
    const window = queries[4];
    expect(window).toContain('json_each(?)');
    expect(window).not.toMatch(/SELECT\s+.*FROM\s+article_organizer_records[\s\S]*SELECT\s+json_group/iu);
    const plan = db.prepare('EXPLAIN QUERY PLAN ' + window).all(354, 363, '[1,2,3]').map(row => String(row.detail)).join('\n');
    expect(plan).toContain('idx_article_organizer_records_no_year');
    db.exec("UPDATE collector_ingest_ledger SET status='received' WHERE task_id%1000=363");
    queries.length = 0;
    expect((await readOrganizerProvenFrequency(env, 363)).issueNo).toBe(362);
    expect(queries).toHaveLength(6);
    expect(queries.filter(q => q.includes('json_each(?)'))).toHaveLength(1);
  });

  it('fails closed while the rule gate or control state is unconfirmed', async () => {
    const { db, env, addSeries, queries } = fixture();
    addSeries(1);
    db.exec(`UPDATE audit_logs SET detail_json=json_set(detail_json,'$.latest',1) WHERE id=${ORGANIZER_RULE_GATE_ID}`);
    expect((await readOrganizerProvenFrequency(env, 363)).status).toBe('no_data');
    expect(queries).toHaveLength(1);
    db.exec(`UPDATE audit_logs SET detail_json='invalid' WHERE id=${ORGANIZER_RULE_GATE_ID};
      UPDATE collection_issue_state SET status='stale';`);
    expect((await readOrganizerProvenFrequency(env, 363)).status).toBe('no_data');
  });
});

it.runIf(process.env.ORGANIZER_FREQUENCY_RELEASE_SQL === '1')('checks the pinned release export without promoting unproven records', async () => {
  const bytes = await readFile(new URL('../../temp/preview-d1-before-362-release.sql', import.meta.url));
  expect(createHash('sha256').update(bytes).digest('hex')).toBe('96361b443e8861e8b8307c1f209c501848c7c1a72c22ef47bc459e9058ae1ad5');
  const sql = bytes.toString('utf8');
  expect(sql).not.toMatch(/^\s*(?:ATTACH|DETACH|VACUUM|load_extension)\b/im);
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('PRAGMA foreign_keys=OFF'); db.exec(sql); db.exec('PRAGMA query_only=ON');
    class Statement {
      constructor(readonly sql: string, readonly params: SQLInputValue[] = []) {}
      bind(...params: SQLInputValue[]) { return new Statement(this.sql, params); }
      async first() { return db.prepare(this.sql).get(...this.params) ?? null; }
      async all() { return { results: db.prepare(this.sql).all(...this.params) }; }
    }
    const env = { DB: { prepare: (text: string) => new Statement(text) } } as unknown as Pick<Env, 'DB'>;
    expect(db.prepare('SELECT issue_no,issue_epoch FROM collection_issue_state WHERE lottery_id=?').get('new_macau_mark_six'))
      .toMatchObject({ issue_no: 362, issue_epoch: 13 });
    const result = await readOrganizerProvenFrequency(env, 362);
    expect(result.currentFrequency.series.every(row => row.issueNo === result.issueNo)).toBe(true);
    expect(result.currentFrequency.series.some(row => row.articleIds.includes(8919) && row.issueNo === 362)).toBe(false);
    const historical = await readOrganizerProvenFrequency(env, 362, 361);
    expect(historical.currentFrequency.series.every(row => row.issueNo === 361)).toBe(true);
  } finally { db.close(); }
}, 60_000);
