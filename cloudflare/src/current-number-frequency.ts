/** A materialized evidence snapshot for one organizer record. */
export interface CurrentFrequencyEvidence {
  id: number;
  recordId: number;
  sourceId: number;
  columnId: number;
  issueNo: number;
  issueKey: string;
  articleId: number | null;
  direction: string;
  pickText: string;
  numbersJson: string;
}

/** Project these fields from the series, record and its selected evidence snapshots. */
export interface CurrentFrequencyRecord {
  seriesId: number;
  sourceId: number;
  columnId: number;
  seriesKey: string;
  seriesTitle: string;
  gameplay: string;
  subPlay: string;
  direction: string;
  isReady: number;
  windowSpan: number;
  realCount: number;
  recognitionStatus: string;
  recordId: number;
  articleId: number | null;
  issueNo: number;
  issueKey: string;
  mark: string;
  pickText: string;
  numbersJson: string;
  evidence: readonly CurrentFrequencyEvidence[];
}

export interface CurrentFrequencySeries {
  seriesId: number;
  sourceId: number;
  columnId: number;
  seriesKey: string;
  seriesTitle: string;
  gameplay: string;
  subPlay: string;
  direction: string;
  issueNo: number;
  issueKey: string;
  recordId: number;
  pickText: string;
  numbers: number[];
  evidenceIds: number[];
  articleIds: number[];
}

export interface CurrentFrequencyEntry extends Omit<CurrentFrequencySeries, 'numbers'> {
  number: number;
  count: 1;
}

export interface CurrentFrequencyGroup {
  gameplay: string;
  subPlay: string;
  direction: string;
  numbers: Array<{ number: number; count: number; seriesIds: number[] }>;
}

export type CurrentFrequencyRejection =
  | 'invalid_record'
  | 'missing_evidence'
  | 'evidence_mismatch'
  | 'conflicting_records'
  | 'duplicate_series'
  | 'conflicting_series'
  | 'record_id_collision';

export interface CurrentNumberFrequency {
  status: 'ok' | 'no_data' | 'invalid_issue' | 'ambiguous_issue';
  issueNo?: number;
  issueKey?: string;
  series: CurrentFrequencySeries[];
  entries: CurrentFrequencyEntry[];
  groups: CurrentFrequencyGroup[];
  totals: Array<{ number: number; count: number }>;
  rejected: Array<{ seriesId: number; reasons: CurrentFrequencyRejection[] }>;
}

const positiveId = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const nonempty = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

// Accept the numeric strings used by some stored records, without coercing
// null, booleans, arrays or exponent notation into lottery numbers.
function parseNumbers(json: unknown): number[] | undefined {
  if (typeof json !== 'string') return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(json); } catch { return undefined; }
  if (!Array.isArray(parsed) || !parsed.length) return undefined;
  const numbers: number[] = [];
  for (const value of parsed) {
    if (typeof value !== 'number' && !(typeof value === 'string' && /^\d{1,2}$/u.test(value))) return undefined;
    const number = Number(value);
    if (!Number.isInteger(number) || number < 1 || number > 49) return undefined;
    numbers.push(number);
  }
  return [...new Set(numbers)].sort((a, b) => a - b);
}

function empty(status: CurrentNumberFrequency['status'], issueNo?: number): CurrentNumberFrequency {
  return { status, issueNo, series: [], entries: [], groups: [], totals: [], rejected: [] };
}

/**
 * Build the display, counts and drill-down references from the same accepted
 * records. Callers must supply the selected issue's prediction records and
 * their current evidence snapshots. An explicit issue key is recommended
 * when the control plane can establish it. Without one, mixed keys fail closed.
 */
