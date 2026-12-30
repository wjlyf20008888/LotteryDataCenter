# LotteryDataCenter Agent Safety Rules

本文件是本仓库后续开发、审查和部署的强制规则。若本文件与用户当前明确授权冲突，以用户当前授权为准；超出授权范围的动作必须停止并询问。

## 修改范围

- 每次任务只修改明确授权的功能和文件。
- 不顺带重构无关模块，不删除已经完成的功能。
- 不未经授权修改业务规则、D1/R2 数据、Secrets、Cron 或 Production。
- 不使用旧 Worktree、旧快照或旧 bundle 覆盖较新的工作区。
- 不在未检查差异时复制整份旧文件覆盖当前文件。
- 发现本地未提交修改时先保留、核对和报告，禁止 `git reset --hard`、`git clean -fd`、`git checkout .`、`git restore .`。

## 修改前检查

- Worktree 基线规则：后续开发只能从已核验的单一干净 checkout 开始。当前推荐参照为远程 origin/main 的不可变 SHA；本地 main、其他 Worktree、嵌套 Collector checkout 与该 SHA 不一致时，使用 `scripts/audit-worktrees.mjs` 记录并阻断基线选择，不能复制、合并、重置或覆盖来“修正”。
- 根仓库与嵌套仓库的源码布局必须显式标识（collector/ 或 github-collector/），同一 checkout 同时存在两个候选布局时必须阻断。
- 所有 Worktree 都必须记录 HEAD、分支、origin/main、未提交文件和迁移目录；旧 Worktree 只能作为证据来源，不能成为开发基线。

1. 读取本文件、`docs/REQUIREMENTS.md` 和 `docs/BUG_HISTORY.md`。
2. 记录当前 Git SHA、分支、`origin/main` 和工作区状态。
3. 检查目标函数的历史提交和现有差异。
4. 列出允许修改的文件和必须保持不变的功能。
5. 确认目标环境是 Preview 还是 Production；默认不允许 Production。

## 修改后验证

- 回归测试不得以“文件不存在就 return”跳过；缺失文件必须失败，或由明确的布局解析器选择唯一实际路径。
- 测试证据必须区分静态断言、真实行为测试和未验证项目；不得把测试文件存在等同于行为已验证。

- 运行相关单元测试、回归测试、Cloudflare 测试和 Collector 测试。
- 检查未经授权的文件修改、迁移兼容性和配置差异。
- 对比修改前后行为，并记录失败、跳过和未验证项。
- 测试失败不得宣称修复完成。
- `no_update` 不得被当作完整扫描；安全上限触发必须保留续采状态。

## 部署保护

- 默认禁止自动部署、真实采集、Production 修改和真实 D1/R2 写入。
- 未经明确授权不得修改 Cron、Secrets、D1/R2 或 GitHub Actions 环境变量。
- 凭据探测、Git/Cloudflare/GitHub 诊断只能输出“存在/缺失、类型、权限范围和脱敏指纹”；禁止打印完整 Token、Secret、私钥、Authorization 头或包含它们的异常对象。检查脚本必须显式转换为布尔值后再输出，不能直接输出正则匹配结果或环境变量值。
- 部署前必须明确 Git Commit、构建产物标识、Worker Version、目标环境和回滚点。
- 不允许用可变 `main` 名称替代不可变 Commit SHA 作为发布证据。
- 只有在版本关联、测试和环境隔离均有证据时才能进入发布流程。
- 版本关联至少记录根 Commit SHA、Source tree SHA-256、Collector checkout SHA/tree hash、构建产物 SHA-256、Worker Version ID、Deployment ID 和环境；取不到的字段写明未验证，不得猜测。

## Preview D1 受保护迁移

- D1 迁移使用独立的 Windows DPAPI 文件 `%LOCALAPPDATA%\\LotteryDataCenter\\d1-migrate-token.dpapi`，不得使用 Deploy Token、Monitor Token 或 Wrangler OAuth 回退。
- 受保护入口为 `cloudflare/scripts/d1-migrations-protected.mjs`；它固定校验 Preview Worker、账户、数据库 ID 和数据库名称，并在写入前校验迁移文件 SHA-256。
- `--verify-auth` 只读验证 D1 身份和迁移表；`--backup` 只导出备份；`--apply` 必须先备份、确认只有目标迁移待执行，再调用 Wrangler 应用迁移并复核 `d1_migrations`。
- DPAPI 解密令牌只注入当前子进程环境，禁止输出、写入源码、Git、日志或报告；迁移输出只能包含脱敏身份、文件路径、哈希和状态。
- 迁移前必须保留带 SHA-256 的完整 Preview D1 备份；备份、迁移和复核由主 Agent 串行执行，子 Agent 不得线上写入。

## GitHub 仓库迁移与绑定预检

