import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleAdminPage } from '../src/admin';
import { articleOrganizerContent } from '../src/admin-view';
import type { Env } from '../src/domain';
import { readTenPlusArchivePage } from '../src/article-organizer-ten-plus';

const mocks=vi.hoisted(()=>({verify:vi.fn(async()=>true),tracker:vi.fn(),usage:vi.fn(async()=>undefined),verifyArchive:vi.fn()}));
vi.mock('../src/admin-auth',async original=>({...await original<typeof import('../src/admin-auth')>(),getAdminSession:vi.fn(async()=>({adminId:1,username:'admin',expiresAt:9999999999,tokenHash:'a'.repeat(64)}))}));
vi.mock('../src/admin-csrf',async original=>({...await original<typeof import('../src/admin-csrf')>(),verifySessionCsrf:mocks.verify,sessionCsrfToken:vi.fn(async()=> 'valid')}));
vi.mock('../src/resource-monitor',async original=>({...await original<typeof import('../src/resource-monitor')>(),createD1UsageTracker:mocks.tracker,recordResourceUsage:mocks.usage}));
vi.mock('../src/article-organizer-ten-plus-verification',async original=>({...await original<typeof import('../src/article-organizer-ten-plus-verification')>(),verifyTenPlusArchiveForIssue:mocks.verifyArchive}));

