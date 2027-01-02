import { rankedNumberFrequency } from './number-frequency-excel';
import { intersectionNumberRanking } from './number-frequency-intersection';
import type { NumberFrequencySnapshotHistory } from './number-frequency-snapshots';
import type { AdminSession } from './admin-auth';
import type { GitHubDiagnosticCode, GitHubDiagnosticStage } from './github-app';
import type { AdminArticleDetail, AdminArticleListResult, ArticleFilterOptions, ArticleListQuery, CollectionDateOption } from './article-admin';
import type { SourceOverview } from './collection-config';
import { formatBeijingDateTime, type CalendarRow } from './domain';
import { commentRunnerScheduleStatus } from './comment-runner-schedule';
import { commentRunnerAdminScript } from './comment-runner-admin-script';
import type { AdminImageListResult, ImageListQuery } from './image-admin';
import type { CollectionControlSetting, CommentSchedulerControlSetting } from './collection-control';
import type { CommentScheduleHealth } from './admin-schedule-status';
import type { CommentAdminColumn, CommentCleanupResult, CommentListQuery, CommentRetentionSettings } from './comment-admin';
import type { CommentReconciliationStatus } from './jinniu-comment-sync';
import type { OrganizerData } from './article-organizer';
import { NUMBER_ATTRIBUTE_COLUMNS, RULE_LIBRARY_CATEGORIES, type NumberAttributeRow, type NumberAttributeSnapshot } from './article-organizer-rule-library';
import { parseDrawNumbersJson } from './lottery-verification';
import { organizerRuleCategory } from './organizer-rule-category';
import { getHistoricalNaYinCandidate } from './historical-nayin-candidates';
import { historicalFiveElementsConfirmation, type HistoricalFiveElementsValue } from './historical-five-elements-import';
import type { OrganizerRuleImpactGate } from './organizer-rule-impact';
import { ORGANIZER_PLAY_DEFINITIONS } from './organizer-play-policy';
import type { ResourceUsageSnapshot } from './resource-monitor';
import type { CurrentNumberFrequency } from './current-number-frequency';
import { adminLabel, collectionProgressLabels, collectionTaskStatusLabels, collectionTaskTypeLabels, commentCategoryLabels, commentFilterStateLabels, resumeProgressLabel, sourceLicenseLabels } from './admin-labels';

export type NumberFrequencyV2Scope = 'front_six' | 'seventh' | 'all_7';

export interface NumberFrequencyV2Evidence {
  articleId?: number | null;
  archiveDate?: string;
  issueNo?: number;
  sourceName?: string;
  columnName?: string;
  title?: string;
  gameplay?: string;
  subPlay?: string;
  direction?: string;
  pickText?: string;
  excludedNumbers?: number[];
  convertedNumbers?: number[];
  reason?: string;
}

export interface NumberFrequencyV2Entry {
  number: number;
  zodiac?: string;
  wave?: string;
  directPositiveCount: number;
  excludeConvertedCount: number;
  totalCount: number;
  directEvidence?: NumberFrequencyV2Evidence[];
  excludeEvidence?: NumberFrequencyV2Evidence[];
}

export interface NumberFrequencyV2SkippedArticle {
  articleId?: number | null;
  archiveDate?: string;
  issueNo?: number;
  sourceName?: string;
  columnName?: string;
  title?: string;
  gameplay?: string;
  direction?: string;
  reason: string;
}

export interface NumberFrequencyV2ScopeData {
  archiveArticleCount: number;
  participatingArticleCount: number;
  directArticleCount: number;
  excludedArticleCount: number;
  skippedArticleCount: number;
  entries: NumberFrequencyV2Entry[];
}

/**
 * Read-only UI contract supplied by the number-frequency engine. The page
 * deliberately has no fallback to the legacy organizer frequency model.
 */
export interface NumberFrequencyV2Data {
  status: 'ready' | 'empty' | 'unavailable';
  cacheState?: 'not_run' | 'ready' | 'completed_zero' | 'read_error';
  cacheError?: string;
  issueNo?: number;
  issueKey?: string;
  archiveDate?: string;
  periods?: Array<{ archiveDate: string; issueNo: number; count: number }>;
  ruleYear?: number;
  generatedAt?: string;
  archiveArticleCount?: number;
  participatingArticleCount?: number;
  directArticleCount?: number;
  excludedArticleCount?: number;
  skippedArticleCount?: number;
  skippedArticles?: NumberFrequencyV2SkippedArticle[];
  scopes: Partial<Record<NumberFrequencyV2Scope, NumberFrequencyV2ScopeData>>;
}

export type OrganizerDataWithNumberFrequencyV2 = OrganizerData & {
  numberFrequencyV2?: NumberFrequencyV2Data;
};
import { formatTenPlusVerificationStatus } from './ten-plus-verification-state';

export const adminModules = [
  { path: '/admin', title: '控制台', group: '总览', description: '查看采集开关及云端资料统计。' },
  { path: '/admin/calendar', title: '归档日历', group: '资料管理', description: '查看最近 14 个北京时间自然日的归档状态。' },
  { path: '/admin/articles', title: '图文资料', group: '资料管理', description: '统一管理文章、图库及当前来源下的采集分栏目。' },
  { path: '/admin/article-organizer', title: '文章整理', group: '资料管理', description: '按真实文章正文识别玩法、归集标题并核对十期资料。' },
  { path: '/admin/number-frequency-snapshots', title: '历史快照', group: '资料管理', description: '独立保存与查看每期开奖前自动快照及历史补存的号码次数和交集综合排序。' },
  { path: '/admin/issues', title: '开奖资料', group: '资料管理', description: '期号、开奖结果和核验记录入口。' },
  { path: '/admin/sources', title: '来源管理', group: '采集管理', description: '来源登记及采集许可审核入口。' },
  { path: '/admin/schedule', title: '采集调度', group: '采集管理', description: '统一控制自动调度、GitHub 分发和 Preview Collector 执行授权。' },
  { path: '/admin/collection', title: '采集任务', group: '采集管理', description: '任务队列、调度记录和失败重试入口。' },
  { path: '/admin/comments', title: '评论管理', group: '采集管理', description: '多说评论的增量资料、筛选规则和运行状态。' },
  { path: '/admin/lifecycle', title: '资料清理', group: '系统管理', description: '检查超过 14 天的云端归档并执行自然到期清理。' },
  { path: '/admin/sync', title: '同步记录', group: '系统管理', description: '查看增量同步记录状态。' },
  { path: '/admin/resources', title: '资源监控', group: '系统管理', description: '查看官方账户用量、数据库明细和内部业务消耗。' },
  { path: '/admin/settings', title: '系统设置', group: '系统管理', description: '查看登录账号和会话状态。' },
] as const;

type AdminModule = typeof adminModules[number];

function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character] ?? character);
}
function documentHtml(title: string, body: string): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light">
  <title>${escapeHtml(title)} · LotteryDataCenter</title>
  <link rel="stylesheet" href="/admin/style.css">
</head>
<body>${body}</body>
</html>`;
}

const securityHeaders = {
  'cache-control': 'private, no-store',
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' https:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'referrer-policy': 'same-origin',
  'x-content-type-options': 'nosniff',
};

function htmlPage(title: string, body: string, status = 200, headers?: HeadersInit): Response {
  return new Response(documentHtml(title, body), {
    status,
    headers: { ...securityHeaders, 'content-type': 'text/html; charset=utf-8', ...headers },
  });
}

function csrfField(token: string): string {
  return `<input type="hidden" name="csrf" value="${escapeHtml(token)}">`;
}

export function loginPage(csrf: string | null, message = '', status = 200, headers?: HeadersInit): Response {
  const alert = message ? `<p class="notice" role="alert">${escapeHtml(message)}</p>` : '';
  const form = csrf ? `
    <form action="/admin/login" method="post" class="login-form">
      ${csrfField(csrf)}
      <label for="username">管理员账号</label>
      <input id="username" name="username" autocomplete="username" required maxlength="64">
      <label for="password">密码</label>
      <input id="password" name="password" type="password" autocomplete="current-password" required maxlength="256">
      <label><input name="remember" type="checkbox" value="1"> 记住登录（30 天）</label>
      <button type="submit">登录后台</button>
    </form>` : '<a href="/admin/login">重新打开登录页</a>';
  return htmlPage('管理员登录', `
    <main class="login">
      <div class="login-card">
        <p class="brand">LotteryDataCenter</p>
        <h1>管理员登录</h1>
        <p class="muted">新澳门六合彩图文资料中心</p>
        ${alert}
        ${form}
      </div>
    </main>`, status, headers);
}

function sidebar(activePath: string): string {
  return ['总览', '资料管理', '采集管理', '系统管理'].map((group) => `
    <div class="nav-group">
      <span>${group}</span>
      ${adminModules.filter((entry) => entry.group === group).map((entry) =>
        `<a href="${entry.path}"${entry.path === activePath ? ' aria-current="page"' : ''}>${entry.title}</a>`).join('')}
    </div>`).join('');
}

export function adminPage(page: AdminModule, session: AdminSession, scheduled: boolean, date: string, content: string, csrf: string): Response {
  return htmlPage(page.title, `
    <div class="shell">
      <aside class="side">
        <a class="brand" href="/admin">LotteryDataCenter</a>
        <p class="side-subtitle">中文管理后台</p>
        <nav aria-label="后台导航">${sidebar(page.path)}</nav>
      </aside>
      <div class="workspace">
        <header class="top">
          <div class="status"><span class="dot" data-enabled="${scheduled}"></span>
            ${scheduled ? '调度已开启' : '调度已暂停'} <time datetime="${escapeHtml(date)}">${escapeHtml(date)} · 北京时间</time>
          </div>
          <div class="account"><span>${escapeHtml(session.username)}</span>
            <form action="/admin/logout" method="post">${csrfField(csrf)}<button class="secondary" type="submit">退出登录</button></form>
          </div>
        </header>
        <main class="content">
          <h1>${page.title}</h1>
          <p class="muted intro">${page.description}</p>
          ${content}
        </main>
      </div>
    </div>`);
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

export function dashboardContent(metrics: DashboardMetrics): string {
  const empty = metrics.archives === 0 && metrics.articles === 0 && metrics.images === 0 && metrics.failed === 0
    && metrics.collectedArticles === 0 && metrics.imageRecords === 0
    ? '<p class="muted dashboard-empty">暂无归档、已发布资料或失败任务。</p>'
    : '';
  const collected = [
    ['有效采集文章', metrics.collectedArticles, '/admin/articles'],
    [`当期采集文章${metrics.activeIssue ? `（${metrics.activeIssue}期）` : ''}`, metrics.currentArticles, '/admin/articles'],
    ['今日采集文章', metrics.todayArticles, '/admin/articles'],
    ['实际图片记录', metrics.imageRecords, '/admin/articles?view=gallery'],
    ['当期图片记录', metrics.currentImageRecords, '/admin/articles?view=gallery'],
    ['今日图片记录', metrics.todayImageRecords, '/admin/articles?view=gallery'],
    ['当期文章图片关联', metrics.currentArticleImageLinks, '/admin/articles?view=gallery'],
    ['今日文章图片关联', metrics.todayArticleImageLinks, '/admin/articles?view=gallery'],
    ['文章图片关联总数', metrics.articleImageLinks, '/admin/articles?view=gallery'],
    ['R2对象数量', `${metrics.r2ObjectCount}${metrics.r2ObjectCountComplete ? '' : '+'}`, '/admin/articles?view=gallery'],
  ];
  const sourceRows = metrics.sources.length ? metrics.sources.map((source) => `<tr><td>${escapeHtml(source.sourceName)} <small>${escapeHtml(source.sourceKey)}</small></td><td>${escapeHtml(source.collectedArticles)}</td><td>${escapeHtml(source.currentArticles)}</td><td>${escapeHtml(source.todayArticles)}</td><td>${escapeHtml(source.imageRecords)}</td><td>${escapeHtml(source.articleImageLinks)}</td><td>${escapeHtml(source.r2ObjectKeys)}</td></tr>`).join('') : '<tr><td colspan="7" class="muted">暂无来源采集记录。</td></tr>';
  return `<div class="metrics">${[
    ['归档日期', metrics.archives, '/admin/calendar'],
    ['已发布图文', metrics.articles, '/admin/articles'],
    ['已发布图片', metrics.images, '/admin/articles?view=gallery'],
    ['失败任务', metrics.failed, '/admin/collection'],
  ].map(([title, count, path]) =>
    `<a class="panel metric" href="${path}"><span>${title}</span><strong>${escapeHtml(count)}</strong></a>`).join('')}</div>
  ${empty}
  <section class="panel dashboard-collected"><h2>实时采集统计</h2><p class="muted">以下数据直接来自当前有效资料、文章图片关联和 R2 对象列表；不要求资料先形成归档发布记录。控制面当前期：${escapeHtml(metrics.activeIssue ?? '未确认')}</p><div class="metrics collected-metrics">${collected.map(([title, count, path]) => `<a class="metric" href="${path}"><span>${escapeHtml(title)}</span><b>${escapeHtml(count)}</b></a>`).join('')}</div></section>
  <section class="panel dashboard-source-stats"><h2>按来源采集统计</h2>${metrics.sourceMetricsWarning ? `<p class="notice">${escapeHtml(metrics.sourceMetricsWarning)}</p>` : ''}<div class="table-wrap"><table><thead><tr><th>来源</th><th>有效文章</th><th>当期文章</th><th>今日文章</th><th>图片记录</th><th>文章图片关联</th><th>R2对象键</th></tr></thead><tbody>${sourceRows}</tbody></table></div></section>
  <section class="panel quick"><h2>管理入口</h2><div class="actions">
    <a href="/admin/calendar">查看归档日历</a><a href="/admin/lifecycle">检查云端过期归档</a>
  </div></section>`;
}

export function dashboardUnavailableContent(message: string): string {
  return `<section class="panel"><h2>后台已登录</h2><p class="notice">${escapeHtml(message)}</p><p class="muted">统计服务恢复后刷新本页即可重新读取数量；本次异常不会修改资料、任务或调度状态。</p><div class="actions"><a href="/admin/settings">系统设置</a><a href="/admin/articles">图文资料</a><a href="/admin/collection">采集任务</a></div></section>`;
}

export function moduleStatusContent(hasRecords: boolean, emptyMessage: string): string {
  const message = hasRecords ? '已有相关记录。此入口的详情与业务操作将在后续阶段提供。' : emptyMessage;
  return `<section class="panel"><p>${escapeHtml(message)}</p></section>`;
}

function resourceOperationLabel(operation: unknown): string {
  const labels: Record<string, string> = {
    'admin.dashboard': '后台总览', 'admin.collection-api': '采集管理接口',
    'lottery.draw.recheck': '已保存开奖核对', 'lottery.draw.sync': '开奖同步',
    'article-organizer.run': '文章整理', 'article-organizer.snapshot-backfill': '历史证据快照补充',
    'comments.cleanup.preview': '评论清理预估', 'comments.cleanup.execute': '评论清理',
    'comments.reclassify': '评论重新分类', 'comments.sync.upsert': '评论同步写入',
    'resource-monitor.cron': '官方资源监控',
  };
  return labels[String(operation ?? '')] ?? String(operation ?? '未确认');
}

export function resourceMonitorContent(snapshot: ResourceUsageSnapshot): string {
  const fmt = (value: number): string => value.toLocaleString('zh-CN');
  const officialValue = (key: string): unknown => snapshot.official.latest?.[key];
  const officialNumber = (key: string): number | null => {
    const value = officialValue(key);
    return value === null || value === undefined || value === '' || !Number.isFinite(Number(value)) ? null : Number(value);
  };
  const officialMetric = (label: string, key: string, suffix = '') => {
    const value = officialNumber(key);
    return `<div><strong>${label}</strong><b>${value === null ? '—' : `${fmt(value)}${suffix}`}</b></div>`;
  };
  const quotaPercent = (usedKey: string, limitKey: string): number | null => {
    const used = officialNumber(usedKey);
    const limit = officialNumber(limitKey);
    return used === null || limit === null || limit <= 0 ? null : (used / limit) * 100;
  };
  const quotaAlert = (label: string, usedKey: string, limitKey: string): string => {
    const percent = quotaPercent(usedKey, limitKey);
    if (percent === null) return '';
    const level = percent >= 95 ? '95% 严重' : percent >= 80 ? '80% 警告' : percent >= 50 ? '50% 提醒' : '正常';
    return `<li>${label}：${percent.toFixed(1)}%，${level}</li>`;
  };
  const daily = snapshot.recent.map((row) => `<tr><td>${escapeHtml(row.date)}</td><td>${fmt(row.rowsRead)}</td><td>${fmt(row.rowsWritten)}</td><td>${fmt(row.queryCount)}</td></tr>`).join('');
  const hourly = snapshot.hourly.map((row) => `<tr><td>${escapeHtml(row.hour)}</td><td>${fmt(row.rowsRead)}</td><td>${fmt(row.rowsWritten)}</td><td>${fmt(row.queryCount)}</td></tr>`).join('');
  const operations = snapshot.operations.map((row) => `<tr><td>${escapeHtml(resourceOperationLabel(row.operation))} <small>${escapeHtml(row.operation)}</small></td><td>${fmt(row.rowsRead)}</td><td>${fmt(row.rowsWritten)}</td><td>${fmt(row.queryCount)}</td></tr>`).join('');
  const event = snapshot.lastEvent;
  let eventDetail: Record<string, unknown> = {};
  try {
    const parsed: unknown = typeof event?.detailJson === 'string' ? JSON.parse(event.detailJson) : null;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) eventDetail = parsed as Record<string, unknown>;
  } catch { /* an unreadable detail is shown as unavailable */ }
  const eventCounts = [
    ['checkedIssues', '已核对期数'], ['skippedIssues', '跳过期数'], ['processedRecords', '处理记录数'],
    ['remainingIssues', '剩余期数'], ['failedRecords', '失败记录数'], ['failedIssues', '失败期数'], ['queryCalls', '查询调用数'],
  ].filter(([key]) => typeof eventDetail[key] === 'number' && Number.isSafeInteger(eventDetail[key]) && Number(eventDetail[key]) >= 0)
    .map(([key, label]) => `${label} ${fmt(Number(eventDetail[key]))}`).join('，');
  const lastEventPanel = event ? `<section class="panel"><h2>最近业务资源记录</h2>
    <p>操作：${escapeHtml(resourceOperationLabel(event.operation))}，状态：${escapeHtml(organizerStatus(event.status))}</p>
    <p class="muted">开始：${escapeHtml(event.startedAt ?? '未确认')}，结束：${escapeHtml(event.finishedAt ?? '未确认')}。
    D1 读取 ${fmt(Number(event.rowsRead ?? 0))} 行，写入 ${fmt(Number(event.rowsWritten ?? 0))} 行，查询 ${fmt(Number(event.queryCount ?? 0))} 次。</p>
    ${eventCounts ? `<p>${escapeHtml(eventCounts)}</p>` : '<p class="muted">此记录未提供可显示的进度数量。</p>'}
    ${event.status === 'failed' ? '<p>续跑状态：失败，已停止。请查看对应业务页面的处理结果。未提供具体失败原因时需核对运行记录。</p>'
      : typeof eventDetail.hasMore === 'boolean' ? `<p>续跑状态：${eventDetail.hasMore ? '仍有后续批次' : '无后续批次'}</p>` : ''}
    </section>` : '<section class="panel"><h2>最近业务资源记录</h2><p class="muted">暂无业务资源记录。</p></section>';
  const official = snapshot.official.latest;
  const officialPlan = snapshot.official.plan ?? { confirmed: false, label: '未确认', reason: '尚未导入官方账户统计。' };
  const importedAt = official ? String(official.importedAt ?? '') : '';
  const importedAtMs = importedAt ? Date.parse(importedAt) : NaN;
  const cacheAgeMinutes = Number.isFinite(importedAtMs) ? Math.max(0, Math.floor((Date.now() - importedAtMs) / 60000)) : null;
  const cacheState = !official
    ? '未导入'
    : cacheAgeMinutes === null
      ? '已导入，时间未确认'
      : cacheAgeMinutes <= 30
        ? `有效（${cacheAgeMinutes}分钟前）`
        : `已过期（${cacheAgeMinutes}分钟前）`;
  const refreshCooldown = cacheAgeMinutes !== null && cacheAgeMinutes < 30
    ? `建议等待 ${30 - cacheAgeMinutes} 分钟后再读取官方接口`
    : '可按需执行一次官方读取';
  let officialFailure = '';
  try {
    const detail = official && typeof official.detailJson === 'string' ? JSON.parse(official.detailJson) as Record<string, unknown> : {};
    const capabilities = detail.capabilities && typeof detail.capabilities === 'object' ? detail.capabilities as Record<string, unknown> : {};
    const failed = Object.entries(capabilities).filter(([, value]) => value && typeof value === 'object' && (value as Record<string, unknown>).ok === false).map(([name, value]) => {
      const row = value as Record<string, unknown>;
      return `${name}（HTTP ${row.status ?? '未确认'}，${row.missingPermission ?? row.errorCodes ?? '读取失败'}）`;
    });
    if (failed.length) officialFailure = `官方读取失败提示：${failed.join('；')}。页面保留上一次成功缓存，不将失败结果写成零值。`;
  } catch { officialFailure = '官方读取失败提示：缓存诊断信息无法解析，页面保留原有快照。'; }
  let topQueries: Array<Record<string, unknown>> = [];
  try {
    const detail = official && typeof official.detailJson === 'string' ? JSON.parse(official.detailJson) as Record<string, unknown> : {};
    topQueries = Array.isArray(detail.topQueries)
      ? detail.topQueries.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === 'object').slice(0, 20)
      : [];
  } catch { topQueries = []; }
  const monitor = snapshot.monitor;
  const monitorStatus = monitor?.status === 'succeeded' ? '运行正常' : monitor?.status === 'failed' ? '最近运行失败，保留上次成功缓存' : monitor?.status === 'skipped_backoff' ? '失败退避中' : monitor?.status === 'disabled' ? '已关闭' : monitor?.status === 'migration_pending' ? '等待迁移' : monitor?.status === 'not_started' ? '尚未运行' : (monitor?.status ?? '未确认');
  const monitorNotice = `官方自动监控：${monitorStatus}；最近成功：${monitor?.lastSuccessAt ?? '未确认'}；下次尝试：${monitor?.nextRunAt ?? '未确认'}${monitor?.error ? `；错误：${monitor.error}` : ''}。`;
  const topQueryNotice = topQueries.length
    ? `D1 Insights 高消耗 SQL 排行（采样估算，非精确计费）：${topQueries.map((row, index) => `#${index + 1} ${Number(row.rowsRead ?? 0).toLocaleString('zh-CN')}行/${Number(row.executions ?? 0)}次 ${String(row.query ?? '').slice(0, 180)}`).join('；')}`
    : 'D1 Insights 高消耗 SQL：未取得，不能据此推算用量。';
  officialFailure = `${monitorNotice} ${topQueryNotice}${officialFailure ? ` ${officialFailure}` : ''}`;
  const officialHistory = snapshot.official.history.map((row) => `<tr><td>${escapeHtml(String(row.provider ?? '—'))}</td><td>${escapeHtml(String(row.scope ?? '—'))}</td><td>${escapeHtml(String(row.periodStart ?? '—'))}</td><td>${escapeHtml(String(row.periodEnd ?? '—'))}</td><td>${row.d1RowsRead == null ? '—' : fmt(Number(row.d1RowsRead))}</td><td>${row.d1RowsWritten == null ? '—' : fmt(Number(row.d1RowsWritten))}</td><td>${escapeHtml(String(row.sourceLabel ?? '—'))}</td><td>${escapeHtml(String(row.verifiedAt ?? '—'))}</td></tr>`).join('');
  const officialPanel = `<section class="panel"><h2>官方账户统计（独立缓存）</h2><p class="muted">${escapeHtml(snapshot.official.message)}${official ? ` 来源：${escapeHtml(String(official.sourceLabel ?? '未标注'))}；统计区间：${escapeHtml(String(official.periodStart ?? '—'))} 至 ${escapeHtml(String(official.periodEnd ?? '—'))}；最后导入：${escapeHtml(importedAt || '未确认')}；最后核验：${escapeHtml(String(official.verifiedAt ?? '—'))}` : ''}</p><p class="muted">缓存状态：<strong>${escapeHtml(cacheState)}</strong>；手动刷新冷却：${escapeHtml(refreshCooldown)}。页面刷新只读取缓存，不会再次请求官方接口。</p><p class="muted">账户套餐：<strong>${escapeHtml(officialPlan.label)}</strong>（${escapeHtml(officialPlan.reason)}）。无法从官方接口确认的额度不会显示估算值。</p>${officialFailure ? `<p class="notice">${escapeHtml(officialFailure)}</p>` : ''}<div class="actions"><a class="secondary button-link" href="/admin/resources?refresh=1">重新读取已导入缓存</a></div><p class="muted">此按钮只重新读取已经核验写入 D1 的官方缓存，不会伪造账户用量，也不会在 Worker 内保存 API Token。官方自动任务使用 Preview Worker Secret <code>CF_MONITOR_API_TOKEN</code>；未配置或读取失败时保留上一次成功缓存。</p>${snapshot.official.available ? `<div class="stats-grid">${officialMetric('D1读取行', 'd1RowsRead')}${officialMetric('D1写入行', 'd1RowsWritten')}${officialMetric('Workers请求', 'workersRequests')}${officialMetric('Workers CPU（毫秒）', 'workersCpuMs')}${officialMetric('R2对象', 'r2Objects')}${officialMetric('R2容量（字节）', 'r2Bytes')}${officialMetric('R2读取请求', 'r2GetRequests')}${officialMetric('R2写入请求', 'r2PutRequests')}${officialMetric('GitHub运行次数', 'githubRuns')}${officialMetric('GitHub失败次数', 'githubFailedRuns')}</div><ul>${quotaAlert('D1读取', 'd1RowsRead', 'd1ReadLimit')}${quotaAlert('D1写入', 'd1RowsWritten', 'd1WriteLimit') || '<li>暂无可计算的配额告警</li>'}</ul><h3>官方缓存历史（24小时/7天/30天由区间标签决定）</h3><div class="table-wrap"><table><thead><tr><th>提供方</th><th>范围</th><th>开始</th><th>结束</th><th>D1读取</th><th>D1写入</th><th>来源</th><th>核验时间</th></tr></thead><tbody>${officialHistory || '<tr><td colspan="8">暂无历史统计</td></tr>'}</tbody></table></div>` : '<p class="notice">暂无已验证的官方账户统计。此处不会用 Worker 内部业务计数推算 D1、Workers、R2 或 GitHub 用量；账户套餐和额度显示为未确认。</p>'}</section>`;
  return `${officialPanel}${lastEventPanel}<section class="panel"><h2>D1业务用量（低开销记录）</h2><p class="muted">${escapeHtml(snapshot.message ?? '')}</p>${snapshot.available ? `<div class="stats-grid"><div><strong>当前配额日读取行</strong><b>${fmt(snapshot.today.rowsRead)}</b></div><div><strong>当前配额日写入行</strong><b>${fmt(snapshot.today.rowsWritten)}</b></div><div><strong>当前配额日查询次数</strong><b>${fmt(snapshot.today.queryCount)}</b></div></div>` : '<p class="notice">监控数据表尚未可用。</p>'}</section><section class="panel"><h2>近24小时内部业务消耗（按小时）</h2><div class="table-wrap"><table><thead><tr><th>小时（UTC存储时间）</th><th>读取行</th><th>写入行</th><th>查询次数</th></tr></thead><tbody>${hourly || '<tr><td colspan="4">暂无已接入操作记录</td></tr>'}</tbody></table></div></section><section class="panel"><h2>近30个配额日趋势</h2><div class="table-wrap"><table><thead><tr><th>配额日（08:00至次日08:00）</th><th>读取行</th><th>写入行</th><th>查询次数</th></tr></thead><tbody>${daily || '<tr><td colspan="4">暂无已接入操作记录</td></tr>'}</tbody></table></div></section><section class="panel"><h2>近7天业务操作排行</h2><div class="table-wrap"><table><thead><tr><th>操作</th><th>读取行</th><th>写入行</th><th>查询次数</th></tr></thead><tbody>${operations || '<tr><td colspan="4">暂无已接入操作记录</td></tr>'}</tbody></table></div></section><section class="panel"><h2>统计边界</h2><p class="muted">该页面不读取 Secrets，不把内部业务计数冒充为账户级额度。官方账户统计必须通过已核验的外部导入写入独立表；官方接口的滚动窗口、账户范围和延迟会原样保留在导入记录中。</p></section>`;
}

function commentCleanupPanel(csrf: string, retention: CommentRetentionSettings, cleanup?: CommentCleanupResult): string {
  const preview = cleanup ? `<section class="panel"><strong>评论清理预估：${escapeHtml(cleanup.startDate)} 至 ${escapeHtml(cleanup.endDate)}</strong><p class="muted">将删除 ${cleanup.commentCount} 条评论，涉及 ${cleanup.imageCount} 张评论图片；共享图片不会删除。</p>${cleanup.status === 'preview' ? `<form class="config-form" method="post" action="/admin/comments/cleanup/execute"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="cleanupId" value="${escapeHtml(cleanup.cleanupId)}"><input type="hidden" name="confirmed" value="yes"><button type="submit"${cleanup.commentCount ? '' : ' disabled'}>确认物理删除这些评论</button></form>` : `<p class="muted">状态：${escapeHtml(cleanup.status)}；已删除评论 ${cleanup.deletedCount}，图片 ${cleanup.imageDeletedCount}，图片失败 ${cleanup.imageFailedCount}${cleanup.error ? `；错误：${escapeHtml(cleanup.error)}` : ''}</p>`}</section>` : '';
  return `<section class="panel"><h2>评论保留与物理清理</h2><p class="muted">评论独立于文章资料保留；按北京时间评论发布时间清理，缺少发布时间时使用首次采集时间。默认保留 4 天，自动清理默认关闭。</p><form class="config-form" method="post" action="/admin/comments/retention"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><div class="form-grid"><label>保留天数<input name="retentionDays" type="number" min="1" max="3650" value="${retention.retentionDays}" required></label><label><input type="checkbox" name="enabled" value="1"${retention.enabled ? ' checked' : ''}> 启用每天北京时间 02:00 自动清理</label></div><button type="submit">保存评论清理设置</button></form><form class="config-form" method="post" action="/admin/comments/cleanup/preview"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><div class="form-grid"><label>起始日期<input name="startDate" type="date" required></label><label>结束日期<input name="endDate" type="date" required></label><label>清理原因<input name="reason" maxlength="500" required placeholder="例如：手动删除过期评论"></label></div><button type="submit">预估待删除评论</button></form>${preview}</section>`;
}

function durationText(milliseconds: number | null): string {
  if (milliseconds === null || !Number.isFinite(milliseconds) || milliseconds < 0) return '—';
  const totalSeconds = Math.floor(milliseconds / 1000);
  if (totalSeconds < 60) return `${totalSeconds}秒`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return `${minutes}分${seconds}秒`;
  const hours = Math.floor(minutes / 60);
  return `${hours}小时${minutes % 60}分`;
}

function elapsedSince(value: string | null): number | null {
  if (!value) return null;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? Math.max(0, Date.now() - timestamp) : null;
}

/** Render only the sanitized reconciliation fields, never the cursor or source URL. */
export function commentReconciliationStatusHtml(status: CommentReconciliationStatus | null | undefined): string {
  if (!status) return '';
  const labels = { pending: '等待遍历核对', scanning: '正在遍历核对', blocked: '遍历核对已阻断' };
  const page = status.scanPage === null ? '—' : String(status.scanPage);
  return `<p class="muted"><strong>覆盖核对：</strong>${escapeHtml(labels[status.state])}；<strong>扫描页：</strong>${escapeHtml(page)}；<strong>下次核对：</strong>${escapeHtml(formatBeijingDateTime(status.nextDueAt))}</p><p class="muted"><strong>上次遍历结束：</strong>${escapeHtml(formatBeijingDateTime(status.lastTraversalEndedAt))}；<strong>覆盖缺口早于：</strong>${escapeHtml(formatBeijingDateTime(status.coverageGapBefore))}</p>`;
}

export function commentAdminContent(result: { items: Array<Record<string, unknown>>; total: number; limit: number; offset: number }, query: CommentListQuery, csrf: string, data: { columns: CommentAdminColumn[]; commentScheduler: CommentSchedulerControlSetting; retention: CommentRetentionSettings; cleanup?: CommentCleanupResult; runnerActive?: boolean }): string {
  const previous = result.offset > 0 ? `<a class="secondary button-link" href="/admin/comments?offset=${Math.max(0, result.offset - result.limit)}&limit=${result.limit}">上一页</a>` : '';
  const next = result.offset + result.items.length < result.total ? `<a class="secondary button-link" href="/admin/comments?offset=${result.offset + result.limit}&limit=${result.limit}">下一页</a>` : '';
  const cards = result.items.length ? result.items.map((item) => `<article class="comment-card"><header><strong>${escapeHtml(item.author)}</strong><span class="muted">${escapeHtml(formatBeijingDateTime(String(item.postedAt ?? '')))}</span><span class="dispatch-badge">${escapeHtml(adminLabel(commentCategoryLabels, item.category))}</span></header><p>${escapeHtml(item.bodyText)}</p><footer><span class="muted">${escapeHtml(String(item.sourceName ?? ''))} / ${escapeHtml(String(item.columnName ?? ''))} · ${item.issueNo ?? '期号未知'} · ${escapeHtml(adminLabel(commentFilterStateLabels, item.filterState))}</span><a href="${escapeHtml(String(item.sourceUrl ?? '#'))}" rel="noreferrer noopener">原文</a></footer></article>`).join('') : '<p class="muted">暂无评论记录；请先创建绑定多说评论入口的来源栏目。</p>';
  const categoryOptions = Object.entries(commentCategoryLabels).map(([value, label]) => `<option value="${value}"${query.category === value ? ' selected' : ''}>${label}</option>`).join('');
  const filterStateOptions = Object.entries(commentFilterStateLabels).map(([value, label]) => `<option value="${value}"${query.filterState === value ? ' selected' : ''}>${label}</option>`).join('');
  const selectedColumn = data.columns.find((column) => `${column.sourceId}:${column.columnId}` === query.commentColumn) ?? data.columns[0];
  const selectedValue = selectedColumn ? `${selectedColumn.sourceId}:${selectedColumn.columnId}` : '';
  const columnOptions = data.columns.map((column) => {
    const value = `${column.sourceId}:${column.columnId}`;
    return `<option value="${escapeHtml(value)}"${value === selectedValue ? ' selected' : ''}>${escapeHtml(column.sourceName)} / ${escapeHtml(column.columnName)}（${column.commentCount}条）</option>`;
  }).join('');
  const stateLabels: Record<string, string> = { idle: '空闲', running: '采集中', backoff: '退避等待续采', paused: '已暂停', error: '错误' };
  const runLabels: Record<string, string> = { queued: '已提交 GitHub Actions，等待 Runner', completed: '已完成', partial: '部分完成', failed: '失败', running: '执行中' };
  const syncNotice = query.syncStatus ? `<section class="panel"><strong>本次手动采集：${escapeHtml(runLabels[query.syncStatus] ?? query.syncStatus)}</strong><p class="muted">Run：${escapeHtml(query.syncRunId ?? '未生成')}${query.syncInserted === undefined ? '' : `；新增 ${query.syncInserted} 条`}${query.syncUpdated === undefined ? '' : `；更新 ${query.syncUpdated} 条`}${query.syncDeduplicated === undefined ? '' : `；去重 ${query.syncDeduplicated} 条`}${query.syncContinuations === undefined ? '' : `；已续采 ${query.syncContinuations} 批`}${query.syncError ? `；错误：${escapeHtml(query.syncError)}` : ''}</p></section>` : '';
  const cursorResetNotice = query.cursorReset ? `<section class="panel"><strong>评论同步游标已重置</strong><p class="muted">栏目：${escapeHtml(query.cursorResetColumn ?? '已选栏目')}。现在请点击“立即采集”，系统才会从源站第一批开始重新扫描；重置本身不会自动采集。</p></section>` : '';
  const statusCards = data.columns.length ? data.columns.map((column) => {
    const reconciliation = (column as CommentAdminColumn & { reconciliation?: CommentReconciliationStatus | null }).reconciliation;
    const reconciliationHtml = commentReconciliationStatusHtml(reconciliation);
    const heartbeatAge = elapsedSince(column.stateUpdatedAt);
    const runAge = elapsedSince(column.lastRunStartedAt);
    const stalled = column.status === 'running' && column.lastRunStatus === 'running' && heartbeatAge !== null && heartbeatAge >= 120_000;
    const stateLabel = stalled ? `已卡住（${durationText(heartbeatAge)}无心跳）` : column.status === 'backoff' && !column.lastError && column.backoffSeconds === 0 ? '部分完成，等待续采' : (stateLabels[column.status] ?? column.status);
    const phase = column.lastRunStatus === 'running'
      ? (column.lastRunPagesScanned > 0 ? `正在处理第 ${column.lastRunPagesScanned} 页` : '正在发现评论服务或等待首个响应')
      : column.lastRunStatus === 'partial' ? '已保存游标，等待下一批' : column.lastRunStatus === 'completed' ? (reconciliation ? '头部增量批次完成' : '本轮扫描完成') : column.lastRunStatus === 'failed' ? '本轮失败，等待处理' : '尚未运行';
    const runId = column.lastRunId ?? '未生成';
    const action = stalled ? `<form class="inline-form" method="post" action="/admin/comments/sync"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="commentColumn" value="${escapeHtml(`${column.sourceId}:${column.columnId}`)}"><button type="submit">恢复卡住任务并继续</button></form>` : '';
    return `<article class="panel" data-comment-status-card="${escapeHtml(`${column.sourceId}:${column.columnId}`)}" data-comment-running="${column.status === 'running' ? 'true' : 'false'}"><h3>${escapeHtml(column.sourceName)} / ${escapeHtml(column.columnName)}</h3><p><strong>采集状态：</strong>${escapeHtml(stateLabel)}；<strong>评论数：</strong>${column.commentCount}</p><p class="muted"><strong>当前阶段：</strong>${escapeHtml(phase)}；<strong>Run：</strong><code>${escapeHtml(runId)}</code></p><p class="muted"><strong>${reconciliation ? '最近头部成功' : '最近成功'}：</strong>${escapeHtml(formatBeijingDateTime(column.lastSuccessAt))}；<strong>运行时长：</strong>${escapeHtml(durationText(runAge))}；<strong>最后心跳：</strong>${escapeHtml(formatBeijingDateTime(column.stateUpdatedAt))}（${escapeHtml(durationText(heartbeatAge))}前）</p><p class="muted"><strong>本批：</strong>扫描 ${column.lastRunPagesScanned} 页、发现 ${column.lastRunDiscovered} 条、新增 ${column.lastRunInserted} 条、更新 ${column.lastRunUpdated} 条、去重 ${Math.max(0, column.lastRunDiscovered - column.lastRunInserted - column.lastRunUpdated)} 条；<strong>游标：</strong>${escapeHtml(column.cursorKey ?? '—')}；<strong>下次续采：</strong>${escapeHtml(formatBeijingDateTime(column.nextRunAt))}</p>${reconciliationHtml}<p class=\"muted\"><strong>本批 D1：</strong>${column.lastRunUsage ? `读取 ${column.lastRunUsage.rowsRead} 行、写入 ${column.lastRunUsage.rowsWritten} 行、SQL ${column.lastRunUsage.queries} 次` : '未记录'}</p>${column.lastError ? `<p class="error"><strong>错误：</strong>${escapeHtml(column.lastError)}</p>` : ''}${action}</article>`;
  }).join('') : '<section class="panel"><p class="muted">没有启用且已批准的“多说评论”来源栏目。</p></section>';
  const commentControl = data.commentScheduler;
  const plan = commentRunnerScheduleStatus(new Date());
  const autoText = commentControl.effective ? '评论自动调度已开启；手动采集通过 GitHub Actions。' : '评论自动调度已关闭；管理员仍可通过 GitHub Actions 手动采集。';
  const commentControlPanel = `<section class="panel"><h2>评论自动调度</h2><p class="muted">自动执行方式：${data.runnerActive ? 'GitHub Actions Runner' : 'Worker（Runner 待真实验收及启用）'}。计划间隔：${plan.intervalMinutes}分钟；下次计划：${escapeHtml(formatBeijingDateTime(plan.nextPlannedUtc))}（北京时间）。实际启动可能受 GitHub 排队影响。</p><p class="muted">这是评论唯一的自动调度开关。文章/图片总调度、GitHub 分发和 Collector 授权不会控制评论；手动采集也不受此开关影响。${commentControl.lastError ? `当前结果：${escapeHtml(commentControl.lastResult)}；${escapeHtml(commentControl.lastError)}` : ''}</p><form class="inline-form" method="post" action="/admin/schedule/comment-control"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="enabled" value="${commentControl.enabled ? '0' : '1'}"><button type="submit">${commentControl.enabled ? '关闭评论自动调度' : '开启评论自动调度'}</button><span class="muted">当前：${commentControl.effective ? '已生效' : commentControl.enabled ? '受环境门禁阻断' : '已关闭'}</span></form></section>`;
  const syncScript = '<script src="/admin/app.js" defer></script>';
  return `${syncNotice}${cursorResetNotice}${commentControlPanel}<section class="panel"><form class="config-form" method="get" action="/admin/comments"><div class="form-grid"><label>昵称/正文<input name="q" value="${escapeHtml(query.q)}" placeholder="关键词"></label><label>精确昵称<input name="nickname" value="${escapeHtml(query.nickname)}"></label><label>期号<input name="issueNo" type="number" min="1" value="${query.issueNo ?? ''}"></label><label>分类<select name="category"><option value="">全部</option>${categoryOptions}</select></label><label>筛选状态<select name="filterState"><option value="">全部</option>${filterStateOptions}</select></label></div><div class="actions"><button type="submit">筛选</button><a class="secondary button-link" href="/admin/comments">清除</a></div></form></section><section class="comment-list"><div class="list-summary">共 ${result.total} 条评论</div>${cards}</section><div class="actions pagination">${previous}${next}</div><section class="panel"><h2>手动同步</h2><p class="muted">${autoText} 通过 GitHub Actions 标准 Runner 执行；中断后再次点击将从已保存游标续采。提交成功后查看运行记录。</p><form id="comment-sync-form" class="config-form" method="post" action="/admin/comments/sync"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><div class="form-grid"><label>评论来源栏目<select name="commentColumn" required>${columnOptions || '<option value="">暂无可用栏目</option>'}</select></label></div><button type="submit"${data.columns.length ? '' : ' disabled'}>立即采集 / 继续续采</button><p id="comment-sync-progress" class="muted" role="status"></p></form><form class="config-form" method="post" action="/admin/comments/sync/reset-cursor" onsubmit="return confirm('仅重置所选评论栏目的同步游标，不删除评论；下一次手动采集将从源站第一批开始扫描。确认继续？')"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><label>测试回采栏目<select name="commentColumn" required>${columnOptions || '<option value="">暂无可用栏目</option>'}</select></label><button class="secondary" type="submit"${data.columns.length ? '' : ' disabled'}>重置游标（测试回采）</button><p class="muted">此操作不会自动采集，也不会开启自动调度。重置后请再点击“立即采集”。</p></form></section>${statusCards}${commentCleanupPanel(csrf, data.retention, data.cleanup)}<section class="panel"><h2>筛选规则</h2><p class="muted">每行一个关键词或正则；规则仅作用于选中的“多说评论”栏目。</p><form class="config-form" method="post" action="/admin/comments/filters"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><div class="form-grid"><label>评论来源栏目<select name="commentColumn" required>${columnOptions || '<option value="">暂无可用栏目</option>'}</select></label><label>包含关键词<textarea name="includeKeywords"></textarea></label><label>排除关键词<textarea name="excludeKeywords"></textarea></label><label>包含正则<textarea name="includeRegex"></textarea></label><label>排除正则<textarea name="excludeRegex"></textarea></label><label>关注昵称<textarea name="watchlist"></textarea></label><label>屏蔽昵称<textarea name="blocklist"></textarea></label></div><button type="submit"${data.columns.length ? '' : ' disabled'}>保存筛选规则</button></form></section>${syncScript}`;
}

