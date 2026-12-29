import { canonicalGameplayName } from './article-organizer-rule-library';
import { planOrganizerSeriesKeyReuse, type ExistingOrganizerKeyIdentity, type OrganizerKeyEvidence } from './organizer-series-key-reuse';

type Row = Record<string, string | number | null>;
export type ClosurePair = { targetId: number; duplicateId: number };
export type ClosurePlanItem = ClosurePair & {
  planHash: string;
  copiedRecords: number;
  updatedRecords: number;
  evidenceCount: number;
  snapshotCount: number;
};
export type ClosurePlan = { items: ClosurePlanItem[]; blocked: Array<ClosurePair & { reason: string }> };
export type ClosureOperation = {
  operationId: string;
  targetId: number;
  duplicateId: number;
  state: 'active' | 'stale' | 'rolled_back';
  idempotent: boolean;
};
export type ClosureEvidenceRecord = {
  id: number;
  issueNo: number;
  issueKey: string;
  issueEpoch: number | null;
  issueYear: number | null;
  mark: string;
  verificationStatus: string;
  articleId: number | null;
  pickText: string;
  numbersJson: string;
  sourceLabel: string;
  evidenceCount: number;
  evidenceHashes: string[];
  snapshotCount: number;
  snapshotHashes: string[];
  snapshotCapturedAt: string[];
  snapshotSourceArticleIds: number[];
  snapshotUrls: string[];
};
export type ClosureSeriesEvidence = {
  id: number;
  sourceId: number;
  columnId: number;
  seriesKey: string;
  normalizedTitle: string;
  gameplay: string;
  subPlay: string;
  direction: string;
  recognitionStatus: string;
  reason: string | null;
  rawArticleDeleted: number;
  firstIssue: number;
  lastIssue: number;
  windowSpan: number;
  recordCount: number;
};
export type ClosureCandidateReview = ClosurePair & {
  classification: 'safe_duplicate' | 'manual_pending_conflict' | 'different_identity' | 'already_processed' | 'not_found' | 'unavailable';
  reviewStatus: 'eligible' | 'manual_pending' | 'not_available';
  canMerge: boolean;
  reason: string | null;
  identityComparison: {
    sameSource: boolean;
    sameColumn: boolean;
    sameNormalizedTitle: boolean;
    sameGameplay: boolean;
    sameCanonicalGameplay: boolean;
    sameSubPlay: boolean;
    sameDirection: boolean;
  } | null;
  planHash?: string;
  target: ClosureSeriesEvidence | null;
  duplicate: ClosureSeriesEvidence | null;
  records: { target: ClosureEvidenceRecord[]; duplicate: ClosureEvidenceRecord[] };
  evidenceComparison: {
    matchingSnapshotHashes: string[];
    conflictingIssueKeys: string[];
    sharedArticleObservations: number;
    recordsWithoutSnapshot: number[];
  };
};

