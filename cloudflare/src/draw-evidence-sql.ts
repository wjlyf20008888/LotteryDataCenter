import { LOTTERY_ID } from './domain';

// Organizer issue_year and issue_key can be generated from archive_date.
// Neither proves the year of a historical block. Only an explicit year and
// issue number at the start of a source snapshot can establish the identity.
// Unary + keeps the correlated lookup on the narrow record_id index.
function snapshotHeaderYear(column: string): string {
  const firstLine = `replace(replace(replace(replace(trim(substr(${column},1,
    instr(${column} || char(10),char(10))-1)),' ',''),char(9),''),char(13),''),'　','')`;
  const tail = `ltrim(substr(${firstLine},CASE WHEN substr(${firstLine},6,1)='第' THEN 7 ELSE 6 END),'0')`;
  return `CASE WHEN substr(${firstLine},1,4) GLOB '[0-9][0-9][0-9][0-9]'
    AND substr(${firstLine},5,1)='年'
    AND CAST(substr(${firstLine},1,4) AS INTEGER) BETWEEN 2000 AND 2100
    AND instr(${tail},CAST(r.issue_no AS TEXT) || '期')=1
    THEN CAST(substr(${firstLine},1,4) AS INTEGER) END`;
}

// A dated draw-time line is evidence only for this exact issue. Match the
// complete calendar date to the indexed draw identity, never a year elsewhere
// in the fragment. Conflicting dated lines veto the resolution.
function snapshotDrawDateYear(column: string): string {
  const marker = `char(10) || CAST(r.issue_no AS TEXT) || '期开奖时间'`;
  const lines = `char(10) || replace(${column},char(13),'') || char(10)`;
  const expected = `CAST(v.issue_year AS TEXT) || '年' || CAST(substr(v.draw_date,6,2) AS INTEGER)
    || '月' || CAST(substr(v.draw_date,9,2) AS INTEGER)`;
  return `(SELECT CASE WHEN pos>0 AND substr(tail,1,4) GLOB '[0-9][0-9][0-9][0-9]'
      AND substr(tail,5,1)='年' THEN CASE WHEN instr(rest,marker)=0 AND EXISTS (
        SELECT 1 FROM draw_results v WHERE v.lottery_id='${LOTTERY_ID.replaceAll("'", "''")}'
          AND v.issue_year=CAST(substr(tail,1,4) AS INTEGER) AND v.issue_no=r.issue_no
          AND substr(tail,1,length(${expected}))=${expected}
          AND substr(tail,length(${expected})+1,1) IN ('日',' ','　',char(9),char(10),'星','）',')','，',',')
      ) THEN CAST(substr(tail,1,4) AS INTEGER) ELSE -1 END END
    FROM (SELECT pos,marker,substr(lines,pos+length(marker)) AS tail,
      substr(lines,pos+length(marker)) AS rest FROM (
        SELECT ${lines} AS lines,${marker} AS marker,instr(${lines},${marker}) AS pos)))`;
}

// A standalone year heading anchors only the immediately following issue block
// in the same original article. Neighboring issues and archive dates never supply a year.
function snapshotContextYear(alias: string): string {
  const fragment = `replace(${alias}.body_fragment,char(13),'')`;
  const body = `char(10)||replace(ca.body_text,char(13),'')||char(10)`;
  const first = `replace(replace(replace(trim(substr(${fragment},1,instr(${fragment}||char(10),char(10))-1)),' ',''),char(9),''),'　','')`;
  return `(SELECT CASE WHEN pos>7 AND substr(body,pos-7,1)=char(10)
      AND substr(body,pos-2,2)='年'||char(10)
      AND substr(body,pos-6,4) GLOB '[0-9][0-9][0-9][0-9]'
      AND CAST(substr(body,pos-6,4) AS INTEGER) BETWEEN 2000 AND 2100
      AND instr(substr(body,pos+1),fragment)=0
      THEN CAST(substr(body,pos-6,4) AS INTEGER) END
    FROM (SELECT body,fragment,instr(body,fragment) AS pos FROM (
      SELECT ${body} AS body,${fragment} AS fragment FROM articles ca
      WHERE ca.id=${alias}.article_id AND ca.id=r.article_id AND ca.source_id=${alias}.source_id
        AND length(${fragment})>0 AND length(trim(r.pick_text))>0
        AND instr(substr(${fragment},instr(${fragment},'期')+1,
          instr(${fragment}||char(10),char(10))-instr(${fragment},'期')-1),r.pick_text)>0
        AND (instr(${first},CAST(r.issue_no AS TEXT)||'期')=1
          OR instr(${first},'第'||CAST(r.issue_no AS TEXT)||'期')=1)
    )))`;
}

