import { describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/domain';
import { dispatchCommentRunner, getCommentRunnerStatus, parseCommentRunnerTarget } from '../src/comment-runner-dispatch';

describe('comment runner admin dispatch safety', () => {
  it('accepts only positive, safe source and column IDs', () => {
    expect(parseCommentRunnerTarget('3:22')).toEqual({ sourceId: 3, columnId: 22 });
    for (const value of ['0:22', '3:0', '03:22', '3:22;echo', '9007199254740992:1', null]) {
      expect(() => parseCommentRunnerTarget(value)).toThrow('invalid_comment_target');
    }
  });
  it('never contacts GitHub outside Preview or for an unavailable column', async () => {
    const fetchImpl = vi.fn();
    const first = vi.fn().mockResolvedValue(null);
    const bind = vi.fn(() => ({ first }));
    const db = { prepare: vi.fn(() => ({ bind })) };
    await expect(dispatchCommentRunner({ WORKER_ENVIRONMENT: 'production', DB: db } as unknown as Env, 3, 22, fetchImpl)).rejects.toThrow('comment_runner_preview_only');
    await expect(dispatchCommentRunner({ WORKER_ENVIRONMENT: 'preview', DB: db } as unknown as Env, 3, 22, fetchImpl)).rejects.toThrow('comment_target_unavailable');
    expect(bind).toHaveBeenCalledWith(3, 22);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it('rejects invalid status lookup IDs before contacting GitHub', async () => {
    const fetchImpl = vi.fn();
    await expect(getCommentRunnerStatus({ WORKER_ENVIRONMENT: 'preview' } as Env, '../runs', fetchImpl)).rejects.toThrow('invalid_comment_request');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
