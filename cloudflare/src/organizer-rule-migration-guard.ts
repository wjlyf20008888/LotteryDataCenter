/** Old 0035 rule triggers perform a history scan once per changed row.
 * Block rule writes until 0042 has removed them. Other cache triggers remain. */
export async function assertOrganizerRuleTriggerMigration(db: D1Database): Promise<void> {
  const trigger = await db.prepare(`SELECT name FROM sqlite_master
    WHERE type='trigger' AND name GLOB 'draw_cache_article_organizer_rule*' LIMIT 1`).first();
  if (trigger) throw new Error('规则保存已暂停，请先完成 Preview 数据库 0042 迁移。');
}
