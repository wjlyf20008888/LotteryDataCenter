/** `public_corroborated` means the caller has already checked two independent
 * public sources for this exact identity, date and ordered result. */
export interface ContextSequenceDraw {
  /** Primary key of issues / draw_results. */
  issueId: number;
  issueYear: number;
  issueNo: number;
  drawDate: string;
  numbers: readonly number[];
  verification: 'source_verified' | 'public_corroborated' | 'unverified' | null;
}

export interface DrawContextSequenceInput {
  title: string;
  body: string;
  targetIssueNo: number;
  uniqueFragment: string;
  collectedAt: string;
  /** All draws must belong to the same lottery as the article. */
  draws: readonly ContextSequenceDraw[];
}

export interface DrawSequenceDependency { issueId: number; issueNo: number }
export interface DrawContextSequenceProof {
  issueYear: number;
  dependencies: DrawSequenceDependency[];
}
export interface DrawContextProof { year: number; issueNos: number[] }

interface Line { start: number; end: number; text: string }
interface Heading { start: number; no: number; year: number | null }

function calendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

function collectionDay(value: string): string | null {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-](\d{2}):(\d{2}))$/u.exec(value);
  if (!m || !calendarDate(m[1]) || +m[2] > 23 || +m[3] > 59 || +m[4] > 59
    || (m[5] !== 'Z' && (+m[6] > 14 || +m[7] > 59 || (+m[6] === 14 && +m[7] !== 0)))) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time + 8 * 3600000).toISOString().slice(0, 10) : null;
}

function validDraw(d: ContextSequenceDraw): boolean {
  return (d.verification === 'source_verified' || d.verification === 'public_corroborated')
    && Number.isSafeInteger(d.issueId) && d.issueId > 0
    && Number.isSafeInteger(d.issueYear) && d.issueYear >= 2000 && d.issueYear <= 2100
    && Number.isSafeInteger(d.issueNo) && d.issueNo >= 1 && d.issueNo <= 9999
    && calendarDate(d.drawDate) && d.drawDate.startsWith(`${d.issueYear}-`)
    && Array.isArray(d.numbers) && d.numbers.length === 7
    && d.numbers.every((n) => Number.isInteger(n) && n >= 1 && n <= 49) && new Set(d.numbers).size === 7;
}

function heading(line: Line): Heading | null {
  const m = /^\s*(?:(\d{4})年\s*)?第?\s*(\d{1,4})\s*期/u.exec(line.text);
  return m ? { start: line.start, no: +m[2], year: m[1] ? +m[1] : null } : null;
}

/** A section must have exactly one result marker. Unknown markers are allowed
 * only for the target, whose draw may not have happened at collection time. */
function resultMarker(section: string): number | '?' | null | undefined {
  const matches = [...section.matchAll(/开(?:奖(?:号码|结果)?)?\s*[:：]?\s*([\d?？]+)/gu)];
  if (!matches.length) return undefined;
  if (matches.length !== 1 || matches[0][1].length > 2) return null;
  const value = matches[0][1];
  if (/^[?？]{1,2}$/u.test(value)) return '?';
  if (!/^\d{2}$/u.test(value)) return null;
  const n = +value;
  return n >= 1 && n <= 49 ? n : null;
}

/** Resolve a uniquely titled target using a nearby run of three consecutive
 * trusted results. The target may be at either end or inside that run.
 * Dates use the Beijing calendar. */
