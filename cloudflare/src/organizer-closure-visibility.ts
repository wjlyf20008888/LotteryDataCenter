/** The rollback state and the alias lifetime are independent. A stale merge
 * remains an alias while the target identity and all duplicate data still
 * match the committed post-merge snapshot. Changed duplicate data is exposed
 * for review instead of being silently discarded.
 */
export async function hasOrganizerClosureView(db: Pick<D1Database, 'prepare'>): Promise<boolean> {
  const result = await db.prepare("SELECT 1 FROM sqlite_master WHERE type='view' AND name='article_organizer_closure_hidden_series'").bind().all();
  return Boolean(result.results?.length);
}

const fields = {
  series: ['id','source_id','column_id','series_key','raw_title','normalized_title','gameplay','sub_play','direction','recognition_status','reason','current_article_id','first_issue','last_issue','window_span','real_count','gap_count','is_ready','frequency_json','raw_article_deleted','updated_at'],
  records: ['id','series_id','issue_no','issue_key','issue_epoch','issue_year','article_id','mark','missing_kind','numbers_json','pick_text','source_label','verification_status','verified_hit_count','evidence_json','updated_at'],
  evidence: ['id','record_id','article_id','raw_title','pick_text','numbers_json','direction','evidence_hash','created_at'],
  snapshots: ['id','record_id','source_id','column_id','issue_key','issue_no','issue_epoch','issue_year','article_id','source_article_id','source_url','author','raw_title','body_fragment','pick_text','numbers_json','direction','evidence_hash','raw_article_deleted','captured_at'],
  frequency: ['series_id','gameplay','sub_play','direction','number','count','updated_at'],
  checks: ['record_id','lottery_id','issue_year','issue_no','draw_scope','check_status','hit_count','expected_hit_count','collection_timing','source_unverified','record_updated_at','series_updated_at','draw_updated_at','article_id','article_collected_at','article_updated_at','article_content_hash','checked_at'],
} as const;

// SQLite limits expression depth, including expressions inside correlated
// subqueries. Balanced trees keep the snapshot comparison below that limit.
function allOf(parts: readonly string[]): string {
  if (parts.length === 1) return `(${parts[0]})`;
  const middle = Math.floor(parts.length / 2);
  return `(${allOf(parts.slice(0, middle))} AND ${allOf(parts.slice(middle))})`;
}

/** SQL relation with duplicate_id, target_id and operation_id. The snapshot
 * format is the same one written by the closure merge transaction.
 */
export function durableOrganizerClosureSql(recordIds?: readonly number[], seriesIds?: readonly number[], seriesAlias?: string): string {
  if (seriesAlias !== undefined && (recordIds !== undefined || seriesIds !== undefined || !/^[a-zA-Z_][a-zA-Z0-9_]*$/u.test(seriesAlias))) {
    throw new Error('invalid_closure_series_alias');
  }
  if (recordIds?.some((id) => !Number.isSafeInteger(id) || id < 1) || (recordIds?.length ?? 0) > 100) {
    throw new Error('invalid_closure_record_ids');
  }
  // A bounded recheck only needs aliases of the requested records' series.
  // Resolve that relationship at execution time so concurrent moves remain fenced.
  if (seriesIds && (recordIds !== undefined || seriesIds.length > 100 || seriesIds.some(id => !Number.isSafeInteger(id) || id < 1))) {
    throw new Error('invalid_closure_series_scope');
  }
  const scope = seriesAlias ? `h.duplicate_id=${seriesAlias}.id` : seriesIds ? seriesIds.length ? `h.duplicate_id IN (${seriesIds.join(',')})` : '0=1'
    : recordIds === undefined ? '1=1' : recordIds.length === 0 ? '0=1'
    : `h.duplicate_id IN (SELECT series_id FROM article_organizer_records WHERE id IN (${recordIds.join(',')}))`;
  const sections = [
    ['series','article_organizer_series','c.id=dup.id',"json_extract(j.value,'$.id')=dup.id"],
    ['records','article_organizer_records','c.series_id=dup.id',"json_extract(j.value,'$.series_id')=dup.id"],
    ['evidence','article_organizer_evidence','c.record_id IN (SELECT id FROM article_organizer_records WHERE series_id=dup.id)',
      "json_extract(j.value,'$.record_id') IN (SELECT id FROM article_organizer_records WHERE series_id=dup.id)"],
    ['snapshots','article_organizer_evidence_snapshots','c.record_id IN (SELECT id FROM article_organizer_records WHERE series_id=dup.id)',
      "json_extract(j.value,'$.record_id') IN (SELECT id FROM article_organizer_records WHERE series_id=dup.id)"],
    ['frequency','article_organizer_frequency','c.series_id=dup.id',"json_extract(j.value,'$.series_id')=dup.id"],
    ['checks','article_organizer_draw_checks','c.record_id IN (SELECT id FROM article_organizer_records WHERE series_id=dup.id)',
      "json_extract(j.value,'$.record_id') IN (SELECT id FROM article_organizer_records WHERE series_id=dup.id)"],
  ] as const;
  const unchanged = allOf(sections.map(([section, table, current, saved]) => {
    const same = allOf(fields[section].map((column) => `c.${column} IS json_extract(j.value,'$.${column}')`));
    return allOf([
      `json_type(op.post_json,'$.${section}')='array'`,
      `(SELECT count(*) FROM ${table} c WHERE ${current})=
        (SELECT count(*) FROM json_each(op.post_json,'$.${section}') j WHERE ${saved})`,
      `NOT EXISTS (SELECT 1 FROM ${table} c WHERE ${current} AND NOT EXISTS (
        SELECT 1 FROM json_each(op.post_json,'$.${section}') j WHERE ${same}))`,
    ]);
  }));
  const targetIdentity = allOf(['id','source_id','column_id','series_key','normalized_title','gameplay','sub_play','direction']
    .map((column) => `target.${column} IS json_extract(j.value,'$.${column}')`));
  return `SELECT h.duplicate_id,h.target_id,h.operation_id FROM article_organizer_closure_hidden_series h
    JOIN article_organizer_closure_operations op ON op.operation_id=h.operation_id
    JOIN article_organizer_series dup ON dup.id=h.duplicate_id
    JOIN article_organizer_series target ON target.id=h.target_id
    WHERE ${scope} AND (op.state='active' OR (op.state='stale' AND op.post_json IS NOT NULL
      AND EXISTS (SELECT 1 FROM json_each(op.post_json,'$.series') j WHERE ${targetIdentity}) AND ${unchanged}))`;
}

export function visibleOrganizerSeries(alias: string, hasClosure: boolean): string {
  return hasClosure ? `NOT EXISTS (SELECT 1 FROM (${durableOrganizerClosureSql(undefined, undefined, alias)}) hidden)` : '1=1';
}
