import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { normalizeOrganizerTitle, organizeArticles } from '../src/article-organizer';
import { backfillOrganizerEvidenceSnapshots, ensureOrganizerEvidenceSnapshotsForArticles } from '../src/article-organizer-snapshots';

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  const directory = new URL('../migrations/', import.meta.url);
  for (const name of readdirSync(fileURLToPath(directory)).filter(n => n.endsWith('.sql')).sort())
    sqlite.exec(readFileSync(new URL(name, directory), 'utf8'));
  const now = '2026-12-28T12:00:00.000Z';
  const source = Number(sqlite.prepare(`INSERT INTO sources(source_key,name,base_url,lottery_id,license_status,access_status,is_enabled,created_at,updated_at)
    VALUES('roll363','测试来源','https://fixture.test','new_macau_mark_six','approved','allowed',1,?,?) RETURNING id`).get(now, now)!.id);
  const column = Number(sqlite.prepare(`INSERT INTO source_columns(source_id,column_key,name,list_url,rules_json,schedule_json,is_enabled,created_at,updated_at)
    VALUES(?,'roll363','测试栏目','https://fixture.test/list','{}','{}',1,?,?) RETURNING id`).get(source, now, now)!.id);
  sqlite.prepare(`INSERT INTO collection_issue_state(lottery_id,issue_no,issue_epoch,latest_draw_issue,open_time,effective_at,observed_at,source,source_payload_hash,status,updated_at)
    VALUES('new_macau_mark_six',362,13,361,'2026-12-28 21:30:00',?,?, 'https://macaumarksix.com/api/macaujc2.com','fixture','confirmed',?)`).run(now, now, now);
  sqlite.prepare("INSERT INTO archives(archive_date,lottery_id,updated_at) VALUES('2026-12-28','new_macau_mark_six',?)").run(now);
  let failPage = 0;
  let pageCount = 0;
  const finalPageSummaries: Array<Record<string, number>> = [];
  function execute(sql: string, params: SQLInputValue[]) {
    const before = Number(sqlite.prepare('SELECT total_changes() n').get()!.n);
    const results = sqlite.prepare(sql).all(...params);
    const changes = Number(sqlite.prepare('SELECT total_changes() n').get()!.n) - before;
    return { success: true, results, meta: { changes, rows_read: 0, rows_written: changes, duration: 0 } };
  }
  class Statement {
    constructor(readonly sql: string, readonly params: SQLInputValue[] = []) {}
    bind(...params: SQLInputValue[]) { return new Statement(this.sql, params); }
    async all() { return execute(this.sql, this.params); }
    async run() { return execute(this.sql, this.params); }
    async first() { return execute(this.sql, this.params).results[0] ?? null; }
    async raw() { return execute(this.sql, this.params).results.map(Object.values); }
  }
  const db = {
    prepare: (sql: string) => new Statement(sql),
    async batch(statements: Statement[]) {
      const last = statements.at(-1);
      if (last?.sql.includes('WITH totals AS (SELECT')) {
        const raw = last.params.find(p => typeof p === 'string' && p.includes('"_issueIdentity"'));
        if (typeof raw === 'string') finalPageSummaries.push(JSON.parse(raw));
      }
      if (last?.params.some(p => typeof p === 'string' && p.includes('"operation":"roll_window_page"'))) {
        pageCount++;
        if (failPage && pageCount === failPage) throw new Error('SQLITE_CONSTRAINT injected page failure');
      }
      sqlite.exec('SAVEPOINT batch');
      try {
        const result = statements.map(s => execute(s.sql, s.params));
        sqlite.exec('RELEASE batch');
        return result;
      } catch (error) { sqlite.exec('ROLLBACK TO batch; RELEASE batch'); throw error; }
    },
  } as unknown as D1Database;
  const env = { DB: db };
  function insertArticle(name: string, issue: number, body: string) {
    return Number(sqlite.prepare(`INSERT INTO articles(lottery_id,source_id,source_column_id,archive_date,issue_no,source_article_id,
      title,body_html,body_text,source_url,collected_at,updated_at,content_hash,review_status,is_prediction,is_deleted)
      VALUES('new_macau_mark_six',?,?,'2026-12-28',?,?,?,'',?,'https://fixture.test',?,?,?,'approved',1,0) RETURNING id`)
      .get(source,column,issue,name + '-' + issue,issue + '期：' + name,body,now,now,name + '-' + issue)!.id);
  }
  function clone(table: string, where: string, id: number, overrides: Record<string, SQLInputValue>) {
    const columns = sqlite.prepare('PRAGMA table_info(' + table + ')').all().map(r => String(r.name)).filter(c => c !== 'id');
    const args: SQLInputValue[] = [];
    const projection = columns.map(c => {
      if (Object.hasOwn(overrides, c)) { args.push(overrides[c]); return '?'; }
      return c;
    });
    return Number(sqlite.prepare('INSERT INTO ' + table + '(' + columns.join(',') + ') SELECT ' + projection.join(',')
      + ' FROM ' + table + ' WHERE ' + where + '=? RETURNING rowid AS id').get(...args,id)!.id);
  }
  return { sqlite, env, insertArticle, clone, finalPageSummaries, failOnPage: (n: number) => { failPage = n; } };
}

