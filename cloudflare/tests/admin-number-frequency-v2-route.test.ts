import { beforeEach, describe, expect, it, vi } from 'vitest';
import { handleAdminPage } from '../src/admin';
import type { Env } from '../src/domain';

const routeMocks = vi.hoisted(() => ({
  session: { adminId: 1, username: 'admin', expiresAt: 9999999999, tokenHash: 'a'.repeat(64) } as object | null,
  verify: vi.fn(async (_env: unknown, _origin: string, _hash: string, token: string) => token === 'valid'),
  readData: vi.fn(),
  readYear: vi.fn(),
  readCatalog: vi.fn(),
  readCatchUp: vi.fn(),
  readVerification: vi.fn(),
  readNumberModel: vi.fn(),
  readSnapshot: vi.fn(),
  archiveRows: vi.fn(),
  calculate: vi.fn(),
  createPersistence: vi.fn(),
  persistResult: vi.fn(),
  createTracker: vi.fn(),
  recordUsage: vi.fn(async () => undefined),
}));

vi.mock('../src/admin-auth', async original => ({
  ...await original<typeof import('../src/admin-auth')>(),
  getAdminSession: vi.fn(async () => routeMocks.session),
}));
vi.mock('../src/admin-csrf', async original => ({
  ...await original<typeof import('../src/admin-csrf')>(),
  verifySessionCsrf: routeMocks.verify,
  sessionCsrfToken: vi.fn(async () => 'valid'),
}));
vi.mock('../src/article-organizer', async original => ({
  ...await original<typeof import('../src/article-organizer')>(),
  getArticleOrganizerData: routeMocks.readData,
  readOrganizerRuleYearControl: routeMocks.readYear,
  readOrganizerRuleCatalog: routeMocks.readCatalog,
  readOrganizerCatchUpTarget: routeMocks.readCatchUp,
  readOrganizerVerificationContext: routeMocks.readVerification,
}));
vi.mock('../src/article-organizer-number-frequency', async original => ({
  ...await original<typeof import('../src/article-organizer-number-frequency')>(),
  readNumberFrequencyReadModel: routeMocks.readNumberModel,
  readNumberFrequencyArchiveRows: routeMocks.archiveRows,
  calculateNumberFrequency: routeMocks.calculate,
  createD1NumberFrequencyPersistence: routeMocks.createPersistence,
  persistNumberFrequencyResult: routeMocks.persistResult,
}));
vi.mock('../src/number-frequency-snapshots', async original => ({
  ...await original<typeof import('../src/number-frequency-snapshots')>(),
  readNumberSnapshotHistory: routeMocks.readSnapshot,
}));
vi.mock('../src/resource-monitor', async original => ({
  ...await original<typeof import('../src/resource-monitor')>(),
  createD1UsageTracker: routeMocks.createTracker,
  recordResourceUsage: routeMocks.recordUsage,
}));

const origin = 'https://admin.test';
const env = {
  ADMIN_ALLOWED_ORIGINS: origin,
  DB: { prepare: vi.fn(() => ({ all: vi.fn(async () => ({ results: [] })) })) },
} as unknown as Env;
const baseData = {
  currentIssue: 365, lastRun: null, series: [], records: [], frequency: [], rules: [], currentPredictions: [],
  automaticEnabled: false,
  scopeStats: { rawMaterials: 0, validTextMaterials: 0, excludedImageMaterials: 0, excludedCommentMaterials: 0,
    recognizedGameplayCount: 0, seriesCount: 0, readySeriesCount: 0, insufficientSeriesCount: 0, pendingRecognitionSeriesCount: 0 },
};

