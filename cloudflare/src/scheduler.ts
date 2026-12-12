import { withCollectionBudget } from './collection-db';
import { dispatchDueTasks, enqueueTask, type TaskSeed } from './collection-tasks';
import { enqueueDueDynamicColumns } from './collection-schedule';
import { dispatchDueCollectorBatch } from './github-dispatch';
import { beijingDate, beijingHourMinute, type Env } from './domain';
import { isControlEffective, isExplicitControlDisabled } from './collection-control';

const categories = [
  { categoryId: 1, slug: '挂牌图文' },
  { categoryId: 48, slug: '心水资料' },
  { categoryId: 79, slug: '独家资料' },
  { categoryId: 85, slug: '公式规律' },
  { categoryId: 9, slug: '金多宝料' },
];

export async function runScheduled(env: Env, scheduledAt = new Date(), clock = new Date()): Promise<void> {
  if (await isExplicitControlDisabled(env, 'auto_scheduler')) return;
  await withCollectionBudget(env, 'cron', async (counted) => {
    const date = beijingDate(scheduledAt);
    const time = beijingHourMinute(scheduledAt);
    const [hour, minute] = time.split(':').map(Number);
    const jobs: TaskSeed[] = [];
    if (time === '03:00') jobs.push({ key: `schedule:cleanup:${date}`, type: 'cleanup', date, payload: { page: 1 } });
    if (time === '07:00') jobs.push({
      key: `schedule:annual:${date}`, type: 'listing', date, category: '全年资料',
      payload: { categoryId: 1, page: 1, maxPages: 1 },
    });
    if (env.LEGACY_SCHEDULER_ENABLED !== 'false' && time >= '08:00' && time <= '20:30' && minute % 30 === 0) {
      for (const category of categories) jobs.push({
        key: `listing:${date}T${time}:${category.categoryId}:1`, type: 'listing', date, category: category.slug,
        // Legacy jobs are explicit too; missing bounds must never mean
        // unlimited pagination. Dynamic source columns use their own D1 config.
        payload: { categoryId: category.categoryId, page: 1, maxPages: 2, articleLimit: 2, imageLimit: 1 },
      });
    }
    if ((hour === 21 && minute >= 36) || hour === 22 || hour === 23) {
      jobs.push({ key: `schedule:draw:${date}T${time}`, type: 'draw_check', date });
    }
    if (time === '02:00') jobs.push({ key: `schedule:history:${date}`, type: 'history_backfill', date });
    if (jobs.length) await counted.DB.batch(jobs.map((job) => enqueueTask(counted, job, clock.toISOString())));
    // The dynamic scheduler is an explicit rollout flag. Keeping it off by default
    // prevents the legacy 993345 jobs and the new source/column jobs from both
    // registering work during migration.
    if (env.DYNAMIC_SCHEDULER_ENABLED === 'true') {
      await enqueueDueDynamicColumns(counted, scheduledAt, clock);
      // GitHub dispatch is a separate, explicit rollout flag. When enabled,
      // only the durable dynamic-task batch is sent; legacy Queue dispatch
      // below remains restricted to column_id IS NULL tasks.
      if (await isControlEffective(env, 'github_dispatch')) {
        // Do not let an old queued task from a previous window enter the new
        // automatic batch. Manual dispatch remains able to target a task
        // explicitly; scheduled dispatch is scoped to this window only.
        await dispatchDueCollectorBatch(counted, clock, undefined, undefined, `dynamic:${date}T${time}:column:`);
      }
    }
    // Dynamic GitHub tasks are persisted in D1 and do not use the legacy
    // Queue. A missing Queue must therefore not abort the dynamic scheduler.
    // When the legacy binding exists, retain the old dispatch path unchanged.
    if (env.COLLECTION_QUEUE) {
      await dispatchDueTasks(counted, clock);
    } else if (env.LEGACY_SCHEDULER_ENABLED !== 'false') {
      console.warn('Legacy collection queue is not bound; legacy queued tasks were not dispatched.');
    }
  });
}
