import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const sourceRefs = [
  'https://macaumarksix.com/api/macaujc2.com',
  'https://history.macaumarksix.com/history/macaujc2/y/',
];
const quote = (value) => `'${String(value).replaceAll("'", "''")}'`;

/** Generate bounded, idempotent SQL. This module never connects to D1. */
export function prepareCorroborationSql(document) {
  if (document?.lotteryId !== 'new_macau_mark_six' || !Array.isArray(document.draws) || !document.draws.length
    || document.draws.length > 100 || !Array.isArray(document.evidenceUrls) || document.evidenceUrls.length !== 2
    || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(document.reviewedAt ?? '')
    || !Number.isFinite(Date.parse(document.reviewedAt))) throw new Error('invalid_corroboration_document');
  const urls = document.evidenceUrls.map((value) => {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.hostname.endsWith('macaumarksix.com')) {
      throw new Error('invalid_evidence_url');
    }
    return url;
  });
  if (new Set(urls.map((url) => url.hostname)).size !== 2) throw new Error('distinct_evidence_hosts_required');
  const seen = new Set();
  const sql = [];
  for (const draw of document.draws) {
    const { year, issue, date, numbers } = draw;
    const parsed = new Date(`${date}T00:00:00.000Z`);
    if (!Number.isSafeInteger(year) || year < 2000 || year > 2100 || !Number.isSafeInteger(issue) || issue < 1 || issue > 9999
      || !Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date || Number(date.slice(0, 4)) !== year
      || !Array.isArray(numbers) || numbers.length !== 7 || new Set(numbers).size !== 7
      || numbers.some((n) => !Number.isSafeInteger(n) || n < 1 || n > 49) || seen.has(`${year}:${issue}`)) {
      throw new Error('invalid_corroboration_draw');
    }
    seen.add(`${year}:${issue}`);
    const ordered = quote(JSON.stringify(numbers));
    for (const url of urls) {
      // A publication is attached only to the exact existing draw. No issue,
      // original source flag, prediction or business record is changed.
      sql.push(`INSERT INTO draw_source_corroborations
        (issue_id,lottery_id,issue_year,issue_no,draw_date,numbers_json,evidence_url,evidence_kind,reviewed_at)
        SELECT id,lottery_id,issue_year,issue_no,draw_date,json(numbers_json),${quote(url.href)},'public_corroboration',${quote(document.reviewedAt)}
        FROM issues WHERE lottery_id=${quote(document.lotteryId)} AND issue_year=${year} AND issue_no=${issue}
          AND draw_date=${quote(date)} AND status IN ('confirmed','source_reported')
          AND source_ref IN (${quote(sourceRefs[0])},${quote(sourceRefs[1] + year)})
          AND CASE WHEN json_valid(numbers_json) THEN json(numbers_json) ELSE '' END=${ordered}
        ON CONFLICT(issue_id,evidence_url) DO NOTHING;`);
    }
  }
  return sql.join('\n\n') + '\n';
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , input, output] = process.argv;
  if (!input || !output) throw new Error('Usage: node prepare-draw-corroboration.mjs input.json output.sql');
  writeFileSync(output, prepareCorroborationSql(JSON.parse(readFileSync(input, 'utf8'))), { flag: 'wx' });
  console.log('Prepared bounded corroboration SQL; no remote operation was performed.');
}
