import { classifyOrganizerPrediction, type OrganizerRule } from './article-organizer';
import { recognizeOrganizerRuleDirection } from './article-organizer-rule-recognition';
import { extractTenPlusPredictionParts } from './organizer-prediction-parts';
import { reviewNestedZodiacDirection, reviewOrganizerDirectionLabel } from './organizer-direction-label';
import { normalizeRuleText, type NumberAttributeRow } from './article-organizer-rule-library';

export interface ArchiveDirectionInput {
  title: string;
  direction: string;
  gameplay: string;
  subPlay: string;
  currentPredictionText: string;
}
export interface ArchiveDirectionReview {
  direction: '正选' | '排除' | '不中';
  label: string;
  pickText: string;
  gameplay?: string;
  subPlay?: string;
  directionOnly?: boolean;
  reviewedTemplate: boolean;
}
/** A read-only projection of direction evidence; never writes source/archive text.
 * Historical metadata can be overridden only by an audited source-local
 * template, or derived from an explicit label for legacy rows missing both
 * direction and sub-play. Explicit pending and known direction rows otherwise
 * retain their state. Mapping availability never establishes direction.
 */
export function deriveArchiveDirection(row: ArchiveDirectionInput, rules: readonly OrganizerRule[] = [], attributes: readonly NumberAttributeRow[] = []): ArchiveDirectionReview | undefined {
  const text = row.currentPredictionText.trim();
  if (!text || /四季/u.test(row.title + text)) return undefined;
  const parts = extractTenPlusPredictionParts(text);
  const nested = reviewNestedZodiacDirection(text);
  if (nested) return { ...nested, pickText: '', reviewedTemplate: true };
  // Do not trust a single extracted segment if multiple distinct labels
  // occur in the same archive record.
  const lines = text.split(/[\n；;]/u).filter(line => /^[^：:]{1,40}[：:]/u.test(line.trim())
    && !/^(?:开|開|开奖|開獎|说明|說明|备注|備註)/u.test(line.trim()));
  if (lines.length > 1) return undefined;
  const explicit = reviewOrganizerDirectionLabel(parts.label, parts.pickText, row.title);
  if (explicit) {
    if (explicit.directionOnly) return { ...explicit, pickText: parts.pickText, reviewedTemplate: true };
    const classification = classifyOrganizerPrediction(parts.pickText, explicit.label, row.title, rules, attributes);
    return { ...explicit, pickText: parts.pickText, gameplay: classification.gameplay, subPlay: classification.subPlay, reviewedTemplate: true };
  }
  if (row.direction.trim() || row.subPlay.trim()) return undefined;
  const label = normalizeRuleText(parts.label);
  const labelHasPlayEvidence = /正选|推荐|精选|必中|不中|杀|不出|不取|不选|不入|不要|避开|禁|剔除|排除|干掉|砍|特[肖尾头码段]|平特|平码|生肖|肖|尾|码|波|单双|大小|家禽|野兽|头|合|五行|[一二三四两1-5]行|前后/u.test(label);
  if (!label || !labelHasPlayEvidence || !parts.pickText) return undefined;
  const classification = classifyOrganizerPrediction(parts.pickText, label, row.title, rules, attributes);
  if (classification.direction === '待核' || classification.gameplay === '待识别'
    || classification.direction !== recognizeOrganizerRuleDirection(label)) return undefined;
  return { direction: classification.direction, label, pickText: parts.pickText,
    gameplay: classification.gameplay, subPlay: classification.subPlay, reviewedTemplate: false };
}