afterEach(() => vi.unstubAllGlobals());

describe('363 bounded rollover and snapshot safety', () => {
  it('resumes a real sized rollover after a failed page without advancing the global checkpoint', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    const f = fixture();
    try {
      const name = '基准系列';
      const body = Array.from({ length: 10 }, (_, i) => (362-i) + '期 ' + name + '：【3尾】开 ' + (i ? '03 准' : '??')).join('\n');
      const article = f.insertArticle(name, 362, body);
      const initial = await organizeArticles(f.env, 'manual');
      expect(initial.completed, initial.error).toBe(true);
      const series = Number(f.sqlite.prepare('SELECT id FROM article_organizer_series').get()!.id);
      const records = f.sqlite.prepare('SELECT id FROM article_organizer_records WHERE series_id=?').all(series).map(r => Number(r.id));
      expect(records).toHaveLength(10);
      const frequency = f.sqlite.prepare('SELECT number FROM article_organizer_frequency WHERE series_id=?').all(series);
      expect(frequency.length).toBeGreaterThan(0);
      const count = 1400;
      f.sqlite.exec('BEGIN');
      try {
        for (let n = 1; n < count; n++) {
          const next = '规模系列' + String(n).padStart(4, '0');
          const hash = next + '-362';
          const a = f.clone('articles','id',article,{ source_article_id: next, title: '362期：' + next,
            body_text: body.replaceAll(name,next), content_hash: hash });
          const s = f.clone('article_organizer_series','id',series,{ series_key: String(f.sqlite.prepare(
            'SELECT series_key FROM article_organizer_series WHERE id=?').get(series)!.series_key).replaceAll(name,next),
            raw_title: '362期：' + next, normalized_title: next, current_article_id: a });
          for (const r of records) {
            const nr = f.clone('article_organizer_records','id',r,{ series_id: s, article_id: a,
              source_label: String(f.sqlite.prepare('SELECT source_label FROM article_organizer_records WHERE id=?').get(r)!.source_label).replaceAll(name,next),
              evidence_json: JSON.stringify({ evidenceArticleIds: [a] }) });
            for (const e of f.sqlite.prepare('SELECT id FROM article_organizer_evidence WHERE record_id=?').all(r))
              f.clone('article_organizer_evidence','id',Number(e.id),{ record_id: nr, article_id: a, evidence_hash: hash,
                raw_title: '362期：' + next });
            for (const e of f.sqlite.prepare('SELECT id FROM article_organizer_evidence_snapshots WHERE record_id=?').all(r))
              f.clone('article_organizer_evidence_snapshots','id',Number(e.id),{ record_id: nr, article_id: a,
                evidence_hash: hash, raw_title: '362期：' + next });
          }
          for (const row of f.sqlite.prepare('SELECT number FROM article_organizer_frequency WHERE series_id=?').all(series)) {
            const cols = f.sqlite.prepare('PRAGMA table_info(article_organizer_frequency)').all().map(r => String(r.name));
            const projection = cols.map(c => c === 'series_id' ? '?' : c).join(',');
            f.sqlite.prepare('INSERT INTO article_organizer_frequency(' + cols.join(',') + ') SELECT ' + projection
              + ' FROM article_organizer_frequency WHERE series_id=? AND number=?').run(s,series,Number(row.number));
          }
          f.clone('article_organizer_inputs','article_id',article,{ article_id: a, content_hash: hash,
            series_key: String(f.sqlite.prepare('SELECT series_key FROM article_organizer_inputs WHERE article_id=?').get(article)!.series_key).replaceAll(name,next) });
        }
        f.sqlite.exec('COMMIT');
      } catch (error) { f.sqlite.exec('ROLLBACK'); throw error; }
      const names = [name, ...Array.from({ length: count-1 }, (_, i) => '规模系列' + String(i+1).padStart(4,'0'))];
      f.sqlite.exec('BEGIN');
      for (const n of names) f.insertArticle(n,363,'363期 ' + n + '：【4尾】开 ??');
      f.sqlite.exec('COMMIT');
      f.sqlite.prepare(`UPDATE collection_issue_state SET issue_no=363,issue_epoch=14,latest_draw_issue=362,
        open_time='2026-12-29 21:30:00' WHERE lottery_id='new_macau_mark_six'`).run();
      const snapshotsBefore = Number(f.sqlite.prepare('SELECT count(*) n FROM article_organizer_evidence_snapshots').get()!.n);
      f.failOnPage(3);
      const failed = await organizeArticles(f.env, 'manual');
      expect(failed.completed).toBe(false);
      expect(failed.error).toContain('injected page failure');
      expect(Number(f.sqlite.prepare(`SELECT count(*) n FROM article_organizer_runs WHERE status='completed'
        AND json_extract(change_summary_json,'$.operation')='roll_window_page'`).get()!.n)).toBe(2);
      expect(Number(f.sqlite.prepare(`SELECT count(*) n FROM article_organizer_runs WHERE status='completed'
        AND current_issue=363 AND json_extract(change_summary_json,'$._issueIdentity.issueNo')=363`).get()!.n)).toBe(0);
      const committed = Number(f.sqlite.prepare("SELECT count(*) n FROM article_organizer_records WHERE issue_no=363 AND mark='prediction'").get()!.n);
      expect(committed).toBeGreaterThan(0);
      expect(committed).toBeLessThan(count);
      expect(Number(f.sqlite.prepare('SELECT count(*) n FROM article_organizer_inputs WHERE issue_no=363').get()!.n)).toBe(committed);
      // Revisit an earlier page if its source changes between requests.
      const edited = Number(f.sqlite.prepare(`SELECT r.article_id AS id FROM article_organizer_records r
        JOIN article_organizer_series s ON s.id=r.series_id WHERE r.issue_no=363 AND r.mark='prediction'
        ORDER BY s.series_key LIMIT 1`).get()!.id);
      f.sqlite.prepare(`UPDATE articles SET body_text=replace(body_text,'4尾','5尾'),
        content_hash='edited-363',updated_at='2099-01-01T00:00:00.000Z' WHERE id=?`).run(edited);
      f.failOnPage(0);
      // Completed pages from another baseline or target must never contribute.
      const insertUnrelated = f.sqlite.prepare(`INSERT INTO article_organizer_runs
        (run_id,mode,status,current_issue,started_at,finished_at,change_summary_json)
        VALUES(?,'manual','completed',363,'2026-12-29','2026-12-29',?)`);
      for (const [id, fromRunId, issueEpoch] of [['other-baseline','unrelated',14],['other-target',initial.runId,15]] as const) {
        insertUnrelated.run(id, JSON.stringify({ operation: 'roll_window_page', newSeries: 99999,
          _rollover: { fromRunId, cursor: '', target: { issueNo: 363, issueEpoch, openTime: '2026-12-29T13:30:00.000Z' } } }));
      }
      let resumed = await organizeArticles(f.env, 'manual');
      for (let i=0; resumed.pending && i<12; i++) resumed = await organizeArticles(f.env, 'manual');
      expect(resumed.completed, resumed.error).toBe(true);
      const pages = f.sqlite.prepare(`SELECT change_summary_json AS summary FROM article_organizer_runs
        WHERE status='completed' AND json_extract(change_summary_json,'$.operation')='roll_window_page'
          AND json_extract(change_summary_json,'$._rollover.fromRunId')=?
          AND json_extract(change_summary_json,'$._rollover.target.issueNo')=363
          AND json_extract(change_summary_json,'$._rollover.target.issueEpoch')=14`)
        .all(initial.runId).map(row => JSON.parse(String(row.summary)) as Record<string, number>);
      const finalRow = f.sqlite.prepare('SELECT change_summary_json AS summary FROM article_organizer_runs WHERE run_id=?').get(resumed.runId)!;
      const final = JSON.parse(String(finalRow.summary));
      expect(final._issueIdentity).toMatchObject({ issueNo: 363, issueEpoch: 14 });
      expect(f.finalPageSummaries).toHaveLength(1);
      for (const field of ['newSeries','updatedSeries','newHistoricalRecords','newCurrentRecords','becameComplete',
        'stillIncomplete','evictedRecords','skippedSeries','failedSeries']) {
        expect(final[field], field).toBe(pages.reduce((sum, page) => sum + (page[field] ?? 0), f.finalPageSummaries[0][field] ?? 0));
      }
      await organizeArticles(f.env, 'manual');
      expect(f.sqlite.prepare('SELECT change_summary_json AS summary FROM article_organizer_runs WHERE run_id=?')
        .get(resumed.runId)).toEqual(finalRow);
      expect(Number(f.sqlite.prepare('SELECT count(*) n FROM article_organizer_series').get()!.n)).toBe(count);
      expect(Number(f.sqlite.prepare("SELECT count(*) n FROM article_organizer_records WHERE issue_no=363 AND mark='prediction'").get()!.n)).toBe(count);
      expect(Number(f.sqlite.prepare('SELECT count(*) n FROM article_organizer_evidence_snapshots').get()!.n)).toBeGreaterThanOrEqual(snapshotsBefore);
      expect(Number(f.sqlite.prepare('SELECT count(*) n FROM article_organizer_frequency WHERE number%10=4 AND count=1').get()!.n)).toBe((count-1) * 5);
      expect(Number(f.sqlite.prepare('SELECT count(*) n FROM article_organizer_frequency WHERE number%10=5 AND count=1').get()!.n)).toBe(5);
      expect(f.sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally { f.sqlite.close(); }
  }, 300_000);

  it('keeps snapshot runs scoped and rejects stale raw evidence without blocking organization', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    const f = fixture();
    try {
      const a = f.insertArticle('甲系列',362,'362期 甲系列：【3尾】开 ??\n361期 甲系列：【4尾】开 04 准');
      const b = f.insertArticle('乙系列',362,'362期 乙系列：【5尾】开 ??\n361期 乙系列：【6尾】开 06 准');
      const organized = await organizeArticles(f.env, 'manual');
      expect(organized.completed, organized.error).toBe(true);
      f.sqlite.exec('DELETE FROM article_organizer_evidence_snapshots');
      const scoped = await backfillOrganizerEvidenceSnapshots(f.env, { articleIds: [a], batchSize: 1, maxBatches: 1 });
      expect(scoped.hasMore, JSON.stringify(scoped)).toBe(true);
      const resumed = await backfillOrganizerEvidenceSnapshots(f.env, { runId: scoped.runId, batchSize: 1 });
      expect(resumed.status).toBe('completed');
      expect(Number(f.sqlite.prepare('SELECT count(*) n FROM article_organizer_evidence_snapshots WHERE article_id=?').get(b)!.n)).toBe(0);
      const partial = await backfillOrganizerEvidenceSnapshots(f.env, { batchSize: 1 });
      expect(partial.hasMore).toBe(true);
      expect((await backfillOrganizerEvidenceSnapshots(f.env, { runId: partial.runId, batchSize: 8 })).status).toBe('completed');
      f.sqlite.exec('DELETE FROM article_organizer_evidence_snapshots');
      const running = await backfillOrganizerEvidenceSnapshots(f.env, { batchSize: 1 });
      expect(running.hasMore).toBe(true);
      const next = await organizeArticles(f.env, 'manual');
      expect(next.completed, next.error).toBe(true);
      f.sqlite.prepare("UPDATE articles SET body_text='changed',content_hash='new-hash' WHERE id=?").run(b);
      await expect(ensureOrganizerEvidenceSnapshotsForArticles(f.env, [b])).rejects.toThrow('已阻止原始资料删除');
      const bad = await backfillOrganizerEvidenceSnapshots(f.env, { runId: running.runId, batchSize: 8 });
      expect(bad.status).toBe('failed');
      expect(Number(f.sqlite.prepare("SELECT count(*) n FROM article_organizer_evidence_snapshots WHERE article_id=? AND evidence_hash<>'new-hash'").get(b)!.n)).toBe(0);
      const invalid = await backfillOrganizerEvidenceSnapshots(f.env, { runId: organized.runId });
      expect(invalid.status).toBe('failed');
      expect(f.sqlite.prepare('SELECT status FROM article_organizer_runs WHERE run_id=?').get(organized.runId)!.status).toBe('completed');
    } finally { f.sqlite.close(); }
  }, 30_000);
});

