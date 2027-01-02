import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleAdminPage } from '../src/admin';
import { lotteryManagerBaselineAttributes } from '../src/article-organizer-rule-library';
import type { Env } from '../src/domain';

const mocks=vi.hoisted(()=>({verify:vi.fn(async()=>true),tracker:vi.fn(),usage:vi.fn(async()=>undefined)}));
vi.mock('../src/admin-auth',async original=>({...await original<typeof import('../src/admin-auth')>(),getAdminSession:vi.fn(async()=>({adminId:1,username:'admin',expiresAt:9999999999,tokenHash:'a'.repeat(64)}))}));
vi.mock('../src/admin-csrf',async original=>({...await original<typeof import('../src/admin-csrf')>(),verifySessionCsrf:mocks.verify,sessionCsrfToken:vi.fn(async()=> 'valid')}));
vi.mock('../src/resource-monitor',async original=>({...await original<typeof import('../src/resource-monitor')>(),createD1UsageTracker:mocks.tracker,recordResourceUsage:mocks.usage}));

const origin='https://admin.test';
const selection={issueYear:'2027',issueNo:'2',archiveDate:'2027-01-02'};
const attrs=lotteryManagerBaselineAttributes(2026);
const draw=[1,2,3,4,5,6,43];
const hit=String(attrs[42].values.生肖);
const miss=String(attrs.find(row=>row.values.生肖!==hit)!.values.生肖);
let sql:DatabaseSync;
let env:Env;
function post(fields:Record<string,string>={}) {
 const url=new URL('/admin/article-organizer/ten-plus/verify',origin);
 return handleAdminPage(new Request(url,{method:'POST',headers:{origin,'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({csrf:'valid',...selection,...fields})}),env,url);
}
const redirected=(response:Response)=>new URL(response.headers.get('location')!,origin).searchParams;
const current=(animal:string)=>`特码生肖：【${animal}】 开 ?? 准`;
function add(id:number,year:number,issue:number,date:string,animal:string,body?:string,text=current(animal)) {
 const earlier=animal===hit?miss:hit;
 const source=body??`${year}年${issue}期 ${text}\n${year}年${issue-1}期 ${current(earlier)}\n${year-1}年${issue}期 ${current(earlier)}`;
 const records=JSON.stringify([{issueNo:issue,isCurrentPrediction:true,issueYear:year,text},{issueNo:issue-1,isCurrentPrediction:false,issueYear:year,text:current(earlier)},{issueNo:issue,isCurrentPrediction:false,issueYear:year-1,text:current(earlier)}]);
 sql.prepare('INSERT INTO articles VALUES(?,?,?)').run(id,'2027-01-01T23:07:31.174Z',source);
 sql.prepare(`INSERT INTO article_organizer_ten_plus_archive VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)`).run(id,id,issue,`${year}-${String(issue).padStart(3,'0')}`,`${year}年${issue}期 特码生肖资料`,'来源','生肖','生肖','正选',text,records,date,'unverified');
}
beforeEach(()=>{
 vi.clearAllMocks();
 sql=new DatabaseSync(':memory:');
 sql.exec(`CREATE TABLE articles(id INTEGER PRIMARY KEY,collected_at TEXT,body_text TEXT);
 CREATE TABLE article_organizer_ten_plus_archive(id INTEGER PRIMARY KEY,article_id INTEGER,current_issue_no INTEGER,current_issue_key TEXT,title TEXT,source_name TEXT,
 gameplay TEXT,sub_play TEXT,direction TEXT,current_prediction_text TEXT,records_json TEXT,archive_date TEXT,verification_status TEXT,updated_at TEXT);
 CREATE TABLE draw_results(lottery_id TEXT,issue_no INTEGER,issue_year INTEGER,draw_date TEXT,draw_time TEXT,numbers_json TEXT,source_verified INTEGER);
 CREATE TABLE draw_rule_contexts(lottery_id TEXT,issue_year INTEGER,issue_no INTEGER,rule_year INTEGER,rule_version TEXT);
 CREATE TABLE article_organizer_rules(id INTEGER,rule_type TEXT,rule_scope TEXT,verification_status TEXT,pattern TEXT,replacement TEXT,gameplay TEXT,is_enabled INTEGER,sort_order INTEGER);
 CREATE TABLE article_organizer_rule_catalog(id INTEGER,rule_key TEXT,category_key TEXT,display_name TEXT,rule_kind TEXT,verification_status TEXT,is_enabled INTEGER,version TEXT,source_reference TEXT,notes TEXT,updated_at TEXT);
 CREATE TABLE article_organizer_rule_versions(id INTEGER,version TEXT,snapshot_json TEXT,changed_by TEXT,changed_at TEXT,change_reason TEXT,rule_id INTEGER);
 CREATE TABLE article_organizer_rule_values(rule_id INTEGER,effective_year INTEGER,effective_issue_from INTEGER,effective_issue_to INTEGER,effective_date_from TEXT,effective_date_to TEXT,number INTEGER,value TEXT,verification_status TEXT,source_reference TEXT,notes TEXT,source_key TEXT);
 INSERT INTO article_organizer_rule_catalog VALUES(1,'builtin.生肖','生肖','年度生肖','annual','verified',1,'lotterymanager-2026-v1','reference','',NULL);
 INSERT INTO draw_rule_contexts VALUES('new_macau_mark_six',2027,2,2026,'lotterymanager-2026-reference');
 INSERT INTO draw_rule_contexts VALUES('new_macau_mark_six',2026,365,2026,'lotterymanager-2026-reference');`);
 for(const row of attrs)sql.prepare("INSERT INTO article_organizer_rule_values VALUES(1,2026,NULL,NULL,NULL,NULL,?,?,'verified','reference','',NULL)").run(row.number,String(row.values.生肖));
 const insertDraw=sql.prepare('INSERT INTO draw_results VALUES(?,?,?,?,?,?,?)');
 insertDraw.run('new_macau_mark_six',2,2027,'2027-01-02','2027-01-02T13:32:32.000Z',JSON.stringify(draw),0);
 insertDraw.run('new_macau_mark_six',365,2026,'2026-12-31','2026-12-31T13:32:32.000Z',JSON.stringify(draw),0);
 const adapter=(query:string,args:any[]=[])=>({bind:(...next:any[])=>adapter(query,next),first:async()=>sql.prepare(query).get(...args)??null,all:async()=>({results:sql.prepare(query).all(...args)}),run:async()=>({success:true,meta:{changes:Number(sql.prepare(query).run(...args).changes)}})});
 env={ADMIN_ALLOWED_ORIGINS:origin,DB:{prepare:(query:string)=>adapter(query),batch:async(statements:{run:()=>Promise<unknown>}[])=>Promise.all(statements.map(s=>s.run()))}} as unknown as Env;
 mocks.tracker.mockReturnValue({db:env.DB,results:[],calls:0,querySamples:[]});
});
afterEach(()=>sql.close());

describe('exact period current-only verification',()=>{
 it('uses recorded 2026 zodiac for calendar 2027/002, only verifies selected archive and retains prior records and provisional timing',async()=>{
  add(1,2027,2,'2027-01-02',hit); add(2,2027,2,'2027-01-02',miss);
  add(3,2027,2,'2027-01-03',hit); add(4,2026,2,'2026-01-02',hit); add(5,2027,1,'2027-01-01',hit);
  const raw=sql.prepare('SELECT * FROM articles ORDER BY id').all();
  const history=sql.prepare('SELECT id,records_json,current_prediction_text FROM article_organizer_ten_plus_archive ORDER BY id').all();
  const response=await post();expect(response.status).toBe(303);
  expect(Object.fromEntries(redirected(response))).toMatchObject({...selection,tenPlusVerify:'completed',scanned:'2',checked:'2',hits:'1',misses:'1',provisional:'2',pending:'0',updated:'2'});
  const statuses=sql.prepare('SELECT id,verification_status AS status FROM article_organizer_ten_plus_archive ORDER BY id').all();
  expect(statuses).toEqual([{id:1,status:expect.stringMatching(/^provisional_hit\|pre_draw\|/)},{id:2,status:expect.stringMatching(/^provisional_miss\|pre_draw\|/)},{id:3,status:'unverified'},{id:4,status:'unverified'},{id:5,status:'unverified'}]);
  expect(sql.prepare('SELECT * FROM articles ORDER BY id').all()).toEqual(raw);
  expect(sql.prepare('SELECT id,records_json,current_prediction_text FROM article_organizer_ten_plus_archive ORDER BY id').all()).toEqual(history);
  const repeat=await post();expect(Object.fromEntries(redirected(repeat))).toMatchObject({scanned:'2',checked:'2',updated:'0',unchanged:'2'});
 });
 it.each(['missing','unknown-version'])('leaves all results pending when the recorded draw-rule binding is %s',async(kind)=>{
  add(1,2027,2,'2027-01-02',hit);
  if(kind==='missing')sql.exec('DELETE FROM draw_rule_contexts WHERE issue_year=2027');
  else sql.exec("UPDATE draw_rule_contexts SET rule_version='unrecognized-version' WHERE issue_year=2027");
  const result=await post();
  expect(Object.fromEntries(redirected(result))).toMatchObject({scanned:'1',checked:'0',hits:'0',misses:'0',provisional:'0',pending:'1'});
  expect(sql.prepare('SELECT verification_status status FROM article_organizer_ten_plus_archive WHERE id=1').get()?.status).toContain('尚未绑定可核验的规则年度与版本');
 });
 it('keeps a bound prior 2026/365 archive independently verifiable',async()=>{
  add(1,2026,365,'2026-12-31',hit);
  sql.exec("UPDATE articles SET collected_at='2026-12-31T10:00:00.000Z' WHERE id=1; UPDATE article_organizer_ten_plus_archive SET current_issue_key='365' WHERE id=1");
  const response=await post({issueYear:'2026',issueNo:'365',archiveDate:'2026-12-31'});
  expect(Object.fromEntries(redirected(response))).toMatchObject({scanned:'1',checked:'1',hits:'1',misses:'0',provisional:'1',pending:'0'});
  expect(sql.prepare('SELECT verification_status status FROM article_organizer_ten_plus_archive WHERE id=1').get()?.status).toMatch(/^provisional_hit\|pre_draw\|/);
 });
 it('never falls back to a flagged archived prior issue if the current prediction is absent',async()=>{
  add(1,2027,2,'2027-01-02',hit,`2027年001期 ${current(hit)}`,'');
  sql.prepare('UPDATE article_organizer_ten_plus_archive SET records_json=? WHERE id=1').run(JSON.stringify([{issueNo:1,issueYear:2027,isCurrentPrediction:true,text:current(hit)}]));
  const response=await post();
  expect(Object.fromEntries(redirected(response))).toMatchObject({scanned:'1',checked:'0',hits:'0',pending:'1'});
 });
});
