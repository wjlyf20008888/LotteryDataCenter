import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { capturePreDrawNumberSnapshot, readNumberSnapshotHistory, shouldRunNumberSnapshot } from '../src/number-frequency-snapshots';
import { numberSnapshotHistoryContent } from '../src/admin-view';
import { buildNumberFrequencyXlsx, FREQUENCY_SCOPES } from '../src/number-frequency-excel';
import { lotteryManagerBaselineAttributes } from '../src/article-organizer-rule-library';
import type { Env } from '../src/domain';

const TABLE='article_organizer_number_frequency_snapshots';
const day='2027-01-02', slot=new Date(day+'T13:15:00Z'), before=new Date(day+'T13:15:10Z'), sourceAt=day+'T03:00:00.000Z';
const context=async()=>({rules:[],catalog:[],numberAttributes:lotteryManagerBaselineAttributes(2026),activeYear:2026});
const opts={clock:()=>before,readContext:context};
function fixture(){
  const sqlite=new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys=ON; CREATE TABLE articles(id INTEGER PRIMARY KEY); CREATE TABLE collection_issue_state(lottery_id TEXT PRIMARY KEY,issue_no INTEGER,latest_draw_issue INTEGER,open_time TEXT,observed_at TEXT,status TEXT); CREATE TABLE issues(lottery_id TEXT,issue_year INTEGER,issue_no INTEGER,draw_date TEXT,numbers_json TEXT);');
  sqlite.exec(readFileSync(new URL('../migrations/0045_article_organizer_ten_plus_archive.sql',import.meta.url),'utf8'));
  sqlite.exec(readFileSync(new URL('../migrations/0048_article_organizer_number_frequency.sql',import.meta.url),'utf8'));
  sqlite.exec(readFileSync(new URL('../migrations/0049_number_frequency_snapshots.sql',import.meta.url),'utf8'));
  sqlite.prepare('INSERT INTO collection_issue_state VALUES(?,?,?,?,?,?)').run('new_macau_mark_six',2,1,'2027-01-01T13:32:32Z',day+'T05:28:00Z','confirmed');
  const queries:string[]=[];
  const db={prepare(sql:string){queries.push(sql);const bind=(args:SQLInputValue[]=[])=>({first:async()=>sqlite.prepare(sql).get(...args)??null,all:async()=>({results:sqlite.prepare(sql).all(...args)}),run:async()=>({success:true,meta:{changes:Number(sqlite.prepare(sql).run(...args).changes)}})});return {...bind(),bind:(...args:SQLInputValue[])=>bind(args)};}} as unknown as Env['DB'];
  return {sqlite,env:{DB:db},queries};
}
function seedCache(sqlite:DatabaseSync,date=day,issue=2,stamp=sourceAt){
  for(const scope of FREQUENCY_SCOPES){
    const key=date+':'+issue+':'+scope,count=scope==='front_six'?0:scope==='seventh'?10:5;
    sqlite.prepare('INSERT INTO article_organizer_number_frequency_runs VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(key,date,issue,scope,17,count,count,0,2,'{}','[]',stamp,stamp);
    const ins=sqlite.prepare("INSERT INTO article_organizer_number_frequency_rows VALUES(?,?,?,?,?,?,?,?)");
    for(let n=1;n<=49;n++){const v=scope==='front_six'?0:scope==='seventh'?50-n:n;ins.run(key,n,n,v,0,v,'[{"privateRaw":"never retain"}]','[]');}
  }
}
function addArchive(sqlite:DatabaseSync){
  sqlite.prepare("INSERT INTO articles VALUES(1)").run();
  const t=sqlite.prepare(`INSERT INTO article_organizer_ten_plus_archive(article_key,article_id,source_id,column_id,source_article_id,archive_date,current_issue_no,current_issue_key,source_name,column_name,title,gameplay,sub_play,direction,record_count,issue_numbers_json,records_json,current_prediction_text,content_hash,verification_status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  t.run('a1',1,1,1,'r1',day,2,'2027-002','来源','栏目','002期资料','号码','号码','正选',10,'[]','[]','特码：01、02','hash1','unchecked',sourceAt,sourceAt);
}
function count(db:DatabaseSync){return Number((db.prepare('SELECT COUNT(*) n FROM '+TABLE).get() as {n:number}).n);}
describe('pre-draw immutable number statistics snapshot',()=>{
  it('runs only the three pre-draw heartbeat slots and rejects late deliveries',()=>{
    for(const minute of [15,20,25])expect(shouldRunNumberSnapshot('*/5 * * * *',new Date(day+'T13:'+minute+':00Z'),new Date(day+'T13:'+minute+':01Z'))).toBe(true);
    expect(shouldRunNumberSnapshot('*/5 * * * *',slot,new Date(day+'T13:28:00Z'))).toBe(false);
    expect(shouldRunNumberSnapshot('*/5 * * * *',slot,new Date('2027-01-03T13:15:00Z'))).toBe(false);
    expect(shouldRunNumberSnapshot('*/5 * * * *',new Date(day+'T13:10:00Z'),before)).toBe(false);
    expect(shouldRunNumberSnapshot('0,30 0-12 * * *',slot,before)).toBe(false);
  });
  it('freezes exactly one 147-row snapshot, even if source caches and raw data are later removed',async()=>{
    const f=fixture();try{
      seedCache(f.sqlite);addArchive(f.sqlite);
      const first=await capturePreDrawNumberSnapshot(f.env,slot,opts);
      expect(first).toMatchObject({status:'saved',archiveDate:day,issueNo:2,sourceKind:'cache'});
      const beforeRow=f.sqlite.prepare('SELECT * FROM '+TABLE).get();
      expect(count(f.sqlite)).toBe(1);
      const history=await readNumberSnapshotHistory(f.env.DB,new URLSearchParams('archiveDate=2027-01-02&issueNo=2'));
      expect(history.selected).toMatchObject({issueYear:2027,issueNo:2,frontSixCount:0,seventhCount:10,allSevenCount:5,intersectionCount:39});
      expect(history.selected!.payload.data.scopes.seventh.entries.map(x=>x.number)).toEqual(Array.from({length:49},(_,i)=>i+1));
      expect(history.selected!.payload.data.scopes.all_7.entries[0].number).toBe(49);
      expect(JSON.stringify(history.selected!.payload)).not.toContain('privateRaw');
      expect(history.selected!.payload.data.scopes.seventh.entries[0].rank).toBe(1);
      expect(f.sqlite.prepare('PRAGMA foreign_key_list('+TABLE+')').all()).toEqual([]);
      f.sqlite.exec('DELETE FROM article_organizer_number_frequency_runs; DELETE FROM article_organizer_ten_plus_archive; DELETE FROM articles;');
      expect((await capturePreDrawNumberSnapshot(f.env,slot,opts)).status).toBe('already_saved');
      expect(f.sqlite.prepare('SELECT * FROM '+TABLE).get()).toEqual(beforeRow);
      const retained=await readNumberSnapshotHistory(f.env.DB,new URLSearchParams('archiveDate=2027-01-02&issueNo=2'));
      expect(retained.selected).toEqual(history.selected);
      const html=numberSnapshotHistoryContent(retained,new URLSearchParams('view=intersection'),day);
      expect(html).toContain('冻结交集：39个号码');
      expect(html).toContain('历史快照');
      expect(html).toContain('开奖前自动保存');
      expect(history.selected?.captureMode).toBe('pre_draw_auto');
      expect(html).toContain('2027-002');
      const workbook=buildNumberFrequencyXlsx(retained.selected!.payload.data,[],'seventh');
      expect(Array.from(workbook.slice(0,4))).toEqual([80,75,3,4]);
      expect((await readNumberSnapshotHistory(f.env.DB,new URLSearchParams('archiveDate=2026-01-02&issueNo=2'))).selectionMissing).toBe(true);
    }finally{f.sqlite.close();}
  });
  it('calculates an isolated snapshot if only exact dated archive exists and leaves the live cache untouched',async()=>{
    const f=fixture();try{
      addArchive(f.sqlite);
      const result=await capturePreDrawNumberSnapshot(f.env,slot,opts);
      expect(result).toMatchObject({status:'saved',sourceKind:'archive_calculated'});
      const history=await readNumberSnapshotHistory(f.env.DB,new URLSearchParams());
      expect(history.selected!.payload.data.scopes.seventh.entries.find(row=>row.number===1)).toMatchObject({directPositiveCount:1,totalCount:1});
      expect(f.sqlite.prepare('SELECT COUNT(*) n FROM article_organizer_number_frequency_runs').get()).toMatchObject({n:0});
      expect(count(f.sqlite)).toBe(1);
    }finally{f.sqlite.close();}
  });
  it('never saves a late or already-drawn period, missing archive or stale state',async()=>{
    const f=fixture();try{
      expect((await capturePreDrawNumberSnapshot(f.env,slot,opts)).status).toBe('no_archive');
      seedCache(f.sqlite);
      expect((await capturePreDrawNumberSnapshot(f.env,slot,{...opts,clock:()=>new Date(day+'T13:29:00Z')})).status).toBe('outside_window');
      f.sqlite.exec("UPDATE collection_issue_state SET open_time='2026-12-31T13:32:00Z'");
      expect((await capturePreDrawNumberSnapshot(f.env,slot,opts)).status).toBe('issue_unconfirmed');
      f.sqlite.exec("UPDATE collection_issue_state SET open_time='2027-01-01T13:32:00Z'");
      f.sqlite.prepare('INSERT INTO issues VALUES(?,?,?,?,?)').run('new_macau_mark_six',2027,2,day,'[1,2,3,4,5,6,7]');
      expect((await capturePreDrawNumberSnapshot(f.env,slot,opts)).status).toBe('draw_known');
      expect(count(f.sqlite)).toBe(0);
    }finally{f.sqlite.close();}
  });
  it('rejects incomplete cache, and refuses a draw arriving between read and atomic insert',async()=>{
    const f=fixture();try{
      seedCache(f.sqlite);
      f.sqlite.exec("DELETE FROM article_organizer_number_frequency_rows WHERE run_key='2027-01-02:2:seventh' AND number=1");
      await expect(capturePreDrawNumberSnapshot(f.env,slot,opts)).rejects.toThrow('snapshot_cache_incomplete');
      f.sqlite.prepare("INSERT INTO article_organizer_number_frequency_rows VALUES('2027-01-02:2:seventh',1,1,49,0,49,'[]','[]')").run();
      let calls=0;
      const result=await capturePreDrawNumberSnapshot(f.env,slot,{...opts,clock:()=>{if(++calls===3)f.sqlite.prepare('INSERT INTO issues VALUES(?,?,?,?,?)').run('new_macau_mark_six',2027,2,day,'[1,2,3,4,5,6,7]');return before;}});
      expect(result.status).toBe('identity_changed');expect(count(f.sqlite)).toBe(0);
    }finally{f.sqlite.close();}
  });
  it('uses year + issue identity for annual rollover, with no backfill for previous year',async()=>{
    const f=fixture();try{
      const jan1='2027-01-01';
      f.sqlite.exec("UPDATE collection_issue_state SET issue_no=1,latest_draw_issue=365,open_time='2026-12-31T13:32:00Z',observed_at='2027-01-01T05:00:00Z'");
      seedCache(f.sqlite,jan1,1,jan1+'T02:00:00Z');
      expect((await capturePreDrawNumberSnapshot(f.env,new Date(jan1+'T13:15:00Z'),{...opts,clock:()=>new Date(jan1+'T13:15:10Z')})).status).toBe('saved');
      expect((await readNumberSnapshotHistory(f.env.DB,new URLSearchParams())).selected).toMatchObject({issueYear:2027,issueNo:1,archiveDate:jan1});
    }finally{f.sqlite.close();}
  });
});
