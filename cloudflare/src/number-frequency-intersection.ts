import type { NumberFrequencyV2Data, NumberFrequencyV2ScopeData } from './admin-view';
import type { NumberAttributeRow } from './article-organizer-rule-library';
import { rankedNumberFrequency } from './number-frequency-excel';

export const INTERSECTION_TRIM = 5;
const SOURCE_COUNT = 49;
const SOURCE_CENTER = 25;

export interface IntersectionRankingRow {
  number: number;
  seventhPosition: number;
  allSevenPosition: number;
  seventhTotal: number;
  allSevenTotal: number;
  distance: number;
  worstDistance: number;
}

/** An empty or incomplete source must not silently become a synthetic 01–49 ranking. */
function usableScope(scope: NumberFrequencyV2ScopeData | undefined): scope is NumberFrequencyV2ScopeData {
  return !!scope && scope.participatingArticleCount > 0
    && scope.entries.length === SOURCE_COUNT
    && new Set(scope.entries.map(row => row.number)).size === SOURCE_COUNT
    && scope.entries.every(row => Number.isInteger(row.number) && row.number >= 1 && row.number <= SOURCE_COUNT);
}

/** Use original displayed positions, not competition ranks (which can tie).
 * Trim each independently, then intersect; center distance is unchanged by a symmetric trim.
 * The smallest combined distance is placed at the center, then alternating left/right.
 */
export function intersectionNumberRanking(data: NumberFrequencyV2Data | undefined, attributes: readonly NumberAttributeRow[]): IntersectionRankingRow[] | null {
  if (!data || (data.cacheState ?? (data.status === 'ready' ? 'ready' : 'not_run')) !== 'ready' || !data.archiveDate || !data.issueNo) return null;
  const seventh = data.scopes.seventh, allSeven = data.scopes.all_7;
  if (!usableScope(seventh) || !usableScope(allSeven)) return null;
  const a = rankedNumberFrequency(seventh, attributes), b = rankedNumberFrequency(allSeven, attributes);
  if (!a.some(row => row.total > 0) || !b.some(row => row.total > 0)) return null;
  const middle = (rows: typeof a) => rows.slice(INTERSECTION_TRIM, -INTERSECTION_TRIM)
    .map((row, index) => ({ ...row, position: index + INTERSECTION_TRIM + 1 }));
  const other = new Map(middle(b).map(row => [row.number, row]));
  const common: IntersectionRankingRow[] = [];
  for (const row of middle(a)) {
    const match = other.get(row.number);
    if (!match) continue;
    const d1 = Math.abs(row.position - SOURCE_CENTER), d2 = Math.abs(match.position - SOURCE_CENTER);
    common.push({ number: row.number, seventhPosition: row.position, allSevenPosition: match.position,
      seventhTotal: row.total, allSevenTotal: match.total, distance: d1 + d2, worstDistance: Math.max(d1, d2) });
  }
  common.sort((x, y) => x.distance - y.distance || x.worstDistance - y.worstDistance || x.number - y.number);
  const ordered: IntersectionRankingRow[] = new Array(common.length);
  const leftCenter = Math.floor((common.length - 1) / 2);
  common.forEach((row, i) => {
    const index = i % 2 === 0 ? leftCenter - Math.floor(i / 2) : leftCenter + Math.ceil(i / 2);
    ordered[index] = row;
  });
  return ordered;
}
