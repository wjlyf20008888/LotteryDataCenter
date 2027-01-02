
import { readOrganizerVerificationContext } from './article-organizer';
import {
  freezePayload, numberSnapshotCaptureMode, readExactCache,
  type FrozenFrequencyEntry, type NumberFrequencySnapshotPayload, type SnapshotCaptureMode,
} from './number-frequency-snapshots';
import { FREQUENCY_SCOPES, rankedNumberFrequency } from './number-frequency-excel';
import type { NumberFrequencyV2Data, NumberFrequencyV2Scope, NumberFrequencyV2ScopeData } from './admin-view';
import type { IntersectionRankingRow } from './number-frequency-intersection';
import type { Env } from './domain';

type PrivateJson = (data: unknown, status?: number) => Response;
type ClientScope = Omit<NumberFrequencyV2ScopeData, 'entries'> & { entries: FrozenFrequencyEntry[] };
type FrequencyPeriod = {
  issueYear: number; issueNo: number; archiveDate: string; sourceKind: 'cache'|'snapshot'; generatedAt: string;
  capturedAt?: string; captureMode?: SnapshotCaptureMode;
};
type PeriodRow = {
  issue_year:number; issue_no:number; archive_date:string; source_kind:'cache'|'snapshot';
  generated_at:string; captured_at:string|null; capture_mode:unknown;
};
type SnapshotRow = {
  issue_year:number; issue_no:number; archive_date:string; captured_at:string; source_generated_at:string;
  source_kind:'cache'|'archive_calculated'; archive_article_count:number; participating_article_count:number;
  front_six_count:number; seventh_count:number; all_7_count:number; intersection_count:number|null; payload_json:string;
};
const count = (n: unknown): n is number => typeof n==='number' && Number.isSafeInteger(n) && n>=0;
const dateValid = (date: string) => /^\d{4}-\d{2}-\d{2}$/u.test(date) && Number.isFinite(Date.parse(date+'T00:00:00Z'))
  && new Date(date+'T00:00:00Z').toISOString().slice(0,10)===date;
const stampValid=(stamp: string) => typeof stamp==='string' && Number.isFinite(Date.parse(stamp));
const yearOf=(date: string) => Number(date.slice(0,4));
const pageSize=100;

function period(row: PeriodRow): FrequencyPeriod {
  return {issueYear:row.issue_year,issueNo:row.issue_no,archiveDate:row.archive_date,sourceKind:row.source_kind,generatedAt:row.generated_at,
    ...(row.source_kind==='snapshot' && row.captured_at ? {
      capturedAt:row.captured_at,captureMode:numberSnapshotCaptureMode(row.archive_date,row.captured_at,row.generated_at,row.capture_mode),
    } : {})};
}

/** A bounded union of already materialized cache and immutable snapshot metadata. */
async function listPeriods(db: Env['DB'], page: number): Promise<FrequencyPeriod[]> {
  const rows=await db.prepare(`
    SELECT * FROM (
      SELECT CAST(substr(r.archive_date,1,4) AS INTEGER) AS issue_year,r.issue_no,r.archive_date,'cache' AS source_kind,
        min(r.updated_at) AS generated_at,NULL AS captured_at,NULL AS capture_mode
      FROM article_organizer_number_frequency_runs r
      LEFT JOIN article_organizer_number_frequency_rows f ON f.run_key=r.run_key
      GROUP BY r.archive_date,r.issue_no HAVING count(*)=147 AND count(DISTINCT r.scope)=3
        AND count(DISTINCT f.number)=49 AND count(f.number)=147
        AND count(DISTINCT r.updated_at)=1 AND count(DISTINCT r.archive_article_count)=1
        AND min(r.archive_article_count)>0 AND min(r.participating_article_count)>=0
        AND min(r.positive_article_count)>=0 AND min(r.exclusion_article_count)>=0 AND min(r.skipped_article_count)>=0
        AND sum(CASE WHEN f.direct_positive_count<0 OR f.exclusion_conversion_count<0
          OR f.total_count<>f.direct_positive_count+f.exclusion_conversion_count THEN 1 ELSE 0 END)=0
        AND julianday(min(r.updated_at))<=julianday('now')
        AND date(min(r.updated_at),'+8 hours')>=r.archive_date
      UNION ALL
      SELECT s.issue_year,s.issue_no,s.archive_date,'snapshot',s.source_generated_at,s.captured_at,
        CASE WHEN json_valid(s.payload_json) THEN json_extract(s.payload_json,'$.captureMode') END
      FROM article_organizer_number_frequency_snapshots s
      WHERE CASE WHEN json_valid(s.payload_json) THEN
        json_extract(s.payload_json,'$.version')=1
        AND json_extract(s.payload_json,'$.data.archiveDate')=s.archive_date
        AND json_extract(s.payload_json,'$.data.issueNo')=s.issue_no
        AND json_extract(s.payload_json,'$.data.generatedAt')=s.source_generated_at
        AND json_array_length(s.payload_json,'$.data.scopes.front_six.entries')=49
        AND json_array_length(s.payload_json,'$.data.scopes.seventh.entries')=49
        AND json_array_length(s.payload_json,'$.data.scopes.all_7.entries')=49 ELSE 0 END
    ) ORDER BY archive_date DESC,issue_no DESC,source_kind ASC LIMIT ? OFFSET ?
  `).bind(pageSize+1,(page-1)*pageSize).all<PeriodRow>();
  return (rows.results??[]).map(period);
}