// A timestamp alone cannot establish that an individual snapshot belongs to
// the resolved year. Require an explicit source identity for timing claims.
export const SNAPSHOT_TIMING_YEAR = (alias: string, year: string) => `(
  ${snapshotHeaderYear(`${alias}.body_fragment`)}=${year}
  OR ${snapshotHeaderYear(`${alias}.raw_title`)}=${year}
  OR ${snapshotDrawDateYear(`${alias}.body_fragment`)}=${year}
  OR ${snapshotContextYear(alias)}=${year})`;

// Preserve the original snapshot keys when a legacy record receives its
// canonical year key. The alias is limited to the old numeric/epoch formats
// and snapshots must still belong to the same record, source, column and issue.
export const SNAPSHOT_KEY = (alias: string) => `(+${alias}.issue_key=r.issue_key OR (
  r.issue_year IS NOT NULL AND r.issue_key=printf('%d-%d',r.issue_year,r.issue_no)
  AND (${alias}.issue_key=CAST(r.issue_no AS TEXT) OR
    (r.issue_epoch IS NOT NULL AND ${alias}.issue_key=printf('epoch-%d-%d',r.issue_epoch,r.issue_no)))))`;

// D1 limits GLOB pattern length, so validate timestamp components separately.
export const zonedTimestampSql = (column: string) => `
  substr(${column},1,4) GLOB '[0-9][0-9][0-9][0-9]'
  AND substr(${column},5,1)='-' AND substr(${column},6,2) GLOB '[0-9][0-9]'
  AND substr(${column},8,1)='-' AND substr(${column},9,2) GLOB '[0-9][0-9]'
  AND substr(${column},11,1)='T' AND substr(${column},12,2) GLOB '[0-9][0-9]'
  AND substr(${column},14,1)=':' AND substr(${column},15,2) GLOB '[0-9][0-9]'
  AND substr(${column},17,1)=':' AND substr(${column},18,2) GLOB '[0-9][0-9]'
  AND (substr(${column},-1)='Z' OR
    (substr(${column},-6,1) IN ('+','-') AND substr(${column},-3,1)=':'))
  AND julianday(${column}) IS NOT NULL`;

// An exact draw time is usable only for a verified source and the same
// Beijing calendar date. Otherwise use the whole day as an uncertain interval.
export const verifiedDrawTimeSql = (alias: string) => `(${alias}.source_verified=1
  AND ${zonedTimestampSql(`${alias}.draw_time`)}
  AND date(${alias}.draw_time,'+8 hours')=${alias}.draw_date
  )`;

export const drawBeforeCutoffSql = (alias: string) => `CASE WHEN ${verifiedDrawTimeSql(alias)}
  THEN ${alias}.draw_time ELSE ${alias}.draw_date || 'T00:00:00+08:00' END`;
export const drawAfterCutoffSql = (alias: string) => `CASE WHEN ${verifiedDrawTimeSql(alias)}
  THEN ${alias}.draw_time ELSE date(${alias}.draw_date,'+1 day') || 'T00:00:00+08:00' END`;