function pageRequest(url: URL, method: 'GET' | 'POST', fields?: Record<string, string>): Request {
  return new Request(url, {
    method,
    headers: { origin, ...(method === 'POST' ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) },
    ...(method === 'POST' ? { body: new URLSearchParams(fields) } : {}),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  routeMocks.session = { adminId: 1, username: 'admin', expiresAt: 9999999999, tokenHash: 'a'.repeat(64) };
  routeMocks.readData.mockResolvedValue(baseData);
  routeMocks.readSnapshot.mockResolvedValue({items:[],page:1,hasNext:false,selectionMissing:false});
  routeMocks.readYear.mockResolvedValue({ currentYear: 2026 });
  routeMocks.readCatalog.mockResolvedValue({ numberAttributes: [], provenance: {} });
  routeMocks.readCatchUp.mockResolvedValue(undefined);
  routeMocks.readVerification.mockResolvedValue({ activeYear: 2026, rules: [], numberAttributes: [] });
  routeMocks.readNumberModel.mockResolvedValue({ available: true, status: 'empty', cacheState: 'not_run', periods: [], scopes: {}, archiveArticleCount: 0, participatingArticleCount: 0, skippedArticleCount: 0, skippedByReason: {}, skippedArticles: [] });
  routeMocks.archiveRows.mockImplementation(async (_db: unknown, period: { archiveDate: string; issueNo: number }) => ({ period, rows: [{ id: 1 }] }));
  routeMocks.calculate.mockReturnValue({
    period: { archiveDate: '2026-12-30', issueNo: 364 }, archiveArticleCount: 0, participatingArticleCount: 0,
    positiveArticleCount: 0, exclusionArticleCount: 0, skippedArticleCount: 0, skippedByReason: {}, skippedArticles: [],
    scopes: {
      front_six: { scope: 'front_six', participatingArticleCount: 0, positiveArticleCount: 0, exclusionArticleCount: 0, rankings: [] },
      seventh: { scope: 'seventh', participatingArticleCount: 0, positiveArticleCount: 0, exclusionArticleCount: 0, rankings: [] },
      all_7: { scope: 'all_7', participatingArticleCount: 0, positiveArticleCount: 0, exclusionArticleCount: 0, rankings: [] },
    },
  });
  routeMocks.createPersistence.mockReturnValue({ save: vi.fn(), read: vi.fn() });
  routeMocks.createTracker.mockReturnValue({ db: {}, results: [], calls: 0, querySamples: [] });
});

describe('numberFrequencyV2 admin GET/POST contract', () => {
  it('exports exact cached period as a protected native workbook without recalculation or writes', async () => {
    const url = new URL('/admin/article-organizer/number-frequency-v2/export?archiveDate=2026-12-27&issueNo=361&frequencyScope=seventh', origin);
    const rows = Array.from({length:49},(_,i)=>({number:i+1, directPositiveCount:i===1?5:0, exclusionConversionCount:0,totalCount:i===1?5:0,directPositiveEvidence:[],exclusionConversionEvidence:[]}));
    const scopes = Object.fromEntries(['front_six','seventh','all_7'].map(scope=>[scope,{scope,participatingArticleCount:1,positiveArticleCount:1,exclusionArticleCount:0,rankings:rows}]));
    routeMocks.readNumberModel.mockResolvedValueOnce({ status:'ready', cacheState:'ready', period:{archiveDate:'2026-12-27',issueNo:361}, scopes, periods:[],archiveArticleCount:285,participatingArticleCount:3,skippedArticleCount:0,skippedArticles:[] });
    const response = await handleAdminPage(pageRequest(url,'GET'),env,url);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    expect(response.headers.get('content-disposition')).toContain('number-frequency-2026-12-27-361.xlsx');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(new Uint8Array(await response.arrayBuffer()).slice(0,4)).toEqual(new Uint8Array([80,75,3,4]));
    expect(routeMocks.readNumberModel).toHaveBeenCalledWith(env.DB, {archiveDate:'2026-12-27',issueNo:361});
    expect(routeMocks.calculate).not.toHaveBeenCalled();
    expect(routeMocks.createPersistence).not.toHaveBeenCalled();
    expect(routeMocks.archiveRows).not.toHaveBeenCalled();
    const missing = await handleAdminPage(pageRequest(url,'GET'),env,url);
    expect(missing.status).toBe(409);
    const invalid = new URL('/admin/article-organizer/number-frequency-v2/export?archiveDate=2026-02-30&issueNo=361&frequencyScope=seventh',origin);
    expect((await handleAdminPage(pageRequest(invalid,'GET'),env,invalid)).status).toBe(400);
    routeMocks.session = null;
    expect((await handleAdminPage(pageRequest(url,'GET'),env,url)).status).toBe(302);
  });

  it('loads the frequency page with the selected date, issue and scope without the legacy frequency query', async () => {
    routeMocks.readData.mockResolvedValueOnce(baseData);
    const url = new URL('/admin/article-organizer?tab=frequency&archiveDate=2026-12-30&issueNo=364&frequencyScope=all_7', origin);
    const response = await handleAdminPage(pageRequest(url, 'GET'), env, url);
    expect(response.status).toBe(200);
    expect(routeMocks.readData).toHaveBeenCalledOnce();
    const readParams = routeMocks.readData.mock.calls[0]?.[1] as URLSearchParams;
    expect(readParams.get('tab')).toBe('settings');
    const html = await response.text();
    expect(html).toContain('6个正码＋1个特码');
    expect(html).toContain('value="2026-12-30"');
    expect(html).toContain('value="364"');
    expect(html).toContain('name="frequencyScope" value="all_7"');
    expect(html).toContain('action="/admin/article-organizer/number-frequency-v2"');
    expect(html).toContain('立即统计');
    expect(html).toContain('重新统计本期');
  });


  it('reads an authenticated exact-period intersection view without recalculation or archive writes', async () => {
    const url = new URL('/admin/article-organizer?tab=frequency&archiveDate=2026-12-31&issueNo=365&frequencyView=intersection', origin);
    const rows = Array.from({length:49},(_,i)=>({number:i+1,directPositiveCount:49-i,exclusionConversionCount:0,totalCount:49-i,directPositiveEvidence:[],exclusionConversionEvidence:[]}));
    const scopes = Object.fromEntries(['seventh','all_7'].map(scope=>[scope,{scope,participatingArticleCount:1,positiveArticleCount:1,exclusionArticleCount:0,rankings:rows}]));
    routeMocks.readNumberModel.mockResolvedValueOnce({status:'ready',cacheState:'ready',period:{archiveDate:'2026-12-31',issueNo:365},scopes,periods:[],archiveArticleCount:294,participatingArticleCount:2,skippedArticleCount:0,skippedArticles:[]});
    const response = await handleAdminPage(pageRequest(url,'GET'),env,url);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('交集综合排序 · 第365期');
    expect(html).toContain('交集：39个号码');
    expect(routeMocks.readNumberModel).toHaveBeenCalledExactlyOnceWith(expect.anything(), {archiveDate:'2026-12-31',issueNo:365});
    expect(routeMocks.calculate).not.toHaveBeenCalled();
    expect(routeMocks.createPersistence).not.toHaveBeenCalled();
    expect(routeMocks.archiveRows).not.toHaveBeenCalled();
    routeMocks.session = null;
    expect((await handleAdminPage(pageRequest(url,'GET'),env,url)).status).toBe(302);
  });


  it('serves the isolated authenticated historical snapshots page and exports only a selected frozen snapshot', async () => {
    const list = new URL('/admin/number-frequency-snapshots',origin);
    const empty = await handleAdminPage(pageRequest(list,'GET'),env,list);
    expect(empty.status).toBe(200);
    expect(await empty.text()).toContain('尚无已保存统计快照；历史补存绝不视为开奖前数据。');
    expect(routeMocks.readData).not.toHaveBeenCalled();
    expect(routeMocks.readNumberModel).not.toHaveBeenCalled();
    const date='2027-01-02',issue=2;
    const rows=Array.from({length:49},(_,i)=>({number:i+1,rank:i+1,directPositiveCount:49-i,excludeConvertedCount:0,totalCount:49-i}));
    const scopes=Object.fromEntries(['front_six','seventh','all_7'].map(scope=>[scope,{archiveArticleCount:17,participatingArticleCount:1,directArticleCount:1,excludedArticleCount:0,skippedArticleCount:0,entries:rows}]));
    const selected={issueYear:2027,issueNo:issue,archiveDate:date,capturedAt:date+'T13:15:00Z',sourceGeneratedAt:date+'T03:00:00Z',captureMode:'pre_draw_auto',sourceKind:'cache',archiveArticleCount:17,participatingArticleCount:3,frontSixCount:1,seventhCount:1,allSevenCount:1,intersectionCount:39,payload:{version:1,sourceKind:'cache',data:{status:'ready',cacheState:'ready',archiveDate:date,issueNo:issue,generatedAt:date+'T03:00:00Z',scopes},intersection:[]}};
    const oldDate='2026-12-31',oldIssue=365;
    const imported={...selected,issueYear:2026,issueNo:oldIssue,archiveDate:oldDate,capturedAt:date+'T06:40:00Z',sourceGeneratedAt:date+'T03:00:00Z',
      captureMode:'historical_cache_import',payload:{...selected.payload,captureMode:'historical_cache_import',data:{...selected.payload.data,archiveDate:oldDate,issueNo:oldIssue}}};
    const details=new URL('/admin/number-frequency-snapshots?archiveDate=2026-12-31&issueNo=365',origin);
    routeMocks.readSnapshot.mockResolvedValueOnce({items:[selected,imported],selected:imported,page:1,hasNext:false,selectionMissing:false});
    const page=await handleAdminPage(pageRequest(details,'GET'),env,details);
    expect(page.status).toBe(200);
    const html=await page.text();
    expect(html).toContain('2027-002');
    expect(html).toContain('开奖前自动保存');
    expect(html).toContain('2026-365');
    expect(html).toContain('快照类型：历史补存（非开奖前）');
    const url=new URL('/admin/number-frequency-snapshots?archiveDate=2027-01-02&issueNo=2&download=xlsx',origin);
    routeMocks.readSnapshot.mockResolvedValueOnce({items:[selected],selected,page:1,hasNext:false,selectionMissing:false});
    const download=await handleAdminPage(pageRequest(url,'GET'),env,url);
    expect(download.status).toBe(200);
    expect(download.headers.get('content-disposition')).toContain('number-snapshot.xlsx');
    expect(decodeURIComponent(download.headers.get('content-disposition')!)).toContain('开奖前统计快照-2027-01-02-002.xlsx');
    expect(download.headers.get('cache-control')).toBe('private, no-store');
    expect(new Uint8Array(await download.arrayBuffer()).slice(0,4)).toEqual(new Uint8Array([80,75,3,4]));
    details.searchParams.set('download','xlsx');
    routeMocks.readSnapshot.mockResolvedValueOnce({items:[selected,imported],selected:imported,page:1,hasNext:false,selectionMissing:false});
    const importedDownload=await handleAdminPage(pageRequest(details,'GET'),env,details);
    expect(importedDownload.status).toBe(200);
    expect(decodeURIComponent(importedDownload.headers.get('content-disposition')!)).toContain('历史补存（非开奖前）-2026-12-31-365.xlsx');
    expect(importedDownload.headers.get('cache-control')).toBe('private, no-store');
    expect(new Uint8Array(await importedDownload.arrayBuffer()).slice(0,4)).toEqual(new Uint8Array([80,75,3,4]));
    expect(routeMocks.calculate).not.toHaveBeenCalled();
    expect(routeMocks.createPersistence).not.toHaveBeenCalled();
    routeMocks.session=null;
    expect((await handleAdminPage(pageRequest(list,'GET'),env,list)).status).toBe(302);
  });

  it('validates CSRF, date, issue, scope and idempotency before recording a request', async () => {
    const url = new URL('/admin/article-organizer/number-frequency-v2', origin);
    const fields = { csrf: 'valid', action: 'run', archiveDate: '2026-12-30', issueNo: '364', frequencyScope: 'all_7', idempotencyKey: '2026-12-30:364:all_7' };
    const response = await handleAdminPage(pageRequest(url, 'POST', fields), env, url);
    expect(response.status).toBe(303);
    const next = new URL(response.headers.get('location')!, origin);
    expect(Object.fromEntries(next.searchParams)).toMatchObject({ tab: 'frequency', archiveDate: '2026-12-30', issueNo: '364', frequencyScope: 'all_7', numberFrequencyV2: 'completed' });
    expect(routeMocks.recordUsage).toHaveBeenCalledExactlyOnceWith(env, 'article.organizer.number_frequency_v2', [], expect.any(String), 'completed', expect.objectContaining({
      archiveDate: '2026-12-30', issueNo: 364, scope: 'all_7', action: 'run', idempotencyKey: '2026-12-30:364:all_7', provider: 'ten_plus_archive_v2',
    }));
    expect(routeMocks.readData).not.toHaveBeenCalled();

    routeMocks.verify.mockResolvedValueOnce(false);
    expect((await handleAdminPage(pageRequest(url, 'POST', { ...fields, csrf: 'bad' }), env, url)).status).toBe(403);
    expect(routeMocks.createTracker).toHaveBeenCalledOnce();

    const beforeInvalid = routeMocks.createTracker.mock.calls.length;
    const invalidKey = await handleAdminPage(pageRequest(url, 'POST', { ...fields, idempotencyKey: 'wrong' }), env, url);
    expect(invalidKey.status).toBe(303);
    expect(new URL(invalidKey.headers.get('location')!, origin).searchParams.get('numberFrequencyV2')).toBe('invalid');
    expect(routeMocks.createTracker).toHaveBeenCalledTimes(beforeInvalid);
  });

  it('passes the explicitly selected 363rd period through the POST and does not use the current 365th issue', async () => {
    const url = new URL('/admin/article-organizer/number-frequency-v2', origin);
    const fields = { csrf: 'valid', action: 'run', archiveDate: '2026-12-29', issueNo: '363', frequencyScope: 'front_six', idempotencyKey: '2026-12-29:363:front_six' };
    const response = await handleAdminPage(pageRequest(url, 'POST', fields), env, url);
    expect(response.status).toBe(303);
    expect(routeMocks.calculate).toHaveBeenCalledWith(
      { archiveDate: '2026-12-29', issueNo: 363 },
      expect.any(Array),
      expect.any(Object),
    );
    const next = new URL(response.headers.get('location')!, origin);
    expect(next.searchParams.get('archiveDate')).toBe('2026-12-29');
    expect(next.searchParams.get('issueNo')).toBe('363');
    expect(next.searchParams.get('issueNo')).not.toBe('365');
  });

  it('rejects rerun for an ungenerated period and rejects run when a cache already exists', async () => {
    const url = new URL('/admin/article-organizer/number-frequency-v2', origin);
    const base = { csrf: 'valid', archiveDate: '2026-12-29', issueNo: '363', frequencyScope: 'front_six', idempotencyKey: '2026-12-29:363:front_six' };
    routeMocks.readNumberModel.mockResolvedValueOnce({ cacheState: 'not_run' });
    const rerun = await handleAdminPage(pageRequest(url, 'POST', { ...base, action: 'rerun' }), env, url);
    expect(new URL(rerun.headers.get('location')!, origin).searchParams.get('numberFrequencyV2')).toBe('blocked');
    routeMocks.readNumberModel.mockResolvedValueOnce({ cacheState: 'ready' });
    const run = await handleAdminPage(pageRequest(url, 'POST', { ...base, action: 'run' }), env, url);
    expect(new URL(run.headers.get('location')!, origin).searchParams.get('numberFrequencyV2')).toBe('blocked');
    expect(routeMocks.calculate).not.toHaveBeenCalled();
  });

  it('rejects a target period with no archived source rows before writing a cache', async () => {
    const url = new URL('/admin/article-organizer/number-frequency-v2', origin);
    routeMocks.archiveRows.mockResolvedValueOnce({ period: { archiveDate: '2026-12-28', issueNo: 362 }, rows: [] });
    const response = await handleAdminPage(pageRequest(url, 'POST', {
      csrf: 'valid', action: 'run', archiveDate: '2026-12-28', issueNo: '362', frequencyScope: 'front_six', idempotencyKey: '2026-12-28:362:front_six',
    }), env, url);
    const next = new URL(response.headers.get('location')!, origin);
    expect(next.searchParams.get('numberFrequencyV2')).toBe('not_found');
    expect(next.searchParams.get('numberFrequencyV2Reason')).toBe('archive_not_found');
    expect(routeMocks.calculate).not.toHaveBeenCalled();
  });
});
