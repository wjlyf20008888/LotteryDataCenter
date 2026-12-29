import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { getPlatformProxy, unstable_splitSqlQuery, type PlatformProxy } from 'wrangler';
import { nowIso, type Env } from '../src/domain';
import { organizeArticleRecords, organizeArticles, processOrganizerRuleImpactBatch, sourceArticleIssueYear, type OrganizerArticle } from '../src/article-organizer';
import type { RuleCatalogEntry } from '../src/article-organizer-rule-library';
import { mutateOrganizerRuleWithImpact } from '../src/organizer-rule-impact';

async function runManual(env: Env) {
  const result = await organizeArticles(env, 'manual');
  if (!result.completed) throw new Error(result.error ?? 'organizer failed');
  return result;
}

function article(bodyText: string, extra: Partial<OrganizerArticle> = {}): OrganizerArticle {
  return { id: 1, sourceId: 1, sourceKey: 'source-a', columnId: 2, columnName: '栏目',
    issueNo: 1, title: '五行资料', bodyText, contentHash: 'fixture', ...extra };
}

function elements(): RuleCatalogEntry[] {
  return [2026, 2027].flatMap((year) => Array.from({ length: 49 }, (_, i) => ({
    ruleKey: 'element', categoryKey: '五行', name: i === year - 2026 ? '金' : '木',
    kind: 'annual' as const, verificationStatus: 'verified' as const, isEnabled: true,
    version: 'fixture', sourceReference: 'fixture', notes: '', effectiveYear: year, number: i + 1,
  })));
}

describe('source annual identity and scoped organization', () => {
  it('requires a year attached to the exact source issue and rejects conflicting headers', () => {
    expect(sourceArticleIssueYear('2027年第1期', '2026年第52期', 1)).toBe(2027);
    expect(sourceArticleIssueYear('资料', '2026年第1期\n2027年第1期', 1)).toBeUndefined();
    expect(sourceArticleIssueYear('2027年资料', '1期 五行', 1)).toBeUndefined();
    const [series] = organizeArticleRecords([article('1期 五行：【金】开 ??\n52期 五行：【金】开 ??', { issueYear: 2027 })], 1, [], new Map(), new Map(), [], { entries: elements() });
    expect(series.records[0]).toMatchObject({ issueKey: '2027-1', numbers: [2] });
    expect(series.records.some((r) => r.issueYear === 2026)).toBe(false);
  });

  it('uses the rule year of each explicit historical block, including across rollover', () => {
    const [series] = organizeArticleRecords([article('2027年第1期 五行：【金】开 ??\n2026年第52期 五行：【金】开 ??', { issueYear: 2027 })],
      1, [], new Map(), new Map(), [], { entries: elements() });
    expect(series.records.map((r) => [r.issueKey, r.numbers])).toEqual([['2027-1', [2]], ['2026-52', [1]]]);
    const [unknown] = organizeArticleRecords([article('1期 五行：【金】开 ??')], 1, [], new Map(), new Map(), [], { entries: elements() });
    expect(unknown.records[0].numbers).toEqual([]);
    expect(unknown.recognitionStatus).toBe('pending_review');
  });

  it('does not use another source or issue for a scoped rule', () => {
    const entries = Array.from({ length: 49 }, (_, i): RuleCatalogEntry => ({
      ruleKey: 'element', categoryKey: '五行', name: i < 9 ? '金' : '木',
      kind: 'source_custom', verificationStatus: 'verified', isEnabled: true, version: 'fixture',
      sourceReference: 'fixture', notes: '', effectiveYear: 2027, number: i + 1,
      sourceKey: 'source-a', effectiveIssueFrom: 1, effectiveIssueTo: 3,
    }));
    const input = article('2027年第1期 五行：【金】开 ??', { issueYear: 2027, title: '五行资料' });
    const run = (a: OrganizerArticle) => organizeArticleRecords([a], 1, [], new Map(), new Map(), [], { entries })[0];
    expect(run(input).records[0].numbers).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(run({ ...input, sourceKey: 'source-b' }).records[0].numbers).toEqual([]);
    const late = organizeArticleRecords([{ ...input, issueNo: 4, issueYear: 2027, bodyText: '2027年第4期 五行：【金】开 ??' }],
      4, [], new Map(), new Map(), [], { entries })[0];
    expect(late.records[0].numbers).toEqual([]);
  });

  it('never matches an unscoped draw by number or treats conflicting current identities as current', () => {
    const draw = { regularNumbers: [7, 17, 27, 37, 47, 1], specialNumber: 9,
      allNumbers: [7, 17, 27, 37, 47, 1, 9], positioned: true, drawDate: '2026-12-21' };
    const a = article('1期 尾数：【3尾】开 ??\n52期 尾数：【7尾】开 07 准', {
      title: '尾数资料', collectedAt: '2026-12-20T00:00:00Z', updatedAt: '2026-12-20T00:00:00Z',
    });
    const [result] = organizeArticleRecords([a], 1, [], new Map([[52, draw]]));
    expect(result.records.every((r) => r.verificationStatus !== 'verified_hit')).toBe(true);
    const [ambiguous] = organizeArticleRecords([
      article('2026年第1期 尾数：【3尾】开 ??', { issueYear: 2026, title: '尾数资料' }),
      article('2027年第1期 尾数：【4尾】开 ??', { id: 2, issueYear: 2027, title: '尾数资料' }),
    ], 1);
    expect(ambiguous.ready).toBe(false);
    expect(ambiguous.reason).toContain('身份冲突');
    expect(ambiguous.records.some((r) => r.mark === 'prediction')).toBe(false);
  });
});

