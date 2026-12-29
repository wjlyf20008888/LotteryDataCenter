import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { articleOrganizerContent } from '../src/admin-view';
import { getArticleOrganizerData, type OrganizerData } from '../src/article-organizer';
import type { Env } from '../src/domain';

function fixture(): OrganizerData {
  const series = [
    { id: 7, sourceName: '澳门中彩网', columnName: '白姐最准', title: '绝杀特一尾', gameplay: '尾数', subPlay: '尾数·一尾', direction: '排除', isReady: 1, windowSpan: 10, realCount: 10, gapCount: 0 },
    { id: 8, sourceName: '来源', columnName: '栏目', title: '正选甲', gameplay: '尾数', subPlay: '尾数·一尾', direction: '正选', isReady: 1, windowSpan: 10, realCount: 10, gapCount: 0 },
    { id: 9, sourceName: '来源', columnName: '栏目', title: '正选乙', gameplay: '尾数', subPlay: '尾数·一尾', direction: '正选', isReady: 1, windowSpan: 10, realCount: 10, gapCount: 0 },
    { id: 10, sourceName: '来源', columnName: '栏目', title: '缺一期', gameplay: '尾数', subPlay: '尾数·一尾', direction: '正选', isReady: 0, windowSpan: 10, realCount: 9, gapCount: 1 },
    { id: 11, sourceName: '来源', columnName: '栏目', title: '旧期', gameplay: '尾数', subPlay: '尾数·一尾', direction: '正选', isReady: 1, windowSpan: 10, realCount: 10, gapCount: 0 },
    { id: 12, sourceName: '来源', columnName: '栏目', title: '无当期预测', gameplay: '尾数', subPlay: '尾数·一尾', direction: '正选', isReady: 1, windowSpan: 10, realCount: 10, gapCount: 0 },
  ];
  const row = (seriesId: number, direction: string, issueNo = 362, number = 1) =>
    ({ seriesId, gameplay: '尾数', subPlay: '尾数·一尾', direction, issueNo, number, count: 1 });
  return {
    currentIssue: 362, frequencyIssue: 362, lastRun: null, series, records: [],
    frequency: [
      row(7, '排除'), row(7, '排除'), row(8, '正选'), row(9, '正选'),
      row(10, '正选'), row(11, '正选', 361, 2), row(12, '正选', 362, 3),
      row(8, '排除', 362, 4), row(8, '正选', 362, 50),
    ],
    currentPredictions: [
      { seriesId: 7, issueNo: 362, pickText: '1尾', numbersJson: '[1,11,21,31,41]' },
      { seriesId: 8, issueNo: 362, pickText: '1尾', numbersJson: '[1,11,21,31,41]' },
      { seriesId: 9, issueNo: 362, pickText: '1尾', numbersJson: '[1,11,21,31,41]' },
      { seriesId: 10, issueNo: 362, pickText: '1尾', numbersJson: '[1]' },
      { seriesId: 11, issueNo: 361, pickText: '2尾', numbersJson: '[2]' },
    ],
    rules: [], automaticEnabled: false,
    scopeStats: { rawMaterials: 1, validTextMaterials: 1, excludedImageMaterials: 0, excludedCommentMaterials: 0,
      recognizedGameplayCount: 1, seriesCount: 6, readySeriesCount: 5, insufficientSeriesCount: 1, pendingRecognitionSeriesCount: 0 },
  };
}

function evidenceLinks(html: string): URL[] {
  return [...html.matchAll(/href="([^"]*tab=records[^"]*)"/g)]
    .map((match) => new URL(match[1].replace(/&amp;/g, '&'), 'https://local.test'))
    .filter((url) => url.searchParams.has('number'));
}

