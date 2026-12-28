import { LOTTERY_ID } from './domain';
import { resolveDrawContextProof, type ContextSequenceDraw } from './draw-context-sequence';
import { hasOrganizerClosureView, visibleOrganizerSeries } from './organizer-closure-visibility';

type Database = Pick<D1Database, 'prepare' | 'batch'>;
interface Issue { issueYear: number; issueNo: number }
export interface RecordRange { after: number; through: number; ids?: readonly number[] }

// D1's change metadata can include writes performed by triggers. RETURNING
// identifies only the rows affected by this statement's compare-and-swap.
function sameReturnedIds(rows: unknown[] | undefined, ids: readonly number[]): boolean {
  if (!rows || rows.length !== ids.length) return false;
  const returned = new Set(rows.map((row) => (row as { record_id?: number }).record_id));
  return returned.size === ids.length && ids.every((id) => returned.has(id));
}

/** A page may contain sparse IDs. Restrict expensive evidence work to those
 * exact records instead of every record between its first and last ID. */
export function recordIdsPredicate(range?: RecordRange): string {
  if (!range) return '';
  if (!Number.isSafeInteger(range.after) || !Number.isSafeInteger(range.through) || range.after < 0 || range.through < range.after)
    throw new Error('invalid_draw_record_range');
  if (range.ids === undefined) return '';
  if (!range.ids.length || range.ids.length > 100 || new Set(range.ids).size !== range.ids.length
    || range.ids.some((id) => !Number.isSafeInteger(id) || id <= range.after || id > range.through))
    throw new Error('invalid_draw_record_ids');
  return ` AND r.id IN (${range.ids.join(',')})`;
}
interface ContextRow {
  recordId: number; snapshotId: number; issueNo: number; fragment: string; pick: string;
  matches: number; body: string | null; articleId: number | null; drawDates: string;
}
interface Heading { start: number; no: number; year: number | null; end: number }

/** Only an exact, unique source fragment inside its own issue section supplies context. */
function sections(body: string): Heading[] | undefined {
  if (body.length > 65536) return undefined;
  const lines = body.split('\n');
  if (lines.length > 512) return undefined;
  const headings: Heading[] = [];
  let start = 0;
  for (const line of lines) {
    const normalized = line.trim().replace(/[\s　]/gu, '');
    const match = /^(?:(\d{4})年)?第?(\d{1,4})期(?!开奖时间)/u.exec(normalized);
    if (match) {
      const year = match[1] ? Number(match[1]) : null;
      const no = Number(match[2]);
      if (no > 0 && (year === null || (year >= 2000 && year <= 2100))) {
        if (headings.length) headings[headings.length - 1].end = start;
        headings.push({ start, end: body.length, no, year });
      }
    }
    start += line.length + 1;
  }
  return headings;
}

function contextYear(body: string, headings: Heading[], row: ContextRow): number | null {
  if (!row.fragment || !row.pick || !row.fragment.includes(row.pick)) return null;
  const pos = body.indexOf(row.fragment);
  if (pos < 0 || body.indexOf(row.fragment, pos + 1) >= 0) return null;
  const heading = headings.find((h) => h.start <= pos && pos + row.fragment.length <= h.end);
  if (!heading || heading.no !== row.issueNo) return null;
  const dates = new Set<string>(JSON.parse(row.drawDates) as string[]);
  const years = new Set<number>(heading.year === null ? [] : [heading.year]);
  const marker = `${row.issueNo}期开奖时间`;
  const lines = body.slice(heading.start, heading.end).split('\n').map((line) => line.trim());
  for (const line of lines) {
    if (!line.startsWith(marker)) continue;
    const match = /^(\d{4})年(\d{1,2})月(\d{1,2})(?=日|\s|[）) ，,]|$)/u.exec(line.slice(marker.length));
    if (!match) return -1;
    const date = `${match[1]}-${match[2].padStart(2, '0')}-${match[3].padStart(2, '0')}`;
    if (!dates.has(date)) return -1;
    years.add(Number(match[1]));
  }
  return years.size > 1 ? -1 : years.size === 1 ? [...years][0] : null;
}