function resolveProof(input: DrawContextSequenceInput): (DrawContextProof & DrawContextSequenceProof) | null {
  const { title, body, targetIssueNo, uniqueFragment, draws } = input;
  const day = collectionDay(input.collectedAt);
  if (!day || !Number.isSafeInteger(targetIssueNo) || targetIssueNo < 4 || targetIssueNo > 9999
    || !uniqueFragment.trim() || title.length > 4096 || body.length > 65536 || draws.length > 20000) return null;
  const titleIssues = [...title.matchAll(/(?<!\d)(?:(\d{4})年\s*)?第?\s*(\d{1,4})\s*期/gu)];
  if (titleIssues.length !== 1 || +titleIssues[0][2] < targetIssueNo) return null;
  const titleIssueNo = +titleIssues[0][2];
  const titleYear = titleIssues[0][1] ? +titleIssues[0][1] : null;
  const pos = body.indexOf(uniqueFragment);
  if (pos < 0 || body.indexOf(uniqueFragment, pos + 1) >= 0) return null;

  const lines: Line[] = [];
  let offset = 0;
  for (const raw of body.split('\n')) {
    lines.push({ start: offset, end: offset + raw.length, text: raw.replace(/\r$/u, '') });
    offset += raw.length + 1;
  }
  if (lines.length > 512) return null;
  const at = lines.findIndex((line) => line.start <= pos && pos <= line.end);
  if (at < 0) return null;
  let first = at;
  let last = at;
  while (first > 0 && lines[first - 1].text.trim()) first--;
  while (last + 1 < lines.length && lines[last + 1].text.trim()) last++;
  if (!lines[at].text.trim() || pos + uniqueFragment.length > lines[last].end) return null;
  let heads = lines.slice(first, last + 1).flatMap((line) => {
    const h = heading(line);
    return h ? [h] : [];
  });
  // Some sources repeat the exact article title as the first body line.
  // Skip it only when the next line starts the actual same-issue section.
  const titleLine = lines[first];
  const nextLine = lines[first + 1];
  if (heads.length >= 2 && titleLine.text.trim() === title.trim() && heads[0].start === titleLine.start
    && nextLine && heads[1].start === nextLine.start && heads[0].no === titleIssueNo
    && heads[1].no === titleIssueNo && resultMarker(titleLine.text) === undefined) heads = heads.slice(1);
  if (!heads.length || heads[0].no !== titleIssueNo) return null;
  const targets = heads.filter((h) => h.no === targetIssueNo);
  if (targets.length !== 1) return null;
  const index = heads.indexOf(targets[0]);
  const targetEnd = heads[index + 1]?.start ?? lines[last].end;
  if (pos < targets[0].start || pos + uniqueFragment.length > targetEnd || heads.length < 3) return null;

  const sections = heads.map((h, i) => ({
    ...h, marker: resultMarker(body.slice(h.start, heads[i + 1]?.start ?? lines[last].end)),
    explicitYears: [...body.slice(h.start, heads[i + 1]?.start ?? lines[last].end).matchAll(/(?<!\d)(\d{4})年/gu)].map((m) => +m[1]),
  }));
  if (sections.some((s, i) => s.no < 1 || (i > 0 && s.no >= sections[i - 1].no))) return null;

  const byKey = new Map<string, ContextSequenceDraw | null>();
  for (const draw of draws) {
    if (!validDraw(draw)) continue;
    const key = `${draw.issueYear}-${draw.issueNo}`;
    // Even identical duplicates are ambiguous input and cannot prove a year.
    byKey.set(key, byKey.has(key) ? null : draw);
  }
  const years = new Set(draws.filter(validDraw).map((d) => d.issueYear));
  const anchors: number[] = [];
  for (let i = 0; i + 2 < sections.length; i++) {
    if (sections[i].no === sections[i + 1].no + 1 && sections[i + 1].no === sections[i + 2].no + 1
      && sections.slice(i, i + 3).every((s) => typeof s.marker === 'number')) anchors.push(i);
  }
  // Prefer the shortest contiguous path from the target to the anchor.
  const span = (i: number) => [Math.min(i, index), Math.max(i + 2, index)] as const;
  anchors.sort((a, b) => (span(a)[1] - span(a)[0]) - (span(b)[1] - span(b)[0]) || a - b);
  const proven: (DrawContextProof & DrawContextSequenceProof)[] = [];
  for (const year of years) {
    if ((titleYear !== null && titleYear !== year) || sections.some((s) => s.explicitYears.some((y) => y !== year))) continue;
    for (const anchor of anchors) {
      const [start, end] = span(anchor);
      let contiguous = true;
      for (let i = start + 1; i <= end; i++) if (sections[i - 1].no !== sections[i].no + 1) contiguous = false;
      if (!contiguous) continue;
      let previousDate: string | null = null;
      let matches = true;
      const used: { no: number; draw?: ContextSequenceDraw }[] = [];
      for (let i = start; i < sections.length; i++) {
        const s = sections[i];
        // An unknown target has no draw dependency, but its issue number is
        // retained so a future result can invalidate the cached proof.
        if (i === index && (s.marker === '?' || s.marker === undefined)) {
          used.push({ no: s.no });
          continue;
        }
        const d = byKey.get(`${year}-${s.no}`);
        if (!d || typeof s.marker !== 'number') {
          // Missing older evidence may end the check only after the anchor.
          if (i > end && d !== null) break;
          matches = false;
          break;
        }
        if (d.drawDate > day || d.numbers[6] !== s.marker || (previousDate !== null && d.drawDate >= previousDate)) {
          matches = false;
          break;
        }
        previousDate = d.drawDate;
        used.push({ no: s.no, draw: d });
      }
      if (!matches) continue;
      proven.push({ year, issueYear: year, issueNos: used.map((u) => u.no),
        dependencies: used.flatMap((u) => u.draw ? [{ issueId: u.draw.issueId, issueNo: u.no }] : []) });
      break;
    }
  }
  return proven.length === 1 ? proven[0] : null;
}

/** Minimal invalidation keys, including the target even if its result is unknown. */
export function resolveDrawContextProof(input: DrawContextSequenceInput): DrawContextProof | null {
  const proof = resolveProof(input);
  return proof ? { year: proof.year, issueNos: proof.issueNos } : null;
}

/** Auditable IDs for the trusted draws actually read as evidence. */
export function resolveDrawContextSequence(input: DrawContextSequenceInput): DrawContextSequenceProof | null {
  const proof = resolveProof(input);
  return proof ? { issueYear: proof.issueYear, dependencies: proof.dependencies } : null;
}

/** Convenience API for callers that do not persist a proof. */
export function resolveDrawContextYear(input: DrawContextSequenceInput): number | null {
  return resolveDrawContextSequence(input)?.issueYear ?? null;
}
