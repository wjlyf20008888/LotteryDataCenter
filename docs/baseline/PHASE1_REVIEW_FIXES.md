# 第一阶段补强复核与整改记录

审查时间：2026-12-13（Asia/Shanghai）  
项目：LotteryDataCenter  
范围：第一阶段安全基线、防回退门禁、离线版本追踪和迁移历史审查。  
明确排除：业务逻辑修复、D1/R2 写入、Cloudflare 部署、Production、Secrets、Cron、真实采集和 Git Push。

## 结论摘要

本轮已完成防护代码和文档补强，但未达到“可继续业务开发”的安全条件。原因不是把测试改成通过，而是当前工作区无法证明是单一连贯基线：

- 本地根仓库 main 为 15628b159422106409fb8771afebc41491a35143。
- origin/main 为 8ff470e7a6cea0b745be6652378fd3b79cf4bdd9。
- 两者没有共同祖先；根目录存在大量已修改和未跟踪文件。
- 根目录内另有独立嵌套 Collector 仓库，HEAD 为 32e96a4c5cb545785e91f39f4f0060a1b8a7028f，且有未提交修改。
- 6 个根仓库 Worktree 之间存在不同功能分支和迁移编号冲突。
- 因此推荐开发参照是干净的 task-cleanup-repair Worktree 与 origin/main 的同一 SHA，但当前根目录不能自动切换为该基线。

状态：FIRST-PHASE HARDENED / DEVELOPMENT BASELINE BLOCKED。

## 1. 错误 Worktree 防护

### 已完成

scripts/verify-baseline.mjs 现在会：

1. 强制验证 origin/main 是否存在；Git 差异命令失败不会静默忽略。
2. 读取 committed range、未暂存、已暂存和未跟踪文件。
3. 记录文件状态，并检查新增、修改、删除和重命名路径。
4. 对第一阶段文件使用明确 allowlist。
5. 对 Wrangler、非基线 Workflow 和 migrations 使用独立阻断规则。
6. 检查所有根仓库 Worktree 的干净状态。
7. 检查根仓库与 github-collector 嵌套仓库的 HEAD 是否混用。
8. 要求当前 checkout 只能解析出一个 Collector 包布局。

### 实际发现

| 来源 | 分支/状态 | HEAD | 工作区 |
|---|---|---|---|
| D:\LotteryDataCenter | main | 15628b1 | 脏，22 个 tracked 修改，数百个未跟踪历史工件 |
| C:\Users\admin\.codex\worktrees\d81-release\LotteryDataCenter | codex/d81-release | 6acdb5c | 仅 cloudflare/.d81-build 未跟踪 |
| C:\Users\admin\.codex\worktrees\d82-dispatch-status\LotteryDataCenter | codex/d82-dispatch-status | 889804b | 脏，D82/D83 报告未跟踪 |
| C:\Users\admin\.codex\worktrees\d90-forum-index-fix | detached | 7bf138e | 干净 |
| C:\Users\admin\.codex\worktrees\lottery-auto-preview | detached | c346ca4 | 脏，16 个源码/测试修改 |
| C:\Users\admin\.codex\worktrees\task-cleanup-repair\LotteryDataCenter | codex/task-cleanup-repair | 8ff470e | 干净，与 origin/main 相同 |

嵌套 Collector 仓库：

- 路径：D:\LotteryDataCenter\github-collector
- 分支：main
- HEAD：32e96a4c5cb545785e91f39f4f0060a1b8a7028f
- 工作区：存在源码、测试和 workflow 未提交修改
- 与根目录 origin/main 不是同一 checkout 证据

### 门禁实际结果

verify-baseline.mjs FAIL CLOSED。失败原因包括：

- local main 与 origin/main 不一致。
- origin/main 与当前 HEAD 无共同祖先，三点差异无法计算；脚本明确报错并尝试直接两点差异。
- 多个业务源码、Wrangler 配置、历史报告和迁移文件超出第一阶段 allowlist。
- Worktree 不是全部干净。
- 嵌套 Collector checkout 与选定基线不一致。
- Worktree 存在重复迁移前缀。

该失败是预期安全结果，不是需要通过复制或重置工作区来消除的错误。

## 2. 回归测试假通过

### 已修复

tests/baseline-invariants.test.mjs 已删除所有“文件不存在就 return”的跳过路径：

- 缺少 cloudflare/src/collection-control.ts 会失败。
- Collector 布局必须唯一存在；零个或多个候选都会失败。
- 期号、Auto、续采、no_update、重复保护和 Dispatch 超时均要求对应真实测试文件存在。
- 测试结果显示 skipped=0；未把缺失文件计为通过。

### 真实行为测试覆盖

现有实际行为测试已被基线测试索引并由独立 CI job 执行：

