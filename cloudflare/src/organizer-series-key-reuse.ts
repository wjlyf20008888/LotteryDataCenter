/** Conservative planning only. The caller owns persistence and transaction guards. */
export interface OrganizerKeyEvidence {
  articleId: number | null;
  issueKey: string;
  pickText: string;
  sourceLabel: string;
  direction: string;
  conflict?: boolean;
}

export interface OrganizerKeyIdentity {
  sourceId: number;
  columnId: number;
  seriesKey: string;
  normalizedTitle: string;
  gameplay: string;
  subPlay: string;
  direction: string;
  recognitionStatus: string;
  evidence: readonly OrganizerKeyEvidence[];
}

export interface ExistingOrganizerKeyIdentity extends OrganizerKeyIdentity {
  id: number;
}

export interface OrganizerKeyScope {
  sourceId: number;
  columnId: number;
  seriesKey: string;
}

export interface OrganizerKeyReuse {
  incomingIndex: number;
  existingId: number;
  persistedKey: string;
}

const text = (value: string) => value.normalize('NFKC').replace(/\s+/gu, '');
// Match the organizer's stable title/gameplay key encoding.
const flat = (value: string) => text(value)
  .replace(/[碼玛瑪]/g, '码').replace(/殺/g, '杀').replace(/俏/g, '肖')
  .replace(/頭/g, '头').replace(/單/g, '单').replace(/雙/g, '双')
  .replace(/[龍馬雞豬]/g, (c) => '龙马鸡猪'['龍馬雞豬'.indexOf(c)])
  .replace(/[\p{P}\p{S}㊣]/gu, '');
const scopeKey = (r: OrganizerKeyScope) => JSON.stringify([r.sourceId, r.columnId, r.seriesKey]);
const positiveId = (n: number) => Number.isSafeInteger(n) && n > 0;

function parseKey(row: OrganizerKeyIdentity) {
  if (!positiveId(row.sourceId) || !positiveId(row.columnId)) return null;
  const parts = row.seriesKey.split('|');
  if (parts.length < 5 || parts.length > 7) return null;
  const qualifiers = parts.slice(3, -2);
  const validQualifiers = qualifiers.length === 0
    || (qualifiers.length === 1 && /^(?:author|label):.+$/u.test(qualifiers[0]))
    || (qualifiers.length === 2 && /^author:.+$/u.test(qualifiers[0]) && /^label:.+$/u.test(qualifiers[1]));
  if (parts[0] !== String(row.sourceId) || parts[1] !== String(row.columnId)
    || !parts[2] || parts[2] !== flat(row.normalizedTitle)
    || !validQualifiers) return null;
  const gameplay = parts.at(-2)!;
  const direction = parts.at(-1)!;
  if (!gameplay || !['正选', '排除', '不中'].includes(direction) || direction !== row.direction) return null;
  return { base: JSON.stringify(parts.slice(0, -2)), gameplay, direction };
}

function sameSubPlay(a: OrganizerKeyIdentity, b: OrganizerKeyIdentity): boolean {
  const left = text(a.subPlay), right = text(b.subPlay);
  if (!left || !right || left === '待识别' || right === '待识别') return false;
  if (left === right) return true;
  const x = left.split('·'), y = right.split('·');
  return x.length === 2 && y.length === 2 && !!x[1] && x[1] === y[1]
    && x[0] === text(a.gameplay) && y[0] === text(b.gameplay);
}

function evidenceIndex(rows: readonly OrganizerKeyEvidence[], direction: string) {
  const picks = new Map<string, string>();
  const units = new Set<string>();
  for (const row of rows) {
    if (row.conflict) return null;
    if (!row.pickText) continue;
    if (!row.issueKey) return null;
    if (row.direction !== direction) return null;
    const pick = text(row.pickText);
    if (!pick) continue;
    const previous = picks.get(row.issueKey);
    if (previous !== undefined && previous !== pick) return null;
    picks.set(row.issueKey, pick);
    const label = text(row.sourceLabel);
    if (!positiveId(row.articleId ?? 0) || !label) continue;
    units.add(JSON.stringify([row.articleId, row.issueKey, pick, label, row.direction]));
  }
  return { picks, units };
}