export function buildCurrentNumberFrequency(
  rows: readonly CurrentFrequencyRecord[], issueNo: number, issueKey?: string,
): CurrentNumberFrequency {
  if (!positiveId(issueNo) || (issueKey !== undefined && !nonempty(issueKey))) return empty('invalid_issue');
  const targetRows = rows.filter(row => row.issueNo === issueNo
    && (issueKey === undefined || row.issueKey === issueKey)
    && (row.mark === 'prediction' || row.mark === 'conflict')
    && row.isReady === 1 && row.windowSpan === 10 && row.realCount === 10
    && row.recognitionStatus === 'recognized');
  const keys = new Set(targetRows.map(row => row.issueKey).filter(nonempty));
  if (issueKey === undefined && keys.size > 1) return empty('ambiguous_issue', issueNo);
  const selectedKey = issueKey ?? [...keys][0];
  const rejected = new Map<number, Set<CurrentFrequencyRejection>>();
  const reject = (id: number, reason: CurrentFrequencyRejection) => {
    if (!positiveId(id)) return;
    const reasons = rejected.get(id) ?? new Set<CurrentFrequencyRejection>();
    reasons.add(reason);
    rejected.set(id, reasons);
  };
  const accepted = new Map<number, CurrentFrequencySeries>();
  const signatures = new Map<number, string>();
  const recordOwners = new Map<number, number>();
  const evidenceOwners = new Map<number, { seriesId: number; signature: string }>();
  // Ownership conflicts remain conflicts even if one copy has missing or
  // malformed evidence. Otherwise the valid-looking copy could be counted
  // solely because the other copy was rejected earlier in the loop.
  const recordClaims = new Map<number, Set<number>>();
  for (const row of targetRows) {
    if (!positiveId(row.recordId) || !positiveId(row.seriesId)) continue;
    const owners = recordClaims.get(row.recordId) ?? new Set<number>();
    owners.add(row.seriesId);
    recordClaims.set(row.recordId, owners);
  }
  for (const owners of recordClaims.values()) {
    if (owners.size > 1) for (const id of owners) reject(id, 'record_id_collision');
  }
  for (const row of targetRows) {
    const numbers = parseNumbers(row.numbersJson);
    if (row.mark === 'conflict') { reject(row.seriesId, 'conflicting_records'); continue; }
    if (![row.seriesId, row.sourceId, row.columnId, row.recordId].every(positiveId)
      || (row.articleId !== null && !positiveId(row.articleId))
      || ![row.issueKey, row.seriesKey, row.seriesTitle, row.gameplay, row.subPlay, row.pickText].every(nonempty)
      || !['正选', '排除', '不中'].includes(row.direction) || !numbers) {
      reject(row.seriesId, 'invalid_record');
      continue;
    }
    if (!Array.isArray(row.evidence) || !row.evidence.length) {
      reject(row.seriesId, 'missing_evidence');
      continue;
    }
    const evidenceIds = new Set<number>();
    const articleIds = new Set<number>();
    let evidenceMatches = true;
    for (const evidence of row.evidence) {
      if (!evidence || !positiveId(evidence.id) || evidence.recordId !== row.recordId
        || evidence.sourceId !== row.sourceId || evidence.columnId !== row.columnId
        || evidence.issueNo !== issueNo || evidence.issueKey !== row.issueKey
        || evidence.direction !== row.direction || !nonempty(evidence.pickText)
        || evidence.pickText.trim() !== row.pickText.trim()
        || JSON.stringify(parseNumbers(evidence.numbersJson)) !== JSON.stringify(numbers)
        || (evidence.articleId !== null && !positiveId(evidence.articleId))) {
        evidenceMatches = false;
        break;
      }
      evidenceIds.add(evidence.id);
      if (evidence.articleId !== null) articleIds.add(evidence.articleId);
      const signature = JSON.stringify([evidence.recordId, evidence.articleId]);
      const owner = evidenceOwners.get(evidence.id);
      if (owner && owner.signature !== signature) {
        reject(owner.seriesId, 'evidence_mismatch');
        reject(row.seriesId, 'evidence_mismatch');
      }
      evidenceOwners.set(evidence.id, { seriesId: row.seriesId, signature });
    }
    if (!evidenceMatches || (row.articleId !== null && !articleIds.has(row.articleId))) {
      reject(row.seriesId, 'evidence_mismatch');
      continue;
    }
    // A record belongs to exactly one series. Never merge contradictory
    // predictions or choose one based on the order in which rows arrived.
    const owner = recordOwners.get(row.recordId);
    if (owner !== undefined && owner !== row.seriesId) {
      reject(owner, 'record_id_collision');
      reject(row.seriesId, 'record_id_collision');
    }
    recordOwners.set(row.recordId, row.seriesId);
    const signature = JSON.stringify([row.sourceId, row.columnId, row.seriesKey, row.seriesTitle,
      row.gameplay, row.subPlay, row.direction, row.issueKey, row.recordId,
      row.articleId, row.pickText.trim(), numbers]);
    const previous = signatures.get(row.seriesId);
    if (previous !== undefined && previous !== signature) {
      reject(row.seriesId, 'conflicting_records');
      continue;
    }
    signatures.set(row.seriesId, signature);
    const existing = accepted.get(row.seriesId);
    if (existing) {
      existing.evidenceIds = [...new Set([...existing.evidenceIds, ...evidenceIds])].sort((a, b) => a - b);
      existing.articleIds = [...new Set([...existing.articleIds, ...articleIds])].sort((a, b) => a - b);
    } else {
      accepted.set(row.seriesId, {
        seriesId: row.seriesId, sourceId: row.sourceId, columnId: row.columnId, seriesKey: row.seriesKey,
        seriesTitle: row.seriesTitle, gameplay: row.gameplay, subPlay: row.subPlay,
        direction: row.direction, issueNo, issueKey: row.issueKey, recordId: row.recordId,
        pickText: row.pickText, numbers, evidenceIds: [...evidenceIds].sort((a, b) => a - b),
        articleIds: [...articleIds].sort((a, b) => a - b),
      });
    }
  }
  // The historical schema permits duplicate series rows for one stable key.
  // Collapse equivalent copies deterministically, and quarantine disagreements.
  const byStableKey = new Map<string, CurrentFrequencySeries[]>();
  const stableKeyOwners = new Map<string, Set<number>>();
  for (const row of targetRows) {
    if (![row.seriesId, row.sourceId, row.columnId].every(positiveId) || !nonempty(row.seriesKey)) continue;
    const key = JSON.stringify([row.sourceId, row.columnId, row.seriesKey]);
    const owners = stableKeyOwners.get(key) ?? new Set<number>();
    owners.add(row.seriesId);
    stableKeyOwners.set(key, owners);
  }
  for (const owners of stableKeyOwners.values()) {
    if (owners.size > 1 && [...owners].some(id => rejected.has(id))) {
      for (const id of owners) reject(id, 'conflicting_series');
    }
  }
  for (const row of accepted.values()) {
    const key = JSON.stringify([row.sourceId, row.columnId, row.seriesKey]);
    const copies = byStableKey.get(key) ?? [];
    copies.push(row);
    byStableKey.set(key, copies);
  }
  for (const copies of byStableKey.values()) {
    if (copies.length < 2) continue;
    copies.sort((a, b) => a.seriesId - b.seriesId);
    const content = (row: CurrentFrequencySeries) => JSON.stringify([
      row.gameplay, row.subPlay, row.direction, row.pickText.trim(), row.numbers,
    ]);
    if (new Set(copies.map(content)).size > 1 || copies.some(row => rejected.has(row.seriesId))) {
      for (const row of copies) reject(row.seriesId, 'conflicting_series');
    } else {
      for (const row of copies.slice(1)) reject(row.seriesId, 'duplicate_series');
    }
  }
  const series = [...accepted.values()].filter(row => !rejected.has(row.seriesId))
    .sort((a, b) => a.seriesId - b.seriesId);
  const rejectedSeries = [...rejected].sort(([a], [b]) => a - b)
    .map(([seriesId, reasons]) => ({ seriesId, reasons: [...reasons].sort() }));
  if (!series.length) {
    return { ...empty('no_data', issueNo), issueKey: selectedKey, rejected: rejectedSeries };
  }
  const entries: CurrentFrequencyEntry[] = [];
  const groupMap = new Map<string, { gameplay: string; subPlay: string; direction: string; numbers: Map<number, number[]> }>();
  const totals = Array.from({ length: 49 }, (_, index) => ({ number: index + 1, count: 0 }));
  for (const item of series) {
    const { numbers, ...details } = item;
    const key = JSON.stringify([item.gameplay, item.subPlay, item.direction]);
    const group = groupMap.get(key) ?? {
      gameplay: item.gameplay, subPlay: item.subPlay, direction: item.direction, numbers: new Map<number, number[]>(),
    };
    for (const number of numbers) {
      entries.push({ ...details, number, count: 1 });
      totals[number - 1].count++;
      const ids = group.numbers.get(number) ?? [];
      ids.push(item.seriesId);
      group.numbers.set(number, ids);
    }
    groupMap.set(key, group);
  }
  const groups = [...groupMap.values()].map(group => ({
    gameplay: group.gameplay, subPlay: group.subPlay, direction: group.direction,
    numbers: [...group.numbers].sort(([a], [b]) => a - b)
      .map(([number, seriesIds]) => ({ number, count: seriesIds.length, seriesIds })),
  }));
  return {
    status: 'ok', issueNo, issueKey: selectedKey, series, entries, groups, totals,
    rejected: rejectedSeries,
  };
}

/** Per-series contributions for callers that only need the read-model rows. */
export function aggregateCurrentNumbers(rows: readonly CurrentFrequencyRecord[], issueNo: number, issueKey?: string): CurrentFrequencyEntry[] {
  return buildCurrentNumberFrequency(rows, issueNo, issueKey).entries;
}
