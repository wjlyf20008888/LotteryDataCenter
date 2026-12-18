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

export const collectionProgressLabels: Record<string, string> = {
  queued: '等待执行',
  running: '采集中',
  partial: '部分完成，等待续采',
  result_committed: '结果已入库',
  retry_wait: '等待重试',
  lease_expired_retry: '租约失效，等待恢复',
  failed: '采集执行失败',
  cancelled: '已取消',
  manual_retry: '手动重试排队中',
};

export const collectionTaskTypeLabels: Record<string, string> = {
  listing: '列表采集',
  article: '文章采集',
  image: '图片采集',
  publish: '发布处理',
  cleanup: '清理任务',
  draw_check: '开奖检查',
  history_backfill: '历史补采',
};

const resumeReasonLabels: Record<string, string> = {
  'time-budget': '执行时间上限',
  'max-pages': '分页上限',
  'max-requests': '请求上限',
  'max-articles': '文章上限',
  'max-images': '图片上限',
  'article-failure': '文章处理失败',
  'list-failure': '列表处理失败',
  'page-limit': '安全分页上限',
  'task-failure': '任务失败',
};

export const collectorRunStatusLabels: Record<string, string> = {
  running: '采集中',
  completed: '采集完成',
  partial: '部分完成',
  failed: '采集执行失败',
  rejected: '结果提交被拒绝',
};

export function resumeProgressLabel(raw: unknown, nextRunAt?: unknown): string {
  if (!raw) return '';
  try {
    const value = JSON.parse(String(raw)) as Record<string, unknown>;
    const page = Number.isSafeInteger(value.page) ? `第${value.page}页` : value.pageUrl ? '当前分页' : '待续采';
    const articleIndex = Number.isSafeInteger(value.articleIndex) ? `第${Number(value.articleIndex) + 1}项` : '';
    const attempt = Number.isSafeInteger(value.attempt) ? `重试${value.attempt}次` : '';
    const reason = typeof value.reason === 'string' ? (resumeReasonLabels[value.reason] ?? value.reason) : '';
    const next = nextRunAt ? `；下次${String(nextRunAt)}` : '';
    return `续采：${page}${articleIndex ? ` ${articleIndex}` : ''}${attempt ? `；${attempt}` : ''}${reason ? `；原因${reason}` : ''}${next}`;
  } catch {
    return '续采：状态详情不可解析，请查看任务详情';
  }
}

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
