import { beijingHourMinute, Env, errorResponse, jsonResponse, LOTTERY_ID, retentionWindow } from './domain';
import { getArchive, listCalendar, listChanges } from './db';
import { handleAdminApi, handleAdminPage } from './admin';
import { runScheduled } from './scheduler';
import { runCollectionQueue } from './collector';
import { handleCollectorApi } from './collector-api';
import { isControlEffective } from './collection-control';
import { runJinniuCommentScheduler } from './comment-scheduler';
import { handleCommentRunnerApi, isCommentRunnerActive } from './comment-runner-api';
import { handleClientApi } from './client-api';
import { cleanupExpiredComments } from './comment-admin';
import { runAutomaticOrganizerIfDue } from './article-organizer';
import { RESOURCE_MONITOR_CRON, runOfficialResourceMonitor, shouldRunOfficialResourceMonitor } from './resource-monitor-scheduler';
import { syncLotteryDraws, shouldSyncLotteryDraws } from './draw-sync';
import { COMMENT_RUNNER_WATCHDOG_CRON, runCommentRunnerWatchdog } from './comment-runner-watchdog';
import { runScheduledNumberSnapshot } from './number-frequency-snapshots';

function privateResponse(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set('cache-control', 'private, no-store');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function parseLimit(url: URL): number { return Math.max(1, Math.min(100, Number(url.searchParams.get('limit') ?? '50') || 50)); }

function requireClientToken(request: Request, env: Env): Response | undefined {
  if (!env.ADMIN_TOKEN) return errorResponse('ADMIN_TOKEN is not configured', 503);
  if (request.headers.get('authorization') !== `Bearer ${env.ADMIN_TOKEN}`) {
    return errorResponse('admin authorization required', 401);
  }
}

export default {
  async fetch(request: Request, env: Env, executionContext?: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (url.pathname === '/health') return jsonResponse({ ok: true, lotteryId: LOTTERY_ID, time: new Date().toISOString() });
      const fixture = url.pathname.match(/^\/__preview\/image-fixtures\/(78kb|256kb)\.jpg$/)?.[1];
      if (fixture) {
        if (env.IMAGE_CPU_TEST_ENABLED !== 'true') return errorResponse('not found', 404);
        const object = await env.IMAGES_BUCKET.get(`test/round3/${fixture}.jpg`);
        if (!object) return errorResponse('fixture not found', 404);
        return new Response(object.body, {
          headers: {
            'content-type': 'image/jpeg',
            'content-length': String(object.size),
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
          },
        });
      }
      if (url.pathname === '/admin' || url.pathname.startsWith('/admin/')) return await handleAdminPage(request, env, url);
      if (url.pathname.startsWith('/api/admin/')) return privateResponse(await handleAdminApi(request, env, url.pathname));
      if (url.pathname.startsWith('/api/collector/comments/')) return privateResponse(await handleCommentRunnerApi(request, env, url));
      if (url.pathname.startsWith('/api/collector/')) return privateResponse(await handleCollectorApi(request, env, url));
      if (url.pathname.startsWith('/api/client/v1/')) return await handleClientApi(request, env, url.pathname);
      if (!url.pathname.startsWith('/api/v1/')) return errorResponse('not found', 404);
      // Preserve the trial's existing bearer contract for data clients.
      const denied = requireClientToken(request, env);
      if (denied) return privateResponse(denied);
      if (request.method !== 'GET') return errorResponse('method not allowed', 405);
      const parts = url.pathname.split('/').filter(Boolean);
      const resource = parts[2];
      if (resource === 'categories') {
        const rows = await env.DB.prepare('SELECT slug, name, kind FROM categories WHERE is_enabled=1 ORDER BY id').all();
        return privateResponse(jsonResponse({ items: rows.results ?? [] }));
      }
      if (resource === 'sources') {
        const rows = await env.DB.prepare(`SELECT source_key as sourceKey, name, base_url as baseUrl, lottery_id as lotteryId, license_status as licenseStatus, access_status as accessStatus, last_checked_at as lastCheckedAt FROM sources ORDER BY id`).all();
        return privateResponse(jsonResponse({ items: rows.results ?? [] }));
      }
      if (resource === 'articles' && parts[3]) {
        const row = await env.DB.prepare(
          'SELECT id, title, body_text as bodyText, archive_date as archiveDate, issue_no as issueNo, source_url as sourceUrl FROM published_articles WHERE id=?',
        ).bind(Number(parts[3])).first();
        return privateResponse(row ? jsonResponse(row) : errorResponse('article not found', 404));
      }
      if (resource === 'articles') {
        const q = (url.searchParams.get('q') ?? '').trim();
        const date = url.searchParams.get('date');
        const offset = Math.max(0, Number(url.searchParams.get('offset') ?? '0') || 0);
        const result = await env.DB.prepare(
          `SELECT id, title, archive_date as archiveDate, issue_no as issueNo, source_url as sourceUrl, review_status as reviewStatus, updated_at as updatedAt
           FROM published_articles WHERE (?='' OR title LIKE '%'||?||'%' OR body_text LIKE '%'||?||'%') AND (? IS NULL OR archive_date=?)
           ORDER BY updated_at DESC LIMIT ? OFFSET ?`,
        ).bind(q, q, q, date, date, parseLimit(url), offset).all();
        return privateResponse(jsonResponse({ items: result.results ?? [], offset, limit: parseLimit(url) }));
      }
      if (resource === 'issues') {
        const result = await env.DB.prepare(`SELECT * FROM issues WHERE lottery_id=? ORDER BY draw_date DESC,issue_year DESC,issue_no DESC LIMIT ?`).bind(LOTTERY_ID, parseLimit(url)).all();
        return privateResponse(jsonResponse({ items: result.results ?? [] }));
      }
      if (resource === 'archives' && parts[3] === 'dates') {
        const result = await env.DB.prepare(`SELECT archive_date as archiveDate, issue_count as issueCount, article_count as articleCount, image_count as imageCount, cloud_status as cloudStatus FROM archives WHERE lottery_id=? ORDER BY archive_date DESC LIMIT ?`).bind(LOTTERY_ID, parseLimit(url)).all();
        return privateResponse(jsonResponse({ items: result.results ?? [], retention: retentionWindow() }));
      }
      if (resource === 'archives' && parts[3] === 'calendar') {
        const from = url.searchParams.get('from') ?? retentionWindow().start;
        const to = url.searchParams.get('to') ?? retentionWindow().end;
        return privateResponse(jsonResponse({ items: await listCalendar(env, from, to) }));
      }
      if (resource === 'archives' && parts[3] && parts[4] === 'completeness') {
        const row = await env.DB.prepare(`SELECT archive_date as archiveDate, cloud_status as cloudStatus, cloud_completeness as cloudCompleteness, article_count as articleCount, image_count as imageCount, failed_task_count as failedTaskCount, pending_review_count as pendingReviewCount FROM archives WHERE archive_date=?`).bind(parts[3]).first();
        return privateResponse(row ? jsonResponse(row) : errorResponse('archive not found', 404));
      }
      if (resource === 'archives' && parts[3] && parts[4] === 'statistics') {
        const row = await env.DB.prepare(`SELECT archive_date as archiveDate, issue_count as issueCount, article_count as articleCount, image_count as imageCount, cloud_status as cloudStatus, cloud_completeness as cloudCompleteness FROM archives WHERE archive_date=?`).bind(parts[3]).first();
        return privateResponse(row ? jsonResponse(row) : errorResponse('archive not found', 404));
      }
      if (resource === 'archives' && parts[3] && parts[4] === 'articles') {
        const archive = await getArchive(env, parts[3]);
        return privateResponse(jsonResponse(archive));
      }
      if (resource === 'archives' && parts[3]) return privateResponse(jsonResponse(await getArchive(env, parts[3])));
      if (resource === 'sync' && parts[3] === 'changes') {
        return privateResponse(jsonResponse(await listChanges(env, Number(url.searchParams.get('cursor') ?? '0') || 0, parseLimit(url))));
      }
      if (resource === 'images' && parts[3]) {
        const row = await env.DB.prepare(
          'SELECT object_key as objectKey, content_type as contentType FROM published_images WHERE id=?',
        ).bind(Number(parts[3])).first<{ objectKey: string; contentType: string }>();
        if (!row) return errorResponse('image not found', 404);
        const object = await env.IMAGES_BUCKET.get(row.objectKey);
        if (!object) return errorResponse('image object missing', 404);
        return new Response(object.body, {
          headers: { 'content-type': row.contentType, 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff', etag: object.httpEtag },
        });
      }
      return errorResponse('API route not found', 404);
    } catch (error) {
      console.error('Worker request failed', error);
      return errorResponse('internal error', 500);
    }
  },

  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    const now = new Date(controller.scheduledTime);
    // Draw checks reuse existing schedules independently of article and comment collection.
    if (shouldSyncLotteryDraws(controller.cron)) {
      try { await syncLotteryDraws(env, now); }
      catch (error) { console.error('lottery.draw.sync.failed', error instanceof Error ? error.message : 'unknown'); }
    }
    const isCommentHeartbeat = controller.cron === RESOURCE_MONITOR_CRON
      || controller.cron === COMMENT_RUNNER_WATCHDOG_CRON;
    if (isCommentHeartbeat) {
      // The five-minute heartbeat runs the watchdog on every tick. The
      // watchdog exits immediately when the Beijing slot is not due. Resource
      // monitoring remains on its original Beijing half-hour cadence.
      if (controller.cron === COMMENT_RUNNER_WATCHDOG_CRON) {
        try { await runCommentRunnerWatchdog(env, now); }
        catch (error) { console.error('comment.runner.watchdog.failed', error instanceof Error ? error.message : 'unknown'); }
        try { await runScheduledNumberSnapshot(env, controller.cron, now); }
        catch (error) { console.error('number.snapshot.failed', error instanceof Error ? error.name : 'unknown'); }
      }
      if (controller.cron === RESOURCE_MONITOR_CRON || shouldRunOfficialResourceMonitor(now)) {
        try { await runOfficialResourceMonitor(env, now); }
        catch (error) { console.error('resource.monitor.failed', error instanceof Error ? error.message : 'unknown'); }
      }
      return;
    }
    if (env.SCHEDULED_JOBS_ENABLED === 'true' && await isControlEffective(env, 'auto_scheduler')) await runScheduled(env, now);
    if (env.COMMENT_SYNC_ENABLED === 'true' && !isCommentRunnerActive(env)) await runJinniuCommentScheduler(env, now);
    if (env.SCHEDULED_JOBS_ENABLED === 'true') await runAutomaticOrganizerIfDue(env, now);
    // Comment retention is an independent 02:00 Beijing job.  Do not query
    // the retention table on every unrelated cron tick or when the migration
    // has not been applied to a local test database.
    if (beijingHourMinute(now) === '02:00') await cleanupExpiredComments(env, now);
  },

  async queue(batch: MessageBatch<{ taskId: number }>, env: Env): Promise<void> {
    if (!(await isControlEffective(env, 'auto_scheduler'))) {
      batch.ackAll();
      return;
    }
    await runCollectionQueue(batch, env);
  },
};