- Collector Auto 模式、安全上限和续采：collector/tests/collector.test.ts。
- 分页续采、去重和增量：collector/tests/collector.test.ts。
- 当前期号接受、历史期和未知期：collector/tests/current-issue.test.ts、collector/tests/current-issue-collector.test.ts。
- no_update、重复任务和任务状态：cloudflare/tests/collection-management.test.ts。
- Task 成功与 Dispatch 超时边界：cloudflare/tests/github-dispatch.test.ts、cloudflare/tests/collection-management.test.ts。
- 来源授权和调度隔离：cloudflare/tests/collection-management.test.ts。

### 实际结果

- Collector：50/50 通过，0 skipped。
- baseline-invariants：4/5 通过，1 项因当前 checkout 缺少 collection-control.ts 明确失败，0 skipped。
- Cloudflare：123/124 通过，1 项失败。

因此本轮没有把静态检查冒充成行为测试，也没有为通过而删除失败项。

## 3. 静态保护脚本

### 已修复

verify-baseline.mjs 现在：

- Git ref、差异和状态读取失败即失败。
- 检查 committed、staged、unstaged、untracked 变化。
- 对 Phase 1 文件使用 allowlist。
- 对部署相关 Wrangler 和 Workflow 使用禁止规则。
- Secrets 扫描覆盖所有变更文本文件，包括测试文件；不按文件名无条件排除测试。
- 只对明确的短占位符值进行内容级豁免，例如 test、fixture、placeholder；不是按测试目录豁免。
- 扫描 PEM、GitHub token、Cloudflare token、Collector ingest token、API key、private key、password 和 secret 赋值。
- 检查当前迁移是否改写 origin/main 中同名文件。
- 检查迁移前缀是否重复以及跨 Worktree 是否出现同一前缀多名称。
- 检查非基线 workflow 是否包含部署命令。

当前运行结果为 FAIL CLOSED，原因是工作区确实存在超出本阶段范围的业务和历史文件，符合安全要求。

## 4. CI 失败调查

### 发现

当前根目录不是远程 main 的完整 Collector 布局。根目录外存在独立 github-collector 仓库，而 origin/main 使用 root package.json + collector/ 布局。旧 workflow 如果在错误根目录直接执行 npm ci，会产生布局误判。

### 已处理

.github/workflows/baseline-guard.yml 的 Collector job 现在先解析且只允许一个布局：

- root package.json + collector/src
- 或 github-collector/package.json + github-collector/collector/src

零个或多个布局都会失败；之后使用解析出的目录执行 npm ci、typecheck 和 test。

### 未处理

没有修改业务导入路径、没有删除失败测试、没有复制旧布局覆盖当前源码。

### 实际测试结果

- Collector typecheck/build/test：PASS，50/50。
- Cloudflare typecheck：当前本地脏工作区 PASS。
- Cloudflare test：19 个文件，123 PASS、1 FAIL。
- 失败用例：cloudflare/tests/collection-management.test.ts 的 legacy 993345 forum URL 手动运行测试；实际 HTTP 409，测试断言期望 201。
- 远程 GitHub CI：未验证，因为本阶段未 Push。

Cloudflare 的单项失败属于当前业务/测试契约不一致，不能在本阶段以修改业务逻辑方式处理。

## 5. 版本追踪

### 已完成

scripts/create-build-metadata.mjs 已升级到 schemaVersion 2，记录：

- gitCommit
- gitRef
- sourceTreeSha256
- collectorRoot
- collectorCheckoutSha
- collectorTreeSha256
- artifactSha256
- workerName
- workerVersionId
- deploymentId
- actionsRunId
- environment
- missingEvidence
- createdAt

缺失值写入 null，并在 missingEvidence 列出；没有使用推测值。

### 当前证据

- 根 Commit：15628b159422106409fb8771afebc41491a35143。
- origin/main：8ff470e7a6cea0b745be6652378fd3b79cf4bdd9。
- 嵌套 Collector checkout：32e96a4c5cb545785e91f39f4f0060a1b8a7028f。
- Preview Worker Version：f0aa5961-318a-4da6-a872-bb61180f835e5。
- Cloudflare Deployment ID：未取得本次构建关联值。
- 当前本地 artifact SHA-256：未生成发布 artifact。
- Cloudflare Source/Commit metadata：Unknown。

未来部署方案：CI 在 checkout 不可变 SHA 后生成 metadata；构建产物计算 SHA-256；部署命令输出 Worker Version ID 和 Deployment ID；发布 workflow 将三者作为同一 run artifact 保存。该方案只在下一阶段获批后实施，本阶段未部署。

## 6. 迁移历史兼容性

### 已确认

