import { enqueueTask, finishTask, ownsTask, taskOwner, type ClaimedTask } from './collection-tasks';
import { LOTTERY_ID, sha256Hex, type Env, type ParsedArticle } from './domain';

export async function stageArticle(env: Env, task: ClaimedTask, article: ParsedArticle, now: string): Promise<void> {
  let payload: { imageLimit?: unknown; maxRetries?: unknown; scheduleWindowKey?: unknown } = {};
  try { payload = JSON.parse(task.payload) as typeof payload; } catch { /* fail closed below */ }
  const imageLimit = payload.imageLimit === undefined ? 1 : Number(payload.imageLimit);
  if (!Number.isSafeInteger(imageLimit) || imageLimit < 0 || imageLimit > 100) throw new Error('Invalid image limit');
  const boundedArticle = { ...article, imageUrls: article.imageUrls.slice(0, imageLimit) };
  const images = JSON.stringify(boundedArticle.imageUrls);
  const maxRetries = Number.isSafeInteger(payload.maxRetries) && Number(payload.maxRetries) >= 0 && Number(payload.maxRetries) <= 10
    ? Number(payload.maxRetries) : undefined;
  const scheduleWindowKey = typeof payload.scheduleWindowKey === 'string' ? payload.scheduleWindowKey : undefined;
  const owner = taskOwner(task, now);
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO collection_article_stage(task_id,source_id,article_json)
      SELECT ?,?,? WHERE ${ownsTask} ON CONFLICT(task_id) DO NOTHING`)
      .bind(task.id, task.sourceId, JSON.stringify(boundedArticle), ...owner),
    env.DB.prepare(`INSERT INTO collection_stage_images(stage_id,sort_order,source_url)
      SELECT ?,CAST(key AS INTEGER),value FROM json_each(?) WHERE ${ownsTask}
      ON CONFLICT(stage_id,sort_order) DO NOTHING`).bind(task.id, images, ...owner),
    env.DB.prepare(`INSERT INTO collection_tasks(task_key,task_type,archive_date,status,progress,payload_json,next_run_at,created_at,updated_at)
      SELECT 'image:' || CAST(? AS INTEGER) || ':' || key,'image',?,'queued','queued',json_object('stageId',?,'position',CAST(key AS INTEGER),'maxRetries',?),?,?,?
      FROM json_each(?) WHERE ${ownsTask} ON CONFLICT(task_key) DO NOTHING`)
      .bind(task.id, task.date, task.id, maxRetries ?? null, now, now, now, images, ...owner),
    enqueueTask(env, {
      key: `publish:${task.id}`, type: 'publish', date: task.date,
      status: boundedArticle.imageUrls.length ? 'waiting' : 'queued',
      payload: { stageId: task.id, ...(maxRetries === undefined ? {} : { maxRetries }), ...(scheduleWindowKey ? { scheduleWindowKey } : {}) },
    }, now, task),
    finishTask(env, task, now, `staged:${boundedArticle.imageUrls.length}`),
  ]);
}

export async function attachStagedImage(
  env: Env, task: ClaimedTask, stageId: number, position: number, imageId: number, now: string,
): Promise<void> {
  const owner = taskOwner(task, now);
  await env.DB.batch([
    env.DB.prepare(`UPDATE collection_stage_images SET image_id=? WHERE stage_id=? AND sort_order=? AND ${ownsTask}`)
      .bind(imageId, stageId, position, ...owner),
    env.DB.prepare(`UPDATE collection_tasks SET status='queued',progress='images_ready',next_run_at=?,updated_at=?
      WHERE task_key=? AND status='waiting' AND ${ownsTask}
      AND NOT EXISTS (SELECT 1 FROM collection_stage_images WHERE stage_id=? AND image_id IS NULL)`)
      .bind(now, now, `publish:${stageId}`, ...owner, stageId),
    finishTask(env, task, now),
  ]);
}

interface StageRow { sourceId: number; articleJson: string }
interface ImageRow { imageId: number | null; sha: string | null; position: number }

export async function publishStagedArticle(
  env: Env, task: ClaimedTask, stageId: number, clock: () => Date,
): Promise<void> {
  const [metadata, links] = await env.DB.batch<StageRow | ImageRow>([
    env.DB.prepare('SELECT source_id AS sourceId,article_json AS articleJson FROM collection_article_stage WHERE task_id=?').bind(stageId),
    env.DB.prepare(`SELECT si.image_id AS imageId,i.sha256 AS sha,si.sort_order AS position FROM collection_stage_images si
      LEFT JOIN images i ON i.id=si.image_id AND i.is_deleted=0
       AND i.content_type IN ('image/jpeg','image/png','image/gif','image/webp')
      WHERE si.stage_id=? ORDER BY si.sort_order`).bind(stageId),
  ]);
  const stage = metadata.results[0] as StageRow | undefined;
  if (!stage) throw new Error('Article stage is missing');
  const article = JSON.parse(stage.articleJson) as ParsedArticle;
  const images = links.results as ImageRow[];
  if (images.length !== article.imageUrls.length || images.some((image) => !image.sha)) {
    throw new Error('Article images are incomplete');
  }
  let publishPayload: { scheduleWindowKey?: unknown } = {};
  try { publishPayload = JSON.parse(task.payload) as typeof publishPayload; } catch { /* optional for manual/legacy tasks */ }
  const scheduleWindowKey = typeof publishPayload.scheduleWindowKey === 'string' ? publishPayload.scheduleWindowKey : undefined;
  const version = await sha256Hex(JSON.stringify([article, images.map(({ sha }) => sha)]));
  const prior = await env.DB.prepare('SELECT content_hash AS contentHash FROM articles WHERE source_id=? AND source_article_id=?')
    .bind(stage.sourceId, article.sourceArticleId).first<{ contentHash: string }>();
  const isNewArticle = !prior;
  const isUpdatedArticle = Boolean(prior && prior.contentHash !== version);
  const now = clock().toISOString();
  const owner = taskOwner(task, now);
  const identity = [stage.sourceId, article.sourceArticleId] as const;
  const changed = `NOT EXISTS (
    SELECT 1 FROM sync_changes sc JOIN articles prior ON prior.id=sc.entity_id
    WHERE prior.source_id=? AND prior.source_article_id=? AND sc.entity_type='article'
      AND sc.operation='upsert' AND sc.content_version=?
  )`;
  const edited = [...identity, version] as const;
  const articleRow = 'SELECT id FROM articles WHERE source_id=? AND source_article_id=? AND content_hash=?';
  // Validate the image references again in the write transaction, fencing every write behind this claim.
  const publishing = `EXISTS (SELECT 1 FROM collection_tasks
    WHERE id=? AND lease_token=? AND status='running' AND lease_expires_at>? AND progress='publishing')`;
  const statements: D1PreparedStatement[] = [
    env.DB.prepare(`UPDATE collection_tasks SET progress='publishing'
      WHERE id=? AND lease_token=? AND status='running' AND lease_expires_at>?
        AND EXISTS (SELECT 1 FROM collection_article_stage WHERE task_id=?)
        AND (SELECT COUNT(*) FROM collection_stage_images WHERE stage_id=?)=?
        AND NOT EXISTS (
          SELECT 1 FROM collection_stage_images si LEFT JOIN images i ON i.id=si.image_id AND i.is_deleted=0
            AND i.content_type IN ('image/jpeg','image/png','image/gif','image/webp')
          WHERE si.stage_id=? AND i.id IS NULL
        )`).bind(...owner, stageId, stageId, images.length, stageId),
  ];
  if (article.archiveDate) {
    statements.push(env.DB.prepare(`INSERT INTO archives(archive_date,lottery_id,expires_at,updated_at)
      SELECT ?,?,?,? WHERE ${publishing} ON CONFLICT(archive_date) DO NOTHING`)
      .bind(article.archiveDate, LOTTERY_ID, `${article.archiveDate}T23:59:59+08:00`, now, ...owner));
  }
  statements.push(
    env.DB.prepare(`INSERT INTO articles(lottery_id,source_id,source_column_id,category_id,archive_date,issue_no,source_article_id,title,body_html,body_text,
      source_url,published_at,collected_at,updated_at,content_hash,review_status,is_prediction)
      SELECT ?,?,(SELECT column_id FROM collection_tasks WHERE id=?),(SELECT id FROM categories WHERE slug=?),?,?,?,?,?,?,?,?,?,?,?,?,?
      WHERE ${publishing} AND ${changed}
      ON CONFLICT(source_id,source_article_id) DO UPDATE SET
        lottery_id=excluded.lottery_id,source_column_id=excluded.source_column_id,category_id=excluded.category_id,archive_date=excluded.archive_date,
        issue_no=excluded.issue_no,title=excluded.title,body_html=excluded.body_html,body_text=excluded.body_text,
        source_url=excluded.source_url,published_at=excluded.published_at,updated_at=excluded.updated_at,
        content_hash=excluded.content_hash,review_status=excluded.review_status,is_prediction=excluded.is_prediction
      WHERE articles.content_hash<>excluded.content_hash`)
      .bind(article.lotteryId ?? null, stage.sourceId, stageId, article.categorySlug, article.archiveDate ?? null,
        article.issueNo ?? null, article.sourceArticleId, article.title, article.bodyHtml, article.bodyText,
        article.sourceUrl, article.publishedDate ?? null, now, now, version, article.reviewStatus,
        article.isPrediction ? 1 : 0, ...owner, ...edited),
    env.DB.prepare(`DELETE FROM article_images WHERE article_id=(${articleRow}) AND ${publishing} AND ${changed}`)
      .bind(...edited, ...owner, ...edited),
    env.DB.prepare(`INSERT INTO article_images(article_id,image_id,sort_order)
      SELECT a.id,i.image_id,MIN(i.sort_order) FROM (${articleRow}) a JOIN collection_stage_images i
      WHERE i.stage_id=? AND ${publishing} AND ${changed} GROUP BY a.id,i.image_id`)
      .bind(...edited, stageId, ...owner, ...edited),
    env.DB.prepare(`INSERT INTO sync_changes(entity_type,entity_id,archive_date,operation,payload_json,created_at,content_version)
      SELECT 'article',a.id,a.archive_date,'upsert',?,?,? FROM articles a
      WHERE a.source_id=? AND a.source_article_id=? AND a.content_hash=? AND ${publishing}
      ON CONFLICT DO NOTHING`)
      .bind(JSON.stringify({ title: article.title, issueNo: article.issueNo }), now, version, ...edited, ...owner),
    env.DB.prepare(`DELETE FROM collection_article_stage WHERE task_id=? AND ${publishing}`).bind(stageId, ...owner),
    finishTask(env, task, now, 'complete', 'publishing'),
  );
  const results = await env.DB.batch(statements);
  if (results.at(-1)?.meta.changes !== 1) throw new Error('Publication lost its lease or image references');
  if (scheduleWindowKey) {
    const noUpdate = !isNewArticle && !isUpdatedArticle;
    await env.DB.prepare(`UPDATE collection_schedule_runs SET status=?,candidate_count=candidate_count+1,
      new_article_count=new_article_count+?,existing_article_count=existing_article_count+?,
      updated_article_count=updated_article_count+?,skipped_count=skipped_count+?,
      new_image_count=new_image_count+?,checked_at=? WHERE window_key=?`)
      .bind(noUpdate ? 'no_update' : 'checked', isNewArticle ? 1 : 0, isNewArticle ? 0 : 1,
        isUpdatedArticle ? 1 : 0, noUpdate ? 1 : 0, images.length, now, scheduleWindowKey).run();
  }
}
