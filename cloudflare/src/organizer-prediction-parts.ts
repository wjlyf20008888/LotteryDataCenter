export function extractTenPlusPredictionParts(text: string): { label: string; pickText: string } {
  const lines = text.split(/[\n；;]/u).map((item) => item.trim()).filter(Boolean);
  const line = lines
    .map((value, index) => ({ value, index }))
    .sort((left, right) => predictionLineScore(right.value, right.index) - predictionLineScore(left.value, left.index))[0]?.value ?? text.trim();
  const colon = Math.max(line.lastIndexOf(':'), line.lastIndexOf('：'));
  const label = (colon >= 0 ? line.slice(0, colon) : '').trim();
  const rawPick = (colon >= 0 ? line.slice(colon + 1) : line).trim();
  const bracket = rawPick.match(/[【\[]([^】\]]+)[】\]]/u);
  if (bracket?.[1]?.trim()) return { label, pickText: bracket[1].trim() };
  return { label, pickText: rawPick.replace(/\s+(?:开|開|准|準|不准|不準|命中)(?:\s|$).*/u, '').trim() };
}

export function predictionLineScore(value: string, index: number): number {
  let score = -index;
  if (/[开開]\s*(?:\?{1,2}|？{1,2}|准|準|命中|不准|不準)/u.test(value)) score += 10000;
  if (/[：:]\s*[【\[][^】\]]+[】\]]/u.test(value)) score += 2000;
  if (/[合数合數肖尾码碼波单双單雙大小头頭家禽野兽野獸五行杀殺禁绝絶不出不中]/u.test(value)) score += 500;
  return score;
}