describe('local incremental contract checkpoint', () => {
  let platform: PlatformProxy<Env> | undefined;
  let env: Env;
  let sourceId: number;
  let columnId: number;
  beforeAll(async () => {
    platform = await getPlatformProxy<Env>({ configPath: fileURLToPath(new URL('../wrangler.admin-local.toml', import.meta.url)), persist: false, remoteBindings: false });
    env = { ...platform.env, CURRENT_ISSUE_API_URL: 'http://127.0.0.1:1/unavailable' };
    const directory = new URL('../migrations/', import.meta.url);
    for (const file of (await readdir(directory)).filter((f) => f.endsWith('.sql')).sort()) {
      await env.DB.batch(unstable_splitSqlQuery(await readFile(new URL(file, directory), 'utf8')).map((sql) => env.DB.prepare(sql)));
    }
    const now = nowIso();
    sourceId = Number((await env.DB.prepare("INSERT INTO sources(source_key,name,base_url,lottery_id,license_status,access_status,is_enabled,created_at,updated_at) VALUES('annual-test','测试','https://example.test','new_macau_mark_six','approved','allowed',1,?,?) RETURNING id").bind(now, now).first<{ id: number }>())?.id);
    columnId = Number((await env.DB.prepare("INSERT INTO source_columns(source_id,column_key,name,list_url,rules_json,schedule_json,is_enabled,created_at,updated_at) VALUES(?,'annual','测试','https://example.test','{}','{}',1,?,?) RETURNING id").bind(sourceId, now, now).first<{ id: number }>())?.id);
    await env.DB.prepare("INSERT INTO collection_issue_state(lottery_id,issue_no,issue_epoch,latest_draw_issue,open_time,effective_at,observed_at,source,source_payload_hash,status,updated_at) VALUES('new_macau_mark_six',1,2,52,?,?,?,'test','hash','confirmed',?)").bind(now, now, now, now).run();
    await env.DB.prepare("INSERT INTO archives(archive_date,lottery_id,updated_at) VALUES('2026-12-31','new_macau_mark_six',?)").bind(now).run();
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline fixture')));
  }, 30_000);
  afterAll(async () => { vi.unstubAllGlobals(); await platform?.dispose(); });

  it('advances a bounded version cursor atomically without rebuilding unaffected series', async () => {
    const now = nowIso();
    const inserts = Array.from({ length: 34 }, (_, i) => env.DB.prepare(`INSERT INTO articles(lottery_id,source_id,source_column_id,archive_date,issue_no,source_article_id,title,body_html,body_text,source_url,collected_at,updated_at,content_hash,review_status,is_prediction,is_deleted)
      VALUES('new_macau_mark_six',?,?,'2026-12-31',1,?,?, '',?, 'https://example.test',?,?,?,'approved',1,0)`)
      .bind(sourceId, columnId, 'article-' + i, '系列' + i + '尾数', '1期 系列：【3尾】开 ??', now, now, 'hash-' + i));
    await env.DB.batch(inserts);
    expect((await organizeArticles(env, 'reprocess')).completed).toBe(true);
    await env.DB.prepare("UPDATE article_organizer_records SET issue_key='2026-1',issue_year=2026 WHERE issue_no=1").run();
    await env.DB.prepare("UPDATE article_organizer_scope SET updated_by='organizer-v6' WHERE id=1").run();
    await env.DB.prepare("CREATE TRIGGER fail_scope_cursor BEFORE UPDATE ON article_organizer_scope BEGIN SELECT RAISE(ABORT,'injected'); END").run();
    expect((await organizeArticles(env, 'manual')).completed).toBe(false);
    expect((await env.DB.prepare('SELECT updated_by AS v FROM article_organizer_scope WHERE id=1').first<{ v: string }>())?.v).toBe('organizer-v6');
    await env.DB.prepare('DROP TRIGGER fail_scope_cursor').run();
    expect(await runManual(env)).toMatchObject({ completed: true });
    expect((await env.DB.prepare('SELECT updated_by AS v FROM article_organizer_scope WHERE id=1').first<{ v: string }>())?.v)
      .toMatch(/^organizer-v9-ordered-window:cursor:\d+$/u);
    expect(await runManual(env)).toMatchObject({ completed: true });
    expect((await env.DB.prepare('SELECT updated_by AS v FROM article_organizer_scope WHERE id=1').first<{ v: string }>())?.v).toBe('organizer-v9-ordered-window');
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM article_organizer_records WHERE issue_key='2026-1'").first<{ n: number }>())?.n).toBe(34);
    const before = await env.DB.prepare('SELECT updated_at AS t FROM article_organizer_series ORDER BY id LIMIT 1').first<{ t: string }>();
    expect(await runManual(env)).toMatchObject({ completed: true });
    const after = await env.DB.prepare('SELECT updated_at AS t FROM article_organizer_series ORDER BY id LIMIT 1').first<{ t: string }>();
    expect(after?.t).toBe(before?.t);
  }, 30_000);

  it('repairs only mismatched current frequencies after the ordered-window cursor completes', async () => {
    const now = nowIso();
    const article = await env.DB.prepare(`INSERT INTO articles(lottery_id,source_id,source_column_id,archive_date,issue_no,source_article_id,title,body_html,body_text,source_url,collected_at,updated_at,content_hash,review_status,is_prediction,is_deleted)
      VALUES('new_macau_mark_six',?,?,'2026-12-31',1,'frequency-repair','频次修复尾数','','1期 频次修复尾数：【3尾】开 ??','https://example.test/frequency',?,?,'frequency-hash','approved',1,0) RETURNING id`)
      .bind(sourceId,columnId,now,now).first<{ id: number }>();
    await runManual(env);
    const target = await env.DB.prepare('SELECT id FROM article_organizer_series WHERE current_article_id=?')
      .bind(article!.id).first<{ id: number }>();
    expect(target).not.toBeNull();
    const untouched = await env.DB.prepare('SELECT id,updated_at AS updatedAt FROM article_organizer_series WHERE id<>? ORDER BY id LIMIT 1')
      .bind(target!.id).first<{ id: number; updatedAt: string }>();
    await env.DB.prepare('UPDATE article_organizer_frequency SET count=2 WHERE series_id=?').bind(target!.id).run();
    await env.DB.prepare("UPDATE article_organizer_series SET frequency_json=json_set(frequency_json,'$[0].count',2) WHERE id=?")
      .bind(target!.id).run();
    await env.DB.prepare("UPDATE article_organizer_scope SET updated_by='organizer-v9-ordered-window' WHERE id=1").run();
    await runManual(env);
    expect((await env.DB.prepare('SELECT updated_by AS v FROM article_organizer_scope WHERE id=1').first<{ v: string }>())?.v)
      .toBe('organizer-v9-ordered-window:current-frequency');
    const counts = await env.DB.prepare('SELECT count FROM article_organizer_frequency WHERE series_id=?').bind(target!.id).all<{ count: number }>();
    expect(counts.results?.length).toBeGreaterThan(0);
    expect(counts.results?.every((row) => row.count === 1)).toBe(true);
    const same = await env.DB.prepare('SELECT updated_at AS updatedAt FROM article_organizer_series WHERE id=?')
      .bind(untouched!.id).first<{ updatedAt: string }>();
    expect(same?.updatedAt).toBe(untouched!.updatedAt);
  }, 30_000);

  it('recomputes only affected series when a rule value changes without raw changes', async () => {
    const now = nowIso();
    const catalog = await env.DB.prepare("SELECT id FROM article_organizer_rule_catalog WHERE category_key='五行'").first<{ id: number }>();
    await env.DB.prepare("UPDATE article_organizer_rule_catalog SET verification_status='verified',is_enabled=1,source_reference='fixture',updated_at=? WHERE id=?")
      .bind(now, catalog!.id).run();
    await env.DB.batch(Array.from({ length: 49 }, (_, i) => env.DB.prepare(`INSERT INTO article_organizer_rule_values
      (rule_id,effective_year,number,value,verification_status,source_reference,created_at,updated_at)
      VALUES(?,2027,?,?,'verified','fixture',?,?)`).bind(catalog!.id, i + 1, i === 0 ? '金' : '木', now, now)));
    const inserted = await env.DB.prepare(`INSERT INTO articles(lottery_id,source_id,source_column_id,archive_date,issue_no,source_article_id,title,body_html,body_text,source_url,collected_at,updated_at,content_hash,review_status,is_prediction,is_deleted)
      VALUES('new_macau_mark_six',?,?,'2026-12-31',1,'element','五行资料','','2027年第1期 五行：【金】开 ??','https://example.test/element',?,?, 'element-hash','approved',1,0) RETURNING id`)
      .bind(sourceId, columnId, now, now).first<{ id: number }>();
    expect(await runManual(env)).toMatchObject({ completed: true });
    const readNumbers = () => env.DB.prepare("SELECT numbers_json AS n FROM article_organizer_records WHERE article_id=? AND issue_key='2027-1'").bind(inserted!.id).first<{ n: string }>();
    expect((await readNumbers())?.n).toBe('[1]');
    const untouched = await env.DB.prepare("SELECT id,updated_at AS t FROM article_organizer_series WHERE gameplay='尾数' ORDER BY id LIMIT 1").first<{ id: number; t: string }>();
    await mutateOrganizerRuleWithImpact(env.DB, env.DB.prepare("UPDATE article_organizer_rule_values SET value=CASE number WHEN 1 THEN '木' ELSE '金' END,updated_at='2099-01-01T00:00:00.000Z' WHERE rule_id=? AND number IN (1,2)")
      .bind(catalog!.id), { operation: 'update', before: { kind: 'catalog_id', id: catalog!.id },
      after: { kind: 'catalog_id', id: catalog!.id } }, 'fixture');
    expect(await runManual(env)).toMatchObject({ completed: true });
    let pending = true;
    for (let i = 0; i < 100 && pending; i++) {
      const batch = await processOrganizerRuleImpactBatch(env);
      expect(batch, batch.error).toMatchObject({ completed: true });
      pending = batch.pending;
    }
    expect(pending).toBe(false);
    expect((await readNumbers())?.n).toBe('[2]');
    const same = await env.DB.prepare("SELECT updated_at AS t FROM article_organizer_series WHERE id=?").bind(untouched!.id).first<{ t: string }>();
    expect(same?.t).toBe(untouched?.t);
    expect((await env.DB.prepare("SELECT updated_at AS t FROM articles WHERE id=?").bind(inserted!.id).first<{ t: string }>())?.t).toBe(now);
  }, 30_000);

  it('accepts a current annual source only when its committed task matches the control epoch', async () => {
    const now = nowIso();
    const inserted = await env.DB.prepare(`INSERT INTO articles(lottery_id,source_id,source_column_id,archive_date,issue_no,source_article_id,title,body_html,body_text,source_url,collected_at,updated_at,content_hash,review_status,is_prediction,is_deleted)
      VALUES('new_macau_mark_six',?,?,'2026-12-31',1,'bound','2027年第1期绑定尾数','','2027年第1期 尾数：【3尾】开 ??','https://example.test/bound',?,?,'bound-hash','approved',1,0) RETURNING id`)
      .bind(sourceId, columnId, now, now).first<{ id: number }>();
    const task = await env.DB.prepare(`INSERT INTO collection_tasks(task_key,task_type,source_id,column_id,status,progress,payload_json,issue_epoch,created_at,updated_at)
      VALUES('bound-task','collect',?,?,'completed','completed','{"currentIssue":1}',2,?,?) RETURNING id`)
      .bind(sourceId, columnId, now, now).first<{ id: number }>();
    await env.DB.prepare(`INSERT INTO collector_ingest_ledger(ingest_idempotency_key,task_id,source_id,column_id,source_article_id,content_hash,status,created_at,updated_at)
      VALUES('bound-ledger',?,?,?,'bound','bound-hash','committed',?,?)`).bind(task!.id, sourceId, columnId, now, now).run();
    expect((await organizeArticles(env, 'manual')).completed).toBe(true);
    const record = await env.DB.prepare("SELECT issue_key AS k,mark FROM article_organizer_records WHERE article_id=?").bind(inserted!.id).first<{ k: string; mark: string }>();
    expect(record).toMatchObject({ k: '2027-1', mark: 'prediction' });
  }, 30_000);
});
