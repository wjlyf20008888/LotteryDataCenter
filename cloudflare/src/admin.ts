import { buildNumberFrequencyXlsx } from './number-frequency-excel';
import { beijingDate, beijingDayUtcRange, nowIso, LOTTERY_ID, type Env, errorResponse, jsonResponse, retentionWindow } from './domain';
import { storeImageFromResponse } from './collector';
import { withCollectionBudget } from './collection-db';
import { cleanupArchiveDate, cleanupExpiredArchives, forceWithdraw } from './lifecycle';
import { listCalendar } from './db';
import { clearAdminCookie, getAdminSession, revokeAdminSession, signInAdmin } from './admin-auth';
import { hasTrustedRequestSource, issueLoginCsrf, sessionCsrfToken, trustedAdminOrigin, verifyLoginCsrf, verifySessionCsrf } from './admin-csrf';
import { isAdminPepper, normalizeAdminUsername } from './admin-password';
import { getDispatchDetailData, handleCollectionAdminApi } from './collection-admin';
import { createColumn, createColumns, createSource, listSourceOverviews, updateColumn, updateSource, type ColumnInput, type SourceInput } from './collection-config';
import { getAdminArticle, getAdminArticleImage, listAdminArticles, listArticleCollectionDates, listArticleFilterOptions, parseArticleListQuery } from './article-admin';
import { listAdminImages, listImageCollectionDates, parseImageListQuery } from './image-admin';
import { getCollectionControls, getCommentSchedulerControl, setCollectionControl, setCommentSchedulerControl } from './collection-control';
import { runGitHubPreflight, type GitHubPreflightResult, type GitHubDiagnosticCode, type GitHubDiagnosticStage } from './github-app';
import { executeCommentCleanup, getCommentCleanupRun, getCommentRetentionSettings, listAdminComments, listCommentAdminColumns, parseCommentListQuery, previewCommentCleanup, resetCommentSyncCursor, setCommentRetentionSettings, updateCommentRules } from './comment-admin';
import { dispatchCommentRunner, getCommentRunnerStatus, parseCommentRunnerTarget } from './comment-runner-dispatch';
import { readEffectiveCurrentIssue } from './current-issue';
import { reclassifyStoredComments } from './jinniu-comment-sync';
import { auditImageStorage, createImageCleanupPreview, createUnreferencedImageCleanupPreview, executeImageCleanup, executeUnreferencedImageCleanup } from './image-storage-admin';
import { clearOrganizerData, deleteOrganizerSeries, getArticleOrganizerData, invalidateOrganizerReadCache, organizeArticles, processOrganizerRuleImpactBatch, readOrganizerCatchUpTarget, readOrganizerRuleCatalog, readOrganizerRuleYearControl, readOrganizerVerificationContext, resolveOrganizerRulePeriod, resolveRecordedOrganizerRulePeriod, restoreOrganizerManualRuleYear, setOrganizerAutomaticSetting, setOrganizerManualRuleYear, setOrganizerRuleCatalogEnabled, setOrganizerRuleEnabled, upsertOrganizerRule, upsertOrganizerRuleCatalog, upsertOrganizerRuleValue, type OrganizerRule } from './article-organizer';
import { buildNumberAttributeSnapshot } from './article-organizer-rule-library';
import { readOrganizerRuleImpactGate, type OrganizerRuleImpactGate } from './organizer-rule-impact';
import type { RuleCatalogEntry } from './article-organizer-rule-library';
import { backfillOrganizerEvidenceSnapshots } from './article-organizer-snapshots';
import { reviewLegacyOrganizerRules } from './organizer-legacy-rule-review';
import { executeOrganizerClosureMerge, planOrganizerClosureMerge, reviewOrganizerClosureCandidates, rollbackOrganizerClosureMerge } from './organizer-closure-merge';
import { createD1UsageTracker, getResourceUsageSnapshot, recordResourceUsage, summarizeD1Usage } from './resource-monitor';
import { trackOrganizerPageUsage } from './organizer-page-usage';
import { importHistoricalFiveElementsCandidates, readHistoricalFiveElementsValues, type HistoricalFiveElementsYear, type HistoricalFiveElementsValue } from './historical-five-elements-import';
import { enableOrganizerFiveElementsForYear, readOrganizerFiveElementsYear } from './organizer-five-elements-activation';
import { syncTenPlusArchiveForIssue } from './article-organizer-ten-plus';
import { verifyTenPlusArchiveForIssue } from './article-organizer-ten-plus-verification';
import { calculateNumberFrequency, createD1NumberFrequencyPersistence, persistNumberFrequencyResults, readNumberFrequencyArchiveRows, readNumberFrequencyReadModel, type NumberFrequencyEvidence, type NumberFrequencyPeriod, type NumberFrequencyReadModel } from './article-organizer-number-frequency';
import { readCommentScheduleHealth } from './admin-schedule-status';
import { parseDrawNumbersJson } from './lottery-verification';
import { parseManualDrawImport } from './lottery-draw-source';
import { syncLotteryDraws } from './draw-sync';
import { probeDrawFeeds } from './draw-feed-diagnostics';
import { readNumberSnapshotHistory } from './number-frequency-snapshots';
import { persistDrawResult } from './draw-persistence';
import { resolveDrawCorroboration, reverifyAffectedDraws } from './draw-reverification';
import { recheckStoredDrawPage, recheckStoredDraws } from './draw-recheck';
import { consumeDrawRecheckQueue } from './draw-recheck-queue';
import { runDrawRecheckResumeBatch } from './draw-recheck-resume';
import {
  adminModules, adminPage, adminScript, adminStylesheet, articleDetailContent, articleListContent, articleOverviewContent, calendarContent, collectionContent, collectionControlContent, dashboardContent, dashboardUnavailableContent, dispatchDetailContent, imageGalleryContent,
  articleOrganizerContent, numberSnapshotHistoryContent, commentAdminContent, drawRecheckPanel, issuesContent, lifecycleContent, loginPage, moduleStatusContent, resourceMonitorContent, settingsContent, sourcesContent, type NumberFrequencyV2Data, type OrganizerDataWithNumberFrequencyV2, type SafeGitHubPreflight,
} from './admin-view';

const bodyLimit = 4096;

// Only these fixed codes can cross the admin response boundary. GitHub error
// messages, identifiers, URLs, and token metadata are deliberately excluded.
const githubStages = new Set<GitHubDiagnosticStage>(['jwt_signing', 'installation_token', 'repository_access', 'workflow_access', 'workflow_dispatch']);
const githubCodes = new Set<GitHubDiagnosticCode>([
  'invalid_app_id', 'invalid_installation_id', 'invalid_private_key', 'jwt_invalid',
  'installation_token_forbidden', 'repository_access_forbidden', 'workflow_access_forbidden',
  'actions_permission_denied', 'workflow_dispatch_forbidden', 'github_rate_limited',
  'github_network_error', 'github_timeout', 'unknown_github_error',
]);

function safeGitHubPreflight(result: GitHubPreflightResult): SafeGitHubPreflight {
  const diagnostic = result.diagnostic;
  const stage = diagnostic && githubStages.has(diagnostic.stage) ? diagnostic.stage : null;
  const code = diagnostic && githubCodes.has(diagnostic.code) ? diagnostic.code : null;
  const status = diagnostic?.httpStatus;
  return {
    ok: result.ok === true,
    stage: result.ok ? 'workflow_access' : stage,
    httpStatus: typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599 ? status : null,
    code,
    repository: result.ok || stage === 'workflow_access' ? 'passed' : stage === 'repository_access' ? 'failed' : 'unknown',
    workflow: result.ok ? 'passed' : stage === 'workflow_access' ? 'failed' : 'unknown',
  };
}

async function adminGitHubPreflight(env: Env): Promise<SafeGitHubPreflight> {
  try {
    return safeGitHubPreflight(await runGitHubPreflight(env));
  } catch {
    return { ok: false, stage: null, httpStatus: null, code: 'unknown_github_error', repository: 'unknown', workflow: 'unknown' };
  }
}
const moduleStatus = {
  '/admin/articles': ['SELECT 1 FROM articles WHERE is_deleted = 0 LIMIT 1', '暂无图文资料。'],
  '/admin/issues': ['SELECT 1 FROM issues LIMIT 1', '暂无开奖资料。'],
  '/admin/sources': ['SELECT 1 FROM sources LIMIT 1', '暂无已登记来源。'],
  '/admin/collection': ['SELECT 1 FROM collection_tasks LIMIT 1', '暂无采集任务。'],
  '/admin/sync': ['SELECT 1 FROM sync_changes LIMIT 1', '暂无增量同步记录。'],
} as const;