function adminDate(value: string | null | undefined): string {
  return formatBeijingDateTime(value);
}

function safeExternalHref(value: string): string {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : '#';
  } catch {
    return '#';
  }
}

const richTextTags = new Set(['a', 'b', 'strong', 'i', 'em', 'u', 's', 'span', 'font', 'br', 'p', 'div', 'section', 'article', 'blockquote', 'pre', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'img', 'hr']);
const richTextAttrs = new Set(['href', 'src', 'alt', 'title', 'style', 'class', 'colspan', 'rowspan', 'align', 'valign', 'width', 'height', 'border', 'cellpadding', 'cellspacing']);
const richTextStyleProperties = new Set(['color', 'background', 'background-color', 'font-weight', 'font-style', 'text-decoration', 'text-align', 'font-size', 'line-height', 'width', 'height', 'border', 'border-color', 'border-width', 'border-style']);

function safeRichTextStyle(value: string): string {
  if (/url\s*\(|expression\s*\(|javascript\s*:|@import/i.test(value)) return '';
  return value.split(';').map((rule) => {
    const separator = rule.indexOf(':');
    if (separator < 1) return '';
    const property = rule.slice(0, separator).trim().toLowerCase();
    const valuePart = rule.slice(separator + 1).trim();
    return richTextStyleProperties.has(property) && valuePart ? `${property}:${valuePart}` : '';
  }).filter(Boolean).join(';');
}

function safeRichTextUrl(value: string): string | undefined {
  try {
    const url = new URL(value, 'https://lottery-data-center-preview.invalid');
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
    return value;
  } catch {
    return undefined;
  }
}

function sanitizeRichText(value: string): string {
  return value.replace(/<!--[\s\S]*?-->/g, '').replace(/<\/?([a-z0-9]+)([^>]*)>/gi, (full, rawTag: string, rawAttrs: string) => {
    const tag = rawTag.toLowerCase();
    if (!richTextTags.has(tag)) return '';
    if (full.startsWith('</')) return `</${tag}>`;
    let attrs = '';
    for (const match of rawAttrs.matchAll(/([:\w-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gu)) {
      const name = match[1].toLowerCase();
      if (!richTextAttrs.has(name)) continue;
      const rawValue = match[2] ?? match[3] ?? match[4] ?? '';
      if (name === 'style') {
        const style = safeRichTextStyle(rawValue);
        if (style) attrs += ` style="${escapeHtml(style)}"`;
      } else if (name === 'href' || name === 'src') {
        const url = safeRichTextUrl(rawValue);
        if (url) attrs += ` ${name}="${escapeHtml(url)}"`;
      } else {
        attrs += ` ${name}="${escapeHtml(rawValue)}"`;
      }
    }
    return `<${tag}${attrs}>`;
  });
}

function htmlToText(value: string): string {
  return value
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\s*\/\s*(?:p|div|section|article|li|tr|table|ul|ol|blockquote|h[1-6])\s*>/gi, '\n')
    .replace(/<\s*(?:td|th)\b[^>]*>/gi, ' ')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_match, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&#x([\da-f]+);/gi, (_match, code: string) => String.fromCodePoint(Number.parseInt(code, 16)))
    .replace(/[ \t]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function articleQueryString(query: Partial<ArticleListQuery>, offset: number): string {
  const params = new URLSearchParams();
  if (query.q) params.set('q', query.q);
  if (query.channel) params.set('channel', query.channel);
  if (query.sourceId !== undefined) params.set('sourceId', String(query.sourceId));
  if (query.columnId !== undefined) params.set('columnId', String(query.columnId));
  if (query.collectionDate) params.set('collectionDate', query.collectionDate);
  if (query.allDates) params.set('allDates', '1');
  if (query.collectedFrom) params.set('collectedFrom', query.collectedFrom);
  if (query.collectedTo) params.set('collectedTo', query.collectedTo);
  params.set('offset', String(offset));
  params.set('limit', String(query.limit ?? 20));
  return `/admin/articles?${params.toString()}`;
}

function imageQueryString(query: Partial<ImageListQuery>, offset: number): string {
  const params = new URLSearchParams({ view: 'gallery', offset: String(offset), limit: String(query.limit ?? 20) });
  if (query.q) params.set('q', query.q);
  if (query.sourceId !== undefined) params.set('sourceId', String(query.sourceId));
  if (query.columnId !== undefined) params.set('columnId', String(query.columnId));
  if (query.issueNo !== undefined) params.set('issueNo', String(query.issueNo));
  if (query.collectionDate) params.set('collectionDate', query.collectionDate);
  if (query.allDates) params.set('allDates', '1');
  if (query.collectedFrom) params.set('collectedFrom', query.collectedFrom);
  if (query.collectedTo) params.set('collectedTo', query.collectedTo);
  return `/admin/articles?${params.toString()}`;
}

function collectionDateNav(dates: ReadonlyArray<CollectionDateOption>, href: (date?: string) => string, selected?: string, allDates?: boolean): string {
  if (!dates.length) return '';
  const all = `<a${allDates ? ' aria-current="page"' : ''} href="${href()}">全部日期</a>`;
  const links = dates.map((item) => `<a${!allDates && selected === item.date ? ' aria-current="page"' : ''} href="${href(item.date)}">${escapeHtml(item.date)}<small>（${item.count}）</small></a>`).join('');
  return `<nav class="collection-date-nav" aria-label="采集日期"><span>采集日期</span>${all}${links}</nav>`;
}

const articleStatusLabels: Record<string, string> = {
  approved: '已通过', pending_review: '待审核', rejected: '已拒绝',
};

function manualCollectionPanel(activeSourceId: number | undefined, columns: ReadonlyArray<ArticleFilterOptions['columns'][number]>, sources: ReadonlyArray<ArticleFilterOptions['sources'][number]>, csrf: string): string {
  if (activeSourceId === undefined) return `<section class="panel manual-collection-panel"><strong>批量手动采集</strong><p class="muted">请先选择一个来源，再选择该来源下的子栏目。一次操作只会提交同一来源的栏目。</p></section>`;
  const source = sources.find((item) => item.id === activeSourceId);
  const selectable = columns.filter((column) => column.sourceId === activeSourceId && column.isEnabled !== false && !/玄机诗|谜语|公式|全年资料|全年/.test(column.name) && !/poem|riddle|formula|yearly|annual/i.test(column.columnKey));
  const cards = selectable.map((column) => `<label class="manual-column-option" data-column-name="${escapeHtml(`${column.name} ${column.columnKey}`)}"><input type="checkbox" value="${column.id}"><span>${escapeHtml(column.name)}</span></label>`).join('');
  return `<section class="panel manual-collection-panel" data-manual-source-id="${activeSourceId}" data-csrf="${escapeHtml(csrf)}">
    <div class="manual-collection-head"><div><strong>批量手动采集${source ? ` · ${escapeHtml(source.name)}` : ''}</strong><p class="muted">只提交已启用的有效栏目；玄机诗、谜语、公式和全年资料不会进入采集。</p></div><span id="manual-selected-count">已选 0 个栏目</span></div>
    <div class="manual-collection-toolbar"><input id="manual-column-search" type="search" placeholder="搜索栏目"><button type="button" class="secondary" id="manual-select-all">全选</button><button type="button" class="secondary" id="manual-invert">反选</button><button type="button" class="secondary" id="manual-clear">清空</button></div>
    <div class="manual-column-grid" id="manual-column-grid">${cards || '<span class="muted">当前来源没有可手动采集的启用栏目。</span>'}</div>
    <div class="manual-collection-footer"><button type="button" id="manual-collect-button"${selectable.length ? '' : ' disabled'}>立即手动采集</button><span id="manual-collect-result" class="muted" role="status"></span></div>
  </section>`;
}

export function articleListContent(result: AdminArticleListResult, query: ArticleListQuery, options: ArticleFilterOptions, dates: ReadonlyArray<CollectionDateOption> = [], csrf = ''): string {
  const pages = Math.max(1, Math.ceil(result.total / result.limit));
  const currentPage = Math.floor(result.offset / result.limit) + 1;
  const previous = result.offset > 0 ? `<a class="secondary button-link" href="${articleQueryString(query, Math.max(0, result.offset - result.limit))}">上一页</a>` : '';
  const next = result.offset + result.items.length < result.total
    ? `<a class="secondary button-link" href="${articleQueryString(query, result.offset + result.limit)}">下一页</a>` : '';
  const sourceOptions = [`<option value="">全部来源</option>`, ...options.sources.map((source) =>
    `<option value="${source.id}"${query.sourceId === source.id ? ' selected' : ''}>${escapeHtml(source.name)}（${escapeHtml(source.sourceKey)}）</option>`)].join('');
  const columnOptions = [`<option value="">全部栏目</option>`, ...options.columns.filter((column) => query.sourceId === undefined || column.sourceId === query.sourceId).map((column) =>
    `<option value="${column.id}"${query.columnId === column.id ? ' selected' : ''}>${escapeHtml(column.name)}</option>`)].join('');
  const rows = result.items.length ? result.items.map((article) => `<tr>
      <td>${article.id}</td>
      <td><a href="/admin/articles/${article.id}">${escapeHtml(article.title)}</a></td>
      <td>${escapeHtml(article.sourceName)}<br><small>${escapeHtml(article.sourceKey)}</small></td>
      <td>${escapeHtml(article.columnName ?? '未关联栏目')}</td>
      <td>${escapeHtml(adminDate(article.publishedAt))}</td>
      <td>${escapeHtml(adminDate(article.collectedAt))}</td>
      <td>${escapeHtml(articleStatusLabels[article.reviewStatus] ?? article.reviewStatus)}</td>
      <td>${article.hasImages ? `有（${article.imageCount}）` : '无'}</td>
      <td><a href="/admin/articles/${article.id}">查看详情</a></td>
    </tr>`).join('') : '<tr><td colspan="9">没有符合条件的文章。</td></tr>';
  const nav = articleCenterNav('all', query.columnId === undefined ? query.channel : String(query.columnId), options.columns, options.sources, query.sourceId);
  const dateNav = collectionDateNav(dates, (date) => articleQueryString({ ...query, collectionDate: date, allDates: date === undefined }, 0), query.collectionDate, query.allDates);
  return `${nav}${manualCollectionPanel(query.sourceId, options.columns, options.sources, csrf)}${dateNav}
  <section class="panel">
      <form class="config-form article-filters" method="get" action="/admin/articles">
        ${query.channel ? `<input type="hidden" name="channel" value="${escapeHtml(query.channel)}">` : ''}
        ${query.collectionDate ? `<input type="hidden" name="collectionDate" value="${escapeHtml(query.collectionDate)}">` : ''}
        ${query.allDates ? '<input type="hidden" name="allDates" value="1">' : ''}
      <div class="form-grid">
        <label>标题、正文或 URL<input name="q" value="${escapeHtml(query.q)}" maxlength="120" placeholder="搜索文章"></label>
        <label>来源<select name="sourceId">${sourceOptions}</select></label>
        <label>栏目<select name="columnId">${columnOptions}</select></label>
        <label>采集起始日期<input type="date" name="collectedFrom" value="${escapeHtml(query.collectedFrom ?? '')}"></label>
        <label>采集结束日期<input type="date" name="collectedTo" value="${escapeHtml(query.collectedTo ?? '')}"></label>
      </div>
      <div class="actions"><button type="submit">筛选</button><a class="secondary button-link" href="/admin/articles">清除筛选</a></div>
    </form>
  </section>
  <section class="panel table-wrap">
    <div class="list-summary">共 ${result.total} 篇，第 ${currentPage}/${pages} 页</div>
    <table><thead><tr><th>ID</th><th>标题</th><th>来源</th><th>栏目</th><th>发布时间</th><th>采集时间</th><th>状态</th><th>图片</th><th>操作</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
    <div class="actions pagination">${previous}${next}</div>
  </section>
  <script src="/admin/app.js" defer></script>`;
}

export function articleCenterNav(active: 'overview' | 'all' | 'gallery' = 'all', activeChannel?: string, channels: ReadonlyArray<ArticleFilterOptions['columns'][number]> = [], sources: ReadonlyArray<ArticleFilterOptions['sources'][number]> = [], activeSourceId?: number): string {
  const links = [
    ['overview', '资料总览', '/admin/articles?view=overview'],
    ['all', '全部资料', '/admin/articles'],
    ['gallery', '图片图库', '/admin/articles?view=gallery'],
  ] as const;
  const legacyChannelLinks = sources.length ? '' : channels.map((column) => {
    const label = `${column.sourceName} / ${column.name}`;
    const href = `/admin/articles?view=all&columnId=${column.id}`;
    return `<a${activeChannel === String(column.id) || activeChannel === column.columnKey ? ' aria-current="page"' : ''} href="${href}">${escapeHtml(label)}</a>`;
  }).join('');
  const sourceLinks = sources.length ? `<div class="article-sources"><span class="nav-divider">主栏目（按来源）</span><a${activeSourceId === undefined ? ' aria-current="page"' : ''} href="/admin/articles?view=${active}">全部来源</a>${sources.map((source) => `<a${activeSourceId === source.id ? ' aria-current="page"' : ''} href="/admin/articles?view=${active}&sourceId=${source.id}">${escapeHtml(source.name)}</a>`).join('')}</div>` : '';
  const selectedColumns = activeSourceId === undefined ? [] : channels.filter((column) => column.sourceId === activeSourceId);
  const subLinks = sources.length && activeSourceId !== undefined ? `<div class="article-subcolumns"><span class="nav-divider">${escapeHtml(sources.find((source) => source.id === activeSourceId)?.name ?? '当前来源')} — 子栏目</span><a${activeChannel === undefined ? ' aria-current="page"' : ''} href="/admin/articles?view=${active}&sourceId=${activeSourceId}">全部栏目</a>${selectedColumns.map((column) => `<a${activeChannel === String(column.id) ? ' aria-current="page"' : ''} href="/admin/articles?view=${active}&sourceId=${activeSourceId}&columnId=${column.id}">${escapeHtml(column.name)}</a>`).join('')}</div>` : '';
  return `<nav class="article-center-nav" aria-label="图文资料中心内部导航">${links.map(([key, label, href]) => `<a${key === active ? ' aria-current="page"' : ''} href="${href}">${label}</a>`).join('')}${sourceLinks}${subLinks}${!sources.length && channels.length ? '<span class="nav-divider">采集分栏目</span>' : ''}${legacyChannelLinks}</nav>`;
}

export function articleOverviewContent(stats: { currentIssue: number | null; activeChannels: number; articles: number; images: number; todayArticles: number; todayImages: number; uploadedImages: number; failedImages: number; pending: number; duplicates: number }, channels: ReadonlyArray<ArticleFilterOptions['columns'][number]> = [], sources: ReadonlyArray<ArticleFilterOptions['sources'][number]> = []): string {
  return `${articleCenterNav('overview', undefined, channels, sources)}<div class="metrics">${[
    ['当前采集期数', stats.currentIssue ?? '待识别'], ['有效栏目', stats.activeChannels], ['当期文章', stats.articles], ['当期图片', stats.images],
    ['今日新增文章', stats.todayArticles], ['今日新增图片', stats.todayImages], ['上传成功', stats.uploadedImages], ['上传失败', stats.failedImages],
    ['待处理', stats.pending], ['重复数据', stats.duplicates],
  ].map(([label, value]) => `<div class="panel metric"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong></div>`).join('')}</div><section class="panel"><p class="muted">统计来自当前 Worker 绑定的 D1 articles、images、article_images、image_uploads 和 source_columns。</p></section>`;
}

export function imageGalleryContent(result: AdminImageListResult, query: ImageListQuery, channels: ReadonlyArray<ArticleFilterOptions['columns'][number]> = [], sources: ReadonlyArray<ArticleFilterOptions['sources'][number]> = [], dates: ReadonlyArray<CollectionDateOption> = [], csrf = ''): string {
  const pages = Math.max(1, Math.ceil(result.total / result.limit));
  const currentPage = Math.floor(result.offset / result.limit) + 1;
  const previous = result.offset > 0 ? `<a class="secondary button-link" href="${imageQueryString(query, Math.max(0, result.offset - result.limit))}">上一页</a>` : '';
  const next = result.offset + result.items.length < result.total ? `<a class="secondary button-link" href="${imageQueryString(query, result.offset + result.limit)}">下一页</a>` : '';
  const rows = result.items.length ? result.items.map((image) => `<tr><td>${image.id}</td><td><a href="${escapeHtml(image.url)}"><img class="gallery-thumb" src="${escapeHtml(image.url)}" alt="图片 ${image.id}" loading="lazy"></a></td><td>${escapeHtml(image.articleTitle ?? '独立图库图片')}</td><td>${escapeHtml(image.sourceName ?? '—')}</td><td>${escapeHtml(image.columnName ?? '—')}</td><td>${image.issueNo ?? '待识别'}</td><td>${escapeHtml(image.contentType)}</td><td>${image.byteSize}</td><td>${image.articleCount}</td><td><code>${escapeHtml(image.sha256.slice(0, 16))}…</code></td></tr>`).join('') : '<tr><td colspan="10">没有图片。</td></tr>';
  const nav = articleCenterNav('gallery', query.columnId === undefined ? undefined : String(query.columnId), channels, sources, query.sourceId);
  const dateNav = collectionDateNav(dates, (date) => imageQueryString({ ...query, collectionDate: date, allDates: date === undefined }, 0), query.collectionDate, query.allDates);
  const sourceOptions = [`<option value="">全部来源</option>`, ...sources.map((source) => `<option value="${source.id}"${query.sourceId === source.id ? ' selected' : ''}>${escapeHtml(source.name)}</option>`)].join('');
  const columnOptions = [`<option value="">全部栏目</option>`, ...channels.filter((column) => query.sourceId === undefined || column.sourceId === query.sourceId).map((column) => `<option value="${column.id}"${query.columnId === column.id ? ' selected' : ''}>${escapeHtml(column.name)}</option>`)].join('');
  return `${nav}${manualCollectionPanel(query.sourceId, channels, sources, csrf)}${dateNav}<section class="panel"><form class="config-form" method="get" action="/admin/articles"><input type="hidden" name="view" value="gallery">${query.collectionDate ? `<input type="hidden" name="collectionDate" value="${escapeHtml(query.collectionDate)}">` : ''}${query.allDates ? '<input type="hidden" name="allDates" value="1">' : ''}<div class="form-grid"><label>搜索<input name="q" value="${escapeHtml(query.q)}" placeholder="标题、对象键或 URL"></label><label>来源<select name="sourceId">${sourceOptions}</select></label><label>栏目<select name="columnId">${columnOptions}</select></label><label>期数<input name="issueNo" type="number" min="1" value="${query.issueNo ?? ''}"></label><label>采集起始日期<input type="date" name="collectedFrom" value="${escapeHtml(query.collectedFrom ?? '')}"></label><label>采集结束日期<input type="date" name="collectedTo" value="${escapeHtml(query.collectedTo ?? '')}"></label></div><button type="submit">筛选</button></form></section><section class="panel table-wrap"><div class="list-summary">共 ${result.total} 张，第 ${currentPage}/${pages} 页</div><table><thead><tr><th>ID</th><th>预览</th><th>关联文章</th><th>来源</th><th>栏目</th><th>期数</th><th>MIME</th><th>大小</th><th>关联数</th><th>SHA-256</th></tr></thead><tbody>${rows}</tbody></table><div class="actions pagination">${previous}${next}</div></section><script src="/admin/app.js" defer></script>`;
}

export function articleDetailContent(article: AdminArticleDetail): string {
  const bodyText = article.bodyText || htmlToText(article.bodyHtml);
  const body = article.bodyHtml ? sanitizeRichText(article.bodyHtml) : bodyText.split(/\r?\n/).map((line) => escapeHtml(line)).join('<br>');
  const images = article.images.length ? `<div class="article-images">${article.images.map((image) =>
    `<figure><a href="${escapeHtml(image.url)}"><img src="${escapeHtml(image.url)}" alt="文章图片 ${image.sortOrder + 1}" loading="lazy"></a><figcaption>${escapeHtml(image.contentType)} · ${image.byteSize} bytes · SHA-256 ${escapeHtml(image.sha256)}</figcaption></figure>`).join('')}</div>` : '<p class="muted">本文没有图片。</p>';
  const sourceUrl = safeExternalHref(article.sourceUrl);
  return `<section class="panel article-detail">
    <dl class="article-meta">
      <dt>文章 ID</dt><dd>${article.id}</dd>
      <dt>来源</dt><dd>${escapeHtml(article.sourceName)}（${escapeHtml(article.sourceKey)}）</dd>
      <dt>栏目</dt><dd>${escapeHtml(article.columnName ?? article.categoryName ?? '未关联栏目')}</dd>
      <dt>发布时间</dt><dd>${escapeHtml(adminDate(article.publishedAt))}</dd>
      <dt>采集时间</dt><dd>${escapeHtml(adminDate(article.collectedAt))}</dd>
      <dt>审核状态</dt><dd>${escapeHtml(articleStatusLabels[article.reviewStatus] ?? article.reviewStatus)}</dd>
      <dt>原始文章</dt><dd><a href="${escapeHtml(sourceUrl)}" rel="noreferrer noopener">${escapeHtml(article.sourceUrl)}</a></dd>
    </dl>
    <h2>${escapeHtml(article.title)}</h2>
    <div class="article-body rich-article-body">${body || '<span class="muted">暂无正文</span>'}</div>
  </section>
  <section class="panel"><h2>图片资源</h2>${images}</section>
  <p class="actions"><a class="secondary button-link" href="/admin/articles">返回文章列表</a></p>`;
}

function checked(value: boolean): string { return value ? ' checked' : ''; }

function selected(value: string, expected: string): string { return value === expected ? ' selected' : ''; }

function licenseOptions(value: string): string {
  return ['approved', 'pending_review', 'rejected', 'suspended', 'expired']
    .map((status) => `<option value="${status}"${selected(value, status)}>${adminLabel(sourceLicenseLabels, status)}</option>`).join('');
}

function sourceEditForm(source: SourceOverview, csrf: string): string {
  return `<details class="config-card"><summary>${escapeHtml(source.name)}（${escapeHtml(source.sourceKey)}）</summary>
    <form class="config-form" action="/admin/sources/${source.id}/edit" method="post">
      ${csrfField(csrf)}
      <div class="form-grid">
        <label>标识<input name="sourceKey" value="${escapeHtml(source.sourceKey)}" required maxlength="80"></label>
        <label>名称<input name="name" value="${escapeHtml(source.name)}" required maxlength="120"></label>
        <label>基础地址<input name="baseUrl" type="url" value="${escapeHtml(source.baseUrl)}" required></label>
        <label>主页地址<input name="homepageUrl" type="url" value="${escapeHtml(source.homepageUrl)}" required></label>
        <label>彩种标识<input name="lotteryId" value="${escapeHtml(source.lotteryId ?? '')}" maxlength="100"></label>
        <label>许可状态<select name="licenseStatus">${licenseOptions(source.licenseStatus)}</select></label>
        <label>访问状态<input name="accessStatus" value="${escapeHtml(source.accessStatus)}" maxlength="40"></label>
        <label>请求超时（毫秒）<input name="requestTimeoutMs" type="number" min="1000" max="120000" value="${source.requestTimeoutMs}" required></label>
        <label>并发数<input name="concurrencyLimit" type="number" min="1" max="8" value="${source.concurrencyLimit}" required></label>
        <label>重试次数<input name="retryLimit" type="number" min="1" max="5" value="${source.retryLimit}" required></label>
      </div>
      <label><input type="checkbox" name="isEnabled" value="1"${checked(source.isEnabled === 1)}> 启用来源</label>
      <div class="actions"><button type="submit">保存来源</button>
        <button formaction="/admin/sources/${source.id}/delete" type="submit" class="secondary">删除来源</button></div>
    </form>
    <div class="source-meta muted">许可：${escapeHtml(source.licenseStatus)} · 访问：${escapeHtml(source.accessStatus)} · 规则版本：${source.rulesVersion}</div>
    <div class="column-list">${source.columns.length ? source.columns.map((column) => columnEditForm(column, csrf)).join('') : '<p class="muted">暂无栏目。</p>'}</div>
    <form class="config-form compact" action="/admin/sources/${source.id}/columns/create" method="post">
      ${csrfField(csrf)}<h3>新增栏目</h3>
      <div class="form-grid">
        <label>栏目标识<input name="columnKey" required maxlength="80"></label>
        <label>栏目名称<input name="columnName" required maxlength="120"></label>
        <label>列表地址<input name="listUrl" type="url" required></label>
        <label>间隔（分钟）<input name="intervalMinutes" type="number" min="1" max="1440" value="30" required></label>
        <label>开始时间<input name="startTime" pattern="^([01]\\d|2[0-3]):[0-5]\\d$" value="08:00" required></label>
        <label>结束时间<input name="endTime" pattern="^([01]\\d|2[0-3]):[0-5]\\d$" value="20:30" required></label>
        <label>文章数量模式<select name="articleLimitMode"><option value="fixed">固定上限</option><option value="auto" selected>Auto：发现完当前期</option></select></label>
        <label>图片数量模式<select name="imageLimitMode"><option value="fixed">固定上限</option><option value="auto" selected>Auto：发现完当前期</option></select></label>
        <label>固定文章上限（Auto 忽略）<input name="articleLimit" type="number" min="1" max="100" value="1" required></label>
        <label>固定图片上限（Auto 忽略）<input name="imageLimit" type="number" min="0" max="100" value="1" required></label>
        <label>最大分页<input name="maxPages" type="number" min="1" max="100" value="20" required></label>
        <label>最大请求数<input name="maxRequests" type="number" min="1" max="1000" value="500" required></label>
        <label>最大执行秒数<input name="timeBudgetSeconds" type="number" min="1" max="900" value="600" required></label>
        <label>最大图片数（安全上限）<input name="maxImages" type="number" min="0" max="100" value="100" required></label>
        <label>最大文章数（安全上限）<input name="maxArticles" type="number" min="1" max="500" value="100" required></label>
        <label>文章链接选择器<input name="articleLinkSelector" required></label>
        <label>标题选择器<input name="titleSelector" required></label>
        <label>正文选择器<input name="bodySelector" required></label>
      </div>
      <label><input type="checkbox" name="autoScheduleEnabled" value="1" checked> 启用自动调度（文章/图片栏目）</label>
      <p class="muted">多说评论不使用此栏目开关；评论自动调度请到“采集调度”页使用独立开关。</p>
      <button type="submit">新增栏目</button>
    </form>
    <form class="config-form compact" action="/admin/sources/${source.id}/columns/bulk-create" method="post">
      ${csrfField(csrf)}<h3>批量新增栏目</h3>
      <p class="muted">仅用于受控注册已核验栏目。每项需包含 columnKey、name、listUrl、articleLinkSelector、titleSelector、bodySelector；批量写入默认使用 Auto，自动调度保持关闭。</p>
      <label>栏目 JSON 数组<textarea name="columnsJson" rows="6" required placeholder='[{"columnKey":"amzc-text-1","name":"澳门挂牌","listUrl":"https://b.amzc.cc/list.aspx?id=1","articleLinkSelector":"a[href*=&quot;article.aspx?id=&quot;]","titleSelector":"h1","bodySelector":"div.box"}]'></textarea></label>
      <button type="submit">批量新增栏目</button>
    </form>
  </details>`;
}

function columnEditForm(column: SourceOverview['columns'][number], csrf: string): string {
  const schedule = column.schedule;
  const isCommentColumn = column.columnKey === '多说评论';
  return `<details class="column-card"><summary>${escapeHtml(column.name)}（${escapeHtml(column.columnKey)}） · ${column.isEnabled === 1 ? '启用' : '停用'}</summary>
    <form class="config-form compact" action="/admin/columns/${column.id}/edit" method="post">
      ${csrfField(csrf)}
      <div class="form-grid">
        <label>栏目标识<input name="columnKey" value="${escapeHtml(column.columnKey)}" required maxlength="80"></label>
        <label>栏目名称<input name="columnName" value="${escapeHtml(column.name)}" required maxlength="120"></label>
        <label>列表地址<input name="listUrl" type="url" value="${escapeHtml(column.listUrl)}" required></label>
        <label>间隔（分钟）<input name="intervalMinutes" type="number" min="1" max="1440" value="${escapeHtml(schedule.intervalMinutes ?? 30)}" required></label>
        <label>开始时间<input name="startTime" value="${escapeHtml(schedule.startTime ?? '08:00')}" required></label>
        <label>结束时间<input name="endTime" value="${escapeHtml(schedule.endTime ?? '20:30')}" required></label>
        <label>文章数量模式<select name="articleLimitMode"><option value="fixed"${column.articleLimitMode === 'fixed' ? ' selected' : ''}>固定上限</option><option value="auto"${column.articleLimitMode === 'auto' ? ' selected' : ''}>Auto：发现完当前期</option></select></label>
        <label>图片数量模式<select name="imageLimitMode"><option value="fixed"${column.imageLimitMode === 'fixed' ? ' selected' : ''}>固定上限</option><option value="auto"${column.imageLimitMode === 'auto' ? ' selected' : ''}>Auto：发现完当前期</option></select></label>
        <label>固定文章上限（Auto 忽略）<input name="articleLimit" type="number" min="1" max="100" value="${escapeHtml(column.articleLimit ?? schedule.articleLimit ?? 1)}" required></label>
        <label>固定图片上限（Auto 忽略）<input name="imageLimit" type="number" min="0" max="100" value="${escapeHtml(column.imageLimit ?? schedule.imageLimit ?? 1)}" required></label>
        <label>最大分页<input name="maxPages" type="number" min="1" max="100" value="${escapeHtml(schedule.maxPages ?? 20)}" required></label>
        <label>最大请求数<input name="maxRequests" type="number" min="1" max="1000" value="${escapeHtml(schedule.maxRequests ?? 500)}" required></label>
        <label>最大执行秒数<input name="timeBudgetSeconds" type="number" min="1" max="900" value="${escapeHtml(schedule.timeBudgetSeconds ?? 600)}" required></label>
        <label>最大图片数（安全上限）<input name="maxImages" type="number" min="0" max="100" value="${escapeHtml(schedule.maxImages ?? 100)}" required></label>
        <label>最大文章数（安全上限）<input name="maxArticles" type="number" min="1" max="500" value="${escapeHtml(schedule.maxArticles ?? 100)}" required></label>
        <label>文章链接选择器<input name="articleLinkSelector" value="${escapeHtml(column.rules.articleLinkSelector)}" required></label>
        <label>标题选择器<input name="titleSelector" value="${escapeHtml(column.rules.titleSelector)}" required></label>
        <label>正文选择器<input name="bodySelector" value="${escapeHtml(column.rules.bodySelector)}" required></label>
      </div>
      <label><input type="checkbox" name="isEnabled" value="1"${checked(column.isEnabled === 1)}> 启用栏目</label>
      ${isCommentColumn ? '<p class="muted">评论栏目不使用本栏目的“自动调度”字段；评论自动调度由“采集调度”页的独立开关统一控制。</p>' : `<label><input type="checkbox" name="autoScheduleEnabled" value="1"${checked(column.autoScheduleEnabled === 1)}> 启用自动调度</label>`}
      <div class="muted">当前模式：文章 ${escapeHtml(column.articleLimitMode)} / 图片 ${escapeHtml(column.imageLimitMode)} · 当前调度：${escapeHtml(column.lastRunAt ?? '尚未运行')} · 下次运行：${escapeHtml(column.nextRunAt ?? '待计算')}</div>
      <div class="actions"><button type="submit">保存栏目</button>
        <button formaction="/admin/columns/${column.id}/delete" type="submit" class="secondary">删除栏目</button>
        <button formaction="/admin/columns/${column.id}/run" type="submit">立即采集</button></div>
    </form>
  </details>`;
}

export function sourcesContent(sources: SourceOverview[], csrf: string, bulkCreated = 0): string {
  const notice = bulkCreated > 0 ? `<p class="notice success" role="status">已批量新增 ${bulkCreated} 个栏目；自动调度保持关闭。</p>` : '';
  return `<section class="panel">
    <h2>动态来源与栏目</h2>
    <p class="muted">配置保存到 D1；调度器只登记任务，网页采集由授权的 GitHub 执行器完成。</p>
    ${notice}
    <form class="config-form" action="/admin/sources/create" method="post">
      ${csrfField(csrf)}<h3>新增来源</h3>
      <div class="form-grid">
        <label>来源标识<input name="sourceKey" required maxlength="80" placeholder="example-site"></label>
        <label>来源名称<input name="name" required maxlength="120"></label>
        <label>基础地址<input name="baseUrl" type="url" required placeholder="https://example.com/"></label>
        <label>主页地址<input name="homepageUrl" type="url" required placeholder="https://example.com/"></label>
        <label>彩种标识<input name="lotteryId" maxlength="100"></label>
      </div>
      <button type="submit">登记来源</button>
    </form>
  </section>
  <section class="source-stack">${sources.length ? sources.map((source) => sourceEditForm(source, csrf)).join('') : '<section class="panel"><p>暂无已登记来源。</p></section>'}</section>`;
}

export function collectionContent(rows: Array<Record<string, unknown>>, csrf: string, taskDeleteNotice?: string): string {
  if (!rows.length) return '<section class="panel"><p>暂无采集任务。</p></section>';
  const label = collectionTaskStatusLabels;
  const deletable = new Set(['queued', 'failed', 'cancelled', 'no_update', 'retry_wait', 'partial']);
  const body = rows.map((row) => {
    const status = String(row.status ?? '');
    const resume = resumeProgressLabel(row.resumeState, row.nextRunAt);
    const id = escapeHtml(row.id);
    const dispatch = status === 'queued' && row.columnKey ? `<form class="dispatch-form" action="/admin/tasks/${id}/dispatch" method="post">${csrfField(csrf)}<button type="submit">分发一次</button></form>` : '';
    const deleteCheckbox = `<input type="checkbox" name="taskId" value="${id}" form="task-delete-form" aria-label="选择任务 ${id}" title="安全删除会按策略跳过不可删除任务；物理删除会删除任务控制记录">`;
    const deleteButton = deletable.has(status) ? `<form class="inline-form" action="/admin/tasks/${id}/delete" method="post" onsubmit="return confirm('确认删除任务 ${id}？仅删除任务记录，不删除文章、图片或 R2 对象。');">${csrfField(csrf)}<button class="secondary" type="submit">删除</button></form>` : '';
    const forceDeleteButton = `<form class="inline-form" action="/admin/tasks/${id}/force-delete" method="post" onsubmit="return confirm('确认物理删除任务 ${id}？将删除任务、Run、Ledger、租约、阶段数据和分发控制记录，不删除已入库文章及图片。');">${csrfField(csrf)}<button class="danger" type="submit">物理删除</button></form>`;
    return `<tr data-task-id="${id}"><td>${deleteCheckbox}<br>${id}</td><td>${escapeHtml(row.sourceKey ?? '—')} / ${escapeHtml(row.columnKey ?? '—')}</td><td>${escapeHtml(collectionTaskTypeLabels[String(row.taskType ?? '')] ?? row.taskType ?? '—')}</td><td>${escapeHtml(label[status] ?? status)}</td><td>${escapeHtml(collectionProgressLabels[String(row.progress ?? '')] ?? row.progress ?? '—')}<br><small>${escapeHtml(resume)}</small></td><td class="dispatch-cell"><span class="dispatch-badge dispatch-pending">等待分发</span><br><small class="dispatch-key">—</small></td><td class="github-run-cell">等待中</td><td>${escapeHtml(row.lastError ?? '—')}</td><td>${dispatch}<a class="secondary button-link" href="/admin/tasks/${id}/dispatch">分发详情</a>${status === 'queued' || status === 'running' ? `<form action="/admin/tasks/${id}/cancel" method="post">${csrfField(csrf)}<button class="secondary" type="submit">取消</button></form>` : ''}${status === 'failed' || status === 'cancelled' ? `<form action="/admin/tasks/${id}/retry" method="post">${csrfField(csrf)}<button type="submit">重试</button></form>` : ''}${deleteButton}${forceDeleteButton}</td></tr>`;
  }).join('');
  const notice = taskDeleteNotice ? `<p class="notice success" role="status">${escapeHtml(taskDeleteNotice)}</p>` : '';
  return `<section class="panel"><p class="muted">任务状态、分发状态、GitHub Actions 和 Collector 状态分别显示；页面会从 D1 自动恢复分发进度。</p>${notice}<div id="queue-reconciliation" class="queue-reconciliation">正在读取 D1 与 GitHub 分发队列状态…</div><form id="task-delete-form" action="/admin/tasks/delete" method="post" onsubmit="return confirm('确认按所选方式处理任务？安全删除会跳过有执行证据的任务；物理删除将清理全部任务控制记录。');">${csrfField(csrf)}<button class="secondary" type="button" id="select-all-tasks">选择所有任务</button> <button class="secondary" type="submit" name="deleteMode" value="safe">安全删除选中任务</button> <button class="danger" type="submit" name="deleteMode" value="force">物理删除选中任务</button></form><p class="muted">安全删除遵守保护策略；物理删除不按任务状态跳过，将删除全部任务控制记录，但不删除已入库文章和图片。</p></section>
  <section class="panel table-wrap"><table><thead><tr><th>选择/ID</th><th>来源/栏目</th><th>类型</th><th>Task 状态</th><th>Collector 状态</th><th>Dispatch 状态</th><th>GitHub Run</th><th>错误</th><th>操作</th></tr></thead><tbody>${body}</tbody></table></section>
  <script src="/admin/app.js" defer></script>`;
}

export function collectionControlContent(settings: CollectionControlSetting[], commentScheduler: CommentSchedulerControlSetting, csrf: string, scheduleHealth?: CommentScheduleHealth): string {
  const names: Record<string, string> = {
    auto_scheduler: '文章/图片自动调度', github_dispatch: 'GitHub 自动分发',
    preview_collector: 'Preview Collector 执行授权', auto_retry: '自动失败重试', fixture: 'Fixture 测试',
  };
  const rows = settings.map((setting) => `<tr>
    <td>${escapeHtml(names[setting.key] ?? setting.key)}</td>
    <td><span class="dispatch-badge dispatch-${setting.effective ? 'succeeded' : 'disabled'}">${setting.effective ? '已生效' : setting.enabled ? '受环境门禁阻断' : '已关闭'}</span></td>
    <td>${setting.enabled ? '开启意图' : '关闭意图'}</td><td>${adminDate(setting.updatedAt)} · ${escapeHtml(setting.updatedBy)}</td>
    <td>${escapeHtml(setting.lastResult)}${setting.lastError ? `<br><small>${escapeHtml(setting.lastError)}</small>` : ''}</td>
    <td><form class="inline-form" action="/admin/schedule/control" method="post">${csrfField(csrf)}<input type="hidden" name="key" value="${escapeHtml(setting.key)}"><input type="hidden" name="enabled" value="${setting.enabled ? '0' : '1'}"><button type="submit">${setting.enabled ? '关闭' : '开启'}</button></form></td>
  </tr>`).join('');
  const commentResult = commentScheduler.lastError ? `${escapeHtml(commentScheduler.lastResult)}<br><small>${escapeHtml(commentScheduler.lastError)}</small>` : escapeHtml(commentScheduler.lastResult);
  const health = scheduleHealth;
  const healthState = health?.state === 'unavailable' ? `读取失败：${escapeHtml(health.stateError ?? '未知错误')}` : health ? '已读取持久化状态' : '未读取';
  const healthLastRun = health?.lastObservedRunAt ? `${adminDate(health.lastObservedRunAt)}（${escapeHtml(health.lastObservedRunStatus ?? '未知')}）` : '暂无可观测运行';
  const healthLastSuccess = health?.lastSuccessAt ? adminDate(health.lastSuccessAt) : '暂无成功记录';
  const healthDuration = health?.recentRunDurationMs == null ? '未记录' : `${Math.max(0, Math.round(health.recentRunDurationMs / 1000))} 秒`;
  const healthMissedClass = health?.missedSchedule === 'possible' ? 'error' : health?.missedSchedule === 'unknown' ? 'notice' : 'success';
  const healthLeaseText = health ? (health.activeLeaseCount ? `${health.activeLeaseCount} 个执行中` : '无活动租约') : '未读取';
  const healthPartialText = health ? (health.partialContinuationCount ? `${health.partialContinuationCount} 个栏目等待续采` : '无待续采栏目') : '未读取';
  const healthFailure = health?.failureReason ? `<p class="error"><strong>最近失败原因：</strong>${escapeHtml(health.failureReason)}</p>` : '<p class="muted">最近失败原因：无</p>';
  const healthPanel = health ? `<section class="panel" data-comment-schedule-health><h2>评论调度健康状态</h2>
      <p class="muted">状态：${healthState}；计划间隔：${health.intervalMinutes} 分钟；下一计划：${adminDate(health.nextPlannedAt)}（北京时间）</p>
      <div class="stats-grid"><div class="metric panel"><span>最近可观测运行</span><strong>${escapeHtml(healthLastRun)}</strong></div><div class="metric panel"><span>最近成功</span><strong>${escapeHtml(healthLastSuccess)}</strong></div><div class="metric panel"><span>最近运行耗时</span><strong>${escapeHtml(healthDuration)}</strong></div><div class="metric panel"><span>租约 / 续采</span><strong>${escapeHtml(`${healthLeaseText}；${healthPartialText}`)}</strong></div></div>
      <p class="muted"><strong>Worker 看门狗：</strong>${health.watchdogStatus ? `${escapeHtml(health.watchdogStatus)}；${escapeHtml(adminDate(health.watchdogUpdatedAt))}` : '尚未有记录（迁移未完成或尚未到计划槽）'}${health.watchdogSlotKey ? `；槽位 ${escapeHtml(health.watchdogSlotKey)}` : ''}${health.watchdogError ? `；错误 ${escapeHtml(health.watchdogError)}` : ''}</p>
      <p class="muted"><strong>最近 schedule Run：</strong>${health.lastScheduleRunAt ? `${adminDate(health.lastScheduleRunAt)}（${escapeHtml(health.lastScheduleRunStatus ?? '未知')}）` : '未单独持久化'}。${escapeHtml(health.lastScheduleRunNote)}</p>
      <p class="muted"><strong>GitHub 排队延迟：</strong>${health.scheduleDelayMs == null ? '未持久化，不能从评论运行时间推断' : `${Math.round(health.scheduleDelayMs / 1000)} 秒`}；<strong>最近运行耗时：</strong>${escapeHtml(healthDuration)}。</p>
      <p class="${healthMissedClass}"><strong>漏调度提示：</strong>${escapeHtml(health.missedScheduleMessage)}</p>${healthFailure}
      ${health.partialColumns.length ? `<details><summary>查看待续采栏目（${health.partialColumns.length}）</summary><ul>${health.partialColumns.map((column) => `<li>${escapeHtml(`${column.sourceName} / ${column.columnName}`)}：${escapeHtml(column.status)}；下次 ${escapeHtml(adminDate(column.nextRunAt))}</li>`).join('')}</ul></details>` : ''}
      ${health.leaseColumns.length ? `<details><summary>查看当前租约（${health.leaseColumns.length}）</summary><ul>${health.leaseColumns.map((column) => `<li>${escapeHtml(`${column.sourceName} / ${column.columnName}`)}：更新时间 ${escapeHtml(adminDate(column.stateUpdatedAt))}</li>`).join('')}</ul></details>` : ''}
    </section>` : '';
  return `<section class="panel"><h2>文章 / 图片总调度</h2>
    <p class="muted">这里的“文章/图片自动调度”只控制普通图文采集及其任务分发链路。设置持久化到 Preview D1；部署环境变量是安全上限，开启意图被环境阻断时不会伪造已生效。</p>
    <table><thead><tr><th>控制项</th><th>当前生效状态</th><th>管理员设置</th><th>更新时间/修改人</th><th>结果</th><th>操作</th></tr></thead><tbody>${rows}</tbody></table></section>
    <section class="panel"><h2>评论自动调度（独立开关）</h2>
      <p class="muted">此处只有一个评论自动调度开关，仅控制“多说评论”的定时同步。管理员手动点击“立即采集”通过 GitHub Actions 执行，不受此开关影响。栏目本身仍需保持启用，部署环境变量 COMMENT_SYNC_ENABLED 仍是安全上限。</p>
      <table><thead><tr><th>控制项</th><th>当前生效状态</th><th>管理员设置</th><th>更新时间/修改人</th><th>结果</th><th>操作</th></tr></thead><tbody><tr>
        <td>评论自动调度</td>
        <td><span class="dispatch-badge dispatch-${commentScheduler.effective ? 'succeeded' : commentScheduler.enabled ? 'disabled' : 'disabled'}">${commentScheduler.effective ? '已生效' : commentScheduler.enabled ? '受环境门禁阻断' : '已关闭'}</span></td>
        <td>${commentScheduler.enabled ? '开启意图' : '关闭意图'}</td><td>${adminDate(commentScheduler.updatedAt)} · ${escapeHtml(commentScheduler.updatedBy)}</td>
        <td>${commentResult}</td>
        <td><form class="inline-form" action="/admin/schedule/comment-control" method="post">${csrfField(csrf)}<input type="hidden" name="enabled" value="${commentScheduler.enabled ? '0' : '1'}"><button type="submit">${commentScheduler.enabled ? '关闭' : '开启'}</button></form></td>
      </tr></tbody></table>
      <p class="muted">总调度开关、GitHub 自动分发和 Preview Collector 执行授权不会控制评论；评论自动调度与手动采集由 GitHub Actions Runner 执行，Preview 只负责持久化租约、游标和结果。</p>
    </section>
    ${healthPanel}<section class="panel"><h2>执行关系</h2><ol><li>文章 / 图片：文章/图片自动调度 → GitHub 自动分发 → Preview Collector 执行授权</li><li>评论：评论自动调度独立运行；手动采集使用评论管理页面的独立入口</li></ol><p class="muted">暂停文章/图片总调度不会删除已创建任务，也不会中断已运行 Collector。</p></section>`;
}

export function dispatchDetailContent(detail: Record<string, unknown>): string {
  const task = (detail.task ?? {}) as Record<string, unknown>;
  const dispatch = (detail.dispatch ?? null) as Record<string, unknown> | null;
  const waiting = (value: unknown): string => value ? adminDate(String(value)) : '等待中';
  if (!dispatch) return `<section class="panel"><p>Task ${escapeHtml(task.id)} 当前尚未创建有效分发记录。</p><a class="secondary button-link" href="/admin/collection">返回采集任务</a></section>`;
  const times: Array<[string, unknown]> = [
    ['分发请求时间', dispatch.dispatchRequestedAt], ['GitHub 接收时间', dispatch.githubAcceptedAt],
    ['Actions 排队时间', dispatch.actionsQueuedAt], ['Runner 启动时间', dispatch.runnerStartedAt],
    ['Collector Claim 时间', dispatch.collectorClaimedAt], ['Collector 完成时间', dispatch.collectorCompletedAt],
  ];
  const durations = (dispatch.durations ?? {}) as Record<string, unknown>;
  const duration = (value: unknown): string => Number.isFinite(Number(value)) ? `${Math.round(Number(value) / 1000)} 秒` : '等待中';
  const statistics = (dispatch.runStatistics ?? {}) as Record<string, unknown>;
  const metric = (key: string): string => statistics[key] === undefined ? '—' : String(statistics[key]);
  const detectedIssueCounts = statistics.detectedIssueCounts && typeof statistics.detectedIssueCounts === 'object' && !Array.isArray(statistics.detectedIssueCounts)
    ? Object.entries(statistics.detectedIssueCounts as Record<string, unknown>).map(([issue, count]) => `${issue}:${count}`).join('、') : '—';
  const failureSamples = Array.isArray(statistics.failureSamples) ? statistics.failureSamples as Array<Record<string, unknown>> : [];
  const failureDetails = failureSamples.length ? `<details><summary>失败样本（${failureSamples.length}）</summary><ul>${failureSamples.map((item) => `<li>${escapeHtml(item.stage)} · ${escapeHtml(item.url ?? '—')} · ${escapeHtml(item.message ?? '—')}</li>`).join('')}</ul></details>` : '';
  return `<section class="panel dispatch-detail"><h2>分发详情</h2><dl>
    <dt>Task ID</dt><dd>${escapeHtml(task.id)}</dd><dt>Task 状态</dt><dd>${escapeHtml(adminLabel(collectionTaskStatusLabels, task.status))}</dd>
    <dt>来源/栏目</dt><dd>${escapeHtml(task.sourceKey)} / ${escapeHtml(task.columnKey)}</dd>
    <dt>Dispatch Key</dt><dd><code>${escapeHtml(dispatch.dispatchKey)}</code></dd>
    <dt>执行尝试</dt><dd>${escapeHtml(dispatch.attempt ?? '—')} · Collector Run ${escapeHtml(dispatch.collectorRunId ?? '未领取')}</dd>
    <dt>Dispatch 状态</dt><dd><span class="dispatch-badge dispatch-${escapeHtml(dispatch.dispatchState)}">${escapeHtml(dispatch.dispatchLabel)}</span></dd>
    <dt>Collector 状态</dt><dd>${escapeHtml(dispatch.collectorStatusLabel ?? '未领取')}</dd>
    <dt>最终采集结果</dt><dd>${escapeHtml(dispatch.collectionOutcomeLabel ?? '未确定')}</dd>
    <dt>来源期号诊断</dt><dd>${escapeHtml(dispatch.sourceUpdateStatus ?? '—')}</dd>
    <dt>GitHub Run</dt><dd>${dispatch.githubRunUrl ? `<a href="${escapeHtml(dispatch.githubRunUrl)}" target="_blank" rel="noreferrer">${escapeHtml(dispatch.actionsRunId ?? '等待中')}</a>` : escapeHtml(dispatch.actionsRunId ?? '等待中')}</dd>
    ${times.map(([name, value]) => `<dt>${name}</dt><dd>${waiting(value)} <small>北京时间</small></dd>`).join('')}
    <dt>最后错误</dt><dd>${escapeHtml(dispatch.lastError ?? dispatch.runError ?? '—')}</dd><dt>错误代码</dt><dd>${escapeHtml(dispatch.lastErrorCode ?? '—')}</dd>
    <dt>采集统计</dt><dd>候选 ${escapeHtml(metric('candidateCount'))}；识别期号 ${escapeHtml(detectedIssueCounts)}；解析成功 ${escapeHtml(metric('articleCount'))}；新增入库 ${escapeHtml(metric('insertedArticleCount'))}；更新 ${escapeHtml(metric('updatedArticleCount'))}；重复跳过 ${escapeHtml(metric('deduplicatedArticleCount'))}；失败 ${escapeHtml(metric('failedCount'))}；图片 ${escapeHtml(metric('imageCount'))}；请求 ${escapeHtml(metric('requestCount'))}；耗时 ${escapeHtml(metric('wallTimeMs'))} ms${failureDetails}</dd>
    <dt>分发耗时</dt><dd>${duration(durations.dispatchMs)}</dd><dt>排队耗时</dt><dd>${duration(durations.queueMs)}</dd><dt>采集耗时</dt><dd>${duration(durations.collectionMs)}</dd><dt>总耗时</dt><dd>${duration(durations.totalMs)}</dd>
  </dl><a class="secondary button-link" href="/admin/collection">返回采集任务</a></section>`;
}

export function adminScript(): Response {
  const script = `(() => {
  const manualForm = document.getElementById('organizer-manual-form');
  if (manualForm) {
    const start = document.getElementById('organizer-manual-start');
    const stop = document.getElementById('organizer-manual-stop');
    const output = document.getElementById('organizer-manual-status');
    const catchUp = document.getElementById('organizer-manual-catchup');
    let running = false, stopping = false;
    stop.addEventListener('click', () => {
      stopping = true; stop.disabled = true;
      output.textContent += ' 正在等待当前请求结束。';
    });
    manualForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (running) return;
      const body = new URLSearchParams(new FormData(manualForm));
      running = true; stopping = false; start.disabled = true; stop.disabled = false;
      if (catchUp) catchUp.disabled = true;
      const started = Date.now();
      let read = 0, written = 0, requests = 0;
      output.textContent = '正在开始整理。';
      try {
        while (!stopping && requests < (body.get('catchUp') === '1' ? 40 : 12)) {
          const response = await fetch(manualForm.action, { method: 'POST', credentials: 'same-origin',
            headers: { accept: 'application/json' }, body: new URLSearchParams(body) });
          const result = await response.json();
          requests++;
          const pending = result.pending === true && result.error === (body.get('catchUp') === '1'
            ? 'article_organizer_catchup_pending' : 'article_organizer_rollover_pending');
          if (!response.ok || (!result.completed && !pending) || (result.completed && result.pending)) {
            throw new Error(result.error || '文章整理失败，请检查状态后重试。');
          }
          if (Number.isFinite(result.rowsRead) && Number.isFinite(result.rowsWritten)) {
            read += result.rowsRead; written += result.rowsWritten;
          } else if (pending) {
            output.textContent = '已执行 ' + requests + ' 次请求，资源用量未确认，续跑已暂停。'; return;
          }
          output.textContent = '已执行 ' + requests + ' 次请求，' + (body.get('catchUp') === '1' ? '补整理' : '整理') + '第 ' + result.currentIssue + ' 期，已存系列 ' + result.seriesCount + ' 个，D1 读取 ' + read + ' 行、写入 ' + written + ' 行。';
          if (result.completed) { output.textContent += ' 已完成，请刷新页面查看最新结果。'; return; }
          if (stopping) break;
          const catchUpMode = body.get('catchUp') === '1';
          if ((catchUpMode && (result.rowsRead >= 100000 || result.rowsWritten >= 20000))
            || read >= (catchUpMode ? 2000000 : 100000) || written >= (catchUpMode ? 250000 : 20000)
            || Date.now() - started >= (catchUpMode ? 900000 : 120000)) {
            output.textContent += ' 已达到本次预算，续跑已暂停。';
            if (catchUpMode && Array.isArray(result.queryDiagnostics)) {
              output.textContent += ' 本批高消耗查询：' + result.queryDiagnostics.map(q => q.rowsRead + ' 行 ' + q.query).join('；');
            }
            return;
          }
          // Historical catch-up shares the D1 rolling resource window with
          // normal traffic. Give each committed page a full window to drain.
          await new Promise(resolve => window.setTimeout(resolve, body.get('catchUp') === '1' ? 11000 : 500));
        }
        output.textContent += stopping ? ' 已停止，可再次点击立即整理继续。' : ' 已达到本次请求上限，续跑已暂停，可再次点击立即整理。';
      } catch (error) {
        output.textContent = '整理已停止，最后请求状态可能未确认。请刷新页面检查后重试。' + (error.message ? ' ' + error.message : '');
      } finally { running = false; start.disabled = false; stop.disabled = true; if (catchUp) catchUp.disabled = false; }
    });
  }
  const impactForm = document.getElementById('organizer-impact-form');
  if (impactForm) {
    const start = document.getElementById('organizer-impact-start');
    const stop = document.getElementById('organizer-impact-stop');
    const output = document.getElementById('organizer-impact-status');
    let running = false, stopping = false;
    stop.addEventListener('click', () => { stopping = true; stop.disabled = true; });
    impactForm.addEventListener('submit', async (event) => {
      if (event.submitter !== start) return;
      event.preventDefault();
      if (running) return;
      running = true; stopping = false; start.disabled = true; stop.disabled = false;
      let processed = 0, read = 0, written = 0;
      try {
        for (let batch = 1; batch <= 50 && !stopping; batch++) {
          const response = await fetch(impactForm.action, { method: 'POST', credentials: 'same-origin',
            headers: { accept: 'application/json' }, body: new URLSearchParams(new FormData(impactForm)) });
          const result = await response.json();
          if (!response.ok || !result.completed) throw new Error(result.error || '处理失败，请稍后继续。');
          processed += Number(result.processedSeries || 0);
          if (typeof result.rowsRead !== 'number' || typeof result.rowsWritten !== 'number') {
            output.textContent = '已执行 ' + batch + ' 批，资源用量未确认，续跑已暂停。'; return;
          }
          read += result.rowsRead; written += result.rowsWritten;
          output.textContent = '已执行 ' + batch + ' 批，处理 ' + processed + ' 个系列，D1 读取 ' + read + ' 行、写入 ' + written + ' 行。';
          if (!result.pending) { output.textContent += ' 已完成，请刷新页面查看最新状态。'; return; }
          if (read >= 100000 || written >= 20000) { output.textContent += ' 已达到本次资源预算，续跑已暂停。'; return; }
          await new Promise(resolve => window.setTimeout(resolve, 500));
        }
        output.textContent += stopping ? ' 已停止，进度已保存。' : ' 已达到本次批次上限，可继续执行。';
      } catch (error) { output.textContent = '已停止：' + (error.message || String(error)) + '；可从已保存进度继续。'; }
      finally { running = false; start.disabled = false; stop.disabled = true; }
    });
  }
  const labels = { pending: '等待分发', dispatching: '正在分发', accepted: 'GitHub 已接收', queued: 'GitHub 排队中', starting: '正在启动', running: '正在采集', succeeded: '分发及采集成功', partial: '部分完成', failed: '分发失败', timeout: '分发超时', disabled: '分发未启用', cancelled: '已取消' };
  const escape = (value) => String(value ?? '').replace(/[&<>\"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',"'":'&#39;'}[c]));
  const rows = [...document.querySelectorAll('[data-task-id]')];
  const started = Date.now();
  const queueSummary = document.querySelector('#queue-reconciliation');
  const update = (row, data) => {
    const cell = row.querySelector('.dispatch-cell');
    const runCell = row.querySelector('.github-run-cell');
    const d = data && data.dispatch;
    if (!cell || !runCell) return;
    if (!d) { cell.innerHTML = '<span class="dispatch-badge dispatch-pending">等待分发</span><br><small>—</small>'; runCell.textContent = '等待中'; return; }
    const state = labels[d.dispatchState] ? d.dispatchState : 'pending';
    const outcome = d.collectionOutcomeLabel ? '<br><small>最终：' + escape(d.collectionOutcomeLabel) + '</small>' : '';
    cell.innerHTML = '<span class="dispatch-badge dispatch-' + escape(state) + '">' + escape(labels[state]) + '</span>' + outcome + '<br><small>' + escape(d.dispatchKey) + '</small>';
    runCell.innerHTML = d.actionsRunId ? (d.githubRunUrl ? '<a href="' + escape(d.githubRunUrl) + '" target="_blank" rel="noreferrer">' + escape(d.actionsRunId) + '</a>' : escape(d.actionsRunId)) : '等待中';
    const error = row.children[7];
    if (error) error.textContent = d.lastError || '—';
  };
  const markUnavailable = (row, status = 0, detail = '') => {
    const cell = row.querySelector('.dispatch-cell');
    const runCell = row.querySelector('.github-run-cell');
    const suffix = status ? 'HTTP ' + status : '网络或会话错误';
    const message = detail ? '：' + escape(detail).slice(0, 240) : '';
    if (cell) cell.innerHTML = '<span class="dispatch-badge dispatch-failed">状态读取失败</span><br><small>' + suffix + message + '</small>';
    if (runCell) runCell.textContent = suffix;
  };
  const readError = async (response) => {
    const text = (await response.text()).trim();
    if (!text) return '';
    try {
      const value = JSON.parse(text);
      if (value && typeof value === 'object') return String(value.error || value.code || value.message || '').slice(0, 240);
    } catch (_) { /* keep the bounded plain-text diagnostic */ }
    return text.slice(0, 240);
  };
  const refresh = async () => {
    let cursor = 0;
    const refreshWorker = async () => {
      while (cursor < rows.length) {
        const row = rows[cursor++];
        const id = row.getAttribute('data-task-id');
        if (!id) continue;
        try {
          const response = await fetch('/api/admin/tasks/' + encodeURIComponent(id) + '/dispatch', { credentials: 'same-origin', cache: 'no-store' });
          if (!response.ok) markUnavailable(row, response.status, await readError(response));
          else {
            try { update(row, await response.json()); }
            catch (_) { markUnavailable(row, response.status, '响应格式无效'); }
          }
        } catch (_) { markUnavailable(row); }
      }
    };
    await Promise.all(Array.from({ length: Math.min(8, Math.max(rows.length, 1)) }, () => refreshWorker()));
    if (Date.now() - started < 600000) window.setTimeout(refresh, Date.now() - started < 120000 ? 3000 : 10000);
  };
  const refreshQueueSummary = async () => {
    if (!queueSummary) return;
    try {
      const response = await fetch('/api/admin/collection-queue-summary', { credentials: 'same-origin', cache: 'no-store' });
      if (!response.ok) throw new Error('HTTP ' + response.status + '：' + (await readError(response)));
      const s = await response.json();
      const mismatch = Number(s.d1WaitingDispatch || 0);
      queueSummary.innerHTML = '<strong>队列分层：</strong> D1 排队任务 ' + escape(s.d1Queued) + '；尚未创建 Dispatch ' + escape(s.d1WaitingDispatch) + '；GitHub 已接收/排队 ' + escape(s.githubQueued) + '；Collector 执行中 ' + escape(s.githubRunning) + '。<br><small>' + (mismatch ? 'D1 排队不等于 GitHub 队列：仍有 ' + escape(mismatch) + ' 个任务没有有效 Dispatch，本页不会自动补发历史任务。' : '已创建 Dispatch 的任务与 GitHub 控制面状态一致。') + '</small>';
      queueSummary.classList.toggle('queue-warning', mismatch > 0);
    } catch (error) {
      const message = String(error && error.message ? error.message : '网络或会话错误').slice(0, 300);
      queueSummary.textContent = '队列状态读取失败：' + message;
      queueSummary.classList.add('queue-warning');
    }
  };
  document.querySelectorAll('.dispatch-form').forEach((form) => form.addEventListener('submit', () => { const button = form.querySelector('button'); if (button) { button.disabled = true; button.textContent = '正在分发'; } }));
  const selectAll = document.querySelector('#select-all-tasks');
  if (selectAll) selectAll.addEventListener('click', () => {
    // Task rows are outside the bulk form and associate their checkboxes via form="task-delete-form".
    const boxes = [...document.querySelectorAll('input[name="taskId"][form="task-delete-form"]')];
    const shouldSelect = boxes.some((box) => !box.checked);
    boxes.forEach((box) => { box.checked = shouldSelect; });
    selectAll.textContent = shouldSelect ? '取消全选任务' : '选择所有任务';
  });
  const manualPanel = document.querySelector('.manual-collection-panel[data-manual-source-id]');
  if (manualPanel) {
    const boxes = () => [...manualPanel.querySelectorAll('.manual-column-option input[type="checkbox"]')];
    const visible = (box) => box.closest('.manual-column-option')?.getAttribute('hidden') !== 'true';
    const updateManualSelection = () => {
      const count = boxes().filter((box) => box.checked).length;
      const label = document.getElementById('manual-selected-count');
      const button = document.getElementById('manual-collect-button');
      if (label) label.textContent = '已选 ' + count + ' 个栏目';
      if (button) button.disabled = count === 0;
    };
    boxes().forEach((box) => box.addEventListener('change', updateManualSelection));
    document.getElementById('manual-select-all')?.addEventListener('click', () => { boxes().forEach((box) => { if (visible(box)) box.checked = true; }); updateManualSelection(); });
    document.getElementById('manual-invert')?.addEventListener('click', () => { boxes().forEach((box) => { if (visible(box)) box.checked = !box.checked; }); updateManualSelection(); });
    document.getElementById('manual-clear')?.addEventListener('click', () => { boxes().forEach((box) => { box.checked = false; }); updateManualSelection(); });
    document.getElementById('manual-column-search')?.addEventListener('input', (event) => {
      const query = String(event.target?.value || '').trim().toLowerCase();
      manualPanel.querySelectorAll('.manual-column-option').forEach((item) => {
        item.toggleAttribute('hidden', !String(item.getAttribute('data-column-name') || '').toLowerCase().includes(query));
      });
    });
    document.getElementById('manual-collect-button')?.addEventListener('click', async (event) => {
      const button = event.currentTarget;
      const result = document.getElementById('manual-collect-result');
      const columnIds = boxes().filter((box) => box.checked).map((box) => Number(box.value));
      if (!columnIds.length || button.disabled) return;
      button.disabled = true;
      if (result) result.textContent = '正在提交任务…';
      try {
        const response = await fetch('/api/admin/columns/manual-run-batch', {
          method: 'POST', credentials: 'same-origin',
          headers: { 'content-type': 'application/json', 'x-csrf-token': manualPanel.getAttribute('data-csrf') || '' },
          body: JSON.stringify({ columnIds }),
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || ('HTTP ' + response.status));
        const dispatchText = data.dispatchedCount === undefined ? '' : '，已进入分发 ' + data.dispatchedCount + ' 个，队列中 ' + (data.queuedCount || 0) + ' 个';
        const failureText = data.dispatchFailure ? '；分发未完成：' + data.dispatchFailure + '，任务已保留在队列中' : '';
        if (result) result.textContent = '已提交 ' + (data.submittedCount || 0) + ' 个栏目，跳过 ' + (data.skippedCount || 0) + ' 个' + dispatchText + failureText + '；任务状态请到采集任务查看。';
      } catch (error) {
        if (result) result.textContent = '提交失败：' + (error instanceof Error ? error.message : String(error));
      }
      updateManualSelection();
    });
    updateManualSelection();
  }
  const storagePanel = document.querySelector('.storage-audit-panel');
  if (storagePanel) {
    const csrf = storagePanel.getAttribute('data-csrf') || '';
    const auditBox = document.getElementById('storage-audit-result');
    const previewBox = document.getElementById('storage-preview-result');
    const fmt = (bytes) => (Number(bytes || 0) / 1024 / 1024).toFixed(2) + ' MB';
    const renderAudit = (data) => {
      const orphan = Array.isArray(data.orphanObjects) ? data.orphanObjects : [];
      if (!auditBox) return;
      auditBox.innerHTML = '<strong>R2：</strong> ' + data.r2.objectCount + ' 个对象，' + fmt(data.r2.byteCount) + '；<strong>D1：</strong> 有效图片记录 ' + data.d1.activeImageRows + '，文章图片关联 ' + data.d1.articleImageLinks + '，评论图片关联 ' + data.d1.commentImageLinks + '。<br><strong>待核查 R2 对象：</strong> ' + orphan.length + (orphan.length ? '<ul>' + orphan.map((item) => '<li><code>' + String(item.key).replace(/[&<>]/g, '') + '</code> · ' + fmt(item.size) + ' · ' + item.candidateType + '</li>').join('') + '</ul>' : '（无）') + '<br><small>未引用的 D1 图片记录：' + (data.unreferencedImageRows || []).length + '；缺失 R2 对象的 D1 记录：' + (data.missingObjects || []).length + '。</small>';
    };
    const loadStorageAudit = async () => {
      if (!auditBox) return;
      auditBox.textContent = '正在读取实际 R2 对象列表…';
      const controller = new AbortController();
      const timeout = window.setTimeout(() => controller.abort(), 45000);
      try {
        const response = await fetch('/api/admin/storage-audit', { credentials: 'same-origin', cache: 'no-store', signal: controller.signal });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || ('HTTP ' + response.status));
        if (!data.r2?.complete) throw new Error('R2对象列表未完整扫描，未生成可用核对结果。');
        renderAudit(data);
      } catch (error) {
        const message = error instanceof DOMException && error.name === 'AbortError'
          ? '扫描超过45秒，已安全停止；未执行删除，请稍后重试。'
          : (error instanceof Error ? error.message : String(error));
        auditBox.textContent = '存储核对失败：' + message;
        auditBox.classList.add('queue-warning');
      } finally {
        window.clearTimeout(timeout);
      }
    };
    document.getElementById('storage-audit-button')?.addEventListener('click', () => { void loadStorageAudit(); });
    document.getElementById('storage-preview-form')?.addEventListener('submit', async (event) => {
      event.preventDefault();
      const reason = String(document.getElementById('storage-preview-reason')?.value || '').trim();
      if (!reason || !previewBox) return;
      previewBox.textContent = '正在创建只读清理预览…';
      const controller = new AbortController();
      const timeout = window.setTimeout(() => controller.abort(), 45000);
      try {
        const response = await fetch('/api/admin/storage-cleanup/preview', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', 'x-csrf-token': csrf }, body: JSON.stringify({ reason }), signal: controller.signal });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || ('HTTP ' + response.status));
        const items = data.previewObjects || [];
        previewBox.innerHTML = '<p class="notice success">预览已保存：' + data.cleanupId + '，可删除对象 ' + items.length + ' 个。当前实现不会自动执行删除。</p>' + (items.length ? '<button type="button" id="storage-execute">确认物理删除预览对象</button>' : '<p class="muted">没有达到安全等待时间且未被引用的对象。</p>');
        document.getElementById('storage-execute')?.addEventListener('click', async () => {
          if (!window.confirm('确认只删除此预览中仍未被引用的对象？')) return;
          const execute = await fetch('/api/admin/storage-cleanup/' + encodeURIComponent(data.cleanupId) + '/execute', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', 'x-csrf-token': csrf }, body: JSON.stringify({ confirmed: true }) });
          const result = await execute.json();
          previewBox.textContent = execute.ok ? '清理结果：' + result.status + '，已删除 ' + result.deletedCount + ' 个，失败 ' + result.failedCount + ' 个。' : '清理失败：' + (result.error || ('HTTP ' + execute.status));
          await loadStorageAudit();
        });
      } catch (error) {
        const message = error instanceof DOMException && error.name === 'AbortError'
          ? '扫描超过45秒，已安全停止；未创建清理预览，请稍后重试。'
          : (error instanceof Error ? error.message : String(error));
        previewBox.textContent = '创建预览失败：' + message;
      } finally {
        window.clearTimeout(timeout);
      }
    });
    document.getElementById('unreferenced-image-preview-form')?.addEventListener('submit', async (event) => {
      event.preventDefault();
      const reason = String(document.getElementById('unreferenced-image-preview-reason')?.value || '').trim();
      const resultBox = document.getElementById('unreferenced-image-preview-result');
      if (!reason || !resultBox) return;
      resultBox.textContent = '正在创建未引用 D1 图片记录预览…';
      const controller = new AbortController();
      const timeout = window.setTimeout(() => controller.abort(), 45000);
      try {
        const response = await fetch('/api/admin/storage-cleanup/unreferenced/preview', {
          method: 'POST', credentials: 'same-origin',
          headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
          body: JSON.stringify({ reason }), signal: controller.signal,
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || ('HTTP ' + response.status));
        const items = Array.isArray(data.previewObjects) ? data.previewObjects : [];
        resultBox.innerHTML = '<p class="notice success">未引用 D1 图片记录预览已保存：' + data.cleanupId + '，可清理记录 ' + items.length + ' 条。</p>' + (items.length
          ? '<button type="button" id="unreferenced-image-execute">确认清理未引用 D1 图片记录</button>'
          : '<p class="muted">没有达到安全等待时间且仍未引用的 D1 图片记录。</p>');
        document.getElementById('unreferenced-image-execute')?.addEventListener('click', async () => {
          if (!window.confirm('确认物理删除预览中仍未被文章或评论引用的 D1 图片记录及对应 R2 对象？')) return;
          const execute = await fetch('/api/admin/storage-cleanup/unreferenced/' + encodeURIComponent(data.cleanupId) + '/execute', {
            method: 'POST', credentials: 'same-origin',
            headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
            body: JSON.stringify({ confirmed: true }),
          });
          const result = await execute.json();
          resultBox.textContent = execute.ok
            ? '清理结果：' + result.status + '，删除 D1 记录 ' + result.deletedRows + ' 条，R2 对象 ' + result.deletedObjects + ' 个，失败 ' + result.failedCount + ' 个。'
            : '清理失败：' + (result.error || ('HTTP ' + execute.status));
          await loadStorageAudit();
        });
      } catch (error) {
        const message = error instanceof DOMException && error.name === 'AbortError'
          ? '扫描超过45秒，已安全停止；未创建清理预览，请稍后重试。'
          : (error instanceof Error ? error.message : String(error));
        resultBox.textContent = '创建未引用记录预览失败：' + message;
      } finally {
        window.clearTimeout(timeout);
      }
    });
  }
  const drawPanel = document.getElementById('draw-recheck-panel');
  if (drawPanel) {
    const select = document.getElementById('draw-recheck-issue');
    const start = document.getElementById('draw-recheck-start');
    const reset = document.getElementById('draw-recheck-reset');
    const stop = document.getElementById('draw-recheck-stop');
    const output = document.getElementById('draw-recheck-progress');
    const csrf = drawPanel.getAttribute('data-csrf') || '';
    const retry = document.getElementById('draw-multiline-retry');
    const retryStatus = document.getElementById('draw-multiline-status');
    const resume = document.getElementById('draw-resume-pending');
    const resumeStatus = document.getElementById('draw-resume-status');
    resume?.addEventListener('click', async () => {
      resume.disabled = true;
      let processed = 0, checked = 0, read = 0, written = 0;
      try {
        for (let batch = 1; batch <= 16; batch++) {
          const response = await fetch('/api/admin/issues/recheck', { method: 'POST', credentials: 'same-origin',
            headers: { 'content-type': 'application/json', 'x-csrf-token': csrf }, body: JSON.stringify({ mode: 'resume_pending' }) });
          const data = await response.json();
          if (!response.ok) throw new Error(data.error || ('HTTP ' + response.status));
          processed += data.processedRecords; checked += data.checkedIssues;
          read += data.usage.rowsRead; written += data.usage.rowsWritten;
          resumeStatus.textContent = '已处理 ' + processed + ' 条，完成 ' + checked + ' 期。D1 读取 ' + read + ' 行、写入 ' + written + ' 行。';
          if (data.failed) { resumeStatus.textContent += ' 存在失败任务，已暂停。'; break; }
          if (!data.pending) { resumeStatus.textContent += ' 已有续跑任务处理结束。'; break; }
          if (!data.advanced) { resumeStatus.textContent += ' 当前无可推进任务，已暂停，保留进度。'; break; }
          if (read >= 250000 || written >= 10000 || batch === 16) { resumeStatus.textContent += ' 已达到本次安全预算，可稍后继续。'; break; }
        }
      } catch (error) { resumeStatus.textContent += ' 已暂停：' + error.message + '。已完成进度保留。'; }
      finally { resume.disabled = false; }
    });
    retry?.addEventListener('click', async () => {
      retry.disabled = true;
      retryStatus.textContent = '正在处理已标记的多行证据…';
      let processed = 0, identities = 0, updates = 0, supplemental = 0, read = 0, written = 0;
      try {
        for (let batch = 1; batch <= 16; batch++) {
          const response = await fetch('/api/admin/issues/recheck', { method: 'POST', credentials: 'same-origin',
            headers: { 'content-type': 'application/json', 'x-csrf-token': csrf }, body: JSON.stringify({ mode: 'multiline_retry' }) });
          const data = await response.json();
          if (!response.ok) throw new Error(data.error || ('HTTP ' + response.status));
          processed += data.processedRecords; identities += data.summary?.identityBackfilled ?? 0;
          updates += data.summary?.updated ?? 0; supplemental += data.summary?.supplementalUpdated ?? 0;
          read += data.usage.rowsRead; written += data.usage.rowsWritten;
          retryStatus.textContent = '已处理 ' + processed + ' 条，补齐年份 ' + identities + ' 条，历史更新 ' + updates
            + ' 条，补充核对 ' + supplemental + ' 条。D1 读取 ' + read + ' 行、写入 ' + written + ' 行。'
            + (data.error ? ' 已暂停，原因：' + (data.failureCode || 'recheck_failed') + '。'
              : data.failedRecords ? ' 存在 ' + data.failedRecords + ' 条失败记录，请检查队列。'
              : data.pendingRecords ? ' 队列仍有待处理记录。' : ' 本队列处理结束。');
          if (data.error) break;
          if (!data.pendingRecords || !data.processedRecords || data.failedRecords) break;
        }
      } catch (error) { retryStatus.textContent += ' 已暂停：' + error.message + '。已完成的批次保留。'; }
      finally { retry.disabled = false; }
    });
    let busy = false, stopping = false, cursor = null;
    const storageKey = () => 'draw-recheck:' + select.value;
    const validCursor = (value) => value && Number.isSafeInteger(value.issueYear) && value.issueYear >= 2000 && value.issueYear <= 2100
      && Number.isSafeInteger(value.issueNo) && value.issueNo > 0 && value.issueNo <= 9999
      && Number.isSafeInteger(value.afterRecordId) && value.afterRecordId >= 0;
    const loadCursor = () => { try { const value = JSON.parse(sessionStorage.getItem(storageKey()) || 'null');
      return validCursor(value) ? value : null; } catch { return null; } };
    const saveCursor = (value) => { cursor = value; try { if (value) sessionStorage.setItem(storageKey(), JSON.stringify(value));
      else sessionStorage.removeItem(storageKey()); } catch {} };
    const displayCursor = () => { cursor = loadCursor();
      output.textContent = cursor ? '可从 ' + cursor.issueYear + ' 年第 ' + cursor.issueNo + ' 期记录 ' + cursor.afterRecordId + ' 后继续。' : '选择范围后开始核对。'; };
    const params = new URLSearchParams(location.search);
    const requested = params.get('recheckYear') + ':' + params.get('recheckIssue');
    if ([...select.options].some(option => option.value === requested)) {
      select.value = requested;
      const fromSync = Number(params.get('recheckAfter') || 0);
      if (Number.isSafeInteger(fromSync) && fromSync > 0) saveCursor({ issueYear: Number(params.get('recheckYear')),
        issueNo: Number(params.get('recheckIssue')), afterRecordId: fromSync });
    }
    displayCursor();
    select.addEventListener('change', displayCursor);
    reset.addEventListener('click', () => { if (!busy) { saveCursor(null); displayCursor(); } });
    stop.addEventListener('click', () => { stopping = true; });
    start.addEventListener('click', async () => {
      if (busy || !select.value) return;
      const all = select.value === 'all';
      const [issueYear, issueNo] = (all ? select.options[1].value : select.value).split(':').map(Number);
      let next = cursor || { issueYear, issueNo, afterRecordId: 0 };
      busy = true; stopping = false; select.disabled = start.disabled = reset.disabled = true; stop.disabled = false;
      let pages = 0, updated = 0, supplemental = 0, matched = 0, read = 0, written = 0;
      try {
        while (!stopping) {
          const response = await fetch('/api/admin/issues/recheck', { method: 'POST', credentials: 'same-origin',
            headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
            body: JSON.stringify(next) });
          const data = await response.json();
          if (!response.ok) throw new Error(data.error || ('HTTP ' + response.status));
          pages++; updated += data.summary.updated; supplemental += data.summary.supplementalUpdated; matched += data.summary.matchedRecords;
          read += data.usage.rowsRead; written += data.usage.rowsWritten;
          if (data.retry) { output.textContent = '本页数据发生变化，请从原游标重试。'; break; }
          if (!data.continuation || (!all && !data.hasMore)) { saveCursor(null);
            output.textContent = '本轮游标遍历结束。已处理 ' + pages + ' 页，匹配 ' + matched + ' 条，历史更新 ' + updated + ' 条，补充核对 ' + supplemental + ' 条。D1 读取 ' + read + ' 行、写入 ' + written + ' 行。'; break; }
          if (!validCursor(data.continuation) || (data.continuation.issueYear === next.issueYear
            && data.continuation.issueNo === next.issueNo && data.continuation.afterRecordId <= next.afterRecordId)) throw new Error('续跑游标无效');
          next = data.continuation; saveCursor(next);
          output.textContent = '本次已处理 ' + pages + ' 页，匹配 ' + matched + ' 条，历史更新 ' + updated + ' 条，补充核对 ' + supplemental + ' 条。可继续。';
        }
      } catch (error) { output.textContent = '核对暂停：' + error.message + '。可从已保存的游标继续。'; }
      finally { busy = false; select.disabled = start.disabled = reset.disabled = false; stop.disabled = true; }
    });
  }
  const closurePanel = document.getElementById('organizer-closure-panel');
  if (closurePanel) {
    const csrf = closurePanel.getAttribute('data-csrf') || '';
    const input = document.getElementById('organizer-closure-pairs');
    const output = document.getElementById('organizer-closure-result');
    const reviewButton = document.getElementById('organizer-closure-review');
    const planButton = document.getElementById('organizer-closure-plan');
    const executeButton = document.getElementById('organizer-closure-execute');
    let plans = [];
    let log = [];
    const show = (message) => { output.textContent = message + String.fromCharCode(10) + JSON.stringify(log, null, 2); };
    const call = async (body) => {
      const response = await fetch('/api/admin/article-organizer/closure-merge', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'content-type': 'application/json', 'x-csrf-token': csrf }, body: JSON.stringify(body),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || ('HTTP ' + response.status));
      return data;
    };
    const busy = (value) => {
      reviewButton.disabled = value; planButton.disabled = value; input.disabled = value;
      executeButton.disabled = value || !plans.length;
    };
    input.addEventListener('input', () => { plans = []; executeButton.disabled = true; });
    const parsePairs = () => input.value.split(String.fromCharCode(10)).map(x => x.trim()).filter(Boolean).map(line => {
      const parts = line.split(',').map(x => Number(x.trim()));
      return { targetId: parts[0], duplicateId: parts[1], valid: parts.length === 2 && parts.every(x => Number.isSafeInteger(x) && x > 0) && parts[0] !== parts[1] };
    });
    const validatePairs = (pairs) => {
      if (!pairs.length || pairs.length > 200 || pairs.some(x => !x.valid)) { show('请填写1至200组有效编号，每行一组。'); return false; }
      const ids = pairs.flatMap(x => [x.targetId, x.duplicateId]);
      if (new Set(ids).size !== ids.length) { show('编号不能在同一批中重复。'); return false; }
      return true;
    };
    reviewButton.addEventListener('click', async () => {
      plans = []; log = [];
      const pairs = parsePairs();
      if (!validatePairs(pairs)) return;
      busy(true);
      try {
        for (const pair of pairs) {
          const data = await call({ action: 'review', targetId: pair.targetId, duplicateId: pair.duplicateId });
          log.push({ pair, review: data.result?.[0], usage: data.usage });
          show('只读核验 ' + log.length + '/' + pairs.length + '。冲突组保持人工待审，未执行写入。');
        }
      } catch (error) { show('只读核验中止：' + error.message); }
      finally { busy(false); }
    });
    planButton.addEventListener('click', async () => {
      plans = []; log = [];
      const pairs = parsePairs();
      if (!validatePairs(pairs)) return;
      busy(true);
      try {
        for (const pair of pairs) {
          const data = await call({ action: 'plan', targetId: pair.targetId, duplicateId: pair.duplicateId });
          if (data.result.items.length) plans.push(data.result.items[0]);
          log.push({ pair, result: data.result, usage: data.usage });
          show('预览 ' + log.length + '/' + pairs.length + '，通过 ' + plans.length);
        }
      } catch (error) { plans = []; show('预览中止：' + error.message); }
      finally { busy(false); }
    });
    executeButton.addEventListener('click', async () => {
      if (!plans.length || !window.confirm('确认执行已通过预览的 ' + plans.length + ' 组可回滚合并？')) return;
      busy(true); log = [];
      const pending = [...plans]; plans = [];
      try {
        for (const item of pending) {
          const data = await call({ action: 'execute', targetId: item.targetId, duplicateId: item.duplicateId, planHash: item.planHash });
          log.push({ result: data.result, usage: data.usage });
          show('已执行 ' + log.length + '/' + pending.length);
        }
      } catch (error) { show('执行中止：' + error.message + '。已完成的操作保留，请重新预览剩余组。'); }
      finally { busy(false); }
    });
    document.getElementById('organizer-closure-rollback').addEventListener('click', async () => {
      const operationId = document.getElementById('organizer-closure-rollback-id').value.trim();
      if (!operationId || !window.confirm('确认回滚指定合并？')) return;
      try { const data = await call({ action: 'rollback', operationId }); log = [data]; show('回滚完成'); }
      catch (error) { show('回滚失败：' + error.message); }
    });
  }
  refresh();
  refreshQueueSummary();
  if (queueSummary) window.setInterval(refreshQueueSummary, 10000);
})();`;
  return new Response(script + '\n' + commentRunnerAdminScript, { headers: { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'private, no-store' } });
}

export function calendarContent(rows: CalendarRow[]): string {
  if (!rows.length) return '<section class="panel"><p>最近 14 天暂无归档资料。</p></section>';
  const statuses: Record<string, string> = {
    complete: '已完成', partial: '部分缺失', collecting: '采集中', not_collected: '尚未采集',
    pending_review: '待审核', expired: '已过期', withdrawn: '已撤回',
  };
  return `<section class="panel table-wrap"><table>
    <thead><tr><th>日期</th><th>云端状态</th><th>文章</th><th>图片</th><th>失败任务</th><th>待审核</th><th>版本</th></tr></thead>
    <tbody>${rows.map((row) => `<tr>${[row.archiveDate, statuses[row.cloudStatus] ?? row.cloudStatus,
      row.articleCount, row.imageCount, row.failedTaskCount, row.pendingReviewCount, row.version]
      .map((value) => `<td>${escapeHtml(value)}</td>`).join('')}</tr>`).join('')}</tbody>
  </table></section>`;
}

export function lifecycleContent(done: boolean, csrf: string, today: string, manual?: { date: string; articles: number; images: number; imageDeleteFailures?: number; cleanupId?: string }): string {
  const failureCount = Number(manual?.imageDeleteFailures ?? 0);
  const manualNotice = manual ? (failureCount > 0
    ? `<p class="notice" role="alert">日期 ${escapeHtml(manual.date)} 已删除文章 ${manual.articles} 篇、D1 图片记录 ${manual.images} 条，但有 ${failureCount} 个 R2 对象删除失败。${manual.cleanupId ? `已保存重试任务 <code>${escapeHtml(manual.cleanupId)}</code>。` : '请刷新后重新核对存储。'}</p>`
    : `<p class="notice success" role="status">已物理删除 ${escapeHtml(manual.date)} 的全部栏目资料：文章 ${manual.articles} 篇，图片记录 ${manual.images} 条，R2 删除无失败。</p>`) : '';
  return `<section class="panel">
    ${done ? '<p class="notice success" role="status">云端到期清理已执行。</p>' : ''}
    <h2>自然到期清理</h2>
    <p>系统自动清理超过 14 天的云端资料；客户端已经保存的资料仍然保留。</p>
    <form class="actions" action="/admin/lifecycle/cleanup" method="post">
      ${csrfField(csrf)}
      <label><input type="checkbox" name="confirmed" value="yes" required> 我确认执行</label>
      <button type="submit">执行过期清理</button>
    </form>
  </section>
  <section class="panel">
    ${manualNotice}
    <h2>按日期清理全部栏目</h2>
    <p>只选择日期，不区分栏目；会物理删除该日期下全部栏目的文章、关联和可安全删除的图片/R2 对象。此操作不可恢复。</p>
    <form class="actions" action="/admin/lifecycle/date-cleanup" method="post" onsubmit="return confirm('确认物理删除所选日期的全部栏目资料？文章、关联和独占图片/R2 对象将永久删除。');">
      ${csrfField(csrf)}
      <label>资料日期<input type="date" name="date" value="${escapeHtml(today)}" required></label>
      <label>清理原因<input name="reason" maxlength="500" required placeholder="例如：手动清理指定日期资料"></label>
      <label><input type="checkbox" name="confirmed" value="yes" required> 我确认清理当天全部栏目</label>
      <button class="danger" type="submit">执行日期清理</button>
    </form>
  </section>
  <section class="panel storage-audit-panel" data-csrf="${escapeHtml(csrf)}">
    <h2>R2 存储核对与孤立对象清理</h2>
    <p class="muted">先完整扫描 Preview R2 与 D1 引用关系。创建预览不会删除对象；只有再次确认且对象仍未被引用时才会物理删除。</p>
    <div id="storage-audit-result" class="queue-reconciliation">尚未开始核对。为避免每次打开页面触发全量扫描，请点击“开始核对 R2”。</div>
    <button type="button" id="storage-audit-button">开始核对 R2</button>
    <form id="storage-preview-form" class="actions">
      <input id="storage-preview-reason" maxlength="500" placeholder="清理原因，例如：清理已确认的孤立测试对象" required>
      <button type="submit">创建清理预览</button>
    </form>
    <div id="storage-preview-result"></div>
    <hr>
    <h3>未引用 D1 图片记录清理</h3>
    <p class="muted">只处理没有文章图片关联、没有评论图片关联且已超过安全等待时间的图片记录；共享图片和近期上传会自动保护。</p>
    <form id="unreferenced-image-preview-form" class="actions">
      <input id="unreferenced-image-preview-reason" maxlength="500" placeholder="清理原因，例如：清理未引用的 D1 图片记录" required>
      <button type="submit">创建未引用记录预览</button>
    </form>
    <div id="unreferenced-image-preview-result"></div>
  </section>
  <script src="/admin/app.js" defer></script>`;
}

function organizerFrequency(value: unknown): Array<{ number: number; count: number }> {
  if (typeof value !== 'string') return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.flatMap((item) => {
      if (!item || typeof item !== 'object') return [];
      const number = Number((item as { number?: unknown }).number);
      const count = Number((item as { count?: unknown }).count);
      return Number.isInteger(number) && Number.isInteger(count) ? [{ number, count }] : [];
    }) : [];
  } catch { return []; }
}

function organizerNumbers(value: unknown): number[] {
  if (typeof value !== 'string') return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed)
      ? [...new Set(parsed.map(Number).filter((number) => Number.isInteger(number) && number >= 1 && number <= 49))].sort((a, b) => a - b)
      : [];
  } catch { return []; }
}

function organizerStatus(value: unknown): string {
  const labels: Record<string, string> = { recognized: '已识别', pending_review: '待核验', conflict: '内容冲突', prediction: '当期预测', observed: '历史记录', missing: '缺失记录', not_collected: '未采集', collection_failure: '采集失败或未完成', source_omission: '来源漏期', not_applicable: '不适用历史核对', unverified: '待核验', pending_verification: '待核验', verified: '已核验', disabled: '已停用', verified_hit: '核对命中', verified_miss: '核对未中', provisional_hit: '暂比对命中', provisional_miss: '暂比对未中', completed: '已完成', partial: '部分完成', running: '运行中', failed: '失败', unknown: '未确认', fixed: '固定规则', annual: '年度变化规则', source_custom: '来源自定义规则', gameplay_alias: '玩法同义词', title_alias: '标题归集' };
  return labels[String(value ?? '')] ?? String(value ?? '—');
}

function tenPlusVerificationStatus(value: unknown): string {
  return formatTenPlusVerificationStatus(value);
}

function tenPlusDrawText(value: unknown): string {
  const parsed = parseDrawNumbersJson(value == null ? null : String(value));
  if (parsed.status !== 'confirmed' || parsed.orderedNumbers.length !== 7) return parsed.reason || '暂无完整开奖数据';
  const front = parsed.orderedNumbers.slice(0, 6).map((number) => String(number).padStart(2, '0')).join('、');
  return `平码 ${front} + 特码 ${String(parsed.orderedNumbers[6]).padStart(2, '0')}`;
}

function drawTimingLabel(value: unknown): string {
  return value === 'pre_draw' ? '开奖前记录' : value === 'post_draw' ? '事后核对' : '采集时点未确认';
}

function drawEvidenceLabel(sourceVerified: unknown, publicStatus: unknown): string {
  if (publicStatus === 'conflict') return '公开网页交叉核对冲突';
  if (sourceVerified === 1 || sourceVerified === '1') return publicStatus === 'corroborated'
    ? '来源标记已核验，公开网页交叉核对一致，官方身份未单独确认' : '来源标记已核验，官方身份未单独确认';
  if (publicStatus === 'corroborated') return '公开网页交叉核对一致，非官方认证';
  if (publicStatus === 'unknown') return '公开网页交叉核对未确认，暂比对';
  return '公开网页交叉核对状态未提供';
}

function organizerCategoryLabel(value: unknown): string {
  const key = String(value ?? '');
  return RULE_LIBRARY_CATEGORIES.find((category) => category.key === key)?.label
    ?? `历史/其他（${key || '未分类'}）`;
}

function isCurrentOrganizerCategory(value: unknown): boolean {
  return RULE_LIBRARY_CATEGORIES.some((category) => category.key === value);
}

/** The counters are durable audit and series IDs, not counts of remaining
 * events or series. A batch can scan metadata without rebuilding a series. */
function organizerRuleImpactSection(csrf: string, gate: OrganizerRuleImpactGate | null | undefined): string {
  const pending = gate != null && (gate.baselineRequired === 1 || gate.completed < gate.latest
    || gate.seriesCursor > 0 || gate.legacyEventId > 0 || gate.legacyProbeId > 0);
  const status = gate === undefined ? '进度未读取' : gate === null ? '尚未初始化'
    : pending ? '有待处理的规则变更' : '当前无待处理规则变更';
  const progress = gate ? `<dl>
    <dt>审计位置</dt><dd>已处理至 #${gate.completed}，当前 #${gate.latest}</dd>
    <dt>系列扫描游标</dt><dd>${gate.seriesCursor ? `#${gate.seriesCursor}` : '未在扫描系列'}</dd>
    <dt>历史基线复核</dt><dd>${gate.baselineRequired ? '待处理' : '已完成或无需复核'}</dd>
    ${gate.legacyEventId ? `<dt>旧变更核查</dt><dd>变更 #${gate.legacyEventId}，审计游标 #${gate.legacyProbeId}</dd>` : ''}
  </dl>` : '';
  const action = gate === undefined ? '<p class="muted">请刷新页面读取进度。</p>'
    : `<form id="organizer-impact-form" class="inline-form" method="post" action="/admin/article-organizer/rule-impact/run">${csrfField(csrf)}
      <button class="secondary" type="submit"${gate && !pending ? ' disabled' : ''}>${gate === null ? '初始化并执行一批' : pending ? '执行下一批' : '暂无待处理批次'}</button>
      <button id="organizer-impact-start" type="submit"${!pending ? ' disabled' : ''}>连续处理（最多50批）</button>
      <button id="organizer-impact-stop" class="secondary" type="button" disabled>停止续跑</button>
      <span id="organizer-impact-status" role="status" aria-live="polite"></span>
    </form>`;
  return `<section class="panel"><h2>规则变更增量处理</h2>
    <p>状态：<strong>${status}</strong></p>${progress}
    <p class="muted">每次只执行一个有界批次，检查变更并处理本批受影响系列，不启动全量整理。批次可能仅扫描审计记录，处理后请查看状态并按需继续。待处理期间命中统计可能暂不展示。游标为记录编号。</p>
    ${action}</section>`;
}

/** Year selection is explicit; historical mappings remain available. */
function fiveElementsActivationSection(data: OrganizerData, csrf: string, values: HistoricalFiveElementsValue[]): string {
  const activeYear = data.fiveElementsYear === 2027 ? 2027 : 2026;
  const selectedYear = Number(data.query?.ruleYear || activeYear) === 2027 ? 2027 : 2026;
  const catalog = (data.ruleCatalog ?? []).find(row => row.ruleKey === 'builtin.五行' && row.kind === 'annual');
  const rows = values.filter(row => row.year === selectedYear && row.ruleId === catalog?.id);
  const complete = rows.length === 49 && new Set(rows.map(row => row.number)).size === 49
    && rows.every(row => Number.isSafeInteger(row.number) && Number(row.number) >= 1 && Number(row.number) <= 49 && /^[金木水火土]$/u.test(row.value));
  const enabled = complete && catalog?.isEnabled && catalog.verificationStatus === 'verified'
    && rows.every(row => row.verificationStatus === 'verified');
  return `<section class="panel"><h2>五行规则</h2>
    <p>当前选择年度：<strong>${activeYear}年</strong>。所选年度规则${enabled ? '已启用' : '待启用'}。</p>
    <form class="config-form" method="post" action="/admin/article-organizer/five-elements-enable">${csrfField(csrf)}
      <div class="actions"><label>规则年度 <select name="year">
        ${[2026, 2027].map(year => `<option value="${year}"${year === selectedYear ? ' selected' : ''}>${year}年</option>`).join('')}
      </select></label><button type="submit"${!catalog || data.readCache?.stale ? ' disabled' : ''}>启用所选年度</button></div>
    </form>
    <p class="muted">手动选择年度后生效。其他年度的历史映射保留，系统不会自动切换。</p>
  </section>`;
}

function historicalFiveElementsSection(yearText: string, csrf: string, values: HistoricalFiveElementsValue[], search: URLSearchParams): string {
  const year = /^\d{4}$/u.test(yearText) ? Number(yearText) : 0;
  const reference = year === 2026 || year === 2027 ? getHistoricalNaYinCandidate(year) : undefined;
  if (!reference) {
    return `<section class="panel"><h2>历史五行候选预览</h2><p class="muted">${year ? `${year} 年` : '所选年份'}暂无历史候选。请在号码属性总表中选择年份。</p></section>`;
  }
  const elements = ['金', '木', '水', '火', '土'];
  const rows = elements.map(element => {
    const numbers = reference.rows.filter(row => row.element === element).map(row => row.number)
      .sort((a, b) => a - b).map(number => String(number).padStart(2, '0')).join('、');
    return `<tr><td>${element}</td><td>${escapeHtml(numbers || '—')}</td></tr>`;
  }).join('');
  const coverage = reference.evidenceCoverage === 'legacy_acceptance_table'
    ? '旧版验收表与算法' : '仅按旧版算法推算，缺少该年度验收表';
  const source = reference.provenance;
  const selected = values.find(value => String(value.valueId) === search.get('fiveValueId'));
  const selectedEditor = selected ? `<h3>核对号码 ${String(selected.number).padStart(2, '0')}</h3>
    <form class="config-form" method="post" action="/admin/article-organizer/rule-value">${csrfField(csrf)}
      <input type="hidden" name="valueId" value="${selected.valueId}"><input type="hidden" name="ruleId" value="${selected.ruleId}">
      <input type="hidden" name="year" value="${reference.year}"><input type="hidden" name="number" value="${selected.number}">
      <div class="form-grid"><label>属性<select name="value">${elements.map(element => `<option${element === selected.value ? ' selected' : ''}>${element}</option>`).join('')}</select></label>
      <label>适用来源<input name="sourceKey" maxlength="80" value="${escapeHtml(selected.sourceKey ?? '')}"></label>
      <label>生效期号<input name="issueFrom" type="number" min="1" value="${selected.issueFrom ?? ''}"></label>
      <label>失效期号<input name="issueTo" type="number" min="1" value="${selected.issueTo ?? ''}"></label>
      <label>生效日期<input name="dateFrom" type="date" value="${escapeHtml(selected.dateFrom ?? '')}"></label>
      <label>失效日期<input name="dateTo" type="date" value="${escapeHtml(selected.dateTo ?? '')}"></label>
      <label>核验状态<select name="verificationStatus">${['pending_review', 'verified', 'disabled'].map(status => `<option value="${status}"${selected.verificationStatus === status ? ' selected' : ''}>${escapeHtml(organizerStatus(status))}</option>`).join('')}</select></label>
      <label>可靠规则来源<input name="sourceReference" maxlength="300" required value="${escapeHtml(selected.sourceReference ?? '')}"></label>
      <label>说明<textarea name="notes" maxlength="1000">${escapeHtml(selected.notes ?? '')}</textarea></label></div>
      <button type="submit">保存此号码核验结果</button>
    </form>` : '';
  const imported = values.length ? `<h3>已保存的本年度五行配置</h3><table><thead><tr><th>号码</th><th>属性</th><th>核验状态</th><th>操作</th></tr></thead><tbody>${values.map(value =>
    `<tr><td>${String(value.number).padStart(2, '0')}</td><td>${escapeHtml(value.value)}</td><td>${escapeHtml(organizerStatus(value.verificationStatus))}</td><td><a href="/admin/article-organizer?tab=rules&amp;ruleYear=${reference.year}&amp;fiveValueId=${value.valueId}">核对</a></td></tr>`).join('')}</tbody></table>${selectedEditor}`
    : `<form class="config-form" method="post" action="/admin/article-organizer/five-elements-import">${csrfField(csrf)}
      <input type="hidden" name="year" value="${reference.year}">
      <label><input type="checkbox" name="confirmation" value="${historicalFiveElementsConfirmation(reference.year)}" required> 确认将本年度历史验收表导入为待核验候选</label>
      <button type="submit">导入本年度待核候选</button><p class="muted">仅在目录禁用且无冲突时导入，不启用规则，不推断生效范围。</p></form>`;
  return `<section class="panel table-wrap"><h2>历史五行候选预览</h2>
    <p class="muted">${reference.year} 年历史候选仅供参考。下方显示已保存的映射及状态，启用年度可在五行规则中选择。</p>
    <p>历史依据：${escapeHtml(source.project)} / ${escapeHtml(source.backup)} / ${escapeHtml(source.algorithmPath)}</p>
    <p class="muted">${escapeHtml(coverage)}。算法 SHA-256 ${escapeHtml(source.algorithmSha256)}</p>
    <table><thead><tr><th>五行</th><th>候选号码</th></tr></thead><tbody>${rows}</tbody></table>${imported}</section>`;
}

const organizerRecordFilters = ['issueNo', 'issueYear', 'issueKey', 'mark', 'missingKind', 'verificationStatus', 'drawTiming'] as const;
const organizerSeriesFilters = ['q', 'sourceId', 'columnId', 'ruleCategory', 'completeness', 'hits', 'misses', 'gaps', 'hitRateMin', 'hitRateMax', 'currentIssue'];
export const organizerStatisticFilters = ['hits', 'misses', 'gaps', 'hitRateMin', 'hitRateMax'] as const;

/** The read model binds URL values as text. Compare numeric aggregates here
 * until the read model accepts numeric bindings for these filters. */
export function filterOrganizerSeriesStatistics(rows: OrganizerData['series'], search: URLSearchParams): OrganizerData['series'] {
  return rows.filter((row) => organizerStatisticFilters.every((key) => {
    const raw = search.get(key);
    if (!raw) return true;
    const isRate = key === 'hitRateMin' || key === 'hitRateMax';
    if (!(isRate ? /^\d+(?:\.\d+)?$/u : /^\d+$/u).test(raw)) return false;
    const target = Number(raw);
    if (!Number.isFinite(target) || isRate && target > 100) return false;
    const field = { hits: 'hitCount', misses: 'missCount', gaps: 'historyGapCount', hitRateMin: 'hitRate', hitRateMax: 'hitRate' }[key];
    const value = row[field];
    if (value == null || value === '' || !Number.isFinite(Number(value))) return false;
    return key === 'hitRateMin' ? Number(value) >= target : key === 'hitRateMax' ? Number(value) <= target : Number(value) === target;
  }));
}

/** Record queries currently return series and record rows separately. Apply the
 * remaining view filters here as well, including the exact issue in evidence links. */
export function filterOrganizerRecordRows(data: OrganizerData, tab: string, search: URLSearchParams): Array<Record<string, unknown>> {
  // The SQL read model has already applied all filters before pagination.
  if (data.pagination) return data.records;
  const seriesIds = organizerSeriesFilters.some((key) => Boolean(search.get(key)))
    ? new Set(data.series.map((row) => Number(row.id))) : null;
  const seriesId = search.get('seriesId');
  const number = search.get('number');
  return data.records.filter((row) => {
    if (tab === 'history' && (row.mark === 'prediction' || row.verificationStatus === 'not_applicable')) return false;
    if (seriesIds && !seriesIds.has(Number(row.seriesId))) return false;
    if (seriesId && (!/^[1-9]\d*$/u.test(seriesId) || Number(row.seriesId) !== Number(seriesId))) return false;
    for (const key of organizerRecordFilters) {
      const selected = search.get(key);
      if (!selected) continue;
      const field = key === 'drawTiming' ? 'drawCheckTiming' : key;
      if (key === 'drawTiming' && selected === 'unknown') {
        if (!row.drawCheckStatus || row.drawCheckTiming === 'pre_draw' || row.drawCheckTiming === 'post_draw') return false;
        continue;
      }
      if (key === 'issueNo' || key === 'issueYear') {
        if (!/^[1-9]\d*$/u.test(selected) || Number(row[field]) !== Number(selected)) return false;
      } else if (String(row[field] ?? '') !== selected) return false;
    }
    if (number && (!/^[1-9]\d*$/u.test(number) || !organizerNumbers(row.numbersJson).includes(Number(number)))) return false;
    return true;
  });
}

function organizerPagination(data: OrganizerData, search: URLSearchParams, tab: string): string {
  const page = data.pagination;
  if (!page) return '';
  const link = (n: number, label: string) => {
    const params = new URLSearchParams(search);
    params.set('tab', tab); params.set('page', String(n)); params.set('pageSize', String(page.size));
    return `<a class="secondary button-link" href="/admin/article-organizer?${escapeHtml(params.toString())}">${label}</a>`;
  };
  const sizes = [25, 50, 100].map(size => {
    const params = new URLSearchParams(search);
    params.set('tab', tab); params.set('page', '1'); params.set('pageSize', String(size));
    return `<a class="secondary button-link"${size === page.size ? ' aria-current="true"' : ''} href="/admin/article-organizer?${escapeHtml(params.toString())}">${size}条</a>`;
  }).join('');
  return `<div class="actions pagination"><span>第 ${page.page} 页，每页 ${page.size} 条</span>${page.page > 1 ? link(page.page - 1, '上一页') : ''}${page.hasNext ? link(page.page + 1, '下一页') : ''}<span>每页</span>${sizes}</div>`;
}

function organizerBackfillContent(data: OrganizerData, csrf: string, search: URLSearchParams): string {
  const missing = filterOrganizerRecordRows(data, 'history', search).filter((row) => row.mark === 'missing');
  const pageSize = data.pagination?.size ?? 50;
  const pages = Math.max(1, Math.ceil(missing.length / pageSize));
  const requested = Number(search.get('page') ?? 1);
  const page = Number.isSafeInteger(requested) && requested > 0 ? Math.min(requested, pages) : 1;
  const pageLink = (target: number, label: string) => {
    const params = new URLSearchParams(search);
    params.set('tab', 'backfill');
    params.set('page', String(target));
    return `<a class="secondary button-link" href="/admin/article-organizer?${escapeHtml(params.toString())}">${label}</a>`;
  };
  const rows = (data.pagination ? missing : missing.slice((page - 1) * pageSize, page * pageSize)).map((row) => {
    const params = new URLSearchParams({ tab: 'history', seriesId: String(row.seriesId ?? ''), issueNo: String(row.issueNo ?? '') });
    if (row.issueYear != null) params.set('issueYear', String(row.issueYear));
    const reason = row.missingKind ? organizerStatus(row.missingKind) : '缺失原因未确认';
    return `<tr><td>${escapeHtml(row.sourceName ?? '未确认')}</td><td>${escapeHtml(row.columnName ?? '未确认')}</td><td>${escapeHtml(row.title ?? '—')}</td><td>${escapeHtml(row.issueKey ?? row.issueNo ?? '未确认')}</td><td>${escapeHtml(reason)}</td><td><a href="/admin/article-organizer?${escapeHtml(params.toString())}">查看历史记录</a></td></tr>`;
  }).join('');
  const backfill = search.get('snapshotBackfill') === '1';
  const safeCount = (key: string) => {
    const raw = search.get(key);
    return raw !== null && /^\d+$/u.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw).toLocaleString('zh-CN') : '未确认';
  };
  const status = search.get('status');
  const progress = backfill ? `<div class="notice" role="status"><p>本次快照补充结果：${status === 'completed' ? '已完成' : status === 'partial' ? '部分完成，仍需续跑' : status === 'failed' ? '失败，已停止' : '状态未确认'}。</p>
    <p>累计尝试 ${safeCount('attempted')} 条，新增 ${safeCount('inserted')} 条，已有快照 ${safeCount('existingSnapshots')} 条，无可用证据记录 ${safeCount('unavailableRecords')} 条。剩余 ${safeCount('pending')} 条。</p>
    <p>D1 读取 ${safeCount('rowsRead')} 行，写入 ${safeCount('rowsWritten')} 行。运行编号 ${escapeHtml(search.get('runId') ?? '未确认')}。</p>
    ${status === 'failed' && search.get('error') ? `<p>原因：${escapeHtml(search.get('error'))}</p>` : ''}</div>` : '';
  const snapshotForm = (size: number, label: string) => `<form class="inline-form" method="post" action="/admin/article-organizer/snapshot-backfill">${csrfField(csrf)}<input type="hidden" name="returnTab" value="backfill"><input type="hidden" name="batchSize" value="${size}"><button class="secondary" type="submit">${label}</button></form>`;
  return `<section class="panel"><h2>缺期记录</h2><p class="muted">显示已整理记录中保存的缺期原因。来源漏期是记录标记，扫描是否完整需查看采集任务；无新增不代表扫描完整。</p>
    <form class="config-form" method="get" action="/admin/article-organizer"><input type="hidden" name="tab" value="backfill"><div class="form-grid">
      <label>标题或玩法<input name="q" value="${escapeHtml(search.get('q') ?? '')}"></label>
      <label>栏目<select name="columnId"><option value="">全部栏目</option>${(data.availableColumns ?? []).map((column) => `<option value="${column.id}"${search.get('columnId') === String(column.id) ? ' selected' : ''}>${escapeHtml(column.name)}</option>`).join('')}</select></label>
      <label>期号<input name="issueNo" type="number" min="1" value="${escapeHtml(search.get('issueNo') ?? '')}"></label>
      <label>年份<input name="issueYear" type="number" min="2000" max="2100" value="${escapeHtml(search.get('issueYear') ?? '')}"></label>
      <label>缺失原因<select name="missingKind"><option value="">全部原因</option>${['not_collected', 'collection_failure', 'source_omission'].map((kind) => `<option value="${kind}"${search.get('missingKind') === kind ? ' selected' : ''}>${organizerStatus(kind)}</option>`).join('')}</select></label>
    </div><div class="actions"><button type="submit">筛选</button><a class="secondary button-link" href="/admin/article-organizer?tab=backfill">清除筛选</a><a href="/admin/collection">查看采集任务</a></div></form>
    <div class="table-wrap"><table><thead><tr><th>来源</th><th>栏目</th><th>标题归集</th><th>期号</th><th>记录原因</th><th>详情</th></tr></thead><tbody>${rows || '<tr><td colspan="6">暂无符合条件的缺期记录。</td></tr>'}</tbody></table></div>
    ${data.pagination ? organizerPagination(data, search, 'backfill') : `<div class="actions pagination"><span>第 ${page} / ${pages} 页，共 ${missing.length} 条</span>${page > 1 ? pageLink(page - 1, '上一页') : ''}${page < pages ? pageLink(page + 1, '下一页') : ''}</div>`}
    <p class="muted">当前后台没有可执行的历史补采解析器。此页不会创建采集任务。</p></section>
    <section class="panel"><h2>历史证据快照补充</h2><p class="muted">从已保存的文章补充证据快照。进度按快照运行累计，无法确认剩余数量时显示未确认。此操作不会补采缺失期。</p>
    ${progress}<div class="actions">${snapshotForm(8, '补充快照（8条批次）')}${snapshotForm(48, '继续补充快照（48条批次）')}</div></section>`;
}

function fullTenArchiveContent(data: OrganizerData, search: URLSearchParams): string {
  const archive = data.tenPlusArchive ?? data.fullTenArchive;
  const isTenPlus = Boolean(data.tenPlusArchive);
  const q = (key: string): string => escapeHtml(search.get(key) ?? '');
  const queryLink = (extra: Record<string, string | undefined>): string => {
    const params = new URLSearchParams(search);
    params.set('tab', 'full-ten');
    params.delete('page');
    for (const [key, value] of Object.entries(extra)) {
      if (value) params.set(key, value); else params.delete(key);
    }
    return `/admin/article-organizer?${escapeHtml(params.toString())}`;
  };
  const dateNavLink = (entry: { archiveDate: string | null; issueNo: number | null }): string => {
    const params = new URLSearchParams({ tab: 'full-ten' });
    if (entry.archiveDate) params.set('archiveDate', entry.archiveDate);
    if (entry.issueNo != null) params.set('issueNo', String(entry.issueNo));
    return `/admin/article-organizer?${escapeHtml(params.toString())}`;
  };
  const dateNav = archive?.dates?.length
    ? archive.dates.map((entry) => `<a class="secondary button-link"${entry.archiveDate === archive.selectedDate && entry.issueNo === archive.selectedIssue ? ' aria-current="page"' : ''} href="${dateNavLink(entry)}">${escapeHtml(entry.archiveDate ?? '日期未确认')} · ${entry.issueNo == null ? '期号未确认' : `第${entry.issueNo}期`} · ${entry.count}${isTenPlus ? '篇文章' : '个系列'}</a>`).join('')
    : `<span class="muted">暂无已归档的${isTenPlus ? '十期及以上资料' : '满十期资料'}。</span>`;
  const columns = (data.availableColumns ?? []).map((column) => `<option value="${column.id}"${String(column.id) === (search.get('columnId') ?? '') ? ' selected' : ''}>${escapeHtml(column.name)}</option>`).join('');
  const rows = (archive?.rows ?? []).map((row) => {
    if (isTenPlus) {
      const ten = row as import('./article-organizer-ten-plus').TenPlusArchiveRow;
      const articleLink = ten.articleId == null ? '原文已删除' : `<a href="/admin/articles/${ten.articleId}">查看原文</a>`;
      const issueNumbers = ten.issueNumbers.length ? ten.issueNumbers.join('、') : '未确认';
      return `<tr>
        <td>${escapeHtml(ten.sourceName || '来源未确认')}</td>
        <td>${escapeHtml(ten.columnName || '栏目未确认')}</td>
        <td>${escapeHtml(ten.title || '标题未确认')}</td>
        <td>${escapeHtml(ten.gameplay || '待识别')} / ${escapeHtml(ten.subPlay || '—')}</td>
        <td>${escapeHtml(ten.direction || '待核')}</td>
        <td>${ten.recordCount}期（${escapeHtml(issueNumbers)}）</td>
        <td>${escapeHtml(ten.currentPredictionText || '无当期预测')}</td>
        <td>${escapeHtml(tenPlusDrawText(ten.drawNumbers))}<br><small>${escapeHtml(tenPlusVerificationStatus(ten.verificationStatus))}</small></td>
        <td>${articleLink} · <a href="/admin/article-organizer?tab=evidence&amp;articleId=${ten.articleId ?? ''}">历史证据</a></td>
      </tr>`;
    }
    const legacy = row as import('./article-organizer-full-ten').FullTenArchiveRow;
    return `<tr>
      <td>${escapeHtml(legacy.sourceName || '来源未确认')}</td>
      <td>${escapeHtml(legacy.columnName || '栏目未确认')}</td>
      <td><a href="/admin/article-organizer?tab=records&amp;seriesId=${legacy.seriesId}">${escapeHtml(legacy.seriesTitle || '标题未确认')}</a></td>
      <td>${escapeHtml(legacy.gameplay || '待识别')} / ${escapeHtml(legacy.subPlay || '—')}</td>
      <td>${escapeHtml(legacy.direction || '待核')}</td>
      <td>10/10</td>
      <td>${escapeHtml(legacy.pickText || '—')}</td>
      <td>${escapeHtml(organizerStatus(legacy.verificationStatus))}</td>
      <td><a href="/admin/article-organizer?tab=records&amp;seriesId=${legacy.seriesId}">查看十期</a> · <a href="/admin/article-organizer?tab=evidence&amp;recordId=${legacy.recordId}">历史证据</a></td>
    </tr>`;
  }).join('');
  const verificationSummary = data.tenPlusArchive
    ? (() => {
      const period = data.tenPlusArchive.periodSummary;
      const filtered = data.tenPlusArchive.filteredSummary;
      return `<div class="organizer-verification-summary" data-verification-summary="ten-plus">
        <p class="muted">整期汇总：${period.total}篇；已核对 ${period.checked}，命中 ${period.hits}，未命中 ${period.misses}，未核对 ${period.pending}。</p>
        <p class="muted">当前筛选结果：${filtered.total}篇；已核对 ${filtered.checked}，命中 ${filtered.hits}，未命中 ${filtered.misses}，未核对 ${filtered.pending}。</p>
      </div>`;
    })()
    : '';
  const pagination = data.pagination ? organizerPagination(data, search, 'full-ten') : '';
  const heading = isTenPlus ? '十期及以上资料' : '满十期资料';
  const operationNotice = search.get('tenPlusVerify') ? `<div class="notice${search.get('tenPlusVerify') === 'failed' ? ' error' : ''}" role="${search.get('tenPlusVerify') === 'failed' ? 'alert' : 'status'}">${search.get('tenPlusVerify') === 'failed' ? `本期核对未执行：${escapeHtml(search.get('tenPlusVerifyReason') === 'ten_plus_archive_not_found' ? '没有找到匹配年度、期号和归档日期的十期及以上资料。' : '指定归档没有可核对记录。')}` : `本期核对：扫描 ${escapeHtml(search.get('scanned') ?? '未确认')} 篇，客观比较 ${escapeHtml(search.get('checked') ?? '未确认')} 篇（命中 ${escapeHtml(search.get('hits') ?? '未确认')}，未中 ${escapeHtml(search.get('misses') ?? '未确认')}；其中证据暂核 ${escapeHtml(search.get('provisional') ?? '未确认')} 篇），待核验 ${escapeHtml(search.get('pending') ?? '未确认')} 篇，更新 ${escapeHtml(search.get('updated') ?? '未确认')}，未变化 ${escapeHtml(search.get('unchanged') ?? '未确认')}。`}</div>`
    : search.get('tenPlusRun') === 'not_found' ? '<div class="notice error" role="alert">本期整理未执行：没有找到匹配年度、期号和北京时间归档日期的已采集文章。请核对采集日期。</div>'
    : search.get('tenPlusRun') === 'failed' ? '<div class="notice error" role="alert">本期整理未完成：归档服务不可用，请稍后重试。已有资料未被清空。</div>'
    : search.get('tenPlusRun') === 'completed' ? `<div class="notice" role="status">本期归档：扫描 ${escapeHtml(search.get('scanned') ?? '未确认')} 篇，符合资格 ${escapeHtml(search.get('archived') ?? '未确认')} 篇，新增或更新 ${escapeHtml(search.get('changed') ?? '未确认')} 篇，跳过 ${escapeHtml(search.get('skipped') ?? '未确认')} 篇。${search.get('archived') === '0' ? ' 本次没有符合十期资格的单篇文章。' : ''}</div>` : '';
  const description = isTenPlus
    ? '按单篇原始采集文章统计正文中实际存在的不同期号有效记录；不要求连续、最近十期或已经完成开奖核对。每篇文章独立归档，不会把多篇文章拼接计数。'
    : '兼容旧版本归档索引。新归档使用“十期及以上资料”按单篇文章统计。';
  const countLabel = isTenPlus ? '实际记录数 / 全部期号' : '完整度';
  const titleLabel = isTenPlus ? '原始文章标题' : '系列标题';
  const option = (value: string, label: string, selected: string | null) => `<option value="${value}"${selected === value ? ' selected' : ''}>${label}</option>`;
  const verificationFilter = search.get('verificationFilter') ?? '';
  const directionFilter = search.get('directionFilter') ?? '';
  const resultFilter = search.get('resultFilter') ?? '';
  return `${operationNotice}<section class="panel"><h2>${heading}</h2><p class="muted">${description}</p>${verificationSummary}<div class="actions"><strong>按日期 / 期号</strong>${dateNav}</div></section>
    <section class="panel"><form class="config-form" method="get" action="/admin/article-organizer"><input type="hidden" name="tab" value="full-ten"><div class="form-grid"><label>归档日期<input type="date" name="archiveDate" value="${q('archiveDate')}"></label><label>期号<input type="number" min="1" name="issueNo" value="${q('issueNo')}" placeholder="选择期号"></label><label>玩法<input name="gameplay" value="${q('gameplay')}" placeholder="例如：生肖"></label><label>栏目<select name="columnId"><option value="">全部栏目</option>${columns}</select></label><label>核对状态<select name="verificationFilter">${option('', '全部', verificationFilter)}${option('checked', '已核对', verificationFilter)}${option('unchecked', '未核对', verificationFilter)}</select></label><label>玩法方向<select name="directionFilter">${option('', '全部', directionFilter)}${option('positive', '正选', directionFilter)}${option('exclude', '排除（含不中）', directionFilter)}${option('pending', '待核', directionFilter)}</select></label><label>核对结果<select name="resultFilter">${option('', '全部', resultFilter)}${option('hit', '命中', resultFilter)}${option('miss', '未命中', resultFilter)}</select></label></div><div class="actions"><button type="submit">筛选</button><a class="secondary button-link" href="${queryLink({ archiveDate: undefined, issueNo: undefined, gameplay: undefined, columnId: undefined, verificationFilter: undefined, directionFilter: undefined, resultFilter: undefined })}">重置筛选</a></div></form></section>
    <section class="panel table-wrap"><h2>${archive?.selectedIssue == null ? '未确认期号' : `第${archive.selectedIssue}期`}${isTenPlus ? '十期及以上资料' : '满十期资料'}</h2><table><thead><tr><th>来源</th><th>栏目</th><th>${titleLabel}</th><th>玩法 / 细分</th><th>方向</th><th>${countLabel}</th><th>当期预测</th><th>开奖结果 / 核对</th><th>详情</th></tr></thead><tbody>${rows || `<tr><td colspan="9">该期没有符合条件的${heading}。</td></tr>`}</tbody></table>${pagination}</section>`;
}

function numberFrequencyV2ScopeLabel(scope: NumberFrequencyV2Scope): string {
  return scope === 'front_six' ? '6个正码' : scope === 'seventh' ? '1个特码' : '6个正码＋1个特码';
}

function numberFrequencyV2SafeCount(value: unknown): number {
  const count = Number(value);
  return Number.isSafeInteger(count) && count >= 0 ? count : 0;
}

function numberFrequencyV2NumberList(values: unknown): string {
  if (!Array.isArray(values)) return '未提供';
  const numbers = values.map(value => Number(value)).filter(value => Number.isInteger(value) && value >= 1 && value <= 49);
  return [...new Set(numbers)].sort((a, b) => a - b).map(value => String(value).padStart(2, '0')).join('、') || '空';
}

function numberFrequencyV2Evidence(evidence: NumberFrequencyV2Evidence[], label: string, number: number): string {
  if (!evidence.length) return `<span class="muted">${escapeHtml(label)}：暂无证据</span>`;
  const items = evidence.map(item => {
    const articleId = Number(item.articleId);
    const articleLink = Number.isSafeInteger(articleId) && articleId > 0
      ? `<a href="/admin/articles/${articleId}">查看原文 #${articleId}</a>` : '原文未关联';
    const scope = label === '排除转换'
      ? `原始排除：${escapeHtml(numberFrequencyV2NumberList(item.excludedNumbers))}；补集：${escapeHtml(numberFrequencyV2NumberList(item.convertedNumbers))}`
      : '直接正选号码集合已由统计引擎去重';
    return `<li>${escapeHtml(item.archiveDate ?? '日期未确认')} · 第${escapeHtml(item.issueNo ?? '未确认')}期 · ${escapeHtml(item.sourceName ?? '来源未提供')} / ${escapeHtml(item.columnName ?? '栏目未提供')} · ${escapeHtml(item.title ?? '标题未提供')}<br>${escapeHtml(item.gameplay ?? '玩法未提供')} / ${escapeHtml(item.subPlay ?? '—')} / ${escapeHtml(item.direction ?? '方向未确认')} · ${escapeHtml(item.pickText ?? '当期预测未提供')}<br>${scope}；本号码 ${String(number).padStart(2, '0')} ${escapeHtml(item.reason ?? '计入本板块')}；${articleLink}</li>`;
  }).join('');
  return `<details class="number-frequency-v2-evidence"><summary>${escapeHtml(label)}证据（${evidence.length}篇）</summary><ul>${items}</ul></details>`;
}

