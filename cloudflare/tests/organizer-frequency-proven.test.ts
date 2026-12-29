import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { readOrganizerProvenFrequency } from '../src/organizer-frequency-proven';
import { ORGANIZER_RULE_GATE_ID } from '../src/organizer-rule-impact';
import type { Env } from '../src/domain';

const databases: DatabaseSync[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

function fixture() {
  const db = new DatabaseSync(':memory:');
  databases.push(db);
  db.exec(`
    CREATE TABLE audit_logs(id INTEGER PRIMARY KEY,action TEXT,target_type TEXT,target_id TEXT,detail_json TEXT);
    INSERT INTO audit_logs VALUES(${ORGANIZER_RULE_GATE_ID},'article_organizer_rule_gate_v1','article_organizer_rule','gate-v1',
      '{"version":1,"latest":0,"completed":0,"seriesCursor":0,"baselineRequired":0,"legacyEventId":0,"legacyProbeId":0}');
    CREATE TABLE collection_issue_state(lottery_id TEXT,issue_no INTEGER,issue_epoch INTEGER,open_time TEXT,source TEXT,status TEXT);
    CREATE TABLE article_organizer_series(id INTEGER,source_id INTEGER,column_id INTEGER,series_key TEXT,normalized_title TEXT,
      gameplay TEXT,sub_play TEXT,direction TEXT,is_ready INTEGER,window_span INTEGER,real_count INTEGER,recognition_status TEXT);
    CREATE TABLE article_organizer_records(id INTEGER,series_id INTEGER,article_id INTEGER,issue_no INTEGER,issue_key TEXT,
      issue_year INTEGER,issue_epoch INTEGER,mark TEXT,pick_text TEXT,numbers_json TEXT);
    CREATE INDEX idx_article_organizer_records_no_year ON article_organizer_records(issue_no,issue_year,issue_key);
    CREATE TABLE articles(id INTEGER,source_id INTEGER,source_column_id INTEGER,source_article_id TEXT,content_hash TEXT,
      issue_no INTEGER,is_deleted INTEGER,title TEXT,body_text TEXT);
    CREATE TABLE collector_ingest_ledger(task_id INTEGER,source_id INTEGER,column_id INTEGER,source_article_id TEXT,content_hash TEXT,status TEXT);
    CREATE TABLE collection_tasks(id INTEGER,source_id INTEGER,column_id INTEGER,issue_epoch INTEGER,payload_json TEXT);
    CREATE TABLE article_organizer_evidence_snapshots(id INTEGER,record_id INTEGER,article_id INTEGER,source_id INTEGER,column_id INTEGER,
      issue_no INTEGER,issue_key TEXT,direction TEXT,pick_text TEXT,numbers_json TEXT,raw_article_deleted INTEGER,issue_year INTEGER,issue_epoch INTEGER,
      source_article_id TEXT);
    INSERT INTO collection_issue_state VALUES('new_macau_mark_six',362,42,'2026-12-27T13:32:32Z','test','confirmed');
  `);
  const queries: string[] = [];
  class Statement {
    constructor(readonly sql: string, readonly params: SQLInputValue[] = []) {}
    bind(...params: SQLInputValue[]) { return new Statement(this.sql, params); }
    async first() { return db.prepare(this.sql).get(...this.params) ?? null; }
    async all() { return { results: db.prepare(this.sql).all(...this.params) }; }
  }
  const env = { DB: { prepare: (sql: string) => { queries.push(sql); return new Statement(sql); } } } as unknown as Pick<Env, 'DB'>;
  function add(id: number, issue = 362, epoch = 42, year: number | null = 2026, header = `2026年第${issue}期`) {
    const key = year == null ? String(issue) : `${year}-${issue}`;
    db.prepare("INSERT INTO article_organizer_series VALUES(?,1,2,?,'系列','号码直列','二码','正选',1,10,10,'recognized')").run(id, 'series-' + id);
    db.prepare("INSERT INTO articles VALUES(?,1,2,?,?,?,0,?,'正文')").run(id, 'article-' + id, 'hash-' + id, issue, header);
    db.prepare("INSERT INTO article_organizer_records VALUES(?,?,?,?,?,?,?,'prediction','01,02','[1,2]')").run(id, id, id, issue, key, year, epoch);
    db.prepare("INSERT INTO collection_tasks VALUES(?,1,2,?,?)").run(id, epoch, JSON.stringify({ currentIssue: issue }));
    db.prepare("INSERT INTO collector_ingest_ledger VALUES(?,1,2,?,?,'committed')").run(id, 'article-' + id, 'hash-' + id);
    db.prepare("INSERT INTO article_organizer_evidence_snapshots VALUES(?,?,?,1,2,?,?,'正选','01,02','[1,2]',0,?,?,NULL)")
      .run(id + 100, id, id, issue, key, year, epoch);
  }
  return { db, env, add, queries };
}

describe('proven organizer frequency', () => {
  it('selects only the explicitly requested issue within the confirmed ten-issue window', async () => {
    const { env, add, queries } = fixture();
    add(1, 362, 42);
    add(2, 361, 41);
    add(3, 353, 33);
    add(4, 352, 32);
    const selected = await readOrganizerProvenFrequency(env, 362, 361);
    expect(selected).toMatchObject({ status: 'ok', issueNo: 361, currentFrequency: { issueNo: 361 } });
    expect(selected.currentFrequency.series.map(row => row.seriesId)).toEqual([2]);
    expect(queries).toHaveLength(3);
    expect((await readOrganizerProvenFrequency(env, 362, 353)).issueNo).toBe(353);
    for (const issue of [352, 363, 0, -1, 361.5, NaN]) {
      const result = await readOrganizerProvenFrequency(env, 362, issue);
      expect(result.status).toBe('invalid_issue');
      expect(result.issueNo).toBeUndefined();
      expect(result.rows).toEqual([]);
    }
  });

  it('never substitutes another issue when an explicit selection lacks proof', async () => {
    const { db, env, add, queries } = fixture();
    add(1, 362, 42);
    add(2, 361, 41);
    add(3, 360, 40);
    db.exec("UPDATE collector_ingest_ledger SET status='received' WHERE task_id=2");
    const result = await readOrganizerProvenFrequency(env, 362, 361);
    expect(result.status).toBe('no_data');
    expect(result.issueNo).toBeUndefined();
    expect(result.rows).toEqual([]);
    expect(queries).toHaveLength(3);
    db.exec("UPDATE collection_issue_state SET status='stale'");
    expect((await readOrganizerProvenFrequency(env, 362, 360)).status).toBe('no_data');
  });

  it('counts only linked source records and retains real evidence IDs', async () => {
    const { env, add } = fixture();
    add(1); add(2, 362, 42, null, '第362期');
    const result = await readOrganizerProvenFrequency(env, 362);
    // Different stored keys remain ambiguous until their identities are reconciled.
    expect(result.currentFrequency.status).toBe('ambiguous_issue');
    const single = fixture();
    single.add(3);
    const read = await readOrganizerProvenFrequency(single.env, 362);
    expect(read.issueNo).toBe(362);
    expect(read.currentFrequency.status).toBe('ok');
    expect(read.currentFrequency.series[0]).toMatchObject({ recordId: 3, evidenceIds: [103], articleIds: [3] });
    expect(read.rows.map(row => row.number)).toEqual([1, 2]);
    expect(read.currentFrequency.totals[0]).toEqual({ number: 1, count: 1 });
  });

  it('rejects stale hashes, uncommitted tasks, invalid headers, epochs and unmatched evidence', async () => {
    const { db, env, add } = fixture();
    for (let id = 1; id <= 6; id++) add(id);
    db.exec(`UPDATE collector_ingest_ledger SET content_hash='stale' WHERE task_id=1;
      UPDATE collector_ingest_ledger SET status='received' WHERE task_id=2;
      UPDATE articles SET title='无期号' WHERE id=3;
      UPDATE collection_tasks SET issue_epoch=41 WHERE id=4;
      UPDATE article_organizer_evidence_snapshots SET pick_text='其他' WHERE record_id=5;
      UPDATE articles SET is_deleted=1 WHERE id=6;`);
    const result = await readOrganizerProvenFrequency(env, 362);
    expect(result.currentFrequency.status).toBe('no_data');
    expect(result.rows).toEqual([]);
  });

  it('falls back only to an explicitly same-year source with an earlier committed epoch', async () => {
    const { env, add } = fixture();
    add(1, 361, 41, 2025, '2025年第361期');
    add(2, 360, 40, null, '第360期');
    add(3, 359, 39, 2026, '2026年第359期');
    add(4, 358, 38, 2026, '2026年第358期');
    const result = await readOrganizerProvenFrequency(env, 362);
    expect(result.issueNo).toBe(359);
    expect(result.currentFrequency.issueNo).toBe(359);
    expect(result.currentFrequency.series.map(row => row.seriesId)).toEqual([3]);
  });

  it('accepts a legacy numeric header only with a matching trusted task resolution', async () => {
    const { db, env, add } = fixture();
    add(1, 361, 12, null, '第361期');
    db.exec('UPDATE collection_issue_state SET issue_epoch=13');
    const resolution = {
      targetIssue: 361, issueEpoch: 12, latestDrawIssue: 360,
      openTime: '2026-12-26T13:32:32.000Z', latestDrawDate: '2026-12-26',
      basis: 'next-scheduled-after-latest-draw', source: 'https://macaumarksix.com/api/macaujc2.com',
    };
    const update = db.prepare('UPDATE collection_tasks SET payload_json=? WHERE id=1');
    update.run(JSON.stringify({ currentIssue: 361, currentIssueResolution: resolution }));
    expect((await readOrganizerProvenFrequency(env, 362)).issueNo).toBe(361);
    for (const change of [
      { targetIssue: 360 }, { issueEpoch: 13 }, { source: 'https://example.test' },
      { basis: 'latest-draw-today' }, { openTime: '2025-12-26T13:32:32Z' },
      { latestDrawIssue: 359 }, { latestDrawDate: '2026-12-25' },
    ]) {
      update.run(JSON.stringify({ currentIssue: 361, currentIssueResolution: { ...resolution, ...change } }));
      expect((await readOrganizerProvenFrequency(env, 362)).currentFrequency.status).toBe('no_data');
    }
    update.run(JSON.stringify({ currentIssue: 361, createdAt: '2026-12-26T13:32:32Z' }));
    expect((await readOrganizerProvenFrequency(env, 362)).currentFrequency.status).toBe('no_data');
  });

  it('never infers an epoch or year from the issue difference or collection date', async () => {
    const { db, env, add } = fixture();
    add(1, 361, 42, 2026, '2026年第361期');
    add(2, 360, 43, 2026, '2026年第360期');
    add(3, 359, 39, 2026, '2025年第359期');
    db.exec("UPDATE article_organizer_records SET issue_epoch=NULL WHERE id=3");
    expect((await readOrganizerProvenFrequency(env, 362)).currentFrequency.status).toBe('no_data');
  });

  it('uses an indexed exact-issue read first and bounds fallback discovery to the current window', async () => {
    const { db, env, add, queries } = fixture();
    add(1); add(2, 361, 41); add(3, 350, 30);
    await readOrganizerProvenFrequency(env, 362);
    expect(queries).toHaveLength(3);
    const directed = queries[2];
    const plan = db.prepare('EXPLAIN QUERY PLAN ' + directed).all(362, 42).map(row => String(row.detail)).join('\n');
    expect(plan).toContain('idx_article_organizer_records_no_year');
    expect(directed).toMatch(/r\.issue_no=\?/u);
    db.exec("UPDATE collector_ingest_ledger SET status='received' WHERE task_id=1");
    queries.length = 0;
    const result = await readOrganizerProvenFrequency(env, 362);
    expect(result.issueNo).toBe(361);
    expect(queries).toHaveLength(5);
    expect(queries[3]).toMatch(/SELECT DISTINCT r\.issue_no/u);
    expect(queries[3]).not.toMatch(/body_text|sourceBody/u);
    expect(queries[4]).toMatch(/r\.issue_no=\?/u);
  });

  it('does not expose proven frequency while the rule gate is pending or malformed', async () => {
    const { db, env, add, queries } = fixture();
    add(1);
    db.exec(`UPDATE audit_logs SET detail_json=json_set(detail_json,'$.latest',1) WHERE id=${ORGANIZER_RULE_GATE_ID}`);
    const pending = await readOrganizerProvenFrequency(env, 362);
    expect(pending.currentFrequency.status).toBe('no_data');
    expect(pending.rows).toEqual([]);
    expect(queries).toHaveLength(1);
    db.exec(`UPDATE audit_logs SET detail_json='invalid' WHERE id=${ORGANIZER_RULE_GATE_ID}`);
    expect((await readOrganizerProvenFrequency(env, 362)).currentFrequency.status).toBe('no_data');
  });

  it('fails closed on ambiguous epochs and unconfirmed control state', async () => {
    const { db, env, add } = fixture();
    add(1); add(2);
    db.exec('UPDATE collection_tasks SET issue_epoch=41 WHERE id=2; UPDATE article_organizer_records SET issue_epoch=NULL WHERE id=2; UPDATE article_organizer_evidence_snapshots SET issue_epoch=NULL WHERE record_id=2');
    expect((await readOrganizerProvenFrequency(env, 362)).currentFrequency.status).toBe('no_data');
    db.exec("UPDATE collection_issue_state SET status='stale'");
    expect((await readOrganizerProvenFrequency(env, 362)).currentFrequency.status).toBe('no_data');
    expect((await readOrganizerProvenFrequency(env, undefined)).currentFrequency.status).toBe('invalid_issue');
  });
});

it.runIf(process.env.ORGANIZER_FREQUENCY_RELEASE_SQL === '1')('reads the pinned 362 release export without promoting article 8919', async () => {
  const bytes = await readFile(new URL('../../temp/preview-d1-before-362-release.sql', import.meta.url));
  expect(createHash('sha256').update(bytes).digest('hex')).toBe('96361b443e8861e8b8307c1f209c501848c7c1a72c22ef47bc459e9058ae1ad5');
  const sql = bytes.toString('utf8');
  expect(sql).not.toMatch(/^\s*(?:ATTACH|DETACH|VACUUM|load_extension)\b/im);
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('PRAGMA foreign_keys=OFF');
    db.exec(sql);
    db.exec('PRAGMA query_only=ON');
    class Statement {
      constructor(readonly text: string, readonly params: SQLInputValue[] = []) {}
      bind(...params: SQLInputValue[]) { return new Statement(this.text, params); }
      async first() { return db.prepare(this.text).get(...this.params) ?? null; }
      async all() { return { results: db.prepare(this.text).all(...this.params) }; }
    }
    const env = { DB: { prepare: (text: string) => new Statement(text) } } as unknown as Pick<Env, 'DB'>;
    const state = db.prepare('SELECT issue_no,issue_epoch FROM collection_issue_state WHERE lottery_id=?').get('new_macau_mark_six');
    expect(state).toMatchObject({ issue_no: 362, issue_epoch: 13 });
    const article = db.prepare(`SELECT r.issue_no,r.mark,r.series_id,l.status,l.content_hash=a.content_hash AS hash_matches,
      t.issue_epoch,json_extract(t.payload_json,'$.currentIssueResolution.targetIssue') AS target_issue,
      json_extract(t.payload_json,'$.currentIssueResolution.issueEpoch') AS resolution_epoch
      FROM article_organizer_records r JOIN articles a ON a.id=r.article_id
      JOIN collector_ingest_ledger l ON l.source_id=a.source_id AND l.source_article_id=a.source_article_id
      JOIN collection_tasks t ON t.id=l.task_id WHERE a.id=8919 AND r.issue_no>=361 ORDER BY r.issue_no,r.id`).all();
    expect(article).toEqual([
      expect.objectContaining({ issue_no: 361, mark: 'prediction', series_id: 9449, status: 'committed', hash_matches: 1,
        issue_epoch: 12, target_issue: 361, resolution_epoch: 12 }),
      expect.objectContaining({ issue_no: 361, mark: 'unverified', series_id: 10714 }),
    ]);
    const prediction = db.prepare(`SELECT numbers_json FROM article_organizer_records
      WHERE article_id=8919 AND series_id=9449 AND issue_no=361 AND mark='prediction'`).get();
    const numbers: number[] = JSON.parse(String(prediction?.numbers_json));
    expect(numbers).toHaveLength(37);
    expect(new Set(numbers).size).toBe(37);
    expect(numbers).toEqual(expect.arrayContaining([1, 2, 3, 4, 25, 27, 49]));
    const result = await readOrganizerProvenFrequency(env, 362);
    expect(result.issueNo).toBe(362);
    expect(result.currentFrequency.status).toBe('ok');
    expect(result.currentFrequency.series).toHaveLength(95);
    expect(result.rows).toHaveLength(1204);
    expect(result.currentFrequency.series.some(row => row.articleIds.includes(8919))).toBe(false);
    const historical = await readOrganizerProvenFrequency(env, 362, 361);
    expect(historical).toMatchObject({ status: 'ok', issueNo: 361, currentFrequency: { issueNo: 361 } });
    expect(historical.currentFrequency.series.some(row => row.seriesId === 9449 && row.articleIds.includes(8919))).toBe(true);
    expect(historical.currentFrequency.series.some(row => row.seriesId === 10714)).toBe(false);
  } finally { db.close(); }
}, 60_000);
