# GitHub 采集执行器控制面契约

本阶段只实现 Cloudflare Worker 的本地控制面，不调用 GitHub API，也不创建 Actions 工作流。

## 管理后台接口

这些接口必须使用现有管理员会话、可信来源和 `x-csrf-token`：

- `GET /api/admin/sources`：来源及栏目配置。
- `POST /api/admin/sources`、`PATCH /api/admin/sources/:id`：新增或编辑来源。
- `POST /api/admin/sources/:id/columns`、`PATCH /api/admin/columns/:id`：新增或编辑栏目规则。
- `POST /api/admin/columns/:id/run`：登记一次手动栏目任务。
- `GET /api/admin/tasks`：任务状态、租约恢复信息、重试和错误。
- `POST /api/admin/tasks/:id/cancel|retry`：取消或重新排队任务。

## 采集器接口

采集器只使用独立的 `Authorization: Bearer <COLLECTOR_API_TOKEN>`，不使用管理员 Cookie。生产密钥不写入仓库。旧的 `COLLECTOR_INGEST_TOKEN` 仅作为受控迁移期间的兼容别名，生产新配置应使用 `COLLECTOR_API_TOKEN`。

- `POST /api/collector/runs/start`：Runner 启动后提交 `dispatchKey`、GitHub `runId` 和 `runnerId`；同一 Runner 重复启动请求幂等，其他 Runner 不能接管已启动的分发。
- `POST /api/collector/runs/status`：Runner 提交 `partial`、`completed`、`failed`、`cancelled` 或 `timed_out` 状态；非完成状态进入有限退避重试。
- `POST /api/collector/tasks/claim`：输入 `{workerId,maxTasks}`，返回最多 8 个动态栏目任务；返回 `taskId`、`leaseToken`、`leaseExpiresAt`、解析规则、续采游标和策略限制。
- `POST /api/collector/tasks/:id/progress`：提交 `leaseToken`、进度、版本化 `resumeState` 和统计；租约成功续期。
- `POST /api/collector/tasks/:id/image-grants`：按 SHA-256、类型和大小申请受限图片授权。
- `PUT /api/collector/images/:grantId`：使用 `X-Image-Grant` 上传；流式校验大小和 SHA-256，R2 确认前不改变 D1 状态。
- `POST /api/collector/images/:grantId/complete`：验证 R2 对象后登记唯一图片索引，并将授权置为 `uploaded`。
- `POST /api/collector/tasks/:id/result`：提交完成、部分完成或失败结果；完成结果要求所有图片已确认上传，并按 `ingestIdempotencyKey` 幂等写入文章、图片引用和同步事件。

所有任务回传都校验当前租约 token、租约代次和过期时间；旧执行器不能覆盖新执行器结果。失败回传按有限次数指数退避，部分完成保留 `resumeState`。

## GitHub Actions 边界

当 `GITHUB_ACTIONS_DISPATCH_ENABLED` 明确为 `true` 时，调度器从已启用来源/栏目中取最多 8 个到期动态任务，写入 `collector_dispatches` 幂等记录，再调用：

`POST /repos/{owner}/{repo}/actions/workflows/{workflow}/dispatches`

请求只包含固定 `ref` 以及 `dispatchKey`、`maxTasks` 两个输入。`collector_dispatches.status=accepted` 只表示 GitHub API 接受请求，`runner_status=started` 才表示 Runner 已启动。未启动分发等待较长启动窗口后补偿，已启动但心跳超时的分发等待更长失联窗口后补偿；任务租约、`ingestIdempotencyKey` 和图片 SHA-256 约束保证补偿不会重复正式发布。网络响应丢失时保留不确定状态，不立即重发；窗口到期后按至少一次触发语义补偿。默认配置和本地配置均为 `false`，因此本地联调不会访问 GitHub。

生产接入使用 GitHub App 安装令牌，不使用长期个人 Token。最小权限是目标私有仓库的 Actions: write；只有工作流需要 checkout 私有代码时才额外授予 Contents: read，不能授予 Contents: write、Administration 或 Secrets 管理权限。Worker 使用以下 Secrets 生成短期令牌，绝不把它们写入仓库、D1、任务 JSON 或 API 响应：

- `GITHUB_APP_ID`
- `GITHUB_APP_INSTALLATION_ID`
- `GITHUB_APP_PRIVATE_KEY`
- `COLLECTOR_API_TOKEN`

非敏感配置使用 `GITHUB_API_BASE_URL`、`GITHUB_OWNER`、`GITHUB_REPO`、`GITHUB_WORKFLOW_ID` 和 `GITHUB_WORKFLOW_REF`。分发开关 `GITHUB_ACTIONS_DISPATCH_ENABLED` 必须明确为 `true` 才会调用 GitHub API，默认值和本地/预览环境保持 `false`。

Worker 通过 Web Crypto 生成 RS256 App JWT，以服务器时间向前偏移 60 秒并使用不超过 10 分钟的有效期；随后向固定 installation ID 请求只包含目标仓库的安装令牌。令牌在同一 Worker 隔离上下文中缓存，并在到期前 60 秒刷新；并发请求共享同一个令牌请求。401 会清除缓存并只刷新重试一次，403、404、429、5xx、网络失败和响应丢失分别分类，既不回退到匿名请求，也不回退到长期 Token。

GitHub 仓库不保存网站列表、D1/R2 配置、管理员密钥或 Cloudflare Secret。当前联调使用注入的本地模拟 `fetch`，不创建真实 GitHub API 调用、Actions 工作流、App 或 Secrets。