function numberFrequencyV2Content(data: OrganizerDataWithNumberFrequencyV2, search: URLSearchParams, csrf: string): string {
  const v2 = data.numberFrequencyV2;
  const showIntersection = search.get('frequencyView') === 'intersection';
  const scopeValue = search.get('frequencyScope');
  const isExplicitScope = scopeValue === 'front_six' || scopeValue === 'seventh' || scopeValue === 'all_7';
  const populatedScope = (['seventh', 'all_7', 'front_six'] as NumberFrequencyV2Scope[]).find(value => numberFrequencyV2SafeCount(v2?.scopes?.[value]?.participatingArticleCount) > 0);
  const scope: NumberFrequencyV2Scope = isExplicitScope ? scopeValue : populatedScope ?? 'seventh';
  const scopeData = v2?.scopes?.[scope];
  const requestedIssue = search.get('issueNo') ?? '';
  const requestedDate = search.get('archiveDate') ?? '';
  const visibleIssue = v2?.issueNo ?? (Number.isSafeInteger(Number(requestedIssue)) && Number(requestedIssue) > 0 ? Number(requestedIssue) : undefined);
  const visibleDate = v2?.archiveDate ?? requestedDate;
  const cacheState = v2?.cacheState ?? (v2?.status === 'ready' ? 'ready' : v2?.status === 'empty' ? 'not_run' : 'read_error');
  const statusLabel = cacheState === 'ready' ? '已生成'
    : cacheState === 'completed_zero' ? '已统计，参与数为0；请核对未参与原因，必要时重新统计本期'
      : cacheState === 'not_run' ? '尚未统计'
        : '缓存读取异常';
  const sorted = rankedNumberFrequency(scopeData, data.numberAttributes ?? []);
  const waveClass = (wave: string): string => wave.includes('红') ? ' wave-red' : wave.includes('蓝') ? ' wave-blue' : wave.includes('绿') ? ' wave-green' : '';
  const rows = showIntersection ? '' : sorted.map(entry => `<tr><td>${entry.rank ?? '—'}</td><td><span class="number-frequency-v2-ball${waveClass(String(entry.wave))}">${String(entry.number).padStart(2, '0')}</span></td><td>${escapeHtml(entry.zodiac)}</td><td>${escapeHtml(entry.wave)}</td><td>${entry.direct}</td><td>${entry.excluded}</td><td><strong>${entry.total}</strong></td><td>${numberFrequencyV2Evidence(entry.directEvidence, '直接正选', entry.number)}${numberFrequencyV2Evidence(entry.excludeEvidence, '排除转换', entry.number)}</td></tr>`).join('');
  const selectedScope = scopeData ?? { archiveArticleCount: 0, participatingArticleCount: 0, directArticleCount: 0, excludedArticleCount: 0, skippedArticleCount: 0, entries: [] };
  const skipped = v2?.skippedArticles ?? [];
  const skippedRows = skipped.map(item => `<li>${escapeHtml(item.archiveDate ?? '日期未确认')} · 第${escapeHtml(item.issueNo ?? '未确认')}期 · ${escapeHtml(item.sourceName ?? '来源未提供')} / ${escapeHtml(item.columnName ?? '栏目未提供')} · ${escapeHtml(item.title ?? '标题未提供')} · ${escapeHtml(item.gameplay ?? '玩法未提供')} / ${escapeHtml(item.direction ?? '方向未确认')}：${escapeHtml(item.reason)}</li>`).join('');
  const scopeLinks = (['front_six', 'seventh', 'all_7'] as NumberFrequencyV2Scope[]).map(value => {
    const params = new URLSearchParams(search);
    params.set('tab', 'frequency'); params.set('frequencyScope', value); params.delete('frequencyView');
    const active = !showIntersection && value === scope;
    return `<a class="${active ? 'active' : 'secondary'} button-link" href="/admin/article-organizer?${escapeHtml(params.toString())}"${active ? ' aria-current="page"' : ''}>${numberFrequencyV2ScopeLabel(value)}${v2?.scopes?.[value] && (cacheState === 'ready' || cacheState === 'completed_zero') ? `（${numberFrequencyV2SafeCount(v2.scopes[value]?.participatingArticleCount)}篇）` : ''}</a>`;
  }).join('');
  const intersectionParams = new URLSearchParams({ tab: 'frequency', frequencyScope: scope, frequencyView: 'intersection' });
  if (visibleDate) intersectionParams.set('archiveDate', visibleDate);
  if (visibleIssue) intersectionParams.set('issueNo', String(visibleIssue));
  const intersectionLink = `<a id="number-frequency-intersection-link" class="${showIntersection ? 'active' : 'secondary'} button-link" href="/admin/article-organizer?${escapeHtml(intersectionParams.toString())}"${showIntersection ? ' aria-current="page"' : ''}>交集综合排序</a>`;
  const intersectionRows = showIntersection && (!requestedDate || requestedDate === v2?.archiveDate) && (!requestedIssue || Number(requestedIssue) === v2?.issueNo) ? intersectionNumberRanking(v2, data.numberAttributes ?? []) : null;
  const issueText = visibleIssue ? `第${visibleIssue}期` : '未生成统计期号';
  const periodLinks = (v2?.periods ?? []).map((node) => {
    const params = new URLSearchParams({
      tab: 'frequency', frequencyScope: scope,
      archiveDate: node.archiveDate, issueNo: String(node.issueNo),
    });
    if (showIntersection) params.set('frequencyView', 'intersection');
    const active = visibleDate === node.archiveDate && visibleIssue === node.issueNo;
    return `<a class="${active ? 'active' : 'secondary'} button-link" href="/admin/article-organizer?${escapeHtml(params.toString())}"${active ? ' aria-current="page"' : ''}>${escapeHtml(node.archiveDate)} · 第${node.issueNo}期 · ${numberFrequencyV2SafeCount(node.count)}篇</a>`;
  }).join('');
  const periodNavigation = periodLinks
    ? `<section class="panel"><h2>按日期 / 期号</h2><div class="actions" aria-label="号码统计历史期号">${periodLinks}</div></section>`
    : '';
  const totalParticipationText = cacheState === 'read_error'
    ? '未读取'
    : `${numberFrequencyV2SafeCount(v2?.participatingArticleCount)}篇`;
  const dataNotice = cacheState === 'read_error'
    ? `<p class="notice" role="alert">${escapeHtml(v2?.cacheError ?? '统计缓存读取异常，未将异常显示为参与数0。')}</p>`
    : cacheState === 'not_run'
      ? '<p class="notice" role="status">当前期尚未执行号码统计；请确认日期和期号后手动统计，不会把未统计显示为参与数0。</p>'
      : cacheState === 'completed_zero'
        ? `<p class="notice success" role="status">${issueText}${visibleDate ? `，归档日期 ${escapeHtml(visibleDate)}` : ''}已完成统计，全部板块合计参与0篇；本页仅使用 numberFrequencyV2。</p>`
        : `<p class="notice success" role="status">默认显示最近已完成统计的${issueText}${visibleDate ? `，归档日期 ${escapeHtml(visibleDate)}` : ''}；全部板块合计参与${totalParticipationText}；本页仅使用 numberFrequencyV2。</p>`;
  const emptyScopeNotice = cacheState === 'ready' && numberFrequencyV2SafeCount(selectedScope.participatingArticleCount) === 0 && numberFrequencyV2SafeCount(v2?.participatingArticleCount) > 0
    ? `<p class="notice" role="status">当前${numberFrequencyV2ScopeLabel(scope)}板块没有参与文章，但本期其他板块已生成统计。请点击上方有参与篇数的板块查看次数；无需重新统计。</p>` : '';
  const runKey = visibleDate && visibleIssue ? `${visibleDate}:${visibleIssue}:${scope}` : '';
  const numberFrequencyAction = (action: 'run' | 'rerun', label: string, enabled = true) => visibleDate && visibleIssue && enabled
    ? `<form class="inline-form" method="post" action="/admin/article-organizer/number-frequency-v2" data-number-frequency-action="${action}">${csrfField(csrf)}<input type="hidden" name="action" value="${action}"><input type="hidden" name="archiveDate" value="${escapeHtml(visibleDate)}"><input type="hidden" name="issueNo" value="${escapeHtml(visibleIssue)}"><input type="hidden" name="frequencyScope" value="${scope}"><input type="hidden" name="idempotencyKey" value="${escapeHtml(runKey)}"><button type="submit">${label}</button></form>`
    : `<button type="button" disabled data-number-frequency-action="${action}" title="请先选择统计日期和期号">${label}</button>`;
  const exportControl = visibleDate && visibleIssue && (cacheState === 'ready' || cacheState === 'completed_zero')
    ? `<a class="button-link secondary" id="number-frequency-export" href="/admin/article-organizer/number-frequency-v2/export?archiveDate=${encodeURIComponent(visibleDate)}&amp;issueNo=${encodeURIComponent(visibleIssue)}&amp;frequencyScope=${scope}">导出排序 Excel</a>`
    : '<button type="button" disabled title="请先生成本期统计">导出排序 Excel</button>';
  const controls = `<section class="panel"><div class="actions" role="tablist" aria-label="号码统计开奖范围">${scopeLinks}${intersectionLink}</div><form id="number-frequency-period-form" method="get" action="/admin/article-organizer" class="config-form"><input type="hidden" name="tab" value="frequency"><input type="hidden" name="frequencyScope" value="${scope}">${showIntersection ? '<input type="hidden" name="frequencyView" value="intersection">' : ''}<label>统计日期<input id="number-frequency-archive-date" type="date" name="archiveDate" value="${escapeHtml(visibleDate)}"></label><label>统计期号<input id="number-frequency-issue-no" name="issueNo" type="number" min="1" max="9999" value="${escapeHtml(visibleIssue ?? '')}" required></label><button type="submit">查看统计</button><a class="secondary button-link" href="/admin/article-organizer?tab=frequency${showIntersection ? '&amp;frequencyView=intersection' : ''}">最近已完成期</a></form><div class="actions">${numberFrequencyAction('run', '立即统计', cacheState === 'not_run')}${numberFrequencyAction('rerun', '重新统计本期', cacheState === 'ready' || cacheState === 'completed_zero')}${exportControl}<span class="muted">${escapeHtml(statusLabel)}</span><span id="number-frequency-period-dirty" role="status" class="muted" hidden>已更改统计日期或期号，请先查看统计，再执行操作。</span></div></section>`;
  const periodActionSync = `<script>(function(){const d=document.getElementById('number-frequency-archive-date');const i=document.getElementById('number-frequency-issue-no');const hint=document.getElementById('number-frequency-period-dirty');if(!d||!i)return;const forms=Array.from(document.querySelectorAll('form[data-number-frequency-action]'));const initialDate=d.value;const initialIssue=i.value;const changed=function(){return d.value!==initialDate||i.value!==initialIssue;};const guard=function(){const dirty=changed();forms.forEach(function(form){const button=form.querySelector('button');if(button)button.disabled=dirty;});if(hint)hint.hidden=!dirty;const exportLink=document.getElementById('number-frequency-export');if(exportLink){exportLink.hidden=dirty;exportLink.style.display=dirty?'none':'';}const intersectionLink=document.getElementById('number-frequency-intersection-link');if(intersectionLink){intersectionLink.hidden=dirty;intersectionLink.style.display=dirty?'none':'';}const intersectionPanel=document.getElementById('number-frequency-intersection-panel');if(intersectionPanel){intersectionPanel.hidden=dirty;intersectionPanel.style.display=dirty?'none':'';}};d.addEventListener('input',guard);d.addEventListener('change',guard);i.addEventListener('input',guard);i.addEventListener('change',guard);forms.forEach(function(form){form.addEventListener('submit',function(event){if(changed()){event.preventDefault();guard();}});});guard();})();</script>`;
  const actionNotice = search.get('numberFrequencyV2') === 'unavailable'
    ? '<p class="notice" role="status">统计请求参数已校验，但统计结果未写入；请确认0048迁移已完成后重试。</p>'
    : search.get('numberFrequencyV2') === 'invalid' ? '<p class="notice" role="alert">号码统计请求参数无效，未执行统计。</p>'
    : search.get('numberFrequencyV2') === 'not_found' ? '<p class="notice" role="alert">所选日期和期号没有归档资料，未执行统计。</p>'
    : search.get('numberFrequencyV2') === 'blocked' ? '<p class="notice" role="alert">该期缓存状态与操作不匹配或读取失败，未执行统计；请重新查看该期。</p>' : '';
  const summary = `<section class="panel"><h2>${numberFrequencyV2ScopeLabel(scope)} · ${issueText}</h2><p class="muted">归档文章 ${numberFrequencyV2SafeCount(selectedScope.archiveArticleCount)} 篇；当前板块参与统计 ${numberFrequencyV2SafeCount(selectedScope.participatingArticleCount)} 篇；全部板块合计参与 ${totalParticipationText}；正选 ${numberFrequencyV2SafeCount(selectedScope.directArticleCount)} 篇；排除（含不中） ${numberFrequencyV2SafeCount(selectedScope.excludedArticleCount)} 篇；未参与 ${numberFrequencyV2SafeCount(selectedScope.skippedArticleCount)} 篇。${v2?.generatedAt ? `生成时间：${escapeHtml(v2.generatedAt)}` : ''}</p>${skipped.length ? `<details><summary>查看未参与统计文章（${skipped.length}篇）</summary><ul>${skippedRows}</ul></details>` : '<p class="muted">暂无未参与统计文章。</p>'}</section>`;
  const css = `<style>.number-frequency-v2-ball{display:inline-flex;align-items:center;justify-content:center;width:2.25rem;height:2.25rem;border:1px solid #52616b;border-radius:50%;font-weight:700}.number-frequency-v2-ball.wave-red{background:#fff1f0;border-color:#c0392b;color:#b42318}.number-frequency-v2-ball.wave-blue{background:#eef4ff;border-color:#2563eb;color:#1d4ed8}.number-frequency-v2-ball.wave-green{background:#effaf3;border-color:#15803d;color:#166534}.number-frequency-v2-evidence{min-width:18rem}.number-frequency-v2-evidence ul{margin:.4rem 0 .2rem 1rem;padding:0}.number-frequency-v2-evidence li{margin:.35rem 0}.organizer-tabs .active{background:#12675e;color:#fff}</style>`;
  if (showIntersection) {
    const title = `交集综合排序 · ${issueText}`;
    const explanation = '<p class="muted">以本期「1个特码」和「6个正码＋1个特码」现有次数排序为准，各按实际排列位置删除第1–5位和第45–49位，保留各39个号码后取交集。按两组原始第25位的距离之和从小到大，依次放在中间并向两边交替展开；距离相同时优先最远距离较小者，再按号码升序。此为排列指标，不代表实际中奖概率。</p>';
    const unavailable = '<p class="notice" role="status">两组本期有效统计缓存未齐备。请先查看或生成本期两组统计；不会使用其他期号或零数据生成排序。</p>';
    const panel = intersectionRows === null ? unavailable : `<p><strong>交集：${intersectionRows.length}个号码</strong> · 特码参与 ${numberFrequencyV2SafeCount(v2?.scopes.seventh?.participatingArticleCount)} 篇 · 七码参与 ${numberFrequencyV2SafeCount(v2?.scopes.all_7?.participatingArticleCount)} 篇</p><label>号码（每行一个，可复制到 Excel）<textarea id="number-frequency-intersection-numbers" rows="8" readonly aria-label="交集号码">${intersectionRows.map(row => String(row.number).padStart(2, '0')).join('\n')}</textarea></label><table><thead><tr><th>新排列位置</th><th>号码</th><th>特码原位置</th><th>七码原位置</th><th>特码次数</th><th>七码次数</th><th>中心距离之和</th></tr></thead><tbody>${intersectionRows.map((row, index) => `<tr><td>${index + 1}</td><td><strong>${String(row.number).padStart(2, '0')}</strong></td><td>${row.seventhPosition}</td><td>${row.allSevenPosition}</td><td>${row.seventhTotal}</td><td>${row.allSevenTotal}</td><td>${row.distance}</td></tr>`).join('')}</tbody></table>`;
    return `${css}${periodNavigation}${controls}${periodActionSync}${actionNotice}${dataNotice}<section id="number-frequency-intersection-panel" class="panel table-wrap"><h2>${title}</h2>${explanation}${panel}</section>`;
  }
  return `${css}${periodNavigation}${controls}${periodActionSync}${actionNotice}${dataNotice}${emptyScopeNotice}${summary}<section class="panel table-wrap"><h2>01–49号码排行榜</h2><p class="muted">按总次数从高到低排序；同次数按号码从小到大。直接正选与排除转换分别计数，每篇文章、每个号码只贡献一次。点击证据可查看文章依据。</p><table><thead><tr><th>排名</th><th>号码</th><th>生肖</th><th>波色</th><th>直接正选次数</th><th>排除转换次数</th><th>总次数</th><th>操作 / 证据</th></tr></thead><tbody>${rows}</tbody></table></section>`;
}

