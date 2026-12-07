export const dispatchStates = [
  'pending', 'dispatching', 'accepted', 'queued', 'starting', 'running',
  'succeeded', 'partial', 'failed', 'timeout', 'disabled', 'cancelled',
] as const;

export type DispatchState = typeof dispatchStates[number];

export const dispatchStateLabels: Record<DispatchState, string> = {
  pending: '等待分发',
  dispatching: '正在分发',
  accepted: 'GitHub 已接收',
  queued: 'GitHub 排队中',
  starting: '正在启动',
  running: '正在采集',
  succeeded: '分发及采集成功',
  partial: '部分完成',
  failed: '分发失败',
  timeout: '分发超时',
  disabled: '分发未启用',
  cancelled: '已取消',
};

export function isTerminalDispatchState(value: string): boolean {
  return value === 'succeeded' || value === 'partial' || value === 'failed' || value === 'timeout' || value === 'disabled' || value === 'cancelled';
}

export function durationMs(start: string | null | undefined, end: string | null | undefined, now = Date.now()): number | null {
  if (!start) return null;
  const from = Date.parse(start);
  const to = end ? Date.parse(end) : now;
  if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) return null;
  return to - from;
}