const MAX_PAIRS = 3;
const MAX_BYTES = 400_000;
const columns = {
  series: ['id','source_id','column_id','series_key','raw_title','normalized_title','gameplay','sub_play','direction','recognition_status','reason','current_article_id','first_issue','last_issue','window_span','real_count','gap_count','is_ready','frequency_json','raw_article_deleted','updated_at'],
  records: ['id','series_id','issue_no','issue_key','issue_epoch','issue_year','article_id','mark','missing_kind','numbers_json','pick_text','source_label','verification_status','verified_hit_count','evidence_json','updated_at'],
  evidence: ['id','record_id','article_id','raw_title','pick_text','numbers_json','direction','evidence_hash','created_at'],
  snapshots: ['id','record_id','source_id','column_id','issue_key','issue_no','issue_epoch','issue_year','article_id','source_article_id','source_url','author','raw_title','body_fragment','pick_text','numbers_json','direction','evidence_hash','raw_article_deleted','captured_at'],
  frequency: ['series_id','gameplay','sub_play','direction','number','count','updated_at'],
  checks: ['record_id','lottery_id','issue_year','issue_no','draw_scope','check_status','hit_count','expected_hit_count','collection_timing','source_unverified','record_updated_at','series_updated_at','draw_updated_at','article_id','article_collected_at','article_updated_at','article_content_hash','checked_at'],
  group: ['id','source_id','column_id','series_key','normalized_title','gameplay','sub_play','direction','recognition_status','updated_at'],
  tombstones: ['series_key','source_id','column_id','deleted_at','deleted_by','reason'],
} as const;
type Section = keyof typeof columns;
type Snapshot = Record<Section, Row[]>;
type SectionQuery = { name: Section; query: string; max: number; preMax: number };
const tables: Record<Section, string> = {
  series: 'article_organizer_series', records: 'article_organizer_records',
  evidence: 'article_organizer_evidence', snapshots: 'article_organizer_evidence_snapshots',
  frequency: 'article_organizer_frequency', checks: 'article_organizer_draw_checks',
  group: 'article_organizer_series', tombstones: 'article_organizer_tombstones',
};
const knownReviewReasons = new Set([
  'scope_too_large','series_already_in_merge','series_not_found','tombstone_present','identity_mismatch',
  'identity_or_evidence_unproven','ambiguous_series','series_requires_review','window_mismatch',
  'record_conflict','window_year_unproven','invalid_numbers','invalid_evidence_json','issue_identity_conflict',
  'missing_record_has_evidence','record_value_conflict','record_evidence_conflict','evidence_hash_conflict',
  'ambiguous_window',
]);
const positive = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
function validatePair(pair: ClosurePair): void {
  if (!pair || !positive(pair.targetId) || !positive(pair.duplicateId) || pair.targetId === pair.duplicateId)
    throw new Error('invalid_pair');
}
function sectionQueries({ targetId: t, duplicateId: d }: ClosurePair): SectionQuery[] {
  const ids = `(${t},${d})`;
  const records = `SELECT id FROM article_organizer_records WHERE series_id IN ${ids}`;
  const scope = `SELECT source_id,column_id,series_key FROM article_organizer_series WHERE id IN ${ids}`;
  const group = `(q.source_id,q.column_id,q.normalized_title,q.direction)=
    (SELECT source_id,column_id,normalized_title,direction FROM article_organizer_series WHERE id=${t})`;
  const specs: Array<[Section, string, string, number, number]> = [
    ['series', `q.id IN ${ids}`, 'q.id', 2, 2],
    ['records', `q.series_id IN ${ids}`, 'q.id', 400, 200],
    ['evidence', `q.record_id IN (${records})`, 'q.id', 1000, 400],
    ['snapshots', `q.record_id IN (${records})`, 'q.id', 1000, 400],
    ['frequency', `q.series_id IN ${ids}`, 'q.series_id,q.number', 100, 100],
    ['checks', `q.record_id IN (${records})`, 'q.record_id', 400, 200],
    ['group', group, 'q.id', 100, 100],
    ['tombstones', `q.series_key IN (SELECT series_key FROM (${scope}))
      AND EXISTS (SELECT 1 FROM (${scope}) s WHERE s.source_id=q.source_id AND s.column_id=q.column_id AND s.series_key=q.series_key)`, 'q.series_key', 10, 10],
  ];
  return specs.map(([name, where, order, max, preMax]) => ({
    name, max, preMax,
    query: `SELECT json_object(${columns[name].map(c => `'${c}',q.${c}`).join(',')}) AS obj
      FROM ${tables[name]} q WHERE ${where} ORDER BY ${order} LIMIT ${max + 1}`,
  }));
}
function snapshotSql(pair: ClosurePair): string {
  return `json_object(${sectionQueries(pair).map(({ name, query }) =>
    `'${name}',json((SELECT json_group_array(json(obj)) FROM (${query})))`).join(',')})`;
}
function openSql({ targetId: t, duplicateId: d }: ClosurePair): string {
  return `SELECT count(*) FROM article_organizer_closure_operations
    WHERE state IN ('preparing','active','stale','rolling_back')
      AND (target_id IN (${t},${d}) OR duplicate_id IN (${t},${d}))`;
}
function generationSql({ targetId: t, duplicateId: d }: ClosurePair): string {
  return `SELECT count(*) FROM article_organizer_closure_operations
    WHERE target_id IN (${t},${d}) OR duplicate_id IN (${t},${d})`;
}
const byteLength = (s: string) => new TextEncoder().encode(s).length;
async function readSnapshot(db: D1Database, pair: ClosurePair) {
  validatePair(pair);
  const queries = sectionQueries(pair);
  // D1 limits compound SELECT terms. Keep each query below that limit.
  const sizes = [];
  for (let offset = 0; offset < queries.length; offset += 4) {
    const part = queries.slice(offset,offset+4);
    const result = await db.prepare(part.map(({ name, query }) =>
      `SELECT '${name}' AS name,count(*) AS n,coalesce(sum(length(CAST(obj AS BLOB))),0) AS bytes FROM (${query})`
    ).join(' UNION ALL ')).all<{ name: Section; n: number; bytes: number }>();
    sizes.push(...(result.results ?? []));
  }
  const counts = new Map(sizes.map(r => [r.name, r]));
  if (queries.some(q => !counts.has(q.name) || Number(counts.get(q.name)!.n) > q.preMax)
    || [...counts.values()].reduce((n, r) => n + Number(r.bytes), 0) > MAX_BYTES)
    throw new Error('scope_too_large');
  const row = await db.prepare(`SELECT ${snapshotSql(pair)} AS value,
    (${generationSql(pair)}) AS generation, (${openSql(pair)}) AS busy`)
    .all<{ value: string; generation: number; busy: number }>();
  const value = row.results?.[0];
  if (!value || byteLength(value.value) > MAX_BYTES) throw new Error('scope_too_large');
  const snapshot = JSON.parse(value.value) as Snapshot;
  if (queries.some(q => snapshot[q.name].length > q.preMax)) throw new Error('scope_too_large');
  return { snapshot, json: value.value, generation: Number(value.generation), busy: Number(value.busy) };
}

function seriesEvidence(row: Row, recordCount: number): ClosureSeriesEvidence {
  return {
    id: num(row, 'id'), sourceId: num(row, 'source_id'), columnId: num(row, 'column_id'),
    seriesKey: str(row, 'series_key'), normalizedTitle: str(row, 'normalized_title'),
    gameplay: str(row, 'gameplay'), subPlay: str(row, 'sub_play'), direction: str(row, 'direction'),
    recognitionStatus: str(row, 'recognition_status'), reason: row.reason === null ? null : str(row, 'reason'),
    rawArticleDeleted: num(row, 'raw_article_deleted'), firstIssue: num(row, 'first_issue'),
    lastIssue: num(row, 'last_issue'), windowSpan: num(row, 'window_span'), recordCount,
  };
}

function evidenceRecord(row: Row, snapshot: Snapshot): ClosureEvidenceRecord {
  const recordId = num(row, 'id');
  const evidence = snapshot.evidence.filter(item => num(item, 'record_id') === recordId);
  const snapshots = snapshot.snapshots.filter(item => num(item, 'record_id') === recordId);
  return {
    id: recordId, issueNo: num(row, 'issue_no'), issueKey: str(row, 'issue_key'),
    issueEpoch: row.issue_epoch === null ? null : num(row, 'issue_epoch'),
    issueYear: row.issue_year === null ? null : num(row, 'issue_year'), mark: str(row, 'mark'),
    verificationStatus: str(row, 'verification_status'), articleId: row.article_id === null ? null : num(row, 'article_id'),
    pickText: str(row, 'pick_text'), numbersJson: str(row, 'numbers_json'), sourceLabel: str(row, 'source_label'),
    evidenceCount: evidence.length,
    evidenceHashes: [...new Set(evidence.map(item => str(item, 'evidence_hash')).filter(Boolean))],
    snapshotCount: snapshots.length,
    snapshotHashes: [...new Set(snapshots.map(item => str(item, 'evidence_hash')).filter(Boolean))],
    snapshotCapturedAt: [...new Set(snapshots.map(item => str(item, 'captured_at')).filter(Boolean))],
    snapshotSourceArticleIds: [...new Set(snapshots.map(item => num(item, 'article_id')).filter(positive))],
    snapshotUrls: [...new Set(snapshots.map(item => str(item, 'source_url')).filter(Boolean))],
  };
}