// Explicit opt-in: the private fixture is read only, and all writes are in
// SQLite memory. The preceding 362 records are synthetic; 363 is unmodified.
it.runIf(process.env.LDC_363_PRIVATE_FIXTURE === '1')('replays private 363 articles across requests', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
  if (!process.env.LDC_363_PRIVATE_FIXTURE_PATH) throw new Error('LDC_363_PRIVATE_FIXTURE_PATH is required for the private replay');
  const input = JSON.parse(readFileSync(process.env.LDC_363_PRIVATE_FIXTURE_PATH, 'utf8')) as {
    rows: Array<{ id: number; column_id: number; column_name: string; source_article_id: string; source_url: string;
      title: string; body_text: string; body_html: string; content_hash: string; collected_at: string; updated_at: string }>;
  };
  expect(input.rows.length).toBeGreaterThan(192);
  const f = fixture();
  try {
    const source = Number(f.sqlite.prepare("SELECT id FROM sources WHERE source_key='roll363'").get()!.id);
    const columns = new Map<number, number>();
    const addColumn = f.sqlite.prepare(`INSERT INTO source_columns(source_id,column_key,name,list_url,rules_json,schedule_json,is_enabled,created_at,updated_at)
      VALUES(?,?,?,'https://fixture.test/list','{}','{}',1,'2026-12-28T12:00:00Z','2026-12-28T12:00:00Z') RETURNING id`);
    for (const r of input.rows) if (!columns.has(r.column_id))
      columns.set(r.column_id, Number(addColumn.get(source, 'private-' + r.column_id, r.column_name)!.id));
    const insert = f.sqlite.prepare(`INSERT INTO articles(lottery_id,source_id,source_column_id,archive_date,issue_no,source_article_id,
      title,body_html,body_text,source_url,collected_at,updated_at,content_hash,review_status,is_prediction,is_deleted)
      VALUES('new_macau_mark_six',?,?,'2026-12-28',?,?,?,?,?,?,?,?,?,'approved',1,0)`);
    const groups = new Set<string>();
    const seeds = input.rows.filter(r => {
      const key = r.column_id + '|' + normalizeOrganizerTitle(r.title);
      if (groups.has(key)) return false;
      groups.add(key);
      return true;
    }).slice(0, 240);
    for (let offset = 0; offset < seeds.length; offset += 40) {
      f.sqlite.exec('BEGIN');
      for (const r of seeds.slice(offset, offset + 40)) {
        const title = normalizeOrganizerTitle(r.title);
        insert.run(source,columns.get(r.column_id)!,362,'synthetic-' + r.id,'362期：' + title,'',
          '362期 ' + title + '：【3尾】开 ??','https://fixture.test/synthetic/' + r.id,
          '2026-12-28T12:00:00Z','2026-12-28T12:00:00Z','synthetic-' + r.id);
      }
      f.sqlite.exec('COMMIT');
      const seed = await organizeArticles(f.env, 'manual');
      expect(seed.completed, seed.error).toBe(true);
    }
    const before = new Map(f.sqlite.prepare('SELECT id,source_id,column_id,series_key FROM article_organizer_series').all()
      .map(r => [JSON.stringify([r.source_id,r.column_id,r.series_key]),Number(r.id)]));
    f.sqlite.exec('BEGIN');
    for (const r of input.rows) insert.run(source,columns.get(r.column_id)!,363,r.source_article_id,r.title,r.body_html,
      r.body_text,r.source_url,r.collected_at,r.updated_at,r.content_hash);
    f.sqlite.exec('COMMIT');
    f.sqlite.prepare(`UPDATE collection_issue_state SET issue_no=363,issue_epoch=14,latest_draw_issue=362,
      open_time='2026-12-29 21:30:00' WHERE lottery_id='new_macau_mark_six'`).run();
    let result = await organizeArticles(f.env, 'manual');
    expect(result.pending, result.error).toBe(true);
    expect(Number(f.sqlite.prepare(`SELECT count(*) n FROM article_organizer_runs WHERE status='completed'
      AND json_extract(change_summary_json,'$._issueIdentity.issueNo')=363`).get()!.n)).toBe(0);
    for (let i = 0; result.pending && i < 20; i++) result = await organizeArticles(f.env, 'manual');
    expect(result.completed, result.error).toBe(true);
    const after = f.sqlite.prepare('SELECT id,source_id,column_id,series_key FROM article_organizer_series').all();
    const matching = after.filter(r => before.has(JSON.stringify([r.source_id,r.column_id,r.series_key])));
    expect(matching.length).toBeGreaterThan(0);
    for (const r of matching) expect(Number(r.id)).toBe(before.get(JSON.stringify([r.source_id,r.column_id,r.series_key])));
    expect(new Set(after.map(r => JSON.stringify([r.source_id,r.column_id,r.series_key]))).size).toBe(after.length);
    expect(f.sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  } finally { f.sqlite.close(); }
}, 300_000);