// An allowlist, not a spread of the payload: evidence, source article IDs and
// skipped article details cannot escape through this read-only desktop route.
function publicData(payload: NumberFrequencySnapshotPayload, expected: FrequencyPeriod): Omit<NumberFrequencyV2Data,'scopes'> & {scopes:Record<NumberFrequencyV2Scope,ClientScope>} {
  const d=payload.data;
  if (!d || payload.version!==1 || d.archiveDate!==expected.archiveDate || d.issueNo!==expected.issueNo || d.generatedAt!==expected.generatedAt
    || d.status!=='ready' || (d.cacheState!=='ready' && d.cacheState!=='completed_zero')
    || !count(d.archiveArticleCount) || d.archiveArticleCount===0 || !count(d.participatingArticleCount)) throw Error('number_frequency_payload_invalid');
  const scopes={} as Record<NumberFrequencyV2Scope,ClientScope>;
  for (const name of FREQUENCY_SCOPES) {
    const s=d.scopes?.[name];
    if (!s || s.archiveArticleCount!==d.archiveArticleCount
      || ![s.participatingArticleCount,s.directArticleCount,s.excludedArticleCount,s.skippedArticleCount].every(count)
      || s.entries?.length!==49 || new Set(s.entries.map(r=>r.number)).size!==49
      || s.entries.some(r=>!count(r.number)||r.number<1||r.number>49||!count(r.directPositiveCount)
        ||!count(r.excludeConvertedCount)||!count(r.totalCount)||r.totalCount!==r.directPositiveCount+r.excludeConvertedCount)) throw Error('number_frequency_scope_invalid');
    const ranked=rankedNumberFrequency(s,[]);
    if (ranked.some((r,i)=>s.entries[i].number!==r.number || s.entries[i].rank!==r.rank)) throw Error('number_frequency_rank_invalid');
    scopes[name]={archiveArticleCount:s.archiveArticleCount,participatingArticleCount:s.participatingArticleCount,
      directArticleCount:s.directArticleCount,excludedArticleCount:s.excludedArticleCount,skippedArticleCount:s.skippedArticleCount,
      entries:ranked.map(r=>({number:r.number,rank:r.rank,zodiac:typeof r.zodiac==='string'?r.zodiac:'待核验',
        wave:typeof r.wave==='string'?r.wave:'待核验',directPositiveCount:r.direct,excludeConvertedCount:r.excluded,totalCount:r.total}))};
  }
  if (FREQUENCY_SCOPES.reduce((n,s)=>n+scopes[s].participatingArticleCount,0)!==d.participatingArticleCount
      || (d.participatingArticleCount===0)!==(d.cacheState==='completed_zero')) throw Error('number_frequency_counts_invalid');
  return {archiveDate:expected.archiveDate,issueNo:expected.issueNo,status:d.status,cacheState:d.cacheState,
    generatedAt:expected.generatedAt,archiveArticleCount:d.archiveArticleCount,participatingArticleCount:d.participatingArticleCount,
    ...(count(d.ruleYear) && d.ruleYear>=2000 && d.ruleYear<=2100 ? {ruleYear:d.ruleYear}:{}),scopes};
}

function publicIntersection(payload: NumberFrequencySnapshotPayload, data: ReturnType<typeof publicData>): IntersectionRankingRow[] | null {
  const rows=payload.intersection;
  if (rows===null) return null;
  if (!Array.isArray(rows) || rows.length>39 || new Set(rows.map(r=>r.number)).size!==rows.length) throw Error('number_frequency_intersection_invalid');
  return rows.map(r=>{
    if (!count(r.number)||r.number<1||r.number>49||!count(r.seventhPosition)||r.seventhPosition<6||r.seventhPosition>44
      ||!count(r.allSevenPosition)||r.allSevenPosition<6||r.allSevenPosition>44
      ||!count(r.seventhTotal)||!count(r.allSevenTotal)||!count(r.distance)||!count(r.worstDistance)
      ||data.scopes.seventh.entries[r.seventhPosition-1].number!==r.number
      ||data.scopes.all_7.entries[r.allSevenPosition-1].number!==r.number
      ||data.scopes.seventh.entries[r.seventhPosition-1].totalCount!==r.seventhTotal
      ||data.scopes.all_7.entries[r.allSevenPosition-1].totalCount!==r.allSevenTotal
      ||r.distance!==Math.abs(25-r.seventhPosition)+Math.abs(25-r.allSevenPosition)
      ||r.worstDistance!==Math.max(Math.abs(25-r.seventhPosition),Math.abs(25-r.allSevenPosition))) throw Error('number_frequency_intersection_invalid');
    return {number:r.number,seventhPosition:r.seventhPosition,allSevenPosition:r.allSevenPosition,seventhTotal:r.seventhTotal,
      allSevenTotal:r.allSevenTotal,distance:r.distance,worstDistance:r.worstDistance};
  });
}

