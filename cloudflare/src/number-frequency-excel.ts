import type { NumberFrequencyV2Data, NumberFrequencyV2Scope, NumberFrequencyV2ScopeData } from './admin-view';
import type { NumberAttributeRow } from './article-organizer-rule-library';

export const FREQUENCY_SCOPES = ['front_six', 'seventh', 'all_7'] as const;
const sheetNames: Record<NumberFrequencyV2Scope, string> = { front_six: '6个正码', seventh: '1个特码', all_7: '6个正码＋1个特码' };
const encoder = new TextEncoder();

export function frequencySafeCount(value: unknown): number {
  const count = Number(value);
  return Number.isSafeInteger(count) && count >= 0 ? count : 0;
}

/** Same ranked rows for the HTML and the workbook; zero counts have no rank. */
export function rankedNumberFrequency(scopeData: NumberFrequencyV2ScopeData | undefined, attributes: readonly NumberAttributeRow[]) {
  const byNumber = new Map((scopeData?.entries ?? []).map(entry => [Number(entry.number), entry]));
  const attributesByNumber = new Map(attributes.map(row => [Number(row.number), row]));
  const rows = Array.from({ length: 49 }, (_, index) => {
    const number = index + 1;
    const entry = byNumber.get(number);
    const attribute = attributesByNumber.get(number);
    const direct = frequencySafeCount(entry?.directPositiveCount);
    const excluded = frequencySafeCount(entry?.excludeConvertedCount);
    return { number, zodiac: entry?.zodiac ?? (attribute?.statuses['生肖'] === 'verified' ? attribute.values['生肖'] : '待核验'),
      wave: entry?.wave ?? (attribute?.statuses['波色'] === 'verified' ? attribute.values['波色'] : '待核验'),
      direct, excluded, total: direct + excluded, directEvidence: entry?.directEvidence ?? [], excludeEvidence: entry?.excludeEvidence ?? [] };
  }).sort((a, b) => b.total - a.total || a.number - b.number);
  let previous: number | undefined, rank = 0;
  return rows.map((row, index) => {
    if (row.total !== previous) rank = index + 1;
    previous = row.total;
    return { ...row, rank: row.total > 0 ? rank : null };
  });
}

