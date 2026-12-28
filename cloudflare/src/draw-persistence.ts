import type { D1Database } from '@cloudflare/workers-types';

export interface DrawPersistenceInput {
  lotteryId: string;
  issueNo: number;
  issueYear: number;
  drawDate: string;
  /** Source draw timestamp with timezone, when supplied by the feed. */
  drawTime?: string;
  numbers: readonly number[];
  source: string;
  /** The upstream verification flag. Null means the source did not provide it. */
  sourceVerified?: boolean | null;
}

export interface DrawPersistenceResult {
  status: 'inserted' | 'unchanged' | 'conflict';
  issueKey: string;
}

function validDate(value: string, year: number): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value) || Number(value.slice(0, 4)) !== year) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** Store a draw once per lottery/year/issue, retaining its original source and flag. */
export async function persistDrawResult(db: D1Database, input: DrawPersistenceInput): Promise<DrawPersistenceResult> {
  if (!input || typeof input.lotteryId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(input.lotteryId)
    || !Number.isSafeInteger(input.issueNo) || input.issueNo < 1 || input.issueNo > 9999
    || !Number.isSafeInteger(input.issueYear) || input.issueYear < 2000 || input.issueYear > 2100
    || typeof input.drawDate !== 'string' || !validDate(input.drawDate, input.issueYear)
    || (input.drawTime !== undefined && (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u.test(input.drawTime)
      || !Number.isFinite(Date.parse(input.drawTime))
      || new Date(Date.parse(input.drawTime) + 8 * 3_600_000).toISOString().slice(0, 10) !== input.drawDate))
    || !Array.isArray(input.numbers) || input.numbers.length !== 7
    || Array.from(input.numbers).some((n) => !Number.isSafeInteger(n) || n < 1 || n > 49) || new Set(input.numbers).size !== 7
    || typeof input.source !== 'string' || !input.source.trim() || input.source.trim().length > 512
    || (input.sourceVerified != null && typeof input.sourceVerified !== 'boolean')) {
    throw new Error('invalid_draw_result');
  }
  const { lotteryId, issueNo, issueYear, drawDate } = input;
  const numbers = JSON.stringify(input.numbers);
  const issueKey = `${lotteryId}:${issueYear}:${issueNo}`;
  const now = new Date().toISOString();
  const results = await db.batch([
    db.prepare(`INSERT INTO issues(lottery_id,issue_year,issue_no,draw_date,draw_time,numbers_json,source_ref,source_verified,status,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(lottery_id,issue_year,issue_no) DO NOTHING`)
      .bind(lotteryId, issueYear, issueNo, drawDate, input.drawTime ?? null, numbers, input.source.trim(),
        input.sourceVerified == null ? null : Number(input.sourceVerified), input.sourceVerified === true ? 'confirmed' : 'source_reported', now, now),
    // Fill a previously absent flag only for the same source and draw.
    db.prepare(`UPDATE issues SET source_verified=?,status=CASE WHEN ?=1 THEN 'confirmed' ELSE status END,updated_at=?
      WHERE lottery_id=? AND issue_year=? AND issue_no=? AND draw_date=? AND status IN ('confirmed','source_reported')
        AND CASE WHEN json_valid(numbers_json) THEN json(numbers_json) ELSE '' END=?
        AND source_ref=? AND source_verified IS NULL AND ? IS NOT NULL AND ? IS NOT NULL`)
      .bind(input.sourceVerified == null ? null : Number(input.sourceVerified), input.sourceVerified == null ? null : Number(input.sourceVerified), now,
        lotteryId, issueYear, issueNo, drawDate, numbers, input.source.trim(),
        input.sourceVerified == null ? null : Number(input.sourceVerified), input.sourceVerified == null ? null : Number(input.sourceVerified)),
    db.prepare(`SELECT draw_date,status,CASE WHEN json_valid(numbers_json) THEN json(numbers_json) ELSE NULL END AS numbers_json
      FROM issues WHERE lottery_id=? AND issue_year=? AND issue_no=?`)
      .bind(lotteryId, issueYear, issueNo),
  ]);
  const stored = results[2].results?.[0] as { draw_date: string; numbers_json: string | null; status: string } | undefined;
  if (!stored) throw new Error('draw_result_unavailable');
  const status = !['confirmed','source_reported'].includes(stored.status) || stored.draw_date !== drawDate || stored.numbers_json !== numbers
    ? 'conflict' : results[0].meta.changes > 0 ? 'inserted' : 'unchanged';
  return { status, issueKey };
}