describe('362 organizer frequency UI', () => {
  it('counts distinct complete current series, separates directions, and links each contributor', () => {
    const html = articleOrganizerContent(fixture(), 'csrf', 'frequency');
    expect(html).toContain('号码次数（第362期）');
    expect(html).toContain('01</a>：3');
    expect(html).toContain('01（2个系列）');
    expect(html).toContain('<td>正选</td>');
    expect(html).toContain('<td>排除</td>');
    expect(html).not.toContain('缺一期');
    expect(html).not.toContain('无当期预测');
    expect(html).not.toContain('旧期');
    const links = evidenceLinks(html);
    for (const id of [7, 8, 9]) {
      expect(links.some((url) => url.searchParams.get('issueNo') === '362'
        && url.searchParams.get('number') === '1' && url.searchParams.get('seriesId') === String(id))).toBe(true);
    }
    expect(links.some((url) => ['10', '11', '12'].includes(url.searchParams.get('seriesId') ?? ''))).toBe(false);
    expect(links.some((url) => ['2', '3', '4', '50'].includes(url.searchParams.get('number') ?? ''))).toBe(false);
  });

  it('labels the actual organized issue when the current issue is newer', () => {
    const data = fixture();
    data.currentIssue = 363;
    const html = articleOrganizerContent(data, 'csrf', 'frequency');
    expect(html).toContain('当前有效期为第363期');
    expect(html).toContain('号码次数（第362期）');
    expect(evidenceLinks(html).every((url) => url.searchParams.get('issueNo') === '362')).toBe(true);
  });

  it('does not invent a current issue or a 49-number grid when no issue is materialized', () => {
    const data = { ...fixture(), currentIssue: undefined, frequencyIssue: undefined, frequency: [], currentPredictions: [] };
    const html = articleOrganizerContent(data, 'csrf', 'frequency');
    expect(html).toContain('期号待确认');
    expect(html).not.toContain('号码次数（第362期）');
    expect(html).not.toContain('01–49完整次数表');
    expect(evidenceLinks(html)).toHaveLength(0);
  });

  it('shows all 49 zero counts with an explanation for a confirmed issue without qualified series', () => {
    const data = { ...fixture(), frequencyIssue: undefined, series: [], frequency: [], currentPredictions: [] };
    const html = articleOrganizerContent(data, 'csrf', 'frequency');
    expect(html).toContain('号码次数（第362期）');
    expect(html).toContain('暂无合格系列');
    const cells = [...html.matchAll(/<span class="number-count">(\d{2})：0<\/span>/g)].map((match) => match[1]);
    expect(cells).toEqual(Array.from({ length: 49 }, (_, index) => String(index + 1).padStart(2, '0')));
    expect(evidenceLinks(html)).toHaveLength(0);
  });
});

it('includes the source key in the rule-value form', () => {
  const html = articleOrganizerContent(fixture(), 'csrf', 'rules');
  const form = html.match(/<form[^>]+action="\/admin\/article-organizer\/rule-value"[\s\S]*?<\/form>/)?.[0];
  expect(form).toContain('name="sourceKey"');
  expect(form).toContain('来源自定义规则必填');
});

