import type { Env } from './domain';
import { recognizeOrganizerRuleShape } from './article-organizer-rule-recognition';
import { hasOrganizerClosureView } from './organizer-closure-visibility';

export interface LegacyOrganizerRuleReviewOptions {
  afterSeriesId?: number;
  limit?: number;
  actor?: string;
}

export interface LegacyOrganizerRuleReviewResult {
  scanned: number;
  updated: number;
  skipped: number;
  nextCursor: number | null;
  hasMore: boolean;
}

// Only these historical conversion-pending reasons establish the intended
// identification. Conflicts and other review reasons must remain untouched.
const legacyReason = (s: string) => `(
  (${s}.gameplay='前后肖' AND ${s}.reason='前后肖规则未核验') OR
  (${s}.gameplay='号码段' AND ${s}.reason='号码段映射规则未核验') OR
  (${s}.gameplay='生肖号码组合' AND ${s}.reason='生肖与号码组合规则未核验'))`;

const base = (s: string, closure: boolean) => `${s}.recognition_status='pending_review'
  AND ${s}.is_ready=0 AND ${legacyReason(s)} ${closure ? `
  AND NOT EXISTS (SELECT 1 FROM article_organizer_closure_hidden_series h WHERE h.duplicate_id=${s}.id)` : ''}`;

// Compare the exact evidence read by the recognizer, plus identity and
// versions, inside the write. A changed article or record invalidates the CAS.
const snapshot = `json_array(
  s.id,s.source_id,s.column_id,s.series_key,s.raw_title,s.normalized_title,s.gameplay,s.sub_play,
  s.direction,s.recognition_status,s.reason,s.current_article_id,s.first_issue,s.last_issue,
  s.window_span,s.real_count,s.gap_count,s.is_ready,s.frequency_json,s.raw_article_deleted,s.updated_at,
  r.id,r.series_id,r.issue_no,r.issue_key,r.issue_epoch,r.issue_year,r.article_id,r.mark,r.missing_kind,
  r.numbers_json,r.pick_text,r.source_label,r.verification_status,r.verified_hit_count,r.evidence_json,r.updated_at,
  a.id,a.source_id,a.source_column_id,a.issue_no,a.is_prediction,a.is_deleted,a.content_hash,a.updated_at)`;

function evidenceQuery(closure: boolean): string {
  const frequency = `CASE WHEN json_valid(s.frequency_json) THEN s.frequency_json ELSE 'null' END`;
  const item = `CASE WHEN f.type='object' THEN f.value ELSE '{}' END`;
  return `SELECT s.id,s.gameplay,s.direction,s.reason,r.id AS record_id,r.source_label,r.pick_text,
    s.updated_at,${snapshot} AS snapshot
    FROM article_organizer_series s
    JOIN articles a ON a.id=s.current_article_id AND a.source_id=s.source_id AND a.source_column_id=s.column_id
      AND a.is_prediction=1 AND a.is_deleted=0
    JOIN article_organizer_records r ON r.series_id=s.id AND r.article_id=a.id
      AND r.issue_no=a.issue_no AND r.mark='prediction' AND r.numbers_json='[]'
      AND r.verification_status<>'conflict'
    WHERE ${base('s', closure)} AND s.raw_article_deleted=0
      AND length(trim(r.source_label))>0 AND length(trim(r.pick_text))>0
      AND (SELECT count(*) FROM article_organizer_records x
        WHERE x.series_id=s.id AND x.article_id=a.id AND x.mark='prediction')=1
      AND NOT EXISTS (SELECT 1 FROM article_organizer_records x
        WHERE x.series_id=s.id AND x.issue_no=r.issue_no AND x.mark='conflict')
      AND json_type(${frequency})='array'
      AND NOT EXISTS (SELECT 1 FROM json_each(${frequency}) f WHERE f.type<>'object'
        OR json_type(${item},'$.count') IS NOT 'integer' OR json_extract(${item},'$.count')<>0)
      AND NOT EXISTS (SELECT 1 FROM article_organizer_frequency f WHERE f.series_id=s.id AND f.count IS NOT 0)
      ${closure ? `AND NOT EXISTS (SELECT 1 FROM article_organizer_closure_operations o
        WHERE (o.target_id=s.id OR o.duplicate_id=s.id) AND o.state IN ('preparing','active','stale','rolling_back'))` : ''}`;
}

interface EvidenceRow {
  id: number;
  gameplay: string;
  direction: string;
  reason: string;
  record_id: number;
  source_label: string;
  pick_text: string;
  updated_at: string;
  snapshot: string;
}