- origin/main 自身包含 0013_auto_collection_modes.sql 与 0013_dispatch_status_tracking.sql 两个同编号迁移。
- 多个 Worktree 继续出现 0014_collection_control_settings.sql 与 0014_remove_article_review_and_add_collection_cleanup.sql 的同编号冲突。
- 根目录当前只到 0013_auto_collection_modes.sql，缺少其他 Worktree 中的 0014_remove_article_review_and_add_collection_cleanup.sql。
- Preview 已应用的迁移集合比当前根目录和部分 main 文件多，不能从当前文件名反推真实 SQL。

### 处置

- 未修改任何 migration 文件。
- 未执行 SQL。
- 未修改远程 D1。
- 未改名、删除或重排已应用迁移。
- 已把冲突固化为 MIGRATION_DRIFT_ANALYSIS.md 的 Worktree 证据。

### 必须先完成的归档方案

1. 从可信部署/审计来源取得每个已应用 SQL 的脱敏内容和 SHA-256。
2. 生成 applied migration、来源 SHA、schema diff 和规范归档名映射。
3. 对已应用名称保持不可变；需要继续演进时只新增唯一前向编号。
4. 在隔离 D1 重放并验证，不在本阶段修改 Preview/Production。

## 7. 本阶段是否修改业务

没有修改业务逻辑、D1/R2 数据、Cloudflare 配置、Secrets、Cron、Production、真实采集或 GitHub Actions 运行。

修改仅限：

- 第一阶段文档和安全规则。
- 基线静态门禁。
- 基线断言和测试索引。
- 非部署型 CI 布局解析。
- 离线构建元数据生成。

## 8. 下一阶段准入结论

当前不具备安全实施条件。必须先由管理员或独立审查者明确选择唯一基线，并处理：

1. 根仓库与嵌套 Collector 的来源关系。
2. origin/main 与本地 main 无共同祖先的问题。
3. 跨 Worktree 迁移编号冲突。
4. Cloudflare 单项失败测试的业务契约差异。
5. Preview Worker 与 Git Commit 的线上版本关联。

在这些问题解决前，不得进行业务修复、合并、推送、部署、迁移、真实采集或历史清理。

## 9. 最后一次定向整改（2026-12-13）

### 9.1 Collector 布局解析统一

此前三个位置使用了不同的路径假设：测试和元数据解析器把 Collector checkout 当成了
`<candidate>/collector/src` 后又追加一次 `collector/src`，会产生错误的
`collector/collector/src`；CI 则使用了正确但未共享的判断。现已统一为显式字段：

| 布局 | checkout 根 | Collector source 根 |
|---|---|---|
| 根目录仓库 | `D:\LotteryDataCenter` | `D:\LotteryDataCenter\collector` |
| 独立嵌套仓库 | `D:\LotteryDataCenter\github-collector` | `D:\LotteryDataCenter\github-collector\collector` |

三个消费者现在都要求 `<sourceRoot>/src`，并分别检查根目录与嵌套布局；不会再构造
`collector/collector/src`。本地当前工作区实际解析为嵌套布局；候选 origin/main Worktree 实际解析为根目录布局。

### 9.2 CI 与本地 Worktree 分离

- `verify-baseline.mjs` 不再读取或阻断用户电脑上的其他 Worktree，也不再做跨 Worktree 迁移冲突判定。
- 新增 `scripts/audit-worktrees.mjs`，只读输出 Worktree HEAD、分支、脏状态、布局、迁移前缀、嵌套 Collector 和候选基线；它不会自动选择、合并、重置或覆盖。
- GitHub workflow 使用 `--mode=ci-merge`，仅检查当前 Checkout 的真实差异和安全规则。

### 9.3 两种门禁模式

| 模式 | 用途 | 行为 |
|---|---|---|
| `freeze` | 第一阶段冻结审查 | Phase 1 allowlist、差异、删除、Secrets、迁移和部署安全全部严格阻断 |
| `development` | 本地正常开发 | 允许业务文件变化，但仍阻断 Secrets、迁移改写、危险部署配置和无法核实的 Git 差异；超出冻结 allowlist 只产生明确警告 |
| `ci-merge` | GitHub 合并门禁 | 与 development 的安全边界相同，且只使用当前 Checkout；不依赖本机 Worktree |

这不是关闭检查：正常开发模式仍执行差异可计算性、敏感内容、迁移不可变性、部署命令和布局唯一性检查；冻结模式需要显式运行。

### 9.4 origin/main 候选基线核对

候选 `C:\Users\admin\.codex\worktrees\task-cleanup-repair\LotteryDataCenter`：