describe('362 organizer evidence UI', () => {
  it('shows only the requested issue, series and number, with deduplicated safe evidence', () => {
    const data = fixture();
    data.query = {
      q: '', sourceId: '', seriesId: '7', number: '1', issueNo: '362',
    } as NonNullable<OrganizerData['query']> & { issueNo: string };
    const record = {
      seriesId: 7, issueNo: 362, issueKey: '2026-362', sourceName: '来源', columnName: '栏目',
      title: '排除系列', gameplay: '尾数', subPlay: '一尾', direction: '排除',
      numbersJson: '[1,11,21,31,41]', pickText: '1尾', mark: 'prediction', verificationStatus: 'not_applicable',
      evidence: [
        { articleId: 101, evidenceHash: 'same', bodyFragment: '<script>原文</script>', rawArticleDeleted: 0 },
        { articleId: 103, evidenceHash: 'same', bodyFragment: '重复内容', rawArticleDeleted: 0 },
        { articleId: 101, evidenceHash: 'same', bodyFragment: '<script>原文</script>', rawArticleDeleted: 0 },
        { articleId: 102, evidenceHash: 'old', bodyFragment: '保留的证据', rawArticleDeleted: 1 },
      ],
    };
    data.records = [
      record,
      { ...record, issueNo: 361, title: '旧期不能显示' },
      { ...record, seriesId: 8, title: '其他系列不能显示' },
      { ...record, numbersJson: '[2]', title: '其他号码不能显示' },
    ];
    const html = articleOrganizerContent(data, 'csrf', 'records');
    expect(html).toContain('正在查看第362期号码 01');
    expect(html).toContain('尾数 / 一尾 / 排除');
    expect(html).not.toContain('旧期不能显示');
    expect(html).not.toContain('其他系列不能显示');
    expect(html).not.toContain('其他号码不能显示');
    expect(html.match(/href="\/admin\/articles\/101"/g)).toHaveLength(1);
    expect(html).not.toContain('href="/admin/articles/103"');
    expect(html).not.toContain('href="/admin/articles/102"');
    expect(html).toContain('原文已删除');
    expect(html).toContain('&lt;script&gt;原文&lt;/script&gt;');
    expect(html).not.toContain('<script>原文</script>');
  });
});

