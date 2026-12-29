import { readdir, readFile } from 'node:fs/promises';
import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest';
import { getPlatformProxy, unstable_splitSqlQuery, type PlatformProxy } from 'wrangler';
import { nowIso, type Env } from '../src/domain';
import { classifyOrganizerPrediction, deleteOrganizerSeries, getArticleOrganizerData, organizeArticleRecords, organizeArticles, processOrganizerRuleImpactBatch, setOrganizerRuleCatalogEnabled, type OrganizerArticle } from '../src/article-organizer';
import { readOrganizerRuleImpactGate } from '../src/organizer-rule-impact';

describe('organizer segment isolation', () => {
  const title = '特码杀肖令 / 特码出肖令 / 五肖中特 / 特必出生肖';
  const article = (bodyText: string): OrganizerArticle => ({ id: 1, sourceId: 1, columnId: 1, columnName: '资料',
    issueNo: 362, issueYear: 2026, title, bodyText, contentHash: 'fixture' });
  it('keeps explicitly labeled segments separate, including equal-direction plays', () => {
    const rows = organizeArticleRecords([article('362期：特码杀肖令【马】开 ??；特码出肖令【牛鼠龙猪狗】开 ??；五肖中特【蛇虎牛兔羊】开 ??；特必出生肖【兔虎狗羊蛇猪牛】开 ??')], 362);
    expect(rows).toHaveLength(4);
    expect(rows.map((row) => row.direction).sort()).toEqual(['排除','正选','正选','正选'].sort());
    expect(rows.map((row) => row.records[0].pickText).sort()).toEqual(['马','牛鼠龙猪狗','蛇虎牛兔羊','兔虎狗羊蛇猪牛'].sort());
    expect(new Set(rows.map((row) => row.seriesKey)).size).toBe(4);
  });
  it('quarantines composite labels and values without reliable pairing', () => {
    const rows = organizeArticleRecords([article(`362期：${title}【马；牛鼠龙猪狗；蛇 虎 牛 兔 羊（？）；兔 虎 狗 羊 蛇 猪 牛】开 ??`)], 362);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ direction: '待核', recognitionStatus: 'conflict' });
    expect(rows[0].records[0]).toMatchObject({ mark: 'conflict', pickText: '', numbers: [] });
  });
  it('keeps half size/parity sub-play and series keys stable as values change', () => {
    const label = '独家提供:《三个半单双》 : ';
    const values = ['大单,小单,小双', '小双,大双,大单'];
    const shapes = values.map((value) => classifyOrganizerPrediction(value, label, '三个半单双'));
    expect(shapes.map((shape) => [shape.gameplay, shape.subPlay, shape.direction]))
      .toEqual([['大小单双','大小单双','正选'], ['大小单双','大小单双','正选']]);
    const keys = values.map((value, index) => organizeArticleRecords([{ ...article(`362期：${label}【${value}】开 ??`), id: index + 1 }], 362)[0].seriesKey);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[0]).toContain('|大小单双|正选');
  });
});

type SqlStat = { calls: number; rowsRead: number; rowsWritten: number };
type Counter = { prepared: number; calls: number; rowsRead: number; rowsWritten: number; startedAt: number; sql: Map<string, SqlStat> };

function addMeta(counter: Counter, sql: string, result: unknown): void {
  const meta = result && typeof result === 'object' && 'meta' in result
    ? (result as { meta?: { rows_read?: unknown; rows_written?: unknown } }).meta
    : undefined;
  const rowsRead = Number(meta?.rows_read ?? 0);
  const rowsWritten = Number(meta?.rows_written ?? 0);
  counter.rowsRead += rowsRead;
  counter.rowsWritten += rowsWritten;
  counter.calls += 1;
  const stat = counter.sql.get(sql) ?? { calls: 0, rowsRead: 0, rowsWritten: 0 };
  stat.calls += 1;
  stat.rowsRead += rowsRead;
  stat.rowsWritten += rowsWritten;
  counter.sql.set(sql, stat);
}