function sameEvidence(a: OrganizerKeyIdentity, b: OrganizerKeyIdentity): boolean {
  const left = evidenceIndex(a.evidence, a.direction), right = evidenceIndex(b.evidence, b.direction);
  if (!left || !right) return false;
  for (const [issue, pick] of right.picks) {
    if (left.picks.has(issue) && left.picks.get(issue) !== pick) return false;
  }
  for (const unit of right.units) if (left.units.has(unit)) return true;
  return false;
}

/** Pending identities may be upgraded only with the same scoped source
 * prediction. The pending direction is not evidence of a different direction.
 */
export function hasPendingOrganizerReuseEvidence(old: ExistingOrganizerKeyIdentity, next: OrganizerKeyIdentity): boolean {
  if (old.sourceId !== next.sourceId || old.columnId !== next.columnId
    || (old.recognitionStatus !== 'pending_review' && old.gameplay !== '待识别' && old.direction !== '待核')) return false;
  const normalize = (rows: readonly OrganizerKeyEvidence[]) => rows.map((r) => ({ ...r, direction: next.direction }));
  return sameEvidence({ ...old, direction: next.direction, evidence: normalize(old.evidence) },
    { ...next, evidence: normalize(next.evidence) });
}

/**
 * Reuse an existing key only for a unique, proven alias of the same source
 * prediction. Exact keys, tombstones and other incoming results take priority.
 * The caller must recheck the selected row/version and tombstones in its write
 * transaction, and use the persisted key consistently for all dependent rows.
 */
export function planOrganizerSeriesKeyReuse(
  incoming: readonly OrganizerKeyIdentity[],
  existing: readonly ExistingOrganizerKeyIdentity[],
  tombstones: readonly OrganizerKeyScope[],
  canonicalGameplay: (gameplay: string) => string,
): OrganizerKeyReuse[] {
  const blocked = new Set(tombstones.map(scopeKey));
  const incomingCounts = new Map<string, number>();
  const existingByKey = new Map<string, ExistingOrganizerKeyIdentity[]>();
  const candidatesByBase = new Map<string, ExistingOrganizerKeyIdentity[]>();
  const idCounts = new Map<number, number>();
  const canonical = (value: string) => flat(canonicalGameplay(value));
  for (const row of incoming) incomingCounts.set(scopeKey(row), (incomingCounts.get(scopeKey(row)) ?? 0) + 1);
  for (const row of existing) {
    const key = scopeKey(row);
    existingByKey.set(key, [...(existingByKey.get(key) ?? []), row]);
    idCounts.set(row.id, (idCounts.get(row.id) ?? 0) + 1);
    const parsed = parseKey(row);
    if (!parsed || !positiveId(row.id) || row.recognitionStatus !== 'recognized'
      || !canonical(row.gameplay) || canonical(parsed.gameplay) !== canonical(row.gameplay)) continue;
    const base = JSON.stringify([parsed.base, canonical(row.gameplay), parsed.direction]);
    candidatesByBase.set(base, [...(candidatesByBase.get(base) ?? []), row]);
  }
  const proposals: OrganizerKeyReuse[] = [];
  incoming.forEach((row, incomingIndex) => {
    const key = scopeKey(row), parsed = parseKey(row);
    if (!parsed || incomingCounts.get(key) !== 1 || existingByKey.has(key) || blocked.has(key)
      || row.recognitionStatus !== 'recognized' || !canonical(row.gameplay)
      || canonical(parsed.gameplay) !== canonical(row.gameplay)) return;
    const base = JSON.stringify([parsed.base, canonical(row.gameplay), parsed.direction]);
    // Count all structurally compatible rows before applying evidence filters.
    const matches = candidatesByBase.get(base) ?? [];
    if (matches.length !== 1) return;
    const target = matches[0];
    const targetKey = scopeKey(target);
    if (idCounts.get(target.id) !== 1 || existingByKey.get(targetKey)?.length !== 1
      || blocked.has(targetKey) || incomingCounts.has(targetKey)
      || !sameSubPlay(target, row) || !sameEvidence(target, row)) return;
    proposals.push({ incomingIndex, existingId: target.id, persistedKey: target.seriesKey });
  });
  // Two new keys must never claim one old series, even if both match evidence.
  const claims = new Map<number, number>();
  for (const p of proposals) claims.set(p.existingId, (claims.get(p.existingId) ?? 0) + 1);
  return proposals.filter((p) => claims.get(p.existingId) === 1);
}