// Execute the real read path against SQLite with the production organizer
// migrations. The adapter implements the D1 methods used by the page.
function localD1() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    PRAGMA foreign_keys=OFF;
    CREATE TABLE audit_logs(id INTEGER PRIMARY KEY AUTOINCREMENT,action TEXT NOT NULL,actor TEXT NOT NULL,
      target_type TEXT,target_id TEXT,detail_json TEXT,created_at TEXT NOT NULL);
    CREATE TABLE sources(id INTEGER PRIMARY KEY,name TEXT,lottery_id TEXT);
    CREATE TABLE source_columns(id INTEGER PRIMARY KEY,name TEXT);
    CREATE TABLE articles(id INTEGER PRIMARY KEY,source_id INTEGER,source_column_id INTEGER,
      lottery_id TEXT,is_deleted INTEGER DEFAULT 0,collected_at TEXT,updated_at TEXT,content_hash TEXT,issue_no INTEGER,source_article_id TEXT,
      title TEXT,body_text TEXT);
    CREATE TABLE collector_dispatches(dispatch_key TEXT PRIMARY KEY,task_ids_json TEXT);
    CREATE TABLE collection_tasks(id INTEGER PRIMARY KEY,source_id INTEGER,column_id INTEGER,issue_epoch INTEGER,payload_json TEXT);
    CREATE TABLE collector_ingest_ledger(source_id INTEGER,source_article_id TEXT,status TEXT,updated_at TEXT,content_hash TEXT,task_id INTEGER,column_id INTEGER);
    CREATE TABLE collection_comments(id INTEGER PRIMARY KEY,posted_at TEXT);
    CREATE TABLE collection_issue_state(lottery_id TEXT PRIMARY KEY,issue_no INTEGER,status TEXT,issue_epoch INTEGER,open_time TEXT,source TEXT,
      latest_draw_issue INTEGER,observed_at TEXT);
    CREATE TABLE issues(id INTEGER PRIMARY KEY,lottery_id TEXT,issue_no INTEGER,draw_date TEXT,
      draw_time TEXT,numbers_json TEXT,source_id INTEGER,status TEXT,created_at TEXT,updated_at TEXT);
  `);
  for (const file of ['0024_article_organizer.sql', '0025_d1_resource_optimization.sql',
    '0028_article_organizer_history.sql', '0031_draw_results_by_year.sql']) {
    sqlite.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  }
  sqlite.exec(`
    INSERT INTO sources VALUES(1,'来源','new_macau_mark_six');
    INSERT INTO source_columns VALUES(1,'栏目');
    INSERT INTO collection_issue_state VALUES('new_macau_mark_six',362,'confirmed',13,'2026-12-26T13:32:32Z','https://macaumarksix.com/api/macaujc2.com',361,'2026-12-27T12:00:00Z');
    INSERT INTO articles(id,source_id,source_column_id,issue_no,title,body_text,source_article_id,content_hash,collected_at,updated_at)
      VALUES(101,1,1,362,'2026年第362期','<script>甲</script>','a','ha','2026-12-27T10:00:00Z','2026-12-27T10:00:00Z'),
        (102,1,1,362,'2026年第362期','','b','hb','2026-12-27T10:00:00Z','2026-12-27T10:00:00Z'),
        (103,1,1,362,'2026年第362期','正选证据','c','hc','2026-12-27T10:00:00Z','2026-12-27T10:00:00Z');
    INSERT INTO collection_tasks VALUES(1,1,1,13,'{"currentIssue":362}');
    INSERT INTO collector_ingest_ledger VALUES(1,'a','committed','now','ha',1,1),(1,'c','committed','now','hc',1,1);
  `);
  const series = sqlite.prepare(`INSERT INTO article_organizer_series
    (id,source_id,column_id,series_key,raw_title,normalized_title,gameplay,sub_play,direction,
     window_span,real_count,gap_count,is_ready,updated_at)
    VALUES(?,1,1,?,?,?,'尾数','一尾',?,10,?,?,?,'2026-12-20T00:00:00Z')`);
  for (const [id, title, direction, real, gaps, ready] of [
    [7,'排除系列','排除',10,0,1], [8,'正选系列','正选',10,0,1],
    [9,'缺期系列','正选',9,1,0], [10,'旧期系列','正选',10,0,1],
    [11,'非预测系列','正选',10,0,1], [12,'其他号码系列','正选',10,0,1],
  ] as const) series.run(id, String(id), title, title, direction, real, gaps, ready);
  const record = sqlite.prepare(`INSERT INTO article_organizer_records
    (id,series_id,issue_no,issue_key,article_id,mark,numbers_json,pick_text,updated_at,issue_year,issue_epoch)
    VALUES(?,?,?,?,?,?,?,?, '2026-12-20T00:00:00Z',2026,13)`);
  record.run(70,7,362,'2026-362',101,'prediction','[1,11]','1尾');
  record.run(71,7,361,'2026-361',101,'prediction','[1]','旧期');
  record.run(80,8,362,'2026-362',103,'prediction','[1]','1号');
  record.run(90,9,362,'2026-362',103,'prediction','[1]','缺期');
  record.run(100,10,361,'2026-361',103,'prediction','[1]','旧期');
  record.run(110,11,362,'2026-362',103,'observed','[1]','观察');
  record.run(120,12,362,'2026-362',103,'prediction','[2]','2号');
  const snapshot = sqlite.prepare(`INSERT INTO article_organizer_evidence_snapshots
    (record_id,source_id,column_id,issue_key,issue_no,article_id,raw_title,body_fragment,direction,
     pick_text,numbers_json,evidence_hash,raw_article_deleted,issue_year,issue_epoch,captured_at)
    VALUES(?,1,1,?,?,?,?,?,?,?,?,?,?,2026,13,'2026-12-20T00:00:00Z')`);
  snapshot.run(70,'2026-362',362,101,'原文甲','<script>甲</script>','排除','1尾','[1,11]','hash-a',0);
  snapshot.run(70,'2026-362',362,102,'原文乙','已删除乙','排除','1尾','[1,11]','hash-b',1);
  snapshot.run(71,'2026-361',361,101,'旧期','旧证据','排除','旧期','[1]','hash-old',0);
  snapshot.run(80,'2026-362',362,103,'正选原文','正选证据','正选','1号','[1]','hash-c',0);
  // Only series 7 and 8 have a proven ten-issue window. Each historical
  // article is tied to its own committed task and annual issue identity.
  for (let issue = 353; issue <= 361; issue++) {
    const epoch = issue - 349;
    const articleId = 1000 + issue;
    const taskId = 1000 + issue;
    const articleKey = `history-${issue}`;
    const hash = `hash-${issue}`;
    const date = `2026-12-${String(issue - 336).padStart(2, '0')}`;
    sqlite.prepare(`INSERT INTO articles(id,source_id,source_column_id,issue_no,title,body_text,source_article_id,content_hash,collected_at,updated_at)
      VALUES(?,1,1,?,?,?, ?,?,?,?)`).run(articleId,issue,`2026年第${issue}期`,'历史预测',articleKey,hash,`${date}T10:00:00Z`,`${date}T10:00:00Z`);
    sqlite.prepare('INSERT INTO collection_tasks VALUES(?,1,1,?,?)').run(taskId,epoch,JSON.stringify({ currentIssue: issue }));
    sqlite.prepare("INSERT INTO collector_ingest_ledger VALUES(1,?,'committed',?,?,?,1)").run(articleKey,`${date}T10:00:00Z`,hash,taskId);
    if (issue === 361) {
      sqlite.prepare('UPDATE article_organizer_records SET article_id=?,issue_epoch=? WHERE id=71').run(articleId,epoch);
    } else {
      sqlite.prepare(`INSERT INTO article_organizer_records
        (id,series_id,issue_no,issue_key,article_id,mark,numbers_json,pick_text,updated_at,issue_year,issue_epoch)
        VALUES(?,?,?,?,?,'observed','[1]','历史预测',?,2026,?)`)
        .run(20000 + issue,7,issue,`2026-${issue}`,articleId,`${date}T10:00:00Z`,epoch);
    }
    sqlite.prepare(`INSERT INTO article_organizer_records
      (id,series_id,issue_no,issue_key,article_id,mark,numbers_json,pick_text,updated_at,issue_year,issue_epoch)
      VALUES(?,?,?,?,?,'observed','[1]','历史预测',?,2026,?)`)
      .run(30000 + issue,8,issue,`2026-${issue}`,articleId,`${date}T10:00:00Z`,epoch);
    sqlite.prepare(`INSERT INTO issues(lottery_id,issue_no,issue_year,draw_date,draw_time,numbers_json,source_ref,source_verified,status,created_at,updated_at)
      VALUES('new_macau_mark_six',?,2026,?,?, '[1,2,3,4,5,6,7]','https://macaumarksix.com/api/macaujc2.com',1,'confirmed',?,?)`)
      .run(issue,date,`${date}T13:32:32Z`,`${date}T14:00:00Z`,`${date}T14:00:00Z`);
  }
  // Raw deletion must leave the snapshot readable, with no live article link.
  sqlite.exec('PRAGMA foreign_keys=ON; DELETE FROM articles WHERE id=102');
  const queries: string[] = [];
  function execute(sql: string, params: SQLInputValue[]) {
    queries.push(sql);
    const results = sqlite.prepare(sql).all(...params);
    return { success: true, results, meta: { changes: 0 } };
  }
  class Statement {
    constructor(readonly sql: string, readonly params: SQLInputValue[] = []) {}
    bind(...params: SQLInputValue[]) { return new Statement(this.sql, params); }
    async all() { return execute(this.sql, this.params); }
    async first(column?: string) {
      const row = execute(this.sql, this.params).results[0];
      return row ? column ? row[column] : row : null;
    }
  }
  const DB = { prepare: (sql: string) => new Statement(sql) } as unknown as Env['DB'];
  return { sqlite, DB, queries };
}

it('follows actual frequency links through local D1 to complete current records and durable snapshots', async () => {
  const { sqlite, DB, queries } = localD1();
  // Resolve from the local confirmed state without making an external request.
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 503 })));
  try {
    const frequency = await getArticleOrganizerData({ DB }, new URLSearchParams('tab=frequency'));
    const links = evidenceLinks(articleOrganizerContent(frequency, 'csrf', 'frequency'));
    const link = links.find((url) => url.searchParams.get('number') === '1'
      && url.searchParams.get('seriesId') === '7');
    expect(link).toBeDefined();
    const one = await getArticleOrganizerData({ DB }, link!.searchParams);
    expect(one.records.map((r) => Number(r.id))).toEqual([70]);
    expect(one.records[0].evidence).toBeUndefined();
    const recordHtml = articleOrganizerContent(one, 'csrf', 'records');
    expect(recordHtml).toContain('tab=evidence&amp;recordId=70');
    const evidence = await getArticleOrganizerData({ DB }, new URLSearchParams('tab=evidence&recordId=70'));
    expect(evidence.evidence).toHaveLength(2);
    const details = await Promise.all(evidence.evidence!.map(row => getArticleOrganizerData({ DB },
      new URLSearchParams('tab=evidence&recordId=70&snapshotId=' + row.id))));
    const html = articleOrganizerContent(evidence, 'csrf', 'evidence')
      + details.map(detail => articleOrganizerContent(detail, 'csrf', 'evidence')).join('');
    expect(html).toContain('href="/admin/articles/101"');
    expect(html).not.toContain('href="/admin/articles/102"');
    expect(html).toContain('原文已删除');
    expect(html).toContain('已删除乙');
    expect(html).toContain('&lt;script&gt;甲&lt;/script&gt;');
    expect(html).not.toContain('<script>甲</script>');
    const all = await getArticleOrganizerData({ DB }, new URLSearchParams(
      'tab=records&number=1&issueNo=362&currentIssue=362&completeness=complete'));
    expect(all.records.map((r) => Number(r.id)).sort((a, b) => a - b)).toEqual([70, 80]);
    expect(all.records.every((r) => Number(r.issueNo) === 362 && r.mark === 'prediction')).toBe(true);
    expect(queries.some((sql) => sql.includes('e.body_fragment AS bodyFragment'))).toBe(true);
  } finally {
    vi.unstubAllGlobals();
    sqlite.close();
  }
});

it('renders zero counts for a confirmed issue when local D1 has no qualified series', async () => {
  const { sqlite, DB } = localD1();
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 503 })));
  try {
    // Stored readiness can be stale; remove the current predictions themselves.
    sqlite.exec("UPDATE article_organizer_records SET mark='missing' WHERE issue_no=362");
    const data = await getArticleOrganizerData({ DB }, new URLSearchParams('tab=frequency'));
    expect(data.currentIssue).toBe(362);
    expect(data.frequency).toHaveLength(0);
    const html = articleOrganizerContent(data, 'csrf', 'frequency');
    expect(html).toContain('暂无合格系列');
    expect([...html.matchAll(/class="number-count">\d{2}：0<\/span>/g)]).toHaveLength(49);
  } finally {
    vi.unstubAllGlobals();
    sqlite.close();
  }
});

it.each(['soft', 'hard'] as const)('does not link a %s-deleted original before the next organizer run', async (deletion) => {
  const { sqlite, DB } = localD1();
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 503 })));
  try {
    sqlite.exec(deletion === 'soft' ? 'UPDATE articles SET is_deleted=1 WHERE id=101' : 'DELETE FROM articles WHERE id=101');
    const data = await getArticleOrganizerData({ DB }, new URLSearchParams(
      'tab=records&number=1&issueNo=362&currentIssue=362&completeness=complete&seriesId=7'));
    expect(articleOrganizerContent(data, 'csrf', 'records')).toContain('查看历史证据');
    const evidence = await getArticleOrganizerData({ DB }, new URLSearchParams('tab=evidence&recordId=70'));
    const snapshot = evidence.evidence!.find(row => Number(row.articleId) === 101)!;
    const detail = await getArticleOrganizerData({ DB }, new URLSearchParams('tab=evidence&recordId=70&snapshotId=' + snapshot.id));
    const html = articleOrganizerContent(detail, 'csrf', 'evidence');
    expect(html).not.toContain('href="/admin/articles/101"');
    expect(html).toContain('原文已删除');
    expect(html).toContain('&lt;script&gt;甲&lt;/script&gt;');
  } finally {
    vi.unstubAllGlobals();
    sqlite.close();
  }
});
