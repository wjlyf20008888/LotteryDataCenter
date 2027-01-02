import { addDays, beijingDate, beijingHourMinute, LOTTERY_ID, type Env } from './domain';
import { readOrganizerVerificationContext } from './article-organizer';
import { calculateNumberFrequency, readNumberFrequencyArchiveRows, type NumberFrequencyPeriod } from './article-organizer-number-frequency';
import { FREQUENCY_SCOPES, rankedNumberFrequency } from './number-frequency-excel';
import { intersectionNumberRanking, type IntersectionRankingRow } from './number-frequency-intersection';
import type { NumberFrequencyV2Data, NumberFrequencyV2Entry, NumberFrequencyV2Scope, NumberFrequencyV2ScopeData } from './admin-view';
import { createD1UsageTracker, recordResourceUsage } from './resource-monitor';

const TABLE = 'article_organizer_number_frequency_snapshots';
export const NUMBER_SNAPSHOT_START = '21:15';
export const NUMBER_SNAPSHOT_CUTOFF = '21:28';

export type SnapshotCaptureMode = 'pre_draw_auto' | 'historical_cache_import';
export type SnapshotSourceKind = 'cache' | 'archive_calculated';
export type FrozenFrequencyEntry = NumberFrequencyV2Entry & { rank: number | null };
type FrozenFrequencyScope = Omit<NumberFrequencyV2ScopeData, 'entries'> & { entries: FrozenFrequencyEntry[] };
export interface NumberFrequencySnapshotPayload {
  version: 1;
  sourceKind: SnapshotSourceKind;
  captureMode?: SnapshotCaptureMode;
  data: Omit<NumberFrequencyV2Data, 'scopes'> & { scopes: Record<NumberFrequencyV2Scope, FrozenFrequencyScope> };
  intersection: IntersectionRankingRow[] | null;
}
export interface NumberFrequencySnapshotSummary {
  issueYear: number;
  issueNo: number;
  archiveDate: string;
  capturedAt: string;
  sourceGeneratedAt: string;
  captureMode: SnapshotCaptureMode;
  sourceKind: SnapshotSourceKind;
  archiveArticleCount: number;
  participatingArticleCount: number;
  frontSixCount: number;
  seventhCount: number;
  allSevenCount: number;
  intersectionCount: number | null;
}
export interface NumberFrequencySnapshotHistory {
  items: NumberFrequencySnapshotSummary[];
  selected?: NumberFrequencySnapshotSummary & { payload: NumberFrequencySnapshotPayload };
  page: number;
  hasNext: boolean;
  selectionMissing: boolean;
}
type CaptureStatus = 'saved' | 'already_saved' | 'outside_window' | 'issue_unconfirmed' | 'draw_known' | 'no_archive' | 'identity_changed';
export type NumberSnapshotCapture = { status: CaptureStatus; archiveDate?: string; issueNo?: number; sourceKind?: SnapshotSourceKind };
type CaptureContext = Awaited<ReturnType<typeof readOrganizerVerificationContext>>;
type CaptureOptions = { clock?: () => Date; readContext?: typeof readOrganizerVerificationContext };
type IssueState = { issue_no: number; latest_draw_issue: number; open_time: string; observed_at: string; status: string };
type CacheRow = {
  scope: NumberFrequencyV2Scope; archive_article_count: number; participating_article_count: number;
  positive_article_count: number; exclusion_article_count: number; skipped_article_count: number;
  updated_at: string; number: number | null; direct_positive_count: number; exclusion_conversion_count: number; total_count: number;
};
type SnapshotDbRow = { issue_year: number; issue_no: number; archive_date: string; captured_at: string; source_generated_at: string;
  source_kind: SnapshotSourceKind; archive_article_count: number; participating_article_count: number; front_six_count: number;
  seventh_count: number; all_7_count: number; intersection_count: number | null; payload_json?: string };
