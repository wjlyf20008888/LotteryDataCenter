/** Independent GitHub Actions comment schedule. Cron expressions are in UTC. */
export const COMMENT_RUNNER_CRONS = [
  '*/20 16-23 * * *',
  '*/10 0-9 * * *',
  '*/5 10-15 * * *',
] as const;

export interface CommentRunnerScheduleStatus {
  intervalMinutes: number;
  nextPlannedUtc: string;
}

/** Next strictly future planned boundary, in UTC. Beijing uses UTC+08 all year. */
export function commentRunnerScheduleStatus(now: Date): CommentRunnerScheduleStatus {
  const time = now.getTime();
  if (!Number.isFinite(time)) throw new RangeError('Invalid schedule time');
  const beijingMinute = (now.getUTCHours() * 60 + now.getUTCMinutes() + 480) % 1440;
  const intervalMinutes = beijingMinute < 480 ? 20 : beijingMinute < 1080 ? 10 : 5;
  const intervalMs = intervalMinutes * 60_000;
  return {
    intervalMinutes,
    nextPlannedUtc: new Date((Math.floor(time / intervalMs) + 1) * intervalMs).toISOString(),
  };
}

export type CommentRunnerPlan =
  | { run: true; key: string; slot: string | null; trigger: 'schedule' | 'manual' }
  | { run: false; reason: 'invalid-time' | 'unsupported-event' | 'invalid-run-id' | 'invalid-target' | 'invalid-request-id' | 'unknown-schedule' | 'outside-window' | 'scheduled-rerun' };

export interface CommentRunnerEvent {
  event: string;
  schedule?: string;
  runId?: string;
  runAttempt?: string;
  sourceId?: string;
  columnId?: string;
  requestId?: string;
  now: Date;
}

/**
 * GitHub exposes the cron expression, but not the intended firing time.
 * Use only the current slot in that expression's window. Never replay slots.
 * A delayed event in a later slot is indistinguishable from a fresh event.
 * The server must enforce the returned key durably and atomically.
 */
export function planCommentRunner(event: CommentRunnerEvent): CommentRunnerPlan {
  const time = event.now.getTime();
  if (!Number.isFinite(time)) return { run: false, reason: 'invalid-time' };
  if (event.event === 'workflow_dispatch') {
    if (!event.runId || !/^[1-9]\d*$/.test(event.runId)) return { run: false, reason: 'invalid-run-id' };
    const validId = (id?: string) => !!id && /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id));
    if (!validId(event.sourceId) || !validId(event.columnId)) return { run: false, reason: 'invalid-target' };
    if (event.requestId && !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(event.requestId)) {
      return { run: false, reason: 'invalid-request-id' };
    }
    return { run: true, key: `comments:manual:${event.requestId || event.runId}`, slot: null, trigger: 'manual' };
  }
  if (event.event !== 'schedule') return { run: false, reason: 'unsupported-event' };
  // A rerun in a later slot would otherwise acquire a new key.
  if (event.runAttempt !== '1') return { run: false, reason: 'scheduled-rerun' };

  const index = COMMENT_RUNNER_CRONS.findIndex((cron) => cron === event.schedule);
  if (index < 0) return { run: false, reason: 'unknown-schedule' };
  const hour = event.now.getUTCHours();
  const inWindow = index === 0 ? hour >= 16 : index === 1 ? hour < 10 : hour >= 10 && hour < 16;
  if (!inWindow) return { run: false, reason: 'outside-window' };

  const intervalMs = commentRunnerScheduleStatus(event.now).intervalMinutes * 60_000;
  const slot = new Date(Math.floor(time / intervalMs) * intervalMs).toISOString();
  return { run: true, key: `comments:slot:${slot}`, slot, trigger: 'schedule' };
}