function classifyReviewReason(reason: string): ClosureCandidateReview['classification'] {
  if (reason === 'series_already_in_merge') return 'already_processed';
  if (reason === 'series_not_found') return 'not_found';
  if (reason === 'scope_too_large') return 'unavailable';
  if (reason === 'identity_mismatch') return 'different_identity';
  return 'manual_pending_conflict';
}

function compareEvidence(target: ClosureEvidenceRecord[], duplicate: ClosureEvidenceRecord[]) {
  const targetHashes = new Set(target.flatMap(row => row.snapshotHashes));
  const duplicateHashes = new Set(duplicate.flatMap(row => row.snapshotHashes));
  const matchingSnapshotHashes = [...duplicateHashes].filter(hash => targetHashes.has(hash)).sort();
  const targetByIssue = new Map(target.map(row => [row.issueKey, row]));
  const conflictingIssueKeys = duplicate.filter(row => {
    const old = targetByIssue.get(row.issueKey);
    return Boolean(old && (old.pickText !== row.pickText || old.numbersJson !== row.numbersJson
      || old.issueYear !== row.issueYear || old.issueEpoch !== row.issueEpoch));
  }).map(row => row.issueKey).filter((key, index, all) => all.indexOf(key) === index).sort();
  const sharedArticleObservations = duplicate.reduce((count, row) => count + row.snapshotSourceArticleIds.filter(id =>
    target.some(old => old.issueKey === row.issueKey && old.snapshotSourceArticleIds.includes(id))).length, 0);
  return {
    matchingSnapshotHashes,
    conflictingIssueKeys,
    sharedArticleObservations,
    recordsWithoutSnapshot: [...target, ...duplicate].filter(row => row.snapshotCount === 0).map(row => row.id),
  };
}
function normalizeIdentityText(value: string): string {
  return value.normalize('NFKC').replace(/\s+/gu, '');
}
function equivalentSubPlay(a: Row, b: Row): boolean {
  const left = normalizeIdentityText(str(a, 'sub_play')), right = normalizeIdentityText(str(b, 'sub_play'));
  if (!left || !right || left === '待识别' || right === '待识别') return false;
  if (left === right) return true;
  const x = left.split('·'), y = right.split('·');
  return x.length === 2 && y.length === 2 && Boolean(x[1]) && x[1] === y[1]
    && x[0] === normalizeIdentityText(str(a, 'gameplay'))
    && y[0] === normalizeIdentityText(str(b, 'gameplay'));
}
function compareSeriesIdentity(a: Row, b: Row): NonNullable<ClosureCandidateReview['identityComparison']> {
  return {
    sameSource: a.source_id === b.source_id,
    sameColumn: a.column_id === b.column_id,
    sameNormalizedTitle: a.normalized_title === b.normalized_title,
    sameGameplay: a.gameplay === b.gameplay,
    sameCanonicalGameplay: canonicalGameplayName(str(a, 'gameplay')) === canonicalGameplayName(str(b, 'gameplay')),
    sameSubPlay: equivalentSubPlay(a, b),
    sameDirection: a.direction === b.direction,
  };
}
function structuralIdentityMatches(comparison: NonNullable<ClosureCandidateReview['identityComparison']>): boolean {
  return comparison.sameSource && comparison.sameColumn && comparison.sameNormalizedTitle
    && comparison.sameCanonicalGameplay && comparison.sameSubPlay && comparison.sameDirection;
}
function recordConflictReason(target: ClosureEvidenceRecord[], duplicate: ClosureEvidenceRecord[]): string | null {
  const targetByIssue = new Map(target.map(row => [row.issueKey, row]));
  for (const row of duplicate) {
    const old = targetByIssue.get(row.issueKey);
    if (old && (old.issueNo !== row.issueNo || old.issueYear !== row.issueYear || old.issueEpoch !== row.issueEpoch
      || old.pickText !== row.pickText || old.numbersJson !== row.numbersJson)) return 'record_value_conflict';
  }
  const targetHashes = new Set(target.flatMap(row => row.snapshotHashes));
  const duplicateHashes = new Set(duplicate.flatMap(row => row.snapshotHashes));
  if ([...targetHashes].some(hash => duplicateHashes.has(hash))) return null;
  if (target.some(row => row.issueKey && duplicate.some(other => other.issueKey === row.issueKey
    && row.snapshotCount > 0 && other.snapshotCount > 0))) return 'record_evidence_conflict';
  return null;
}
async function hash(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(bytes)].map(n => n.toString(16).padStart(2, '0')).join('');
}
const str = (r: Row, key: string) => String(r[key] ?? '');
const num = (r: Row, key: string) => Number(r[key] ?? 0);
function numbers(row: Row): number[] {
  let value: unknown;
  try { value = JSON.parse(str(row, 'numbers_json')); } catch { throw new Error('invalid_numbers'); }
  if (!Array.isArray(value) || value.some(n => !positive(n) || n > 49) || new Set(value).size !== value.length)
    throw new Error('invalid_numbers');
  return value as number[];
}
function objectJson(value: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch { /* rejected below */ }
  throw new Error('invalid_evidence_json');
}
function recordEvidenceIds(row: Row): number[] {
  const value = objectJson(str(row, 'evidence_json')).evidenceArticleIds;
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some(n => !positive(n))) throw new Error('invalid_evidence_json');
  return value as number[];
}
function identity(series: Row, snap: Snapshot): ExistingOrganizerKeyIdentity {
  const records = snap.records.filter(r => num(r,'series_id') === num(series,'id'));
  const evidence: OrganizerKeyEvidence[] = [];
  for (const r of records) {
    const common = { issueKey: str(r,'issue_key'), pickText: str(r,'pick_text'),
      sourceLabel: str(r,'source_label'), direction: str(series,'direction'),
      conflict: r.mark === 'conflict' || r.verification_status === 'conflict' };
    evidence.push({ ...common, articleId: null });
    for (const e of snap.evidence.filter(e => num(e,'record_id') === num(r,'id'))) {
      evidence.push({ ...common, articleId: null, pickText: str(e,'pick_text'),
        direction: str(e,'direction'), conflict: common.conflict || e.numbers_json !== r.numbers_json });
    }
    for (const e of snap.snapshots.filter(e => num(e,'record_id') === num(r,'id'))) {
      const valid = e.source_id === series.source_id && e.column_id === series.column_id
        && e.issue_key === r.issue_key && e.issue_no === r.issue_no
        && e.issue_year === r.issue_year && e.issue_epoch === r.issue_epoch
        && e.pick_text === r.pick_text && e.numbers_json === r.numbers_json && e.direction === series.direction;
      evidence.push({ ...common, articleId: valid && positive(e.article_id)
        ? e.article_id : null, pickText: str(e,'pick_text'), direction: str(e,'direction'),
        conflict: common.conflict || !valid });
    }
  }
  return { id: num(series,'id'), sourceId: num(series,'source_id'), columnId: num(series,'column_id'),
    seriesKey: str(series,'series_key'), normalizedTitle: str(series,'normalized_title'),
    gameplay: str(series,'gameplay'), subPlay: str(series,'sub_play'), direction: str(series,'direction'),
    recognitionStatus: str(series,'recognition_status'), evidence };
}
function exactIdentity(a: ExistingOrganizerKeyIdentity, b: ExistingOrganizerKeyIdentity): boolean {
  const clean = (s: string) => s.normalize('NFKC').replace(/\s+/gu, '');
  const flat = (s: string) => clean(s).replace(/[碼玛瑪]/g,'码').replace(/殺/g,'杀').replace(/俏/g,'肖')
    .replace(/頭/g,'头').replace(/單/g,'单').replace(/雙/g,'双')
    .replace(/[龍馬雞豬]/g,c => '龙马鸡猪'['龍馬雞豬'.indexOf(c)]).replace(/[\p{P}\p{S}㊣]/gu,'');
  const parts = a.seriesKey.split('|'), qualifiers = parts.slice(3,-2);
  const validQualifiers = qualifiers.length === 0
    || (qualifiers.length === 1 && /^(?:author|label):.+$/u.test(qualifiers[0]))
    || (qualifiers.length === 2 && /^author:.+$/u.test(qualifiers[0]) && /^label:.+$/u.test(qualifiers[1]));
  if (parts.length < 5 || parts.length > 7 || !validQualifiers || parts[0] !== String(a.sourceId)
    || parts[1] !== String(a.columnId) || parts[2] !== flat(a.normalizedTitle)
    || !parts.at(-2) || flat(canonicalGameplayName(parts.at(-2)!)) !== flat(canonicalGameplayName(a.gameplay))
    || parts.at(-1) !== a.direction || !a.subPlay || a.subPlay === '待识别') return false;
  if (a.sourceId !== b.sourceId || a.columnId !== b.columnId || a.seriesKey !== b.seriesKey
    || a.normalizedTitle !== b.normalizedTitle || a.gameplay !== b.gameplay || a.subPlay !== b.subPlay
    || a.direction !== b.direction || !['正选','排除','不中'].includes(a.direction)
    || a.recognitionStatus !== 'recognized' || b.recognitionStatus !== 'recognized') return false;
  const index = (e: readonly OrganizerKeyEvidence[]) => {
    const picks = new Map<string,string>(), units = new Set<string>();
    for (const r of e) {
      if (r.conflict || r.direction !== a.direction) return null;
      if (!r.pickText) continue;
      const pick = clean(r.pickText);
      if (!r.issueKey || (picks.has(r.issueKey) && picks.get(r.issueKey) !== pick)) return null;
      picks.set(r.issueKey,pick);
      if (positive(r.articleId) && clean(r.sourceLabel))
        units.add(JSON.stringify([r.articleId,r.issueKey,pick,clean(r.sourceLabel)]));
    }
    return { picks, units };
  };
  const x = index(a.evidence), y = index(b.evidence);
  return Boolean(x && y && [...y.picks].every(([k,v]) => !x.picks.has(k) || x.picks.get(k) === v)
    && [...y.units].some(u => x.units.has(u)));
}
function sameIdentity(a: ExistingOrganizerKeyIdentity, b: ExistingOrganizerKeyIdentity): boolean {
  if (a.seriesKey === b.seriesKey) return exactIdentity(a,b);
  const plan = (incoming: ExistingOrganizerKeyIdentity, existing: ExistingOrganizerKeyIdentity) =>
    planOrganizerSeriesKeyReuse([incoming], [existing], [], canonicalGameplayName).length === 1;
  return plan(a,b) || plan(b,a);
}
type Prepared = { item: ClosurePlanItem; updates: Row[]; snapshotUpdates: Row[]; metadata: Row; json: string; generation: number };
function prepare(pair: ClosurePair, read: Awaited<ReturnType<typeof readSnapshot>>): Omit<Prepared,'item'> & { counts: Omit<ClosurePlanItem,keyof ClosurePair|'planHash'> } {
  const { snapshot: s } = read;
  if (read.busy) throw new Error('series_already_in_merge');
  const target = s.series.find(r => r.id === pair.targetId), duplicate = s.series.find(r => r.id === pair.duplicateId);
  if (!target || !duplicate) throw new Error('series_not_found');
  if (s.tombstones.length) throw new Error('tombstone_present');
  const identityComparison = compareSeriesIdentity(target, duplicate);
  if (!structuralIdentityMatches(identityComparison))
    throw new Error('identity_mismatch');
  const a = identity(target,s), b = identity(duplicate,s);
  // An identical source observation proves duplication without asserting a year.
  const sameObservation = (x: Row, y: Row) => positive(x.article_id) && Boolean(x.evidence_hash)
    && ['source_id','column_id','issue_key','issue_no','issue_epoch','issue_year','article_id',
      'source_article_id','source_url','raw_title','body_fragment','pick_text','numbers_json','direction','evidence_hash']
      .every(k => x[k] === y[k]);
  const trIds = new Set(s.records.filter(r => r.series_id === target.id).map(r => r.id));
  const drIds = new Set(s.records.filter(r => r.series_id === duplicate.id).map(r => r.id));
  if (!s.snapshots.some(x => trIds.has(x.record_id) && s.snapshots.some(y => drIds.has(y.record_id) && sameObservation(x,y))))
    throw new Error('identity_or_evidence_unproven');
  if (!sameIdentity(a,b)) {
    const reason = recordConflictReason(
      s.records.filter(r => r.series_id === target.id).map(r => evidenceRecord(r,s)),
      s.records.filter(r => r.series_id === duplicate.id).map(r => evidenceRecord(r,s)),
    );
    throw new Error(reason ?? 'identity_or_evidence_unproven');
  }
  const base = (key: string) => JSON.stringify(key.split('|').slice(0,-2));
  const competing = s.group.filter(r => r.id !== target.id && r.id !== duplicate.id
    && base(str(r,'series_key')) === base(a.seriesKey)
    && canonicalGameplayName(str(r,'gameplay')) === canonicalGameplayName(a.gameplay));
  if (competing.length) throw new Error('ambiguous_series');
  if (target.reason || duplicate.reason || target.raw_article_deleted || duplicate.raw_article_deleted)
    throw new Error('series_requires_review');
  // Preserve the target's current window. Legacy issue numbers do not establish a year.
  const first = num(target,'first_issue'), last = num(target,'last_issue'), span = num(target,'window_span');
  if (!first || last < first || span < 1 || span > 10 || last - first + 1 !== span
  ) throw new Error('window_mismatch');
  const tr = s.records.filter(r => r.series_id === target.id);
  const dr = s.records.filter(r => r.series_id === duplicate.id);
  const merged = new Map(tr.map(r => [str(r,'issue_key'), { ...r }]));
  const updates: Row[] = [];
  const snapshotUpdates: Row[] = [];
  let copiedRecords = 0, windowChanged = false;
  const equal = (x: Row,y: Row,keys: string[]) => keys.every(k => x[k] === y[k]);
  for (const r of [...tr,...dr]) {
    if (!['prediction','observed','missing','unverified'].includes(str(r,'mark')) || r.verification_status === 'conflict')
      throw new Error('record_conflict');
    numbers(r); recordEvidenceIds(r);
  }
  const currentAnchor = tr.find(r => r.issue_no === last && r.mark === 'prediction' && positive(r.issue_year));
  const provenInWindow = (r: Row) => Boolean(currentAnchor && positive(r.issue_year)
    && r.issue_year === currentAnchor.issue_year && num(r,'issue_no') >= first && num(r,'issue_no') <= last);
  const inWindow = (r: Row) => num(r,'issue_no') >= first && num(r,'issue_no') <= last;
  const matchingObservation = (x: Row, y: Row) => s.snapshots.some(a => a.record_id === x.id
    && s.snapshots.some(b => b.record_id === y.id && sameObservation(a,b)));
  for (const r of dr) {
    const key = str(r,'issue_key'), old = merged.get(key);
    // Different legacy keys with the same issue number cannot be reconciled
    // without a year on both records.
    if (!old && tr.some(t => t.issue_no === r.issue_no && t.issue_key !== r.issue_key
      && (!positive(t.issue_year) || !positive(r.issue_year) || t.issue_year === r.issue_year)))
      throw new Error('issue_identity_conflict');
    if (!old) {
      if (inWindow(r) && !provenInWindow(r)) throw new Error('window_year_unproven');
      if (inWindow(r)) windowChanged = true;
      merged.set(key,{ ...r }); copiedRecords++; continue;
    }
    if (!equal(old,r,['issue_no','issue_year','issue_epoch'])) throw new Error('issue_identity_conflict');
    if (old.mark === 'missing' || r.mark === 'missing') {
      const missing = old.mark === 'missing' ? old : r;
      if ([...s.evidence,...s.snapshots,...s.checks].some(e => e.record_id === missing.id))
        throw new Error('missing_record_has_evidence');
      if (old.mark === 'missing' && r.mark !== 'missing') {
        if (inWindow(r) && !provenInWindow(r)) throw new Error('window_year_unproven');
        const update = { ...r, id: old.id, series_id: target.id };
        if (inWindow(r)) windowChanged = true;
        updates.push(update); merged.set(key,update);
      }
      continue;
    }
    if (!equal(old,r,['numbers_json','pick_text'])
      || (old.source_label !== r.source_label && !matchingObservation(old,r))) throw new Error('record_value_conflict');
    // A prior prediction may subsequently be observed. Keep the target's status.
    if ((!positive(old.issue_year) || !positive(r.issue_year)) && !matchingObservation(old,r))
      throw new Error('issue_identity_conflict');
    const x = objectJson(str(old,'evidence_json')), y = objectJson(str(r,'evidence_json'));
    const { evidenceArticleIds: _x, ...xx } = x, { evidenceArticleIds: _y, ...yy } = y;
    if (JSON.stringify(xx) !== JSON.stringify(yy)) throw new Error('record_evidence_conflict');
    const ids = [...new Set([...recordEvidenceIds(old),...recordEvidenceIds(r)])].sort((m,n) => m-n);
    if (JSON.stringify(ids) !== JSON.stringify(recordEvidenceIds(old))) {
      const update = { ...old, evidence_json: JSON.stringify({ ...x, evidenceArticleIds: ids }) };
      updates.push(update); merged.set(key,update);
    }
  }
  // A matching hash must describe the same durable evidence. The original
  // timestamps are significant for draw timing and cannot be substituted.
  const sourceToKey = new Map(s.records.map(r => [r.id, str(r,'issue_key')]));
  for (const section of ['evidence','snapshots'] as const) {
    const targetRows = s[section].filter(e => tr.some(r => r.id === e.record_id));
    const sourceRows = s[section].filter(e => dr.some(r => r.id === e.record_id));
    for (const e of sourceRows) {
      const key = sourceToKey.get(e.record_id);
      const collisions = targetRows.filter(x => sourceToKey.get(x.record_id) === key
        && x.evidence_hash === e.evidence_hash && (section === 'snapshots' || x.article_id === e.article_id));
      const fields = columns[section].filter(k => k !== 'id' && k !== 'record_id' && k !== 'created_at' && k !== 'captured_at');
      if (collisions.some(x => fields.some(k => x[k] !== e[k]))) throw new Error('evidence_hash_conflict');
      if (section === 'snapshots') for (const x of collisions) {
        if (x.captured_at === e.captured_at) continue;
        const iso = (v: string | number | null) => typeof v === 'string'
          && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(v) && Number.isFinite(Date.parse(v));
        if (!iso(x.captured_at) || !iso(e.captured_at)) throw new Error('evidence_hash_conflict');
        if (Date.parse(String(e.captured_at)) < Date.parse(String(x.captured_at)))
          snapshotUpdates.push({ ...x, captured_at: e.captured_at });
      }
    }
  }
  const window = [...merged.values()].filter(r => inWindow(r) && (tr.some(t => t.id === r.id) || provenInWindow(r)));
  if (windowChanged && window.some(r => !provenInWindow(r))) throw new Error('window_year_unproven');
  if (new Set(window.map(r => r.issue_no)).size !== window.length || window.length > span)
    throw new Error('ambiguous_window');
  const real = window.filter(r => r.mark !== 'missing').length, gap = window.length - real;
  const current = window.find(r => r.issue_no === last && r.mark === 'prediction' && numbers(r).length > 0);
  const currentNumbers = new Set(current ? numbers(current) : []);
  const freq = Array.from({ length: 49 }, (_, i) => ({ number: i+1,
    count: Number(currentNumbers.has(i+1)) }))
    .sort((x,y) => y.count-x.count || x.number-y.number);
  // Historical copies do not change the target's current window or frequency.
  // In particular, legacy rows without a proven year cannot promote readiness.
  const metadata: Row = windowChanged ? {
    current_article_id: current?.article_id ?? target.current_article_id,
    first_issue: first, last_issue: last, window_span: span, real_count: real, gap_count: gap,
    is_ready: span === 10 && real === 10 && current?.article_id != null ? 1 : 0,
    frequency_json: JSON.stringify(freq), keep_frequency: 0
  } : {
    current_article_id: target.current_article_id, first_issue: first, last_issue: last,
    window_span: span, real_count: target.real_count, gap_count: target.gap_count,
    is_ready: target.is_ready, frequency_json: target.frequency_json, keep_frequency: 1
  };
  const copiedEvidence = s.evidence.filter(e => dr.some(r => r.id === e.record_id)).length;
  const copiedSnapshots = s.snapshots.filter(e => dr.some(r => r.id === e.record_id)).length;
  return { updates, snapshotUpdates, metadata, json: read.json, generation: read.generation,
    counts: { copiedRecords, updatedRecords: updates.length, evidenceCount: copiedEvidence, snapshotCount: copiedSnapshots } };
}
async function prepareItem(db: D1Database, pair: ClosurePair): Promise<Prepared> {
  const read = await readSnapshot(db,pair), p = prepare(pair,read);
  const planHash = await hash(JSON.stringify(['organizer-closure-v1',pair.targetId,pair.duplicateId,p.generation,read.json]));
  return { ...p, item: { ...pair, ...p.counts, planHash } };
}

