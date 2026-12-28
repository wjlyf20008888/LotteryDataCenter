import { Script } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { adminScript, drawRecheckPanel } from '../src/admin-view';

describe('draw recheck page', () => {
  it('loads the shared script for the retry controls', async () => {
    const html = drawRecheckPanel('csrf-fixture', new URLSearchParams(), [{ issueYear: 2026, issueNumber: 361 }]);
    expect(html).toContain('id="draw-multiline-retry"');
    expect(html.match(/<script src="\/admin\/app\.js" defer><\/script>/g)).toHaveLength(1);
    const script = await adminScript().text();
    expect(() => new Script(script)).not.toThrow();
    expect(script).toContain("retry?.addEventListener('click'");
  });
});