async function readDetail(env: Pick<Env,'DB'>, archiveDate:string, issueNo:number, mode:'cache'|'snapshot') {
  const issueYear=yearOf(archiveDate);
  let identity:FrequencyPeriod, payload:NumberFrequencySnapshotPayload;
  let snapshot:SnapshotRow|null=null;
  if (mode==='snapshot') {
    snapshot=await env.DB.prepare(`SELECT issue_year,issue_no,archive_date,captured_at,source_generated_at,source_kind,
      archive_article_count,participating_article_count,front_six_count,seventh_count,all_7_count,intersection_count,payload_json
      FROM article_organizer_number_frequency_snapshots WHERE issue_year=? AND issue_no=? AND archive_date=?`)
      .bind(issueYear,issueNo,archiveDate).first<SnapshotRow>();
    if (!snapshot) return undefined;
    if (!stampValid(snapshot.source_generated_at)||!stampValid(snapshot.captured_at)||Date.parse(snapshot.source_generated_at)>Date.parse(snapshot.captured_at)) return undefined;
    try { payload=JSON.parse(snapshot.payload_json) as NumberFrequencySnapshotPayload; }
    catch { return undefined; }
    if (payload?.sourceKind!==snapshot.source_kind) return undefined;
    identity={issueYear,issueNo,archiveDate,sourceKind:'snapshot',generatedAt:snapshot.source_generated_at,capturedAt:snapshot.captured_at,
      captureMode:numberSnapshotCaptureMode(archiveDate,snapshot.captured_at,snapshot.source_generated_at,payload.captureMode)};
  } else {
    // Historical caches may be generated after their period date. The scheduled
    // pre-draw snapshot continues to use strictSameDay=true (the default).
    let data:NumberFrequencyV2Data|undefined;
    try { data=await readExactCache(env.DB,{archiveDate,issueNo},new Date(),false); }
    catch (error) {
      if (error instanceof Error && error.message.startsWith('snapshot_cache_')) return undefined;
      throw error;
    }
    if (!data?.generatedAt || !data.archiveArticleCount) return undefined;
    let context:Awaited<ReturnType<typeof readOrganizerVerificationContext>>|undefined;
    try { context=await readOrganizerVerificationContext(env,{issueYear,issueNo,effectiveDate:archiveDate}); }
    catch { /* Counts are still exact; missing verified rules must not invent labels. */ }
    payload=freezePayload(data,'cache',context);
    identity={issueYear,issueNo,archiveDate,sourceKind:'cache',generatedAt:data.generatedAt};
  }
  try {
    const data=publicData(payload,identity), intersection=publicIntersection(payload,data);
    if (snapshot && (snapshot.archive_article_count!==data.archiveArticleCount || snapshot.participating_article_count!==data.participatingArticleCount
      ||snapshot.front_six_count!==data.scopes.front_six.participatingArticleCount||snapshot.seventh_count!==data.scopes.seventh.participatingArticleCount
      ||snapshot.all_7_count!==data.scopes.all_7.participatingArticleCount||snapshot.intersection_count!==(intersection?.length??null))) return undefined;
    return {...identity,data,intersection};
  } catch { return undefined; }
}

export async function readClientNumberFrequency(env:Pick<Env,'DB'>, url:URL, reply:PrivateJson): Promise<Response> {
  const query=url.searchParams;
  if (!query.has('mode') && !query.has('archiveDate') && !query.has('issueNo')) {
    const page=Number(query.get('page')??1);
    if (!Number.isSafeInteger(page)||page<1||page>10000) return reply({error:'invalid page'},400);
    const rows=await listPeriods(env.DB,page);
    const hasMore=rows.length>pageSize;
    return reply({items:rows.slice(0,pageSize),hasMore,nextPage:hasMore?page+1:null});
  }
  const mode=query.get('mode'), archiveDate=query.get('archiveDate')??'', issueNo=Number(query.get('issueNo')??0);
  if ((mode!=='cache'&&mode!=='snapshot')||!dateValid(archiveDate)||yearOf(archiveDate)<2000||yearOf(archiveDate)>2100
    ||!Number.isSafeInteger(issueNo)||issueNo<1||issueNo>9999) return reply({error:'invalid period or mode'},400);
  const detail=await readDetail(env,archiveDate,issueNo,mode);
  return detail?reply(detail):reply({error:'number frequency not available'},404);
}
