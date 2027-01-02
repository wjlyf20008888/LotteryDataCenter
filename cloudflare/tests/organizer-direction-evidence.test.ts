import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { classifyOrganizerPrediction } from '../src/article-organizer';
import { deriveArchiveDirection } from '../src/organizer-archive-direction';
import { lotteryManagerBaselineAttributes } from '../src/article-organizer-rule-library';
import { readTenPlusArchivePage } from '../src/article-organizer-ten-plus';
import { extractTenPlusPredictionParts } from '../src/article-organizer-ten-plus-verification';

const base = { gameplay: '生肖', subPlay: '平特·二肖', direction: '排除' };
const nickname = { title: '365期: ★码上杀庄★独家平特二连肖★期期实战,机会难得!【码上杀庄】', currentPredictionText: '★码上杀庄★独家平特二连肖 :【狗虎】 开 ?? 准' };
const pending = (title: string, currentPredictionText: string) => ({ title, currentPredictionText, direction: '待核', gameplay: '待识别', subPlay: '待识别' });

describe('archived direction evidence',()=>{
 it('separates the author alias from the explicit positive play and keeps real kills',()=>{
  expect(deriveArchiveDirection({...base,...nickname})).toMatchObject({direction:'正选',label:'平特二连肖',reviewedTemplate:true});
  const parts=extractTenPlusPredictionParts(nickname.currentPredictionText);
  expect(classifyOrganizerPrediction(parts.pickText,parts.label,nickname.title,[],lotteryManagerBaselineAttributes(2026)).direction).toBe('正选');
  expect(deriveArchiveDirection({...base,title:'365期: 【杀庄小子◆实战禁一尾】',currentPredictionText:'◆杀庄小子㊣精杀 : 【6尾】开 ?? 准'})).toBeUndefined();
  expect(deriveArchiveDirection({...base,...nickname,currentPredictionText:'★码上杀庄★独家平特二连肖 :【狗】 开 ?? 准'})).toBeUndefined();
 });
 it.each([
  ['365期: 东方心经☆平特一尾已上料','东方心经平特一尾 : 【4尾】开 ?? 准','正选','平特一尾'],
  ['365期: 东方心经☆合数单双已上料','东方心经合数单双 : 【合单】开 ?? 准','正选','合数单双'],
  ['365期: 东方心经☆会员七肖已上料','东方心经vip七肖 :【兔蛇猴狗龙虎马】 开 ?? 准','正选','七肖'],
  ['365期: 东方心经☆无错杀肖已上料','东方心经无错杀肖 :【猴虎】 开 ?? 准','排除','杀肖'],
  ['365期: 东方心经☆平三中三已上料','东方心经☆ : 【38,03,43,07,09,33,26,46,08,20】 开 ?? 准','正选','平三中三'],
  ['365期: 【亮★劍☆原创公式殺合】','【亮★劍☆原创公式殺合】 : 【13合】 开 ?? 准','排除','杀合数'],
  ['365期: 〖任我發最高心水〗精選【必中三行】','〖任我發最高心水〗主 : 【火,木,金】开 ?? 准','正选','必中三行'],
  ['365期: 〖任我發最高心水〗精選【绝杀半波】','〖任我發最高心水〗绝杀 : ==【蓝单】==开 ?? 准','排除','绝杀半波'],
  ['365期: 〖任我發最高心水〗精選【绝杀三肖】','〖任我發最高心水〗杀 :【鸡蛇马】 开 ?? 准','排除','绝杀三肖'],
  ['365期: 王中王10中7料-【六肖必仲持马】-(超级经典)独家长期发表','王中王> :【羊猴蛇牛狗龙】 开 ?? 准','正选','六肖'],
  ['362期: 关于今昔【绝杀三尾】已免费公开','关于今昔 : 【9尾,1尾,8尾】开 ?? 准','排除','绝杀三尾'],
  ['362期: 什么都好【绝杀5码】已免费公开','什么都好 : 【16,48,11,09,43】 开 ?? 准','排除','绝杀5码'],
  ['362期: 东方心经☆平特四肖已上料','东方心经☆<平特四肖> :【鸡羊鼠虎】 开 ?? 准','正选','平特四肖'],
  ['362期: 博发世家㊣信息网→〖三个半单双〗','≡≡≡ : 【大双,小单,小双】开 ?? 准','正选','三个半单双'],
  ['362期: ⑥合赌圣╬◤稳中3头◥100%准','〓〓 : 【2头,0头,3头】开 ?? 准','正选','三头'],
  ['362期: {天顺}特码前后预测已公开!','======= :【后肖 + 龙虎】开 ?? 准','正选','特码前后肖'],
  ['362期: 精选供参料╬◤白小姐绝杀2尾◥已更新','=== : 【4尾,9尾】开 ?? 准','排除','绝杀2尾'],
  ['362期: 精选供参料╬◤白姐三个半波◥已更新','本期已免费公开,请彩民大胆下注 : 【小单,小双,大双】开 ?? 准','正选','三个半单双'],
 ])('reviews exact local template %s',(title,prediction,direction,label)=>{
  expect(deriveArchiveDirection(pending(title,prediction))).toMatchObject({direction,label,reviewedTemplate:true});
 });
 it('does not infer direction from title keywords, seasonal labels, mismatched counts or conflicting segments',()=>{
  expect(deriveArchiveDirection(pending('365期: ★码上杀庄★独家平特二连肖','作者：狗虎'))).toBeUndefined();
  expect(deriveArchiveDirection(pending('365期: 特码四季肖','四季肖：【春,秋,夏】'))).toBeUndefined();
  expect(deriveArchiveDirection(pending('365期: 东方心经☆会员七肖已上料','东方心经vip七肖 :【兔蛇猴狗龙虎】 开 ?? 准'))).toBeUndefined();
  expect(deriveArchiveDirection(pending(nickname.title,nickname.currentPredictionText+'\n杀肖:【兔】'))).toBeUndefined();
 });
 it('confirms multi-shape direction but never identifies a single ordinary play',()=>{
  expect(deriveArchiveDirection(pending('363期: 天下精英←【↘九肖至一肖↙】→','开 ?? 准\n三肖中特:【狗鼠】\n二肖中特:【狗鼠】'))).toBeUndefined();
  expect(deriveArchiveDirection(pending('363期: 天下精英←【↘九肖至一肖↙】→','开 ?? 准\n三肖中特:【狗鼠猪】\n二肖中特:【狗鼠】'))).toMatchObject({direction:'正选',directionOnly:true});
  expect(deriveArchiveDirection(pending('363期: 王中王10中7料-【*家野加两肖*】-(超级经典)独家长期发表','王中王家野 :【家禽 + 虎龙】开 ?? 准'))).toMatchObject({direction:'正选',directionOnly:true});
 });
 it('uses corrected direction for persisted-row filters and summaries without mutating the archive',async()=>{
  const db=new DatabaseSync(':memory:');
  try {
   db.exec(`CREATE TABLE article_organizer_ten_plus_archive (
    id INTEGER PRIMARY KEY,article_key TEXT,article_id INTEGER,source_id INTEGER,column_id INTEGER,source_article_id TEXT,
    archive_date TEXT,current_issue_no INTEGER,current_issue_key TEXT,source_name TEXT,column_name TEXT,title TEXT,
    gameplay TEXT,sub_play TEXT,direction TEXT,record_count INTEGER,issue_numbers_json TEXT,records_json TEXT,current_prediction_text TEXT,
    content_hash TEXT,verification_status TEXT
   );CREATE TABLE draw_results(lottery_id TEXT,issue_no INTEGER,issue_year INTEGER,draw_date TEXT,draw_time TEXT,numbers_json TEXT,source_verified INTEGER);`);
   const insert=db.prepare(`INSERT INTO article_organizer_ten_plus_archive VALUES(?,?,?,1,1,'source','2026-12-31',365,'2026:365','source','column',?,?,?, ?,10,'[]','[]',?,'hash',?)`);
   insert.run(1,'1',1,nickname.title,base.gameplay,base.subPlay,base.direction,nickname.currentPredictionText,'provisional_miss|pre_draw|旧排除核验');
   insert.run(2,'2',2,'365期: 绝杀一肖','生肖','一肖','排除','绝杀一肖:【鼠】','provisional_hit|pre_draw|旧证据');
   insert.run(3,'3',3,'365期: 特码四季肖','待识别','待识别','待核','四季肖:【秋,夏,春】','unverified');
   const bind=(sql:string,args:any[]=[])=>({bind:(...next:any[])=>bind(sql,next),all:async()=>({results:db.prepare(sql).all(...args)}),first:async()=>db.prepare(sql).get(...args)??null});
   const d1={prepare:(sql:string)=>bind(sql)} as never;
   const positive=await readTenPlusArchivePage(d1,{issueNo:365,directionFilter:'positive'});
   expect(positive.rows.map(r=>[r.id,r.direction])).toEqual([[1,'正选']]);
   expect(positive.rows[0].verificationStatus).toContain('历史结果待重新核验');
   expect(positive.filteredSummary).toEqual({total:1,checked:0,hits:0,misses:0,pending:1});
   expect(positive.periodSummary).toEqual({total:3,checked:1,hits:1,misses:0,pending:2});
   expect((await readTenPlusArchivePage(d1,{issueNo:365,directionFilter:'exclude'})).rows.map(r=>r.id)).toEqual([2]);
   expect((await readTenPlusArchivePage(d1,{issueNo:365,directionFilter:'pending'})).rows.map(r=>r.id)).toEqual([3]);
   expect(db.prepare('SELECT direction,verification_status FROM article_organizer_ten_plus_archive WHERE id=1').get()).toMatchObject({direction:'排除',verification_status:'provisional_miss|pre_draw|旧排除核验'});
  } finally {db.close();}
 });
});