/** Read-only. At most three explicitly selected pairs per request. */
export async function planOrganizerClosureMerge(db: D1Database, pairs: readonly ClosurePair[]): Promise<ClosurePlan> {
  if (!Array.isArray(pairs) || pairs.length < 1 || pairs.length > MAX_PAIRS) throw new Error('invalid_batch_size');
  const used = new Set<number>();
  for (const pair of pairs) {
    validatePair(pair);
    if (used.has(pair.targetId) || used.has(pair.duplicateId)) throw new Error('overlapping_pairs');
    used.add(pair.targetId); used.add(pair.duplicateId);
  }
  const result: ClosurePlan = { items: [], blocked: [] };
  for (const pair of pairs) {
    try { result.items.push((await prepareItem(db,pair)).item); }
    catch (error) {
      // SQL/schema failures must surface rather than masquerade as a rejected candidate.
      const reason = error instanceof Error ? error.message : '';
      if (!/^(scope_too_large|series_already_in_merge|series_not_found|tombstone_present|identity_mismatch|identity_or_evidence_unproven|ambiguous_series|series_requires_review|window_mismatch|record_conflict|window_year_unproven|invalid_numbers|invalid_evidence_json|issue_identity_conflict|missing_record_has_evidence|record_value_conflict|record_evidence_conflict|evidence_hash_conflict|ambiguous_window)$/.test(reason)) throw error;
      result.blocked.push({ ...pair, reason });
    }
  }
  return result;
}