// Some retained snapshots concatenate several issue lines. The target line
// must exist uniquely in the article; the remaining snapshot can be normalized
// differently from the article and is not evidence for this record.
function targetContextFragment(row: EvidenceState): string {
  const line = row.fragment.split(/\r?\n/u)[0];
  const heading = /^\s*(?:(\d{4})年\s*)?第?\s*(\d{1,4})\s*期/u.exec(line);
  if (!heading || Number(heading[2]) !== row.issueNo || !row.pick || !line.includes(row.pick) || !row.body) return row.fragment;
  const at = row.body.indexOf(line);
  return at >= 0 && row.body.indexOf(line, at + 1) < 0 ? line : row.fragment;
}


type CorroborationResolver = (draw: {
  lotteryId: string; issueYear: number; issueNo: number; drawDate: string | null; numbersJson: string | null;
}, evidence: readonly {
  lotteryId: string; issueYear: number; issueNo: number; drawDate: string;
  numbersJson: string; url: string; kind: string; reviewedAt: string;
}[]) => 'corroborated' | 'conflict' | 'unknown';

interface EvidenceState {
  recordId: number; snapshotId: number; issueNo: number; fragment: string; pick: string;
  matches: number; articleId: number | null; body: string | null; title: string | null; collectedAt: string | null;
}
interface IssueState {
  id: number; lotteryId: string; year: number | null; no: number; date: string | null;
  numbers: string | null; verified: number | null; valid: number; evidenceCount: number;
  evidence: Parameters<CorroborationResolver>[1];
}

const lotterySql = "'" + LOTTERY_ID.replaceAll("'", "''") + "'";

// A canonical, ordered snapshot includes invalid issue rows as well. A newly
// inserted row for the same number, even in another year, changes the fence.
function issueStateSql(nos: readonly number[]): string {
  return `(SELECT json_group_array(json(obj)) FROM (
    SELECT json_object('id',i.id,'lotteryId',i.lottery_id,'year',i.issue_year,'no',i.issue_no,
      'date',i.draw_date,'numbers',i.numbers_json,'verified',i.source_verified,
      'valid',CASE WHEN d.id IS NULL THEN 0 ELSE 1 END,
      'version',json_array(i.updated_at,i.created_at,i.status,i.draw_time,i.source_id,i.source_ref),
      'evidenceCount',(SELECT count(*) FROM draw_source_corroborations c WHERE c.issue_id=i.id),
      'evidence',json((SELECT json_group_array(json(z.obj)) FROM (
        SELECT json_object('lotteryId',c.lottery_id,'issueYear',c.issue_year,'issueNo',c.issue_no,
          'drawDate',c.draw_date,'numbersJson',c.numbers_json,'url',c.evidence_url,
          'kind',c.evidence_kind,'reviewedAt',c.reviewed_at) AS obj
        FROM draw_source_corroborations c WHERE c.issue_id=i.id ORDER BY c.evidence_url LIMIT 17
      ) z))) AS obj
    FROM issues i LEFT JOIN draw_results d ON d.id=i.id
    WHERE i.lottery_id=${lotterySql} AND i.issue_no IN (${nos.join(',')})
    ORDER BY i.id LIMIT 20001
  ))`;
}

function evidenceStateSql(ids: readonly number[], visible: string): string {
  return `(SELECT json_group_array(json(obj)) FROM (
    SELECT json_object('recordId',r.id,'snapshotId',e.id,'issueNo',r.issue_no,
      'fragment',e.body_fragment,'pick',e.pick_text,
      'matches',CASE WHEN e.pick_text=r.pick_text AND e.numbers_json=r.numbers_json AND e.direction=s.direction THEN 1 ELSE 0 END,
      'articleId',a.id,'body',a.body_text,'title',a.title,'collectedAt',a.collected_at,
      'versions',json_array(r.updated_at,r.issue_key,r.issue_year,r.issue_epoch,r.article_id,r.pick_text,r.numbers_json,
        s.id,s.updated_at,s.source_id,s.column_id,s.direction,s.recognition_status,
        e.issue_key,e.issue_year,e.issue_epoch,e.source_id,e.column_id,e.direction,e.numbers_json,e.article_id,
        a.updated_at,a.content_hash,a.source_id,a.lottery_id,src.lottery_id)) AS obj
    FROM article_organizer_records r JOIN article_organizer_series s ON s.id=r.series_id
    JOIN sources src ON src.id=s.source_id
    JOIN article_organizer_evidence_snapshots e ON e.record_id=r.id AND e.source_id=s.source_id
      AND e.column_id=s.column_id AND e.issue_no=r.issue_no
      AND (e.issue_key=r.issue_key OR (r.issue_year IS NOT NULL AND r.issue_key=printf('%d-%d',r.issue_year,r.issue_no)
        AND (e.issue_key=CAST(r.issue_no AS TEXT) OR (r.issue_epoch IS NOT NULL AND e.issue_key=printf('epoch-%d-%d',r.issue_epoch,r.issue_no)))))
    LEFT JOIN articles a ON a.id=e.article_id AND a.source_id=s.source_id
    WHERE r.id IN (${ids.join(',')}) AND r.mark='observed' AND (${visible})
      AND COALESCE(a.lottery_id,src.lottery_id)=${lotterySql}
    ORDER BY r.id,e.id LIMIT 501
  ))`;
}

