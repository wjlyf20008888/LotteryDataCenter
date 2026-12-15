# 第一阶段测试结果（2026-12-12）

执行时间：2026-12-12 23:29–23:32（Asia/Shanghai）。所有测试均为本地只读测试；没有访问真实采集来源、写入 D1/R2、触发 Actions 或部署。

## 新增防回退测试

| 项目 | 结果 |
|---|---|
| `node --check scripts/verify-baseline.mjs` | PASS |
| `node --check scripts/create-build-metadata.mjs` | PASS |
| `node --test tests/baseline-invariants.test.mjs` | PASS：6/6 |
| `node scripts/verify-baseline.mjs` | PASS：13 个本地迁移文件检查；未发现禁止部署或 Secret 值 |

新增测试只检查静态契约和安全边界，不声称业务采集已经修复。

## 现有测试

| 组件 | 结果 | 详细结果 |
|---|---|---|
| Collector typecheck | PASS | 通过直接调用已安装的 `tsc.cmd`；系统 PATH 没有 npm 命令 |
| Collector tests | PASS | 50/50 通过；通过构建产物逐文件 `node --test` 执行 |
| Cloudflare typecheck | FAIL | 缺失 `../../github-collector/collector/src/*` 模块 4 组导入，另有 3 个 implicit any 报告 |
| Cloudflare tests | FAIL | 19 个测试文件：16 passed、3 failed；122 tests：121 passed、1 failed |

Cloudflare 的 3 个失败包括：

1. `fixture-github-integration.test.ts` 缺少 `fixture-client.js`、`fixture-catalog.js` 模块。
2. `github-integration.test.ts` 缺少 Collector control-plane/url-policy 模块。
3. `collection-management.test.ts` 既有断言期望 schedule run=1，实际为 2。

这些失败被原样保留，没有为了通过测试而修改业务代码。当前根目录是旧的脏工作区，路径和 `origin/main` 的干净 Collector 布局不一致；因此不能把 Cloudflare 失败简单归因到本阶段新增文件。

## CI 状态

已新增 `.github/workflows/baseline-guard.yml`，包含：

- 静态安全与迁移编号检查；
- 6 项非业务回归断言；
- Cloudflare typecheck/test；
- Collector typecheck/test；
- 不含部署、Secrets 更新、D1/R2 写入、Workflow Dispatch 或真实采集步骤；
- 上传不含 Secret 的 build metadata artifact。

该 workflow 尚未提交或推送，因此 GitHub 上尚未运行；本阶段不自动启用远程执行。

## 2026-12-13 补强复测

| 项目 | 结果 | 证据 |
|---|---|---|
| Node 语法检查 | PASS | verify-baseline.mjs、create-build-metadata.mjs 均通过 node --check |
| baseline-invariants | FAIL CLOSED | 5 项：4 PASS、1 FAIL；缺失 cloudflare/src/collection-control.ts 时明确失败，0 skipped |
| Collector typecheck/build/tests | PASS | 50/50 tests passed，0 failed，0 skipped；实际执行了 Auto 安全上限续采、分页续采、期号过滤、图片限制和重复保护 |
| Cloudflare typecheck | PASS（当前脏工作区） | 直接调用 cloudflare/node_modules/.bin/tsc.CMD --noEmit |
| Cloudflare tests | FAIL | 19 files；123 passed、1 failed；collection-management.test.ts 手动论坛 URL 用例实际返回 409，断言期望 201 |
| verify-baseline.mjs | FAIL CLOSED | root main 与 origin/main 无共同祖先；工作区存在大量业务改动和历史工件；Worktree/迁移冲突被阻断 |
| 远程 CI | 未验证 | 本阶段未提交、未推送，GitHub workflow 未运行 |

Collector 与 Cloudflare 的当前本地测试均未访问真实来源、未写入 D1/R2、未触发 Actions、未部署。Cloudflare typecheck 的 PASS 只代表当前脏工作区可编译，不代表 origin/main 或线上版本可编译。

## 2026-12-13 最后一次定向整改复测

| 项目 | 结果 | 证据 |
|---|---|---|
| Node 语法检查 | PASS：3/3 | `verify-baseline.mjs`、`create-build-metadata.mjs`、`audit-worktrees.mjs` 均通过 `node --check` |
| Collector 布局断言 | PASS：布局解析断言通过 | 根目录 `collector/src` 与嵌套 `github-collector/collector/src` 分支路径；未生成 `collector/collector/src` |
| baseline-invariants | FAIL CLOSED：5/6，0 skipped | 4 项基础静态断言与布局断言通过；根目录旧混合工作区缺少 `cloudflare/src/collection-control.ts`，按要求失败而非跳过 |
| CI 合并门禁边界 | 静态核对 | workflow 使用 `--mode=ci-merge`，不读取其他 Worktree |
| 本地 Worktree 诊断 | 静态核对 | `scripts/audit-worktrees.mjs`，只读；不自动选择基线 |
| Cloudflare 409 | 仅诊断 | 根目录论坛手动运行用例未传 `currentIssue` 且未使用 local fallback，实际 409；候选 Worktree 对应用例传入 `currentIssue:341` 后通过 201；本轮未修改业务或断言 |

补充证据：`scripts/audit-worktrees.mjs` 在本地 6 个 Worktree 中找到 1 个干净且匹配
`origin/main=8ff470e7a6cea0b745be6652378fd3b79cf4bdd9` 的候选 Worktree，但因实际存在 2 组迁移命名冲突而以退出码 1 报告；
它不会自动选择或覆盖任何 Worktree。根目录 `verify-baseline.mjs --mode=ci-merge` 也以退出码 1
报告当前 Checkout 的无共同祖先、敏感内容和 0013 迁移不可变性问题；没有因其他 Worktree 的脏状态而新增 CI 阻断。

## 2026-12-13 最后一次定向整改复测（迁移、Workflow、隔离 Checkout）

| 项目 | 结果 | 证据 |
|---|---|---|
| 迁移清单 | PASS | `MIGRATION_MANIFEST.json` 记录 16 个完整文件名及 SHA-256；0013 保留 2 个身份；无编号覆盖式 Map |
| baseline-invariants | FAIL CLOSED：6/7，0 skipped | 新增迁移身份断言通过；唯一失败仍是根目录混合工作区缺少 `cloudflare/src/collection-control.ts` |
| 隔离门禁场景 | PASS：7/7 | `node scripts/test-baseline-guard-scenarios.mjs`；干净基线、普通业务修改、已应用迁移修改、新重复编号、测试假密钥、危险 Workflow、必要文件删除均按预期判定 |
| 已有部署 Workflow | PASS | 隔离场景包含未改动的 `collector-production.yml`，干净基线不因历史 Workflow 失败 |
| 根目录 development 门禁 | FAIL CLOSED | 仅报告当前根工作区真实差异：迁移删除/内容漂移、敏感测试材料、缺失 Workflow 等；不代表候选 clean baseline 失败 |
| 候选调度计数 | 仅诊断 | 人工运行写入 1 条 `manual:*`，调度写入 1 条 `dynamic:*`；测试按 column_id 统计为 2 却期望 1，属于测试统计范围问题 |

本轮仍未提交、推送、部署、修改 D1/R2、触发 Actions 或执行真实采集。

