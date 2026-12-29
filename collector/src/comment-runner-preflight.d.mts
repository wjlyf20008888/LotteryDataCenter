export interface CommentRunnerConfig {
  token: string;
  trigger: 'scheduled' | 'manual';
  slotKey: string;
  sourceId?: number;
  columnId?: number;
  workerId: string;
}
export interface CommentTarget { sourceId: number; columnId: number }
export const COMMENT_RUNNER_ORIGIN: string;
export function readCommentRunnerConfig(env?: NodeJS.ProcessEnv): CommentRunnerConfig;
export function commentInvocationId(slotKey: string, sourceId?: number, columnId?: number): string;
export function commentControlRequest(config: CommentRunnerConfig, endpoint: 'claim' | 'commit' | 'fail',
  body: Record<string, unknown>, fetchImpl?: typeof fetch): Promise<Record<string, unknown>>;
export function commentPreflight(config: CommentRunnerConfig, fetchImpl?: typeof fetch):
  Promise<{ enabled: boolean; hasWork: boolean; targets: CommentTarget[] }>;
