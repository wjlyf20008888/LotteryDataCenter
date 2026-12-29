import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runDrawRecheckResumeBatch } from '../src/draw-recheck-resume';
import type { resumeDrawRecheckProgress } from '../src/draw-recheck';

const resume = vi.hoisted(() => vi.fn());
vi.mock('../src/draw-recheck', () => ({ resumeDrawRecheckProgress: resume }));

type Database = Parameters<typeof resumeDrawRecheckProgress>[0];
type ResumeResult = Awaited<ReturnType<typeof resumeDrawRecheckProgress>>;
const db = {} as Database;
const progress = (values: Partial<ResumeResult> = {}) => ({
  processedRecords: 0, checkedIssues: 0, skippedIssues: 0, remainingIssues: 0,
  failedIssues: 0, failedRecords: 0, globalPending: false, globalFailed: false,
  pendingRecords: false, nextCursor: null, ...values,
}) as ResumeResult;

beforeEach(() => resume.mockReset());

describe('draw recheck resume batch', () => {
  it('runs exactly one batch with a budget of 25 and returns its progress', async () => {
    const result = progress({ processedRecords: 25, remainingIssues: 3, globalPending: true, pendingRecords: true });
    resume.mockResolvedValueOnce(result);
    expect(await runDrawRecheckResumeBatch(db)).toEqual({ result, advanced: true });
    expect(resume).toHaveBeenCalledExactlyOnceWith(db, { recordBudget: 25 });
  });

  it('recognizes a completed checkpoint even when the issue had no records', async () => {
    const result = progress({ checkedIssues: 1 });
    resume.mockResolvedValueOnce(result);
    expect(await runDrawRecheckResumeBatch(db)).toEqual({ result, advanced: true });
  });

  it.each([
    { globalPending: true, pendingRecords: true, remainingIssues: 2, skippedIssues: 1 },
    { globalFailed: true, failedIssues: 1, failedRecords: 3 },
    {},
  ])('does not retry or claim progress when no work advanced', async (values) => {
    const result = progress(values);
    resume.mockResolvedValueOnce(result);
    expect(await runDrawRecheckResumeBatch(db)).toEqual({ result, advanced: false });
    expect(resume).toHaveBeenCalledTimes(1);
  });

  it('propagates a failure without retrying', async () => {
    const error = new Error('resume failed');
    resume.mockRejectedValueOnce(error);
    await expect(runDrawRecheckResumeBatch(db)).rejects.toBe(error);
    expect(resume).toHaveBeenCalledTimes(1);
  });
});