const summaryColumns = 'issue_year,issue_no,archive_date,captured_at,source_generated_at,source_kind,archive_article_count,participating_article_count,front_six_count,seventh_count,all_7_count,intersection_count';
const drawKnownWhere = "lottery_id=? AND ((issue_year=? AND issue_no=?) OR draw_date=?) AND numbers_json IS NOT NULL AND trim(numbers_json) NOT IN ('','[]','null')";
const validCount = (value: number): boolean => Number.isSafeInteger(value) && value >= 0;

function inWindow(scheduledAt: Date, actual: Date): boolean {
  if (!Number.isFinite(scheduledAt.getTime()) || !Number.isFinite(actual.getTime()) || actual.getTime() < scheduledAt.getTime()) return false;
  return beijingDate(scheduledAt) === beijingDate(actual)
    && ['21:15','21:20','21:25'].includes(beijingHourMinute(scheduledAt))
    && beijingHourMinute(actual) >= NUMBER_SNAPSHOT_START && beijingHourMinute(actual) < NUMBER_SNAPSHOT_CUTOFF;
}

export function shouldRunNumberSnapshot(cron: string, scheduledAt: Date, actual = new Date()): boolean {
  return cron === '*/5 * * * *' && inWindow(scheduledAt, actual);
}

function confirmedTarget(state: IssueState | null, date: string, actual: Date): NumberFrequencyPeriod | undefined {
  if (!state || state.status !== 'confirmed' || !Number.isSafeInteger(state.issue_no) || state.issue_no < 1 || state.issue_no > 9999
    || !Number.isSafeInteger(state.latest_draw_issue) || state.latest_draw_issue < 1) return undefined;
  const drawAt = new Date(state.open_time), observed = new Date(state.observed_at);
  if (!Number.isFinite(drawAt.getTime()) || !Number.isFinite(observed.getTime()) || drawAt > observed || observed > actual) return undefined;
  const previousDate = beijingDate(drawAt);
  // Fail closed for stale/early results or an unverified annual rollover.
  if (previousDate !== addDays(date, -1)) return undefined;
  const expected = date.slice(5) === '01-01' && previousDate.slice(5) === '12-31'
    ? (state.latest_draw_issue >= 365 ? 1 : -1) : state.latest_draw_issue + 1;
  if (state.issue_no !== expected) return undefined;
  return { archiveDate: date, issueNo: expected };
}

function materializedData(rows: CacheRow[], period: NumberFrequencyPeriod, now: Date, strictSameDay = true): NumberFrequencyV2Data | undefined {
  if (!rows.length) return undefined;
  const scopes: NumberFrequencyV2Data['scopes'] = {};
  const generated = new Set(rows.map(row=>row.updated_at));
  const stamp = rows[0].updated_at;
  const sourceTime = new Date(stamp);
  if (generated.size !== 1 || !Number.isFinite(sourceTime.getTime()) || sourceTime > now || (strictSameDay ? beijingDate(sourceTime) !== period.archiveDate : beijingDate(sourceTime) < period.archiveDate)) throw Error('snapshot_cache_timestamp_invalid');
  for (const scope of FREQUENCY_SCOPES) {
    const group = rows.filter(row=>row.scope===scope), first=group[0];
    if (!first || group.length!==49 || new Set(group.map(row=>row.number)).size!==49 || group.some(row=>row.number===null || !Number.isInteger(row.number) || row.number<1 || row.number>49 || !validCount(row.direct_positive_count) || !validCount(row.exclusion_conversion_count) || row.total_count!==row.direct_positive_count+row.exclusion_conversion_count)) throw Error('snapshot_cache_incomplete');
    if ([first.archive_article_count,first.participating_article_count,first.positive_article_count,first.exclusion_article_count,first.skipped_article_count].some(value=>!validCount(value)) || first.archive_article_count!==rows[0].archive_article_count) throw Error('snapshot_cache_counts_invalid');
    scopes[scope] = {archiveArticleCount:first.archive_article_count,participatingArticleCount:first.participating_article_count,
      directArticleCount:first.positive_article_count,excludedArticleCount:first.exclusion_article_count,skippedArticleCount:first.skipped_article_count,
      entries:group.map(row=>({number:row.number!,directPositiveCount:row.direct_positive_count,excludeConvertedCount:row.exclusion_conversion_count,totalCount:row.total_count}))};
  }
  const participatingArticleCount = Object.values(scopes).reduce((sum,scope)=>sum+scope!.participatingArticleCount,0);
  return { ...period,status:'ready',cacheState:participatingArticleCount?'ready':'completed_zero',
    archiveArticleCount:rows[0].archive_article_count,participatingArticleCount,generatedAt:stamp,scopes };
}