// An article timestamp is evidence only when the matching source fragment is
// still present in that very article. An unrelated article ID is insufficient.
export const ARTICLE_PROOF = `EXISTS (SELECT 1 FROM article_organizer_evidence_snapshots p
  JOIN article_organizer_series ps ON ps.id=r.series_id
  WHERE p.record_id=r.id AND p.source_id=ps.source_id AND p.column_id=ps.column_id
    AND ${SNAPSHOT_KEY('p')} AND p.issue_no=r.issue_no AND p.article_id=a.id
    AND p.pick_text=r.pick_text AND p.numbers_json=r.numbers_json AND p.direction=ps.direction
    AND length(p.body_fragment)>0 AND instr(a.body_text,p.body_fragment)>0
    AND (p.issue_year IS NULL OR p.issue_year=r.resolved_year))`;

const KEY_HAS_YEAR = `(substr(r.issue_key,1,4) GLOB '[0-9][0-9][0-9][0-9]'
  AND substr(r.issue_key,5,1) IN ('-',':')
  AND length(substr(r.issue_key,6)) BETWEEN 1 AND 4
  AND substr(r.issue_key,6) NOT GLOB '*[^0-9]*')`;

// Declared years can veto a conflicting source header, but cannot establish
// one. All matching snapshots participate in conflict detection, including
// snapshots whose picks differ from the current record.
// Evaluate the expensive source expressions once per snapshot. The previous
// five-way expansion let SQLite flatten the projection and reevaluate them
// for each aggregate. Declared years still participate in conflicts, but
// cannot establish proof on their own. A -1 from a conflicting draw line
// remains a veto, just as in the expanded aggregate.
export const PROVEN_YEAR = `(WITH evidence AS MATERIALIZED (
    SELECT ${snapshotHeaderYear('e.body_fragment')} AS header_year,
      ${snapshotHeaderYear('e.raw_title')} AS title_year,
      ${snapshotDrawDateYear('e.body_fragment')} AS draw_year,
      ${snapshotContextYear('e')} AS context_year, e.issue_year AS declared_year,
      CASE WHEN e.pick_text=r.pick_text AND e.numbers_json=r.numbers_json AND e.direction=es.direction THEN 1 ELSE 0 END AS matches
    FROM article_organizer_evidence_snapshots e
    JOIN article_organizer_series es ON es.id=r.series_id
    WHERE e.record_id=r.id AND e.source_id=es.source_id AND e.column_id=es.column_id
      AND ${SNAPSHOT_KEY('e')} AND e.issue_no=r.issue_no
  ), bounds AS (
    SELECT min(min(coalesce(header_year,9999),coalesce(title_year,9999),coalesce(draw_year,9999),
        coalesce(context_year,9999),coalesce(declared_year,9999))) AS low,
      max(max(coalesce(header_year,-9999),coalesce(title_year,-9999),coalesce(draw_year,-9999),
        coalesce(context_year,-9999),coalesce(declared_year,-9999))) AS high,
      max(CASE WHEN matches=1 AND (header_year IS NOT NULL OR title_year IS NOT NULL
        OR draw_year IS NOT NULL OR context_year IS NOT NULL) THEN 1 ELSE 0 END) AS proven
    FROM evidence
  ) SELECT CASE WHEN low=high AND low BETWEEN 2000 AND 2100 AND proven=1
      AND (r.issue_year IS NULL OR r.issue_year=low)
      AND (NOT ${KEY_HAS_YEAR} OR (CAST(substr(r.issue_key,1,4) AS INTEGER)=low
        AND CAST(substr(r.issue_key,6) AS INTEGER)=r.issue_no))
    THEN low END FROM bounds)`;

// A cached sequence applies only to the exact snapshots it was proven from.
// A negative context year remains a veto in the same aggregate as headers.
export const PROVEN_YEAR_WITH_CONTEXT = PROVEN_YEAR.replace(
  `${snapshotContextYear('e')} AS context_year`,
  `COALESCE((SELECT c.issue_year FROM draw_year_contexts c WHERE c.record_id=r.id
    AND c.token='ready' AND c.sequence_dependencies IS NOT NULL
    AND EXISTS (SELECT 1 FROM json_each(c.snapshot_ids) j WHERE j.value=e.id)),
    ${snapshotContextYear('e')}) AS context_year`,
);
