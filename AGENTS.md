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
- 部署前必须明确 Git Commit、构建产物标识、Worker Version、目标环境和回滚点。
- 不允许用可变 `main` 名称替代不可变 Commit SHA 作为发布证据。
- 只有在版本关联、测试和环境隔离均有证据时才能进入发布流程。
- 版本关联至少记录根 Commit SHA、Source tree SHA-256、Collector checkout SHA/tree hash、构建产物 SHA-256、Worker Version ID、Deployment ID 和环境；取不到的字段写明未验证，不得猜测。

## 基线门禁

- scripts/verify-baseline.mjs 只检查当前 checkout：必须能够验证 origin/main、当前提交范围、工作区改动、删除文件、部署文件允许列表、全量文本敏感内容和当前迁移命名；不得依赖用户电脑上的其他 Worktree。
- `scripts/verify-baseline.mjs --mode=freeze` 用于第一阶段冻结审查，只允许 Phase 1 allowlist；`--mode=ci-merge` 用于 GitHub 合并门禁，允许正常开发文件但仍强制差异、Secrets、迁移和部署安全检查；`--mode=development` 用于本地正常开发并保留同样的安全检查。多 Worktree、嵌套仓库和跨 Worktree 迁移冲突只由 `scripts/audit-worktrees.mjs` 诊断。
- 迁移文件按已应用历史视为不可变资产；身份是完整文件名加 SHA-256。已知历史重复前缀只警告并保留待处理状态；新增重复前缀、修改已应用内容或未批准删除必须阻断。

## 数据与状态保护

- Task、Dispatch、Collector Run 和业务提交状态必须独立保存，迟到状态不得覆盖更可信的成功结果。
- 文章必须能追踪到来源、栏目、期号和归档日期；幂等键和 Ledger 不得被绕过。
- 文章、图片、图集和 R2 对象的删除必须经过明确授权和安全校验。
- 任何不确定的来源期号都必须标记为未确认，不得默认当前期或历史期。