// Other-identified shapes deliberately do not resolve numbers. Their generic
// status alone can also describe a label with an arbitrary value. Require a
// literal prediction form before promoting a legacy series.
function hasLiteralEvidence(row: EvidenceRow): boolean {
  const pick = row.pick_text.normalize('NFKC').replace(/\s+/gu, '');
  const zodiac = '鼠牛虎兔龙蛇马羊猴鸡狗猪';
  if (row.gameplay === '前后肖') {
    const match = pick.match(new RegExp(`^(?:(前肖|后肖)\\+?)?([${zodiac}]+)$`, 'u'));
    const fixedLabel = row.source_label.replace(/前后生肖|前后肖/gu, '').match(/前肖|后肖/gu) ?? [];
    return !!match && fixedLabel.length <= 1 && !!(match[1] || fixedLabel[0])
      && (!match[1] || !fixedLabel[0] || match[1] === fixedLabel[0])
      && new Set(match[2]).size === match[2].length;
  }
  if (row.gameplay === '生肖号码组合') {
    const match = pick.match(new RegExp(`^([${zodiac}]+)\\+(\\d{1,2}(?:[,、.·]\\d{1,2})*)$`, 'u'));
    if (!match || new Set(match[1]).size !== match[1].length) return false;
    const numbers = match[2].split(/[,、.·]/u).map(Number);
    return numbers.every(n => n >= 1 && n <= 49) && new Set(numbers).size === numbers.length;
  }
  if (row.gameplay !== '号码段') return false;
  const range = pick.match(/^(\d{1,2})(?:(?:至|[-~—–])(\d{1,2}))?段?$/u);
  return !!range && Number(range[1]) >= 1 && Number(range[1]) <= 49
    && (range[2] == null || Number(range[2]) >= Number(range[1]) && Number(range[2]) <= 49);
}

/** Review one bounded page. The cursor is exclusive and refers to scanned
 * series, including skipped rows. No record, frequency or draw data is changed. */
export async function reviewLegacyOrganizerRules(
  env: Pick<Env, 'DB'>, options: LegacyOrganizerRuleReviewOptions = {},
): Promise<LegacyOrganizerRuleReviewResult> {
  const after = options.afterSeriesId ?? 0;
  const requested = options.limit ?? 100;
  const actor = (options.actor ?? 'admin').trim();
  if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(requested) || requested < 1
    || !actor || actor.length > 120) throw new RangeError('invalid_legacy_organizer_review_options');
  const limit = Math.min(requested, 200);
  const closure = await hasOrganizerClosureView(env.DB);
  const page = await env.DB.prepare(`SELECT s.id FROM article_organizer_series s
    WHERE s.id>? AND ${base('s', closure)} ORDER BY s.id LIMIT ?`).bind(after, limit + 1).all<{ id: number }>();
  const ids = (page.results ?? []).map(row => row.id);
  const hasMore = ids.length > limit;
  const scannedIds = ids.slice(0, limit);
  const result: LegacyOrganizerRuleReviewResult = {
    scanned: scannedIds.length, updated: 0, skipped: scannedIds.length,
    nextCursor: hasMore ? scannedIds[scannedIds.length - 1] : null, hasMore,
  };
  if (!scannedIds.length) return result;

  const query = evidenceQuery(closure);
  const evidence = await env.DB.prepare(`${query} AND s.id IN (SELECT value FROM json_each(?))`)
    .bind(JSON.stringify(scannedIds)).all<EvidenceRow>();
  const candidates = (evidence.results ?? []).filter(row => {
    if (/[?？]/u.test(row.source_label + row.pick_text) || !hasLiteralEvidence(row)) return false;
    const shape = recognizeOrganizerRuleShape(row.source_label, row.pick_text);
    return shape.status === 'recognized' && !shape.evidenceUncertain && shape.values.length > 0
      && shape.gameplay === row.gameplay && shape.direction !== '待核' && shape.direction === row.direction;
  });
  if (!candidates.length) return result;

  const statements: D1PreparedStatement[] = [];
  const now = new Date().toISOString();
  for (const row of candidates) {
    // A timestamp different from the previous version is required even when
    // the review runs in the same millisecond as the original write.
    const stamp = now === row.updated_at ? new Date(Date.parse(now) + 1).toISOString() : now;
    statements.push(env.DB.prepare(`UPDATE article_organizer_series AS target
      SET recognition_status='recognized',reason='其他已识别玩法，号码转换待确认',updated_at=?
      WHERE target.id=? AND EXISTS (SELECT 1 FROM (${query}) q WHERE q.id=target.id AND q.snapshot=?)
      RETURNING id`).bind(stamp, row.id, row.snapshot));
    // changes() refers to the immediately preceding CAS in this same atomic
    // D1 batch. Failed or stale candidates never create an audit entry.
    statements.push(env.DB.prepare(`INSERT INTO audit_logs(action,actor,target_type,target_id,detail_json,created_at)
      SELECT 'article_organizer_legacy_rule_review',?,'article_organizer_series',?,?,?
      WHERE changes()=1`).bind(actor, String(row.id), JSON.stringify({
        seriesId: row.id, recordId: row.record_id, gameplay: row.gameplay,
        from: 'pending_review', to: 'recognized', previousReason: row.reason,
      }), stamp));
  }
  const writes = await env.DB.batch(statements);
  for (let i = 0; i < writes.length; i += 2) {
    if (!writes[i].success || !writes[i + 1].success) throw new Error('legacy_organizer_review_batch_failed');
    result.updated += writes[i].results?.length ?? 0;
  }
  result.skipped = result.scanned - result.updated;
  return result;
}
