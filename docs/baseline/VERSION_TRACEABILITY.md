# 版本追踪机制（第一阶段设计与离线实现）

目标链路：

```text
Git Commit SHA -> build metadata -> artifact digest -> Cloudflare Worker Version -> deployment
                                  \\-> Collector checkout SHA / Actions Run
```

## 当前缺口

- GitHub workflow 使用可变 `main` ref。
- Cloudflare Version metadata 的 Source 为 Unknown，没有 Git Commit。
- Worker Version ID、GitHub Run ID、Collector checkout SHA 没有统一写入同一份非敏感 manifest。
- Secret-only deployment 与 code deployment 可以区分 Cloudflare Source，但缺少仓库侧可验证关联。

## 本阶段已建立

- `AGENTS.md`：要求未来发布必须记录 commit、artifact、Worker Version 和环境。
- `scripts/verify-baseline.mjs`：静态检查秘密泄露、Production 配置改动、迁移文件重复编号和 workflow 是否包含部署命令。
- `.github/workflows/baseline-guard.yml`：独立只读 CI，包含静态防护、非业务回归断言、Cloudflare typecheck/test、Collector typecheck/test；不部署、不触发采集、不访问远程 D1/R2。
- `tests/baseline-invariants.test.mjs`：不改变业务行为的静态契约检查。
- `scripts/create-build-metadata.mjs`：离线生成不含 Secret 的 Commit、源码树 SHA-256、Worker/Collector/Actions 标识文件；未自动上传或写入 Cloudflare。

## 建议的未来 manifest

```json
{
  "gitCommit": "immutable SHA",
  "gitRef": "source ref only",
  "artifactSha256": "digest",
  "workerName": "lottery-data-center-preview",
  "workerVersionId": "Cloudflare version",
  "deploymentId": "Cloudflare deployment if available",
  "collectorCheckoutSha": "Actions checkout SHA",
  "actionsRunId": "numeric ID",
  "environment": "preview|production",
  "createdAt": "UTC"
}
```

manifest 禁止包含 Secret、Token、JWT、PEM、Cookie 或 D1/R2 数据。`gitRef` 只能作为来源说明，不能代替 `gitCommit`。

## 尚未实现的线上关联

本阶段没有修改 Worker 业务代码、workflow checkout 行为或部署工具；因此 Cloudflare Version -> Commit 的线上映射仍未建立，报告为 OPEN，等待第二阶段批准后再设计最小实现。

## 2026-12-13 补强结果

- create-build-metadata.mjs 已升级为 schemaVersion 2。
- 离线元数据现在同时记录根 Commit SHA、Source tree SHA-256、Collector checkout SHA、Collector tree SHA-256、构建产物 SHA-256、Worker Version ID、Deployment ID、Actions Run ID、环境和 missingEvidence。
- Collector checkout 只允许在当前 checkout 中唯一解析为 root/collector 或 root/github-collector；零个或多个候选都会失败。
- 当前本地验证值：根 HEAD 15628b159422106409fb8771afebc41491a35143；嵌套 Collector HEAD 32e96a4c5cb545785e91f39f4f0060a1b8a7028f；artifactSha256、workerVersionId、deploymentId 在离线运行中未提供，必须标记为未验证。
- 当前 Preview Worker Version ID f0aa5961-318a-4da6-a872-bb61180f835e5 仍来自既有只读运行证据，Cloudflare Source/Commit metadata 为 Unknown，不能与本次本地元数据自动关联。

## 2026-12-13 路径与门禁定向整改

- `create-build-metadata.mjs`、`baseline-invariants.test.mjs` 和 CI 使用同一布局模型：根仓库为 `<checkout>/collector/src`，独立嵌套仓库为 `<checkout>/github-collector/collector/src`；禁止拼出 `collector/collector/src`。
- Collector checkout SHA 由实际 Collector checkout 的 Git 根目录解析；CI 不再把根仓库 `github.sha` 强行写入嵌套 Collector 的 checkout 字段。
- `verify-baseline.mjs` 的 `freeze`、`development` 和 `ci-merge` 模式只检查当前 checkout。所有本地 Worktree、嵌套仓库和跨 Worktree 迁移差异改由只读 `scripts/audit-worktrees.mjs` 输出。
- 候选开发基线仍为 task-cleanup-repair Worktree 与 origin/main 的同一 SHA；本轮只核对，不自动认定、切换或覆盖根目录。

## 2026-12-13 最后一次定向整改

- Migration manifest: `docs/baseline/MIGRATION_MANIFEST.json`，身份为完整迁移文件名 + SHA-256；已知重复 0013 未改名、未重排、未执行。
- Offline guard scenarios: `scripts/test-baseline-guard-scenarios.mjs`，临时 Git Checkout 7/7 通过预期判定。
- Workflow review: 仅对当前 Checkout 新增或实际变化的非基线 Workflow 进行严格审查；既有未变化部署 Workflow 不再被单独判失败。
- Candidate schedule diagnosis: `8ff470e` 的测试统计将人工 `manual:*` 运行和调度 `dynamic:*` 运行合并计数，实际 2、期望 1；未修改业务或测试断言。
