import { normalizeRuleText } from './article-organizer-rule-library';

/** Only reviewed author/label pairs may remove a potentially directional word.
 * Never use a title keyword by itself: the source-local label and a compatible
 * prediction value are required. Direction evidence is independent of number
 * mapping, and direction-only combinations must not become single predictions.
 */
export interface ReviewedDirectionLabel {
  label: string;
  direction: '正选' | '排除' | '不中';
  directionOnly?: boolean;
}

const animals = /^[鼠牛虎兔龙蛇马羊猴鸡狗猪]+$/u;
const zodiacCount = (value: string, count: number) => animals.test(value) && value.length === count && new Set(value).size === count;
const numberList = (value: string) => {
  const parts = value.split(/[,、.·]/u);
  return parts.length >= 3 && parts.every(part => /^\d{1,2}$/u.test(part) && Number(part) >= 1 && Number(part) <= 49) && new Set(parts.map(Number)).size === parts.length;
};
const review = (label: string, direction: ReviewedDirectionLabel['direction'], directionOnly = false): ReviewedDirectionLabel => ({ label, direction, ...(directionOnly ? { directionOnly } : {}) });

export function reviewOrganizerDirectionLabel(label: string, pickText: string, title = ''): ReviewedDirectionLabel | undefined {
  const local = normalizeRuleText(label).replace(/[：:]+$/u, '');
  const pick = normalizeRuleText(pickText);
  const heading = normalizeRuleText(title);
  // Deliberately leave seasonal zodiac groups out of the automatic direction repair.
  if (/四季/u.test(local + heading)) return undefined;
  if (/[?？]/u.test(pick) || /[\/|;]/u.test(local) || !pick) return undefined;

  // Author alias is delimited by stars and repeated in the actual heading.
  // The word 杀 belongs to the author, not to the subsequent play label.
  const authorPlay = local.match(/^★码上杀庄★(?:独家)?(平特二连肖)$/u)?.[1];
  if (authorPlay && /★码上杀庄★(?:独家)?平特二连肖/u.test(heading || local) && zodiacCount(pick, 2)) {
    return review(authorPlay, '正选');
  }
  if (/^东方心经/u.test(local)) {
    const suffix = local.replace(/^东方心经/u, '');
    if (suffix === '平特一尾' && /^\d尾$/u.test(pick)) return review('平特一尾', '正选');
    if (suffix === '合数单双' && /^合[单双]$/u.test(pick)) return review('合数单双', '正选');
    if (/^vip七肖$/iu.test(suffix) && zodiacCount(pick, 7)) return review('七肖', '正选');
    if (suffix === '无错杀肖' && animals.test(pick) && new Set(pick).size === pick.length) return review('杀肖', '排除');
    // Opaque author-only body label plus an exact same-author heading template.
    if (/^[☆★]*(?:<复试平三中三>|<平特四肖>)?$/u.test(suffix)) {
      if (!suffix.includes('复试平三中三') && /^(?:\d{1,4}期:)?东方心经☆平特四肖已上料$/u.test(heading) && zodiacCount(pick, 4)) return review('平特四肖', '正选');
      if (!suffix.includes('平特四肖') && /^(?:\d{1,4}期:)?东方心经☆平三中三已上料$/u.test(heading) && numberList(pick)) return review('平三中三', '正选');
    }
  }
  if (/^【亮★劍☆原创公式杀合】$/u.test(local) && /【亮★劍☆原创公式杀合】/u.test(heading || local)
    && /^(?:0?[1-9]|1[0-3])合$/u.test(pick)) return review('杀合数', '排除');
  if (/^〖任我發最高心水〗(?:主|杀|绝杀)$/u.test(local)) {
    if (local.endsWith('主') && /〖任我發最高心水〗精選【必中三行】/u.test(heading)
      && /^[金木水火土](?:[,、][金木水火土]){2}$/u.test(pick) && new Set(pick.replace(/[,、]/gu, '')).size === 3) return review('必中三行', '正选');
    if (local.endsWith('绝杀') && /〖任我發最高心水〗精選【绝杀半波】/u.test(heading)
      && /^[红蓝绿]波?[单双]$/u.test(pick)) return review('绝杀半波', '排除');
    if (local.endsWith('杀') && /〖任我發最高心水〗精選【绝杀三肖】/u.test(heading)
      && zodiacCount(pick, 3)) return review('绝杀三肖', '排除');
  }
  if (local === '王中王>' && /王中王10中7料-【六肖必仲持马】-\(超级经典\)独家长期发表/u.test(heading) && zodiacCount(pick, 6)) {
    return review('六肖', '正选');
  }
  if (local === '王中王家野' && /王中王10中7料-【\*家野加两肖\*】-\(超级经典\)独家长期发表/u.test(heading)) {
    const match = pick.match(/^(?:家禽|野兽)\+([鼠牛虎兔龙蛇马羊猴鸡狗猪]+)$/u);
    if (match && zodiacCount(match[1], 2)) return review('家野加两肖', '正选', true);
  }
  // Exact paired source templates from the legacy archives: the author or a
  // local explicit direction token plus the actual typed value corroborates the
  // heading; an arbitrary heading keyword alone cannot establish direction.
  const tailValues = pick.split(/[,、]/u);
  if (local === '关于今昔' && /关于今昔【绝杀三尾】已免费公开$/u.test(heading)
    && tailValues.length === 3 && tailValues.every(value => /^\d尾$/u.test(value)) && new Set(tailValues).size === 3) return review('绝杀三尾', '排除');
  if (local === '入戏已深' && /入戏已深【绝杀一波】已免费公开$/u.test(heading) && /^[红蓝绿]波$/u.test(pick)) return review('绝杀一波', '排除');
  if (local === '倚靠谁光' && /倚靠谁光【绝杀一合】已免费公开$/u.test(heading) && /^(?:0?[1-9]|1[0-3])合$/u.test(pick)) return review('绝杀一合', '排除');
  if (local === '你像个狗' && /你像个狗【绝杀一肖】已免费公开$/u.test(heading) && zodiacCount(pick, 1)) return review('绝杀一肖', '排除');
  if (local === '什么都好' && /什么都好【绝杀5码】已免费公开$/u.test(heading) && numberList(pick) && pick.split(/[,、.·]/u).length === 5) return review('绝杀5码', '排除');
  if (local === '冰泪菩提' && /冰泪菩提【三肖复式】已免费公开$/u.test(heading) && zodiacCount(pick, 3)) return review('三肖复式', '正选', true);
  if (local === '独家提供:《复试平二中二》' && /赛码会提供:《平码二中二》$/u.test(heading) && numberList(pick)) return review('平二中二', '正选', true);
  if (/^[大小]$/u.test(pick) && (
    (local === '主' && /曾氏提供特码大小【已公开】$/u.test(heading)) ||
    (local === '曾道人提供' && /曾道人提供特码大小【已公开】$/u.test(heading)) ||
    (local === '主' && /澳门賽马會原创-【必中TM大小】已公开$/iu.test(heading))
  )) return review('特码大小', '正选');
  // Source-local author/heading pairs and exact typed values (002 archive).
  // Avoid stripping arbitrary marketing text or accepting mixed predictions.
  const ordinaryValues = pick.split(/[,、]/u);
  const uniqueOrdinaryValues = new Set(ordinaryValues).size === ordinaryValues.length;
  if (local === '必中特码波路' && /【必中特码波路】→已公开!$/u.test(heading)
    && uniqueOrdinaryValues && ordinaryValues.length === 2 && ordinaryValues.every(value => /^[红蓝绿]波$/u.test(value))) return review('特码波色', '正选');
  if (local === '6合彩开奖资料【单双大小】' && /原创资料【单双大小】〖已更新〗$/u.test(heading)
    && uniqueOrdinaryValues && ordinaryValues.length === 3 && ordinaryValues.every(value => /^[大小][单双]$/u.test(value))) return review('大小单双', '正选');
  if (local === '6合彩开奖资料【最新杀码】' && /原创资料【最新杀码】〖已更新〗$/u.test(heading)
    && numberList(pick) && ordinaryValues.length === 5) return review('杀五码', '排除');
  if (local === '6合赌圣九肖' && /6合赌圣╬◤精精选九肖◥100%准$/u.test(heading) && zodiacCount(pick, 9)) return review('九肖', '正选');
  if (local === '6合彩开奖资料【必中二波】' && /原创资料【必中二波】〖已更新〗$/u.test(heading)
    && uniqueOrdinaryValues && ordinaryValues.length === 2 && ordinaryValues.every(value => /^[红蓝绿]波$/u.test(value))) return review('波色', '正选');
  if (local === '赛码会原创资料【期期必中2波】' && /《百大姐信息中心》2波仲特$/u.test(heading)
    && uniqueOrdinaryValues && ordinaryValues.length === 2 && ordinaryValues.every(value => /^[红蓝绿]波$/u.test(value))) return review('特码波色', '正选');
  if (local === '林中一叶九肖' && /林中一叶【火鸟九肖】$/u.test(heading) && zodiacCount(pick, 9)) return review('九肖', '正选');
  if (local === '六合宝典' && /六合宝典【绝杀半波】已免费公开$/u.test(heading) && /^[红蓝绿]波?[单双]$/u.test(pick)) return review('绝杀半波', '排除');

  // Identical source templates also appear in 363–365 with explicit stored
  // directions. Older archive rows had empty metadata. Require the exact
  // local placeholder AND heading AND matching typed values, not a title
  // keyword. Keep group mappings subject to existing verification rules.
  const values = pick.split(/[,、]/u);
  const distinct = new Set(values).size === values.length;
  if (local === '≡≡≡' && /博发世家正信息网→〖三个半单双〗$/u.test(heading)
    && distinct && values.length === 3 && values.every(value => /^[大小][单双]$/u.test(value))) return review('三个半单双', '正选');
  if (local === '〓〓' && /6合赌圣╬◤稳中3头◥100%准$/u.test(heading)
    && distinct && values.length === 3 && values.every(value => /^[0-4]头$/u.test(value))) return review('三头', '正选');
  if (local === '=======' && /\{天顺\}特码前后预测已公开!$/u.test(heading)) {
    const match = pick.match(/^(?:前肖|后肖)\+([鼠牛虎兔龙蛇马羊猴鸡狗猪]{2})$/u);
    if (match && zodiacCount(match[1], 2)) return review('特码前后肖', '正选');
  }
  if (local === '===' && /精选供参料╬◤白小姐绝杀2尾◥已更新$/u.test(heading)
    && distinct && values.length === 2 && values.every(value => /^\d尾$/u.test(value))) return review('绝杀2尾', '排除');
  if (local === '本期已免费公开,请彩民大胆下注' && /精选供参料╬◤白姐三个半波◥已更新$/u.test(heading)
    && distinct && values.length === 3 && values.every(value => /^[大小][单双]$/u.test(value))) return review('三个半单双', '正选');
  if (local === '主≡' && /【必出双波】→已公开$/u.test(heading) && distinct
    && values.length === 2 && values.every(value => /^[红蓝绿]波$/u.test(value))) return review('必出双波', '正选');
  if (local === '三中奖行' && /满正堂正红◤必中5行大公开◥100%准$/u.test(heading)
    && distinct && values.length === 3 && values.every(value => /^[金木水火土]$/u.test(value))) return review('三中奖行', '正选', true);
  if (local === '本期买特平' && /正《百大姐信息中心》买什么开什么$/u.test(heading) && /^\d尾$/u.test(pick)) return review('本期买特平', '正选', true);
  if (local === '大包围-' && /≡◤〖鬼谷子必中〗◥≡【包中奖号范围】→已公开$/u.test(heading) && numberList(pick)) return review('正选号码', '正选');
  return undefined;
}

