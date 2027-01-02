import { describe, expect, it } from 'vitest';
import { intersectionNumberRanking } from '../src/number-frequency-intersection';
import { articleOrganizerContent, type NumberFrequencyV2Data, type NumberFrequencyV2ScopeData, type OrganizerDataWithNumberFrequencyV2 } from '../src/admin-view';

const a = [36,48,46,14,18,38,28,20,24,44,11,12,29,15,30,31,37,41,19,17,34,39,2,3,32,4,1,47,8,16,27,35,9,21,33,49,5,13,40];
const b = [16,24,28,30,45,6,18,32,33,36,48,21,2,20,22,44,7,8,17,19,27,29,37,39,47,49,5,10,14,15,25,34,35,3,13,23,26,38,43];
const expected = [38,36,24,48,14,5,21,3,32,44,47,8,29,37,17,19,39,2,27,34,15,20,30,49,35,33,18,16,28,13];
function scope(middle: number[]): NumberFrequencyV2ScopeData {
  const missing = Array.from({length:49}, (_,i)=>i+1).filter(n=>!middle.includes(n));
  const all = [...missing.slice(0,5), ...middle, ...missing.slice(5)];
  return { archiveArticleCount: 294, participatingArticleCount: 180, directArticleCount: 180, excludedArticleCount: 0, skippedArticleCount: 0,
    entries: all.map((number, i)=>({number,directPositiveCount:49-i,excludeConvertedCount:0,totalCount:49-i})) };
}
function fixture(): NumberFrequencyV2Data {
  return { status:'ready', cacheState:'ready', archiveDate:'2026-12-31', issueNo:365, scopes:{seventh:scope(a),all_7:scope(b)}, periods:[{archiveDate:'2027-01-02',issueNo:2,count:294}] };
}
function page(data: NumberFrequencyV2Data, query = 'tab=frequency&archiveDate=2026-12-31&issueNo=365&frequencyView=intersection') {
  const base = { numberFrequencyV2:data,currentIssue:2,lastRun:null,series:[],records:[],frequency:[],rules:[],currentPredictions:[],automaticEnabled:false,
    scopeStats:{rawMaterials:0,validTextMaterials:0,excludedImageMaterials:0,excludedCommentMaterials:0,recognizedGameplayCount:0,seriesCount:0,readySeriesCount:0,insufficientSeriesCount:0,pendingRecognitionSeriesCount:0} } satisfies OrganizerDataWithNumberFrequencyV2;
  return articleOrganizerContent(base,'csrf','frequency','',new URLSearchParams(query));
}
describe('frequency intersection center order', () => {
  it('reproduces the two user-supplied 39-number lists and exact agreed 30-number result', () => {
    const data=fixture(), before=JSON.stringify(data);
    const result=intersectionNumberRanking(data,[])!;
    expect(result.map(row=>row.number)).toEqual(expected);
    expect(result).toHaveLength(30);
    expect(new Set(result.map(row=>row.number)).size).toBe(30);
    expect(result[14]).toMatchObject({number:17,seventhPosition:25,allSevenPosition:24,distance:1});
    expect(result[15]).toMatchObject({number:19,seventhPosition:24,allSevenPosition:25,distance:1});
    expect(result.every(row=>row.seventhPosition>=6&&row.seventhPosition<=44&&row.allSevenPosition>=6&&row.allSevenPosition<=44)).toBe(true);
    expect(JSON.stringify(data)).toBe(before);
  });
  it('places an odd-sized intersection without holes, and uses actual positions instead of tied rank labels', () => {
    const data=fixture();
    for (const key of ['seventh','all_7'] as const) data.scopes[key]!.entries=Array.from({length:49},(_,i)=>({number:49-i,directPositiveCount:2,excludeConvertedCount:0,totalCount:2}));
    const rows=intersectionNumberRanking(data,[])!;
    expect(rows).toHaveLength(39);
    expect(rows[19]).toMatchObject({number:25,seventhPosition:25,allSevenPosition:25,distance:0});
    expect(rows.map(row=>row.number).sort((x,y)=>x-y)).toEqual(Array.from({length:39},(_,i)=>i+6));
    expect(rows.every(Boolean)).toBe(true);
  });
  it('does not fabricate rankings from an unrun, incomplete, empty or invalid scope', () => {
    expect(intersectionNumberRanking(undefined,[])).toBeNull();
    for(const cacheState of ['not_run','completed_zero','read_error'] as const) expect(intersectionNumberRanking({...fixture(),cacheState},[])).toBeNull();
    const missing=fixture();delete missing.scopes.all_7;expect(intersectionNumberRanking(missing,[])).toBeNull();
    const empty=fixture();empty.scopes.all_7!.participatingArticleCount=0;expect(intersectionNumberRanking(empty,[])).toBeNull();
    const short=fixture();short.scopes.all_7!.entries.pop();expect(intersectionNumberRanking(short,[])).toBeNull();
    const duplicate=fixture();duplicate.scopes.all_7!.entries[0].number=duplicate.scopes.all_7!.entries[1].number;expect(intersectionNumberRanking(duplicate,[])).toBeNull();
  });
  it('renders the new fourth button, selected date/issue, copyable order, and preserves normal scope links', () => {
    const data=fixture();
    const html=page(data);
    expect(html).toContain('交集综合排序 · 第365期');
    expect(html).toContain('交集：30个号码');
    expect(html).toContain('name="frequencyView" value="intersection"');
    expect(html).toContain('archiveDate=2027-01-02&amp;issueNo=2&amp;frequencyView=intersection');
    expect(html).toContain('frequencyScope=seventh"');
    expect(html).not.toContain('01–49号码排行榜');
    expect(html).toContain('>'+expected.map(n=>String(n).padStart(2,'0')).join('\n')+'</textarea>');
    const ordinary=page(data,'tab=frequency&archiveDate=2026-12-31&issueNo=365&frequencyScope=seventh');
    expect(ordinary).toContain('01–49号码排行榜');
    expect(ordinary).toContain('frequencyView=intersection&amp;archiveDate=2026-12-31&amp;issueNo=365');
    expect(ordinary).not.toContain('id="number-frequency-intersection-numbers"');
  });
  it('does not display a previous period result for an explicitly different date or issue', () => {
    expect(page(fixture(),'tab=frequency&archiveDate=2027-01-02&issueNo=2&frequencyView=intersection')).not.toContain('id="number-frequency-intersection-numbers"');
    expect(page({...fixture(),cacheState:'not_run',scopes:{}})).toContain('两组本期有效统计缓存未齐备');
  });
});
