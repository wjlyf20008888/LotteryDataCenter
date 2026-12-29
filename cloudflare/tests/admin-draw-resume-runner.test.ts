import { describe, expect, it, vi } from 'vitest';
import { adminScript } from '../src/admin-view';

async function runResume(responses: unknown[]) {
  const script = await adminScript().text();
  const section = script.slice(script.indexOf('  const drawPanel ='), script.indexOf('  const closurePanel ='));
  const elements = new Map<string, any>();
  for (const id of ['draw-recheck-panel', 'draw-recheck-issue', 'draw-recheck-start', 'draw-recheck-reset',
    'draw-recheck-stop', 'draw-recheck-progress', 'draw-resume-pending', 'draw-resume-status']) {
    const handlers: Record<string, () => unknown> = {};
    elements.set(id, { value: '', textContent: '', disabled: false, options: [], getAttribute: () => 'csrf',
      addEventListener: (name: string, fn: () => unknown) => { handlers[name] = fn; }, handlers });
  }
  const fetch = vi.fn(async () => ({ ok: true, json: async () => responses.shift() }));
  new Function('document', 'location', 'sessionStorage', 'fetch', section)(
    { getElementById: (id: string) => elements.get(id) }, { search: '' }, { getItem: () => null }, fetch);
  await elements.get('draw-resume-pending').handlers.click();
  return { fetch, status: elements.get('draw-resume-status').textContent };
}
const page = (overrides: Record<string, unknown> = {}) => ({ advanced: true, pending: true, failed: false,
  processedRecords: 25, checkedIssues: 0, usage: { rowsRead: 100, rowsWritten: 10 }, ...overrides });
describe('bounded draw resume control', () => {
  it('continues only while progress is made and reports actual usage', async () => {
    const result = await runResume([page(), page({ pending: false })]);
    expect(result.fetch).toHaveBeenCalledTimes(2);
    expect(result.status).toContain('D1 读取 200 行、写入 20 行');
    expect(result.status).toContain('处理结束');
  });
  it('stops on backoff, failures and the usage budget', async () => {
    for (const response of [page({ advanced: false }), page({ failed: true }),
      page({ usage: { rowsRead: 250000, rowsWritten: 0 } })]) {
      const result = await runResume([response]);
      expect(result.fetch).toHaveBeenCalledTimes(1);
      expect(result.status).toMatch(/暂停|预算/);
    }
  });
});
