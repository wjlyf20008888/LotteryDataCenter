import { describe, expect, it, vi } from 'vitest';
import { adminScript } from '../src/admin-view';

async function runner(pages: unknown[]) {
  const script = await adminScript().text();
  const section = script.slice(script.indexOf('  const impactForm ='), script.indexOf('  const labels ='));
  const handlers: Record<string, (event: any) => unknown> = {};
  const form = { action: '/admin/article-organizer/rule-impact/run',
    addEventListener: (name: string, fn: (event: any) => unknown) => { handlers[name] = fn; } };
  const start = { disabled: false }, stop = { disabled: true, addEventListener: () => {} }, output = { textContent: '' };
  const elements: Record<string, unknown> = { 'organizer-impact-form': form, 'organizer-impact-start': start,
    'organizer-impact-stop': stop, 'organizer-impact-status': output };
  const fetch = vi.fn(async () => ({ ok: true, json: async () => pages.shift() }));
  new Function('document', 'window', 'fetch', 'URLSearchParams', 'FormData', section)(
    { getElementById: (id: string) => elements[id] }, { setTimeout: (fn: () => void) => fn() }, fetch,
    URLSearchParams, class { *[Symbol.iterator]() { yield ['csrf', 'test']; } });
  return { fetch, output, start: () => handlers.submit({ submitter: start, preventDefault() {} }) };
}

const page = (overrides: Record<string, unknown> = {}) => ({ completed: true, pending: true,
  processedSeries: 1, rowsRead: 100, rowsWritten: 10, ...overrides });

describe('rule impact continuation', () => {
  it('starts only on request and stops when complete', async () => {
    const r = await runner([page(), page({ pending: false })]);
    expect(r.fetch).not.toHaveBeenCalled();
    await r.start();
    expect(r.fetch).toHaveBeenCalledTimes(2);
    expect(r.output.textContent).toContain('读取 200 行、写入 20 行');
    expect(r.output.textContent).toContain('已完成');
  });
  it('pauses on failure, missing usage or budget exhaustion', async () => {
    for (const result of [page({ completed: false }), page({ rowsRead: null }), page({ rowsRead: 100000 })]) {
      const r = await runner([result]);
      await r.start();
      expect(r.fetch).toHaveBeenCalledTimes(1);
      expect(r.output.textContent).toMatch(/停止|暂停/);
    }
  });
});