function recordStateSql(ids: readonly number[], visible: string): string {
  return `(SELECT json_group_array(json(obj)) FROM (
    SELECT json_object('id',r.id,'issueNo',r.issue_no,'body',a.body_text,
      'versions',json_array(r.series_id,r.issue_key,r.issue_year,r.issue_epoch,r.article_id,r.mark,r.pick_text,r.numbers_json,r.updated_at,
        s.source_id,s.column_id,s.direction,s.updated_at,s.recognition_status,src.lottery_id,
        a.id,a.source_id,a.lottery_id,a.title,a.collected_at,a.updated_at,a.content_hash)) AS obj
    FROM article_organizer_records r JOIN article_organizer_series s ON s.id=r.series_id
    JOIN sources src ON src.id=s.source_id
    LEFT JOIN articles a ON a.id=r.article_id AND a.source_id=s.source_id
    WHERE r.id IN (${ids.join(',')}) AND r.mark='observed' AND (${visible})
      AND COALESCE(a.lottery_id,src.lottery_id)=${lotterySql} ORDER BY r.id
  ))`;
}

function verifiedDraws(rows: IssueState[], corroborate: CorroborationResolver): ContextSequenceDraw[] {
  const draws: ContextSequenceDraw[] = [];
  for (const r of rows) {
    if (!r.valid || r.year === null || !r.date || !r.numbers) continue;
    let numbers: unknown;
    try { numbers = JSON.parse(r.numbers); } catch { continue; }
    if (!Array.isArray(numbers) || numbers.length !== 7 || !numbers.every((n) => Number.isInteger(n) && n >= 1 && n <= 49)
      || new Set(numbers).size !== 7) continue;
    const verification = r.verified === 1 ? 'source_verified'
      : r.evidenceCount <= 16 && corroborate({ lotteryId: r.lotteryId, issueYear: r.year, issueNo: r.no,
        drawDate: r.date, numbersJson: r.numbers }, r.evidence) === 'corroborated' ? 'public_corroborated' : 'unverified';
    draws.push({ issueId: r.id, issueYear: r.year, issueNo: r.no, drawDate: r.date, numbers, verification });
  }
  return draws;
}

/** Re-evaluate legacy NULL caches. Each page reads the actual issues and public
 * evidence once. The same D1 transaction compares both full input snapshots and
 * the claim token before publishing any context. */