/**
 * Compatibility renderer for direct callers that still construct the pre-v2
 * fixture shape. The live admin route always supplies numberFrequencyV2, so
 * this branch is not a production data source.
 */
function legacyFrequencyFixtureCompatibility(data: OrganizerData, search: URLSearchParams): string {
  let body = '';
    const checkedFrequency = data.currentFrequency as (CurrentNumberFrequency & { ruleGatePending?: boolean }) | undefined;
    const ruleGatePending = checkedFrequency?.ruleGatePending ?? data.ruleStatisticsPending ?? false;
    const frequencyIssue = Number(checkedFrequency?.issueNo ?? data.frequencyIssue
      ?? (!checkedFrequency && data.frequency.length === 0 ? data.currentIssue : 0) ?? 0);
    const currentIssue = Number(data.currentIssue ?? 0);
    const requestedFrequencyIssue = String(data.query?.issueNo ?? '');
    const frequencyControls = `<form method="get" action="/admin/article-organizer" class="actions">
      <input type="hidden" name="tab" value="frequency">
      <label>查看已整理期号 <input name="issueNo" type="number" min="1" max="9999" value="${escapeHtml(requestedFrequencyIssue)}" required></label>
      <button type="submit">查看该期</button><a class="secondary button-link" href="/admin/article-organizer?tab=frequency">当前期 / 最近整理期</a>
    </form>`;
    const frequencyIssueNotice = !ruleGatePending && !requestedFrequencyIssue && frequencyIssue > 0 && currentIssue > 0 && frequencyIssue !== currentIssue
      ? `<p class="notice" role="status">当前有效期为第${currentIssue}期，但该期尚未完成文章整理；以下显示最近已完成整理的第${frequencyIssue}期号码次数，不将上一期冒充当前期。</p>`
      : '';
    const checkedSeries = new Map((checkedFrequency?.status === 'ok' ? checkedFrequency.series : []).map((row) => [row.seriesId, row]));
    const readySeries = checkedFrequency
      ? [...checkedSeries.values()].map((row) => {
          const metadata = data.series.find((series) => Number(series.id) === row.seriesId);
          return { ...metadata, id: row.seriesId, sourceName: metadata?.sourceName ?? `来源 ${row.sourceId}`,
            columnName: metadata?.columnName ?? `栏目 ${row.columnId}`, title: row.seriesTitle,
            gameplay: row.gameplay, subPlay: row.subPlay, direction: row.direction, realCount: 10 };
        })
      : data.series.filter((row) => Number(row.isReady ?? 0) === 1 && Number(row.realCount ?? 0) === 10
        && Number(row.windowSpan ?? 0) === 10 && Number(row.gapCount ?? 0) === 0
        && (row.recognitionStatus == null || row.recognitionStatus === 'recognized'));
    const readyIds = new Set(readySeries.map((row) => Number(row.id ?? 0)));
    type FrequencyEntry = { seriesId: number; gameplay: string; subPlay: string; direction: string; number: number; count: number };
    const entryByKey = new Map<string, FrequencyEntry>();
    const frequencyRows: Array<Record<string, unknown>> = checkedFrequency
      ? checkedFrequency.status === 'ok' ? checkedFrequency.entries.map((row) => ({ ...row })) : []
      : data.frequency;
    const legacyPredictions = new Map(data.currentPredictions
      .filter((row) => Number(row.issueNo) === frequencyIssue).map((row) => [Number(row.seriesId), row]));
    for (const row of frequencyRows) {
      if (row.issueNo != null && Number(row.issueNo) !== frequencyIssue) continue;
      const entry = { seriesId: Number(row.seriesId ?? 0), gameplay: String(row.gameplay ?? ''), subPlay: String(row.subPlay ?? ''), direction: String(row.direction ?? ''), number: Number(row.number), count: Number(row.count) };
      if (!readyIds.has(entry.seriesId) || !Number.isInteger(entry.number) || entry.number < 1 || entry.number > 49 || !Number.isInteger(entry.count) || entry.count <= 0) continue;
      if (!checkedFrequency) {
        const series = readySeries.find((item) => Number(item.id) === entry.seriesId);
        if (!frequencyIssue || !organizerNumbers(legacyPredictions.get(entry.seriesId)?.numbersJson).includes(entry.number)
          || (series?.gameplay != null && series.gameplay !== entry.gameplay)
          || (series?.subPlay != null && series.subPlay !== entry.subPlay)
          || (series?.direction != null && series.direction !== entry.direction)) continue;
      }
      const key = `${entry.seriesId}|${entry.gameplay}|${entry.subPlay}|${entry.direction}|${entry.number}`;
      if (!entryByKey.has(key)) entryByKey.set(key, { ...entry, count: 1 });
    }
    const entries: FrequencyEntry[] = [...entryByKey.values()];
    const numberLink = (number: number, seriesId?: number): string => {
      const params = new URLSearchParams({ tab: 'records', number: String(number), mark: 'prediction' });
      if (seriesId) params.set('seriesId', String(seriesId));
      if (frequencyIssue) {
        params.set('issueNo', String(frequencyIssue));
        params.set('currentIssue', String(frequencyIssue));
        params.set('completeness', 'complete');
      }
      const issueKey = seriesId ? checkedSeries.get(seriesId)?.issueKey : checkedFrequency?.issueKey;
      if (issueKey) params.set('issueKey', issueKey);
      return `<a href="/admin/article-organizer?${escapeHtml(params.toString())}" title="查看号码${number.toString().padStart(2, '0')}的整理记录">${number.toString().padStart(2, '0')}</a>`;
    };
    const frequencyNumbersBySeries = new Map<number, number[]>();
    for (const entry of entries) {
      const numbers = frequencyNumbersBySeries.get(entry.seriesId) ?? [];
      if (!numbers.includes(entry.number)) numbers.push(entry.number);
      frequencyNumbersBySeries.set(entry.seriesId, numbers);
    }
    const currentBySeries = new Map((checkedFrequency ? [...checkedSeries.values()].map((row) => ({
      seriesId: row.seriesId, issueNo: row.issueNo, pickText: row.pickText, numbersJson: JSON.stringify(row.numbers),
    })) : data.currentPredictions)
      .filter((row) => !frequencyIssue || Number(row.issueNo) === frequencyIssue)
      .map((row) => [Number(row.seriesId), row]));
    const seriesById = new Map<number, Record<string, unknown>>(readySeries.map((row) => [Number(row.id), row]));
    const numberEvidence = (number: number, seriesIds: Iterable<number>): string => {
      const ids = [...seriesIds].sort((a, b) => a - b);
      const items = ids.map((id) => {
        const series = seriesById.get(id);
        const current = currentBySeries.get(id);
        const evidenceIds = checkedSeries.get(id)?.evidenceIds ?? [];
        return `<li>${escapeHtml(series?.sourceName ?? '来源未提供')} / ${escapeHtml(series?.columnName ?? '栏目未提供')} · ${escapeHtml(series?.title ?? '标题未提供')} · ${escapeHtml(current?.pickText ?? '内容未提供')}${evidenceIds.length ? ` · 证据 ID ${evidenceIds.join('、')}` : ''} · ${numberLink(number, id)} <a href="/admin/article-organizer?tab=records&amp;seriesId=${id}">十期记录</a></li>`;
      }).join('');
      return `<details class="number-count"><summary>${number.toString().padStart(2, '0')}（${ids.length}个系列）</summary><ul>${items}</ul></details>`;
    };
    const seriesRows = readySeries.flatMap((series) => {
      const seriesId = Number(series.id);
      const current = currentBySeries.get(seriesId);
      const numbers = organizerNumbers(current?.numbersJson);
      const fallbackNumbers = frequencyNumbersBySeries.get(seriesId) ?? [];
      const displayNumbers = numbers.length ? numbers : fallbackNumbers;
      if (!displayNumbers.length) return [];
      const groupedNumbers = `${frequencyIssue ? `第${frequencyIssue}期` : '已整理期'}：${displayNumbers.map((number) => numberLink(number, seriesId)).join('、')}`;
      return [`<tr><td>${escapeHtml(series.sourceName)}</td><td>${escapeHtml(series.columnName)}</td><td>${escapeHtml(series.title)}</td><td>${escapeHtml(series.gameplay)} / ${escapeHtml(series.subPlay)} / ${escapeHtml(series.direction)}</td><td>${escapeHtml(String(current?.pickText ?? '—'))}<br>${groupedNumbers}</td><td>${series.realCount ?? 0}/10；<a href="/admin/article-organizer?tab=records&amp;seriesId=${seriesId}">查看十期记录</a></td></tr>`];
    }).join('');
    const aggregate = new Map<string, { gameplay: string; direction: string; subPlays: Set<string>; numbers: Map<number, number>; seriesIds: Map<number, Set<number>> }>();
    for (const entry of entries) {
      const key = JSON.stringify([entry.gameplay, entry.subPlay, entry.direction]);
      const group = aggregate.get(key) ?? { gameplay: entry.gameplay, direction: entry.direction, subPlays: new Set<string>(), numbers: new Map<number, number>(), seriesIds: new Map<number, Set<number>>() };
      if (entry.subPlay) group.subPlays.add(entry.subPlay);
      (group.seriesIds.get(entry.number) ?? (group.seriesIds.set(entry.number, new Set<number>()), group.seriesIds.get(entry.number)!)).add(entry.seriesId);
      group.numbers.set(entry.number, group.seriesIds.get(entry.number)?.size ?? 0);
      aggregate.set(key, group);
    }
    const aggregateRows = [...aggregate.values()].sort((a, b) =>
      `${a.gameplay}|${a.direction}`.localeCompare(`${b.gameplay}|${b.direction}`, 'zh-Hans')
    ).map((group) => {
      const byCount = new Map<number, number[]>();
      for (const [number, count] of group.numbers) (byCount.get(count) ?? (byCount.set(count, []), byCount.get(count)!)).push(number);
      const groupedNumbers = [...byCount.entries()].sort((a, b) => b[0] - a[0]).map(([count, numbers]) => `${count}次：${numbers.sort((a, b) => a - b).map((number) => numberEvidence(number, group.seriesIds.get(number) ?? [])).join(' ')}`).join('<br>');
      const subPlays = [...group.subPlays].sort((a, b) => a.localeCompare(b, 'zh-Hans')).join('、') || '—';
      return `<tr><td>${escapeHtml(group.gameplay)}</td><td>${escapeHtml(subPlays)}</td><td>${escapeHtml(group.direction)}</td><td>${groupedNumbers}</td></tr>`;
    }).join('');
    const allCurrentSeries = new Map<number, Set<number>>();
    for (const entry of entries) {
      if (!allCurrentSeries.has(entry.number)) allCurrentSeries.set(entry.number, new Set());
      allCurrentSeries.get(entry.number)!.add(entry.seriesId);
    }
    const allNumberCells = Array.from({ length: 49 }, (_, index) => {
      const number = index + 1;
      const count = allCurrentSeries.get(number)?.size ?? 0;
      return `<span class="number-count">${count ? numberLink(number) : number.toString().padStart(2, '0')}：${count}</span>`;
    }).join('　');
    const frequencyWarning = ruleGatePending ? '<p class="notice" role="status">规则待更新，暂不统计号码次数。请完成规则影响处理后查看。</p>'
      : !frequencyIssue ? '<p class="notice" role="status">期号待确认，暂不统计号码次数。</p>'
      : frequencyIssue > 0 && entries.length === 0
      && (!checkedFrequency || checkedFrequency.status === 'no_data' || checkedFrequency.status === 'ok')
      ? '<p class="notice" role="status">暂无合格系列，以下号码均为0次。</p>'
      : !checkedFrequency && entries.length
      ? '<p class="notice" role="status">当前仅提供整理记录，原文证据尚未核验。</p>'
      : checkedFrequency && checkedFrequency.status !== 'ok'
      ? '<p class="notice" role="status">当期期号未确认或存在冲突，暂不统计号码次数。</p>'
      : checkedFrequency?.rejected.length ? `<p class="notice" role="status">有 ${checkedFrequency.rejected.length} 个系列的当期证据不匹配或不完整，已排除。</p>` : '';
    const grid = !ruleGatePending && frequencyIssue > 0 && (!checkedFrequency || checkedFrequency.status === 'ok' || checkedFrequency.status === 'no_data')
      ? `<h3>01–49完整次数表</h3><p class="number-count-grid">${allNumberCells}</p>` : '';
    body = ruleGatePending ? `${frequencyWarning}<section class="panel"><h2>号码次数（第${frequencyIssue || '未确认'}期）</h2></section>`
      : `${frequencyIssueNotice}${frequencyWarning}<section class="panel table-wrap"><h2>号码次数（第${frequencyIssue || '未确认'}期）</h2><p class="muted">仅统计该整理期、实际完整十期且已启用的系列；同一系列/玩法/号码只贡献1次。历史预测、开奖数字、漏期和采集失败不会进入本表。</p><table><thead><tr><th>来源</th><th>栏目</th><th>标题归集</th><th>玩法 / 方向</th><th>所选期内容 / 号码集合</th><th>历史完整度 / 依据</th></tr></thead><tbody>${seriesRows || '<tr><td colspan="6">暂无满足条件的该期十期资料。</td></tr>'}</tbody></table></section><section class="panel table-wrap"><h2>所选期玩法号码汇总</h2><p class="muted">按玩法、细分说明和方向独立汇总，次数等于贡献的不同系列数量；展开号码可查看系列和整理记录。</p><table><thead><tr><th>玩法</th><th>涉及内容</th><th>方向</th><th>号码次数分组</th></tr></thead><tbody>${aggregateRows || '<tr><td colspan="4">暂无可汇总的该期十期资料。</td></tr>'}</tbody></table>${grid}</section>`;
    return frequencyControls + body;

}

