import { describe, expect, it } from 'vitest';
import { buildNumberFrequencyXlsx, rankedNumberFrequency, FREQUENCY_SCOPES } from '../src/number-frequency-excel';
import type { NumberFrequencyV2Data } from '../src/admin-view';
import { lotteryManagerBaselineAttributes } from '../src/article-organizer-rule-library';

function fixture(): NumberFrequencyV2Data {
  const scopes = Object.fromEntries(FREQUENCY_SCOPES.map(scope => [scope, {
    archiveArticleCount: 285, participatingArticleCount: scope === 'seventh' ? 163 : 0,
    directArticleCount: 1, excludedArticleCount: 1, skippedArticleCount: 0,
    entries: Array.from({ length: 49 }, (_, i) => ({
      number: i+1, zodiac: i === 1 ? '=untrusted' : undefined, directPositiveCount: scope === 'seventh' && [1, 2].includes(i) ? 5 : 0,
      excludeConvertedCount: scope === 'seventh' && i === 48 ? 8 : 0, totalCount: 0,
    })),
  }]));
  return { status: 'ready', cacheState: 'ready', issueNo: 361, archiveDate: '2026-12-27', generatedAt: '2027-01-01T23:43:56.584Z', ruleYear: 2026, scopes };
}

function unzipStored(bytes: Uint8Array) {
  const files = new Map<string, string>(), decoder = new TextDecoder(), view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let i = 0;
  while (view.getUint32(i, true) === 0x04034b50) {
    const size = view.getUint32(i+18, true), nameLength = view.getUint16(i+26, true), extraLength = view.getUint16(i+28, true);
    expect(view.getUint16(i+8,true)).toBe(0);
    const name = decoder.decode(bytes.slice(i+30, i+30+nameLength));
    const start = i+30+nameLength+extraLength;
    files.set(name, decoder.decode(bytes.slice(start,start+size)));
    i = start+size;
  }
  expect(view.getUint32(i,true)).toBe(0x02014b50);
  expect(view.getUint32(bytes.length-22,true)).toBe(0x06054b50);
  expect(view.getUint16(bytes.length-12,true)).toBe(files.size);
  return files;
}

describe('ranked Excel export', () => {
  it('ranks totals descending, breaks ties by number, and leaves zeros unranked', () => {
    const rows = rankedNumberFrequency(fixture().scopes.seventh, lotteryManagerBaselineAttributes(2026));
    expect(rows).toHaveLength(49);
    expect(rows.slice(0,4).map(r=>[r.number,r.rank,r.total])).toEqual([[49,1,8],[2,2,5],[3,2,5],[1,null,0]]);
  });
  it('writes a native three-sheet xlsx in selected-scope-first order with 49 ranked rows and formula-safe cells', () => {
    const bytes = buildNumberFrequencyXlsx(fixture(), lotteryManagerBaselineAttributes(2026), 'seventh');
    const files = unzipStored(bytes);
    expect(files.size).toBe(8);
    expect(files.get('xl/workbook.xml')).toContain('name="1个特码" sheetId="1"');
    const sheet = files.get('xl/worksheets/sheet1.xml')!;
    expect(sheet).toContain('<autoFilter ref="A3:G52"/>');
    expect(sheet).toContain('2026-12-27');
    expect(sheet).toContain('361');
    expect(sheet).toContain('<c r="B4" t="inlineStr"><is><t xml:space="preserve">49</t>');
    expect(sheet).toContain('<c r="B5" t="inlineStr"><is><t xml:space="preserve">02</t>');
    expect(sheet).toContain('<c r="A6"><v>2</v></c>');
    expect(sheet).toContain('=untrusted');
    expect(sheet).not.toContain('<f>');
    expect((sheet.match(/<row r=/g) ?? []).length).toBe(52);
    expect((files.get('xl/worksheets/sheet2.xml')!.match(/<row r=/g) ?? []).length).toBe(52);
    expect((files.get('xl/worksheets/sheet3.xml')!.match(/<row r=/g) ?? []).length).toBe(52);
    expect(()=>buildNumberFrequencyXlsx({ ...fixture(), cacheState: 'not_run' }, [], 'seventh')).toThrow('frequency_cache_not_ready');
    expect(()=>buildNumberFrequencyXlsx({ ...fixture(), scopes: {} }, [], 'seventh')).toThrow('frequency_cache_incomplete');
  });
});