export async function prepareDrawYearContexts(db: Database, issues: readonly Issue[], range: RecordRange | undefined,
  corroborate: CorroborationResolver): Promise<void> {
  if (!issues.length) return;
  const exactIds = recordIdsPredicate(range);
  const visible = visibleOrganizerSeries('s', await hasOrganizerClosureView(db));
  const nos = JSON.stringify([...new Set(issues.map((i) => i.issueNo))]);
  let after = 0;
  for (;;) {
    // Estimate the JSON payload before claiming a page. Evidence can repeat
    // article bodies, so a fixed large row count can exceed the D1 row limit.
    const candidates = await db.prepare(`SELECT r.id, 2*(4096+length(json_quote(coalesce(a.body_text,'')))+
      coalesce((SELECT sum(2048+length(json_quote(coalesce(e.body_fragment,'')))+
        length(json_quote(coalesce(e.raw_title,'')))+length(json_quote(coalesce(ea.body_text,''))))
        FROM article_organizer_evidence_snapshots e LEFT JOIN articles ea ON ea.id=e.article_id
        WHERE e.record_id=r.id),0)) AS estimated_size FROM article_organizer_records r
      JOIN article_organizer_series s ON s.id=r.series_id JOIN sources src ON src.id=s.source_id
      LEFT JOIN articles a ON a.id=r.article_id AND a.source_id=s.source_id
      WHERE r.id>? AND r.id<=? ${exactIds} AND r.mark='observed' AND r.issue_no IN (SELECT value FROM json_each(?)) AND ${visible}
        AND COALESCE(a.lottery_id,src.lottery_id)=? AND NOT EXISTS (
          SELECT 1 FROM draw_year_contexts c WHERE c.record_id=r.id AND c.token='ready' AND c.sequence_dependencies IS NOT NULL)
      ORDER BY r.id LIMIT 50`).bind(Math.max(after, range?.after ?? 0), range?.through ?? Number.MAX_SAFE_INTEGER, nos, LOTTERY_ID).all<{ id: number; estimated_size: number }>();
    const ids: number[] = [];
    let estimated = 0;
    for (const row of candidates.results ?? []) {
      if (ids.length && estimated + row.estimated_size > 700_000) break;
      ids.push(row.id);
      estimated += row.estimated_size;
    }
    if (ids.some((id) => !Number.isSafeInteger(id) || id <= 0)) throw new Error('invalid_draw_context_record_id');
    if (!ids.length) break;
    after = ids[ids.length - 1];
    const token = `checking:${crypto.randomUUID()}`;
    const [claim] = await db.batch([db.prepare(`INSERT INTO draw_year_contexts(record_id,issue_year,snapshot_ids,token,sequence_dependencies)
      SELECT r.id,NULL,'[]',?,NULL FROM article_organizer_records r JOIN json_each(?) j ON r.id=j.value WHERE 1
      ON CONFLICT(record_id) DO UPDATE SET issue_year=NULL,snapshot_ids='[]',token=excluded.token,sequence_dependencies=NULL
        WHERE draw_year_contexts.token<>'ready' OR draw_year_contexts.sequence_dependencies IS NULL RETURNING record_id`).bind(token, JSON.stringify(ids))]);
    if (!claim.success || !sameReturnedIds(claim.results, ids)) throw new Error('draw_year_context_claim_changed');


    const recordSql = recordStateSql(ids, visible);
    const recordRead = await db.prepare(`SELECT ${recordSql} AS state`).bind().all<{ state: string }>();
    const recordState = recordRead.results?.[0]?.state ?? '[]';
    if (recordState.length > 1_000_000) throw new Error('draw_year_context_record_limit');
    const records = JSON.parse(recordState) as Array<{ id: number; issueNo: number; body: string | null }>;
    if (records.length !== ids.length) throw new Error('draw_year_context_changed');

    const evidenceSql = evidenceStateSql(ids, visible);
    const read = await db.prepare(`SELECT ${evidenceSql} AS state`).bind().all<{ state: string }>();
    const evidenceState = read.results?.[0]?.state ?? '[]';
    if (evidenceState.length > 1_000_000) throw new Error('draw_year_context_evidence_limit');
    const evidence = JSON.parse(evidenceState) as EvidenceState[];
    if (evidence.length > 500) throw new Error('draw_year_context_evidence_limit');
    const allNos = new Set<number>();
    const recordNos = new Map<number, Set<number>>();
    const addNumbers = (id: number, no: number, body: string | null) => {
      if (!Number.isSafeInteger(no) || no < 1 || no > 9999) throw new Error('invalid_draw_context_issue_no');
      const numbers = recordNos.get(id) ?? new Set<number>();
      numbers.add(no); allNos.add(no);
      if (body !== null) {
        const headings = sections(body);
        if (!headings) throw new Error('draw_year_context_body_limit');
        for (const h of headings) { numbers.add(h.no); allNos.add(h.no); }
      }
      recordNos.set(id, numbers);
    };
    // Even records without snapshots depend on their own issue and article.
    for (const row of records) addNumbers(row.id, row.issueNo, row.body);
    for (const row of evidence) addNumbers(row.recordId, row.issueNo, row.body);
    const issueNos = [...allNos].sort((a, b) => a - b);
    const drawSql = issueStateSql(issueNos);
    const drawRead = await db.prepare(`SELECT ${drawSql} AS state`).bind().all<{ state: string }>();
    const drawState = drawRead.results?.[0]?.state ?? '[]';
    if (drawState.length > 1_000_000) throw new Error('draw_year_context_draw_limit');
    const rows = JSON.parse(drawState) as IssueState[];
    if (rows.length > 20000) throw new Error('draw_year_context_draw_limit');
    if (rows.some((r) => r.evidenceCount > 16)) throw new Error('draw_year_context_corroboration_limit');
    const rowsByNumber = new Map<number, IssueState[]>();
    for (const row of rows) {
      const sameNumber = rowsByNumber.get(row.no) ?? [];
      sameNumber.push(row); rowsByNumber.set(row.no, sameNumber);
    }
    const draws = verifiedDraws(rows, corroborate);
    const byRecord = new Map<number, { years: Set<number>; matches: number[]; all: number[] }>();
    for (const row of evidence) {
      if (row.articleId === null || row.body === null || row.title === null || !row.collectedAt || !row.fragment || !row.pick
        || !row.fragment.includes(row.pick)) continue;
      const fragment = targetContextFragment(row);
      const at = row.body.indexOf(fragment);
      if (at < 0 || row.body.indexOf(fragment, at + 1) >= 0) continue;
      const heads = sections(row.body);
      if (!heads) continue;
      const sequence = row.matches ? resolveDrawContextProof({ title: row.title, body: row.body, targetIssueNo: row.issueNo,
        uniqueFragment: fragment, collectedAt: row.collectedAt, draws }) : null;
      const explicit = contextYear(row.body, heads, { ...row, fragment, drawDates: JSON.stringify(
        draws.filter((d) => d.issueNo === row.issueNo && d.verification !== 'unverified').map((d) => d.drawDate)) });
      const year = sequence && explicit !== null && explicit !== sequence.year ? -1 : sequence?.year ?? explicit;
      if (year === null) continue;
      const entry = byRecord.get(row.recordId) ?? { years: new Set<number>(), matches: [], all: [] };
      entry.years.add(year);
      entry.all.push(row.snapshotId);
      if (row.matches) entry.matches.push(row.snapshotId);
      byRecord.set(row.recordId, entry);
    }
    const values = ids.map((id) => {
      const entry = byRecord.get(id);
      const proposedYear = !entry ? null : entry.years.size > 1 || entry.years.has(-1) ? -1 : entry.matches.length ? [...entry.years][0] : null;
      // A positive context still requires a target issue row. Its missing-number
      // dependency makes the negative cache retry when that row arrives.
      const targetNo = records.find((r) => r.id === id)!.issueNo;
      const year = proposedYear !== null && proposedYear > 0 && !rowsByNumber.has(targetNo) ? null : proposedYear;
      // Include every same-number row across years. A missing row gets a
      // null-ID dependency so a future insert invalidates this result too.
      const needed = recordNos.get(id)!;
      const dependencies: Array<{ issueId: number | null; issueNo: number }> = [];
      for (const no of [...needed].sort((a, b) => a - b)) {
        const sameNumber = rowsByNumber.get(no) ?? [];
        if (sameNumber.length) for (const r of sameNumber) dependencies.push({ issueId: r.id, issueNo: no });
        else dependencies.push({ issueId: null, issueNo: no });
      }
      // Keep -1 for a proven contradiction, which vetoes explicit SQL proof.
      // A completed check without proof is a ready cache with a NULL year.
      return [id, year, JSON.stringify(year === -1 ? entry!.all : year === null ? [] : entry!.matches),
        JSON.stringify(dependencies), 'ready'];
    });
    const payload = JSON.stringify(values);
    const [write] = await db.batch([db.prepare(`UPDATE draw_year_contexts SET
      issue_year=(SELECT json_extract(j.value,'$[1]') FROM json_each(?) j WHERE json_extract(j.value,'$[0]')=record_id),
      snapshot_ids=(SELECT json_extract(j.value,'$[2]') FROM json_each(?) j WHERE json_extract(j.value,'$[0]')=record_id),
      sequence_dependencies=(SELECT json_extract(j.value,'$[3]') FROM json_each(?) j WHERE json_extract(j.value,'$[0]')=record_id),
      token=(SELECT json_extract(j.value,'$[4]') FROM json_each(?) j WHERE json_extract(j.value,'$[0]')=record_id)
      WHERE record_id IN (SELECT json_extract(value,'$[0]') FROM json_each(?))
        AND token=? AND ${drawSql}=? AND ${evidenceSql}=? AND ${recordSql}=? RETURNING record_id`)
      .bind(payload, payload, payload, payload, payload, token, drawState, evidenceState, recordState)]);
    if (!write.success || !sameReturnedIds(write.results, ids)) throw new Error('draw_year_context_changed');

  }
}