export function numberSnapshotHistoryContent(history: NumberFrequencySnapshotHistory, search: URLSearchParams, today: string): string {
  const selected=history.selected;
  const labels: Record<string,string>={front_six:'6个正码',seventh:'1个特码',all_7:'6个正码＋1个特码',intersection:'交集综合排序'};
  const requested=search.get('view')??'seventh';
  const view=requested==='front_six'||requested==='all_7'||requested==='intersection'?requested:'seventh';
  const formatIssue=(year:number,issue:number)=>`${year}-${String(issue).padStart(3,'0')}`;
  const sourceLabel=(kind:string)=>kind==='cache'?'已有统计缓存':'当期归档独立计算';
  const captureLabel=(mode:string)=>mode==='pre_draw_auto'?'开奖前自动保存':'历史补存（非开奖前）';
  const href=(date:string,issue:number,scope=view,download=false)=>'/admin/number-frequency-snapshots?'+escapeHtml(new URLSearchParams({archiveDate:date,issueNo:String(issue),view:scope,page:String(history.page),...(download?{download:'xlsx'}:{})}).toString());
  const periods=history.items.map(row=>`<tr><td><a href="${href(row.archiveDate,row.issueNo)}">${escapeHtml(formatIssue(row.issueYear,row.issueNo))}</a></td><td>${escapeHtml(row.archiveDate)}</td><td>${escapeHtml(formatBeijingDateTime(row.capturedAt))}</td><td>${escapeHtml(captureLabel(row.captureMode))} · ${escapeHtml(sourceLabel(row.sourceKind))}</td><td>${row.archiveArticleCount}</td><td>${row.frontSixCount}</td><td>${row.seventhCount}</td><td>${row.allSevenCount}</td><td>${row.intersectionCount??'待生成'}</td><td><a href="${href(row.archiveDate,row.issueNo)}">查看</a></td></tr>`).join('');
  const list=`<section class="panel"><h2>历史快照</h2><p class="muted">每天北京时间21:15开始保存，21:20/21:25补试，21:28截止。自动保存开奖前当期的实际统计；历史补存只保留实际已有的统计缓存，明确标为非开奖前数据，没有有效资料不会伪造快照。快照独立于14天原始资料清理及后续重新统计，不能被自动覆盖。今日：${escapeHtml(today)}。</p><form method="get" action="/admin/number-frequency-snapshots" class="actions"><label>归档日期<input type="date" name="archiveDate" value="${escapeHtml(selected?.archiveDate??search.get('archiveDate')??'')}" required></label><label>期号<input type="number" min="1" max="9999" name="issueNo" value="${escapeHtml(selected?.issueNo??search.get('issueNo')??'')}" required></label><button type="submit">查看指定期号</button><a class="button-link secondary" href="/admin/number-frequency-snapshots">最近快照</a></form></section><section class="panel table-wrap"><h2>已保存快照</h2><table><thead><tr><th>期号</th><th>归档日期</th><th>保存时间（北京）</th><th>来源</th><th>归档篇数</th><th>正码参与</th><th>特码参与</th><th>七码参与</th><th>交集号码数</th><th>详情</th></tr></thead><tbody>${periods||'<tr><td colspan="10">尚无已保存统计快照；历史补存绝不视为开奖前数据。</td></tr>'}</tbody></table><div class="actions">${history.page>1?`<a class="button-link secondary" href="/admin/number-frequency-snapshots?page=${history.page-1}">上一页</a>`:''}<span>第${history.page}页</span>${history.hasNext?`<a class="button-link secondary" href="/admin/number-frequency-snapshots?page=${history.page+1}">下一页</a>`:''}</div></section>`;
  if (!selected) return list+(history.selectionMissing?'<p class="notice" role="status">指定日期和期号没有已保存的统计快照。</p>':'');
  const panelLinks=Object.entries(labels).map(([scope,label])=>`<a class="${view===scope?'active':'secondary'} button-link" href="${href(selected.archiveDate,selected.issueNo,scope as typeof view)}"${view===scope?' aria-current="page"':''}>${escapeHtml(label)}</a>`).join('');
  const panelTitle=`<h2>${escapeHtml(formatIssue(selected.issueYear,selected.issueNo))} · ${escapeHtml(labels[view])}</h2><p class="muted">快照类型：${escapeHtml(captureLabel(selected.captureMode))}；快照保存：${escapeHtml(formatBeijingDateTime(selected.capturedAt))}；统计来源时间：${escapeHtml(formatBeijingDateTime(selected.sourceGeneratedAt))}；保存时规则年度：${escapeHtml(selected.payload.data.ruleYear??'待核验')}。只展示当时冻结的数据，不读取现有原文及次数缓存。</p><div class="actions">${panelLinks}<a class="button-link secondary" href="${href(selected.archiveDate,selected.issueNo,view,true)}">导出快照 Excel（三板块）</a></div>`;
  if(view==='intersection'){
    const values=selected.payload.intersection;
    if(!values)return list+`<section class="panel">${panelTitle}<p class="notice">保存时两组有效资料未齐备，未生成交集。</p></section>`;
    const rows=values.map((row,index)=>`<tr><td>${index+1}</td><td><strong>${String(row.number).padStart(2,'0')}</strong></td><td>${row.seventhPosition}</td><td>${row.allSevenPosition}</td><td>${row.distance}</td></tr>`).join('');
    return list+`<section class="panel table-wrap">${panelTitle}<p>冻结交集：${values.length}个号码</p><label>复制排序号码<textarea readonly rows="8">${values.map(row=>String(row.number).padStart(2,'0')).join('\n')}</textarea></label><table><thead><tr><th>排列位置</th><th>号码</th><th>特码原位置</th><th>七码原位置</th><th>中心距离</th></tr></thead><tbody>${rows}</tbody></table></section>`;
  }
  const scope=selected.payload.data.scopes[view];
  const rows=scope.entries.map((row,index)=>`<tr><td>${index+1}</td><td>${row.rank??'—'}</td><td><strong>${String(row.number).padStart(2,'0')}</strong></td><td>${escapeHtml(row.zodiac??'待核验')}</td><td>${escapeHtml(row.wave??'待核验')}</td><td>${row.directPositiveCount}</td><td>${row.excludeConvertedCount}</td><td>${row.totalCount}</td></tr>`).join('');
  return list+`<section class="panel table-wrap">${panelTitle}<p>本板块当时参与：${scope.participatingArticleCount}篇</p><table><thead><tr><th>排列位置</th><th>排名</th><th>号码</th><th>生肖</th><th>波色</th><th>直接正选次数</th><th>排除转换次数</th><th>总次数</th></tr></thead><tbody>${rows}</tbody></table></section>`;
}