export async function readExactCache(db: Env['DB'], period: NumberFrequencyPeriod, now: Date, strictSameDay = true): Promise<NumberFrequencyV2Data|undefined> {
  // One statement reads all scopes atomically; a manual rerun cannot mix generations.
  const rows=await db.prepare(`SELECT r.scope,r.archive_article_count,r.participating_article_count,r.positive_article_count,
    r.exclusion_article_count,r.skipped_article_count,r.updated_at,f.number,f.direct_positive_count,f.exclusion_conversion_count,f.total_count
    FROM article_organizer_number_frequency_runs r LEFT JOIN article_organizer_number_frequency_rows f ON f.run_key=r.run_key
    WHERE r.archive_date=? AND r.issue_no=? ORDER BY r.scope,f.number`).bind(period.archiveDate,period.issueNo).all<CacheRow>();
  return materializedData(rows.results??[],period,now,strictSameDay);
}

async function calculateFromArchive(env: Pick<Env,'DB'>, period: NumberFrequencyPeriod, context: CaptureContext, generatedAt: string): Promise<NumberFrequencyV2Data|undefined> {
  const archive=await readNumberFrequencyArchiveRows(env.DB,period);
  if (!archive.rows.length) return undefined;
  const result=calculateNumberFrequency(period,archive.rows,{rules:context.rules,numberAttributes:context.numberAttributes});
  const scopes: NumberFrequencyV2Data['scopes']={};
  for (const scope of FREQUENCY_SCOPES) {
    const value=result.scopes[scope];
    scopes[scope]={archiveArticleCount:result.archiveArticleCount,participatingArticleCount:value.participatingArticleCount,
      directArticleCount:value.positiveArticleCount,excludedArticleCount:value.exclusionArticleCount,skippedArticleCount:result.skippedArticleCount,
      entries:value.rankings.map(row=>({number:row.number,directPositiveCount:row.directPositiveCount,excludeConvertedCount:row.exclusionConversionCount,totalCount:row.totalCount}))};
  }
  return {...period,status:'ready',cacheState:result.participatingArticleCount?'ready':'completed_zero',
    archiveArticleCount:result.archiveArticleCount,participatingArticleCount:result.participatingArticleCount,generatedAt,scopes};
}

export function freezePayload(data: NumberFrequencyV2Data, sourceKind: SnapshotSourceKind, context: CaptureContext|undefined): NumberFrequencySnapshotPayload {
  const scopes={} as NumberFrequencySnapshotPayload['data']['scopes'];
  for (const name of FREQUENCY_SCOPES) {
    const scope=data.scopes[name]!;
    const entries=rankedNumberFrequency(scope,context?.numberAttributes??[]).map(row=>({number:row.number,zodiac:row.zodiac,wave:row.wave,
      directPositiveCount:row.direct,excludeConvertedCount:row.excluded,totalCount:row.total,rank:row.rank}));
    scopes[name]={...scope,entries};
  }
  const frozen={...data,ruleYear:context?.activeYear,scopes};
  return {version:1,sourceKind,data:frozen,intersection:intersectionNumberRanking(frozen,[])};
}