const origin='https://admin.test';
const selection={issueYear:'2027',issueNo:'2',archiveDate:'2027-01-02'};
const body=[2,1,365,364,363,362,361,360,359,358].map(n=>`${String(n).padStart(3,'0')}期 资料:【鼠牛】开 ?? 准`).join('\n');
let sql:DatabaseSync;
let env:Env;
function post(path:string, fields:Record<string,string>={}) {
 const url=new URL(path,origin);
 return handleAdminPage(new Request(url,{method:'POST',headers:{origin,'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({csrf:'valid',mode:'run',...selection,...fields})}),env,url);
}
const redirected=(response:Response)=>new URL(response.headers.get('location')!,origin).searchParams;
function add(id:number, issue:number, collected:string, archiveDate:string|null, text=body) {
 sql.prepare(`INSERT INTO articles(id,source_id,source_column_id,category_id,issue_no,title,body_text,body_html,content_hash,source_article_id,source_url,collected_at,updated_at,archive_date,is_deleted)
 VALUES(?,1,1,1,?,?,?,?,?,?, 'https://source.example/article',?,?,?,0)`).run(id,issue,`${issue}期资料`,text,'',`hash-${id}`,`source-${id}`,collected,collected,archiveDate);
}
beforeEach(()=>{
 vi.clearAllMocks();
 sql=new DatabaseSync(':memory:');
 sql.exec(`CREATE TABLE articles(id INTEGER PRIMARY KEY,source_id INTEGER,source_column_id INTEGER,category_id INTEGER,issue_no INTEGER,title TEXT,body_text TEXT,body_html TEXT,content_hash TEXT,source_article_id TEXT,source_url TEXT,collected_at TEXT,updated_at TEXT,archive_date TEXT,is_deleted INTEGER);
 CREATE TABLE sources(id INTEGER PRIMARY KEY,name TEXT);
 CREATE TABLE source_columns(id INTEGER PRIMARY KEY,name TEXT,column_key TEXT);
 CREATE TABLE categories(id INTEGER PRIMARY KEY,kind TEXT);
 CREATE TABLE collector_ingest_ledger(source_id INTEGER,source_article_id TEXT,column_id INTEGER,status TEXT,updated_at TEXT,ingest_idempotency_key TEXT);
 CREATE TABLE article_organizer_ten_plus_archive(id INTEGER PRIMARY KEY,article_key TEXT UNIQUE,article_id INTEGER,source_id INTEGER,column_id INTEGER,source_article_id TEXT,
 archive_date TEXT,current_issue_no INTEGER,current_issue_key TEXT,source_name TEXT,column_name TEXT,title TEXT,gameplay TEXT,sub_play TEXT,direction TEXT,record_count INTEGER,
 issue_numbers_json TEXT,records_json TEXT,current_prediction_text TEXT,content_hash TEXT,verification_status TEXT,created_at TEXT,updated_at TEXT);
 CREATE TABLE draw_results(lottery_id TEXT,issue_no INTEGER,issue_year INTEGER,draw_date TEXT,draw_time TEXT,numbers_json TEXT,source_verified INTEGER);
 INSERT INTO sources VALUES(1,'来源');INSERT INTO source_columns VALUES(1,'文字资料','prediction');INSERT INTO categories VALUES(1,'article');`);
 const adapter=(query:string,args:any[]=[])=>({bind:(...next:any[])=>adapter(query,next),first:async()=>sql.prepare(query).get(...args)??null,all:async()=>({results:sql.prepare(query).all(...args)}),run:async()=>({success:true,meta:{changes:Number(sql.prepare(query).run(...args).changes)}})});
 env={ADMIN_ALLOWED_ORIGINS:origin,DB:{prepare:(query:string)=>adapter(query)}} as unknown as Env;
 mocks.tracker.mockReturnValue({db:env.DB,results:[],calls:0,querySamples:[]});
});
afterEach(()=>sql.close());

describe('ten-plus first-time annual period organization',()=>{
 it('creates only exact 2027-002 Beijing-day archive from collected source rows and is idempotent',async()=>{
  add(1,2,'2027-01-01T23:07:31.174Z',null); // actual UTC timestamp is previous day in Beijing
  add(2,2,'2027-01-02T10:00:00.000Z','2027-01-02');
  add(3,2,'2026-01-02T07:00:00.000Z',null);
  add(4,2,'2027-01-01T15:59:59.999Z',null);
  add(5,3,'2027-01-02T07:00:00.000Z',null);
  add(6,2,'2027-01-02T07:00:00.000Z',null,'002期 短文');
  add(7,2,'2027-01-02T07:00:00.000Z','2027-01-01');
  add(8,2,'2027-01-02T16:00:00.000Z',null);
  const original=sql.prepare('SELECT * FROM articles ORDER BY id').all();
  expect(sql.prepare('SELECT COUNT(*) n FROM article_organizer_ten_plus_archive').get()?.n).toBe(0);
  const response=await post('/admin/article-organizer/ten-plus/run');
  expect(response.status).toBe(303);
  expect(Object.fromEntries(redirected(response))).toMatchObject({...selection,tab:'full-ten',tenPlusRun:'completed',scanned:'3',archived:'2',changed:'2',skipped:'1'});
  expect(sql.prepare('SELECT article_id,archive_date,current_issue_no,current_issue_key FROM article_organizer_ten_plus_archive ORDER BY article_id').all()).toEqual([
   {article_id:1,archive_date:'2027-01-02',current_issue_no:2,current_issue_key:'2027-002'},
   {article_id:2,archive_date:'2027-01-02',current_issue_no:2,current_issue_key:'2027-002'},
  ]);
  const page=await readTenPlusArchivePage(env.DB,{archiveDate:'2027-01-02',issueNo:2});
  expect(page.selectedIssue).toBe(2);expect(page.selectedDate).toBe('2027-01-02');expect(page.periodSummary.total).toBe(2);
  expect(page.rows[0].issueNumbers).toEqual([2,1,365,364,363,362,361,360,359,358]);
  expect(page.rows[0].currentPredictionText).toContain('资料');
  const repeated=await post('/admin/article-organizer/ten-plus/run',{mode:'reprocess'});
  expect(Object.fromEntries(redirected(repeated))).toMatchObject({tenPlusRun:'completed',scanned:'3',archived:'2',changed:'0',skipped:'1'});
  expect(sql.prepare('SELECT * FROM articles ORDER BY id').all()).toEqual(original);
  expect(sql.prepare('SELECT COUNT(*) n FROM article_organizer_ten_plus_archive').get()?.n).toBe(2);
  expect(mocks.verifyArchive).not.toHaveBeenCalled();
 });
 it('keeps verification guarded by an existing exact archive, while missing source runs return explicit failure',async()=>{
  add(1,2,'2027-01-01T23:07:31.174Z',null);
  const verify=await post('/admin/article-organizer/ten-plus/verify');
  expect(Object.fromEntries(redirected(verify))).toMatchObject({tenPlusVerify:'failed',tenPlusVerifyReason:'ten_plus_archive_not_found'});
  expect(mocks.verifyArchive).not.toHaveBeenCalled();
  const absent=await post('/admin/article-organizer/ten-plus/run',{archiveDate:'2027-01-03'});
  expect(Object.fromEntries(redirected(absent))).toMatchObject({tenPlusRun:'not_found',tenPlusRunReason:'ten_plus_source_not_found',scanned:'0'});
  expect(sql.prepare('SELECT COUNT(*) n FROM article_organizer_ten_plus_archive').get()?.n).toBe(0);
  expect((await post('/admin/article-organizer/ten-plus/run',{issueYear:'2026'})).status).toBe(400);
  const html=articleOrganizerContent({currentIssue:2,lastRun:null,series:[],records:[],frequency:[],rules:[],currentPredictions:[],automaticEnabled:false,scopeStats:{rawMaterials:0,validTextMaterials:0,excludedImageMaterials:0,excludedCommentMaterials:0,recognizedGameplayCount:0,seriesCount:0,readySeriesCount:0,insufficientSeriesCount:0,pendingRecognitionSeriesCount:0}} as never,'csrf','full-ten','',new URLSearchParams('tab=full-ten&tenPlusRun=not_found'));
  expect(html).toContain('本期整理未执行：没有找到匹配年度、期号和北京时间归档日期的已采集文章');
 });
});