export function articleOrganizerContent(data: OrganizerDataWithNumberFrequencyV2, csrf: string, tab = 'overview', notice = '', search = new URLSearchParams(), fiveValues: HistoricalFiveElementsValue[] = [], impactGate?: OrganizerRuleImpactGate | null, catchUpTargetIssue?: number): string {
  if (!search.toString() && data.query) {
    search = new URLSearchParams(Object.entries(data.query).filter(([, value]) => value != null && value !== '')
      .map(([key, value]) => [key, String(value)]));
  }
  const tabs = [
    ['overview', '玩法总览'], ['titles', '栏目与标题'], ['full-ten', '十期及以上资料'], ['frequency', '号码次数'], ['rules', '玩法规则管理'], ['settings', '整理设置'],
  ].map(([key, label]) => `<a href="/admin/article-organizer?tab=${key}"${tab === key ? ' aria-current="page"' : ''}>${label}</a>`).join('') + '<a href="/admin/number-frequency-snapshots">历史快照</a>';
  const lastRun = data.lastRun;
  const runChanges = lastRun?.changeSummary ? (() => { try { const value = JSON.parse(String(lastRun.changeSummary)) as Record<string, unknown>; return `；本次新增系列 ${Number(value.newSeries ?? 0)}，更新系列 ${Number(value.updatedSeries ?? 0)}，新增历史记录 ${Number(value.newHistoricalRecords ?? 0)}，新增当期记录 ${Number(value.newCurrentRecords ?? 0)}，淘汰记录 ${Number(value.evictedRecords ?? 0)}，无变化跳过 ${Number(value.skippedSeries ?? 0)}`; } catch { return ''; } })() : '';
  const runSummary = lastRun ? `最近整理：${organizerStatus(lastRun.status)}，${escapeHtml(lastRun.mode ?? '')}，文章 ${Number(lastRun.articleCount ?? 0)} 篇，系列 ${Number(lastRun.seriesCount ?? 0)} 个，读取 ${Number(lastRun.rowsRead ?? 0)} 行，写入 ${Number(lastRun.rowsWritten ?? 0)} 行，耗时 ${Number(lastRun.durationMs ?? 0)}ms${runChanges}，开始 ${adminDate(lastRun.startedAt == null ? null : String(lastRun.startedAt))}` : '尚未执行整理。';
  const runError = lastRun?.error === 'article_organizer_rollover_pending'
    ? '<p class="notice" role="status">最近整理已保存分页进度，等待继续。</p>'
    : lastRun?.error ? `<p class="notice" role="alert">最近运行错误：${escapeHtml(lastRun.error)}</p>` : '';
  const scope = data.scopeStats;
  const summary = `<section class="panel organizer-summary"><div class="metrics">${[
    ['原始采集资料总数', scope.rawMaterials],
    ['有效文字资料数量', scope.validTextMaterials],
    ['已排除图片资料数量', scope.excludedImageMaterials],
    ['已识别玩法数量', scope.recognizedGameplayCount],
    ['归集系列数量', scope.seriesCount],
    ['窗口覆盖十期系列数量', scope.windowCoveredSeriesCount ?? scope.readySeriesCount],
    ['实际完整十期系列数量', scope.actualCompleteTenSeriesCount ?? scope.readySeriesCount],
    ['含漏期系列数量', scope.gapSeriesCount ?? 0],
    ['满足统计条件系列数量', scope.readyForStatisticsSeriesCount ?? scope.readySeriesCount],
    ['不足十期系列数量', scope.insufficientSeriesCount],
    ['待规则核验系列数量', scope.pendingRuleSeriesCount ?? 0],
    ['待开奖核对系列数量', scope.pendingDrawSeriesCount ?? 0],
    ['真正待识别系列数量', scope.pendingRecognitionSeriesCount],
  ].map(([label, value]) => `<div class="metric panel"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong></div>`).join('')}</div><p class="muted">当前有效期：${escapeHtml(data.currentIssue ?? '未确认')}；评论资料不参与整理${scope.excludedCommentMaterials ? `，已排除 ${scope.excludedCommentMaterials} 条误入文章表的评论记录` : ''}。纯图片仅在栏目属性显示为图片类且正文没有有效玩法文字时排除；图文混合资料保留有效正文。</p><p class="muted">${runSummary}</p>${runError}</section>`;
  // On the ten-plus page the archive query is authoritative for the visible
  // list.  `data.currentIssue` may already have advanced to the next issue,
  // so using it as the default here can show issue 364 while every action
  // silently submits issue 365.
  const archive = data.tenPlusArchive ?? data.fullTenArchive;
  const archiveSelectedIssue = archive?.selectedIssue;
  const requestedIssue = search.get('issueNo');
  const selectedIssue = Number(requestedIssue || archiveSelectedIssue || data.currentIssue || 0);
  const issueValue = Number.isSafeInteger(selectedIssue) && selectedIssue > 0 ? String(selectedIssue) : '';
  const selectedArchiveRow = archive?.rows.find((row) => Number((row as { currentIssueNo?: unknown }).currentIssueNo) === selectedIssue) as { currentIssueKey?: unknown; archiveDate?: unknown } | undefined;
  const issueKeyYear = typeof selectedArchiveRow?.currentIssueKey === 'string'
    ? /^(20\d{2}|2100)(?:[:-])/u.exec(selectedArchiveRow.currentIssueKey)?.[1] : undefined;
  const archiveDateValue = search.get('archiveDate') || (selectedArchiveRow?.archiveDate == null ? '' : String(selectedArchiveRow.archiveDate)) || archive?.selectedDate || '';
  const issueYearValue = search.get('issueYear') || issueKeyYear || (/^\d{4}-\d{2}-\d{2}$/u.test(archiveDateValue) ? archiveDateValue.slice(0, 4) : '');
  const hiddenSelection = `${csrfField(csrf)}<input type="hidden" name="issueNo" value="${escapeHtml(issueValue)}"><input type="hidden" name="issueYear" value="${escapeHtml(issueYearValue)}"><input type="hidden" name="archiveDate" value="${escapeHtml(archiveDateValue)}">`;
  const actions = `<section class="panel"><h2>本期操作</h2><div class="actions">
    <label>年份<input form="ten-plus-run-form" type="number" name="issueYear" min="2000" max="2100" required value="${escapeHtml(issueYearValue)}" id="organizer-ten-plus-year"></label>
    <label>期号<input form="ten-plus-run-form" type="number" name="issueNo" min="1" required value="${escapeHtml(issueValue)}" id="organizer-ten-plus-issue"></label>
    <label>归档日期<input form="ten-plus-run-form" type="date" name="archiveDate" required value="${escapeHtml(archiveDateValue)}" id="organizer-ten-plus-date"></label>
    <form id="ten-plus-run-form" class="inline-form" method="post" action="/admin/article-organizer/ten-plus/run">${csrfField(csrf)}<input type="hidden" name="mode" value="run"><button type="submit">整理本期</button></form>
    <form class="inline-form" method="post" action="/admin/article-organizer/ten-plus/run">${csrfField(csrf)}<input type="hidden" name="mode" value="reprocess"><input id="organizer-ten-plus-reprocess-issue" type="hidden" name="issueNo" value="${escapeHtml(issueValue)}"><input id="organizer-ten-plus-reprocess-year" type="hidden" name="issueYear" value="${escapeHtml(issueYearValue)}"><input id="organizer-ten-plus-reprocess-date" type="hidden" name="archiveDate" value="${escapeHtml(archiveDateValue)}"><button class="secondary" type="submit">重新整理本期</button></form>
    <button class="secondary" type="button" disabled title="本期整理采用单次有界请求；刷新页面即可停止等待">停止整理</button>
    <form class="inline-form" method="post" action="/admin/article-organizer/ten-plus/verify">${csrfField(csrf)}<input id="organizer-ten-plus-verify-issue" type="hidden" name="issueNo" value="${escapeHtml(issueValue)}"><input id="organizer-ten-plus-verify-year" type="hidden" name="issueYear" value="${escapeHtml(issueYearValue)}"><input id="organizer-ten-plus-verify-date" type="hidden" name="archiveDate" value="${escapeHtml(archiveDateValue)}"><button class="secondary" type="submit">核对本期</button></form>
    </div><div hidden aria-hidden="true"><form id="organizer-manual-form" method="post" action="/admin/article-organizer/run">${csrfField(csrf)}<input type="checkbox" name="catchUp" value="1"${search.get('run') === 'pending' && search.get('catchUp') === '1' ? ' checked' : ''}><span>当前期 ${data.currentIssue == null ? '未确认' : `第${escapeHtml(data.currentIssue)}期`}；最近已采集候选目标 ${catchUpTargetIssue == null ? '未确认' : `第${escapeHtml(catchUpTargetIssue)}期`}</span></form></div><p class="muted">首次整理可直接从已采集文章创建归档，不要求已存在归档。归档日期按北京时间采集日选择。新流程只处理指定年度、期号和归档日期的单篇“十期及以上资料”归档及对应当期预测核对。核对本期只比较每篇文章的该期预测与该期开奖结果，篇内往期记录仅作十期资格依据，不逐期核对；不执行跨文章补期，不扫描其他期。重复执行按文章内容幂等更新；停止整理按钮仅用于提示当前请求是有界操作。</p><script>document.addEventListener('DOMContentLoaded',function(){var source=document.getElementById('organizer-ten-plus-issue');var year=document.getElementById('organizer-ten-plus-year');var date=document.getElementById('organizer-ten-plus-date');var targets=[['organizer-ten-plus-reprocess-issue','organizer-ten-plus-reprocess-year','organizer-ten-plus-reprocess-date'],['organizer-ten-plus-verify-issue','organizer-ten-plus-verify-year','organizer-ten-plus-verify-date']];var sync=function(){targets.forEach(function(ids){var issue=document.getElementById(ids[0]);var targetYear=document.getElementById(ids[1]);var targetDate=document.getElementById(ids[2]);if(source&&issue)issue.value=source.value;if(year&&targetYear)targetYear.value=year.value;if(date&&targetDate)targetDate.value=date.value;});};[source,year,date].filter(Boolean).forEach(function(input){input.addEventListener('input',sync);input.addEventListener('change',sync);});document.querySelectorAll('form[action="/admin/article-organizer/ten-plus/run"],form[action="/admin/article-organizer/ten-plus/verify"]').forEach(function(form){form.addEventListener('submit',sync);});sync();});</script></section>`;
  let body = '';
  if (tab === 'full-ten') {
    body = fullTenArchiveContent(data, search);
  } else if (tab === 'backfill') {
    body = organizerBackfillContent(data, csrf, search);
  } else if (tab === 'settings') {
    body = `<section class="panel"><h2>自动整理</h2><p class="muted">自动整理与文章/图片采集调度、评论调度独立。开启后在已有 Cron 触发的北京时间半点检查新文章，默认关闭，不会启动采集任务。</p><form class="inline-form" method="post" action="/admin/article-organizer/automatic">${csrfField(csrf)}<input type="hidden" name="enabled" value="${data.automaticEnabled ? '0' : '1'}"><button type="submit">${data.automaticEnabled ? '关闭自动整理' : '开启自动整理'}</button><span class="muted">当前：${data.automaticEnabled ? '已开启' : '已关闭'}</span></form></section>
      <section class="panel"><h2>整理数据清理</h2><p class="muted">只清理文章整理派生数据，不删除原始文章、图片、评论、开奖资料或十期及以上独立归档。执行前必须二次确认。</p><form class="inline-form" method="post" action="/admin/article-organizer/clear" onsubmit="return confirm('确认清空旧版整理派生数据？十期及以上独立归档和原始文章不会删除。')">${csrfField(csrf)}<input type="hidden" name="confirmed" value="yes"><button class="danger" type="submit">清空旧版整理数据</button></form></section>`;
  } else if (tab === 'rules') {
    const catalog = data.ruleCatalog ?? [];
    const categoryRows = RULE_LIBRARY_CATEGORIES.map((category) => {
      const configured = data.rules.filter((row) => String(row.ruleScope ?? '') === category.key);
      const catalogRows = catalog.filter((row) => row.categoryKey === category.key);
      const enabled = configured.filter((row) => Number(row.isEnabled ?? 0) === 1 && row.verificationStatus === 'verified').length
        + catalogRows.filter((row) => row.isEnabled && row.verificationStatus === 'verified').length;
      const used = catalogRows.reduce((sum, row) => sum + Number(row.usedSeriesCount ?? 0), 0);
      const pending = catalogRows.filter((row) => row.verificationStatus === 'pending_review').length + configured.filter((row) => String(row.verificationStatus ?? 'pending_review') === 'pending_review').length;
      const status = pending > 0 ? '含待核验规则' : enabled > 0 ? '有已核验启用规则' : '暂无已核验启用规则';
      return `<tr><td>${escapeHtml(category.label)}</td><td>${escapeHtml(category.description)}</td><td>${configured.length + catalogRows.length}</td><td>${enabled}</td><td>${used}</td><td>${pending}</td><td>${escapeHtml(status)}</td></tr>`;
    }).join('');
    const scopeOptionsFor = (selected: string, excludeFive = false) => RULE_LIBRARY_CATEGORIES.filter(category => !excludeFive || category.key !== '五行').map((category) =>
      `<option value="${escapeHtml(category.key)}"${category.key === selected ? ' selected' : ''}>${escapeHtml(category.label)}</option>`).join('');
    const rules = data.rules.map((row) => {
      const enabled = Number(row.isEnabled ?? 0) === 1;
      const verification = String(row.verificationStatus ?? (enabled ? 'pending_review' : 'disabled'));
      if (!isCurrentOrganizerCategory(row.ruleScope)) {
        return `<tr><td>${escapeHtml(organizerCategoryLabel(row.ruleScope))}</td><td>${escapeHtml(organizerStatus(row.ruleType))}</td><td>${escapeHtml(row.pattern)}</td><td>${escapeHtml(row.replacement)}</td><td>${escapeHtml(row.gameplay ?? '—')}</td><td>${escapeHtml(organizerStatus(verification))}</td><td>${enabled ? '启用' : '停用'}</td><td>${adminDate(row.updatedAt == null ? null : String(row.updatedAt))}</td><td>历史配置</td></tr>`;
      }
      const editParams = `ruleId=${Number(row.id ?? 0)}&ruleScope=${encodeURIComponent(String(row.ruleScope ?? 'custom'))}&ruleType=${encodeURIComponent(String(row.ruleType ?? 'gameplay_alias'))}&pattern=${encodeURIComponent(String(row.pattern ?? ''))}&replacement=${encodeURIComponent(String(row.replacement ?? ''))}&gameplay=${encodeURIComponent(String(row.gameplay ?? ''))}&verificationStatus=${encodeURIComponent(verification)}`;
      return `<tr><td>${escapeHtml(organizerCategoryLabel(row.ruleScope ?? 'custom'))}</td><td>${escapeHtml(organizerStatus(row.ruleType))}</td><td>${escapeHtml(row.pattern)}</td><td>${escapeHtml(row.replacement)}</td><td>${escapeHtml(row.gameplay ?? '—')}</td><td>${escapeHtml(organizerStatus(verification))}</td><td>${enabled ? '启用' : '停用'}</td><td>${adminDate(row.updatedAt == null ? null : String(row.updatedAt))}</td><td><a class="button-link secondary" href="/admin/article-organizer?tab=rules&${editParams}">编辑</a><form class="inline-form" method="post" action="/admin/article-organizer/rules">${csrfField(csrf)}<input type="hidden" name="action" value="${enabled ? 'disable' : 'enable'}"><input type="hidden" name="ruleId" value="${Number(row.id ?? 0)}"><button class="secondary" type="submit">${enabled ? '停用' : '启用'}</button></form></td></tr>`;
    }).join('');
    const editRuleId = Number(data.query?.ruleId ?? 0);
    const editRule = data.rules.find((row) => Number(row.id ?? 0) === editRuleId && isCurrentOrganizerCategory(row.ruleScope));
    const ruleValue = (key: string): string => editRule ? String(editRule[key] ?? '') : String(data.query?.[key as keyof NonNullable<OrganizerData['query']>] ?? '');
    const verificationOptions = ['pending_review', 'verified', 'disabled'].map((value) => `<option value="${value}"${ruleValue('verificationStatus') === value ? ' selected' : ''}>${escapeHtml(organizerStatus(value))}</option>`).join('');
    const catalogId = Number(data.query?.catalogId ?? 0);
    const editCatalog = catalog.find((row) => Number(row.id ?? 0) === catalogId
      && row.categoryKey !== '五行' && isCurrentOrganizerCategory(row.categoryKey));
    const catalogValue = (key: keyof NonNullable<OrganizerData['ruleCatalog']>[number]): string => editCatalog ? String(editCatalog[key] ?? '') : '';
    const numberYear = data.query?.ruleYear || String(data.ruleYearControl?.currentYear ?? '');
    const catalogOptions = catalog.filter((row) => Number(row.id ?? 0) > 0
      && (NUMBER_ATTRIBUTE_COLUMNS as readonly string[]).includes(row.categoryKey))
      .map((row) => `<option value="${Number(row.id)}">#${Number(row.id)} ${escapeHtml(row.ruleKey)} / ${escapeHtml(row.categoryKey)} / ${escapeHtml(row.name)}</option>`).join('');
    const numberHeader = ['号码', ...NUMBER_ATTRIBUTE_COLUMNS].map((label) => `<th>${label}</th>`).join('');
    const attributeTrace = new Map((data.numberAttributeProvenance ?? []).map(row => [row.number, row.attributes]));
    const numberRows = (data.numberAttributes ?? []).map((row) => `<tr><td>${String(row.number).padStart(2, '0')}</td>${NUMBER_ATTRIBUTE_COLUMNS.map((key) => {
      const trace = attributeTrace.get(row.number)?.[key];
      const detail = trace ? [trace.reason, ...trace.rules.map(rule => `${rule.ruleKey} ${rule.version} ${rule.sourceReference}`)].join('\n') : '';
      const value = row.statuses[key] === 'disabled' ? '已停用' : row.values[key] ?? '待核验';
      return `<td class="${row.statuses[key] !== 'verified' ? 'muted' : ''}" title="${escapeHtml(detail)}">${escapeHtml(value)}</td>`;
    }).join('')}</tr>`).join('');
    const catalogForms = catalog.map((row) => {
      if (!isCurrentOrganizerCategory(row.categoryKey)) {
        return `<tr><td>${escapeHtml(organizerCategoryLabel(row.categoryKey))}</td><td>${escapeHtml(row.name)}</td><td>${escapeHtml(row.kind)}</td><td>${escapeHtml(row.version)}</td><td>${escapeHtml(organizerStatus(row.verificationStatus))}</td><td>${row.isEnabled ? '启用' : '停用'}</td><td>${escapeHtml(row.sourceReference || '—')}</td><td>历史配置</td></tr>`;
      }
      if (row.categoryKey === '五行') {
        const action = row.isEnabled
          ? `<form class="inline-form" method="post" action="/admin/article-organizer/rule-catalog">${csrfField(csrf)}<input type="hidden" name="action" value="disable"><input type="hidden" name="ruleId" value="${Number(row.id ?? 0)}"><button class="secondary" type="submit">停用</button></form>`
          : '请使用2026年五行人工启用表单';
        return `<tr><td>${escapeHtml(row.categoryKey)}</td><td>${escapeHtml(row.name)}</td><td>${escapeHtml(row.kind)}</td><td>${escapeHtml(row.version)}</td><td>${escapeHtml(organizerStatus(row.verificationStatus))}</td><td>${row.isEnabled ? '启用' : '停用'}</td><td>${escapeHtml(row.sourceReference || '—')}</td><td>${action}</td></tr>`;
      }
      return `<tr><td>${escapeHtml(row.categoryKey)}</td><td>${escapeHtml(row.name)}</td><td>${escapeHtml(row.kind)}</td><td>${escapeHtml(row.version)}</td><td>${escapeHtml(organizerStatus(row.verificationStatus))}</td><td>${row.isEnabled ? '启用' : '停用'}</td><td>${escapeHtml(row.sourceReference || '—')}</td><td><a class="button-link secondary" href="/admin/article-organizer?tab=rules&catalogId=${Number(row.id ?? 0)}">编辑</a><form class="inline-form" method="post" action="/admin/article-organizer/rule-catalog">${csrfField(csrf)}<input type="hidden" name="action" value="${row.isEnabled ? 'disable' : 'enable'}"><input type="hidden" name="ruleId" value="${Number(row.id ?? 0)}"><button class="secondary" type="submit">${row.isEnabled ? '停用' : '启用'}</button></form></td></tr>`;
    }).join('');
    body = `<section class="panel"><h2>统一玩法规则库</h2><p class="muted">规则目录按当前15类展示；旧目录保留为历史配置，不提供新增或号码属性录入。规则目录由固定公式、年度映射和来源自定义规则组成。待核验或停用规则只展示，不参与文章识别和号码派生；规则变化后由增量整理标记受影响系列。</p><div class="table-wrap"><table><thead><tr><th>规则类别</th><th>范围说明</th><th>规则数</th><th>已核验启用数</th><th>使用系列数</th><th>待核验数</th><th>状态</th></tr></thead><tbody>${categoryRows}</tbody></table></div></section><section class="panel"><h2>01–49 号码属性总表</h2><form class="actions" method="get" action="/admin/article-organizer"><input type="hidden" name="tab" value="rules"><input type="hidden" name="ruleSource" value="${escapeHtml(data.query?.ruleSource ?? '')}"><label>适用年份<input name="ruleYear" type="number" min="2000" max="2100" value="${escapeHtml(numberYear)}" placeholder="默认生效年度"></label><button type="submit">查看</button><small>固定算术属性可直接计算；生肖、波色、五行等没有经过核验的年度/来源映射显示为“待核验”。</small></form><div class="table-wrap"><table><thead><tr>${numberHeader}</tr></thead><tbody>${numberRows || `<tr><td colspan="${NUMBER_ATTRIBUTE_COLUMNS.length + 1}">尚未加载号码属性。</td></tr>`}</tbody></table></div><h3>新增年度/来源号码属性</h3><form class="config-form" method="post" action="/admin/article-organizer/rule-value">${csrfField(csrf)}<div class="form-grid"><label>规则目录<select name="ruleId" required>${catalogOptions || '<option value="">请先新增规则库条目</option>'}</select></label><label>来源标识<input name="sourceKey" maxlength="80" placeholder="填写采集来源标识"><small>来源自定义规则必填，须与采集来源标识一致。每个来源请使用独立规则目录（rule_id），先新增对应目录。</small></label><label>适用年份<input name="year" type="number" min="2000" max="2100"></label><label>号码<input name="number" type="number" min="1" max="49"></label><label>属性值<input name="value" maxlength="80" required placeholder="例如：鼠、红波"></label><label>生效期号<input name="issueFrom" type="number" min="1"></label><label>失效期号<input name="issueTo" type="number" min="1"></label><label>生效日期<input name="dateFrom" type="date"></label><label>失效日期<input name="dateTo" type="date"></label><label>核验状态<select name="verificationStatus"><option value="pending_review">待核验</option><option value="verified">已核验</option><option value="disabled">停用</option></select></label><label>规则来源<input name="sourceReference" maxlength="300" required placeholder="已核验时必填"></label><label>说明<textarea name="notes" maxlength="1000"></textarea></label></div><button type="submit">保存号码属性</button></form></section><section class="panel"><h2>${editCatalog ? '修改规则库条目' : '新增规则库条目'}</h2><form class="config-form" method="post" action="/admin/article-organizer/rule-catalog">${csrfField(csrf)}${editCatalog ? `<input type="hidden" name="ruleId" value="${Number(editCatalog.id ?? 0)}">` : ''}<div class="form-grid"><label>规则键<input name="ruleKey" required maxlength="120" value="${escapeHtml(catalogValue('ruleKey'))}" placeholder="例如：source.amzc.wave"></label><label>规则类别<select name="categoryKey">${scopeOptionsFor(catalogValue('categoryKey'), true)}</select></label><label>显示名称<input name="name" required maxlength="120" value="${escapeHtml(catalogValue('name'))}"></label><label>规则类型<select name="kind"><option value="fixed"${catalogValue('kind') === 'fixed' ? ' selected' : ''}>固定规则</option><option value="annual"${catalogValue('kind') === 'annual' ? ' selected' : ''}>年度变化规则</option><option value="source_custom"${catalogValue('kind') === 'source_custom' ? ' selected' : ''}>来源自定义规则</option></select></label><label>版本<input name="version" required maxlength="40" value="${escapeHtml(catalogValue('version') || 'v1')}"></label><label>核验状态<select name="verificationStatus"><option value="pending_review"${catalogValue('verificationStatus') !== 'verified' && catalogValue('verificationStatus') !== 'disabled' ? ' selected' : ''}>待核验</option><option value="verified"${catalogValue('verificationStatus') === 'verified' ? ' selected' : ''}>已核验</option><option value="disabled"${catalogValue('verificationStatus') === 'disabled' ? ' selected' : ''}>停用</option></select></label><label>规则来源<input name="sourceReference" maxlength="300" value="${escapeHtml(catalogValue('sourceReference'))}" placeholder="必须能追溯到可靠来源"></label><label>说明<textarea name="notes" maxlength="1000">${escapeHtml(catalogValue('notes'))}</textarea></label><label><input type="checkbox" name="isEnabled" value="1"${editCatalog?.isEnabled ? ' checked' : ''}> 允许规则参与计算（仅已核验状态生效）</label></div><div class="actions"><button type="submit">${editCatalog ? '保存规则库条目' : '新增规则库条目'}</button>${editCatalog ? '<a class="secondary button-link" href="/admin/article-organizer?tab=rules">取消编辑</a>' : ''}</div></form></section><section class="panel table-wrap"><h2>规则库历史与条目</h2><table><thead><tr><th>类别</th><th>名称</th><th>类型</th><th>版本</th><th>核验</th><th>状态</th><th>来源</th><th>操作</th></tr></thead><tbody>${catalogForms || '<tr><td colspan="8">暂无规则库条目；请先应用规则库迁移。</td></tr>'}</tbody></table></section><section class="panel table-wrap"><h2>文本同义词与标题归集规则</h2><table><thead><tr><th>类别</th><th>类型</th><th>匹配</th><th>替换</th><th>玩法</th><th>核验</th><th>启用</th><th>更新时间</th><th>操作</th></tr></thead><tbody>${rules || '<tr><td colspan="9">暂无自定义文本规则。</td></tr>'}</tbody></table></section><section class="panel"><h2>${editRule ? '修改文本规则' : '新增文本规则'}</h2><form class="config-form" method="post" action="/admin/article-organizer/rules">${csrfField(csrf)}${editRule ? `<input type="hidden" name="ruleId" value="${editRuleId}">` : ''}<div class="form-grid"><label>规则类别<select name="ruleScope">${scopeOptionsFor(ruleValue('ruleScope'))}</select></label><label>规则类型<select name="ruleType"><option value="gameplay_alias"${ruleValue('ruleType') === 'gameplay_alias' ? ' selected' : ''}>玩法同义词</option><option value="title_alias"${ruleValue('ruleType') === 'title_alias' ? ' selected' : ''}>标题归集</option></select></label><label>匹配内容<input name="pattern" required maxlength="200" value="${escapeHtml(ruleValue('pattern'))}" placeholder="例如：平肖|平特肖"></label><label>替换内容<input name="replacement" required maxlength="200" value="${escapeHtml(ruleValue('replacement'))}" placeholder="统一玩法名称或标题片段"></label><label>玩法标识<input name="gameplay" maxlength="100" value="${escapeHtml(ruleValue('gameplay'))}" placeholder="可留空，待识别规则不强行归类"></label><label>核验状态<select name="verificationStatus">${verificationOptions}</select></label></div><div class="actions"><button type="submit">${editRule ? '保存修改' : '保存规则'}</button>${editRule ? '<a class="secondary button-link" href="/admin/article-organizer?tab=rules">取消编辑</a>' : ''}</div></form></section>`;
  } else if (tab === 'overview') {
    body = '<section class="panel"><h2>系列明细</h2><p class="muted">按栏目、玩法及完整度筛选整理系列。</p><a class="secondary button-link" href="/admin/article-organizer?tab=titles">查看栏目与标题</a></section>';
  } else if (tab === 'records' || tab === 'history') {
    const records = filterOrganizerRecordRows(data, tab, search);
    const historical = records.filter((row) => row.mark === 'observed');
    const hits = historical.filter((row) => row.verificationStatus === 'verified_hit').length;
    const misses = historical.filter((row) => row.verificationStatus === 'verified_miss').length;
    const gaps = records.filter((row) => row.mark === 'missing').length;
    const pending = historical.filter((row) => row.verificationStatus === 'unverified').length;
    const conflicts = records.filter((row) => row.mark === 'conflict' || row.verificationStatus === 'conflict').length;
    const supplementalCount = records.filter((row) => Boolean(row.drawCheckStatus)).length;
    const timingCounts = (['pre_draw', 'post_draw', 'unknown'] as const).map((timing) =>
      records.filter((row) => row.drawCheckStatus && (timing === 'unknown'
        ? row.drawCheckTiming !== 'pre_draw' && row.drawCheckTiming !== 'post_draw'
        : row.drawCheckTiming === timing)).length);
    const rate = hits + misses ? `${(100 * hits / (hits + misses)).toFixed(1)}%` : '待核验';
    const pageSize = data.pagination?.size ?? 50;
    const requestedPage = Number(search.get('page') ?? 1);
    const pages = Math.max(1, Math.ceil(records.length / pageSize));
    const page = data.pagination?.page ?? (Number.isSafeInteger(requestedPage) && requestedPage > 0 ? Math.min(requestedPage, pages) : 1);
    const pageLink = (target: number, label: string) => {
      const params = new URLSearchParams(search);
      params.set('tab', tab);
      params.set('page', String(target));
      return `<a class="secondary button-link" href="/admin/article-organizer?${escapeHtml(params.toString())}">${label}</a>`;
    };
    const options = (key: string, values: Array<[string, string]>) => values.map(([value, label]) =>
      `<option value="${value}"${search.get(key) === value ? ' selected' : ''}>${label}</option>`).join('');
    const input = (key: string, type = 'text', min = '') => `<input name="${key}" type="${type}"${min ? ` min="${min}"` : ''} value="${escapeHtml(search.get(key) ?? '')}">`;
    const filters = `<section class="panel"><form class="config-form" method="get" action="/admin/article-organizer"><input type="hidden" name="tab" value="${tab}"><div class="form-grid">
      <label>标题或玩法${input('q')}</label><label>来源 ID${input('sourceId', 'number', '1')}</label><label>栏目<select name="columnId"><option value="">全部栏目</option>${(data.availableColumns ?? []).map((column) => `<option value="${column.id}"${search.get('columnId') === String(column.id) ? ' selected' : ''}>${escapeHtml(column.name)}</option>`).join('')}</select></label>
      <label>系列 ID${input('seriesId', 'number', '1')}</label><label>期号${input('issueNo', 'number', '1')}</label><label>年份${input('issueYear', 'number', '2000')}</label><label>号码${input('number', 'number', '1')}</label>
      <label>记录状态<select name="mark"><option value="">全部状态</option>${options('mark', [['prediction', '当期预测'], ['observed', '历史记录'], ['missing', '缺失记录'], ['conflict', '内容冲突'], ['unverified', '待核验']])}</select></label>
      <label>缺失原因<select name="missingKind"><option value="">全部原因</option>${options('missingKind', [['not_collected', '未采集'], ['collection_failure', '采集失败或未完成'], ['source_omission', '来源漏期']])}</select></label>
      <label>核对状态<select name="verificationStatus"><option value="">全部核对状态</option>${options('verificationStatus', [['verified_hit', '核对命中'], ['verified_miss', '核对未中'], ['unverified', '待核验'], ['conflict', '内容冲突'], ['not_applicable', '不适用历史核对']])}</select></label>
      <label>补充核对时点<select name="drawTiming"><option value="">全部时点</option>${options('drawTiming', [['pre_draw', '开奖前'], ['post_draw', '事后'], ['unknown', '时点未确认']])}</select></label>
      </div><div class="actions"><button type="submit">筛选</button><a class="secondary button-link" href="/admin/article-organizer?tab=${tab}">清除筛选</a></div></form></section>`;
    const stats = `<section class="panel"><h2>${data.pagination ? '本页记录统计' : '筛选结果统计'}</h2><div class="metrics">${[['记录', records.length], ['核对命中', hits], ['核对未中', misses], ['核对命中率', rate], ['缺失', gaps], ['待核验历史', pending], ['内容冲突', conflicts], ['补充核对', supplementalCount]].map(([label, value]) => `<div class="metric"><span>${label}</span><b>${value}</b></div>`).join('')}</div>
      <p class="muted">补充比对时点　开奖前 ${timingCounts[0]} 条，事后 ${timingCounts[1]} 条，未确认 ${timingCounts[2]} 条。</p>
      <p class="muted">命中率按原记录中已保存的核对命中和未中计算。原记录的采集时点未单独提供；缺失、待核验、当期预测及补充比对不计入此比率。</p></section>`;
    const rows = (data.pagination ? records : records.slice((page - 1) * pageSize, page * pageSize)).map((row) => {
      const evidence = Array.isArray(row.evidence) ? row.evidence.filter((item): item is Record<string, unknown> => !!item && typeof item === 'object') : [];
      const seen = new Set<string>();
      const snapshots = [...evidence].sort((a, b) => {
        const available = (item: Record<string, unknown>) => Number(item.articleId) > 0 && Number(item.rawArticleDeleted ?? 0) !== 1 ? 1 : 0;
        return available(b) - available(a);
      }).flatMap((item) => {
        const articleId = Number(item.articleId ?? 0);
        const hash = String(item.evidenceHash ?? '');
        const fragment = String(item.bodyFragment ?? '');
        const key = hash ? `hash:${hash}` : `${articleId}|${fragment}`;
        if (seen.has(key)) return [];
        seen.add(key);
        const deleted = Number(item.rawArticleDeleted ?? 0) === 1;
        const original = Number.isSafeInteger(articleId) && articleId > 0 && !deleted
          ? `<a href="/admin/articles/${articleId}">查看原文 #${articleId}</a>` : '';
        const detail = fragment ? `<details><summary>历史证据快照${deleted ? '（原文已删除）' : ''}</summary><pre class="organizer-evidence-snapshot">${escapeHtml(fragment)}</pre></details>` : '';
        return [`<div class="organizer-evidence-item">${original}${detail}</div>`];
      }).join('');
      const snapshot = data.pagination
        ? `<br><a href="/admin/article-organizer?tab=evidence&amp;recordId=${Number(row.id)}">查看历史证据</a>`
        : evidence.length ? snapshots : row.snapshotBodyFragment ? `<details><summary>历史证据快照${Number(row.snapshotRawArticleDeleted ?? 0) === 1 ? '（原文已删除）' : ''}</summary><pre class="organizer-evidence-snapshot">${escapeHtml(String(row.snapshotBodyFragment))}</pre></details>` : '';
      const sourceFlag = row.drawCheckSourceUnverified === 1 || row.drawCheckSourceUnverified === '1' ? '开奖来源未核验'
        : row.drawCheckSourceUnverified === 0 || row.drawCheckSourceUnverified === '0' ? '来源标记已核验' : '开奖来源核验状态未确认';
      const evidenceLabel = drawEvidenceLabel(row.drawEvidenceSourceVerified, row.drawEvidenceStatus);
      const conflict = row.drawEvidenceStatus === 'conflict';
      const supplemental = row.drawCheckStatus ? `<br><small>补充比对 · ${row.drawCheckTiming === 'pre_draw' ? '开奖前记录' : row.drawCheckTiming === 'post_draw' ? '事后核对' : '采集时点未确认'} · ${sourceFlag} · ${evidenceLabel} · ${conflict ? '冲突，暂不展示比对结果' : escapeHtml(organizerStatus(row.drawCheckStatus))}${conflict || row.drawCheckHitCount == null ? '' : `（${Number(row.drawCheckHitCount)} / ${Number(row.drawCheckExpectedHitCount)}）`}（不计历史命中率）</small>` : '';
      const hitCount = row.verifiedHitCount == null ? '—' : escapeHtml(row.verifiedHitCount);
      return `<tr><td>${escapeHtml(row.sourceName)}</td><td>${escapeHtml(row.columnName)}</td><td>${escapeHtml(row.title)}</td><td>${escapeHtml(row.gameplay)} / ${escapeHtml(row.subPlay)} / ${escapeHtml(row.direction ?? '待核')}</td><td>${row.issueKey ? escapeHtml(row.issueKey) : escapeHtml(row.issueNo ?? '—')}</td><td>${escapeHtml(organizerStatus(row.mark))}${row.missingKind ? ` / ${escapeHtml(organizerStatus(row.missingKind))}` : ''}</td><td>${escapeHtml(row.pickText ?? '—')}${snapshot}</td><td>${escapeHtml(organizerStatus(row.verificationStatus))}${supplemental}</td><td>${hitCount}</td></tr>`;
    }).join('');
    const detailNotice = search.get('number') ? `<p class="notice success">正在查看${search.get('issueNo') ? `第${escapeHtml(search.get('issueNo'))}期` : ''}号码 ${escapeHtml(String(search.get('number')).padStart(2, '0'))} 的文章证据。</p>` : '';
    body = `${filters}${stats}<section class="panel table-wrap"><h2>${tab === 'history' ? '历史开奖核对' : '最近十期记录'}</h2><p class="muted">来源文章自称命中不覆盖开奖核对。事后或来源未核验的比对单独展示。公开网页交叉核对不代表官方认证。</p>${detailNotice}<table><thead><tr><th>来源</th><th>栏目</th><th>标题归集</th><th>玩法</th><th>期号</th><th>记录状态</th><th>预测内容</th><th>核对</th><th>命中数</th></tr></thead><tbody>${rows || '<tr><td colspan="9">暂无符合条件的整理记录。</td></tr>'}</tbody></table>${organizerPagination(data, search, tab)}</section>`;
  } else if (tab === 'evidence') {
    const rows = (data.evidence ?? []).map(row => {
      const params = new URLSearchParams(search);
      params.set('tab', 'evidence'); params.set('snapshotId', String(row.id)); params.delete('page');
      return `<tr><td>${escapeHtml(row.title)}</td><td>${escapeHtml(row.gameplay)} / ${escapeHtml(row.subPlay)}</td>
        <td>${escapeHtml(row.issueKey)}</td><td>${escapeHtml(row.rawTitle)}</td>
        <td>${Number(row.rawArticleDeleted) === 1 ? '原文已删除' : Number(row.articleId) > 0
          ? `<a href="/admin/articles/${Number(row.articleId)}">查看原文 #${Number(row.articleId)}</a>` : '原文关联未确认'}</td>
        <td><a href="/admin/article-organizer?${escapeHtml(params.toString())}">查看快照</a>
        ${row.bodyFragment == null ? '' : `<pre class="organizer-evidence-snapshot">${escapeHtml(row.bodyFragment)}</pre>`}</td></tr>`;
    }).join('');
    body = `<section class="panel table-wrap"><h2>文章证据</h2><table><thead><tr><th>系列</th><th>玩法</th><th>期号</th><th>原文标题</th><th>状态</th><th>快照</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="6">暂无符合条件的证据。</td></tr>'}</tbody></table>
      ${organizerPagination(data, search, 'evidence')}</section>`;
  } else if (tab === 'frequency') {
    body = data.numberFrequencyV2
      ? numberFrequencyV2Content(data, search, csrf)
      : legacyFrequencyFixtureCompatibility(data, search);
  } else {
    const query = data.query?.q ?? '';
    const selectionHeader = tab === 'titles' ? '<th>选择</th>' : '';
    const selectionRows = tab === 'titles' ? (row: Record<string, unknown>) => `<td><input type="checkbox" name="seriesId" value="${Number(row.id ?? 0)}" form="organizer-delete-form" aria-label="选择整理系列"></td>` : () => '';
    const currentBySeries = new Map(data.currentPredictions.map((row) => [Number(row.seriesId), row]));
    const rows = data.series.map((row) => {
      const current = currentBySeries.get(Number(row.id));
      const currentNumbers = organizerNumbers(current?.numbersJson).map((number) => number.toString().padStart(2, '0')).join('、');
      const currentContent = [current?.pickText ? String(current.pickText) : '', currentNumbers ? `号码：${currentNumbers}` : ''].filter(Boolean).join('；') || '—';
      const seriesLink = `<a href="/admin/article-organizer?tab=records&seriesId=${Number(row.id ?? 0)}">${escapeHtml(row.title)}</a>`;
      const hitRate = row.hitRate === null || row.hitRate === undefined || row.hitRate === ''
        ? '待核验'
        : Number.isFinite(Number(row.hitRate)) ? `${Number(row.hitRate).toFixed(1)}%` : '待核验';
      const category = row.ruleCategory ?? organizerRuleCategory(String(row.gameplay ?? ''));
      return `<tr>${selectionRows(row)}<td>${escapeHtml(row.sourceName)}</td><td>${escapeHtml(row.columnName)}</td><td>${seriesLink}</td><td>${escapeHtml(category || '—')}</td><td>${escapeHtml(row.gameplay ?? '—')}</td><td>${escapeHtml(row.subPlay || '—')}</td><td>${escapeHtml(currentContent)}</td><td>${escapeHtml(row.direction)}</td><td>${escapeHtml(row.windowSpan ?? 0)}</td><td>${escapeHtml(row.realCount ?? 0)}</td><td>${escapeHtml(row.historyGapCount ?? row.gapCount ?? 0)}</td><td>${escapeHtml(row.hitCount ?? 0)}</td><td>${escapeHtml(row.missCount ?? 0)}</td><td>${hitRate}</td><td>${Number(row.isReady ?? 0) ? '可统计' : escapeHtml(organizerStatus(row.recognitionStatus))} · <a href="/admin/article-organizer?tab=history&amp;seriesId=${Number(row.id ?? 0)}">历史核对</a></td><td>${escapeHtml(row.reason ?? '—')}</td></tr>`;
    }).join('');
    const deletePanel = tab === 'titles' ? `<form id="organizer-delete-form" class="inline-form" method="post" action="/admin/article-organizer/delete" onsubmit="return confirm('确认删除所选整理系列？原始文章不会删除。')">${csrfField(csrf)}<button class="danger" type="submit">物理删除选中系列</button></form>` : '';
    const selectedColumn = data.query?.columnId ?? '';
    const columnOptions = (data.availableColumns ?? []).map((column) => `<option value="${column.id}"${String(column.id) === selectedColumn ? ' selected' : ''}>${escapeHtml(column.name)}</option>`).join('');
    const selectedCategory = search.get('ruleCategory') ?? '';
    const categoryOptions = [...RULE_LIBRARY_CATEGORIES.map(category => ({ key: category.key, label: category.label })),
      { key: '待识别', label: '待识别' }].map(category =>
      `<option value="${escapeHtml(category.key)}"${category.key === selectedCategory ? ' selected' : ''}>${escapeHtml(category.label)}</option>`).join('');
    const categorySelect = `<label>规则类别<select name="ruleCategory"><option value="">全部类别</option>${categoryOptions}</select></label>`;
    const qv = (key: keyof NonNullable<OrganizerData['query']>): string => String(data.query?.[key] ?? '');
    const recognitionStatus = qv('recognitionStatus');
    const recognitionOptions = [['', '全部识别状态'], ['recognized', '已识别'], ['pending_rule', '待规则核验'], ['unknown', '真正待识别'], ['pending', '全部待核验'], ['conflict', '内容冲突']];
    const recognitionSelect = `<label>识别状态<select name="recognitionStatus">${recognitionOptions.map(([value, label]) => `<option value="${value}"${recognitionStatus === value ? ' selected' : ''}>${label}</option>`).join('')}</select></label>`;
    body = `<section class="panel"><form class="config-form" method="get" action="/admin/article-organizer"><input type="hidden" name="tab" value="${tab === 'titles' ? 'titles' : 'overview'}"><div class="form-grid"><label>标题或玩法搜索<input name="q" value="${escapeHtml(query)}" placeholder="例如：平特、平码"></label><label>来源 ID<input name="sourceId" type="number" min="1" value="${escapeHtml(qv('sourceId'))}"></label><label>栏目<select name="columnId"><option value="">全部栏目</option>${columnOptions}</select></label>${categorySelect}${recognitionSelect}<label>完整度<select name="completeness"><option value="">全部</option><option value="complete"${qv('completeness') === 'complete' ? ' selected' : ''}>实际完整十期</option><option value="window"${qv('completeness') === 'window' ? ' selected' : ''}>窗口覆盖十期</option><option value="incomplete"${qv('completeness') === 'incomplete' ? ' selected' : ''}>不足十期</option><option value="gaps"${qv('completeness') === 'gaps' ? ' selected' : ''}>含漏期</option></select></label><label>命中次数<input name="hits" type="number" min="0" value="${escapeHtml(qv('hits'))}"></label><label>未中次数<input name="misses" type="number" min="0" value="${escapeHtml(qv('misses'))}"></label><label>漏期数量<input name="gaps" type="number" min="0" value="${escapeHtml(qv('gaps'))}"></label><label>命中率下限<input name="hitRateMin" type="number" min="0" max="100" step="0.1" value="${escapeHtml(qv('hitRateMin'))}"></label><label>命中率上限<input name="hitRateMax" type="number" min="0" max="100" step="0.1" value="${escapeHtml(qv('hitRateMax'))}"></label><label>当前期号<input name="currentIssue" type="number" min="1" value="${escapeHtml(qv('currentIssue'))}" placeholder="有当期预测"></label></div><div class="actions"><button type="submit">筛选</button><a class="secondary button-link" href="/admin/article-organizer?tab=${tab === 'titles' ? 'titles' : 'overview'}">清除筛选</a></div></form></section><section class="panel table-wrap"><div class="actions"><h2>${tab === 'titles' ? '栏目与标题归集' : '玩法总览'}</h2>${deletePanel}</div><table><thead><tr>${selectionHeader}<th>来源</th><th>栏目</th><th>标题归集</th><th>规则类别</th><th>原玩法</th><th>细分标签</th><th>当期内容 / 号码归集</th><th>方向</th><th>窗口覆盖</th><th>真实记录</th><th>缺失</th><th>命中</th><th>未中</th><th>命中率</th><th>状态</th><th>说明</th></tr></thead><tbody>${rows || `<tr><td colspan="${tab === 'titles' ? 17 : 16}">暂无整理结果，请先执行“立即整理”。</td></tr>`}</tbody></table></section>`;
  }
  const yearControl = data.ruleYearControl;
  const historicalFiveElements = tab === 'rules'
    ? `<details><summary>五行高级配置</summary>${historicalFiveElementsSection(data.query?.ruleYear || String(data.fiveElementsYear ?? yearControl?.currentYear ?? ''), csrf, fiveValues, search)}</details>` : '';
  const fiveActivation = tab === 'rules' ? fiveElementsActivationSection(data, csrf, fiveValues) : '';
  const impactSection = tab === 'rules' ? organizerRuleImpactSection(csrf, impactGate) : '';
  const yearOptions = (yearControl?.candidates ?? []).map((year) => `<option value="${year}"${year === yearControl?.currentYear ? ' selected' : ''}>${year}年</option>`).join('');
  const historyRows = (yearControl?.history ?? []).map((entry) => `<tr><td>${entry.year}年</td><td>${entry.effectiveIssueYear ? entry.effectiveIssueYear + '-' : '年度未记录，'}第${entry.effectiveIssue}期</td><td>${escapeHtml(entry.changeReason)}</td><td>${escapeHtml(entry.changedBy)}</td><td>${escapeHtml(adminDate(entry.changedAt))}</td><td><form class="inline-form" method="post" action="/admin/article-organizer/rule-year" onsubmit="return confirm('确认恢复这个年度规则配置？旧版本不会修改。')">${csrfField(csrf)}<input type="hidden" name="action" value="restore"><input type="hidden" name="historyId" value="${entry.id}"><label>新生效开奖年度<input name="effectiveIssueYear" type="number" min="2000" max="2100" required></label><label>新生效期号<input name="effectiveIssue" type="number" min="1" max="9999" required></label><button class="secondary" type="submit">恢复配置</button></form></td></tr>`).join('');
  const manualYearSection = tab === 'rules' ? `<section class="panel"><h2>手动年度规则切换</h2><p class="muted">当前生效年度配置（按指定期号适用）：<strong>${yearControl?.currentYear ?? '未确认'}年</strong>${yearControl?.effectiveIssue ? `，${yearControl.effectiveIssueYear ? '开奖年度 ' + yearControl.effectiveIssueYear : '生效开奖年度未记录'}，指定从第${yearControl.effectiveIssue}期生效` : '，尚未执行手动切换'}。不会按公历或农历自动切换，且不会改写旧期历史记录。</p><form class="config-form" method="post" action="/admin/article-organizer/rule-year" onsubmit="return confirm('确认切换年度规则？旧期历史记录不会修改。')">${csrfField(csrf)}<div class="form-grid"><label>候选年度<select name="year" required>${yearOptions || '<option value="">暂无完整已核验年度</option>'}</select></label><label>指定生效开奖年度<input name="effectiveIssueYear" type="number" min="2000" max="2100" required value="${yearControl?.effectiveIssueYear ?? ''}"><small>这是开奖日历年度，不是候选规则年度。</small></label><label>指定生效期号<input name="effectiveIssue" type="number" min="1" max="9999" required value="${yearControl?.effectiveIssue ?? ''}"></label></div><div class="actions"><button type="submit"${yearOptions ? '' : ' disabled'}>确认手动切换</button><span class="muted">候选年度必须有完整且已核验的生肖映射，未配置的2027年度不会被创建。波色等缺少核验的属性保持待核验。</span></div></form><h3>切换版本记录</h3><div class="table-wrap"><table><thead><tr><th>年度</th><th>生效期号</th><th>操作</th><th>操作人</th><th>时间</th><th>操作</th></tr></thead><tbody>${historyRows || '<tr><td colspan="6">暂无手动切换记录。</td></tr>'}</tbody></table></div></section>` : '';
  const statisticsNote = tab === 'overview' || tab === 'titles'
    ? '<p class="muted">命中与未中仅统计已核对的历史记录，命中率以两者之和为分母。缺失和补充比对单独展示。</p>' : '';
  const annualSafetyNote = tab === 'rules' ? '<p class="muted">不改写旧期记录；年度规则切换只影响后续读取。</p>' : '';
  const closurePanel = tab === 'settings' ? `<section class="panel" id="organizer-closure-panel" data-csrf="${escapeHtml(csrf)}">
    <h2>定向合并重复系列</h2><p class="muted">输入已核对的系列编号对。先进行只读核验证据，再生成合并预览；执行时再次校验，冲突组保持人工待审。合并操作保留备份，数据变化后禁止直接回滚。</p>
    <label>每行填写目标编号、重复编号<textarea id="organizer-closure-pairs" rows="5" placeholder="目标编号,重复编号"></textarea></label>
    <div class="actions"><button type="button" id="organizer-closure-review">只读核验证据</button><button type="button" id="organizer-closure-plan">生成合并预览</button><button type="button" id="organizer-closure-execute" disabled>执行已通过预览的合并</button></div>
    <pre id="organizer-closure-result" role="status" style="white-space:pre-wrap;overflow-wrap:anywhere"></pre>
    <label>回滚操作编号<input id="organizer-closure-rollback-id" autocomplete="off"></label><button type="button" class="secondary" id="organizer-closure-rollback">回滚该次合并</button>
  </section>` : '';
  const ruleSourceSection = tab === 'rules' ? `<section class="panel"><h2>号码属性适用范围</h2><form class="actions" method="get" action="/admin/article-organizer"><input type="hidden" name="tab" value="rules"><input type="hidden" name="ruleYear" value="${escapeHtml(data.query?.ruleYear || String(yearControl?.currentYear ?? ''))}"><label>来源<select name="ruleSource"><option value="">通用规则</option>${(data.ruleSources ?? []).map(source => `<option value="${escapeHtml(source.key)}"${data.query?.ruleSource === source.key ? ' selected' : ''}>${escapeHtml(source.name)}</option>`).join('')}</select></label><button type="submit">查看来源规则</button></form><p class="muted">最近保存的规则年度配置 ${yearControl?.currentYear ?? '未确认'}，按指定开奖期号适用。悬停属性可查看规则版本、来源和未核验原因。来源自定义规则仅在匹配来源时使用。</p></section>` : '';
  const playPolicySection = tab === 'rules' ? `<section class="panel table-wrap"><h2>玩法识别与开奖核对定义</h2>
    <p class="muted">核对范围须有明确来源证据。平特肖、平特尾及生肖号码组合在来源定义确认前保持待核验。</p>
    <table><thead><tr><th>玩法</th><th>标准玩法</th><th>方向</th><th>属性</th><th>范围规则</th><th>核对条件</th></tr></thead>
    <tbody>${ORGANIZER_PLAY_DEFINITIONS.map(rule => `<tr><td>${escapeHtml(rule.name)}</td><td>${escapeHtml(rule.canonical)}</td>
      <td>${escapeHtml(rule.direction)}</td><td>${escapeHtml(rule.attribute)}</td><td>${escapeHtml(
        rule.scopePolicy === 'source_required' ? '来源待核验' : rule.scopePolicy === 'combination' ? '按组合条件' : '需明确范围')}</td>
      <td>${escapeHtml(rule.condition)}</td></tr>`).join('')}</tbody></table></section>` : '';
  const cacheNotice = data.readCache?.stale ? `<p class="notice" role="status">数据库繁忙，显示上次成功读取的缓存（${escapeHtml(adminDate(data.readCache.updatedAt))}）。请稍后刷新。</p>` : '';
  const pageControls = tab === 'titles' ? organizerPagination(data, search, tab) : '';
  const legacyReviewAction = tab === 'rules' ? `<section class="panel"><h2>其他玩法存量核查</h2><p class="muted">仅修正有一致原文证据的旧分类，保留系列、历史记录及证据；未核验号码转换的资料不参与号码统计。</p><form class="inline-form" method="post" action="/admin/article-organizer/legacy-rule-review" onsubmit="return confirm('确认核查并修正本批符合条件的旧分类？')">${csrfField(csrf)}<input type="hidden" name="afterSeriesId" value="${Math.max(0, Number(search.get('nextCursor') ?? 0) || 0)}"><button class="secondary" type="submit">${search.has('nextCursor') ? '继续核查下一批' : '核查并修正其他玩法'}</button></form></section>` : '';
  const impactFailed = search.get('impactRun') === 'failed';
  return `<div class="organizer-content">${notice ? `<p class="notice${impactFailed ? '' : ' success'}" role="${impactFailed ? 'alert' : 'status'}">${escapeHtml(notice)}</p>` : ''}<div class="article-center-nav organizer-tabs">${tabs}</div>${cacheNotice}${tab === 'overview' ? summary : ''}${actions}${statisticsNote}${annualSafetyNote}${manualYearSection}${ruleSourceSection}${legacyReviewAction}${impactSection}${body}${historicalFiveElements}${fiveActivation}${pageControls}${playPolicySection}${closurePanel}</div><script src="/admin/app.js" defer></script>`;
}

export type SafeGitHubPreflight = {
  ok: boolean;
  stage: GitHubDiagnosticStage | null;
  httpStatus: number | null;
  code: GitHubDiagnosticCode | null;
  repository: 'passed' | 'failed' | 'unknown';
  workflow: 'passed' | 'failed' | 'unknown';
};

export function settingsContent(session: AdminSession, csrf = '', preflight?: SafeGitHubPreflight): string {
  const expiry = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', dateStyle: 'medium', timeStyle: 'short',
  }).format(new Date(session.expiresAt * 1_000));
  const checkLabel = (value: SafeGitHubPreflight['repository']) => value === 'passed' ? '通过' : value === 'failed' ? '未通过' : '未确认';
  const result = preflight ? `<div role="status"><p>${preflight.ok ? '预检通过' : '预检未通过'}</p><dl>
    <dt>阶段</dt><dd>${escapeHtml(preflight.stage ?? '未确认')}</dd>
    <dt>HTTP 状态</dt><dd>${escapeHtml(preflight.httpStatus ?? '未提供')}</dd>
    <dt>诊断代码</dt><dd>${escapeHtml(preflight.code ?? '未提供')}</dd>
    <dt>仓库检查</dt><dd>${checkLabel(preflight.repository)}</dd>
    <dt>工作流检查</dt><dd>${checkLabel(preflight.workflow)}</dd></dl></div>` : '';
  return `<section class="panel"><dl><dt>当前管理员</dt><dd>${escapeHtml(session.username)}</dd>
    <dt>会话到期（北京时间）</dt><dd>${escapeHtml(expiry)}</dd></dl></section>
    <section class="panel"><h2>GitHub 认证预检</h2><p class="muted">检查 GitHub App 认证、仓库和工作流访问。预检会申请短期安装令牌，不会触发工作流。</p>
    <form class="inline-form" method="post" action="/admin/settings/github-preflight">${csrfField(csrf)}<button type="submit">执行 GitHub 认证预检</button></form>${result}</section>`;
}

export function drawRecheckPanel(csrf: string, search: URLSearchParams, rows: Array<Record<string, unknown>>): string {
  const scope = search.get('drawRecheckScope') ?? '';
  const older = search.get('drawRecheckOlder') ?? '';
  const validScope = /^(?:20\d{2}|2100):[1-9]\d{0,3}(?:,(?:20\d{2}|2100):[1-9]\d{0,3}){0,9}$/u.test(scope);
  const validOlder = /^(?:20\d{2}|2100):[1-9]\d{0,3}$/u.test(older);
  const count = (key: string) => {
    const raw = search.get(key);
    return raw !== null && /^\d+$/u.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw).toLocaleString('zh-CN') : '未确认';
  };
  const form = (mode: string, label: string, field?: 'scope' | 'before', value = '') =>
    `<form method="post" action="/admin/issues/recheck">${csrfField(csrf)}<input type="hidden" name="mode" value="${mode}">${field ? `<input type="hidden" name="${field}" value="${escapeHtml(value)}">` : ''}<button class="secondary" type="submit">${label}</button></form>`;
  const hasResult = search.has('drawRecheck');
  const failed = search.get('drawRecheckFailed');
  const pending = search.get('drawRecheckPending');
  const error = search.has('drawRecheckError');
  const failedCount = failed !== null && /^\d+$/u.test(failed) ? Number(failed) : null;
  const failedIssues = search.get('drawRecheckFailedIssues');
  const cursor = search.get('drawRecheckCursor');
  const hasFailure = error || failedCount !== null && failedCount > 0 || failedIssues !== null && /^\d+$/u.test(failedIssues) && Number(failedIssues) > 0;
  const state = hasFailure ? '核对失败，续跑已停止'
    : pending === 'true' ? '本批尚未完成，等待继续'
    : pending === 'false' && failedCount === 0 ? '本批已完成' : '进度未确认';
  const progress = hasResult || error ? `<div class="notice" role="status"><p>${state}</p>
    ${hasResult ? `<p>本次处理 ${count('drawRecheckProcessed')} 条记录，范围内剩余 ${count('drawRecheckRemaining')} 期，失败 ${count('drawRecheckFailed')} 条（${count('drawRecheckFailedIssues')} 期）。</p>` : ''}
    ${validScope ? `<p class="muted">本批期号：${escapeHtml(scope)}</p>` : ''}
    ${cursor && cursor.length <= 80 ? `<p class="muted">服务端续跑位置：${escapeHtml(cursor)}</p>` : ''}
    ${error ? `<p>原因：${escapeHtml(search.get('drawRecheckError'))}</p>` : ''}</div>` : '';
  const continuation = validScope && hasFailure
    ? form('retry', '手动重试本批', 'scope', scope)
    : validScope && pending === 'true' && failedCount === 0 ? form('continue', '继续核对本批', 'scope', scope)
    : pending === 'false' && failedCount === 0 && validOlder ? form('next', '核对更早一期组', 'before', older) : '';
  return `<section class="panel"><h2>开奖同步与核对</h2><p class="muted">同步会访问开奖源。已保存开奖核对按期分组，使用本地记录；每次请求处理有界批次，失败后停止。</p>
    ${progress}<div class="actions"><form method="post" action="/admin/issues/sync">${csrfField(csrf)}<button type="submit">同步最近开奖并核对历史</button></form>
    ${form('start', '从最新一期开始核对')}${continuation}<a href="/admin/issues/diagnostics">检查开奖源连接</a></div>
    <p class="muted">继续本批会使用服务端保存的进度。手动重试失败范围时仍受服务端退避限制。年份未确认的开奖不会自动归入任何年份。</p></section>` + drawRecheckPagePanel(rows, csrf) + '<script src="/admin/app.js" defer></script>';
}

function drawRecheckPagePanel(rows: Array<Record<string, unknown>>, csrf: string): string {
  const options = rows.filter(row => Number.isSafeInteger(Number(row.issueYear)) && Number(row.issueYear) >= 2000
    && Number(row.issueYear) <= 2100 && Number.isSafeInteger(Number(row.issueNumber)) && Number(row.issueNumber) >= 1 && Number(row.issueNumber) <= 9999)
    .map(row => `<option value="${Number(row.issueYear)}:${Number(row.issueNumber)}">${Number(row.issueYear)} 年第 ${Number(row.issueNumber)} 期</option>`).join('');
  return `<section class="panel" id="draw-recheck-panel" data-csrf="${escapeHtml(csrf)}"><h2>历史核对续跑</h2>
    <p class="muted">每次请求最多处理 10 条候选记录。游标仅表示本轮扫描位置，数据变化后可从头重新核对。核对使用已保存开奖。</p>
      <label>开奖期号<select id="draw-recheck-issue">${options ? '<option value="all">最近十期全部</option>' + options : '<option value="">暂无可核对开奖</option>'}</select></label>
    <div class="actions"><button type="button" id="draw-recheck-start"${options ? '' : ' disabled'}>开始或继续核对</button>
      <button type="button" class="secondary" id="draw-recheck-reset">从头核对</button><button type="button" class="secondary" id="draw-recheck-stop" disabled>本页后暂停</button></div>
    <p id="draw-recheck-progress" role="status" aria-live="polite">选择期号后开始核对。</p>
    <div class="actions"><button type="button" class="secondary" id="draw-resume-pending">继续已有核对任务</button></div>
    <p id="draw-resume-status" role="status" aria-live="polite">按保存的游标分批继续，达到安全预算后暂停。</p>
    <div class="actions"><button type="button" class="secondary" id="draw-multiline-retry">处理多行证据待核对队列</button></div>
    <p id="draw-multiline-status" role="status" aria-live="polite">只处理已标记的多行证据，每批20条，最多十六批。</p></section>`;
}

export function issuesContent(rows: Array<Record<string, unknown>>, csrf: string, notice = ''): string {
  type DrawAttributeTrace = NumberAttributeSnapshot['provenance'][number]['attributes'][string];

  const safeYear = (value: unknown): number | undefined => {
    const year = Number(value);
    return Number.isSafeInteger(year) && year >= 2000 && year <= 2100 ? year : undefined;
  };
  const attributeRows = (value: unknown): NumberAttributeRow[] => Array.isArray(value) ? value as NumberAttributeRow[] : [];
  const attributeTrace = (value: unknown, number: number, category: string): DrawAttributeTrace | undefined => {
    if (!Array.isArray(value)) return undefined;
    const row = value.find((item) => item && typeof item === 'object' && Number((item as Record<string, unknown>).number) === number) as
      { attributes?: Record<string, DrawAttributeTrace> } | undefined;
    return row?.attributes?.[category];
  };
  const attributeValue = (row: NumberAttributeRow | undefined, category: string, trace: DrawAttributeTrace | undefined): { value: string; trusted: boolean } => {
    const raw = row?.values?.[category];
    const status = row?.statuses?.[category];
    if (trace?.reason && /冲突/u.test(trace.reason)) return { value: '待核验（属性冲突）', trusted: false };
    if (status === 'verified' && typeof raw === 'string' && raw.trim() && raw !== '待核验') return { value: raw, trusted: true };
    return { value: '待核验', trusted: false };
  };
  const waveClass = (value: string): string => value.startsWith('红') ? 'wave-red' : value.startsWith('蓝') ? 'wave-blue' : value.startsWith('绿') ? 'wave-green' : 'wave-unknown';
  const drawRuleState = (row: Record<string, unknown>) => {
    const issueYear = safeYear(row.issueYear);
    const ruleYear = safeYear(row.ruleYear);
    const rowsForRule = attributeRows(row.numberAttributes);
    const hasCoreAttributes = rowsForRule.length === 49 && rowsForRule.every((item) =>
      item.statuses?.['生肖'] === 'verified' && item.statuses?.['波色'] === 'verified');
    const explicitBinding = row.ruleYearBinding === 'recorded' || row.ruleYearBinding === 'manual' || row.ruleYearBinding === 'reference';
    const matchingIdentity = issueYear !== undefined && ruleYear !== undefined && (issueYear === ruleYear || explicitBinding);
    const usable = matchingIdentity && rowsForRule.length === 49;
    const bindingLabel = row.ruleYearBinding === 'recorded' ? '已记录规则绑定' : '按有效期规则只读展示（未改写记录）';
    const note = issueYear === undefined ? '开奖年度未确认，号码属性待核验。'
      : ruleYear === undefined ? '当前手动规则年度未确认，号码属性待核验。'
      : issueYear !== ruleYear && !explicitBinding ? `开奖年度 ${issueYear} 与当前手动规则年度 ${ruleYear} 不一致，号码属性待核验。`
      : row.ruleYearBinding === 'unknown' ? '适用规则版本未核验，号码属性待核验。'
      : !hasCoreAttributes ? `规则库年度 ${ruleYear} 尚未提供完整生肖/波色属性，缺失属性待核验。`
      : explicitBinding ? `开奖年度 ${issueYear}；适用规则年度 ${ruleYear}（${bindingLabel}）。` : '';
    return { issueYear, ruleYear, rowsForRule, usable, note };
  };
  const renderNumber = (number: number, position: number, total: number, state: ReturnType<typeof drawRuleState>, row: Record<string, unknown>): string => {
    const attribute = state.usable ? state.rowsForRule.find((item) => Number(item.number) === number) : undefined;
    const wave = attributeValue(attribute, '波色', attributeTrace(row.numberAttributeProvenance, number, '波色'));
    const zodiac = attributeValue(attribute, '生肖', attributeTrace(row.numberAttributeProvenance, number, '生肖'));
    const displayNumber = Number.isSafeInteger(number) && number >= 1 && number <= 49 ? String(number).padStart(2, '0') : String(number);
    const detailRows = NUMBER_ATTRIBUTE_COLUMNS.map((category) => {
      const value = attributeValue(attribute, category, attributeTrace(row.numberAttributeProvenance, number, category));
      return `<dt>${escapeHtml(category)}</dt><dd${value.trusted ? '' : ' class="pending-attribute"'}>${escapeHtml(value.value)}</dd>`;
    }).join('');
    const role = total === 7 && position === 6 ? '特码' : total === 7 ? `平码${position + 1}` : `第${position + 1}位`;
    return `<details class="draw-number-ball" data-number="${escapeHtml(displayNumber)}"><summary title="点击查看 ${escapeHtml(displayNumber)} 号已配置属性"><span class="number-ball ${wave.trusted ? waveClass(wave.value) : 'wave-unknown'}">${escapeHtml(displayNumber)}</span><span class="number-ball-caption">${escapeHtml(wave.value)} · ${escapeHtml(zodiac.value)}</span></summary><div class="draw-number-detail"><strong>${escapeHtml(role)} ${escapeHtml(displayNumber)} 号</strong><dl class="draw-attribute-list">${detailRows}</dl></div></details>`;
  };
  const renderNumbers = (row: Record<string, unknown>, state: ReturnType<typeof drawRuleState>): string => {
    const parsed = parseDrawNumbersJson(row.numbersJson);
    if (!parsed.orderedNumbers.length) return `<span class="draw-number-unavailable">待核验（${escapeHtml(parsed.reason)}）</span>`;
    const balls = parsed.orderedNumbers.map((number, index) => renderNumber(number, index, parsed.orderedNumbers.length, state, row));
    const sequence = parsed.positioned && parsed.orderedNumbers.length === 7
      ? `<div class="draw-number-sequence" aria-label="前六位平码加第七位特码"><span class="draw-number-label">平码</span><span class="draw-number-front">${balls.slice(0, 6).join('')}</span><span class="draw-number-plus" aria-hidden="true">+</span><span class="draw-number-label draw-number-label-special">特码</span><span class="draw-number-special">${balls[6]}</span></div>`
      : `<div class="draw-number-sequence" aria-label="开奖原始顺序">${balls.join('')}</div><small class="draw-number-warning">${escapeHtml(parsed.reason)}；未确认平码/特码位置。</small>`;
    return `${sequence}${state.note ? `<small class="draw-attribute-note">${escapeHtml(state.note)}</small>` : ''}`;
  };
  const tableRows = rows.map((row) => {
    const state = drawRuleState(row);
    const sourceStatus = row.sourceVerified == null ? '来源未提供核验标记'
      : row.sourceVerified === 1 || row.sourceVerified === '1' ? '来源标记已核验（官方身份未单独确认）'
      : row.sourceVerified === 0 || row.sourceVerified === '0' ? '来源标记未核验' : '来源核验标记未确认';
      let evidence = '';
      try {
        const parsed = JSON.parse(String(row.publicEvidenceJson ?? '[]')) as unknown;
        if (Array.isArray(parsed)) evidence = parsed.flatMap((item: unknown) => {
          if (!item || typeof item !== 'object') return [];
          const entry = item as Record<string, unknown>;
          try {
            const url = new URL(String(entry.url ?? ''));
            if (url.protocol !== 'https:' || url.username || url.password) return [];
            return [`<li><a href="${escapeHtml(url.href)}" rel="noreferrer noopener" target="_blank">${escapeHtml(url.hostname)}</a> · ${escapeHtml(entry.reviewedAt ?? '时间未记录')}</li>`];
          } catch { return []; }
        }).join('');
      } catch { /* Unreadable evidence is never presented as corroboration. */ }
      const publicLabel = row.publicEvidenceStatus === 'corroborated' ? '公开网页交叉核对一致'
        : row.publicEvidenceStatus === 'conflict' ? '公开网页交叉核对冲突' : '公开网页交叉核对未确认';
      const publicStatus = Number(row.publicEvidenceAvailable ?? 0) !== 1 ? '交叉核对记录未提供'
        : `${publicLabel}${row.publicEvidenceStatus === 'corroborated' ? '（非官方认证）' : ''}${row.publicEvidenceStatus === 'conflict' ? '；来源数据冲突，保留待核验提示' : ''}${evidence ? `<ul>${evidence}</ul>` : ''}`;
      return `<tr><td>${escapeHtml(row.issueNo ?? '—')}</td><td>${escapeHtml(row.drawDate ?? '—')}${row.drawTime ? `<br><small>${escapeHtml(adminDate(String(row.drawTime)))}</small>` : ''}</td><td>${renderNumbers(row, state)}</td><td>${sourceStatus}</td><td>${publicStatus}</td><td>${escapeHtml(row.updatedAt ?? '—')}</td></tr>`;
  }).join('');
    return `${notice ? `<p class="notice" role="status">${escapeHtml(notice)}</p>` : ''}<section class="panel"><h2>开奖数据</h2><p class="muted">备用人工导入只接受严格的7位号码，无法确认期号、日期或号码位置的数据会被拒绝。号码按来源原始顺序展示，前六位为平码、第七位为特码；点击号码可查看当前手动规则年度已配置属性。来源核验标记由来源提供；公开网页交叉核对仅表示所核对号码一致，不代表官方认证。</p><form class="config-form" method="post" action="/admin/issues/import"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><label>JSON 或 CSV 数据<textarea name="payload" rows="8" required placeholder='JSON: [{"issueNo":361,"issueYear":2026,"drawDate":"2026-12-27","numbersJson":[1,2,3,4,5,6,49],"status":"confirmed"}]'></textarea></label><button type="submit">导入并更新开奖资料</button></form></section><section class="panel table-wrap"><h2>最近开奖记录</h2><p class="muted">开奖年度与规则年度独立；公历换年不自动切换生肖映射。<a class="button-link" href="/admin/article-organizer?tab=rules">管理生效规则年度</a></p><table><thead><tr><th>期号</th><th>开奖日期</th><th>七位号码（原始顺序）</th><th>来源核验标记</th><th>公开网页交叉核对</th><th>更新时间</th></tr></thead><tbody>${tableRows || '<tr><td colspan="6">暂无开奖资料；请先通过受控来源或人工导入补充。</td></tr>'}</tbody></table></section>`;
}

export function adminStylesheet(): Response {
  const css = `
    :root {
      font: 15px/1.6 system-ui, "Microsoft YaHei", sans-serif;
      color: #162433;
      background: #f3f6fa;
      --line: #dce5ed;
      --muted: #536578;
      --primary: #135950;
    }
    *, *::before, *::after { box-sizing: border-box; }
    body, h1, h2, p, form, dl, dd { margin: 0; }
    h1 { font-size: clamp(1.65rem, 3vw, 2.25rem); line-height: 1.25; letter-spacing: -.035em; }
    h2 { font-size: 1.15rem; margin-bottom: .55rem; }
    a { color: var(--primary); }
    button, input { font: inherit; }
    button { cursor: pointer; color: #fff; background: var(--primary); border: 1px solid var(--primary);
      padding: .55rem .9rem; border-radius: .45rem; font-weight: 650; }
    :focus-visible { outline: 3px solid #349780; outline-offset: 2px; }
    .number-count { display: inline-block; padding: .12rem .3rem; }
    details.number-count { vertical-align: top; }
    details.number-count summary { cursor: pointer; color: var(--primary); text-decoration: underline; }
    details.number-count[open] { display: block; }
    details.number-count ul { margin: .35rem 0; padding-left: 1.4rem; }
    .draw-number-sequence { display: flex; align-items: center; gap: .4rem; flex-wrap: wrap; min-width: 27rem; }
    .draw-number-front, .draw-number-special { display: inline-flex; align-items: center; gap: .35rem; flex-wrap: wrap; }
    .draw-number-label { color: var(--muted); font-size: .78rem; font-weight: 700; }
    .draw-number-label-special { margin-left: .05rem; }
    .draw-number-plus { color: var(--primary); font-size: 1.25rem; font-weight: 800; line-height: 1; }
    .draw-number-ball { display: inline-flex; align-items: center; vertical-align: middle; }
    .draw-number-ball summary { display: inline-flex; align-items: center; gap: .22rem; cursor: pointer; list-style: none; }
    .draw-number-ball summary::-webkit-details-marker { display: none; }
    .number-ball { display: inline-grid; place-items: center; width: 2.25rem; height: 2.25rem; border: 2px solid #b6c1ca; border-radius: 50%; background: #f3f6f8; color: #263643; font-weight: 800; font-variant-numeric: tabular-nums; }
    .number-ball.wave-red { border-color: #d95757; background: #fff0f0; color: #a42f2f; }
    .number-ball.wave-blue { border-color: #4f8ac4; background: #eef5ff; color: #245c91; }
    .number-ball.wave-green { border-color: #50a06b; background: #edf9f0; color: #267040; }
    .number-ball-caption { color: var(--muted); font-size: .76rem; white-space: nowrap; }
    .draw-number-detail { width: min(30rem, 80vw); margin: .4rem 0 .25rem; padding: .65rem .75rem; border: 1px solid var(--line); border-radius: .45rem; background: #f8fafb; }
    .draw-attribute-list { display: grid; grid-template-columns: minmax(5rem, 7rem) minmax(0, 1fr); gap: .15rem .65rem; margin-top: .35rem; }
    .draw-attribute-list dt { color: var(--muted); font-size: .82rem; }
    .draw-attribute-list dd { margin: 0; font-size: .82rem; }
    .pending-attribute, .draw-attribute-note, .draw-number-warning, .draw-number-unavailable { color: #8b5712; }
    .draw-attribute-note, .draw-number-warning { display: block; margin-top: .35rem; font-size: .82rem; }
    .draw-number-unavailable { display: inline-block; padding: .25rem .4rem; border: 1px dashed #d6a551; border-radius: .35rem; }
    .draw-number-ball:focus-within .number-ball, .draw-number-ball[open] .number-ball { box-shadow: 0 0 0 3px #34978055; }
    .muted { color: var(--muted); }
    .brand { font-weight: 750; letter-spacing: -.025em; }
    .login { min-height: 100vh; display: grid; place-items: center; padding: 1.25rem;
      background: radial-gradient(ellipse at 85% 0%, #d6ede5, transparent 55%), #f3f6fa; }
    .login-card { width: min(100%, 430px); background: #fff; border: 1px solid var(--line);
      border-radius: 1rem; padding: clamp(1.4rem, 5vw, 2.4rem); box-shadow: 0 20px 70px #17355712; }
    .login-card .brand { color: var(--primary); margin-bottom: 1.15rem; }
    .login-card .muted { margin-top: .45rem; }
    .login-form { margin-top: 1.2rem; display: grid; gap: .5rem; }
    .login-form input { width: 100%; border: 1px solid #a8bac9; border-radius: .4rem; padding: .6rem .75rem;
      margin-bottom: .3rem; background: #fff; color: inherit; }
    .login-form button { margin-top: .5rem; }
    .notice { border: 1px solid #edc5bc; background: #fff3f0; color: #832c21; border-radius: .4rem;
      padding: .55rem .7rem; margin-block: .9rem; }
    .success { background: #eaf7ed; color: #255d39; border-color: #c4e0cc; }
    .shell { display: grid; grid-template-columns: 228px minmax(0, 1fr); min-height: 100vh; }
    .side { background: #152d38; padding: 1.35rem 1rem; }
    .side .brand { display: block; color: white; font-size: 1.1rem; text-decoration: none; }
    .side-subtitle, .nav-group span { color: #b3c8ce; font-size: .84rem; }
    .nav-group { display: grid; gap: .12rem; margin-top: 1.15rem; }
    .nav-group span { padding: 0 .6rem; }
    .nav-group a { color: #eef6f7; padding: .36rem .6rem; text-decoration: none; border-radius: .38rem; }
    .nav-group a:hover, .nav-group a[aria-current="page"] { background: #286359; }
    .top, .account, .status, .actions { display: flex; gap: .75rem; align-items: center; flex-wrap: wrap; }
    .top { justify-content: space-between; border-bottom: 1px solid var(--line); background: #fff;
      min-height: 64px; padding: .6rem clamp(1rem, 3vw, 2.2rem); }
    .status time { font-size: .88rem; color: var(--muted); }
    .dot { width: 9px; height: 9px; border-radius: 50%; background: #ad6c19; }
    .dot[data-enabled="true"] { background: #218455; }
    .secondary { background: #fff; color: var(--primary); }
    .danger { background: #9b342b; border-color: #9b342b; }
    .content { width: 100%; max-width: none; min-width: 0; padding: clamp(1rem, 3vw, 2.2rem); }
    .intro { margin: .45rem 0 1.35rem; }
    .article-center-nav { display: flex; gap: .4rem; flex-wrap: wrap; margin: 0 0 1rem; padding: .7rem; background: #eef5f4; border-radius: .55rem; }
    .article-center-nav a { padding: .3rem .55rem; border-radius: .35rem; text-decoration: none; }
    .article-center-nav a[aria-current="page"] { background: var(--primary); color: #fff; }
    .article-center-nav .nav-divider { color: var(--muted); padding: .3rem .2rem; font-weight: 650; }
    .article-sources, .article-subcolumns { display: flex; gap: .4rem; flex-wrap: wrap; width: 100%; align-items: center; }
    .article-subcolumns { border-top: 1px solid var(--line); padding-top: .45rem; }
    .manual-collection-panel { margin: 0 0 1rem; }
    .manual-collection-head, .manual-collection-toolbar, .manual-collection-footer { display: flex; gap: .6rem; align-items: center; justify-content: space-between; flex-wrap: wrap; }
    .manual-collection-toolbar { justify-content: flex-start; margin-top: .7rem; }
    .manual-collection-toolbar input { min-width: min(100%, 18rem); border: 1px solid #a8bac9; border-radius: .35rem; padding: .45rem .55rem; }
    .manual-column-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(12rem, 1fr)); gap: .55rem; margin: .75rem 0; }
    .manual-column-option { display: flex; gap: .5rem; align-items: center; padding: .55rem .7rem; border: 1px solid var(--line); border-radius: .45rem; background: #f7fafb; cursor: pointer; }
    .manual-column-option:has(input:checked) { background: #dff2eb; border-color: #65aa97; }
    .manual-collection-footer { border-top: 1px solid var(--line); padding-top: .7rem; }
    .collection-date-nav { display: flex; gap: .4rem; flex-wrap: wrap; align-items: center; margin: 0 0 1rem; padding: .55rem .7rem; background: #fff; border: 1px solid var(--line); border-radius: .55rem; }
    .collection-date-nav > span { color: var(--muted); font-weight: 650; margin-right: .15rem; }
    .collection-date-nav a { padding: .25rem .55rem; border: 1px solid #cbd7e2; border-radius: 999px; text-decoration: none; }
    .collection-date-nav a[aria-current="page"] { background: var(--primary); color: #fff; border-color: var(--primary); }
    .collection-date-nav small { color: inherit; }
    .metrics { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: .9rem; margin-bottom: 1rem; }
    .dashboard-empty { margin: 0 0 1rem; }
    .panel { background: white; border: 1px solid var(--line); border-radius: .65rem; padding: 1.1rem; min-width: 0; }
    .comment-list { display: grid; gap: .7rem; margin-top: 1rem; min-width: 0; }
    .comment-card { background: #fff; border: 1px solid var(--line); border-radius: .65rem; padding: .85rem 1rem; min-width: 0; }
    .comment-card header, .comment-card footer { display: flex; align-items: center; gap: .7rem; flex-wrap: wrap; }
    .comment-card p { margin: .5rem 0; white-space: pre-wrap; overflow-wrap: anywhere; }
    .comment-card footer { justify-content: space-between; font-size: .86rem; }
    .metric { display: grid; gap: .35rem; color: inherit; text-decoration: none; }
    .metric strong { font-size: 1.85rem; color: var(--primary); }
    .metric:hover { border-color: #62a69a; }
    .quick .actions, .panel form { margin-top: .75rem; }
    .source-stack { display: grid; gap: .9rem; margin-top: .9rem; }
    .config-card, .column-card { border: 1px solid var(--line); border-radius: .55rem; padding: .8rem; background: #fff; }
    .config-card summary, .column-card summary { cursor: pointer; font-weight: 650; color: var(--primary); }
    .config-form { display: grid; gap: .75rem; margin-top: .8rem; }
    .config-form h3 { margin: 0; font-size: 1rem; }
    .config-form label { display: grid; gap: .2rem; font-weight: 600; }
    .config-form input { width: 100%; border: 1px solid #a8bac9; border-radius: .35rem; padding: .45rem .55rem; background: #fff; color: inherit; }
    .form-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: .65rem; }
    .column-list { display: grid; gap: .55rem; margin-top: .8rem; }
    .source-meta { margin-top: .7rem; font-size: .88rem; }
    .compact { border-top: 1px solid var(--line); padding-top: .8rem; }
    .table-wrap td form { display: inline-block; margin: 0 .25rem .25rem 0; }
    .dispatch-badge { display: inline-block; border-radius: 999px; padding: .12rem .55rem; font-size: .82rem; font-weight: 650; border: 1px solid transparent; }
    .dispatch-pending { color: #536578; background: #eef1f4; border-color: #d5dde5; }
    .dispatch-dispatching, .dispatch-starting { color: #185b9b; background: #e7f1ff; border-color: #b8d4f4; }
    .dispatch-accepted { color: #126d7b; background: #e1f6f7; border-color: #a8dcdf; }
    .dispatch-queued { color: #725516; background: #fff6cf; border-color: #ead98e; }
    .dispatch-running { color: #1c6c46; background: #e4f7eb; border-color: #b9e2c7; }
    .dispatch-succeeded { color: #17643b; background: #dff4e5; border-color: #a7d7b5; }
    .dispatch-partial, .dispatch-timeout { color: #8b5712; background: #fff0d8; border-color: #edc887; }
    .dispatch-failed, .dispatch-cancelled, .dispatch-disabled { color: #8b2c24; background: #fff0ee; border-color: #edc5bc; }
    .dispatch-detail dl { display: grid; grid-template-columns: minmax(10rem, 16rem) minmax(0, 1fr); gap: .5rem 1rem; }
    .dispatch-detail dd { overflow-wrap: anywhere; }
    .queue-reconciliation { margin: .75rem 0; padding: .65rem .8rem; border: 1px solid #cbd7e2; border-radius: .45rem; background: #f6f9fb; line-height: 1.6; }
    .queue-reconciliation.queue-warning { border-color: #e5bb62; background: #fff8e8; }
    small { color: var(--muted); white-space: normal; }
    .table-wrap { overflow-x: visible; }
    .organizer-content { min-width: 0; }
    .organizer-content .panel:has(table) { overflow-x: auto; }
    .organizer-content table { min-width: 850px; table-layout: auto; }
    .organizer-content th { white-space: nowrap; }
    .organizer-content td { min-width: 4.5rem; overflow-wrap: break-word; }
    table { border-collapse: collapse; width: 100%; table-layout: fixed; }
    th, td { border-bottom: 1px solid var(--line); text-align: left; padding: .55rem .7rem; overflow-wrap: anywhere; word-break: break-word; }
    .button-link { display: inline-block; border: 1px solid var(--primary); border-radius: .45rem; padding: .45rem .75rem; text-decoration: none; }
    .list-summary { margin-bottom: .65rem; color: var(--muted); }
    .pagination { margin-top: .85rem; }
    .article-meta { display: grid; grid-template-columns: minmax(7rem, 10rem) minmax(0, 1fr); gap: .45rem 1rem; margin-bottom: 1.1rem; }
    .article-meta dt { color: var(--muted); }
    .article-meta dd { overflow-wrap: anywhere; }
    .article-body { background: #fbfcfd; border: 1px solid var(--line); border-radius: .45rem; padding: 1rem; line-height: 1.85; overflow-wrap: anywhere; max-width: 100%; overflow-x: auto; }
    .rich-article-body p, .rich-article-body div, .rich-article-body section { margin: .55rem 0; }
    .rich-article-body img { display: inline-block; max-width: 100%; height: auto; vertical-align: middle; }
    .rich-article-body table { width: auto; max-width: 100%; border-collapse: collapse; table-layout: auto; }
    .rich-article-body th, .rich-article-body td { white-space: normal; word-break: break-word; }
    .article-images { display: grid; grid-template-columns: repeat(auto-fill, minmax(180px, 1fr)); gap: 1rem; }
    .article-images figure { margin: 0; }
    .article-images img { display: block; width: 100%; max-height: 260px; object-fit: contain; background: #f3f6fa; border: 1px solid var(--line); border-radius: .35rem; }
    .article-images figcaption { margin-top: .35rem; color: var(--muted); font-size: .82rem; overflow-wrap: anywhere; }
    .gallery-thumb { display: block; width: 72px; height: 52px; object-fit: contain; background: #f3f6fa; border: 1px solid var(--line); border-radius: .3rem; }
    dt { font-weight: 650; }
    dd + dt { margin-top: .65rem; }
    @media (max-width: 820px) { .metrics { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
    @media (max-width: 820px) { .form-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
    @media (max-width: 820px) {
      .shell:has(.organizer-content) { grid-template-columns: minmax(0, 1fr); }
      .shell:has(.organizer-content) .side { padding: .7rem 1rem; }
      .shell:has(.organizer-content) .side nav { display: flex; flex-wrap: wrap; gap: .5rem 1rem; }
      .shell:has(.organizer-content) .nav-group { display: flex; flex-wrap: wrap; align-items: center; gap: .15rem; margin-top: .35rem; }
    }
    @media (max-width: 620px) {
      .shell { grid-template-columns: 1fr; }
      .side nav { display: flex; gap: 1rem; flex-wrap: wrap; }
      .nav-group { margin-top: .6rem; }
      .form-grid { grid-template-columns: 1fr; }
    }`;
  return new Response(css, { headers: { ...securityHeaders, 'content-type': 'text/css; charset=utf-8' } });
}
