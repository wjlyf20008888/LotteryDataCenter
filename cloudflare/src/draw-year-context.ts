import { LOTTERY_ID } from './domain';

type Database = Pick<D1Database, 'prepare' | 'batch'>;
interface Issue { issueYear: number; issueNo: number }
export interface RecordRange { after: number; through: number }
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

/** Cache both positive and negative source-context checks. Input triggers remove
 * claims on changes, and the token fences publication against concurrent edits. */
export async function prepareDrawYearContexts(
  db: Database, issues: readonly Issue[], range?: RecordRange, recordIds?: readonly number[],
): Promise<void> {
  if (!issues.length) return;
  if (recordIds && (recordIds.length > 100 || recordIds.some((id) => !Number.isSafeInteger(id) || id < 1)))
    throw new Error('invalid_draw_year_context_record_ids');
  if (recordIds?.length === 0) return;
  const nos = JSON.stringify([...new Set(issues.map((i) => i.issueNo))]);
  const idsJson = recordIds ? JSON.stringify([...new Set(recordIds)]) : undefined;
  const idsSql = idsJson === undefined ? '' : 'AND r.id IN (SELECT value FROM json_each(?))';
  let after = 0;
  for (;;) {
    const candidates = await db.prepare(`SELECT r.id FROM article_organizer_records r
      JOIN article_organizer_series s ON s.id=r.series_id JOIN sources src ON src.id=s.source_id
      LEFT JOIN articles a ON a.id=r.article_id AND a.source_id=s.source_id
      WHERE r.id>? AND r.id<=? AND r.mark='observed' AND r.issue_no IN (SELECT value FROM json_each(?))
        ${idsSql} AND COALESCE(a.lottery_id,src.lottery_id)=? AND NOT EXISTS (
          SELECT 1 FROM draw_year_contexts c WHERE c.record_id=r.id AND c.token='ready')
      ORDER BY r.id LIMIT 100`).bind(Math.max(after, range?.after ?? 0), range?.through ?? Number.MAX_SAFE_INTEGER, nos,
        ...(idsJson === undefined ? [] : [idsJson]), LOTTERY_ID).all<{ id: number }>();
    const ids = (candidates.results ?? []).map((r) => r.id);
    if (!ids.length) break;
    after = ids[ids.length - 1];
    const token = `checking:${crypto.randomUUID()}`;
    const claims = await db.batch([db.prepare(`INSERT INTO draw_year_contexts(record_id,issue_year,snapshot_ids,token)
      SELECT r.id,NULL,'[]',? FROM article_organizer_records r JOIN json_each(?) j ON r.id=j.value WHERE 1
      ON CONFLICT(record_id) DO UPDATE SET issue_year=NULL,snapshot_ids='[]',token=excluded.token
        WHERE draw_year_contexts.token<>'ready'`).bind(token, JSON.stringify(ids))]);
    if (claims.some((r) => !r.success)) throw new Error('draw_year_context_claim_failed');
    const evidence = await db.prepare(`SELECT r.id AS recordId,e.id AS snapshotId,r.issue_no AS issueNo,
      e.body_fragment AS fragment,e.pick_text AS pick,
      CASE WHEN e.pick_text=r.pick_text AND e.numbers_json=r.numbers_json AND e.direction=s.direction THEN 1 ELSE 0 END AS matches,
      a.id AS articleId,a.body_text AS body,
      (SELECT json_group_array(d.draw_date) FROM draw_results d WHERE d.lottery_id=? AND d.issue_no=r.issue_no) AS drawDates
      FROM draw_year_contexts c JOIN article_organizer_records r ON r.id=c.record_id
      JOIN article_organizer_series s ON s.id=r.series_id
      JOIN article_organizer_evidence_snapshots e ON e.record_id=r.id AND e.source_id=s.source_id
        AND e.column_id=s.column_id AND e.issue_no=r.issue_no
        AND (e.issue_key=r.issue_key OR (r.issue_year IS NOT NULL AND r.issue_key=printf('%d-%d',r.issue_year,r.issue_no)
          AND (e.issue_key=CAST(r.issue_no AS TEXT) OR (r.issue_epoch IS NOT NULL AND e.issue_key=printf('epoch-%d-%d',r.issue_epoch,r.issue_no)))))
      LEFT JOIN articles a ON a.id=e.article_id AND a.source_id=s.source_id
      WHERE c.token=? AND c.record_id IN (SELECT value FROM json_each(?)) ORDER BY r.id,e.id LIMIT 5001`)
      .bind(LOTTERY_ID, token, JSON.stringify(ids)).all<ContextRow>();
    if ((evidence.results?.length ?? 0) > 5000) throw new Error('draw_year_context_evidence_limit');
    const byRecord = new Map<number, { years: Set<number>; matches: number[]; all: number[] }>();
    const articles = new Map<number, { body: string; headings: Heading[] | undefined }>();
    for (const row of evidence.results ?? []) {
      if (row.articleId === null || row.body === null) continue;
      let article = articles.get(row.articleId);
      if (!article) { article = { body: row.body, headings: sections(row.body) }; articles.set(row.articleId, article); }
      if (!article.headings) continue;
      const year = contextYear(article.body, article.headings, row);
      if (year === null) continue;
      const entry = byRecord.get(row.recordId) ?? { years: new Set<number>(), matches: [], all: [] };
      entry.years.add(year); entry.all.push(row.snapshotId);
      if (row.matches) entry.matches.push(row.snapshotId);
      byRecord.set(row.recordId, entry);
    }
    const values = ids.map((id) => {
      const entry = byRecord.get(id);
      const year = !entry ? null : entry.years.size > 1 || entry.years.has(-1) ? -1 : entry.matches.length ? [...entry.years][0] : null;
      return [id, year, JSON.stringify(year === -1 ? entry!.all : entry?.matches ?? [])];
    });
    const [write] = await db.batch([db.prepare(`UPDATE draw_year_contexts SET
      issue_year=(SELECT json_extract(j.value,'$[1]') FROM json_each(?) j WHERE json_extract(j.value,'$[0]')=record_id),
      snapshot_ids=(SELECT json_extract(j.value,'$[2]') FROM json_each(?) j WHERE json_extract(j.value,'$[0]')=record_id),token='ready'
      WHERE token=?`).bind(JSON.stringify(values), JSON.stringify(values), token)]);
    if (!write.success || write.meta.changes !== ids.length) throw new Error('draw_year_context_changed');
  }
}
