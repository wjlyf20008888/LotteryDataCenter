import { resumeDrawRecheckProgress } from './draw-recheck';

type ResumeResult = Awaited<ReturnType<typeof resumeDrawRecheckProgress>>;

/** Run one bounded page. The caller decides whether to request another page. */
export async function runDrawRecheckResumeBatch(
  db: Parameters<typeof resumeDrawRecheckProgress>[0],
): Promise<{ result: ResumeResult; advanced: boolean }> {
  const result = await resumeDrawRecheckProgress(db, { recordBudget: 25 });
  // A completed issue can advance the checkpoint even when it has no records.
  // Pending work alone does not indicate progress while a lease or retry waits.
  const advanced = (result.processedRecords ?? 0) > 0 || result.checkedIssues > 0;
  return { result, advanced };
}