function instrumentStatement(statement: unknown, counter: Counter, sql: string, sqlByStatement: WeakMap<object, string>): unknown {
  return new Proxy(statement as object, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (property === 'bind') return (...args: unknown[]) => {
        const bound = instrumentStatement((value as (...values: unknown[]) => unknown)(...args), counter, sql, sqlByStatement);
        sqlByStatement.set(bound as object, sql);
        return bound;
      };
      if (property === 'run' || property === 'all' || property === 'first' || property === 'raw') {
        return async (...args: unknown[]) => {
          const result = await (value as (...values: unknown[]) => Promise<unknown>)(...args);
          addMeta(counter, sql, result);
          return result;
        };
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function instrumentDatabase(db: Env['DB'], counter: Counter): Env['DB'] {
  const sqlByStatement = new WeakMap<object, string>();
  return new Proxy(db as object, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (property === 'prepare') return (sql: string) => {
        counter.prepared += 1;
        const statement = instrumentStatement((value as (query: string) => unknown).call(target, sql), counter, sql, sqlByStatement);
        sqlByStatement.set(statement as object, sql);
        return statement;
      };
      if (property === 'batch') return async (statements: unknown[]) => {
        const result = await (value as (items: unknown[]) => Promise<unknown[]>).call(target, statements);
        result.forEach((item, index) => addMeta(counter, sqlByStatement.get(statements[index] as object) ?? '<batch statement>', item));
        return result;
      };
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as Env['DB'];
}

type Measurement = { operation: string; queries: number; prepared: number; rowsRead: number; rowsWritten: number; elapsedMs: number; completed: boolean; error?: string; changeSummary?: Record<string, number>; sqlBreakdown: Array<{ sql: string; calls: number; rowsRead: number; rowsWritten: number }> };

function measure(env: Env, operation: string): Promise<Measurement> {
  const counter: Counter = { prepared: 0, calls: 0, rowsRead: 0, rowsWritten: 0, startedAt: Date.now(), sql: new Map() };
  return organizeArticles({ ...env, DB: instrumentDatabase(env.DB, counter) }, 'manual').then((result) => ({
    operation,
    queries: counter.calls,
    prepared: counter.prepared,
    rowsRead: counter.rowsRead,
    rowsWritten: counter.rowsWritten,
    elapsedMs: Date.now() - counter.startedAt,
    completed: result.completed,
    error: result.error,
    changeSummary: result.changeSummary,
    sqlBreakdown: [...counter.sql.entries()]
      .map(([sql, stat]) => ({ sql, ...stat }))
      .sort((a, b) => b.rowsRead - a.rowsRead),
  }));
}

async function measurePage(env: Env, search = new URLSearchParams(), operation = 'organizer_page'): Promise<Measurement> {
  const counter: Counter = { prepared: 0, calls: 0, rowsRead: 0, rowsWritten: 0, startedAt: Date.now(), sql: new Map() };
  await getArticleOrganizerData({ ...env, DB: instrumentDatabase(env.DB, counter) }, search);
  return { operation, queries: counter.calls, prepared: counter.prepared, rowsRead: counter.rowsRead, rowsWritten: counter.rowsWritten, elapsedMs: Date.now() - counter.startedAt, completed: true, sqlBreakdown: [...counter.sql.entries()].map(([sql, stat]) => ({ sql, ...stat })).sort((a, b) => b.rowsRead - a.rowsRead) };
}

describe('article organizer local resource regression', () => {
  let platform: PlatformProxy<Env> | undefined;
  let env: Env;
  let sourceId: number;
  let columnId: number;

  // Model committed ingestion, including the control observation that bound
  // each task to its issue and epoch. Raw articles alone are not proven.
  async function commitFixtureArticles(issue: number, epoch: number): Promise<void> {
    const now = nowIso();
    const openTime = new Date(Date.UTC(2026, 11, issue - 330, 13, 32, 32)).toISOString();
    const resolution = {
      targetIssue: issue, latestDrawIssue: issue - 1, issueEpoch: epoch, openTime,
      basis: 'next-scheduled-after-latest-draw', source: 'https://macaumarksix.com/api/macaujc2.com',
    };
    const taskKey = 'performance-issue-' + issue;
    await env.DB.prepare(`INSERT OR IGNORE INTO collection_tasks(task_key,task_type,source_id,column_id,issue_epoch,payload_json,created_at,updated_at)
      VALUES(?,'collect',?,?,?,?,?,?)`).bind(taskKey, sourceId, columnId, epoch,
      JSON.stringify({ currentIssue: issue, currentIssueResolution: resolution }), now, now).run();
    await env.DB.prepare(`INSERT OR IGNORE INTO collector_ingest_ledger
      (ingest_idempotency_key,task_id,source_id,column_id,source_article_id,content_hash,status,created_at,updated_at)
      SELECT 'performance:' || a.source_article_id || ':' || a.content_hash,t.id,a.source_id,?,a.source_article_id,a.content_hash,'committed',?,?
      FROM articles a JOIN collection_tasks t ON t.task_key=?
      WHERE a.source_id=? AND a.source_column_id=? AND a.issue_no=?`)
      .bind(columnId, now, now, taskKey, sourceId, columnId, issue).run();
  }

  beforeAll(async () => {
    platform = await getPlatformProxy<Env>({ configPath: 'wrangler.admin-local.toml', persist: false, remoteBindings: false });
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline fixture')));
    env = { ...platform.env, CURRENT_ISSUE_API_URL: undefined };
    const migrations = new URL('../migrations/', import.meta.url);
    const files = (await readdir(migrations)).filter((name) => name.endsWith('.sql')).sort();
    for (const file of files) {
      const sql = await readFile(new URL(file, migrations), 'utf8');
      await env.DB.batch(unstable_splitSqlQuery(sql).map((query) => env.DB.prepare(query)));
    }
    const now = nowIso();
    const source = await env.DB.prepare(`INSERT INTO sources(source_key,name,base_url,lottery_id,license_status,access_status,is_enabled,created_at,updated_at)
      VALUES('performance-test','性能隔离来源','https://performance.test','new_macau_mark_six','approved','allowed',1,?,?) RETURNING id`).bind(now, now).first<{ id: number }>();
    sourceId = Number(source?.id);
    const column = await env.DB.prepare(`INSERT INTO source_columns(source_id,column_key,name,list_url,rules_json,schedule_json,is_enabled,created_at,updated_at)
      VALUES(?,?,?,?,?,?,1,?,?) RETURNING id`).bind(sourceId, 'performance-column', '性能隔离栏目', 'https://performance.test/list', '{}', '{}', now, now).first<{ id: number }>();
    columnId = Number(column?.id);
    await env.DB.prepare(`INSERT INTO archives(archive_date,lottery_id,updated_at) VALUES(?,?,?)`).bind('2026-12-22', 'new_macau_mark_six', now).run();
    await env.DB.prepare(`INSERT INTO collection_issue_state(lottery_id,issue_no,issue_epoch,latest_draw_issue,open_time,effective_at,observed_at,source,source_payload_hash,status,updated_at)
      VALUES('new_macau_mark_six',356,10,355,?,?,?,?,?,'confirmed',?)`).bind('2026-12-26T13:32:32.000Z', now, now, 'https://macaumarksix.com/api/macaujc2.com', 'performance', now).run();
    const statements: D1PreparedStatement[] = [];
    for (let series = 0; series < 100; series += 1) {
      for (let issue = 347; issue <= 356; issue += 1) {
        const number = (series + issue) % 49 + 1;
        const sourceArticleId = `series-${series}-issue-${issue}`;
        const body = `${issue}期：性能系列${series}\n${issue}期 性能系列${series}：【${number % 10}尾】开 ${issue === 356 ? '??' : String(number).padStart(2, '0')}`;
        statements.push(env.DB.prepare(`INSERT INTO articles(lottery_id,source_id,archive_date,issue_no,source_article_id,title,body_html,body_text,source_url,collected_at,updated_at,content_hash,review_status,is_prediction,is_deleted,source_column_id)
          VALUES('new_macau_mark_six',?,?,?,?,?,?,?,?,?,?,?,'approved',1,0,?)`).bind(sourceId, '2026-12-22', issue, sourceArticleId, `${issue}期：性能系列${series}`, `<p>${body}</p>`, body, `https://performance.test/${sourceArticleId}`, now, now, `hash-${sourceArticleId}`, columnId));
      }
    }
    for (let offset = 0; offset < statements.length; offset += 400) await env.DB.batch(statements.slice(offset, offset + 400));
    for (let issue = 347; issue <= 356; issue++) await commitFixtureArticles(issue, issue - 346);
  }, 30_000);

  afterAll(async () => { vi.unstubAllGlobals(); await platform?.dispose(); });

  it('keeps unchanged and small-change work proportional to affected material', async () => {
    const first = await measure(env, 'initial_1000');
    const unchanged = await measure(env, 'unchanged_1000');
    console.log('organizer precondition', JSON.stringify({ first: { completed: first.completed, error: first.error }, unchanged: { completed: unchanged.completed, error: unchanged.error } }));
    expect(first.completed).toBe(true);
    expect(unchanged.completed).toBe(true);
    const frequencyData = await getArticleOrganizerData(env, new URLSearchParams('tab=frequency'));
    expect(frequencyData.currentFrequency?.status, JSON.stringify({ currentIssue: frequencyData.currentIssue,
      frequencyIssue: frequencyData.frequencyIssue, frequency: frequencyData.currentFrequency?.rejected,
      series: (await env.DB.prepare('SELECT recognition_status,is_ready,real_count,window_span,gameplay,sub_play,reason FROM article_organizer_series LIMIT 3').all()).results,
    })).toBe('ok');
    expect(frequencyData.currentFrequency?.entries.length).toBeGreaterThan(0);
    expect(frequencyData.frequency).toEqual(frequencyData.currentFrequency?.entries);
    for (const row of frequencyData.currentFrequency?.series ?? []) expect(row.evidenceIds.length).toBeGreaterThan(0);
    expect(unchanged.rowsRead).toBeLessThan(first.rowsRead);
    expect(unchanged.rowsWritten).toBeLessThan(first.rowsWritten);

    const one = await env.DB.prepare(`SELECT id FROM articles WHERE source_column_id=? ORDER BY id LIMIT 1`).bind(columnId).first<{ id: number }>();
    await env.DB.prepare('UPDATE articles SET body_text=?,body_html=?,content_hash=?,updated_at=? WHERE id=?')
      .bind('356期：性能系列0\n356期 性能系列0：【9尾】开 ??', '<p>changed</p>', 'changed-performance-hash', nowIso(), Number(one?.id)).run();
    const updated = await measure(env, 'update_1');
    expect(updated.completed).toBe(true);
    expect(updated.rowsRead).toBeLessThan(first.rowsRead);
    expect(updated.rowsWritten).toBeLessThan(first.rowsWritten);

    const addedIds: number[] = [];
    for (let series = 0; series < 10; series += 1) {
      const inserted = await env.DB.prepare(`INSERT INTO articles(lottery_id,source_id,archive_date,issue_no,source_article_id,title,body_html,body_text,source_url,collected_at,updated_at,content_hash,review_status,is_prediction,is_deleted,source_column_id)
        VALUES('new_macau_mark_six',?,?,?,?,?,?,?,?,?,?,?,'approved',1,0,?) RETURNING id`).bind(sourceId, '2026-12-22', 356, `added-${series}`, `356期：性能系列${series}`, '<p>new</p>', `356期：性能系列${series}\n356期 性能系列${series}：【1尾】开 ??`, `https://performance.test/added-${series}`, nowIso(), nowIso(), `added-${series}`, columnId).first<{ id: number }>();
      addedIds.push(Number(inserted?.id));
    }
    await commitFixtureArticles(356, 10);
    const added = await measure(env, 'add_10');
    expect(added.completed).toBe(true);
    expect(added.rowsRead).toBeLessThan(first.rowsRead);
    await env.DB.batch(addedIds.map((id) => env.DB.prepare('UPDATE articles SET is_deleted=1,updated_at=? WHERE id=?').bind(nowIso(), id)));
    const deleted = await measure(env, 'delete_10');
    expect(deleted.completed).toBe(true);
    expect(deleted.rowsRead).toBeLessThan(first.rowsRead);
    const beforeSwitch = await env.DB.prepare('SELECT id,series_key AS seriesKey FROM article_organizer_series ORDER BY id').all<{ id: number; seriesKey: string }>();
    const snapshotsBefore = await env.DB.prepare('SELECT id,record_id,evidence_hash,body_fragment FROM article_organizer_evidence_snapshots ORDER BY id').all();
    await env.DB.prepare(`UPDATE collection_issue_state SET issue_no=357,issue_epoch=issue_epoch+1,latest_draw_issue=356,
      open_time='2026-12-27T13:32:32.000Z',effective_at=?,observed_at=?,updated_at=?,status='confirmed'
      WHERE lottery_id='new_macau_mark_six'`).bind(nowIso(), nowIso(), nowIso()).run();
    const issueSwitch = await measure(env, 'current_issue_switch');
    expect(issueSwitch.completed, issueSwitch.error).toBe(true);
    expect(issueSwitch.rowsRead).toBeLessThan(first.rowsRead);
    expect(issueSwitch.rowsWritten).toBeLessThan(first.rowsWritten);
    const afterSwitch = await env.DB.prepare('SELECT id,series_key AS seriesKey FROM article_organizer_series ORDER BY id').all<{ id: number; seriesKey: string }>();
    const idsBefore = new Map((beforeSwitch.results ?? []).map((row) => [row.seriesKey, Number(row.id)]));
    expect(afterSwitch.results?.length).toBe(beforeSwitch.results?.length);
    for (const row of afterSwitch.results ?? []) {
      expect(idsBefore.get(row.seriesKey)).toBe(Number(row.id));
    }
    const snapshotsAfter = await env.DB.prepare('SELECT id,record_id,evidence_hash,body_fragment FROM article_organizer_evidence_snapshots ORDER BY id').all();
    const bySnapshotId = new Map((snapshotsAfter.results ?? []).map((row) => [row.id, row]));
    for (const row of snapshotsBefore.results ?? []) expect(bySnapshotId.get(row.id)).toEqual(row);
    const duplicateRecords = await env.DB.prepare(`SELECT COUNT(*) AS count FROM (
      SELECT series_id,issue_key FROM article_organizer_records GROUP BY series_id,issue_key HAVING COUNT(*)>1
    )`).first<{ count: number }>();
    expect(Number(duplicateRecords?.count ?? 0)).toBe(0);
    const duplicateSnapshots = await env.DB.prepare(`SELECT COUNT(*) AS count FROM (
      SELECT record_id,evidence_hash FROM article_organizer_evidence_snapshots GROUP BY record_id,evidence_hash HAVING COUNT(*)>1
    )`).first<{ count: number }>();
    expect(Number(duplicateSnapshots?.count ?? 0)).toBe(0);
    // Count actual frequency mutations for a historical edit. Unchanged
    // numbers must not be deleted and reinserted with the changed numbers.
    const frequencySeries = await env.DB.prepare("SELECT id FROM article_organizer_series WHERE series_key LIKE '%性能系列38%' LIMIT 1").first<{ id: number }>();
    expect(frequencySeries).not.toBeNull();
    const readFrequency = async () => (await env.DB.prepare('SELECT number,count,gameplay,sub_play,direction FROM article_organizer_frequency WHERE series_id=?').bind(frequencySeries!.id).all<{ number: number; count: number; gameplay: string; sub_play: string; direction: string }>()).results ?? [];
    const frequencyBefore = new Map((await readFrequency()).map((row) => [row.number, JSON.stringify(row)]));
    await env.DB.prepare('CREATE TABLE fixture_frequency_mutations (number INTEGER)').run();
    for (const [action, row] of [['INSERT','NEW'], ['UPDATE','NEW'], ['DELETE','OLD']]) {
      await env.DB.prepare(`CREATE TRIGGER fixture_frequency_${action} AFTER ${action} ON article_organizer_frequency
        BEGIN INSERT INTO fixture_frequency_mutations(number) VALUES(${row}.number); END`).run();
    }
    await env.DB.batch([100, 355, 356].map((issue) => env.DB.prepare(`INSERT INTO issues(lottery_id,issue_year,issue_no,status,created_at,updated_at)
      VALUES('new_macau_mark_six',2026,?,'pending','fixture','fixture')`).bind(issue)));
    await env.DB.prepare(`INSERT INTO draw_recheck_checkpoints(issue_id,draw_updated_at,corroboration_count,checked_at)
      SELECT id,'fixture',0,'original' FROM issues WHERE lottery_id='new_macau_mark_six'`).run();
    const checkpoints = async () => (await env.DB.prepare(`SELECT d.issue_no AS issueNo,p.checked_at AS checkedAt
      FROM issues d JOIN draw_recheck_checkpoints p ON p.issue_id=d.id WHERE d.lottery_id='new_macau_mark_six' ORDER BY d.issue_no`).all<{ issueNo: number; checkedAt: string }>()).results ?? [];
    await env.DB.prepare(`UPDATE articles SET body_text=replace(body_text,'【2尾】','【3尾】'),content_hash='historical-edit',updated_at=?
      WHERE source_article_id='series-38-issue-355'`).bind(nowIso()).run();
    const historicalEdit = await measure(env, 'historical_update_1');
    expect(historicalEdit.completed).toBe(true);
    const frequencyAfter = new Map((await readFrequency()).map((row) => [row.number, JSON.stringify(row)]));
    const changedNumbers = new Set([...frequencyBefore.keys(), ...frequencyAfter.keys()].filter((number) => frequencyBefore.get(number) !== frequencyAfter.get(number)));
    const mutations = (await env.DB.prepare('SELECT number FROM fixture_frequency_mutations').all<{ number: number }>()).results ?? [];
    // Editing a historical prediction must not alter the current issue cache.
    expect(changedNumbers.size).toBe(0);
    expect(mutations.length).toBe(changedNumbers.size);
    expect(new Set(mutations.map((row) => row.number))).toEqual(changedNumbers);
    const invalidated = await checkpoints();
    expect(invalidated.find((row) => row.issueNo === 100)?.checkedAt).toBe('original');
    expect(invalidated.filter((row) => row.issueNo !== 100).every((row) => row.checkedAt.startsWith('organizer:'))).toBe(true);
    const tailRule = await env.DB.prepare("SELECT id FROM article_organizer_rule_catalog WHERE rule_key='builtin.尾数'").first<{ id: number }>();
    expect(tailRule).not.toBeNull();
    await setOrganizerRuleCatalogEnabled(env, tailRule!.id, false);
    // Saving the rule records an outbox event without touching historical
    // checkpoints. The explicit bounded worker invalidates them as it runs.
    expect(await checkpoints()).toEqual(invalidated);
    const gate = await readOrganizerRuleImpactGate(env.DB);
    expect(gate && gate.completed < gate.latest).toBe(true);
    let pending = true;
    for (let batch = 0; batch < 100 && pending; batch++) {
      const result = await processOrganizerRuleImpactBatch(env);
      expect(result, result.error).toMatchObject({ completed: true });
      pending = result.pending;
    }
    expect(pending).toBe(false);
    const ruleInvalidated = await checkpoints();
    expect(ruleInvalidated.find((row) => row.issueNo === 100)?.checkedAt).toBe('original');
    expect(ruleInvalidated.find((row) => row.issueNo === 355)?.checkedAt).not.toBe(invalidated.find((row) => row.issueNo === 355)?.checkedAt);
    for (const action of ['INSERT','UPDATE','DELETE']) await env.DB.prepare(`DROP TRIGGER fixture_frequency_${action}`).run();
    await env.DB.prepare('DROP TABLE fixture_frequency_mutations').run();
    // A later incremental run must not resurrect an explicitly deleted series.
    const removed = afterSwitch.results?.[0];
    expect(removed).toBeDefined();
    await deleteOrganizerSeries(env, [Number(removed?.id)], 'performance-test');
    const other = await env.DB.prepare('SELECT id FROM articles WHERE source_column_id=? AND is_deleted=0 AND issue_no=355 ORDER BY id DESC LIMIT 1').bind(columnId).first<{ id: number }>();
    expect(other).not.toBeNull();
    await env.DB.prepare("UPDATE articles SET content_hash=content_hash || '-again',updated_at=? WHERE id=?").bind(nowIso(), other!.id).run();
    const afterDelete = await measure(env, 'update_after_tombstone');
    expect(afterDelete.completed).toBe(true);
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM article_organizer_series WHERE series_key=?').bind(removed!.seriesKey).first()).toMatchObject({ count: 0 });
    expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM article_organizer_tombstones WHERE series_key=?').bind(removed!.seriesKey).first()).toMatchObject({ count: 1 });
    const page = await measurePage(env);
    const titlesPage = await measurePage(env, new URLSearchParams('tab=titles'), 'organizer_titles_page');
    const recordsPage = await measurePage(env, new URLSearchParams('tab=records&seriesId=1'), 'organizer_records_page');
    const historyPage = await measurePage(env, new URLSearchParams('tab=history&seriesId=1'), 'organizer_history_page');
    const frequencyPage = await measurePage(env, new URLSearchParams('tab=frequency'), 'organizer_frequency_page');
    expect(page.completed).toBe(true);
    for (const detailPage of [titlesPage, recordsPage, historyPage, frequencyPage]) expect(detailPage.completed).toBe(true);

    const benchmark = [first, unchanged, updated, added, deleted, issueSwitch, historicalEdit, afterDelete, page, titlesPage, recordsPage, historyPage, frequencyPage].map((item) => ({
      operation: item.operation,
      queries: item.queries,
      prepared: item.prepared,
      rowsRead: item.rowsRead,
      rowsWritten: item.rowsWritten,
      elapsedMs: item.elapsedMs,
      completed: item.completed,
      changeSummary: item.changeSummary,
      topSql: item.sqlBreakdown.slice(0, 5).map((entry) => ({
        sql: entry.sql.replace(/\\s+/g, ' ').slice(0, 220),
        calls: entry.calls,
        rowsRead: entry.rowsRead,
        rowsWritten: entry.rowsWritten,
      })),
    }));
    console.log(JSON.stringify({ benchmark, note: 'rowsRead/rowsWritten are local D1 metadata from the isolated test database, not Cloudflare account billing.' }));
  }, 60_000);

  it('quarantines a checkpointed legacy composite without replacing its history', async () => {
    const title = '特码杀肖令 / 特码出肖令 / 五肖中特 / 特必出生肖';
    const now = nowIso();
    await env.DB.prepare(`INSERT INTO articles(lottery_id,source_id,archive_date,issue_no,source_article_id,title,body_html,body_text,source_url,collected_at,updated_at,content_hash,review_status,is_prediction,is_deleted,source_column_id)
      VALUES('new_macau_mark_six',?,'2026-12-22',357,'composite-fixture',?,'',?,'https://performance.test/composite',?,?,?,'approved',1,0,?)`)
      .bind(sourceId, title, `357期：${title}【马；牛鼠龙猪狗】开 ??`, now, now, 'composite-hash', columnId).run();
    await commitFixtureArticles(357, 11);
    expect((await organizeArticles(env, 'manual')).completed).toBe(true);
    // The current parser already quarantines the composite. Recreate the
    // legacy misclassification on that exact persisted key so the next run
    // exercises the structural conflict guard and preserves its history.
    const legacy = await env.DB.prepare(`UPDATE article_organizer_series
      SET gameplay='生肖',sub_play='生肖·一肖',direction='排除',recognition_status='recognized',
        reason=NULL,window_span=10,real_count=10,gap_count=0,is_ready=1
      WHERE raw_title=? AND gameplay='待识别' RETURNING id`).bind(title).first<{ id: number }>();
    expect(legacy).not.toBeNull();
    const record = await env.DB.prepare(`INSERT INTO article_organizer_records(series_id,issue_no,issue_key,issue_year,mark,pick_text,source_label,updated_at)
      VALUES(?,356,'2026-356',2026,'prediction','马；牛鼠龙猪狗',?,?) RETURNING id`).bind(legacy!.id, title, now).first<{ id: number }>();
    const shape = await env.DB.prepare(`INSERT INTO article_organizer_series(source_id,column_id,series_key,raw_title,normalized_title,gameplay,sub_play,direction,recognition_status,updated_at)
      SELECT source_id,column_id,replace(series_key,'|待识别|待核','|大小单双|正选'),raw_title,normalized_title,'大小单双','大小单双','正选','recognized',updated_at
      FROM article_organizer_series WHERE id=? RETURNING id,series_key AS seriesKey`).bind(legacy!.id).first<{ id: number; seriesKey: string }>();
    expect(shape?.seriesKey).toMatch(/\|大小单双\|正选$/u);
    // The version repair is cursor-bounded. Start immediately before this
    // legacy row so this run actually visits the checkpointed series.
    await env.DB.prepare('UPDATE article_organizer_scope SET updated_by=? WHERE id=1')
      .bind(`organizer-v9-ordered-window:cursor:${legacy!.id - 1}`).run();
    const repaired = await organizeArticles(env, 'manual');
    expect(repaired, repaired.error).toMatchObject({ completed: true });
    expect(await env.DB.prepare('SELECT recognition_status AS status,is_ready AS ready FROM article_organizer_series WHERE id=?').bind(legacy!.id).first())
      .toMatchObject({ status: 'conflict', ready: 0 });
    expect(await env.DB.prepare('SELECT id,pick_text AS pick FROM article_organizer_records WHERE id=?').bind(record!.id).first())
      .toMatchObject({ id: record!.id, pick: '马；牛鼠龙猪狗' });
    expect(await env.DB.prepare('SELECT id,series_key AS seriesKey,sub_play AS subPlay FROM article_organizer_series WHERE id=?').bind(shape!.id).first())
      .toMatchObject({ id: shape!.id, seriesKey: shape!.seriesKey, subPlay: '大小单双' });
    expect((await organizeArticles(env, 'manual')).completed).toBe(true);
  }, 60_000);
});