- 本项目有效运行配置为 `cloudflare/wrangler.admin-preview.toml`。默认 `cloudflare/wrangler.toml` 的 Production 目标保留为历史占位，本轮不得修改其行为或用作验收目标。
- 仓库迁移后核对有效 Wrangler 配置中的 `GITHUB_OWNER`、`GITHUB_REPO`、工作流和 ref，并与当前仓库身份一致。历史文档和测试样例中的旧名称须按用途判断；Cloudflare workers.dev 子域不是 GitHub owner。
- 保留现有 GitHub App 三项绑定 `GITHUB_APP_ID`、`GITHUB_APP_INSTALLATION_ID`、`GITHUB_APP_PRIVATE_KEY`。迁移本身不授权删除、覆盖、轮换或重新写入 Secrets。
- 在恢复分发前，通过现有 GitHub App 预检核对签名、安装令牌、目标仓库访问及身份、默认分支、工作流和 Actions 写权限。确认安装覆盖迁移后的仓库；预检失败或无法验证时停止人工分发并报告缺项，不更改现有调度开关。
- 预检仅报告脱敏诊断与绑定存在性，不输出凭据。线上绑定变更、重新安装 App 和实际分发须另行取得明确授权。

## 基线门禁

- scripts/verify-baseline.mjs 只检查当前 checkout：必须能够验证 origin/main、当前提交范围、工作区改动、删除文件、部署文件允许列表、全量文本敏感内容和当前迁移命名；不得依赖用户电脑上的其他 Worktree。
- `scripts/verify-baseline.mjs --mode=freeze` 用于第一阶段冻结审查，只允许 Phase 1 allowlist；`--mode=ci-merge` 用于 GitHub 合并门禁，允许正常开发文件但仍强制差异、Secrets、迁移和部署安全检查；`--mode=development` 用于本地正常开发并保留同样的安全检查。多 Worktree、嵌套仓库和跨 Worktree 迁移冲突只由 `scripts/audit-worktrees.mjs` 诊断。
- 迁移文件按已应用历史视为不可变资产；身份是完整文件名加 SHA-256。已知历史重复前缀只警告并保留待处理状态；新增重复前缀、修改已应用内容或未批准删除必须阻断。

## 数据与状态保护

- Task、Dispatch、Collector Run 和业务提交状态必须独立保存，迟到状态不得覆盖更可信的成功结果。
- 文章必须能追踪到来源、栏目、期号和归档日期；幂等键和 Ledger 不得被绕过。
- 文章、图片、图集和 R2 对象的删除必须经过明确授权和安全校验。
- 任何不确定的来源期号都必须标记为未确认，不得默认当前期或历史期。

## 唯一正式运行环境

- 当前项目只维护一套正式采集后台：Worker `lottery-data-center-preview`，后台 `https://lottery-data-center-preview.liming12345688.workers.dev/admin`，D1 `d648ac78-5e57-44b8-9e08-d275d9a58104`，R2 `lottery-data-image-cpu-preview`。
- Preview 是正式运行环境的历史名称，不得据此另建或切换到 Production。Production 不得作为开发、部署、采集或验收目标。
- 未经明确授权，不得清空、重建、迁移或覆盖 Preview 的现有数据、规则、任务和运行记录；不得重复执行七栏目初始化 SQL。
- 七个正式栏目及已验证成功的 URL、入口、选择器和论坛子页发现逻辑属于受保护业务规则，修改前必须有具体证据和针对性回归测试。

## 采集接口统一契约

- 前端、Worker、Collector、GitHub Actions 和 D1 必须使用同一份字段定义、状态定义和校验逻辑；优先复用共享类型与校验函数，不在模块内复制互相独立的默认值。
- `articleLimit`/`imageLimit` 是业务数量提示；`articleLimitMode`/`imageLimitMode=auto` 表示动态发现当前期新增内容，不能把固定数量当作完成条件。
- `maxPages`、`maxRequests`、`maxArticles`、`maxImages`、`timeBudgetSeconds` 只作为扫描安全上限；触发上限必须返回 `partial` 并保存 `resumeState`，不能返回 `completed` 或 `no_update`。
- `completed` 只表示完整扫描并完成提交；`partial` 表示有有效进度但仍需续采；`no_update` 只表示已完成必要检查且确无新增；`failed`、`timeout`、`disabled`、`accepted` 必须按接口契约区分，不能用展示文字替代状态转换。
- 当前期以 Worker/D1 已生效的控制面状态为提交权威；任务绑定 `issue_epoch` 时，发现、下载、图片确认和入库前均不得绕过期号与 epoch 校验。北京时间日期转换必须使用统一 helper，不能直接截取 UTC 时间字符串。
- `rules_json`、`schedule_json`、`rules_version` 进入任务载荷时必须与 D1 配置和 Collector 实际解析规则一致；发现部署 bundle 与当前源码或协议不一致时，标记为部署漂移并停止宣称链路可用。

