import { describe, expect, it, vi } from 'vitest';
import { adminScript } from '../src/admin-view';

async function runner(selection: string, responses: Array<Record<string, unknown>>) {
  const script = await adminScript().text();
  const section = script.slice(script.indexOf('  const drawPanel ='), script.indexOf('  const closurePanel ='));
  const elements = new Map<string, any>();
  for (const id of ['draw-recheck-panel','draw-recheck-issue','draw-recheck-start','draw-recheck-reset','draw-recheck-stop','draw-recheck-progress']) {
    const handlers: Record<string, () => unknown> = {};
    elements.set(id, { value: '', textContent: '', disabled: false, options: [{ value: 'all' }, { value: '2026:362' }, { value: '2026:361' }],
      getAttribute: () => 'csrf', addEventListener: (name: string, fn: () => unknown) => { handlers[name] = fn; }, handlers });
  }
  elements.get('draw-recheck-issue').value = selection;
  const storage = new Map<string, string>();
  const sessionStorage = { getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) };
  const fetch = vi.fn(async () => ({ ok: true, json: async () => responses.shift() }));
  new Function('document','location','sessionStorage','fetch',section)({ getElementById: (id: string) => elements.get(id) },
    { search: '' }, sessionStorage, fetch);
  return { elements, storage, fetch, click: () => elements.get('draw-recheck-start').handlers.click() };
}

const page = (continuation: unknown, hasMore: boolean) => ({ continuation, hasMore, retry: false,
  summary: { updated: 0, supplementalUpdated: 1, matchedRecords: 2 }, usage: { rowsRead: 5, rowsWritten: 2 } });

describe('admin draw recheck continuation', () => {
  it('continues across issues only when all is selected', async () => {
    const r = await runner('all', [page({ issueYear: 2026, issueNo: 362, afterRecordId: 20 }, true),
      page({ issueYear: 2026, issueNo: 361, afterRecordId: 0 }, false), page(null, false)]);
    await r.click();
    expect(r.fetch).toHaveBeenCalledTimes(3);
    expect(r.storage.size).toBe(0);
    expect(r.elements.get('draw-recheck-progress').textContent).toContain('D1 读取 15 行');
    const calls = r.fetch.mock.calls as unknown as Array<[string, { body: string }]>;
    expect(JSON.parse(calls[2][1].body)).toEqual({ issueYear: 2026, issueNo: 361, afterRecordId: 0 });
    const single = await runner('2026:362', [page({ issueYear: 2026, issueNo: 361, afterRecordId: 0 }, false)]);
    await single.click();
    expect(single.fetch).toHaveBeenCalledTimes(1);
  });

  it('retains the last successful cursor on failure', async () => {
    const r = await runner('all', [page({ issueYear: 2026, issueNo: 362, afterRecordId: 20 }, true), undefined as unknown as Record<string, unknown>]);
    await r.click();
    expect(JSON.parse(r.storage.get('draw-recheck:all')!)).toEqual({ issueYear: 2026, issueNo: 362, afterRecordId: 20 });
    expect(r.elements.get('draw-recheck-progress').textContent).toContain('核对暂停');
  });
});
