import { describe, expect, it } from 'vitest';
import { resolveVerificationPlayDetailed } from '../src/lottery-verification-rules';
import { deriveArchiveDirection } from '../src/organizer-archive-direction';
import { lotteryManagerBaselineAttributes } from '../src/article-organizer-rule-library';
import { classifyOrganizerPrediction } from '../src/article-organizer';

describe('002 current verification ordinary play evidence', () => {
  const input = (sourceLabel:string, gameplay:string, title = '', direction = '正选') =>
    resolveVerificationPlayDetailed({sourceLabel,gameplay,title,direction,subPlay:''});
  it.each([
    ['期期必中2波','波色',''],
    ['九肖','生肖','每期必中9肖'],
    ['期期必中3头','头数','3头仲特'],
    ['七尾','尾数','王中王10中7料-【*七尾中特码*】-(超级经典)'],
    ['禁一肖','生肖','王中王10中7料-【*特玛禁一肖*】-(超级经典)','排除'],
    ['五行','五行','王中王10中7料-【*赢高手五行*】-(超级经典)'],
  ])('does not confuse %s selection or promotional counts with combinations',(label,gameplay,title,direction='正选')=>{
    expect(input(label,gameplay,title,direction)).toMatchObject({reasonCode:'valid',rule:{scope:'seventh',requiredHitCount:1}});
  });
  it('preserves actual, uncertain and conflicting combinations',()=>{
    expect(input('平码三中二','号码').rule).toEqual({scope:'front_six',selectionCount:3,requiredHitCount:2});
    expect(input('平码四中二','号码').rule).toBeUndefined();
    expect(input('平特尾2中1','尾数').rule).toBeUndefined();
    expect(input('平特四连肖','生肖','王中王10中7料-【*复试平特肖*】-(超级经典)').rule).toBeUndefined();
    expect(input('王中王10中7料-【*特码预测*】','号码','复式').rule).toBeUndefined();
    expect(input('平码必中2波','波色','特码').rule).toBeUndefined();
    expect(input('禁半波','半波','王中王10中7料-【*特玛禁半波*】','正选').rule).toBeUndefined();
    expect(input('必杀特段','号码段','').rule).toBeUndefined();
    expect(input('前后肖','前后肖','').rule).toBeUndefined();
  });
  const attrs = lotteryManagerBaselineAttributes(2026);
  it.each([
    ['002期: 广东十虎最权威→【必中特码波路】→已公开!', '必中特码波路 : 【蓝波,绿波】开 ?? 准','波色','正选'],
    ['002期: 原创资料【必中二波】〖已更新〗', '⑥合彩开奖资料【必中二波】 : 【蓝波,绿波】开 ?? 准','波色','正选'],
    ['002期: ㊣《百大姐信息中心》2波仲特', '赛玛会原创资料【期期必中2波】 : 【蓝波,红波】开 ?? 准','波色','正选'],
    ['002期: 原创资料【单双大小】〖已更新〗', '⑥合彩开奖资料【单双大小】 : 【小单,大单,小双】开 ?? 准','大小单双','正选'],
    ['002期: 原创资料【最新杀码】〖已更新〗', '⑥合彩开奖资料【最新杀码】 : 【48,21,04,12,18】 开 ?? 准','号码','排除'],
    ['002期: ⑥合赌圣╬◤精精选九肖◥100%准', '⑥合赌圣九肖 :【兔狗虎鼠猪猴蛇鸡龙】 开 ?? 准','生肖','正选'],
    ['002期: 林中一叶【火鸟九肖】','林中一叶九肖 :【鼠牛蛇猴兔龙鸡猪虎】 开 ?? 准','生肖','正选'],
    ['002期: 六合宝典【绝杀半波】已免费公开','六合宝典 : ==【绿单】==开 ?? 准','半波','排除'],
  ])('recovers only exact matched source templates (%s)',(title,currentPredictionText,gameplay,direction)=>{
    const reviewed=deriveArchiveDirection({title,currentPredictionText,gameplay,subPlay:'旧值',direction:'正选'},[],attrs);
    expect(reviewed).toMatchObject({gameplay,direction,reviewedTemplate:true});
    const classified=classifyOrganizerPrediction(reviewed!.pickText,reviewed!.label,title,[],attrs);
    expect(classified.direction).toBe(direction);
    expect(classified.gameplay).toBe(gameplay);
    expect(classified.numbers.length).toBeGreaterThan(0);
  });
  it('does not infer direction from title alone, invalid count, mixed rows or 四季肖',()=>{
    const project=(title:string,currentPredictionText:string)=>deriveArchiveDirection({title,currentPredictionText,gameplay:'半波',direction:'正选',subPlay:'旧值'},[],attrs);
    expect(project('002期: 六合宝典【绝杀半波】已免费公开','另一个作者 :【绿单】')).toBeUndefined();
    expect(project('002期: 六合宝典【绝杀半波】已免费公开','六合宝典 :【绿单,红单】')).toBeUndefined();
    expect(project('002期: 六合宝典【绝杀半波】已免费公开','六合宝典 :【绿单】\n正选：05')).toBeUndefined();
    expect(project('002期: 原创资料【必中二波】〖已更新〗','⑥合彩开奖资料【必中二波】 : 【蓝波】')).toBeUndefined();
    expect(project('002期: 大刀皇☆[特四季肖]√','大刀皇四季 :【秋,冬,春】开 ?? 准')).toBeUndefined();
  });
});
