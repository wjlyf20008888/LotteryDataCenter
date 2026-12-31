/** Independent GitHub Actions comment schedule. Cron expressions are in UTC. */
export const COMMENT_RUNNER_CRONS = [
  '*/20 16-23 * * *',
  '*/10 0-9 * * *',
  '*/5 10-15 * * *',
] as const;

/**
 * GitHub does not expose the intended cron firing timestamp. The run's
 * created_at timestamp is therefore the auditable scheduling anchor. Keep a
 * bounded grace period that covers one 20-minute slot boundary plus a small
 * queue delay, while preventing arbitrarily old scheduled runs from starting.
 */
export const COMMENT_RUNNER_DELAY_TOLERANCE_MINUTES = 25;
export const COMMENT_RUNNER_DELAY_TOLERANCE_MS = COMMENT_RUNNER_DELAY_TOLERANCE_MINUTES * 60_000;

function scheduleWindow(index: number, date: Date): boolean {
  const hour = date.getUTCHours();
  return index === 0 ? hour >= 16 : index === 1 ? hour < 10 : hour >= 10 && hour < 16;
}

/**
 * Resolve the slot from the schedule that GitHub says fired. GitHub can create
 * a run just after a Beijing schedule band changes (for example 00:01 UTC for
 * the 23:40 UTC 20-minute slot). In that case the first rounded boundary is
 * outside the cron's band, so use the immediately preceding boundary instead
 * of dropping a valid delayed run.
 */
function scheduledSlot(index: number, createdTime: number): Date | null {
  const intervalMs = [20, 10, 5][index] * 60_000;
  let slotTime = Math.floor(createdTime / intervalMs) * intervalMs;
  let slot = new Date(slotTime);
  if (!scheduleWindow(index, slot)) {
    slotTime -= intervalMs;
    slot = new Date(slotTime);
    if (createdTime - slotTime > COMMENT_RUNNER_DELAY_TOLERANCE_MS) return null;
  }
  return scheduleWindow(index, slot) ? slot : null;
}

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
  | { run: false; reason: 'invalid-time' | 'unsupported-event' | 'invalid-run-id' | 'invalid-target' | 'invalid-request-id' | 'unknown-schedule' | 'outside-window' | 'scheduled-rerun' | 'missing-created-at' | 'scheduled-delay-expired' };

export interface CommentRunnerEvent {
  event: string;
  schedule?: string;
  runId?: string;
  runAttempt?: string;
  sourceId?: string;
  columnId?: string;
  requestId?: string;
  /** GitHub Actions run.created_at, required for scheduled events. */
  createdAt?: Date;
  now: Date;
}

/**
 * GitHub exposes the cron expression, but not the intended firing time. Use
 * the immutable run creation timestamp as the anchor and keep that anchor
 * when the job starts after a slot boundary. The server must enforce the
 * returned key durably and atomically.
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
  const createdAt = event.createdAt;
  const createdTime = createdAt?.getTime();
  if (createdAt === undefined || createdTime === undefined || !Number.isFinite(createdTime)) {
    return { run: false, reason: 'missing-created-at' };
  }
  const delay = time - createdTime;
  if (delay < 0 || delay > COMMENT_RUNNER_DELAY_TOLERANCE_MS) {
    return { run: false, reason: 'scheduled-delay-expired' };
  }

  const slotDate = scheduledSlot(index, createdTime);
  if (!slotDate) return { run: false, reason: 'outside-window' };
  const slot = slotDate.toISOString();
  return { run: true, key: `comments:slot:${slot}`, slot, trigger: 'schedule' };
}