## 运行前部署一致性

- 检查后台、Worker、Collector 和 GitHub Actions 实际指向的环境及版本；现场 Worker Version、Deployment ID、Commit SHA 和构建产物无法对应时，不得启用调度或真实采集。
- 任何“后台显示正常但 Worker/Collector 使用另一套规则”的情况优先按协议不一致处理，先修复或重新部署经过验证的唯一版本，再恢复采集；不得通过修改数据库规则掩盖部署漂移。

## 来源、栏目与评论契约

- 来源是采集栏目的父级实体；每个普通栏目或评论栏目必须绑定有效 `source_id`，禁止产生孤儿栏目。
- 删除来源必须在现有安全删除门禁下同步处理所属栏目、规则、游标、评论、任务和运行记录；不能只隐藏导航。
- 后台采集导航必须从当前 D1 的来源/栏目关系动态生成，禁止把历史七栏目或金牛版 13 个栏目硬编码为业务入口。
- 前端、Worker、Collector 和 D1 对 `articleLimitMode`、`imageLimitMode`、Auto 安全上限、`partial/resume`、当前期和 `issue_epoch` 使用同一契约；Auto 达到安全上限只能进入 `partial`，不能伪装成 `completed` 或 `no_update`。
- 评论同步属于来源下的独立栏目，使用独立调度、增量游标、幂等键和退避。经真实 Preview 验收后由独立的 GitHub Actions 标准 Runner 执行采集；切换期间不得与 Worker 定时采集同一栏目。禁止补发过期任务、使用付费 Runner 或允许外部 PR 取得采集凭据。
- 评论优先使用来源接口提供的原生评论 ID；没有原生 ID 才使用指纹。只有 D1 写入成功后才推进游标，编辑正文、作者和点赞数应更新原记录。
- `SOURCE_ALLOWED_HTTPS_PORTS` 只能与精确的 `SOURCE_ALLOWED_HTTPS_HOSTS` 配对使用；不得因为允许一个端口而放开所有公网主机。

## 后台界面语言

- 面向用户的分类、状态、筛选选项、操作按钮和统计标题统一使用简体中文；数据库、API 和 Collector 内部枚举保持英文契约不变。
- 中文显示必须通过统一映射模块实现，禁止在各页面重复定义相同状态映射；原始错误代码和技术日志可在详情中保留。

- 新来源接入前先完成详情归属、当前期过滤、外站跳转和内容价值验证；不能把首页或整页静态内容保存为一篇文章。

## 动态 Multi-Agent 协作开发模式

后续复杂开发任务默认采用原生 Multi-Agent 多代理协作模式；简单任务可由主 Agent 直接完成，不强制创建子代理。

### 主 Agent 职责

- 理解用户需求并制定开发计划。
- 根据任务复杂度动态创建 2–6 个子代理，拆分并分配具体任务。
- 管理子代理进度，处理任务依赖和冲突。
- 检查代码质量、测试证据和实际功能行为。
- 合并经过审查的子代理交付物。
- 统一执行最终测试、验收和正式部署。
- 向用户提供完整、真实、可追溯的最终结果。

### 子 Agent 职责

- 只执行主 Agent 分配的具体开发任务。
- 在独立工作区，或在主 Agent 明确的文件范围内修改代码。
- 完成必要的本地测试并报告修改文件、测试结果和未解决问题。
- 验收不通过时，根据主 Agent 的反馈继续修复。
- 不得自行执行数据库迁移、线上写入、Git 主分支合并或正式部署。

### 协作规则

- 根据实际依赖动态创建和回收子代理，不预先固定职责代理。
- 能并行完成的任务尽量并行；共享文件或共享迁移存在冲突风险时改为串行。
- 使用独立工作区或明确文件修改范围，防止子代理互相覆盖和混入无关变更。
- 子代理完成后，主 Agent 必须审查其差异和测试证据；不得把子代理报告直接视为最终验收。
- 主 Agent 不重复执行已由子代理提供充分证据的工作，但必须统一执行最终回归和验收。
- 子代理不得使用旧 Worktree、旧快照或旧 bundle 覆盖正式开发目录。
- 数据库迁移、线上 D1/R2 写入、Secrets、Cron、Git 主分支合并及正式部署始终由主 Agent 统一负责，并继续遵守本文件已有的授权和环境门禁。
- 不在每个开发小阶段暂停等待用户确认；遇到权限扩大、Production、破坏性操作或不可逆线上写入时，必须暂停并请求确认。
- 只有实际功能、测试和版本追踪证据达到要求后，主 Agent 才能向用户报告完成。

