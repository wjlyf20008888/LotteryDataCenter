/** Resolve only a contiguous, same-article sequence against the confirmed
 * collection state and the corresponding dated draw results. */
export interface SequenceState {
  issueNo: number; latestDraw: number; openTime: string; observedAt: string; status: string; source: string;
}
export interface SequenceDraw {
  id: number; lotteryId: string; issueYear: number; issueNo: number; drawDate: string;
  drawTime: string | null; numbersJson: string; sourceRef: string;
}
export interface SequenceArticle {
  id: number; sourceId: number; columnId: number | null; issueNo: number; title: string; body: string;
  sourceArticleId: string | null; sourceUrl: string | null; collectedAt: string; updatedAt: string;
}
export interface SequenceTarget {
  issueNo: number; issueYear: number | null; issueKey: string; issueEpoch: number | null;
  pick: string; fragment: string; sourceId: number; columnId: number; articleId: number | null;
}

function time(s: string | null): number | undefined {
  if (!s) return undefined;
  const parts = /^(\d{4}-\d\d-\d\d)T(\d\d):(\d\d):(\d\d)(?:\.\d+)?(Z|[+-](\d\d):(\d\d))$/u.exec(s);
  if (!parts || Number(parts[2]) > 23 || Number(parts[3]) > 59 || Number(parts[4]) > 59
    || (parts[5] !== 'Z' && (Number(parts[6]) > 14 || Number(parts[7]) > 59
      || (Number(parts[6]) === 14 && Number(parts[7]) !== 0)))) return undefined;
  const day = Date.parse(parts[1] + 'T00:00:00Z');
  if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== parts[1]) return undefined;
  const n = Date.parse(s);
  return Number.isFinite(n) ? n : undefined;
}
function localDate(t: number): string { return new Date(t + 8 * 3_600_000).toISOString().slice(0, 10); }
function issuePrefix(line: string): number | undefined {
  const match = /^(?:第)?(\d{1,4})期/u.exec(line.trim());
  return match ? Number(match[1]) : undefined;
}

export function resolveAnchoredSequence(
  target: SequenceTarget, article: SequenceArticle, state: SequenceState, draws: readonly SequenceDraw[], lotteryId: string,
): number | null {
  const opened = time(state.openTime), observed = time(state.observedAt);
  const collected = time(article.collectedAt), updated = time(article.updatedAt);
  if (state.status !== 'confirmed' || state.source !== 'https://macaumarksix.com/api/macaujc2.com'
    || opened === undefined || observed === undefined || collected === undefined || updated === undefined
    || opened > collected || collected > observed || updated < collected || updated > observed
    || state.issueNo !== state.latestDraw + 1 || state.latestDraw < 2
    || article.issueNo !== state.issueNo || issuePrefix(article.title) !== state.issueNo
    || article.id !== target.articleId || article.sourceId !== target.sourceId || article.columnId !== target.columnId
    || (!article.sourceArticleId && !article.sourceUrl) || article.body.length > 65536
    || target.issueNo < 2 || target.issueNo > state.latestDraw || state.latestDraw - target.issueNo > 9) return null;
  const year = Number(localDate(opened).slice(0, 4));
  if (year < 2000 || year > 2100 || (target.issueYear !== null && target.issueYear !== year)
    || (target.issueKey !== String(target.issueNo) && target.issueKey !== `${year}-${target.issueNo}`
      && !(target.issueEpoch !== null && target.issueKey === `epoch-${target.issueEpoch}-${target.issueNo}`))) return null;
  const pos = article.body.indexOf(target.fragment);
  if (!target.fragment || !target.pick || pos < 0 || article.body.indexOf(target.fragment, pos + 1) >= 0
    || issuePrefix(target.fragment) !== target.issueNo || !target.fragment.split('\n')[0].includes(target.pick)) return null;
  const lines = article.body.split(/\r?\n/u);
  if (lines.length > 512) return null;
  const entries = new Map<number, { special: number; position: number }>();
  let position = 0;
  for (const line of lines) {
    const no = issuePrefix(line);
    if (no === undefined) continue;
    position++;
    const result = /【[^】\r\n]{1,12}】\s*开\s*(\d{1,2})\s*准/u.exec(line);
    if (!result) continue;
    if (entries.has(no)) return null;
    entries.set(no, { special: Number(result[1]), position });
  }
  const byNo = new Map<number, SequenceDraw>();
  for (const d of draws) {
    if (d.lotteryId !== lotteryId || d.issueYear !== year || byNo.has(d.issueNo)) return null;
    byNo.set(d.issueNo, d);
  }
  const anchor = byNo.get(state.latestDraw);
  if (!anchor || anchor.sourceRef !== state.source || time(anchor.drawTime) !== opened
    || anchor.drawDate !== localDate(opened)) return null;
  // Every line from the latest draw to the target must agree with the
  // corresponding special number. Include one older line for the latest draw.
  const last = target.issueNo === state.latestDraw ? target.issueNo - 1 : target.issueNo;
  let previousDate = '';
  let previousPosition: number | undefined;
  for (let no = state.latestDraw; no >= last; no--) {
    const d = byNo.get(no);
    if (!d || (d.sourceRef !== state.source
      && d.sourceRef !== `https://history.macaumarksix.com/history/macaujc2/y/${year}`)
      || !/^\d{4}-\d\d-\d\d$/u.test(d.drawDate) || Number(d.drawDate.slice(0, 4)) !== year) return null;
    const dt = time(d.drawTime);
    if (dt === undefined || localDate(dt) !== d.drawDate || dt > opened) return null;
    if (previousDate) {
      const gap = (Date.parse(previousDate) - Date.parse(d.drawDate)) / 86_400_000;
      if (!(gap > 0 && gap <= 4)) return null;
    }
    previousDate = d.drawDate;
    let numbers: unknown;
    try { numbers = JSON.parse(d.numbersJson); } catch { return null; }
    if (!Array.isArray(numbers) || numbers.length !== 7 || !numbers.every(n => Number.isInteger(n) && n >= 1 && n <= 49)
      || new Set(numbers).size !== 7 || entries.get(no)?.special !== numbers[6]) return null;
    const currentPosition = entries.get(no)!.position;
    if (previousPosition !== undefined && currentPosition !== previousPosition + 1) return null;
    previousPosition = currentPosition;
  }
  return year;
}
