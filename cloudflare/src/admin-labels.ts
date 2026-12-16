export const commentCategoryLabels: Record<string, string> = {
  'current-lottery': '当期有效资料',
  historical: '历史期资料',
  conversation: '普通闲聊',
  advertisement: '广告推广',
  unknown: '待识别',
};

export const commentFilterStateLabels: Record<string, string> = {
  accepted: '已接受',
  pending: '待处理',
  blocked: '已屏蔽',
};

export const collectionTaskStatusLabels: Record<string, string> = {
  queued: '等待执行',
  dispatching: '正在分发',
  dispatched: '已分发，等待执行',
  claimed: '已领取',
  running: '采集中',
  partial: '部分完成',
  retry_wait: '等待重试',
  paused: '已暂停',
  succeeded: '采集成功',
  no_update: '扫描完成，无新增',
  result_committed: '结果已入库',
  failed: '采集失败',
  timeout: '执行超时',
  disabled: '已停用',
  cancelled: '已取消',
};

export const sourceLicenseLabels: Record<string, string> = {
  approved: '已批准',
  pending_review: '待审核',
  rejected: '已拒绝',
  suspended: '已暂停',
  expired: '已过期',
};

export function adminLabel(labels: Record<string, string>, value: unknown, fallback = '未识别'): string {
  const key = String(value ?? '');
  return labels[key] ?? (key || fallback);
}