function redirect(location: string, cookie?: string, status = 303): Response {
  const headers = new Headers({ location, 'cache-control': 'private, no-store' });
  if (cookie) headers.set('set-cookie', cookie);
  return new Response(null, { status, headers });
}
function methodNotAllowed(allowed: string): Response {
  return new Response('请求方法不受支持。', {
    status: 405,
    headers: { allow: allowed, 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function isD1ReadQuotaError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /(?:D1|row read|daily.*read|quota|7500|limit exceeded)/i.test(message);
}

type DrawRecheckIdentity = { issueYear: number; issueNo: number };

function parseDrawRecheckScope(value: string | null): DrawRecheckIdentity[] | null {
  if (!value || value.length > 100) return null;
  const parts = value.split(',');
  if (parts.length > 10) return null;
  const result: DrawRecheckIdentity[] = [];
  for (const part of parts) {
    const match = /^(20\d{2}|2100):([1-9]\d{0,3})$/u.exec(part);
    if (!match) return null;
    const item = { issueYear: Number(match[1]), issueNo: Number(match[2]) };
    const previous = result.at(-1);
    if (previous && (previous.issueYear < item.issueYear
      || previous.issueYear === item.issueYear && previous.issueNo <= item.issueNo)) return null;
    result.push(item);
  }
  return result;
}

function drawRecheckKey(issue: DrawRecheckIdentity): string {
  return `${issue.issueYear}:${issue.issueNo}`;
}

async function readAdminDrawRuleSnapshot(env: Pick<Env, 'DB'>): Promise<{
  control: Awaited<ReturnType<typeof readOrganizerRuleYearControl>>;
  entries: Awaited<ReturnType<typeof readOrganizerRuleCatalog>>['entries'];
  fixedCatalog: Awaited<ReturnType<typeof readOrganizerRuleCatalog>>['catalog'];
} | undefined> {
  try {
    // Keep the existing local/legacy issues fixture compatible without making
    // the rule-library fallback query fail the whole read-only draw page.
    const schema = await env.DB.prepare(`SELECT EXISTS(
      SELECT 1 FROM sqlite_master WHERE name IN ('article_organizer_rule_catalog','article_organizer_rule_values')
    ) AS present`).all<{ present: number }>();
    if (Number(schema.results?.[0]?.present ?? 0) !== 1) return undefined;
    const control = await readOrganizerRuleYearControl(env);
    const catalog = await readOrganizerRuleCatalog(env, control.currentYear, undefined, true);
    return {
      control,
      entries: catalog.entries,
      fixedCatalog: catalog.catalog,
    };
  } catch (error) {
    console.error('draw_rule_attributes_unavailable', error instanceof Error ? error.name : 'unknown');
    return undefined;
  }
}

function numberFrequencyEvidenceForView(item: NumberFrequencyEvidence) {
  return {
    articleId: item.articleId,
    archiveDate: item.archiveDate ?? undefined,
    issueNo: item.issueNo,
    sourceName: item.sourceName,
    columnName: item.columnName,
    title: item.title,
    gameplay: item.gameplay,
    subPlay: item.subPlay,
    direction: item.direction,
    pickText: item.originalPrediction,
    excludedNumbers: item.direction === '正选' ? undefined : item.sourceNumbers,
    convertedNumbers: item.convertedNumbers,
    reason: item.conversionReason,
  };
}

function numberFrequencyViewModel(model: NumberFrequencyReadModel, ruleYear: number): NumberFrequencyV2Data {
  const scopes: NumberFrequencyV2Data['scopes'] = {};
  for (const [rawScope, value] of Object.entries(model.scopes)) {
    if (!value) continue;
    const scope = rawScope === 'front_six' || rawScope === 'seventh' || rawScope === 'all_7' ? rawScope : undefined;
    if (!scope) continue;
    scopes[scope] = {
      archiveArticleCount: model.archiveArticleCount,
      participatingArticleCount: value.participatingArticleCount,
      directArticleCount: value.positiveArticleCount,
      excludedArticleCount: value.exclusionArticleCount,
      skippedArticleCount: model.skippedArticleCount,
      entries: value.rankings.map((row) => ({
        number: row.number,
        directPositiveCount: row.directPositiveCount,
        excludeConvertedCount: row.exclusionConversionCount,
        totalCount: row.totalCount,
        directEvidence: row.directPositiveEvidence.map(numberFrequencyEvidenceForView),
        excludeEvidence: row.exclusionConversionEvidence.map(numberFrequencyEvidenceForView),
      })),
    };
  }
  return {
    status: model.status,
    cacheState: model.cacheState,
    cacheError: model.cacheError,
    periods: (model.periods ?? []).map((period) => ({ archiveDate: period.archiveDate, issueNo: period.issueNo, count: period.count })),
    issueNo: model.period?.issueNo,
    issueKey: model.period ? `${model.period.archiveDate}:${model.period.issueNo}` : undefined,
    archiveDate: model.period?.archiveDate,
    ruleYear,
    generatedAt: model.generatedAt,
    archiveArticleCount: model.archiveArticleCount,
    participatingArticleCount: model.participatingArticleCount,
    directArticleCount: Math.max(...Object.values(model.scopes).filter(Boolean).map((value) => value!.positiveArticleCount), 0),
    excludedArticleCount: Math.max(...Object.values(model.scopes).filter(Boolean).map((value) => value!.exclusionArticleCount), 0),
    skippedArticleCount: model.skippedArticleCount,
    skippedArticles: model.skippedArticles.map((item) => ({
      articleId: item.articleId,
      title: item.title, gameplay: item.gameplay, direction: item.direction, reason: item.reason,
    })),
    scopes,
  };
}

function numberFrequencyPeriodFromForm(form: URLSearchParams): NumberFrequencyPeriod {
  const archiveDate = String(form.get('archiveDate') ?? '').trim();
  const issueNo = Number(form.get('issueNo') ?? 0);
  const parsedDate = /^\d{4}-\d{2}-\d{2}$/u.test(archiveDate) ? new Date(`${archiveDate}T00:00:00Z`) : null;
  if (!parsedDate || !Number.isFinite(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== archiveDate) throw new Error('统计日期无效。');
  if (!Number.isSafeInteger(issueNo) || issueNo < 1 || issueNo > 9999) throw new Error('统计期号无效。');
  return { archiveDate, issueNo };
}

/**
 * The ten-plus actions must carry the same immutable archive identity that is
 * visible on the page. Keeping the year and archive date in the request
 * prevents a late current-issue refresh from silently switching a 2026 issue
 * to a same-number issue in another year (or to the next issue).
 */
export function parseTenPlusIssueSelection(form: URLSearchParams): {
  issueYear: number;
  issueNo: number;
  archiveDate: string;
} | null {
  const issueYear = Number(form.get('issueYear') ?? 0);
  const issueNo = Number(form.get('issueNo') ?? 0);
  const archiveDate = String(form.get('archiveDate') ?? '').trim();
  const parsedDate = /^\d{4}-\d{2}-\d{2}$/u.test(archiveDate) ? new Date(`${archiveDate}T00:00:00Z`) : null;
  if (!Number.isSafeInteger(issueYear) || issueYear < 2000 || issueYear > 2100
    || !Number.isSafeInteger(issueNo) || issueNo < 1 || issueNo > 9999
    || !parsedDate || !Number.isFinite(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== archiveDate
    || Number(archiveDate.slice(0, 4)) !== issueYear) return null;
  return { issueYear, issueNo, archiveDate };
}

async function runNumberFrequencyForPeriod(env: Pick<Env, 'DB'>, period: NumberFrequencyPeriod, preloadedArchive?: Awaited<ReturnType<typeof readNumberFrequencyArchiveRows>>): Promise<{
  result: ReturnType<typeof calculateNumberFrequency>;
  ruleYear: number;
}> {
  const context = await readOrganizerVerificationContext(env, { issueYear: Number(period.archiveDate.slice(0, 4)), issueNo: period.issueNo, effectiveDate: period.archiveDate });
  const archive = preloadedArchive ?? await readNumberFrequencyArchiveRows(env.DB, period);
  const result = calculateNumberFrequency(period, archive.rows, {
    rules: context.rules as readonly OrganizerRule[], numberAttributes: context.numberAttributes,
  });
  const persistence = createD1NumberFrequencyPersistence(env.DB);
  await persistNumberFrequencyResults(persistence, result);
  return { result, ruleYear: context.activeYear };
}

async function readNumberFrequencyForPage(env: Pick<Env, 'DB'>, search: URLSearchParams): Promise<{
  data: NumberFrequencyV2Data;
  context: Awaited<ReturnType<typeof readOrganizerVerificationContext>>;
}> {
  const period = search.get('archiveDate') && search.get('issueNo')
    ? numberFrequencyPeriodFromForm(search) : undefined;
  const model = await readNumberFrequencyReadModel(env.DB, period);
  const selected = model.period;
  const context = await readOrganizerVerificationContext(env, selected ? { issueYear: Number(selected.archiveDate.slice(0, 4)), issueNo: selected.issueNo, effectiveDate: selected.archiveDate } : undefined);
  const data = numberFrequencyViewModel(model, context.activeYear);
  return { data, context };
}

/** Enrich only displayed supplemental checks with the existing draw evidence.
 * The source verification flag and public agreement remain separate. */
export async function attachAdminDrawEvidence(
  env: Pick<Env, 'DB'>, records: Array<Record<string, unknown>>,
): Promise<Array<Record<string, unknown>>> {
  const ids = [...new Set(records.filter((row) => row.drawCheckStatus && Number.isSafeInteger(Number(row.id)) && Number(row.id) > 0)
    .map((row) => Number(row.id)))];
  const evidence = new Map<number, { status: string; sourceVerified: unknown }>();
  const chunkSize = 5_000;
  for (let offset = 0; offset < ids.length; offset += chunkSize) {
    try {
      const result = await env.DB.prepare(`WITH selected AS MATERIALIZED (
        SELECT c.lottery_id,c.issue_year,c.issue_no,json_group_array(c.record_id) AS recordIds
        FROM json_each(?) k JOIN article_organizer_draw_checks c ON c.record_id=k.value
        JOIN draw_results d ON d.lottery_id=c.lottery_id AND d.issue_year=c.issue_year AND d.issue_no=c.issue_no
        WHERE c.lottery_id=? AND c.draw_updated_at=d.updated_at
          AND c.source_unverified=CASE WHEN d.source_verified=1 THEN 0 ELSE 1 END
        GROUP BY c.lottery_id,c.issue_year,c.issue_no
      ) SELECT s.recordIds,d.lottery_id AS lotteryId,d.issue_year AS issueYear,d.issue_no AS issueNo,
        d.draw_date AS drawDate,d.numbers_json AS numbersJson,d.source_verified AS sourceVerified,
        (SELECT json_group_array(json_object('lotteryId',e.lottery_id,'issueYear',e.issue_year,
          'issueNo',e.issue_no,'drawDate',e.draw_date,'numbersJson',e.numbers_json,
          'url',e.evidence_url,'kind',e.evidence_kind,'reviewedAt',e.reviewed_at))
          FROM (SELECT * FROM draw_source_corroborations WHERE issue_id=d.id ORDER BY evidence_url LIMIT 17) e) AS publicEvidenceJson
        FROM selected s JOIN draw_results d ON d.lottery_id=s.lottery_id
          AND d.issue_year=s.issue_year AND d.issue_no=s.issue_no`)
        .bind(JSON.stringify(ids.slice(offset, offset + chunkSize)), LOTTERY_ID).all<Record<string, unknown>>();
      if (!result.success) continue;
      for (const row of result.results ?? []) {
        const publicEvidence = JSON.parse(String(row.publicEvidenceJson ?? '[]')) as Parameters<typeof resolveDrawCorroboration>[1];
        const status = resolveDrawCorroboration({
          lotteryId: String(row.lotteryId), issueYear: Number(row.issueYear), issueNo: Number(row.issueNo),
          drawDate: row.drawDate == null ? null : String(row.drawDate),
          numbersJson: row.numbersJson == null ? null : String(row.numbersJson),
        }, publicEvidence);
        for (const id of JSON.parse(String(row.recordIds)) as number[]) {
          evidence.set(id, { status, sourceVerified: row.sourceVerified });
        }
      }
    } catch {
      // An unavailable evidence read must never be presented as corroborated.
    }
  }
  return records.map((row) => {
    const found = evidence.get(Number(row.id));
    return found ? { ...row, drawEvidenceStatus: found.status, drawEvidenceSourceVerified: found.sourceVerified } : row;
  });
}

async function smallBody(request: Request, type: string, maxBytes = bodyLimit): Promise<string | null> {
  const contentType = request.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (contentType !== type || !request.body) return null;
  const reader = request.body.getReader();
  const bytes = new Uint8Array(maxBytes);
  let offset = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, offset));
      if (offset + chunk.value.byteLength > maxBytes) {
        await reader.cancel();
        return null;
      }
      bytes.set(chunk.value, offset);
      offset += chunk.value.byteLength;
    }
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

async function showLogin(request: Request, env: Env, origin: string, message = '', status = 200, headers: Record<string, string> = {}): Promise<Response> {
  const challenge = await issueLoginCsrf(request, env, origin);
  if (!challenge) return loginPage(null, '登录服务尚未配置。', 503);
  if (challenge.cookie) headers['set-cookie'] = challenge.cookie;
  return loginPage(challenge.token, message, status, headers);
}

async function handleLogin(request: Request, env: Env, origin: string): Promise<Response> {
  try {
    if (request.method === 'GET') {
      if (await getAdminSession(request, env)) return redirect('/admin', undefined, 302);
      return showLogin(request, env, origin);
    }
    if (request.method !== 'POST') return methodNotAllowed('GET, POST');
    if (!hasTrustedRequestSource(request, origin)) return loginPage(null, '登录请求来源无效。请重新打开登录页。', 403);
    if (!isAdminPepper(env.ADMIN_PASSWORD_PEPPER)) return loginPage(null, '登录服务尚未配置。', 503);
    const body = await smallBody(request, 'application/x-www-form-urlencoded');
    if (body === null) return showLogin(request, env, origin, '登录表单无效。', 400);
    const form = new URLSearchParams(body);
    if (!await verifyLoginCsrf(request, env, origin, form.get('csrf') ?? '')) {
      return showLogin(request, env, origin, '登录或校验令牌已失效。请重新提交表单。', 403);
    }
    if (await getAdminSession(request, env)) return redirect('/admin');
    const username = normalizeAdminUsername(form.get('username') ?? '');
    const result = await signInAdmin(request, env, username, form.get('password') ?? '', form.get('remember') === '1');
    switch (result.status) {
      case 'ok': return redirect('/admin', result.cookie);
      case 'limited': return showLogin(request, env, origin, '登录尝试过多，请稍后再试。', 429, { 'retry-after': '900' });
      case 'unavailable': return loginPage(null, '登录服务尚未配置。', 503);
      default: return showLogin(request, env, origin, '账号或密码不正确。', 401);
    }
  } catch (error) {
    // D1 account quota exhaustion used to escape to index.ts and appear as a
    // generic JSON 500 response, making a valid login look broken. Keep the
    // authentication boundary explicit and never expose the provider error.
    console.error('admin_login_unavailable', error instanceof Error ? error.name : 'unknown');
    return loginPage(null, isD1ReadQuotaError(error)
      ? '后台认证暂时不可用：D1读取额度已达到上限，请额度恢复后再登录。'
      : '登录服务暂时不可用，请稍后重试。', 503, { 'cache-control': 'no-store' });
  }
}

type DashboardSourceMetric = {
  sourceId: number;
  sourceKey: string;
  sourceName: string;
  collectedArticles: number;
  currentArticles: number;
  todayArticles: number;
  imageRecords: number;
  articleImageLinks: number;
  r2ObjectKeys: number;
};

type DashboardMetrics = {
  // These four fields intentionally retain their historical published/archive
  // semantics. Existing clients and preflight checks depend on them.
  archives: number;
  articles: number;
  images: number;
  failed: number;
  activeIssue: number | null;
  collectedArticles: number;
  currentArticles: number;
  todayArticles: number;
  imageRecords: number;
  currentImageRecords: number;
  todayImageRecords: number;
  articleImageLinks: number;
  currentArticleImageLinks: number;
  todayArticleImageLinks: number;
  r2ObjectCount: number;
  r2ObjectCountComplete: boolean;
  sources: DashboardSourceMetric[];
  sourceMetricsWarning?: string;
};

async function countDashboardR2Objects(env: Env): Promise<{ count: number; complete: boolean }> {
  let count = 0;
  let cursor: string | undefined;
  // Dashboard reads must remain bounded even if an old bucket contains an
  // unexpectedly large number of objects. Temporary upload objects are not
  // counted as usable image objects.
  for (let page = 0; page < 10; page += 1) {
    const listed = await env.IMAGES_BUCKET.list({ limit: 1000, ...(cursor ? { cursor } : {}) });
    count += listed.objects.filter((object) => !object.key.startsWith('tmp/')).length;
    if (!listed.truncated || !listed.cursor) return { count, complete: true };
    cursor = listed.cursor;
  }
  return { count, complete: false };
}

async function dashboardMetrics(env: Env): Promise<DashboardMetrics> {
  // The dashboard is opened/refreshed frequently. Keep a very short-lived
  // aggregate snapshot so the same request burst does not rescan articles,
  // images and links. The TTL is deliberately short so physical deletes and
  // new collection data become visible without an explicit invalidation hook.
  // The cheap version probe prevents an empty (or older) snapshot from being
  // served after a fixture/import/collection changes the underlying data.
  let cacheKey = '';
  try {
    const version = await env.DB.prepare(`
      SELECT COALESCE((SELECT MAX(updated_at) FROM articles), '') || '|' ||
             COALESCE((SELECT MAX(created_at) FROM images), '') AS cacheKey
    `).first<{ cacheKey: string }>();
    cacheKey = String(version?.cacheKey ?? '');
  } catch { /* older local fixtures may not have the optimization tables */ }
  try {
    const cached = await env.DB.prepare('SELECT payload_json AS payloadJson FROM dashboard_metric_cache WHERE id=1 AND expires_at>? AND cache_key=?').bind(nowIso(), cacheKey).first<{ payloadJson: string }>();
    if (cached?.payloadJson) {
      const payload = JSON.parse(cached.payloadJson) as DashboardMetrics;
      if (payload && Array.isArray(payload.sources)) return payload;
    }
  } catch {
    // 0025 is not applied in an older local fixture. Do not let the monitoring
    // cache break the existing dashboard contract there; the aggregate query
    // below remains the source of truth.
  }
  const startedAt = nowIso();
  const today = beijingDayUtcRange(beijingDate());
  const metrics = await env.DB.prepare(`
    SELECT (SELECT COUNT(*) FROM archives) AS archives,
           (SELECT COUNT(*) FROM published_articles) AS articles,
           (SELECT COUNT(*) FROM published_images) AS images,
           (SELECT COUNT(*) FROM collection_tasks WHERE status = 'failed') AS failed,
           (SELECT issue_no FROM collection_issue_state
              WHERE lottery_id='new_macau_mark_six' AND status='confirmed'
              ORDER BY updated_at DESC LIMIT 1) AS activeIssue,
           (SELECT COUNT(*) FROM articles WHERE is_deleted=0) AS collectedArticles,
           (SELECT COUNT(*) FROM articles WHERE is_deleted=0 AND lottery_id='new_macau_mark_six'
              AND issue_no=(SELECT issue_no FROM collection_issue_state
                WHERE lottery_id='new_macau_mark_six' AND status='confirmed'
                ORDER BY updated_at DESC LIMIT 1)) AS currentArticles,
           (SELECT COUNT(*) FROM articles WHERE is_deleted=0 AND collected_at>=? AND collected_at<?) AS todayArticles,
           (SELECT COUNT(*) FROM images WHERE is_deleted=0) AS imageRecords,
           (SELECT COUNT(DISTINCT ai.image_id) FROM article_images ai
              JOIN articles a ON a.id=ai.article_id
              JOIN images i ON i.id=ai.image_id
              WHERE a.is_deleted=0 AND i.is_deleted=0 AND a.lottery_id='new_macau_mark_six'
                AND a.issue_no=(SELECT issue_no FROM collection_issue_state
                  WHERE lottery_id='new_macau_mark_six' AND status='confirmed'
                  ORDER BY updated_at DESC LIMIT 1)) AS currentImageRecords,
           (SELECT COUNT(*) FROM images WHERE is_deleted=0 AND created_at>=? AND created_at<?) AS todayImageRecords,
           (SELECT COUNT(*) FROM article_images ai
              JOIN articles a ON a.id=ai.article_id
              JOIN images i ON i.id=ai.image_id
              WHERE a.is_deleted=0 AND i.is_deleted=0) AS articleImageLinks,
           (SELECT COUNT(*) FROM article_images ai
              JOIN articles a ON a.id=ai.article_id
              JOIN images i ON i.id=ai.image_id
              WHERE a.is_deleted=0 AND i.is_deleted=0 AND a.lottery_id='new_macau_mark_six'
                AND a.issue_no=(SELECT issue_no FROM collection_issue_state
                  WHERE lottery_id='new_macau_mark_six' AND status='confirmed'
                  ORDER BY updated_at DESC LIMIT 1)) AS currentArticleImageLinks,
           (SELECT COUNT(*) FROM article_images ai
              JOIN articles a ON a.id=ai.article_id
              JOIN images i ON i.id=ai.image_id
              WHERE a.is_deleted=0 AND i.is_deleted=0 AND a.collected_at>=? AND a.collected_at<?) AS todayArticleImageLinks
  `).bind(today.start, today.end, today.start, today.end, today.start, today.end).first<Record<string, unknown>>();
  if (!metrics) throw new Error('D1 returned no dashboard aggregates');

  let sourceRows: { results?: DashboardSourceMetric[] } = { results: [] };
  let sourceMetricsWarning: string | undefined;
  try {
    sourceRows = await env.DB.prepare(`
      SELECT s.id AS sourceId,s.source_key AS sourceKey,s.name AS sourceName,
        COUNT(DISTINCT CASE WHEN a.is_deleted=0 THEN a.id END) AS collectedArticles,
        COUNT(DISTINCT CASE WHEN a.is_deleted=0 AND a.lottery_id='new_macau_mark_six'
          AND a.issue_no=(SELECT issue_no FROM collection_issue_state
            WHERE lottery_id='new_macau_mark_six' AND status='confirmed'
            ORDER BY updated_at DESC LIMIT 1) THEN a.id END) AS currentArticles,
        COUNT(DISTINCT CASE WHEN a.is_deleted=0 AND a.collected_at>=? AND a.collected_at<? THEN a.id END) AS todayArticles,
        COUNT(DISTINCT CASE WHEN a.is_deleted=0 AND i.is_deleted=0 THEN i.id END) AS imageRecords,
        COUNT(CASE WHEN a.is_deleted=0 AND i.is_deleted=0 THEN ai.image_id END) AS articleImageLinks,
        COUNT(DISTINCT CASE WHEN a.is_deleted=0 AND i.is_deleted=0 THEN i.object_key END) AS r2ObjectKeys
      FROM sources s
      LEFT JOIN articles a ON a.source_id=s.id
      LEFT JOIN article_images ai ON ai.article_id=a.id
      LEFT JOIN images i ON i.id=ai.image_id
      GROUP BY s.id,s.source_key,s.name
      ORDER BY s.id
    `).bind(today.start, today.end).all<DashboardSourceMetric>();
  } catch (error) {
    // The source table is an optional dashboard panel. D1 can reject this
    // aggregate when the account-level read quota is exhausted; that must not
    // turn a valid admin session into a generic 500 response. Do not display
    // fabricated zeroes: leave the panel empty and explain the limitation.
    sourceMetricsWarning = '按来源统计暂时不可用：D1读取额度已达到上限，基础后台仍可使用；额度恢复后刷新即可重试。';
    console.error('dashboard_source_metrics_unavailable', error instanceof Error ? error.name : 'unknown');
  }
  const r2 = await countDashboardR2Objects(env);
  const payload: DashboardMetrics = {
    archives: Number(metrics.archives ?? 0), articles: Number(metrics.articles ?? 0), images: Number(metrics.images ?? 0), failed: Number(metrics.failed ?? 0),
    activeIssue: metrics.activeIssue == null ? null : Number(metrics.activeIssue),
    collectedArticles: Number(metrics.collectedArticles ?? 0), currentArticles: Number(metrics.currentArticles ?? 0), todayArticles: Number(metrics.todayArticles ?? 0),
    imageRecords: Number(metrics.imageRecords ?? 0), currentImageRecords: Number(metrics.currentImageRecords ?? 0), todayImageRecords: Number(metrics.todayImageRecords ?? 0),
    articleImageLinks: Number(metrics.articleImageLinks ?? 0), currentArticleImageLinks: Number(metrics.currentArticleImageLinks ?? 0), todayArticleImageLinks: Number(metrics.todayArticleImageLinks ?? 0),
    r2ObjectCount: r2.count, r2ObjectCountComplete: r2.complete,
    sourceMetricsWarning,
    sources: (sourceRows.results ?? []).map((row) => ({
      sourceId: Number(row.sourceId), sourceKey: String(row.sourceKey), sourceName: String(row.sourceName),
      collectedArticles: Number(row.collectedArticles ?? 0), currentArticles: Number(row.currentArticles ?? 0), todayArticles: Number(row.todayArticles ?? 0),
      imageRecords: Number(row.imageRecords ?? 0), articleImageLinks: Number(row.articleImageLinks ?? 0), r2ObjectKeys: Number(row.r2ObjectKeys ?? 0),
    })),
  };
  await recordResourceUsage(env, 'admin.dashboard', [metrics, sourceRows], startedAt, 'completed', { cacheTtlSeconds: 15 });
  try {
    const expiresAt = new Date(Date.now() + 15_000).toISOString();
    await env.DB.prepare('INSERT INTO dashboard_metric_cache(id,cache_key,payload_json,generated_at,expires_at) VALUES(1,?,?,?,?) ON CONFLICT(id) DO UPDATE SET cache_key=excluded.cache_key,payload_json=excluded.payload_json,generated_at=excluded.generated_at,expires_at=excluded.expires_at').bind(cacheKey, JSON.stringify(payload), nowIso(), expiresAt).run();
  } catch { /* 0025 not applied in an older local fixture */ }
  return payload;
}

async function pageForm(request: Request, maxBytes = bodyLimit): Promise<URLSearchParams | null> {
  const body = await smallBody(request, 'application/x-www-form-urlencoded', maxBytes);
  return body === null ? null : new URLSearchParams(body);
}

function formNumber(form: URLSearchParams, key: string): number {
  const value = Number(form.get(key));
  if (!Number.isSafeInteger(value)) throw new Error(`${key} is invalid`);
  return value;
}

function sourceInputFromForm(form: URLSearchParams): SourceInput {
  const licenseStatus = form.get('licenseStatus')?.trim();
  const accessStatus = form.get('accessStatus')?.trim();
  return {
    sourceKey: form.get('sourceKey') ?? '', name: form.get('name') ?? '', baseUrl: form.get('baseUrl') ?? '',
    homepageUrl: form.get('homepageUrl') ?? '', lotteryId: form.get('lotteryId') ?? '', isEnabled: form.has('isEnabled') ? form.get('isEnabled') === '1' : true,
    requestTimeoutMs: form.has('requestTimeoutMs') ? formNumber(form, 'requestTimeoutMs') : undefined,
    concurrencyLimit: form.has('concurrencyLimit') ? formNumber(form, 'concurrencyLimit') : undefined,
    retryLimit: form.has('retryLimit') ? formNumber(form, 'retryLimit') : undefined,
    ...(licenseStatus ? { licenseStatus: licenseStatus as SourceInput['licenseStatus'] } : {}),
    ...(accessStatus ? { accessStatus } : {}),
  };
}

function columnInputFromForm(form: URLSearchParams): ColumnInput {
  const articleLimitMode = form.get('articleLimitMode') === 'auto' ? 'auto' : 'fixed';
  const imageLimitMode = form.get('imageLimitMode') === 'auto' ? 'auto' : 'fixed';
  return {
    columnKey: form.get('columnKey') ?? '', name: form.get('columnName') ?? '', listUrl: form.get('listUrl') ?? '',
    parsingRules: {
      articleLinkSelector: form.get('articleLinkSelector') ?? '', titleSelector: form.get('titleSelector') ?? '', bodySelector: form.get('bodySelector') ?? '',
    },
    schedule: {
      intervalMinutes: formNumber(form, 'intervalMinutes'), startTime: form.get('startTime') ?? '', endTime: form.get('endTime') ?? '', timezone: 'Asia/Shanghai',
      maxPages: form.has('maxPages') ? formNumber(form, 'maxPages') : 20,
      maxRequests: form.has('maxRequests') ? formNumber(form, 'maxRequests') : 500,
      timeBudgetSeconds: form.has('timeBudgetSeconds') ? formNumber(form, 'timeBudgetSeconds') : 600,
      maxImages: form.has('maxImages') ? formNumber(form, 'maxImages') : 100,
      maxArticles: form.has('maxArticles') ? formNumber(form, 'maxArticles') : 100,
    },
    articleLimit: formNumber(form, 'articleLimit'),
    imageLimit: formNumber(form, 'imageLimit'),
    articleLimitMode,
    imageLimitMode,
    autoScheduleEnabled: form.has('autoScheduleEnabled') && form.get('autoScheduleEnabled') === '1',
    isEnabled: form.has('isEnabled') ? form.get('isEnabled') === '1' : true,
  };
}

function bulkColumnInput(value: unknown): ColumnInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('bulk column item is invalid');
  const item = value as Record<string, unknown>;
  const textValue = (key: string): string => typeof item[key] === 'string' ? item[key] as string : '';
  return {
    columnKey: textValue('columnKey'), name: textValue('name'), listUrl: textValue('listUrl'),
    parsingRules: { articleLinkSelector: textValue('articleLinkSelector'), titleSelector: textValue('titleSelector'), bodySelector: textValue('bodySelector') },
    schedule: { intervalMinutes: 30, startTime: '08:00', endTime: '20:30', timezone: 'Asia/Shanghai', articleLimit: 1, imageLimit: 1,
      maxPages: 20, maxRequests: 500, timeBudgetSeconds: 600, maxImages: 100, maxArticles: 100, autoScheduleEnabled: false },
    articleLimit: 1, imageLimit: 1, articleLimitMode: 'auto', imageLimitMode: 'auto', autoScheduleEnabled: false, isEnabled: true,
  };
}

async function collectionPageMutation(request: Request, env: Env, path: string, origin: string, session: Awaited<ReturnType<typeof getAdminSession>>): Promise<Response | null> {
  if (request.method !== 'POST' || !session) return null;
  const isCollectionAction = path === '/admin/sources/create' || path === '/admin/schedule/control' || path === '/admin/schedule/comment-control' || path === '/admin/tasks/delete' || /\/admin\/(sources|columns|tasks)\/\d+\/(edit|columns\/create|columns\/bulk-create|run|enabled|cancel|retry|dispatch|delete|force-delete)$/.test(path);
  if (!isCollectionAction) return null;
  if (!hasTrustedRequestSource(request, origin)) return errorResponse('请求来源无效。', 403);
  const form = await pageForm(request, path.endsWith('/columns/bulk-create') ? 65536 : bodyLimit);
  if (!form || !await verifySessionCsrf(env, origin, session.tokenHash, form.get('csrf') ?? '')) return errorResponse('CSRF 校验失败，请刷新后台页面。', 403);
  try {
    if (path === '/admin/schedule/control') {
      const key = form.get('key') ?? '';
      const enabled = form.get('enabled') === '1';
      await setCollectionControl(env, key, enabled, session.username);
      return redirect('/admin/schedule');
    }
    if (path === '/admin/schedule/comment-control') {
      const enabled = form.get('enabled') === '1';
      await setCommentSchedulerControl(env, enabled, session.username);
      return redirect('/admin/schedule');
    }
    if (path === '/admin/sources/create') {
      await createSource(env, sourceInputFromForm(form));
      return redirect('/admin/sources');
    }
    const sourceEdit = path.match(/^\/admin\/sources\/(\d+)\/edit$/);
    if (sourceEdit) {
      await updateSource(env, Number(sourceEdit[1]), sourceInputFromForm(form));
      return redirect('/admin/sources');
    }
    const sourceColumnCreate = path.match(/^\/admin\/sources\/(\d+)\/columns\/create$/);
    if (sourceColumnCreate) {
      await createColumn(env, Number(sourceColumnCreate[1]), columnInputFromForm(form));
      return redirect('/admin/sources');
    }
    const sourceColumnBulkCreate = path.match(/^\/admin\/sources\/(\d+)\/columns\/bulk-create$/);
    if (sourceColumnBulkCreate) {
      const raw = form.get('columnsJson');
      if (!raw) return errorResponse('批量栏目数据为空。', 400);
      let parsed: unknown;
      try { parsed = JSON.parse(raw); } catch { return errorResponse('批量栏目 JSON 无效。', 400); }
      if (!Array.isArray(parsed)) return errorResponse('批量栏目必须是数组。', 400);
      const ids = await createColumns(env, Number(sourceColumnBulkCreate[1]), parsed.map(bulkColumnInput));
      return redirect(`/admin/sources?bulkCreated=${ids.length}`);
    }
    const columnEdit = path.match(/^\/admin\/columns\/(\d+)\/edit$/);
    if (columnEdit) {
      await updateColumn(env, Number(columnEdit[1]), columnInputFromForm(form));
      return redirect('/admin/sources');
    }
    const deleteSource = path.match(/^\/admin\/sources\/(\d+)\/delete$/);
    if (deleteSource) {
      const apiResponse = await handleCollectionAdminApi(new Request(new URL(`/api/admin/sources/${deleteSource[1]}`, request.url), { method: 'DELETE' }), env, `/api/admin/sources/${deleteSource[1]}`);
      if (!apiResponse || !apiResponse.ok) return errorResponse(await apiResponse?.text() || '来源删除失败。', apiResponse?.status ?? 400);
      return redirect('/admin/sources');
    }
    const deleteColumn = path.match(/^\/admin\/columns\/(\d+)\/delete$/);
    if (deleteColumn) {
      const apiResponse = await handleCollectionAdminApi(new Request(new URL(`/api/admin/columns/${deleteColumn[1]}`, request.url), { method: 'DELETE' }), env, `/api/admin/columns/${deleteColumn[1]}`);
      if (!apiResponse || !apiResponse.ok) return errorResponse(await apiResponse?.text() || '栏目删除失败。', apiResponse?.status ?? 400);
      return redirect('/admin/sources');
    }
    if (path === '/admin/tasks/delete') {
      const taskIds = form.getAll('taskId').map((value) => Number(value)).filter((value) => Number.isSafeInteger(value) && value > 0);
      const force = form.get('deleteMode') === 'force';
      const apiPath = force ? '/api/admin/tasks/force-delete' : '/api/admin/tasks/delete';
      const apiResponse = await handleCollectionAdminApi(new Request(new URL(apiPath, request.url), {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ taskIds }),
      }), env, apiPath);
      if (!apiResponse || !apiResponse.ok) return errorResponse(await apiResponse?.text() || '任务删除失败。', apiResponse?.status ?? 400);
      const result = await apiResponse.json() as { deleted?: number[]; skipped?: Array<unknown> };
      return redirect(`/admin/collection?deleted=${Number(result.deleted?.length ?? 0)}&skipped=${Number(result.skipped?.length ?? 0)}&mode=${force ? 'force' : 'safe'}`);
    }
    const apiPath = path.replace(/^\/admin\//, '/api/admin/');
    if (/^\/admin\/columns\/\d+\/run$/.test(path) || /^\/admin\/tasks\/\d+\/(cancel|retry|dispatch|delete|force-delete)$/.test(path)) {
      const apiResponse = await handleCollectionAdminApi(new Request(new URL(apiPath, request.url), { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }), env, apiPath);
      if (!apiResponse || !apiResponse.ok) return errorResponse(await apiResponse?.text() || '任务操作失败。', apiResponse?.status ?? 400);
      return redirect(path.includes('/tasks/') ? '/admin/collection' : '/admin/collection');
    }
    return null;
  } catch (error) {
    return errorResponse(error instanceof Error ? error.message : String(error), 400);
  }
}

export async function handleAdminPage(request: Request, env: Env, url: URL): Promise<Response> {
  let organizerPageUsage: ReturnType<typeof trackOrganizerPageUsage>['usage'] | undefined;
  const path = url.pathname.replace(/\/$/, '');
  const origin = trustedAdminOrigin(request, env);
  if (!origin) return errorResponse('后台访问地址无效。', 403);
  if (path === '/admin/style.css') return request.method === 'GET' ? adminStylesheet() : methodNotAllowed('GET');
  if (path === '/admin/app.js') return request.method === 'GET' ? adminScript() : methodNotAllowed('GET');
  if (path === '/admin/login') return handleLogin(request, env, origin);
  let session: Awaited<ReturnType<typeof getAdminSession>>;
  try {
    session = await getAdminSession(request, env);
  } catch (error) {
    console.error('admin_session_unavailable', error instanceof Error ? error.name : 'unknown');
    return loginPage(null, isD1ReadQuotaError(error)
      ? '后台会话暂时无法读取：D1读取额度已达到上限，请额度恢复后刷新。'
      : '后台会话暂时无法读取，请稍后刷新。', 503, { 'cache-control': 'no-store' });
  }
  if (path === '/admin/logout') {
    if (request.method !== 'POST') return methodNotAllowed('POST');
    if (!hasTrustedRequestSource(request, origin)) return errorResponse('请求来源无效。', 403);
    if (session) {
      const body = await smallBody(request, 'application/x-www-form-urlencoded');
      if (!body || !await verifySessionCsrf(env, origin, session.tokenHash, new URLSearchParams(body).get('csrf') ?? '')) {
        return errorResponse('CSRF 校验失败，请刷新后台页面。', 403);
      }
      await revokeAdminSession(env, session);
    }
    return redirect('/admin/login', clearAdminCookie(request, env));
  }
  if (!session) return request.method === 'GET' ? redirect('/admin/login', undefined, 302) : errorResponse('请先登录。', 401);
  if (path === '/admin/article-organizer/number-frequency-v2/export') {
    if (request.method !== 'GET') return methodNotAllowed('GET');
    const scope = url.searchParams.get('frequencyScope');
    if (scope !== 'front_six' && scope !== 'seventh' && scope !== 'all_7') return errorResponse('导出板块无效。', 400);
    let period: NumberFrequencyPeriod;
    try { period = numberFrequencyPeriodFromForm(url.searchParams); }
    catch { return errorResponse('请选择有效的统计日期和期号。', 400); }
    try {
      // Read the selected cache only. Never calculate, collect or persist on export.
      const { data, context } = await readNumberFrequencyForPage(env, url.searchParams);
      if (data.archiveDate !== period.archiveDate || data.issueNo !== period.issueNo || data.cacheState === 'not_run') return errorResponse('所选期号尚无可导出的统计缓存。', 409);
      if (data.cacheState !== 'ready' && data.cacheState !== 'completed_zero') return errorResponse('统计缓存读取失败，无法导出。', 503);
      const workbook = buildNumberFrequencyXlsx(data, context.numberAttributes, scope);
      const filename = '号码次数排序-' + period.archiveDate + '-' + String(period.issueNo).padStart(3, '0') + '.xlsx';
      return new Response(workbook, { headers: {
        'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'content-disposition': "attachment; filename=number-frequency-" + period.archiveDate + "-" + period.issueNo + ".xlsx; filename*=UTF-8''" + encodeURIComponent(filename),
        'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff',
      } });
    } catch (error) {
      console.error('number_frequency_export_failed', error instanceof Error ? error.name : 'unknown');
      return errorResponse('统计缓存不完整或暂时无法导出，请刷新后重试。', 503);
    }
  }
  if (path === '/admin/settings/github-preflight') {
    if (request.method !== 'POST') return methodNotAllowed('POST');
    if (!hasTrustedRequestSource(request, origin)) return errorResponse('请求来源无效。', 403);
    const body = await smallBody(request, 'application/x-www-form-urlencoded');
    const csrf = new URLSearchParams(body ?? '').get('csrf') ?? '';
    if (!await verifySessionCsrf(env, origin, session.tokenHash, csrf)) return errorResponse('CSRF 校验失败，请刷新后台页面。', 403);
    const result = await adminGitHubPreflight(env);
    const page = adminModules.find((entry) => entry.path === '/admin/settings')!;
    return adminPage(page, session, env.SCHEDULED_JOBS_ENABLED === 'true', beijingDate(), settingsContent(session, csrf, result), csrf);
  }
  const collectionMutation = await collectionPageMutation(request, env, path, origin, session);
  if (collectionMutation) return collectionMutation;
  if (path === '/admin/issues/diagnostics') {
    if (request.method !== 'GET') return methodNotAllowed('GET');
    return jsonResponse(await probeDrawFeeds({ latestUrl: env.CURRENT_ISSUE_API_URL }), 200, { 'cache-control': 'private, no-store' });
  }
  if (path === '/admin/issues/recheck') {
    if (request.method !== 'POST') return methodNotAllowed('POST');
    if (!hasTrustedRequestSource(request, origin)) return errorResponse('请求来源无效。', 403);
    const body = await smallBody(request, 'application/x-www-form-urlencoded');
    const form = new URLSearchParams(body ?? '');
    if (!await verifySessionCsrf(env, origin, session.tokenHash, form.get('csrf') ?? '')) return errorResponse('CSRF 校验失败，请刷新后台页面。', 403);
    const mode = form.get('mode') ?? 'start';
    const scope = mode === 'continue' || mode === 'retry' ? parseDrawRecheckScope(form.get('scope')) : null;
    const before = mode === 'next' ? parseDrawRecheckScope(form.get('before')) : null;
    if (!['start', 'next', 'continue', 'retry'].includes(mode)
      || (mode === 'continue' || mode === 'retry') && !scope
      || mode === 'next' && before?.length !== 1) return errorResponse('核对范围无效，请重新选择。', 400);
    const started = new Date().toISOString();
    const tracker = createD1UsageTracker(env.DB);
    let status = 'failed';
    let detail: Record<string, unknown> = {};
    let selected = scope ?? [];
    try {
      if (!form.has('mode') && form.has('issueYear')) {
        const year = form.get('issueYear'), no = form.get('issueNo'), cursor = form.get('afterRecordId') ?? '0';
        if (!year || !/^\d{4}$/u.test(year) || !no || !/^\d{1,4}$/u.test(no) || !/^\d{1,15}$/u.test(cursor)
          || Number(year) < 2000 || Number(year) > 2100 || Number(no) < 1) return errorResponse('期号或游标无效。', 400);
        const result = await recheckStoredDrawPage(tracker.db, { issueYear: Number(year), issueNo: Number(no) }, Number(cursor));
        status = result.retry ? 'failed' : result.hasMore ? 'partial' : 'completed';
        detail = { issueYear: Number(year), issueNo: Number(no), updated: result.summary.updated,
          supplementalUpdated: result.summary.supplementalUpdated, hasMore: result.hasMore };
        const usage = summarizeD1Usage(tracker.results);
        const summary = `本页历史更新 ${result.summary.updated} 条，补充核对 ${result.summary.supplementalUpdated} 条；D1读取 ${usage.rowsRead} 行、写入 ${usage.rowsWritten} 行。${result.retry ? '请从原游标重试。' : result.hasMore ? '请继续下一页。' : '本轮游标遍历结束。'}`;
        return redirect(`/admin/issues?${new URLSearchParams({ drawRecheck: summary, recheckYear: year, recheckIssue: no,
          recheckAfter: String(result.nextAfterRecordId ?? 0) })}`);
      }
      const olderThan = before?.[0];
      if (!scope) {
        const rows = await tracker.db.prepare(`SELECT issue_year AS issueYear,issue_no AS issueNo FROM issues
          WHERE lottery_id=? AND issue_year BETWEEN 2000 AND 2100 AND issue_no BETWEEN 1 AND 9999
          ${olderThan ? 'AND (issue_year<? OR (issue_year=? AND issue_no<?))' : ''}
          ORDER BY issue_year DESC,issue_no DESC LIMIT 11`).bind(LOTTERY_ID,
          ...(olderThan ? [olderThan.issueYear, olderThan.issueYear, olderThan.issueNo] : []))
          .all<DrawRecheckIdentity>();
        selected = (rows.results ?? []).slice(0, 10);
      }
      const oldest = selected.at(-1);
      const older = oldest ? await tracker.db.prepare(`SELECT 1 AS found FROM issues WHERE lottery_id=?
        AND issue_year BETWEEN 2000 AND 2100 AND issue_no BETWEEN 1 AND 9999
        AND (issue_year<? OR (issue_year=? AND issue_no<?)) LIMIT 1`)
        .bind(LOTTERY_ID, oldest.issueYear, oldest.issueYear, oldest.issueNo).all<{ found: number }>() : null;
      const hasOlder = Boolean(older?.results?.length);
      const result = await recheckStoredDraws(tracker.db, selected, mode !== 'continue');
      const progress = result as typeof result & {
        processedRecords?: number; pendingRecords?: boolean; remainingIssues?: number;
        failedRecords?: number; failedIssues?: number; nextCursor?: string | null;
      };
      const pending = typeof progress.pendingRecords === 'boolean' ? progress.pendingRecords : null;
      const failed = typeof progress.failedRecords === 'number' ? progress.failedRecords : null;
      const failedIssues = typeof progress.failedIssues === 'number' ? progress.failedIssues : null;
      status = (failed !== null && failed > 0) || (failedIssues !== null && failedIssues > 0)
        ? 'failed' : pending === false && failed === 0 && failedIssues === 0 ? 'completed' : 'partial';
      detail = { checkedIssues: result.checkedIssues, skippedIssues: result.skippedIssues, updated: result.updated,
        corroboratedIssues: result.corroboratedIssues, conflictingCorroborationIssues: result.conflictingCorroborationIssues,
        processedRecords: progress.processedRecords, pendingRecords: pending, remainingIssues: progress.remainingIssues,
        failedRecords: failed, failedIssues: progress.failedIssues, hasMore: pending === true || hasOlder };
      const usage = summarizeD1Usage(tracker.results);
      const summary = `已核对 ${result.checkedIssues} 期，跳过 ${result.skippedIssues} 期；历史更新 ${result.updated} 条，补充核对 ${result.supplementalUpdated} 条（暂比对 ${result.provisionalUpdated} 条），公开网页交叉核对一致 ${result.corroboratedIssues} 期、冲突 ${result.conflictingCorroborationIssues} 期、未确认 ${result.unknownCorroborationIssues} 期，补齐年份 ${result.identityBackfilled} 条、身份冲突 ${result.identityCollisions} 条、年份未确认 ${result.unresolvedLegacyRecords} 条；D1读取 ${usage.rowsRead} 行、写入 ${usage.rowsWritten} 行。`;
      const params = new URLSearchParams({ drawRecheck: summary, drawRecheckPending: pending === null ? 'unknown' : String(pending),
        drawRecheckFailed: failed === null ? 'unknown' : String(failed),
        drawRecheckScope: selected.map(drawRecheckKey).join(','), drawRecheckOlder: hasOlder && oldest ? drawRecheckKey(oldest) : '' });
      if (progress.processedRecords != null) params.set('drawRecheckProcessed', String(progress.processedRecords));
      if (progress.remainingIssues != null) params.set('drawRecheckRemaining', String(progress.remainingIssues));
      if (progress.failedIssues != null) params.set('drawRecheckFailedIssues', String(progress.failedIssues));
      if (typeof progress.nextCursor === 'string') params.set('drawRecheckCursor', progress.nextCursor.slice(0, 80));
      return redirect(`/admin/issues?${params}`);
    } catch (error) {
      const reason = error instanceof Error && error.message === 'draw_recheck_record_retry'
        ? '记录处理出现冲突或失败，续跑已停止。请等待退避后手动重试。'
        : '已保存开奖核对失败，续跑已停止。请检查数据及迁移状态后重试。';
      const params = new URLSearchParams({ drawRecheckError: reason });
      if (selected.length) params.set('drawRecheckScope', selected.map(drawRecheckKey).join(','));
      return redirect(`/admin/issues?${params}`);
    } finally {
      await recordResourceUsage(env, 'lottery.draw.recheck', tracker.results, started, status, detail);
    }
  }
  if (path === '/admin/issues/sync') {
    if (request.method !== 'POST') return methodNotAllowed('POST');
    if (!hasTrustedRequestSource(request, origin)) return errorResponse('请求来源无效。', 403);
    const body = await smallBody(request, 'application/x-www-form-urlencoded');
    const form = new URLSearchParams(body ?? '');
    if (!await verifySessionCsrf(env, origin, session.tokenHash, form.get('csrf') ?? '')) return errorResponse('CSRF 校验失败，请刷新后台页面。', 403);
    try {
      const result = await syncLotteryDraws(env, new Date());
      const summary = `${result.status === 'completed' ? '完成' : '部分完成'}，最近 ${result.latestIssue}，新增 ${result.inserted} 条，未变化 ${result.unchanged} 条，冲突 ${result.conflicts} 条；匹配历史记录 ${result.verificationMatched} 条，核对更新 ${result.verificationUpdated} 条，暂比对 ${result.provisionalUpdated} 条，其他补充核对 ${result.supplementalUpdated - result.provisionalUpdated} 条，匹配后跳过 ${result.verificationSkipped} 条，年份未确认 ${result.unresolvedLegacyRecords} 条${result.sourceVerified !== true ? '，开奖来源尚未标记核验' : ''}；D1 读取 ${result.rowsRead} 行、写入 ${result.rowsWritten} 行，${result.durationMs} 毫秒${result.errors.length ? '，错误 ' + result.errors.join('、') : ''}`;
      const query = new URLSearchParams({ drawSync: summary });
      if (result.recheckContinuation) {
        query.set('recheckYear', String(result.recheckContinuation.issueYear));
        query.set('recheckIssue', String(result.recheckContinuation.issueNo));
        query.set('recheckAfter', String(result.recheckContinuation.afterRecordId));
      }
      return redirect(`/admin/issues?${query}`);
    } catch (error) {
        const rawMessage = error instanceof Error ? error.message : '';
        const message = /^draw_[a-z0-9_]+$/u.test(rawMessage) ? rawMessage : '开奖源或数据库请求失败';
      return redirect(`/admin/issues?${new URLSearchParams({ drawSyncError: message.slice(0, 300) })}`);
    }
  }
  if (path === '/admin/issues/import') {
    if (request.method !== 'POST') return methodNotAllowed('POST');
    if (!hasTrustedRequestSource(request, origin)) return errorResponse('请求来源无效。', 403);
    const body = await smallBody(request, 'application/x-www-form-urlencoded', 64 * 1024);
    const form = new URLSearchParams(body ?? '');
    if (!await verifySessionCsrf(env, origin, session.tokenHash, form.get('csrf') ?? '')) return errorResponse('CSRF 校验失败，请刷新后台页面。', 403);
    const imported = parseManualDrawImport(form.get('payload') ?? '');
    const errors = [...imported.errors];
    if (imported.rows.length > 100) return errorResponse('单次人工导入最多处理100条，请分批导入。', 400);
    let manualDrawRule: Awaited<ReturnType<typeof readOrganizerRuleYearControl>> | undefined;
    try { manualDrawRule = await readOrganizerRuleYearControl(env); } catch { /* legacy databases may not have the rule library yet */ }
    const affected: Array<{ issueNo: number; issueYear: number }> = [];
    let importedCount = 0;
    for (const row of imported.rows) {
      const issueNo = Number(row.issueNo);
      const drawDate = typeof row.drawDate === 'string' ? row.drawDate.trim() : '';
      const issueYear = Number(row.issueYear ?? drawDate.slice(0, 4));
      const parsed = parseDrawNumbersJson(row.numbersJson);
      const status = String(row.status ?? 'confirmed');
      if (!Number.isSafeInteger(issueNo) || issueNo <= 0 || !drawDate || status !== 'confirmed' || parsed.status !== 'confirmed' || !parsed.positioned) {
        errors.push(`第${issueNo || '?'}期缺少可靠日期或严格7位开奖号码，已跳过`);
        continue;
      }
      try {
        const rule = manualDrawRule ? resolveOrganizerRulePeriod(manualDrawRule, { issueYear, issueNo, effectiveDate: drawDate }) : undefined;
        const result = await persistDrawResult(env.DB, { lotteryId: LOTTERY_ID, issueNo, issueYear, drawDate,
          numbers: parsed.orderedNumbers, source: 'manual:admin', ruleYear: rule?.ruleYear, ruleVersion: rule?.ruleVersion });
        if (result.status === 'conflict') errors.push(`第${issueNo}期与已保存开奖冲突，未覆盖`);
        else {
          if (result.status === 'inserted') importedCount++;
          affected.push({ issueNo, issueYear });
        }
      } catch {
        errors.push(`第${issueNo}期保存失败，请检查年份及日期`);
      }
    }
    if (affected.length) await reverifyAffectedDraws(env.DB, affected);
    const params = new URLSearchParams({ imported: String(importedCount), failed: String(errors.length) });
    if (errors.length) params.set('error', errors.slice(0, 3).join('；'));
    return redirect(`/admin/issues?${params.toString()}`);
  }
  if (path === '/admin/article-organizer/run' || path === '/admin/article-organizer/ten-plus/run' || path === '/admin/article-organizer/ten-plus/verify' || path === '/admin/article-organizer/number-frequency-v2' || path === '/admin/article-organizer/rule-impact/run' || path === '/admin/article-organizer/clear' || path === '/admin/article-organizer/delete' || path === '/admin/article-organizer/rules' || path === '/admin/article-organizer/rule-catalog' || path === '/admin/article-organizer/rule-value' || path === '/admin/article-organizer/rule-year' || path === '/admin/article-organizer/five-elements-import' || path === '/admin/article-organizer/five-elements-enable' || path === '/admin/article-organizer/automatic' || path === '/admin/article-organizer/snapshot-backfill' || path === '/admin/article-organizer/legacy-rule-review') {
    if (request.method !== 'POST') return methodNotAllowed('POST');
    if (!hasTrustedRequestSource(request, origin)) return errorResponse('请求来源无效。', 403);
    const body = await smallBody(request, 'application/x-www-form-urlencoded');
    const form = new URLSearchParams(body ?? '');
    if (!await verifySessionCsrf(env, origin, session.tokenHash, form.get('csrf') ?? '')) return errorResponse('CSRF 校验失败，请刷新后台页面。', 403);
    try {
      if (path === '/admin/article-organizer/number-frequency-v2') {
        const archiveDate = (form.get('archiveDate') ?? '').trim();
        const issueNo = Number(form.get('issueNo') ?? 0);
        const scope = form.get('frequencyScope') ?? '';
        const action = form.get('action') ?? '';
        const validScope = scope === 'front_six' || scope === 'seventh' || scope === 'all_7';
        const validAction = action === 'run' || action === 'rerun';
        const parsedDate = /^\d{4}-\d{2}-\d{2}$/u.test(archiveDate) ? new Date(`${archiveDate}T00:00:00Z`) : null;
        const validDate = Boolean(parsedDate && Number.isFinite(parsedDate.getTime()) && parsedDate.toISOString().slice(0, 10) === archiveDate);
        const validIssue = Number.isSafeInteger(issueNo) && issueNo >= 1 && issueNo <= 9999;
        const idempotencyKey = `${archiveDate}:${issueNo}:${scope}`;
        if (!validDate || !validIssue || !validScope || !validAction || (form.get('idempotencyKey') ?? '') !== idempotencyKey) {
          return redirect(`/admin/article-organizer?tab=frequency&frequencyScope=${encodeURIComponent(validScope ? scope : 'front_six')}&numberFrequencyV2=invalid`);
        }
        const tracker = createD1UsageTracker(env.DB);
        const started = new Date().toISOString();
        let status = 'failed';
        try {
          const period = { archiveDate, issueNo };
          const archive = await readNumberFrequencyArchiveRows(tracker.db, period);
          const baseParams = new URLSearchParams({ tab: 'frequency', frequencyScope: scope, archiveDate, issueNo: String(issueNo) });
          if (archive.rows.length === 0) {
            baseParams.set('numberFrequencyV2', 'not_found');
            baseParams.set('numberFrequencyV2Reason', 'archive_not_found');
            return redirect(`/admin/article-organizer?${baseParams}`);
          }
          const cached = await readNumberFrequencyReadModel(tracker.db, period);
          const allowed = action === 'run'
            ? cached.cacheState === 'not_run'
            : cached.cacheState === 'ready' || cached.cacheState === 'completed_zero';
          if (!allowed) {
            baseParams.set('numberFrequencyV2', 'blocked');
            baseParams.set('numberFrequencyV2Reason', cached.cacheState === 'read_error' ? 'cache_read_error' : 'cache_state');
            return redirect(`/admin/article-organizer?${baseParams}`);
          }
          const result = await runNumberFrequencyForPeriod({ DB: tracker.db }, period, archive);
          status = 'completed';
          const params = new URLSearchParams({ tab: 'frequency', frequencyScope: scope, archiveDate, issueNo: String(issueNo), numberFrequencyV2: 'completed', archiveArticles: String(result.result.archiveArticleCount), participating: String(result.result.participatingArticleCount), skipped: String(result.result.skippedArticleCount) });
          return redirect(`/admin/article-organizer?${params}`);
        } finally {
          await recordResourceUsage(env, 'article.organizer.number_frequency_v2', tracker.results, started, status, {
            archiveDate, issueNo, scope, action, idempotencyKey, provider: 'ten_plus_archive_v2',
          });
        }
      }
      if (path === '/admin/article-organizer/ten-plus/run' || path === '/admin/article-organizer/ten-plus/verify') {
        const selection = parseTenPlusIssueSelection(form);
        if (!selection) return errorResponse('年度、期号或归档日期无效，请核对所选年度、期号和归档日期。', 400);
        const { issueYear, issueNo, archiveDate } = selection;
        const tracker = createD1UsageTracker(env.DB);
        const started = new Date().toISOString();
        let status = 'failed';
        try {
          // A first-time organization creates this period's archive from
          // already collected source rows. Existing archive rows are a
          // prerequisite for verification only, never for creating them.
          if (path === '/admin/article-organizer/ten-plus/run') {
            const result = await syncTenPlusArchiveForIssue(tracker.db, selection);
            const runState = !result.available ? 'failed' : result.scanned === 0 ? 'not_found' : 'completed';
            status = runState === 'completed' ? 'completed' : 'failed';
            const params = new URLSearchParams({ tab: 'full-ten', issueYear: String(issueYear), issueNo: String(issueNo), archiveDate,
              tenPlusRun: runState, scanned: String(result.scanned), archived: String(result.archived), changed: String(result.changed), skipped: String(result.skipped) });
            if (runState === 'not_found') params.set('tenPlusRunReason', 'ten_plus_source_not_found');
            return redirect(`/admin/article-organizer?${params}`);
          }
          const archive = await tracker.db.prepare(`SELECT COUNT(*) AS count
            FROM article_organizer_ten_plus_archive
            WHERE current_issue_no=? AND archive_date=? AND CAST(substr(archive_date,1,4) AS INTEGER)=?`)
            .bind(issueNo, archiveDate, issueYear).first<{ count: number }>();
          if (Number(archive?.count ?? 0) < 1) {
            const params = new URLSearchParams({ tab: 'full-ten', issueYear: String(issueYear), issueNo: String(issueNo), archiveDate,
              tenPlusVerify: 'failed', tenPlusVerifyReason: 'ten_plus_archive_not_found' });
            return redirect(`/admin/article-organizer?${params}`);
          }
          // Pass the selected annual identity through to the verifier. A
          // bare issue number is ambiguous at a year boundary (for example,
          // 2026/365 versus a later year's issue 365).
          const result = await verifyTenPlusArchiveForIssue(tracker.db, {
            issueYear,
            issueNo,
            archiveDate,
            issueKey: `${issueYear}-${String(issueNo).padStart(3, '0')}`,
          });
          status = result.available ? 'completed' : 'failed';
          const params = new URLSearchParams({ tab: 'full-ten', issueYear: String(issueYear), issueNo: String(issueNo), archiveDate,
            tenPlusVerify: result.available ? 'completed' : 'failed', scanned: String(result.scanned), checked: String(result.checked), hits: String(result.hits), misses: String(result.misses), provisional: String(result.provisional), pending: String(result.pending), unchanged: String(result.unchanged), updated: String(result.updated) });
          if (result.scanned === 0) params.set('tenPlusVerifyReason', 'ten_plus_archive_empty');
          return redirect(`/admin/article-organizer?${params}`);
        } finally {
          await recordResourceUsage(env, path.endsWith('/verify') ? 'article.organizer.ten_plus.verify' : 'article.organizer.ten_plus.run', tracker.results, started, status, { issueYear, issueNo, archiveDate });
        }
      }
      if (path === '/admin/article-organizer/rule-impact/run') {
        try {
          const result = await processOrganizerRuleImpactBatch(env);
          if (request.headers.get('accept')?.includes('application/json')) {
            return Response.json(result, { status: result.completed ? 200 : 503,
              headers: { 'cache-control': 'private, no-store' } });
          }
          const params = new URLSearchParams({ tab: 'rules', impactRun: result.completed ? 'completed' : 'failed',
            phase: result.phase, processedSeries: String(result.processedSeries), pending: result.pending ? '1' : '0' });
          if (result.error) params.set('error', result.error);
          return redirect(`/admin/article-organizer?${params}`);
        } catch (error) {
          console.error('organizer_rule_impact_run_failed', error);
          if (request.headers.get('accept')?.includes('application/json')) {
            return Response.json({ error: '规则处理失败，游标已保留。' }, { status: 503,
              headers: { 'cache-control': 'private, no-store' } });
          }
          return redirect('/admin/article-organizer?tab=rules&impactRun=failed&pending=1&error=' +
            encodeURIComponent('规则处理失败，游标已保留，请稍后重试。'));
        }
      }
      if (path === '/admin/article-organizer/legacy-rule-review') {
        const afterSeriesId = Number(form.get('afterSeriesId') ?? 0);
        if (!Number.isSafeInteger(afterSeriesId) || afterSeriesId < 0) return errorResponse('系列游标无效。', 400);
        const tracker = createD1UsageTracker(env.DB), started = new Date().toISOString();
        let status = 'failed';
        try {
          const result = await reviewLegacyOrganizerRules({ ...env, DB: tracker.db }, { afterSeriesId, limit: 100, actor: session.username });
          status = 'completed';
          if (result.updated) invalidateOrganizerReadCache(env.DB);
          const params = new URLSearchParams({ tab: 'rules', legacyReviewed: '1', scanned: String(result.scanned), updated: String(result.updated), skipped: String(result.skipped) });
          if (result.hasMore && result.nextCursor != null) params.set('nextCursor', String(result.nextCursor));
          return redirect(`/admin/article-organizer?${params}`);
        } finally { await recordResourceUsage(env, 'article.organizer.legacy_rule_review', tracker.results, started, status); }
      }
      if (path === '/admin/article-organizer/run') {
        const requestedMode = form.get('mode');
        const mode = requestedMode === 'reprocess' || requestedMode === 'targeted' || requestedMode === 'repair' ? requestedMode : 'manual';
        const wantsJson = requestedMode === 'manual' && request.headers.get('accept')?.includes('application/json');
        let result: Awaited<ReturnType<typeof organizeArticles>>;
        try {
          result = requestedMode === 'manual' && form.get('catchUp') === '1'
            ? await organizeArticles(env, mode, { catchUp: true }) : await organizeArticles(env, mode);
        } catch (error) {
          if (!wantsJson) throw error;
          console.error('organizer_manual_run_failed', error instanceof Error ? error.name : 'unknown');
          return jsonResponse({ completed: false, pending: false, error: '文章整理请求失败，请刷新状态后重试。' }, 503,
            { 'cache-control': 'private, no-store' });
        }
        const catchUp = requestedMode === 'manual' && form.get('catchUp') === '1';
        const pending = mode === 'manual' && result.pending === true && result.error ===
          (catchUp ? 'article_organizer_catchup_pending' : 'article_organizer_rollover_pending');
        if (wantsJson) {
          return jsonResponse(result, result.completed || pending ? 200 : 503, { 'cache-control': 'private, no-store' });
        }
        const params = new URLSearchParams({ tab: 'overview', run: result.completed ? 'completed' : pending ? 'pending' : 'failed' });
        if (pending && catchUp) params.set('catchUp', '1');
        if (result.error) params.set('error', result.error);
        return redirect(`/admin/article-organizer?${params.toString()}`);
      }
      if (path === '/admin/article-organizer/clear') {
        if (form.get('confirmed') !== 'yes') return errorResponse('请确认清空整理数据。', 400);
        await clearOrganizerData(env, session.username);
        return redirect('/admin/article-organizer?tab=overview&cleared=1');
      }
      if (path === '/admin/article-organizer/delete') {
        const ids = form.getAll('seriesId').map((value) => Number(value)).filter((value) => Number.isSafeInteger(value) && value > 0);
        const deleted = await deleteOrganizerSeries(env, ids, session.username);
        return redirect(`/admin/article-organizer?tab=overview&deleted=${deleted}`);
      }
      if (path === '/admin/article-organizer/automatic') {
        await setOrganizerAutomaticSetting(env, form.get('enabled') === '1', session.username);
        return redirect('/admin/article-organizer?tab=settings&automaticSaved=1');
      }
      if (path === '/admin/article-organizer/snapshot-backfill') {
        const requestedBatchSize = Number(form.get('batchSize') ?? 8);
        const batchSize = Number.isSafeInteger(requestedBatchSize) && requestedBatchSize >= 1 && requestedBatchSize <= 48 ? requestedBatchSize : 8;
        const result = await backfillOrganizerEvidenceSnapshots(env, { batchSize, maxBatches: batchSize >= 48 ? 8 : 1 });
        const returnTab = form.get('returnTab') === 'backfill' ? 'backfill' : 'settings';
        const params = new URLSearchParams({
          tab: returnTab, snapshotBackfill: '1', status: result.status, runId: result.runId,
          attempted: String(result.attempted), inserted: String(result.inserted), hasMore: result.hasMore ? '1' : '0',
          existingSnapshots: String(result.existingSnapshots), unavailableRecords: String(result.unavailableRecordCount),
          pending: result.status === 'failed' || result.pending == null ? 'unknown' : String(result.pending),
          rowsRead: String(result.rowsRead), rowsWritten: String(result.rowsWritten),
        });
        if (result.error) params.set('error', result.error);
        return redirect(`/admin/article-organizer?${params.toString()}`);
      }
      if (path === '/admin/article-organizer/rule-catalog') {
        const action = form.get('action') ?? 'save';
        const ruleId = Number(form.get('ruleId') ?? 0) || undefined;
        if (action === 'enable' || action === 'disable') {
          await setOrganizerRuleCatalogEnabled(env, Number(ruleId ?? 0), action === 'enable', session.username);
        } else {
          const status = form.get('verificationStatus') === 'verified' ? 'verified' : form.get('verificationStatus') === 'disabled' ? 'disabled' : 'pending_review';
          const kind = form.get('kind') === 'fixed' || form.get('kind') === 'annual' ? form.get('kind') : 'source_custom';
          await upsertOrganizerRuleCatalog(env, {
            id: ruleId, ruleKey: form.get('ruleKey') ?? '', categoryKey: form.get('categoryKey') ?? '', name: form.get('name') ?? '',
            kind: kind as RuleCatalogEntry['kind'], verificationStatus: status, isEnabled: form.get('isEnabled') === '1',
            version: form.get('version') ?? 'v1', sourceReference: form.get('sourceReference') ?? '', notes: form.get('notes') ?? '',
          }, session.username);
        }
        return redirect('/admin/article-organizer?tab=rules&ruleCatalog=saved');
      }
      if (path === '/admin/article-organizer/five-elements-import') {
        const year = Number(form.get('year'));
        if (year !== 2026 && year !== 2027) return errorResponse('不支持的历史五行年度。', 400);
        await importHistoricalFiveElementsCandidates(env, { year, confirmation: form.get('confirmation') ?? '', actor: session.username });
        return redirect(`/admin/article-organizer?tab=rules&ruleYear=${year}&fiveImported=1`);
      }
      if (path === '/admin/article-organizer/five-elements-enable') {
        const tracker = createD1UsageTracker(env.DB), started = new Date().toISOString();
        let status = 'failed';
        try {
          await enableOrganizerFiveElementsForYear({ ...env, DB: tracker.db }, {
            year: Number(form.get('year') ?? 0), actor: session.username,
          });
          status = 'completed';
          invalidateOrganizerReadCache(env.DB);
        } finally {
          await recordResourceUsage(env, 'article.organizer.five_elements_activation', tracker.results, started, status);
        }
        return redirect(`/admin/article-organizer?tab=rules&ruleYear=${Number(form.get('year'))}&fiveEnabled=1`);
      }
      if (path === '/admin/article-organizer/rule-value') {
        const status = form.get('verificationStatus') === 'verified' ? 'verified' : form.get('verificationStatus') === 'disabled' ? 'disabled' : 'pending_review';
        const numeric = (name: string): number | undefined => { const value = Number(form.get(name) ?? ''); return Number.isSafeInteger(value) && value > 0 ? value : undefined; };
        await upsertOrganizerRuleValue(env, {
          id: numeric('valueId'), ruleId: numeric('ruleId') ?? 0, year: numeric('year'), issueFrom: numeric('issueFrom'), issueTo: numeric('issueTo'),
          dateFrom: form.get('dateFrom') ?? undefined, dateTo: form.get('dateTo') ?? undefined, number: numeric('number'), value: form.get('value') ?? '',
          sourceKey: form.get('sourceKey') ?? undefined,
          verificationStatus: status, sourceReference: form.get('sourceReference') ?? '', notes: form.get('notes') ?? '',
        }, session.username);
        const year = numeric('year');
        return redirect('/admin/article-organizer?tab=rules&ruleValue=saved' + (year ? `&ruleYear=${year}` : ''));
      }
      if (path === '/admin/article-organizer/rule-year') {
        const action = form.get('action') ?? 'switch';
        const effectiveIssue = Number(form.get('effectiveIssue') ?? 0);
        const effectiveIssueYear = Number(form.get('effectiveIssueYear') ?? 0);
        if (!Number.isSafeInteger(effectiveIssueYear) || effectiveIssueYear < 2000 || effectiveIssueYear > 2100
          || !Number.isSafeInteger(effectiveIssue) || effectiveIssue < 1 || effectiveIssue > 9999) return errorResponse('请指定有效的开奖年度和生效期号。', 400);
        if (action === 'restore') {
          await restoreOrganizerManualRuleYear(env, Number(form.get('historyId') ?? 0), session.username, { issueYear: effectiveIssueYear, issueNo: effectiveIssue });
        } else if (action === 'switch') {
          const year = Number(form.get('year') ?? 0);
          await setOrganizerManualRuleYear(env, { year, effectiveIssue, effectiveIssueYear, actor: session.username });
        } else return errorResponse('无效的年度规则操作。', 400);
        return redirect('/admin/article-organizer?tab=rules&ruleYearSaved=1');
      }
      if (form.get('action') === 'disable' || form.get('action') === 'enable') {
        await setOrganizerRuleEnabled(env, Number(form.get('ruleId') ?? 0), form.get('action') === 'enable', session.username);
        return redirect('/admin/article-organizer?tab=rules&rule=saved');
      }
      const ruleType = form.get('ruleType') === 'title_alias' ? 'title_alias' : 'gameplay_alias';
      const verificationStatus = form.get('verificationStatus') === 'verified' ? 'verified' : form.get('verificationStatus') === 'disabled' ? 'disabled' : 'pending_review';
      await upsertOrganizerRule(env, { id: Number(form.get('ruleId') ?? 0) || undefined, ruleType, ruleScope: form.get('ruleScope') ?? 'custom', verificationStatus, pattern: form.get('pattern') ?? '', replacement: form.get('replacement') ?? '', gameplay: form.get('gameplay') ?? undefined }, session.username);
      return redirect('/admin/article-organizer?tab=rules&rule=saved');
    } catch (error) {
      return errorResponse(error instanceof Error ? error.message : String(error), 400);
    }
  }
  if (path === '/admin/comments/cleanup/preview') {
    if (request.method !== 'POST') return methodNotAllowed('POST');
    if (!hasTrustedRequestSource(request, origin)) return errorResponse('请求来源无效。', 403);
    const body = await smallBody(request, 'application/x-www-form-urlencoded');
    const form = new URLSearchParams(body ?? '');
    if (!await verifySessionCsrf(env, origin, session.tokenHash, form.get('csrf') ?? '')) return errorResponse('CSRF 校验失败，请刷新后台页面。', 403);
    const result = await previewCommentCleanup(env, form.get('startDate') ?? '', form.get('endDate') ?? '', session.username, form.get('reason') ?? '');
    return redirect(`/admin/comments?cleanupId=${encodeURIComponent(result.cleanupId)}`);
  }
  if (path === '/admin/comments/cleanup/execute') {
    if (request.method !== 'POST') return methodNotAllowed('POST');
    if (!hasTrustedRequestSource(request, origin)) return errorResponse('请求来源无效。', 403);
    const body = await smallBody(request, 'application/x-www-form-urlencoded');
    const form = new URLSearchParams(body ?? '');
    if (!await verifySessionCsrf(env, origin, session.tokenHash, form.get('csrf') ?? '')) return errorResponse('CSRF 校验失败，请刷新后台页面。', 403);
    if (form.get('confirmed') !== 'yes') return errorResponse('请确认物理删除评论。', 400);
    const cleanupId = form.get('cleanupId') ?? '';
    const result = await executeCommentCleanup(env, cleanupId, session.username);
    return redirect(`/admin/comments?cleanupId=${encodeURIComponent(result.cleanupId)}&cleanupDone=1`);
  }
  if (path === '/admin/comments/retention') {
    if (request.method !== 'POST') return methodNotAllowed('POST');
    if (!hasTrustedRequestSource(request, origin)) return errorResponse('请求来源无效。', 403);
    const body = await smallBody(request, 'application/x-www-form-urlencoded');
    const form = new URLSearchParams(body ?? '');
    if (!await verifySessionCsrf(env, origin, session.tokenHash, form.get('csrf') ?? '')) return errorResponse('CSRF 校验失败，请刷新后台页面。', 403);
    await setCommentRetentionSettings(env, session.username, { enabled: form.get('enabled') === '1', retentionDays: Number(form.get('retentionDays') ?? 4) });
    return redirect('/admin/comments?retentionSaved=1');
  }
  if (path === '/admin/comments/sync') {
    if (request.method !== 'POST') return methodNotAllowed('POST');
    if (!hasTrustedRequestSource(request, origin)) return errorResponse('请求来源无效。', 403);
    const body = await smallBody(request, 'application/x-www-form-urlencoded');
    const form = new URLSearchParams(body ?? '');
    if (!await verifySessionCsrf(env, origin, session.tokenHash, form.get('csrf') ?? '')) return errorResponse('CSRF 校验失败，请刷新后台页面。', 403);
    try {
      const target = parseCommentRunnerTarget(form.get('commentColumn'));
      await dispatchCommentRunner(env, target.sourceId, target.columnId);
      return redirect('/admin/comments?sync=queued');
    } catch (error) {
      const message = error instanceof Error ? error.message : 'comment_runner_dispatch_failed';
      return redirect(`/admin/comments?${new URLSearchParams({ sync: 'failed', error: message })}`);
    }
  }
  if (path === '/admin/comments/sync/reset-cursor') {
    if (request.method !== 'POST') return methodNotAllowed('POST');
    if (!hasTrustedRequestSource(request, origin)) return errorResponse('请求来源无效。', 403);
    const body = await smallBody(request, 'application/x-www-form-urlencoded');
    const form = new URLSearchParams(body ?? '');
    if (!await verifySessionCsrf(env, origin, session.tokenHash, form.get('csrf') ?? '')) return errorResponse('CSRF 校验失败，请刷新后台页面。', 403);
    try {
      const ids = await resetCommentSyncCursor(env, { commentColumn: form.get('commentColumn') ?? '' }, session.username);
      return redirect(`/admin/comments?cursorReset=1&cursorResetColumn=${encodeURIComponent(`${ids.sourceId}:${ids.columnId}`)}`);
    } catch (error) {
      return errorResponse(error instanceof Error ? error.message : String(error), 400);
    }
  }
  if (path === '/admin/comments/filters') {
    if (request.method !== 'POST') return methodNotAllowed('POST');
    if (!hasTrustedRequestSource(request, origin)) return errorResponse('请求来源无效。', 403);
    const body = await smallBody(request, 'application/x-www-form-urlencoded');
    const form = new URLSearchParams(body ?? '');
    if (!await verifySessionCsrf(env, origin, session.tokenHash, form.get('csrf') ?? '')) return errorResponse('CSRF 校验失败，请刷新后台页面。', 403);
    const lines = (name: string) => (form.get(name) ?? '').split(/\r?\n/).map((value) => value.trim()).filter(Boolean).slice(0, 100);
    const result = await updateCommentRules(env, {
      commentColumn: form.get('commentColumn') ?? '',
      rules: { includeKeywords: lines('includeKeywords'), excludeKeywords: lines('excludeKeywords'), includeRegex: lines('includeRegex'), excludeRegex: lines('excludeRegex'), watchlist: lines('watchlist'), blocklist: lines('blocklist') },
    });
    return redirect(`/admin/comments?filters=${result.ok ? 'saved' : 'failed'}`);
  }
  if (path === '/admin/lifecycle/date-cleanup') {
    if (request.method !== 'POST') return methodNotAllowed('POST');
    if (!hasTrustedRequestSource(request, origin)) return errorResponse('请求来源无效。', 403);
    const body = await smallBody(request, 'application/x-www-form-urlencoded');
    const form = new URLSearchParams(body ?? '');
    if (!await verifySessionCsrf(env, origin, session.tokenHash, form.get('csrf') ?? '')) return errorResponse('CSRF 校验失败，请刷新后台页面。', 403);
    const date = form.get('date') ?? '';
    const reason = (form.get('reason') ?? '').trim();
    if (form.get('confirmed') !== 'yes') return errorResponse('请确认按日期清理。', 400);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return errorResponse('请选择有效日期。', 400);
    const parsed = new Date(`${date}T00:00:00Z`);
    if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) return errorResponse('日期无效。', 400);
    if (!reason || reason.length > 500) return errorResponse('请填写清理原因。', 400);
    try {
      const result = await cleanupArchiveDate(env, date, session.username, reason);
      return redirect(`/admin/lifecycle?manual=1&date=${encodeURIComponent(result.date)}&articles=${result.articles}&images=${result.images}&imageDeleteFailures=${result.imageDeleteFailures}${result.cleanupId ? `&cleanupId=${encodeURIComponent(result.cleanupId)}` : ''}`);
    } catch (error) {
      return errorResponse(error instanceof Error ? error.message : String(error), 409);
    }
  }
  if (path === '/admin/lifecycle/cleanup') {
    if (request.method !== 'POST') return methodNotAllowed('POST');
    if (!hasTrustedRequestSource(request, origin)) return errorResponse('请求来源无效。', 403);
    const body = await smallBody(request, 'application/x-www-form-urlencoded');
    const form = new URLSearchParams(body ?? '');
    if (!await verifySessionCsrf(env, origin, session.tokenHash, form.get('csrf') ?? '')) {
      return errorResponse('CSRF 校验失败，请刷新后台页面。', 403);
    }
    if (form.get('confirmed') !== 'yes') return errorResponse('请确认清理操作。', 400);
    await cleanupExpiredArchives(env);
    return redirect('/admin/lifecycle?done=1');
  }
  if (request.method !== 'GET') return methodNotAllowed('GET');
  const articleDetail = path.match(/^\/admin\/articles\/(\d+)$/);
  const dispatchDetail = path.match(/^\/admin\/tasks\/(\d+)\/dispatch$/);
  const page = adminModules.find((entry) => entry.path === (articleDetail ? '/admin/articles' : dispatchDetail ? '/admin/collection' : path));
  if (!page) return errorResponse('后台页面不存在。', 404);
  const csrf = await sessionCsrfToken(env, origin, session.tokenHash);
  if (!csrf) return errorResponse('登录服务尚未配置。', 503);

  if (articleDetail) {
    const article = await getAdminArticle(env, Number(articleDetail[1]));
    if (!article) return errorResponse('文章不存在。', 404);
    const page = adminModules.find((entry) => entry.path === '/admin/articles')!;
    return adminPage(page, session, env.SCHEDULED_JOBS_ENABLED === 'true', beijingDate(), articleDetailContent(article), csrf);
  }
  if (dispatchDetail) {
    const detail = await getDispatchDetailData(env, Number(dispatchDetail[1]));
    if (!detail) return errorResponse('任务不存在。', 404);
    const collectionPage = adminModules.find((entry) => entry.path === '/admin/collection')!;
    return adminPage(collectionPage, session, env.SCHEDULED_JOBS_ENABLED === 'true', beijingDate(), dispatchDetailContent(detail), csrf);
  }

  const date = beijingDate();
  let content: string;
  switch (page.path) {
    case '/admin': {
      try {
        content = dashboardContent(await dashboardMetrics(env));
      } catch (error) {
        // Authentication has already succeeded. Keep the admin shell usable
        // when D1 rejects the optional aggregate reads at the account quota;
        // never turn a quota incident into a misleading login failure.
        console.error('dashboard_metrics_unavailable', error instanceof Error ? error.name : 'unknown');
        content = dashboardUnavailableContent('首页统计暂时无法读取：D1读取额度已达到上限，请稍后刷新。');
      }
      break;
    }
    case '/admin/calendar': {
      const { start, end } = retentionWindow(date);
      content = calendarContent(await listCalendar(env, start, end));
      break;
    }
    case '/admin/lifecycle': content = lifecycleContent(url.searchParams.get('done') === '1', csrf, date, url.searchParams.get('manual') === '1' ? {
      date: url.searchParams.get('date') ?? date,
      articles: Number(url.searchParams.get('articles') ?? 0),
      images: Number(url.searchParams.get('images') ?? 0),
      imageDeleteFailures: Number(url.searchParams.get('imageDeleteFailures') ?? 0),
      cleanupId: url.searchParams.get('cleanupId') ?? undefined,
    } : undefined); break;
    case '/admin/sources': content = sourcesContent(await listSourceOverviews(env), csrf, Number(url.searchParams.get('bulkCreated') ?? 0)); break;
    case '/admin/schedule': {
      const commentScheduler = await getCommentSchedulerControl(env);
      content = collectionControlContent(await getCollectionControls(env), commentScheduler, csrf, await readCommentScheduleHealth(env, commentScheduler));
      break;
    }
    case '/admin/collection': {
      const rows = await env.DB.prepare(`SELECT t.id,t.task_key AS taskKey,t.task_type AS taskType,t.status,t.progress,t.retry_count AS retryCount,
        t.retry_after AS retryAfter,t.last_error AS lastError,t.resume_state_json AS resumeState,t.created_at AS createdAt,t.updated_at AS updatedAt,
        s.source_key AS sourceKey,c.column_key AS columnKey FROM collection_tasks t LEFT JOIN sources s ON s.id=t.source_id LEFT JOIN source_columns c ON c.id=t.column_id
        ORDER BY t.id DESC LIMIT 100`).all();
      const deleted = Number(url.searchParams.get('deleted') ?? 'NaN');
      const skipped = Number(url.searchParams.get('skipped') ?? 'NaN');
      const mode = url.searchParams.get('mode') === 'force' ? '物理删除' : '安全删除';
      const taskDeleteNotice = Number.isSafeInteger(deleted) && Number.isSafeInteger(skipped)
        ? `${mode}完成：已处理 ${deleted} 个，跳过 ${skipped} 个。`
        : undefined;
      content = collectionContent(rows.results ?? [], csrf, taskDeleteNotice);
      break;
    }
    case '/admin/issues': {
      const drawFields = `SELECT printf('%04d-%03d',d.issue_year,d.issue_no) AS issueNo,
        d.lottery_id AS lotteryId,d.issue_year AS issueYear,d.issue_no AS issueNumber,
        d.draw_date AS drawDate,d.draw_time AS drawTime,d.numbers_json AS numbersJson,
        d.source_verified AS sourceVerified,d.source_ref AS sourceRef,d.updated_at AS updatedAt`;
      const drawFrom = ` FROM draw_results d WHERE d.lottery_id=? ORDER BY d.draw_date DESC LIMIT 50`;
      let rows: Array<Record<string, unknown>>;
      try {
        const result = await env.DB.prepare(`${drawFields},
          (SELECT json_group_array(json_object('lotteryId',c.lottery_id,'issueYear',c.issue_year,
            'issueNo',c.issue_no,'drawDate',c.draw_date,'numbersJson',c.numbers_json,
            'url',c.evidence_url,'kind',c.evidence_kind,'reviewedAt',c.reviewed_at))
            FROM (SELECT * FROM draw_source_corroborations WHERE issue_id=d.id ORDER BY evidence_url LIMIT 17) c) AS publicEvidenceJson,
          1 AS publicEvidenceAvailable${drawFrom}`).bind(LOTTERY_ID).all<Record<string, unknown>>();
        rows = (result.results ?? []).map((row) => {
          const evidence = JSON.parse(String(row.publicEvidenceJson ?? '[]')) as Parameters<typeof resolveDrawCorroboration>[1];
          const publicEvidenceStatus = resolveDrawCorroboration({
            lotteryId: String(row.lotteryId), issueYear: Number(row.issueYear), issueNo: Number(row.issueNumber),
            drawDate: String(row.drawDate ?? ''), numbersJson: String(row.numbersJson ?? ''),
          }, evidence);
          return { ...row, publicEvidenceStatus };
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!/no such table: (?:\w+\.)?draw_source_corroborations/i.test(message)) throw error;
        const result = await env.DB.prepare(`${drawFields},0 AS publicEvidenceAvailable${drawFrom}`)
          .bind(LOTTERY_ID).all<Record<string, unknown>>();
        rows = result.results ?? [];
      }
      const drawRuleSnapshot = rows.length ? await readAdminDrawRuleSnapshot(env) : undefined;
      if (drawRuleSnapshot) {
        const recorded = new Map<string, { ruleYear: number; ruleVersion: string }>();
        let contextReadable = true;
        try {
          const contexts = await env.DB.prepare(`SELECT c.issue_year AS issueYear,c.issue_no AS issueNo,c.rule_year AS ruleYear,c.rule_version AS ruleVersion
            FROM json_each(?) j JOIN draw_rule_contexts c ON c.lottery_id=? AND c.issue_year=json_extract(j.value,'$[0]') AND c.issue_no=json_extract(j.value,'$[1]')`)
            .bind(JSON.stringify(rows.map(row => [row.issueYear, row.issueNumber])), LOTTERY_ID)
            .all<{ issueYear: number; issueNo: number; ruleYear: number; ruleVersion: string }>();
          for (const row of contexts.results ?? []) recorded.set(`${row.issueYear}:${row.issueNo}`, row);
        } catch (error) { if (!/no such table/i.test(String(error))) contextReadable = false; }
        rows = rows.map((row) => {
          const issueYear = Number(row.issueYear);
          const issueNo = Number(row.issueNumber);
          const drawDate = typeof row.drawDate === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(row.drawDate) ? row.drawDate : undefined;
          // Prefer the immutable recorded context. Legacy rows without a context
          // can only display a read-only effective-period projection.
          const stored = recorded.get(`${issueYear}:${issueNo}`);
          const applicable = contextReadable && Number.isSafeInteger(issueYear) && issueYear >= 2000 && issueYear <= 2100
            && Number.isSafeInteger(issueNo) && issueNo >= 1 && issueNo <= 9999;
          const selection = !applicable ? undefined : stored
            ? resolveRecordedOrganizerRulePeriod(drawRuleSnapshot.control, stored)
            : resolveOrganizerRulePeriod(drawRuleSnapshot.control, { issueYear, issueNo, effectiveDate: drawDate });
          const attributes = selection && selection.source !== 'unknown'
            ? buildNumberAttributeSnapshot(drawRuleSnapshot.entries, selection.ruleYear, {
              issueYear, issueNo, effectiveDate: drawDate, fixedCatalog: drawRuleSnapshot.fixedCatalog,
            }) : undefined;
          return {
            ...row,
            ruleYear: selection?.ruleYear,
            ruleVersion: selection?.ruleVersion,
            ruleYearBinding: selection?.source,
            numberAttributes: attributes?.rows,
            numberAttributeProvenance: attributes?.provenance,
          };
        });
      }
      const imported = Number(url.searchParams.get('imported') ?? 0);
      const failed = Number(url.searchParams.get('failed') ?? 0);
      const drawSync = url.searchParams.get('drawSync');
      const drawSyncError = url.searchParams.get('drawSyncError');
      const notice = url.searchParams.has('drawRecheckError') ? String(url.searchParams.get('drawRecheckError'))
        : url.searchParams.has('drawRecheck') ? `已保存开奖核对结果：${url.searchParams.get('drawRecheck')}`
        : drawSyncError ? `开奖同步失败：${drawSyncError}` : drawSync ? `开奖同步结果：${drawSync}` : url.searchParams.has('imported')
        ? `开奖资料导入完成：更新 ${Number.isFinite(imported) ? imported : 0} 条，拒绝 ${Number.isFinite(failed) ? failed : 0} 条${url.searchParams.get('error') ? `；${url.searchParams.get('error')}` : ''}`
        : '';
      content = drawRecheckPanel(csrf, url.searchParams, rows) + issuesContent(rows, csrf, notice);
      break;
    }
    case '/admin/comments': {
      const commentQuery = parseCommentListQuery(url.searchParams);
      const cleanupId = url.searchParams.get('cleanupId');
      const currentIssue = await readEffectiveCurrentIssue(env);
      if (currentIssue !== undefined) await reclassifyStoredComments(env, currentIssue);
      const commentScheduler = await getCommentSchedulerControl(env);
      content = commentAdminContent(await listAdminComments(env, commentQuery), commentQuery, csrf, {
        columns: await listCommentAdminColumns(env),
        commentScheduler,
        runnerActive: env.WORKER_ENVIRONMENT === 'preview' && env.COMMENT_RUNNER_ACTIVE === 'true',
        retention: await getCommentRetentionSettings(env),
        cleanup: cleanupId ? await getCommentCleanupRun(env, cleanupId) : undefined,
      });
      break;
    }
    case '/admin/number-frequency-snapshots': {
      try {
        const history=await readNumberSnapshotHistory(env.DB,url.searchParams);
        if(url.searchParams.get('download')==='xlsx'){
          if(!history.selected||!url.searchParams.has('archiveDate')||!url.searchParams.has('issueNo'))return errorResponse('请选择真实存在的历史快照。',404);
          const view=url.searchParams.get('view');
          const scope=view==='front_six'||view==='all_7'?view:'seventh';
          const workbook=buildNumberFrequencyXlsx(history.selected.payload.data,[],scope);
          const filename=(history.selected.captureMode==='pre_draw_auto'?'开奖前统计快照-':'历史补存（非开奖前）-')+history.selected.archiveDate+'-'+String(history.selected.issueNo).padStart(3,'0')+'.xlsx';
          return new Response(workbook,{headers:{'content-type':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet','content-disposition':"attachment; filename=number-snapshot.xlsx; filename*=UTF-8''"+encodeURIComponent(filename),'cache-control':'private, no-store'}});
        }
        content=numberSnapshotHistoryContent(history,url.searchParams,date);
      }catch(error){
        console.error('number_snapshot_read_failed',error instanceof Error?error.name:'unknown');
        return errorResponse('历史快照暂时无法读取，现有快照未被修改。',503);
      }
      break;
    }
    case '/admin/article-organizer': {
      let data: OrganizerDataWithNumberFrequencyV2;
      let catchUpTargetIssue: number | undefined;
      let fiveValues: HistoricalFiveElementsValue[] = [];
      let impactGate: OrganizerRuleImpactGate | null = null;
      try {
        const tab = url.searchParams.get('tab') ?? 'overview';
        const readParams = new URLSearchParams(url.searchParams);
        // The v2 page is a read-model shell owned by the new number-frequency
        // engine. Do not load the legacy organizer frequency query or the
        // overview's broad series aggregation for it.
        if (tab === 'frequency') readParams.set('tab', 'settings');
        const tracker = trackOrganizerPageUsage(env.DB);
        organizerPageUsage = tracker.usage;
        const readEnv = { ...env, DB: tracker.db };
        data = await getArticleOrganizerData(env, readParams, readEnv) as OrganizerDataWithNumberFrequencyV2;
        if (tab === 'frequency') {
          const numberFrequencyPage = await readNumberFrequencyForPage(readEnv, url.searchParams);
          data.numberFrequencyV2 = numberFrequencyPage.data;
          data.numberAttributes = numberFrequencyPage.context.numberAttributes;
          // Reuse the active manual rule library for the zodiac and wave
          // columns. The statistics engine remains the only producer of
          // numberFrequencyV2; this page never derives counts from legacy data.
          data.ruleYearControl = await readOrganizerRuleYearControl(readEnv);
        }
        try { catchUpTargetIssue = await readOrganizerCatchUpTarget(readEnv, data.currentIssue); }
        catch (error) { console.error('organizer_catchup_preview_unavailable', error instanceof Error ? error.name : 'unknown'); }
        if (tab === 'rules') impactGate = await readOrganizerRuleImpactGate(readEnv.DB);
        if (tab === 'rules') data.fiveElementsYear = await readOrganizerFiveElementsYear(readEnv);
        const fiveYear = Number(data.query?.ruleYear || data.fiveElementsYear || data.ruleYearControl?.currentYear);
        if (tab === 'rules' && (fiveYear === 2026 || fiveYear === 2027)) {
          fiveValues = await readHistoricalFiveElementsValues(readEnv, fiveYear as HistoricalFiveElementsYear);
        }
        if ((tab === 'history' || tab === 'records') && !data.readCache) data.records = await attachAdminDrawEvidence(readEnv, data.records);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error('article_organizer_page_failed', error);
        if (message === 'article_organizer_read_busy') {
          return errorResponse('数据库繁忙，文章整理资料暂时无法读取。请稍后重试，现有资料未被修改。', 503);
        }
        return errorResponse(`文章整理读取失败：${message}`, 503);
      }
      const notice = url.searchParams.has('impactRun') ? (url.searchParams.get('impactRun') === 'failed'
        ? `规则更新失败，游标已保留：${url.searchParams.get('error') ?? '未知错误'}`
        : `规则更新本批${url.searchParams.get('phase') === 'series' ? '重算' : '检查'} ${Number(url.searchParams.get('processedSeries') ?? 0)} 个系列，${url.searchParams.get('pending') === '1' ? '仍有待处理' : '已完成'}。`)
        : url.searchParams.get('fiveEnabled') === '1' ? '所选五行年度已启用。受影响的整理结果等待增量更新。'
        : url.searchParams.get('legacyReviewed') === '1' ? `其他玩法局部核查：检查 ${Number(url.searchParams.get('scanned') ?? 0)} 个，修正 ${Number(url.searchParams.get('updated') ?? 0)} 个，跳过 ${Number(url.searchParams.get('skipped') ?? 0)} 个。`
        : url.searchParams.get('fiveImported') === '1' ? '历史五行候选已导入为待核验，未启用。'
        : url.searchParams.get('cleared') === '1' ? '整理结果已清空，原始文章没有修改。'
        : url.searchParams.has('deleted') ? `已物理删除 ${Number(url.searchParams.get('deleted') ?? 0)} 个整理系列，原始文章没有修改。`
        : url.searchParams.get('automaticSaved') === '1' ? '自动整理设置已保存。'
        : url.searchParams.get('rule') === 'saved' ? '整理规则已保存，下次整理时生效。'
        : url.searchParams.get('run') === 'completed' ? '文章整理已完成。'
        : url.searchParams.get('run') === 'pending' ? (url.searchParams.get('catchUp') === '1'
          ? '补整理已保存本批进度，仍有待续跑内容。请点击立即整理继续。' : '文章整理已保存本批进度，仍有待续跑内容。请点击立即整理继续。')
        : url.searchParams.get('run') === 'failed' ? `文章整理失败：${url.searchParams.get('error') ?? '未知错误'}`
        : url.searchParams.get('snapshotBackfill') === '1' ? `快照补充${url.searchParams.get('status') === 'completed' ? '已完成' : url.searchParams.get('status') === 'failed' ? '失败' : '已保存断点'}：累计尝试 ${Number(url.searchParams.get('attempted') ?? 0)} 条，新增 ${Number(url.searchParams.get('inserted') ?? 0)} 条，${url.searchParams.get('hasMore') === '1' ? '仍有后续批次' : '没有后续批次'}；D1读取 ${Number(url.searchParams.get('rowsRead') ?? 0)} 行，写入 ${Number(url.searchParams.get('rowsWritten') ?? 0)} 行${url.searchParams.get('error') ? `；错误：${url.searchParams.get('error')}` : ''}` : '';
      content = articleOrganizerContent(data, csrf, url.searchParams.get('tab') ?? 'overview', notice, url.searchParams, fiveValues, impactGate, catchUpTargetIssue);
      if (organizerPageUsage) content += `<section class="panel"><h2>本次页面 D1 消耗</h2><p>读取 ${organizerPageUsage.rowsRead} 行，写入 ${organizerPageUsage.rowsWritten} 行，SQL ${organizerPageUsage.statements} 次。仅统计文章整理页面查询，不含登录验证。${organizerPageUsage.incomplete ? '部分查询缺少用量元数据。' : ''}</p></section>`;
      break;
    }
    case '/admin/articles': {
      const view = url.searchParams.get('view');
      const articleFilters = await listArticleFilterOptions(env);
      if (view === 'gallery') {
        let query = parseImageListQuery(url.searchParams);
        const dates = await listImageCollectionDates(env, query);
        if (!query.collectionDate && !query.allDates && dates.length) query = { ...query, collectionDate: dates[0].date };
        content = imageGalleryContent(await listAdminImages(env, query), query, articleFilters.columns, articleFilters.sources, dates, csrf);
      } else if (view === 'overview') {
        const today = beijingDayUtcRange(beijingDate());
        const stats = await env.DB.prepare(`SELECT
          (SELECT MAX(issue_no) FROM articles WHERE is_deleted=0 AND issue_no IS NOT NULL) AS currentIssue,
          (SELECT COUNT(*) FROM source_columns WHERE is_enabled=1) AS activeChannels,
          (SELECT COUNT(*) FROM articles WHERE is_deleted=0 AND issue_no=(SELECT MAX(issue_no) FROM articles WHERE is_deleted=0)) AS articles,
          (SELECT COUNT(*) FROM images WHERE is_deleted=0) AS images,
          (SELECT COUNT(*) FROM articles WHERE is_deleted=0 AND collected_at>=? AND collected_at<?) AS todayArticles,
          (SELECT COUNT(*) FROM images WHERE is_deleted=0 AND created_at>=? AND created_at<?) AS todayImages,
          (SELECT COUNT(*) FROM image_uploads WHERE status='confirmed') AS uploadedImages,
          (SELECT COUNT(*) FROM image_uploads WHERE status IN ('failed','rejected')) AS failedImages,
          (SELECT COUNT(*) FROM image_uploads WHERE status IN ('issued','uploading')) AS pending,
          (SELECT COUNT(*)-COUNT(DISTINCT sha256) FROM images WHERE is_deleted=0) AS duplicates`).bind(today.start, today.end, today.start, today.end).first<Record<string, unknown>>();
        content = articleOverviewContent({
          currentIssue: stats?.currentIssue == null ? null : Number(stats.currentIssue), activeChannels: Number(stats?.activeChannels ?? 0), articles: Number(stats?.articles ?? 0), images: Number(stats?.images ?? 0),
          todayArticles: Number(stats?.todayArticles ?? 0), todayImages: Number(stats?.todayImages ?? 0), uploadedImages: Number(stats?.uploadedImages ?? 0), failedImages: Number(stats?.failedImages ?? 0), pending: Number(stats?.pending ?? 0), duplicates: Number(stats?.duplicates ?? 0),
        }, articleFilters.columns);
      } else {
        let query = parseArticleListQuery(url.searchParams);
        const dates = await listArticleCollectionDates(env, query);
        if (!query.collectionDate && !query.allDates && dates.length) query = { ...query, collectionDate: dates[0].date };
        content = articleListContent(await listAdminArticles(env, query), query, articleFilters, dates, csrf);
      }
      break;
    }
    case '/admin/sync': {
      const row = await env.DB.prepare(moduleStatus['/admin/sync'][0]).first();
      content = moduleStatusContent(row !== null, moduleStatus['/admin/sync'][1]);
      break;
    }
    case '/admin/resources': {
      content = resourceMonitorContent(await getResourceUsageSnapshot(env));
      break;
    }
    case '/admin/settings': content = settingsContent(session, csrf); break;
    default: {
      content = moduleStatusContent(false, '后台页面不可用。');
      break;
    }
  }
  const response = adminPage(page, session, env.SCHEDULED_JOBS_ENABLED === 'true', date, content, csrf);
  if (!organizerPageUsage) return response;
  const { rowsRead, rowsWritten, statements, incomplete } = organizerPageUsage;
  const headers = new Headers(response.headers);
  headers.append('Server-Timing', `organizer-d1;desc="rows_read=${rowsRead} rows_written=${rowsWritten} sql=${statements} complete=${!incomplete}"`);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export async function handleAdminApi(request: Request, env: Env, path: string): Promise<Response> {
  const origin = trustedAdminOrigin(request, env);
  if (!origin) return errorResponse('后台访问地址无效。', 403);
  let session: Awaited<ReturnType<typeof getAdminSession>>;
  try {
    session = await getAdminSession(request, env);
  } catch (error) {
    console.error('admin_api_session_unavailable', error instanceof Error ? error.name : 'unknown');
    return errorResponse(isD1ReadQuotaError(error)
      ? '后台会话暂时无法读取：D1读取额度已达到上限，请额度恢复后重试。'
      : '后台会话暂时无法读取，请稍后重试。', 503);
  }
  if (!session) return errorResponse('请先登录。', 401);
  if (request.method !== 'GET') {
    if (!hasTrustedRequestSource(request, origin)) return errorResponse('请求来源无效。', 403);
    if (!await verifySessionCsrf(env, origin, session.tokenHash, request.headers.get('x-csrf-token') ?? '')) {
      return errorResponse('CSRF 校验失败，请刷新后台页面。', 403);
    }
  }
  if (path === '/api/admin/issues/recheck') {
    if (request.method !== 'POST') return methodNotAllowed('POST');
    const text = await smallBody(request, 'application/json');
    let body: { mode?: unknown; issueYear?: unknown; issueNo?: unknown; afterRecordId?: unknown } | null;
    try { body = text === null ? null : JSON.parse(text); } catch { return errorResponse('请求不是有效的 JSON。', 400); }
    if (body?.mode === 'resume_pending') {
      const tracker = createD1UsageTracker(env.DB), started = new Date().toISOString();
      let status = 'failed';
      try {
        const { result, advanced } = await runDrawRecheckResumeBatch(tracker.db);
        status = result.globalFailed ? 'failed' : result.globalPending ? 'partial' : 'completed';
        return jsonResponse({ advanced, processedRecords: result.processedRecords, checkedIssues: result.checkedIssues,
          pending: result.globalPending, failed: result.globalFailed,
          usage: { ...summarizeD1Usage(tracker.results), calls: tracker.calls } }, 200, { 'cache-control': 'private, no-store' });
      } catch {
        return errorResponse('已有核对任务续跑失败，已保留进度，请稍后重试。', 409);
      } finally { await recordResourceUsage(env, 'lottery.draw.recheck', tracker.results, started, status); }
    }
    if (body?.mode === 'multiline_retry') {
      const tracker = createD1UsageTracker(env.DB), started = new Date().toISOString();
      let status = 'failed';
      try {
        const result = await consumeDrawRecheckQueue(tracker.db, { recordBudget: 20, reason: 'multiline_year_context_retry' });
        status = result.error ? 'failed' : result.pendingRecords ? 'partial' : 'completed';
        return jsonResponse({ processedRecords: result.processedRecords, pendingRecords: result.pendingRecords,
          failedRecords: result.failedRecords, error: result.error, failureCode: result.failureCode, summary: result.summary ?? null,
          usage: { ...summarizeD1Usage(tracker.results), calls: tracker.calls } }, 200, { 'cache-control': 'private, no-store' });
      } catch {
        return errorResponse('多行历史证据重核失败，已保留队列及重试状态。', 409);
      } finally { await recordResourceUsage(env, 'lottery.draw.recheck', tracker.results, started, status); }
    }
    if (!body || !Number.isSafeInteger(body.issueYear) || Number(body.issueYear) < 2000 || Number(body.issueYear) > 2100
      || !Number.isSafeInteger(body.issueNo) || Number(body.issueNo) < 1 || Number(body.issueNo) > 9999
      || !Number.isSafeInteger(body.afterRecordId ?? 0) || Number(body.afterRecordId ?? 0) < 0)
      return errorResponse('期号或游标无效。', 400);
    const tracker = createD1UsageTracker(env.DB);
    const started = new Date().toISOString();
    let status = 'failed';
    try {
      const result = await recheckStoredDrawPage(tracker.db, { issueYear: Number(body.issueYear), issueNo: Number(body.issueNo) }, Number(body.afterRecordId ?? 0));
      let continuation = result.hasMore ? { issueYear: Number(body.issueYear), issueNo: Number(body.issueNo),
        afterRecordId: result.nextAfterRecordId ?? Number(body.afterRecordId ?? 0) } : null;
      if (!result.hasMore) {
        const recent = await tracker.db.prepare(`SELECT issue_year AS issueYear,issue_no AS issueNo FROM draw_results
          WHERE lottery_id=? ORDER BY issue_year DESC,issue_no DESC LIMIT 10`).bind(LOTTERY_ID).all<{ issueYear: number; issueNo: number }>();
        const issues = recent.results ?? [];
        const index = issues.findIndex(i => i.issueYear === body!.issueYear && i.issueNo === body!.issueNo);
        const next = index >= 0 ? issues[index + 1] : undefined;
        if (next) continuation = { ...next, afterRecordId: 0 };
      }
      status = result.retry ? 'failed' : continuation ? 'partial' : 'completed';
      return jsonResponse({ ...result, continuation, usage: { ...summarizeD1Usage(tracker.results), calls: tracker.calls } }, 200, { 'cache-control': 'private, no-store' });
    } catch (error) {
      const missing = error instanceof Error && error.message === 'draw_recheck_draw_missing';
      return errorResponse(missing ? '已保存的开奖不存在。' : '本页核对失败，请从原游标重试。', missing ? 404 : 409);
    } finally {
      await recordResourceUsage(env, 'lottery.draw.recheck', tracker.results, started, status);
    }
  }
  if (path === '/api/admin/article-organizer/closure-merge') {
    if (request.method !== 'POST') return methodNotAllowed('POST');
    const input = await smallBody(request, 'application/json');
    let body: { action?: unknown; targetId?: unknown; duplicateId?: unknown; planHash?: unknown; operationId?: unknown } | null;
    try { body = input === null ? null : JSON.parse(input); } catch { return errorResponse('请求不是有效的 JSON。', 400); }
    if (!body || !['review', 'plan', 'execute', 'rollback'].includes(String(body.action))) return errorResponse('操作无效。', 400);
    const tracker = createD1UsageTracker(env.DB);
    const started = new Date().toISOString();
    let status = 'failed';
    try {
      let result: unknown;
      if (body.action === 'rollback') {
        if (typeof body.operationId !== 'string') return errorResponse('操作编号无效。', 400);
        result = await rollbackOrganizerClosureMerge(tracker.db, { operationId: body.operationId });
      } else {
        if (typeof body.targetId !== 'number' || typeof body.duplicateId !== 'number') return errorResponse('系列编号无效。', 400);
        const pair = { targetId: body.targetId, duplicateId: body.duplicateId };
        if (body.action === 'review') result = await reviewOrganizerClosureCandidates(tracker.db, [pair]);
        else if (body.action === 'plan') result = await planOrganizerClosureMerge(tracker.db, [pair]);
        else {
          if (typeof body.planHash !== 'string') return errorResponse('缺少预览校验值。', 400);
          result = await executeOrganizerClosureMerge(tracker.db, { ...pair, planHash: body.planHash });
        }
      }
      if (body.action === 'execute' || body.action === 'rollback') invalidateOrganizerReadCache(env.DB);
      status = 'completed';
      return jsonResponse({ result, usage: { ...summarizeD1Usage(tracker.results), calls: tracker.calls } }, 200, { 'cache-control': 'private, no-store' });
    } catch (error) {
      const message = error instanceof Error && /^[a-z_]+$/u.test(error.message) ? error.message : 'closure_merge_failed';
      return jsonResponse({ error: message, usage: { ...summarizeD1Usage(tracker.results), calls: tracker.calls } }, 409, { 'cache-control': 'private, no-store' });
    } finally {
      await recordResourceUsage(env, 'organizer.closure.' + String(body.action), tracker.results, started, status);
    }
  }
  if (path === '/api/admin/articles') {
    if (request.method !== 'GET') return methodNotAllowed('GET');
    const query = parseArticleListQuery(new URL(request.url).searchParams);
    return jsonResponse(await listAdminArticles(env, query));
  }
  if (path === '/api/admin/images') {
    if (request.method !== 'GET') return methodNotAllowed('GET');
    return jsonResponse(await listAdminImages(env, parseImageListQuery(new URL(request.url).searchParams)));
  }
  if (path === '/api/admin/comments') {
    if (request.method !== 'GET') return methodNotAllowed('GET');
    return jsonResponse(await listAdminComments(env, parseCommentListQuery(new URL(request.url).searchParams)));
  }
  if (path === '/api/admin/storage-audit') {
    if (request.method !== 'GET') return methodNotAllowed('GET');
    return jsonResponse(await auditImageStorage(env));
  }
  if (path === '/api/admin/storage-cleanup/preview') {
    if (request.method !== 'POST') return methodNotAllowed('POST');
    const input = await smallBody(request, 'application/json');
    let body: { reason?: unknown } | null;
    try { body = input === null ? null : JSON.parse(input); } catch { return errorResponse('请求不是有效的 JSON。'); }
    const reason = typeof body?.reason === 'string' ? body.reason.trim() : '';
    if (!reason || reason.length > 500) return errorResponse('请填写有效的清理原因。');
    const preview = await createImageCleanupPreview(env, session.username, reason);
    return jsonResponse({ ok: true, ...preview }, 201);
  }
  if (path === '/api/admin/storage-cleanup/unreferenced/preview') {
    if (request.method !== 'POST') return methodNotAllowed('POST');
    const input = await smallBody(request, 'application/json');
    let body: { reason?: unknown } | null;
    try { body = input === null ? null : JSON.parse(input); } catch { return errorResponse('请求不是有效的 JSON。'); }
    const reason = typeof body?.reason === 'string' ? body.reason.trim() : '';
    if (!reason || reason.length > 500) return errorResponse('请填写有效的清理原因。');
    const preview = await createUnreferencedImageCleanupPreview(env, session.username, reason);
    return jsonResponse({ ok: true, ...preview }, 201);
  }
  const unreferencedCleanup = path.match(/^\/api\/admin\/storage-cleanup\/unreferenced\/([a-f0-9-]+)(?:\/execute)?$/i);
  if (unreferencedCleanup) {
    const cleanupId = unreferencedCleanup[1];
    if (request.method === 'GET') {
      const task = await env.DB.prepare('SELECT cleanup_id AS cleanupId,scope_type AS scopeType,scope_value AS scopeValue,status,actor,reason,object_count AS objectCount,byte_count AS byteCount,deleted_count AS deletedCount,failed_count AS failedCount,created_at AS createdAt,started_at AS startedAt,finished_at AS finishedAt,last_error AS lastError FROM image_cleanup_tasks WHERE cleanup_id=?').bind(cleanupId).first();
      const objects = await env.DB.prepare('SELECT object_key AS objectKey,image_id AS imageId,byte_size AS byteSize,status,error FROM image_cleanup_objects WHERE cleanup_id=? ORDER BY object_key').bind(cleanupId).all();
      return jsonResponse({ task, objects: objects.results ?? [] });
    }
    if (request.method !== 'POST' || !path.endsWith('/execute')) return methodNotAllowed('GET, POST');
    const input = await smallBody(request, 'application/json');
    let body: { confirmed?: unknown } | null;
    try { body = input === null ? null : JSON.parse(input); } catch { return errorResponse('请求不是有效的 JSON。'); }
    if (body?.confirmed !== true) return errorResponse('必须明确确认物理删除。', 400);
    return jsonResponse(await executeUnreferencedImageCleanup(env, cleanupId, session.username));
  }
  const storageCleanup = path.match(/^\/api\/admin\/storage-cleanup\/([a-f0-9-]+)(?:\/execute)?$/i);
  if (storageCleanup) {
    const cleanupId = storageCleanup[1];
    if (request.method === 'GET') {
      const task = await env.DB.prepare('SELECT cleanup_id AS cleanupId,scope_type AS scopeType,status,actor,reason,object_count AS objectCount,byte_count AS byteCount,deleted_count AS deletedCount,failed_count AS failedCount,created_at AS createdAt,started_at AS startedAt,finished_at AS finishedAt,last_error AS lastError FROM image_cleanup_tasks WHERE cleanup_id=?').bind(cleanupId).first();
      const objects = await env.DB.prepare('SELECT object_key AS objectKey,byte_size AS byteSize,candidate_type AS candidateType,status,error FROM image_cleanup_objects WHERE cleanup_id=? ORDER BY object_key').bind(cleanupId).all();
      return jsonResponse({ task, objects: objects.results ?? [] });
    }
    if (request.method !== 'POST' || !path.endsWith('/execute')) return methodNotAllowed('GET, POST');
    const input = await smallBody(request, 'application/json');
    let body: { confirmed?: unknown } | null;
    try { body = input === null ? null : JSON.parse(input); } catch { return errorResponse('请求不是有效的 JSON。'); }
    if (body?.confirmed !== true) return errorResponse('必须明确确认物理删除。', 400);
    return jsonResponse(await executeImageCleanup(env, cleanupId, session.username));
  }
  if (path === '/api/admin/comment-filters') {
    if (request.method !== 'POST' && request.method !== 'PATCH') return methodNotAllowed('POST, PATCH');
    const input = await smallBody(request, 'application/json');
    if (!input) return errorResponse('请求 JSON 无效。');
    try { return await updateCommentRules(env, JSON.parse(input) as Record<string, unknown>); } catch { return errorResponse('请求 JSON 无效。'); }
  }
  if (path === '/api/admin/comment-runner/status') {
    if (request.method !== 'GET') return methodNotAllowed('GET');
    try { return jsonResponse(await getCommentRunnerStatus(env, new URL(request.url).searchParams.get('requestId') ?? '')); }
    catch { return jsonResponse({ error: 'comment_runner_status_unavailable' }, 503); }
  }
  if (path === '/api/admin/comment-sync') {
    if (request.method !== 'POST') return methodNotAllowed('POST');
    const input = await smallBody(request, 'application/json');
    if (!input) return errorResponse('请求 JSON 无效。');
    try {
      const body = JSON.parse(input) as Record<string, unknown>;
      const target = parseCommentRunnerTarget(body.commentColumn);
      return jsonResponse({ status: 'queued', ...await dispatchCommentRunner(env, target.sourceId, target.columnId) }, 202);
    } catch (error) {
      const message = error instanceof Error && /^[a-z0-9_]+$/.test(error.message) ? error.message : 'comment_runner_dispatch_failed';
      return jsonResponse({ status: 'failed', error: message }, 409);
    }
  }
  if (path === '/api/admin/article-organizer/snapshot-backfill') {
    if (request.method !== 'POST') return methodNotAllowed('POST');
    const input = await smallBody(request, 'application/json');
    let body: { batchSize?: unknown; runId?: unknown; maxBatches?: unknown } | null;
    try { body = input === null ? {} : JSON.parse(input) as { batchSize?: unknown; runId?: unknown; maxBatches?: unknown }; }
    catch { return errorResponse('请求 JSON 无效。'); }
    const batchSize = body?.batchSize == null ? undefined : Number(body.batchSize);
    if (batchSize !== undefined && (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 48)) {
      return errorResponse('batchSize 必须是 1 到 48 之间的整数。', 400);
    }
    const runId = body?.runId == null ? undefined : String(body.runId);
    const requestedMaxBatches = body?.maxBatches == null ? undefined : Number(body.maxBatches);
    const maxBatches = requestedMaxBatches === undefined ? undefined : (Number.isSafeInteger(requestedMaxBatches) && requestedMaxBatches >= 1 && requestedMaxBatches <= 8 ? requestedMaxBatches : undefined);
    try {
      return jsonResponse(await backfillOrganizerEvidenceSnapshots(env, { batchSize, runId, maxBatches }));
    } catch (error) {
      return errorResponse(error instanceof Error ? error.message : String(error), 500);
    }
  }
  if (path === '/api/admin/comment-cleanup/preview') {
    if (request.method !== 'POST') return methodNotAllowed('POST');
    const input = await smallBody(request, 'application/json');
    let body: { startDate?: unknown; endDate?: unknown; reason?: unknown } | null;
    try { body = input === null ? null : JSON.parse(input); } catch { return errorResponse('请求不是有效的 JSON。'); }
    if (typeof body?.startDate !== 'string' || typeof body?.endDate !== 'string' || typeof body.reason !== 'string') return errorResponse('起止日期和清理原因无效。');
    return jsonResponse(await previewCommentCleanup(env, body.startDate, body.endDate, session.username, body.reason), 201);
  }
  const commentCleanup = path.match(/^\/api\/admin\/comment-cleanup\/([a-f0-9-]+)\/execute$/i);
  if (commentCleanup) {
    if (request.method !== 'POST') return methodNotAllowed('POST');
    const input = await smallBody(request, 'application/json');
    let body: { confirmed?: unknown } | null;
    try { body = input === null ? null : JSON.parse(input); } catch { return errorResponse('请求不是有效的 JSON。'); }
    if (body?.confirmed !== true) return errorResponse('必须明确确认物理删除评论。', 400);
    return jsonResponse(await executeCommentCleanup(env, commentCleanup[1], session.username));
  }
  const imageContent = path.match(/^\/api\/admin\/images\/(\d+)\/content$/);
  if (imageContent) {
    if (request.method !== 'GET') return methodNotAllowed('GET');
    const image = await env.DB.prepare('SELECT object_key AS objectKey,content_type AS contentType FROM images WHERE id=? AND is_deleted=0').bind(Number(imageContent[1])).first<{ objectKey: string; contentType: string }>();
    if (!image) return errorResponse('图片不存在。', 404);
    const object = await env.IMAGES_BUCKET.get(image.objectKey);
    if (!object?.body) return errorResponse('图片对象不存在。', 404);
    return new Response(object.body, { headers: { 'cache-control': 'private, no-store', 'content-type': object.httpMetadata?.contentType || image.contentType, 'x-content-type-options': 'nosniff', etag: object.httpEtag } });
  }
  const articleDetail = path.match(/^\/api\/admin\/articles\/(\d+)$/);
  if (articleDetail) {
    if (request.method !== 'GET') return methodNotAllowed('GET');
    const article = await getAdminArticle(env, Number(articleDetail[1]));
    return article ? jsonResponse(article) : errorResponse('文章不存在。', 404);
  }
  const articleImage = path.match(/^\/api\/admin\/articles\/(\d+)\/images\/(\d+)$/);
  if (articleImage) {
    if (request.method !== 'GET') return methodNotAllowed('GET');
    const image = await getAdminArticleImage(env, Number(articleImage[1]), Number(articleImage[2]));
    if (!image) return errorResponse('图片不存在。', 404);
    const object = await env.IMAGES_BUCKET.get(image.objectKey);
    if (!object?.body) return errorResponse('图片对象不存在。', 404);
    return new Response(object.body, {
      headers: {
        'cache-control': 'private, no-store',
        'content-type': object.httpMetadata?.contentType || image.contentType,
        'x-content-type-options': 'nosniff',
        etag: object.httpEtag,
      },
    });
  }
  const collection = await handleCollectionAdminApi(request, env, path);
  if (collection) return collection;
  if (path === '/api/admin/session') {
    if (request.method !== 'GET') return methodNotAllowed('GET');
    return jsonResponse({
      username: session.username,
      expiresAt: new Date(session.expiresAt * 1000).toISOString(),
      csrfToken: await sessionCsrfToken(env, origin, session.tokenHash),
    });
  }
  if (path === '/api/admin/github/preflight') {
    if (request.method !== 'POST') return methodNotAllowed('POST');
    return jsonResponse(await runGitHubPreflight(env));
  }
  if (path === '/api/admin/image-cpu-test') {
    if (request.method !== 'GET') return methodNotAllowed('GET');
    if (env.IMAGE_CPU_TEST_ENABLED !== 'true') return errorResponse('测试接口未启用。', 404);
    const fixture = new URL(request.url).searchParams.get('fixture');
    if (fixture !== '78kb' && fixture !== '256kb') return errorResponse('测试图片参数无效。', 400);
    const sourceBase = env.IMAGE_CPU_TEST_SOURCE_BASE_URL || new URL(request.url).origin;
    const source = new URL(`/__preview/image-fixtures/${fixture}.jpg`, sourceBase).toString();
    const fixtureObject = await env.IMAGES_BUCKET.get(`test/round3/${fixture}.jpg`);
    if (!fixtureObject?.body) return errorResponse('测试图片不存在。', 404);
    const fixtureResponse = new Response(fixtureObject.body, {
      status: 200,
      headers: {
        'content-type': fixtureObject.httpMetadata?.contentType || 'image/jpeg',
        'content-length': String(fixtureObject.size),
      },
    });
    let d1Calls = 0;
    try {
      const image = await withCollectionBudget(env, 'queue', (counted) => storeImageFromResponse(counted, source, fixtureResponse), (stats) => { d1Calls = stats.queries; });
      return jsonResponse({ ok: true, fixture, imageDownloadMode: 'r2-fixture-stream', imageStoreD1Calls: d1Calls, ...image });
    } catch (error) {
      return jsonResponse({ ok: false, fixture, imageStoreD1Calls: d1Calls, error: error instanceof Error ? error.message : String(error) }, 500);
    }
  }
  if (path === '/api/admin/cleanup') {
    if (request.method !== 'POST') return methodNotAllowed('POST');
    try { return jsonResponse(await cleanupExpiredArchives(env)); }
    catch (error) { return errorResponse(error instanceof Error ? error.message : String(error), 409); }
  }
  if (path === '/api/admin/withdraw') {
    if (request.method !== 'POST') return methodNotAllowed('POST');
    const input = await smallBody(request, 'application/json');
    let body: { date?: unknown; reason?: unknown } | null;
    try { body = input === null ? null : JSON.parse(input); }
    catch { return errorResponse('请求不是有效的 JSON。'); }
    if (typeof body?.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(body.date) ||
        typeof body.reason !== 'string' || !body.reason.trim() || body.reason.length > 500) {
      return errorResponse('请填写有效的日期和撤回原因。');
    }
    const date = new Date(body.date + 'T00:00:00Z');
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== body.date) return errorResponse('日期无效。');
    try {
      await forceWithdraw(env, body.date, session.username, body.reason.trim());
      return jsonResponse({ ok: true });
    } catch (error) {
      return errorResponse(error instanceof Error ? error.message : String(error), 409);
    }
  }
  return errorResponse('管理接口不存在。', 404);
}