export function reviewNestedZodiacDirection(text: string): ReviewedDirectionLabel | undefined {
  const normalized = normalizeRuleText(text);
  const matches = [...normalized.matchAll(/([一二三四五六七八九])肖中特:【([鼠牛虎兔龙蛇马羊猴鸡狗猪]+)】/gu)];
  const words = '零一二三四五六七八九';
  if (matches.length < 2) return undefined;
  // Permit only the observed result-marker preambles and no unparsed
  // prediction segments. The alternatives must be a descending nested chain.
  const residual = normalized.replace(/([一二三四五六七八九])肖中特:【([鼠牛虎兔龙蛇马羊猴鸡狗猪]+)】/gu, '').replace(/[;；]/gu, '');
  if (!/^(?:(?:澳门九一肖|賽马會原创九选一肖|澳门赛码会原创资料→【必中金牌一肖】)?(?:开|開)\?{1,2}(?:准|準)?)?$/u.test(residual)) return undefined;
  let previous: string | undefined;
  for (const match of matches) {
    const count = words.indexOf(match[1]);
    if (!zodiacCount(match[2], count) || (previous && (previous.length !== count + 1 || !previous.startsWith(match[2])))) return undefined;
    previous = match[2];
  }
  return review('多层肖中特', '正选', true);
}