/**
 * Read-only evidence review. This deliberately returns a manual-pending
 * classification for every unsafe pair. It never writes a review flag, changes
 * visibility, or creates a merge operation. The database already preserves an
 * unmerged conflict as the durable pending state until an administrator makes
 * a separate decision.
 */
export async function reviewOrganizerClosureCandidate(
  db: D1Database, pair: ClosurePair,
): Promise<ClosureCandidateReview> {
  validatePair(pair);
  let read: Awaited<ReturnType<typeof readSnapshot>>;
  try {
    read = await readSnapshot(db, pair);
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'review_unavailable';
    if (!knownReviewReasons.has(reason)) throw error;
    return {
      ...pair,
      classification: classifyReviewReason(reason),
      reviewStatus: reason === 'series_not_found' || reason === 'scope_too_large' ? 'not_available' : 'manual_pending',
      canMerge: false,
      reason,
      identityComparison: null,
      target: null,
      duplicate: null,
      records: { target: [], duplicate: [] },
      evidenceComparison: { matchingSnapshotHashes: [], conflictingIssueKeys: [], sharedArticleObservations: 0, recordsWithoutSnapshot: [] },
    };
  }
  const targetRow = read.snapshot.series.find(row => num(row, 'id') === pair.targetId);
  const duplicateRow = read.snapshot.series.find(row => num(row, 'id') === pair.duplicateId);
  const targetRecords = read.snapshot.records.filter(row => num(row, 'series_id') === pair.targetId).map(row => evidenceRecord(row, read.snapshot));
  const duplicateRecords = read.snapshot.records.filter(row => num(row, 'series_id') === pair.duplicateId).map(row => evidenceRecord(row, read.snapshot));
  const base = {
    ...pair,
    target: targetRow ? seriesEvidence(targetRow, targetRecords.length) : null,
    duplicate: duplicateRow ? seriesEvidence(duplicateRow, duplicateRecords.length) : null,
    records: { target: targetRecords, duplicate: duplicateRecords },
    evidenceComparison: compareEvidence(targetRecords, duplicateRecords),
  };
  try {
    const prepared = prepare(pair, read);
    const planHash = await hash(JSON.stringify(['organizer-closure-v1', pair.targetId, pair.duplicateId, read.generation, read.json]));
    return {
      ...base,
      classification: 'safe_duplicate', reviewStatus: 'eligible', canMerge: true, reason: null, planHash,
      identityComparison: targetRow && duplicateRow ? compareSeriesIdentity(targetRow, duplicateRow) : null,
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'review_unavailable';
    if (!knownReviewReasons.has(reason)) throw error;
    return {
      ...base,
      classification: classifyReviewReason(reason),
      reviewStatus: reason === 'series_not_found' || reason === 'scope_too_large' ? 'not_available' : 'manual_pending',
      canMerge: false,
      reason,
      identityComparison: targetRow && duplicateRow ? compareSeriesIdentity(targetRow, duplicateRow) : null,
    };
  }
}

/** Read-only review for a bounded set of non-overlapping candidate pairs. */
export async function reviewOrganizerClosureCandidates(
  db: D1Database, pairs: readonly ClosurePair[],
): Promise<ClosureCandidateReview[]> {
  if (!Array.isArray(pairs) || pairs.length < 1 || pairs.length > MAX_PAIRS) throw new Error('invalid_batch_size');
  const used = new Set<number>();
  for (const pair of pairs) {
    validatePair(pair);
    if (used.has(pair.targetId) || used.has(pair.duplicateId)) throw new Error('overlapping_pairs');
    used.add(pair.targetId); used.add(pair.duplicateId);
  }
  const result: ClosureCandidateReview[] = [];
  for (const pair of pairs) result.push(await reviewOrganizerClosureCandidate(db, pair));
  return result;
}

type OperationRow = { operation_id: string; target_id: number; duplicate_id: number; state: ClosureOperation['state']; plan_hash: string };
function operationResult(row: OperationRow, idempotent: boolean): ClosureOperation {
  if (!['active','stale','rolled_back'].includes(row.state)) throw new Error('operation_not_ready');
  return { operationId: row.operation_id, targetId: row.target_id, duplicateId: row.duplicate_id, state: row.state, idempotent };
}
async function findOperation(db: D1Database, field: 'plan_hash' | 'operation_id', value: string) {
  const rows = await db.prepare(`SELECT operation_id,target_id,duplicate_id,state,plan_hash
    FROM article_organizer_closure_operations WHERE ${field}=?`).bind(value).all<OperationRow>();
  return rows.results?.[0] ?? null;
}
const jsonPath = (alias: string, field: string) => `json_extract(${alias}.value,'$.${field}')`;

/**
 * Execute one reviewed pair. D1 batch is one transaction. The first statement
 * rejects any changed input, tombstone, competing identity or overlapping
 * operation. The backup is committed in the same transaction as the copies.
 */
export async function executeOrganizerClosureMerge(
  db: D1Database, request: ClosurePair & { planHash: string },
): Promise<ClosureOperation> {
  validatePair(request);
  if (!/^[a-f0-9]{64}$/.test(request.planHash)) throw new Error('invalid_plan_hash');
  const previous = await findOperation(db,'plan_hash',request.planHash);
  if (previous) {
    if (previous.target_id !== request.targetId || previous.duplicate_id !== request.duplicateId)
      throw new Error('plan_pair_mismatch');
    return operationResult(previous,true);
  }
  const p = await prepareItem(db,request);
  if (p.item.planHash !== request.planHash) throw new Error('plan_changed');
  const operationId = crypto.randomUUID(), now = new Date().toISOString();
  const { targetId: t, duplicateId: d } = request;
  const sql = (q: string, ...args: (string | number | null)[]) => db.prepare(q).bind(...args);
  const recordFields = columns.records.filter(c => c !== 'id' && c !== 'series_id');
  const seriesFields = ['current_article_id','first_issue','last_issue','window_span','real_count','gap_count','is_ready','frequency_json'];
  const statements: D1PreparedStatement[] = [
    sql(`INSERT INTO article_organizer_closure_operations
      (operation_id,plan_hash,target_id,duplicate_id,state,backup_json,created_at)
      VALUES(?,?,?,?,CASE WHEN (${snapshotSql(request)})=? AND (${generationSql(request)})=?
        AND (${openSql(request)})=0 THEN 'preparing' ELSE 'invalid' END,?,?)`,
      operationId,request.planHash,t,d,p.json,p.generation,p.json,now),
    // Existing record IDs are retained, including synthetic gaps that have
    // been filled by the duplicate. Other records are copied under new IDs.
    sql(`UPDATE article_organizer_records AS r SET
      ${recordFields.map(c => `${c}=${jsonPath('j',c)}`).join(',')},updated_at=?
      FROM json_each(?) j WHERE r.id=${jsonPath('j','id')} AND r.series_id=?`,
      now,JSON.stringify(p.updates),t),
    sql(`INSERT INTO article_organizer_records(series_id,${recordFields.join(',')})
      SELECT ?,${recordFields.map(c => `d.${c}`).join(',')}
      FROM article_organizer_records d WHERE d.series_id=?
        AND NOT EXISTS (SELECT 1 FROM article_organizer_records t WHERE t.series_id=? AND t.issue_key=d.issue_key)`,
      t,d,t),
  ];
  statements.push(sql(`UPDATE article_organizer_evidence_snapshots AS e SET captured_at=${jsonPath('j','captured_at')}
    FROM json_each(?) j WHERE e.id=${jsonPath('j','id')}`,JSON.stringify(p.snapshotUpdates)));
  for (const section of ['evidence','snapshots'] as const) {
    const fields = columns[section].filter(c => c !== 'id' && c !== 'record_id');
    const table = tables[section];
    statements.push(sql(`INSERT INTO ${table}(record_id,${fields.join(',')})
      SELECT tr.id,${fields.map(c => `e.${c}`).join(',')}
      FROM ${table} e JOIN article_organizer_records dr ON dr.id=e.record_id AND dr.series_id=?
      JOIN article_organizer_records tr ON tr.series_id=? AND tr.issue_key=dr.issue_key
      WHERE NOT EXISTS (SELECT 1 FROM ${table} old WHERE old.record_id=tr.id
        AND old.evidence_hash=e.evidence_hash ${section === 'evidence' ? 'AND old.article_id IS e.article_id' : ''})`,
      d,t));
  }
  statements.push(
    sql(`UPDATE article_organizer_series SET ${seriesFields.map(c => `${c}=?`).join(',')},updated_at=? WHERE id=?`,
      ...seriesFields.map(c => p.metadata[c] ?? null),now,t),
    ...(p.metadata.keep_frequency === 1 ? [] : [
      sql('DELETE FROM article_organizer_frequency WHERE series_id=?',t),
      sql(`INSERT INTO article_organizer_frequency(series_id,gameplay,sub_play,direction,number,count,updated_at)
        SELECT s.id,s.gameplay,s.sub_play,s.direction,json_extract(j.value,'$.number'),json_extract(j.value,'$.count'),?
        FROM article_organizer_series s,json_each(?) j WHERE s.id=? AND json_extract(j.value,'$.count')>0`,
        now,str(p.metadata,'frequency_json'),t),
    ]),
    sql(`UPDATE article_organizer_closure_operations SET post_json=${snapshotSql(request)},state='active'
      WHERE operation_id=? AND state='preparing'`,operationId),
  );
  try { await db.batch(statements); }
  catch (error) {
    // A concurrent identical request may have committed first.
    const committed = await findOperation(db,'plan_hash',request.planHash);
    if (committed && committed.target_id === t && committed.duplicate_id === d) return operationResult(committed,true);
    throw error;
  }
  const row = await findOperation(db,'operation_id',operationId);
  if (!row) throw new Error('operation_not_found');
  return operationResult(row,false);
}

/**
 * Restore only an unchanged merged state. A later edit marks the operation
 * stale and prevents rollback, preserving the later data and the backup.
 */
export async function rollbackOrganizerClosureMerge(
  db: D1Database, request: { operationId: string },
): Promise<ClosureOperation> {
  if (!request || typeof request.operationId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(request.operationId))
    throw new Error('invalid_operation_id');
  const id = request.operationId, row = await findOperation(db,'operation_id',id);
  if (!row) throw new Error('operation_not_found');
  if (row.state === 'rolled_back') return operationResult(row,true);
  if (row.state !== 'active') throw new Error('rollback_stale');
  const pair = { targetId: row.target_id, duplicateId: row.duplicate_id };
  validatePair(pair);
  const t = pair.targetId;
  const sql = (q: string, ...args: (string | number | null)[]) => db.prepare(q).bind(...args);
  const backup = '(SELECT backup_json FROM article_organizer_closure_operations WHERE operation_id=?)';
  const targetIds = `SELECT json_extract(j.value,'$.id') FROM json_each(${backup},'$.records') j
    WHERE json_extract(j.value,'$.series_id')=${t}`;
  const originalIds = (section: 'records' | 'evidence' | 'snapshots') =>
    `SELECT json_extract(j.value,'$.id') FROM json_each(${backup},'$.${section}') j`;
  const statements: D1PreparedStatement[] = [
    sql(`UPDATE article_organizer_closure_operations SET state=CASE
      WHEN state='active' AND post_json=(${snapshotSql(pair)}) THEN 'rolling_back' ELSE 'invalid' END
      WHERE operation_id=?`,id),
  ];
  // Remove only rows created by this operation, guarded by the exact post
  // snapshot above. Original evidence and snapshot IDs are never replaced.
  for (const section of ['evidence','snapshots'] as const) {
    statements.push(sql(`DELETE FROM ${tables[section]} WHERE record_id IN (${targetIds})
      AND id NOT IN (${originalIds(section)})`,id,id));
  }
  statements.push(sql(`DELETE FROM article_organizer_records WHERE series_id=?
    AND id NOT IN (${originalIds('records')})`,t,id));
  const recordFields = columns.records.filter(c => c !== 'id' && c !== 'series_id');
  statements.push(sql(`UPDATE article_organizer_records AS r SET
    ${recordFields.map(c => `${c}=${jsonPath('j',c)}`).join(',')}
    FROM json_each(${backup},'$.records') j
    WHERE r.id=${jsonPath('j','id')} AND r.series_id=? AND ${jsonPath('j','series_id')}=?`,id,t,t));
  statements.push(sql(`UPDATE article_organizer_evidence_snapshots AS e SET captured_at=${jsonPath('j','captured_at')}
    FROM json_each(${backup},'$.snapshots') j WHERE e.id=${jsonPath('j','id')}
      AND e.record_id IN (${targetIds})`,id,id));
  const seriesFields = ['current_article_id','first_issue','last_issue','window_span','real_count','gap_count','is_ready','frequency_json','updated_at'];
  statements.push(
    sql(`UPDATE article_organizer_series AS s SET ${seriesFields.map(c => `${c}=${jsonPath('j',c)}`).join(',')}
      FROM json_each(${backup},'$.series') j WHERE s.id=? AND s.id=${jsonPath('j','id')}`,id,t),
    sql('DELETE FROM article_organizer_frequency WHERE series_id=?',t),
    sql(`INSERT INTO article_organizer_frequency(series_id,gameplay,sub_play,direction,number,count,updated_at)
      SELECT ${columns.frequency.map(c => jsonPath('j',c)).join(',')}
      FROM json_each(${backup},'$.frequency') j WHERE ${jsonPath('j','series_id')}=?`,id,t),
    sql(`UPDATE article_organizer_closure_operations SET state='rolled_back',rolled_back_at=?
      WHERE operation_id=? AND state='rolling_back'`,new Date().toISOString(),id),
  );
  try { await db.batch(statements); }
  catch (error) {
    const committed = await findOperation(db,'operation_id',id);
    if (committed?.state === 'rolled_back') return operationResult(committed,true);
    if (committed?.state === 'stale') throw new Error('rollback_stale');
    throw error;
  }
  const result = await findOperation(db,'operation_id',id);
  if (!result) throw new Error('operation_not_found');
  return operationResult(result,false);
}
