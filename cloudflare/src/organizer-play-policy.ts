import type { DrawScope } from './lottery-verification-model';

/** Names observed in the organizer. Default scope is a policy fallback only;
 * literal 平码/特码/全七位 evidence always has higher priority. */
export interface OrganizerPlayDefinition {
  name: string;
  canonical: string;
  direction: '正选' | '排除' | '不中' | '待核';
  attribute: string;
  scopePolicy: 'explicit' | 'source_required' | 'combination';
  /** Scope used when the ordinary play has no literal range marker. */
  defaultScope: DrawScope | 'unresolved';
  condition: string;
  /**
   * This is deliberately descriptive rather than an inference rule.  A
   * verifier still needs an explicit scope in the source label before it can
   * use the definition.
   */
  scopeEvidence: 'source_label' | 'combination_label' | 'unresolved';
}

const define = (name: string, canonical: string, attribute: string,
  direction: OrganizerPlayDefinition['direction'] = '正选',
  scopePolicy: OrganizerPlayDefinition['scopePolicy'] = 'explicit',
  condition = '按已确认范围核对所选号码',
  scopeEvidence: OrganizerPlayDefinition['scopeEvidence'] = scopePolicy === 'combination'
    ? 'combination_label' : scopePolicy === 'source_required' ? 'unresolved' : 'source_label',
  defaultScope: DrawScope | 'unresolved' = scopePolicy === 'combination' ? 'unresolved' : 'seventh') : OrganizerPlayDefinition =>
  ({ name, canonical, attribute, direction, scopePolicy, condition, scopeEvidence, defaultScope });

export const ORGANIZER_PLAY_DEFINITIONS: readonly OrganizerPlayDefinition[] = [
  define('生肖','生肖','生肖'), define('号码','号码','号码'),
  define('尾数','尾数','尾数'), define('杀肖','生肖','生肖','排除'),
  define('号码直列','号码','号码'), define('平特肖','生肖','生肖','正选','source_required','平特肖默认按全部七位核对','unresolved','all_7'),
  define('单双','单双','单双'), define('头数','头数','头数'),
  define('波色','波色','波色'), define('平特尾','尾数','尾数','正选','source_required','平特尾默认按全部七位核对','unresolved','all_7'),
  define('五行','五行','五行'), define('半波','半波','半波'),
  define('生肖号码组合','生肖号码组合','生肖号码组合','正选','source_required','组合条件须由来源确认','combination_label','unresolved'),
  define('家禽野兽','家禽野兽','家禽野兽'), define('大小','大小','大小'),
  define('杀尾','尾数','尾数','排除'), define('杀码','号码','号码','排除'),
  define('平码组合','号码','号码','正选','combination','按明确的选数及命中阈值核对'),
  define('号码段','号码段','号码段'), define('不中','号码','号码','不中','explicit','所选号码均未出现'),
  define('合数单双','合数单双','合数单双'), define('前后肖','前后肖','前后肖'),
  define('合数','合数','合数'), define('杀头数','头数','头数','排除'),
  define('平码直列','号码','号码'), define('大小单双','大小单双','大小单双'),
  define('杀大小','大小','大小','排除'), define('杀单双','单双','单双','排除'),
  define('待识别','待识别','待核','待核','source_required','缺少可确认的玩法证据'),
];

export const ORGANIZER_COMBINATION_THRESHOLDS: Readonly<Record<string, readonly [number, number]>> = {
  '一中一': [1,1], '二中一': [2,1], '二中二': [2,2], '三中二': [3,2], '三中三': [3,3],
};

/**
 * Resolve draw-scope evidence in priority order:
 *
 * 1. explicit 全七位/平码/特码 markers;
 * 2. a registered combination marker (without a scope it remains pending);
 * 3. 平特肖、平特尾、连肖 default to all seven;
 * 4. ordinary registered play labels default to the seventh number.
 *
 * A bare “平特” is intentionally unresolved. It must not silently become
 * 特码, and an explicit 平码 marker always wins over the special default.
 */
export function organizerExplicitDrawScopes(text: string): DrawScope[] {
  const normalized = String(text ?? '')
    .replace(/特碼/gu, '特码')
    .replace(/平碼/gu, '平码')
    .replace(/全七個|全部七個|七個號碼|七個开奖号码/gu, '全七位')
    .replace(/全部7位|全7位/gu, '全七位');
  const explicit: DrawScope[] = [];
  if (/全七位|七位开奖号码|七个开奖号码|all_7/iu.test(normalized)) explicit.push('all_7');
  if (/特码/u.test(normalized)) explicit.push('seventh');
  if (/平码/u.test(normalized)) explicit.push('front_six');
  if (explicit.length) return [...new Set(explicit)];

  const hasCombination = organizerCombinationGroups(normalized).length > 0
    || /组合|中平/u.test(normalized);
  if (hasCombination) return [];

  const specialAllSeven = /(?:平特[一二三四五六七八九十两\d]*肖|平特[一二三四五六七八九十两\d]*尾|平特[一二三四五六七八九十两\d]*头|平特[一二三四五六七八九十两\d]*半波|连肖)/u.test(normalized);
  if (specialAllSeven) return ['all_7'];

  // A generic 平特 label has not supplied enough information to choose the
  // prediction family. Keep it pending instead of treating it as 特码.
  if (/平特/u.test(normalized)) return [];

  return ['seventh'];
}

export function organizerCombinationGroups(text: string): string[] {
  return [...new Set([...String(text ?? '').matchAll(/[一二三四五六七八九十\d]+中[一二三四五六七八九十\d]+/gu)]
    .map(match => match[0]))];
}