/** Called only by the existing pre-draw heartbeat. No collection, organizer mutation or frequency-cache write. */
export async function capturePreDrawNumberSnapshot(env: Pick<Env,'DB'>, scheduledAt: Date, options: CaptureOptions={}): Promise<NumberSnapshotCapture> {
  const clock=options.clock??(()=>new Date()), actual=clock();
  if (!inWindow(scheduledAt,actual)) return {status:'outside_window'};
  const date=beijingDate(actual), year=Number(date.slice(0,4)), db=env.DB;
  const state=await db.prepare('SELECT issue_no,latest_draw_issue,open_time,observed_at,status FROM collection_issue_state WHERE lottery_id=?').bind(LOTTERY_ID).first<IssueState>();
  const period=confirmedTarget(state,date,actual);
  if (!period || !state) return {status:'issue_unconfirmed',archiveDate:date};
  const identity={archiveDate:date,issueNo:period.issueNo};
  const exists=await db.prepare(`SELECT 1 FROM ${TABLE} WHERE issue_year=? AND issue_no=?`).bind(year,period.issueNo).first();
  if (exists) return {...identity,status:'already_saved'};
  const draw=await db.prepare('SELECT 1 FROM issues WHERE '+drawKnownWhere+' LIMIT 1').bind(LOTTERY_ID,year,period.issueNo,date).first();
  if (draw) return {...identity,status:'draw_known'};
  let data=await readExactCache(db,period,clock()), sourceKind:SnapshotSourceKind='cache';
  const readContext=options.readContext??readOrganizerVerificationContext;
  let context:CaptureContext|undefined;
  try { context=await readContext(env,{issueYear:year,issueNo:period.issueNo,effectiveDate:date}); }
  catch (error) { if (!data) throw error; } // The existing counts can still be frozen with unverified attributes.
  if (!data) {
    sourceKind='archive_calculated';
    data=await calculateFromArchive(env,period,context!,clock().toISOString());
  }
  if (!data || !data.archiveArticleCount) return {...identity,status:'no_archive'};
  const payload={...freezePayload(data,sourceKind,context),captureMode:'pre_draw_auto' as const};
  const finalized=clock();
  if (!inWindow(scheduledAt,finalized)) return {...identity,status:'outside_window'};
  const capturedAt=finalized.toISOString(), generatedAt=data.generatedAt!;
  // The final single INSERT is guarded again by current identity and the draw table.
  // No update path, no foreign key to source rows, and no post-draw backfill.
  const result=await db.prepare(`INSERT OR IGNORE INTO ${TABLE}(${summaryColumns},payload_json)
    SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?
    WHERE EXISTS (SELECT 1 FROM collection_issue_state WHERE lottery_id=? AND status='confirmed'
      AND issue_no=? AND latest_draw_issue=? AND open_time=?)
      AND NOT EXISTS (SELECT 1 FROM issues WHERE ${drawKnownWhere})`)
    .bind(year,period.issueNo,date,capturedAt,generatedAt,sourceKind,data.archiveArticleCount,data.participatingArticleCount??0,
      payload.data.scopes.front_six.participatingArticleCount,payload.data.scopes.seventh.participatingArticleCount,payload.data.scopes.all_7.participatingArticleCount,
      payload.intersection?.length??null,JSON.stringify(payload),LOTTERY_ID,period.issueNo,state.latest_draw_issue,state.open_time,LOTTERY_ID,year,period.issueNo,date).run();
  if (Number(result.meta?.changes??0)>0) return {...identity,status:'saved',sourceKind};
  const stored=await db.prepare(`SELECT captured_at FROM ${TABLE} WHERE issue_year=? AND issue_no=?`).bind(year,period.issueNo).first<{captured_at:string}>();
  return {...identity,status:stored?'already_saved':'identity_changed'};
}

/** Independent of the global article/collector schedule; no cron changes. */
export async function runScheduledNumberSnapshot(env: Env, cron: string, scheduledAt: Date): Promise<void> {
  if (env.WORKER_ENVIRONMENT!=='preview' || !shouldRunNumberSnapshot(cron,scheduledAt)) return;
  const tracker=createD1UsageTracker(env.DB), started=new Date().toISOString();
  let outcome:NumberSnapshotCapture|undefined;
  try {
    outcome=await capturePreDrawNumberSnapshot({...env,DB:tracker.db},scheduledAt);
    await recordResourceUsage(env,'article.organizer.number_snapshot',tracker.results,started,outcome.status==='saved'?'completed':'skipped',outcome);
  } catch (error) {
    await recordResourceUsage(env,'article.organizer.number_snapshot',tracker.results,started,'failed',{reason:error instanceof Error?error.name:'unknown'});
    throw error;
  }
}