- HEAD 与 origin/main 均为 `8ff470e7a6cea0b745be6652378fd3b79cf4bdd9`。
- Worktree 干净。
- 存在 `cloudflare/src`、`cloudflare/tests`、`cloudflare/migrations`、Cloudflare 配置、根 `package.json`、根 `collector/src`、Collector tests 和 workflows。
- 迁移目录包含重复 `0013` 名称；这属于历史兼容性阻断，不能在本轮改名或重排。

该 Worktree 只是候选参照，不被本轮认定为唯一正确版本，也没有覆盖根目录未提交工作。

### 9.5 Cloudflare 409 用例诊断

定位用例：候选 Worktree 的 `cloudflare/tests/collection-management.test.ts`，
`allows manual runs for legacy 993345 forum URLs after homepage normalization`。

实际路径证据：`manualRun()` 在 Auto 栏目且无法取得经验证当前期时返回 HTTP 409，错误为
“当前期无法确定，Auto 采集已安全停止”。该行为来自 `resolveCurrentIssue()` 未得到结果时的安全门，
不是随机失败。当前根目录测试创建 `featured-posts`（默认 Auto）后，POST 没有提供
`currentIssue`，测试环境也没有声明 `WORKER_ENVIRONMENT=local`，因此触发了安全 409；根测试的期望值仍是
201。候选 `origin/main=8ff470e` Worktree 的对应测试则显式发送 `currentIssue: 341`，该用例通过。由此可确认：
本次 409 的直接原因是根目录测试前提与当前安全契约不一致，属于测试/配置前提差异；仅凭该用例不能认定为业务代码缺陷，
也不是迁移失败。候选版本另有独立的调度计数失败（期望 1、实际 2），不能与本根目录 409 混为一谈。

本轮只记录诊断，没有修改业务逻辑、测试期望或配置。后续应由业务负责人决定：补齐测试环境前提、注入确定的 issue resolver，
或重新确认生产环境是否允许人工期号 fallback；在决定前不得把 409 改成 201。

### 9.6 本轮修改文件

- `scripts/verify-baseline.mjs`
- `scripts/test-baseline-guard-scenarios.mjs`
- `docs/baseline/MIGRATION_MANIFEST.json`
- `scripts/create-build-metadata.mjs`
- `scripts/audit-worktrees.mjs`
- `tests/baseline-invariants.test.mjs`
- `.github/workflows/baseline-guard.yml`
- `AGENTS.md`
- `docs/DECISIONS.md`
- `docs/baseline/VERSION_TRACEABILITY.md`
- 本报告及测试证据追加记录

未修改业务逻辑、Cloudflare/D1/R2、Secrets、Production、Cron、Actions、远程仓库或真实采集状态。

## 10. 最后一次定向整改（2026-12-13）

### 10.1 迁移身份与历史冲突

- 新增 `docs/baseline/MIGRATION_MANIFEST.json`，迁移身份固定为完整文件名加 SHA-256，不再使用“编号 → 单个文件”的覆盖式 Map。
- 已知的 0013 重复文件分别保留；只有清单中的完整身份会被标记为历史重复并警告，不会因为历史冲突本身阻断后续 PR。
- 已存在迁移内容被修改、未经批准的迁移删除、或新增复用已有编号的迁移会阻断。
- 新的唯一编号进入正常 schema review；冻结模式仍会阻断迁移变化。

### 10.2 Workflow 检查边界

- 不再因为仓库已有 `collector-production.yml` 等历史 Workflow 直接失败。
- 只有当前 Checkout 中新增或实际内容变化的非基线 Workflow 才进入严格审查；检查部署命令、Secrets、写权限、调度/Dispatch 触发器和 Production 部署。
- `baseline-guard.yml` 本身仍无部署、Secret 更新、D1/R2 写入、Actions Dispatch 或真实采集步骤。

### 10.3 候选 main 调度计数失败诊断

候选 `8ff470e` 的失败用例为 `persists independent article/image bounds and carries them into manual and scheduled tasks`。
用例先执行人工运行；`manualRun()` 会写入一条 `collection_schedule_runs` 记录（`manual:<columnId>:<uuid>`），随后调度器再写入一条 `dynamic:<date>...` 记录。
测试最后按 `column_id` 统计全部记录，却期望只有 1 条，因此得到实际 2。动态调度本身的去重仍按完整 `window_key` 检查；这是测试统计范围过宽导致的测试缺陷/过期断言，不是本轮修改或业务代码修复对象。

### 10.4 隔离门禁场景

新增 `scripts/test-baseline-guard-scenarios.mjs`，每个场景创建临时 Git Checkout 并离线执行门禁：干净基线通过、普通业务文件在 development 模式允许、已应用迁移修改阻断、新重复编号阻断、真实格式测试私钥阻断、危险 Workflow 阻断、必要基线删除阻断。7/7 场景通过，临时 Checkout 在测试后删除，未接触任何 Worktree、D1/R2、Actions 或采集。
