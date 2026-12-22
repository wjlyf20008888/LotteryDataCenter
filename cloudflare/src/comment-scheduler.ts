import type { Env } from './domain';
import { beijingHourMinute, nowIso } from './domain';
import { syncJinniuComments } from './jinniu-comment-sync';
import { readEffectiveCurrentIssue } from './current-issue';
import { isCommentSchedulerEffective } from './collection-control';

/** Beijing-time candidate interval. The caller still requires the independent comment switch. */
export function jinniuCommentIntervalSeconds(input = new Date()): number {
  const [hour, minute] = beijingHourMinute(input).split(':').map(Number);
  const total = hour * 60 + minute;
  if (total < 8 * 60) return 300;
  if (total < 18 * 60) return 60;
  if (total < 21 * 60 + 36) return 30;
  return 60;
}

export async function runJinniuCommentScheduler(env: Env, now = new Date()): Promise<void> {
  if (!await isCommentSchedulerEffective(env)) return;
  const currentIssue = await readEffectiveCurrentIssue(env, now);
  if (currentIssue === undefined) return;
  const nowText = now.toISOString();
  const rows = await env.DB.prepare(`SELECT c.source_id AS sourceId,c.id AS columnId
    FROM source_columns c JOIN sources s ON s.id=c.source_id
    LEFT JOIN comment_sync_state st ON st.source_id=c.source_id AND st.column_id=c.id
    WHERE c.column_key='多说评论' AND c.is_enabled=1 AND s.is_enabled=1 AND s.license_status='approved'
      AND (st.status IS NULL OR (st.status!='paused' AND (st.next_run_at IS NULL OR st.next_run_at<=?)))`).bind(nowText).all<{ sourceId: number; columnId: number }>();
  const nextRun = new Date(now.getTime() + jinniuCommentIntervalSeconds(now) * 1000).toISOString();
  for (const row of rows.results ?? []) {
    const result = await syncJinniuComments(env, row.sourceId, row.columnId, { currentIssue, maxPages: Number(env.COMMENT_SYNC_MAX_PAGES ?? 3), trigger: 'scheduled', now });
    if (result.status === 'completed') {
      await env.DB.prepare(`UPDATE comment_sync_state SET next_run_at=CASE WHEN status='paused' THEN next_run_at ELSE ? END,updated_at=? WHERE source_id=? AND column_id=?`).bind(nextRun, nowText, row.sourceId, row.columnId).run();
    }
  }
}
