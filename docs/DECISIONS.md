# 架构与审查决策记录

## DEC-001：旧工作区不作为发布源

2026-12-12 通过。根目录 `HEAD=15628b1`，`origin/main=8ff470e`，且有 22 个已修改文件、385 个未跟踪文件。因此后续不得把根目录整体覆盖远程，也不得把本地版本直接当作线上版本。

## DEC-002：Preview 与 Production 永久隔离

2026-12-12 通过。审查和测试默认仅使用 `lottery-data-center-preview`、Preview D1/R2 和 `collector-preview.yml`；任何 Production 操作必须显式授权并另行预检。

## DEC-003：状态证据优先级

持久化业务提交和 Collector Run 完成证据优先于早到的 dispatch timeout。迟到状态只能推进状态，不能把已提交结果反向改为失败。当前 Task 166/Dispatch timeout 是该规则尚未闭环的实例。

## DEC-004：Auto 上限不是完成条件

Auto 模式只能使用安全上限防止资源耗尽；达到上限必须保存 cursor、标记 partial 并续采。`no_update` 只能表示没有新增，不代表完整扫描。

## DEC-005：迁移文件必须可复现

Preview 已应用但 Git main 缺失的迁移不允许直接重跑、改名或回滚。先形成迁移漂移分析和兼容性方案，获批准后再补入主线或采用新的前向迁移。

## DEC-006：版本追踪采用不可变标识

未来发布至少关联：`Git Commit SHA -> build metadata -> artifact digest -> Cloudflare Worker Version -> deployment`。`main` 只作为 checkout 来源，不作为最终运行版本标识。

## DEC-007：后台删除与资料清理分离

任务删除只清理任务控制记录，不能删除文章、图片和 R2；资料清理按明确的归档/撤回语义执行。任何物理删除都需要单独授权和数据保护方案。

## DEC-008：本阶段只建立防护

本阶段不修复 BUG-001 至 BUG-012，不修改业务逻辑、D1/R2、Secrets、Cron 或部署。第二阶段必须逐项授权。

## DEC-009：唯一开发基线

- 后续开发以已核验的远程 origin/main 不可变 SHA 为参照。
- 本地 main、旧 Worktree、嵌套 Collector checkout 或未提交工作区与该参照不一致时，基线门禁必须失败。
- 不允许通过复制旧 Worktree、重置工作区或整体覆盖来消除差异。

## DEC-010：迁移历史不可变

- 已应用迁移文件不得改名、改写或复用数字前缀。
- 多个 Worktree 出现相同前缀的不同迁移名称时，视为迁移历史冲突；先归档和映射，再决定后续新增迁移编号。

## DEC-011：CI 与本地 Worktree 诊断分离

- GitHub CI 只检查本次 Checkout 的实际差异、Secrets、部署配置和当前迁移安全性，不读取开发机上的其他 Worktree。
- `scripts/audit-worktrees.mjs` 只用于本地只读盘点 Worktree、嵌套 Collector 和跨 Worktree 迁移冲突；它的结果不能自动选择或覆盖开发基线。
- 基线冻结使用 `verify-baseline.mjs --mode=freeze`；正常开发使用 `--mode=development` 或 CI 的 `--mode=ci-merge`，两者都不能通过关闭检查绕过安全规则。

## DEC-012：迁移身份与 Workflow 变化审查

- 迁移身份固定为完整文件名加 SHA-256；历史已知重复编号必须在清单中保留并只警告，新增重复编号、修改已存在内容或未批准删除必须阻断。
- 既有未变化的部署 Workflow 不因历史存在而失败；只有当前 Checkout 中新增或实际变化的 Workflow 才审查部署命令、写权限、Secrets、触发器和 Production 部署。
- 第一阶段 CI 仍只做安全检查和离线测试，不执行部署、D1/R2 写入、Actions Dispatch 或真实采集。