// Legacy automatic rows lack the explicit marker. Only the exact pre-draw
// window and an earlier same-day source can establish automatic provenance.
export function numberSnapshotCaptureMode(archiveDate: string, capturedAt: string, sourceGeneratedAt: string, marker?: unknown): SnapshotCaptureMode {
  if (marker === 'historical_cache_import') return 'historical_cache_import';
  const captured=new Date(capturedAt), generated=new Date(sourceGeneratedAt);
  if (!Number.isFinite(captured.getTime()) || !Number.isFinite(generated.getTime()) || generated>captured
      || beijingDate(captured)!==archiveDate || beijingDate(generated)!==archiveDate
      || beijingHourMinute(captured)<NUMBER_SNAPSHOT_START || beijingHourMinute(captured)>=NUMBER_SNAPSHOT_CUTOFF) return 'historical_cache_import';
  return 'pre_draw_auto';
}
function summary(row: SnapshotDbRow & { capture_mode?: unknown }): NumberFrequencySnapshotSummary {
  return {issueYear:row.issue_year,issueNo:row.issue_no,archiveDate:row.archive_date,capturedAt:row.captured_at,
    sourceGeneratedAt:row.source_generated_at,captureMode:numberSnapshotCaptureMode(row.archive_date,row.captured_at,row.source_generated_at,row.capture_mode),sourceKind:row.source_kind,archiveArticleCount:row.archive_article_count,
    participatingArticleCount:row.participating_article_count,frontSixCount:row.front_six_count,seventhCount:row.seventh_count,allSevenCount:row.all_7_count,intersectionCount:row.intersection_count};
}
function exactSelection(search: URLSearchParams): {date:string;issue:number}|undefined {
  const date=search.get('archiveDate')??'',issue=Number(search.get('issueNo')??0);
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(date)||!Number.isSafeInteger(issue)||issue<1||issue>9999) return undefined;
  const parsed=new Date(date+'T00:00:00Z');
  return Number.isFinite(parsed.getTime())&&parsed.toISOString().slice(0,10)===date?{date,issue}:undefined;
}
export async function readNumberSnapshotHistory(db: Env['DB'],search:URLSearchParams):Promise<NumberFrequencySnapshotHistory>{
  const page=Math.min(10000,Math.max(1,Math.floor(Number(search.get('page'))||1))),limit=30;
  const rows=await db.prepare(`SELECT ${summaryColumns},CASE WHEN json_valid(payload_json) THEN json_extract(payload_json,'$.captureMode') END AS capture_mode FROM ${TABLE} ORDER BY archive_date DESC,issue_no DESC LIMIT ? OFFSET ?`).bind(limit+1,(page-1)*limit).all<SnapshotDbRow>();
  const items=(rows.results??[]).slice(0,limit).map(summary);
  const explicit=search.has('archiveDate')||search.has('issueNo');
  const choice=explicit?exactSelection(search):items[0]?{date:items[0].archiveDate,issue:items[0].issueNo}:undefined;
  const row=choice?await db.prepare(`SELECT ${summaryColumns},payload_json FROM ${TABLE} WHERE archive_date=? AND issue_no=?`).bind(choice.date,choice.issue).first<SnapshotDbRow>():null;
  let selected:NumberFrequencySnapshotHistory['selected'];
  if(row){
    const payload=JSON.parse(row.payload_json??'null') as NumberFrequencySnapshotPayload;
    if(payload?.version!==1||payload.data.archiveDate!==row.archive_date||payload.data.issueNo!==row.issue_no||FREQUENCY_SCOPES.some(name=>payload.data.scopes[name]?.entries.length!==49))throw Error('snapshot_payload_invalid');
    selected={...summary({...row,capture_mode:payload.captureMode}),payload};
  }
  return {items,selected,page,hasNext:(rows.results??[]).length>limit,selectionMissing:explicit&&!selected};
}
