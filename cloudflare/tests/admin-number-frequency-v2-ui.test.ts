import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { articleOrganizerContent, type OrganizerDataWithNumberFrequencyV2 } from '../src/admin-view';

function base(): OrganizerDataWithNumberFrequencyV2 {
  return {
    currentIssue: 365, lastRun: null, series: [], records: [], frequency: [], rules: [], currentPredictions: [],
    automaticEnabled: false,
    scopeStats: { rawMaterials: 0, validTextMaterials: 0, excludedImageMaterials: 0, excludedCommentMaterials: 0,
      recognizedGameplayCount: 0, seriesCount: 0, readySeriesCount: 0, insufficientSeriesCount: 0, pendingRecognitionSeriesCount: 0 },
  };
}

describe('numberFrequencyV2 admin page', () => {
  it('renders three independent scopes, 49 ranked rows and traceable direct/exclude evidence', () => {
    const data = base();
    data.numberAttributes = [{
      number: 1, values: { 生肖: '鼠', 波色: '红波' }, statuses: { 生肖: 'verified', 波色: 'verified' },
    } as never];
    data.numberFrequencyV2 = {
      status: 'ready', cacheState: 'ready', participatingArticleCount: 218, periods: [{ archiveDate: '2026-12-30', issueNo: 364, count: 287 }, { archiveDate: '2026-12-29', issueNo: 363, count: 287 }], issueNo: 364, archiveDate: '2026-12-30', ruleYear: 2026, generatedAt: '2026-12-30T12:00:00Z',
      skippedArticles: [{ articleId: 8, archiveDate: '2026-12-30', issueNo: 364, title: '方向不明', reason: '方向待核，未参与统计' }],
      scopes: {
        front_six: {
          archiveArticleCount: 287, participatingArticleCount: 2, directArticleCount: 1, excludedArticleCount: 1, skippedArticleCount: 1,
          entries: [{ number: 1, zodiac: '鼠', wave: '红波', directPositiveCount: 1, excludeConvertedCount: 1, totalCount: 2,
            directEvidence: [{ articleId: 7, archiveDate: '2026-12-30', issueNo: 364, sourceName: '来源甲', columnName: '栏目甲', title: '正选资料', gameplay: '号码', direction: '正选', pickText: '01' }],
            excludeEvidence: [{ articleId: 9, archiveDate: '2026-12-30', issueNo: 364, sourceName: '来源乙', columnName: '栏目乙', title: '排除资料', gameplay: '不中', direction: '排除', pickText: '排除01', excludedNumbers: [1], convertedNumbers: [2, 3], reason: '排除集合取补集' }] }],
        },
        seventh: { archiveArticleCount: 0, participatingArticleCount: 0, directArticleCount: 0, excludedArticleCount: 0, skippedArticleCount: 0, entries: [] },
        all_7: { archiveArticleCount: 0, participatingArticleCount: 0, directArticleCount: 0, excludedArticleCount: 0, skippedArticleCount: 0, entries: [] },
      },
    };
    data.currentFrequency = { status: 'ok', issueNo: 111, series: [], entries: [], groups: [], totals: [], rejected: [] };

    const html = articleOrganizerContent(data, 'csrf', 'frequency', '', new URLSearchParams('tab=frequency&frequencyScope=front_six'));
    expect(html).toContain('按日期 / 期号');
    expect(html).toContain('2026-12-30 · 第364期 · 287篇');
    expect(html).toContain('2026-12-29 · 第363期 · 287篇');
    expect(html).toContain('6个正码');
    expect(html).toContain('1个特码');
    expect(html).toContain('6个正码＋1个特码');
    expect(html).toContain('value="2026-12-30"');
    expect(html).toContain('value="364"');
    expect(html).toContain('立即统计');
    expect(html).toContain('重新统计本期');
    expect(html).toContain('action="/admin/article-organizer/number-frequency-v2"');
    expect(html).toContain('name="frequencyScope" value="front_six"');
    expect(html).toContain('name="idempotencyKey" value="2026-12-30:364:front_six"');
    expect(html).toContain('/admin/article-organizer/number-frequency-v2/export?archiveDate=2026-12-30&amp;issueNo=364&amp;frequencyScope=front_six');
    expect(html).toContain('导出排序 Excel');
    expect(html).not.toContain('立即统计</button><button type="button" disabled');
    expect(html).toContain('方向不明');
    expect(html).toContain('排除转换证据');
    expect(html).toContain('原始排除：01；补集：02、03');
    expect(html).toContain('全部板块合计参与 218篇');
    expect(html).toContain('/admin/articles/9');
    expect(html).toContain('鼠');
    expect(html).toContain('红波');
    expect(html).not.toContain('第111期');
    expect((html.match(/class="number-frequency-v2-ball/g) ?? []).length).toBe(49);
  });

  it('defaults to a populated scope and labels an explicitly selected empty scope without hiding other results', () => {
    const data = base();
    const scopeData = (count: number) => ({ archiveArticleCount: 285, participatingArticleCount: count, directArticleCount: count, excludedArticleCount: 0, skippedArticleCount: 0, entries: [] });
    data.numberFrequencyV2 = {
      status: 'ready', cacheState: 'ready', issueNo: 361, archiveDate: '2026-12-27', participatingArticleCount: 197,
      scopes: { front_six: scopeData(0), seventh: scopeData(163), all_7: scopeData(34) },
    };
    const defaultHtml = articleOrganizerContent(data, 'csrf', 'frequency', '', new URLSearchParams('tab=frequency&archiveDate=2026-12-27&issueNo=361'));
    expect(defaultHtml).toContain('name="frequencyScope" value="seventh"');
    expect(defaultHtml).toContain('1个特码（163篇）');
    expect(defaultHtml).toContain('6个正码（0篇）');
    expect(defaultHtml).toContain('6个正码＋1个特码（34篇）');
    expect(defaultHtml).toContain('当前板块参与统计 163 篇');
    const explicitHtml = articleOrganizerContent(data, 'csrf', 'frequency', '', new URLSearchParams('tab=frequency&archiveDate=2026-12-27&issueNo=361&frequencyScope=front_six'));
    expect(explicitHtml).toContain('name="frequencyScope" value="front_six"');
    expect(explicitHtml).toContain('本期其他板块已生成统计');
    expect(explicitHtml).toContain('当前板块参与统计 0 篇');
    expect(explicitHtml).toContain('全部板块合计参与 197篇');
  });
  it('shows an explicitly selected ungenerated period as pending and binds actions to its inputs', () => {
    const data = base();
    data.numberFrequencyV2 = {
      status: 'empty', periods: [
        { archiveDate: '2026-12-31', issueNo: 365, count: 280 },
        { archiveDate: '2026-12-30', issueNo: 364, count: 287 },
        { archiveDate: '2026-12-29', issueNo: 363, count: 287 },
      ], issueNo: 363, archiveDate: '2026-12-29', scopes: {}, skippedArticles: [],
    };
    const html = articleOrganizerContent(data, 'csrf', 'frequency', '', new URLSearchParams('tab=frequency&archiveDate=2026-12-29&issueNo=363'));
    expect(html).toContain('当前期尚未执行号码统计');
    expect(html).not.toContain('当前显示所选第365期');
    expect(html).toContain('id="number-frequency-archive-date"');
    expect(html).toContain('id="number-frequency-issue-no"');
    expect(html).toContain('data-number-frequency-action="run"');
    expect(html).toContain('data-number-frequency-action="rerun"');
    expect(html).toContain('number-frequency-archive-date');
    expect(html).toContain('number-frequency-issue-no');
    expect(html).toContain('value="2026-12-29"');
    expect(html).toContain('value="363"');
  });
  it('does not fall back to the legacy model when the v2 field is absent', () => {
    const data = base();
    data.numberFrequencyV2 = { status: 'unavailable', cacheState: 'read_error', cacheError: '统计缓存读取失败', scopes: {} };
    const html = articleOrganizerContent(data, 'csrf', 'frequency', '', new URLSearchParams('tab=frequency'));
    expect(html).not.toContain('当前显示所选其他期');
    expect(html).toContain('统计缓存读取失败');
    expect(html).toContain('未读取');
    expect(html).toContain('未生成统计期号');
    expect(html).toContain('请先选择统计日期和期号');
  });

  it('shows an explicit state for an unrun period and a valid completed zero', () => {
    const data = base();
    data.numberFrequencyV2 = { status: 'empty', cacheState: 'not_run', issueNo: 365, archiveDate: '2026-12-31', scopes: {} };
    const unrun = articleOrganizerContent(data, 'csrf', 'frequency', '', new URLSearchParams('tab=frequency'));
    expect(unrun).toContain('尚未统计');
    expect(unrun).not.toContain('id="number-frequency-export"');
    expect(unrun).toContain('导出排序 Excel');
    expect(unrun).toContain('不会把未统计显示为参与数0');

    data.numberFrequencyV2 = { status: 'ready', cacheState: 'completed_zero', issueNo: 365, archiveDate: '2026-12-31', scopes: {
      front_six: { archiveArticleCount: 0, participatingArticleCount: 0, directArticleCount: 0, excludedArticleCount: 0, skippedArticleCount: 0, entries: [] },
      seventh: { archiveArticleCount: 0, participatingArticleCount: 0, directArticleCount: 0, excludedArticleCount: 0, skippedArticleCount: 0, entries: [] },
      all_7: { archiveArticleCount: 0, participatingArticleCount: 0, directArticleCount: 0, excludedArticleCount: 0, skippedArticleCount: 0, entries: [] },
    } };
    const zero = articleOrganizerContent(data, 'csrf', 'frequency', '', new URLSearchParams('tab=frequency'));
    expect(zero).toContain('已统计，参与数为0');
    expect(zero).toContain('已完成统计，全部板块合计参与0篇');
  });

  it('requires reloading the selected issue before any statistics mutation and never retargets an old form', () => {
    const data=base();
    data.numberFrequencyV2={status:'empty',cacheState:'not_run',issueNo:363,archiveDate:'2026-12-29',scopes:{}};
    const html=articleOrganizerContent(data,'csrf','frequency','',new URLSearchParams('tab=frequency&archiveDate=2026-12-29&issueNo=363'));
    const scripts=[...html.matchAll(/<script>([\s\S]*?)<\/script>/gu)];
    const guard=scripts.find(x=>x[1].includes('number-frequency-period-dirty'))?.[1];
    expect(guard).toBeTruthy();
    const element=(value:string)=>({value,events:new Map<string,()=>void>(),addEventListener(name:string,handler:()=>void){ this.events.set(name,handler); }});
    const date=element('2026-12-29'),issue=element('363'),hint={hidden:true},button={disabled:false},exportLink={hidden:false,style:{display:''}};
    let submit:((e:{preventDefault:()=>void})=>void)|undefined;
    const form={querySelector:(name:string)=>name==='button'?button:null,addEventListener:(name:string,handler:typeof submit)=>{if(name==='submit')submit=handler;}};
    const nodes:Record<string,unknown>={'number-frequency-archive-date':date,'number-frequency-issue-no':issue,'number-frequency-period-dirty':hint,'number-frequency-export':exportLink};
    runInNewContext(guard!,{document:{getElementById:(name:string)=>nodes[name],querySelectorAll:()=>[form]}});
    expect(button.disabled).toBe(false);
    issue.value='364';issue.events.get('change')?.();expect(button.disabled).toBe(true);expect(hint.hidden).toBe(false);expect(exportLink.hidden).toBe(true);expect(exportLink.style.display).toBe('none');
    let prevented=false;submit?.({preventDefault(){prevented=true;}});expect(prevented).toBe(true);
    expect(html).toContain('name="issueNo" value="363"');
    issue.value='363';date.value='2026-12-30';date.events.get('input')?.();expect(button.disabled).toBe(true);
    date.value='2026-12-29';date.events.get('change')?.();expect(button.disabled).toBe(false);expect(hint.hidden).toBe(true);
    data.numberFrequencyV2={status:'unavailable',cacheState:'read_error',issueNo:364,archiveDate:'2026-12-30',scopes:{}};
    const error=articleOrganizerContent(data,'csrf','frequency','',new URLSearchParams('tab=frequency&archiveDate=2026-12-30&issueNo=364&numberFrequencyV2=blocked'));
    expect(error).not.toContain('method="post" action="/admin/article-organizer/number-frequency-v2"');
    expect(error).toContain('未执行统计');
  });

});