const xmlHeader = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const ns = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const relNs = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const packageRelNs = 'http://schemas.openxmlformats.org/package/2006/relationships';
const xml = (value: unknown) => String(value ?? '').replace(/[&<>"']/gu, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[char] ?? char));

function sheetRow(index: number, values: readonly (string | number)[], style = 0) {
  return '<row r="' + index + '">' + values.map((value, col) => {
    const ref = String.fromCharCode(65 + col) + index;
    const st = style ? ' s="' + style + '"' : '';
    // Explicit inline strings cannot be interpreted as Excel formulas.
    return typeof value === 'number'
      ? '<c r="' + ref + '"' + st + '><v>' + value + '</v></c>'
      : '<c r="' + ref + '"' + st + ' t="inlineStr"><is><t xml:space="preserve">' + xml(value) + '</t></is></c>';
  }).join('') + '</row>';
}

function sheetXml(data: NumberFrequencyV2Data, scope: NumberFrequencyV2Scope, attributes: readonly NumberAttributeRow[]) {
  const scopeData = data.scopes[scope];
  const rows = rankedNumberFrequency(scopeData, attributes);
  const top = sheetRow(1, ['归档日期', data.archiveDate ?? '', '期号', String(data.issueNo ?? '').padStart(3, '0'), '规则年度', data.ruleYear ?? '待核验', ''])
    + sheetRow(2, ['生成时间', data.generatedAt ?? '', '参与篇数', frequencySafeCount(scopeData?.participatingArticleCount), '归档篇数', frequencySafeCount(scopeData?.archiveArticleCount), ''])
    + sheetRow(3, ['排名', '号码', '生肖', '波色', '直接正选次数', '排除转换次数', '总次数'], 1);
  const body = rows.map((row, index) => sheetRow(index + 4, [row.rank ?? '—', String(row.number).padStart(2, '0'), row.zodiac, row.wave, row.direct, row.excluded, row.total])).join('');
  return xmlHeader + '<worksheet xmlns="' + ns + '"><dimension ref="A1:G52"/><sheetViews><sheetView workbookViewId="0"><pane ySplit="3" topLeftCell="A4" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>'
    + '<cols><col min="1" max="1" width="13" customWidth="1"/><col min="2" max="2" width="26" customWidth="1"/><col min="3" max="4" width="13" customWidth="1"/><col min="5" max="7" width="17" customWidth="1"/></cols>'
    + '<sheetData>' + top + body + '</sheetData><autoFilter ref="A3:G52"/></worksheet>';
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function binary(size: number, fill: (view: DataView) => void): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(size); fill(new DataView(bytes.buffer)); return bytes;
}

/** Tiny ZIP store encoder: fixed internal paths, no compression or dependencies. */
function zipStore(files: readonly [string, string][]): Uint8Array<ArrayBuffer> {
  const local: Uint8Array[] = [], central: Uint8Array[] = [];
  let offset = 0, centralSize = 0;
  for (const [name, content] of files) {
    const fileName = encoder.encode(name), bytes = encoder.encode(content), crc = crc32(bytes);
    const header = binary(30, v => { v.setUint32(0, 0x04034b50, true); v.setUint16(4, 20, true); v.setUint16(12, 33, true); v.setUint32(14, crc, true); v.setUint32(18, bytes.length, true); v.setUint32(22, bytes.length, true); v.setUint16(26, fileName.length, true); });
    local.push(header, fileName, bytes);
    const record = binary(46, v => { v.setUint32(0, 0x02014b50, true); v.setUint16(4, 20, true); v.setUint16(6, 20, true); v.setUint16(14, 33, true); v.setUint32(16, crc, true); v.setUint32(20, bytes.length, true); v.setUint32(24, bytes.length, true); v.setUint16(28, fileName.length, true); v.setUint32(42, offset, true); });
    central.push(record, fileName);
    centralSize += record.length + fileName.length;
    offset += header.length + fileName.length + bytes.length;
  }
  const end = binary(22, v => { v.setUint32(0, 0x06054b50, true); v.setUint16(8, files.length, true); v.setUint16(10, files.length, true); v.setUint32(12, centralSize, true); v.setUint32(16, offset, true); });
  const result = new Uint8Array(offset + centralSize + end.length);
  let index = 0;
  for (const part of [...local, ...central, end]) { result.set(part, index); index += part.length; }
  return result;
}

export function buildNumberFrequencyXlsx(data: NumberFrequencyV2Data, attributes: readonly NumberAttributeRow[], selectedScope: NumberFrequencyV2Scope): Uint8Array<ArrayBuffer> {
  if (data.cacheState !== 'ready' && data.cacheState !== 'completed_zero') throw new Error('frequency_cache_not_ready');
  if (!data.archiveDate || !data.issueNo || FREQUENCY_SCOPES.some(scope => !data.scopes[scope] || data.scopes[scope]!.entries.length !== 49 || new Set(data.scopes[scope]!.entries.map(row => row.number)).size !== 49 || data.scopes[scope]!.entries.some(row => !Number.isInteger(row.number) || row.number < 1 || row.number > 49))) throw new Error('frequency_cache_incomplete');
  const sheets = [selectedScope, ...FREQUENCY_SCOPES.filter(scope => scope !== selectedScope)];
  const types = xmlHeader + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' + sheets.map((_, i) => '<Override PartName="/xl/worksheets/sheet' + (i + 1) + '.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>').join('') + '</Types>';
  const rootRels = xmlHeader + '<Relationships xmlns="' + packageRelNs + '"><Relationship Id="rId1" Type="' + relNs + '/officeDocument" Target="xl/workbook.xml"/></Relationships>';
  const workbook = xmlHeader + '<workbook xmlns="' + ns + '" xmlns:r="' + relNs + '"><sheets>' + sheets.map((scope, i) => '<sheet name="' + xml(sheetNames[scope]) + '" sheetId="' + (i + 1) + '" r:id="rId' + (i + 1) + '"/>').join('') + '</sheets></workbook>';
  const rels = xmlHeader + '<Relationships xmlns="' + packageRelNs + '">' + sheets.map((_, i) => '<Relationship Id="rId' + (i + 1) + '" Type="' + relNs + '/worksheet" Target="worksheets/sheet' + (i + 1) + '.xml"/>').join('') + '<Relationship Id="rId4" Type="' + relNs + '/styles" Target="styles.xml"/></Relationships>';
  const styles = xmlHeader + '<styleSheet xmlns="' + ns + '"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF12675E"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>';
  return zipStore([['[Content_Types].xml', types], ['_rels/.rels', rootRels], ['xl/workbook.xml', workbook], ['xl/_rels/workbook.xml.rels', rels], ['xl/styles.xml', styles], ...sheets.map((scope, i): [string, string] => ['xl/worksheets/sheet' + (i + 1) + '.xml', sheetXml(data, scope, attributes)])]);
}
