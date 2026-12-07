const datePattern = /(20\d{2})\s*[年\/-]\s*(\d{1,2})\s*[月\/-]\s*(\d{1,2})\s*(?:日)?(?:[T\s]+(\d{1,2})\s*[:：]\s*(\d{2})(?:\s*[:：]\s*(\d{2}))?)?/;

export function parsePublishedAt(value: string | undefined): string | undefined {
  if (!value?.trim()) return undefined;
  const normalized = value.replace(/\s+/g, ' ').trim();
  if (/^20\d{2}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:?\d{2})$/.test(normalized)) {
    const explicit = new Date(normalized);
    return Number.isFinite(explicit.getTime()) ? explicit.toISOString() : undefined;
  }
  const match = normalized.match(datePattern);
  if (!match) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = match[4] === undefined ? 0 : Number(match[4]);
  const minute = match[5] === undefined ? 0 : Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return undefined;
  const localCalendar = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (localCalendar.getUTCFullYear() !== year || localCalendar.getUTCMonth() !== month - 1 || localCalendar.getUTCDate() !== day
    || localCalendar.getUTCHours() !== hour || localCalendar.getUTCMinutes() !== minute || localCalendar.getUTCSeconds() !== second) return undefined;
  return new Date(localCalendar.getTime() - 8 * 60 * 60 * 1000).toISOString();
}
