# 五行历史映射证据清单

## 结论

找到 V6.1 历史备份中的纳音算法及 2026、2027 验收表。两者逐号一致，但没有证据将该算法绑定到本项目的具体采集来源、期号或生效日期。当前 V6.1 又明确取消五行。故本次不新增可用于正式核对的五行映射，不改变现有待核状态。以下历史结果仅说明旧程序的行为。

## 证据

| 来源 | 观察 | 可证明的范围 |
|---|---|---|
| 本仓库 Git 全部本地引用 | `git log --all -S '五行' -- .`；重点核查 `0c7ee49`、`4ac7bed`、`15fb42e`。0029 的 `builtin.五行` 为 annual、pending_review、禁用；0030 的 2026 参考值不含五行。 | 分类与待核状态；没有已核验的号码映射。 |
| `D:\LotteryManager_V6.1\src\LotteryManager.V6_1.Domain\NumberAttributes.cs` | 当前引擎无 FiveElement / GetFiveElement。SHA-256 `2D943FB47FA3981C66C9B335E52D241C81813D2CCA9BC2A89BFF95EDEDB6B2B1`。 | 当前实现不含五行。 |
| `D:\LotteryManager_V6.1\fixtures\attributes_2026.csv` | 49 行，表头无五行。SHA-256 `567CDBF8335E9AACEBCFE399D472AB113776F50281288E49F9719465A605D3BC`。 | 不能从生肖、波色等字段推得五行。 |
| `D:\LotteryManager_V6.1\docs\01_项目范围.md`；同目录的历史备份范围文档 | 当前范围明确取消五行；20261210-net462-baseline 的 QUESTIONS.md 也记录五行不纳入项目。 | 当前项目范围不能作为五行来源。 |
| `D:\LotteryManager_V6.1-backups\net462-auto-balance-before-r37-20261221-174544\src\LotteryManager.V6_1.Domain\NumberAttributes.cs` | 第 49 行起为 30 组纳音；第 160–168 行以 `year-number+1` 对 1984 甲子取模，按相邻两年取组。SHA-256 `56FFA78E6496324EF767669714764D6A0E9C624A5D59DB562FC9B0356B242337`。 | 可重现旧程序算法；代码没有标明采集来源或期号边界。 |
| 同一备份的 `tests\LotteryManager.V6_1.Tests\SpecialPlayTests.cs` | 第 11–30 行列出 2026、2027 验收表，第 163 行起比较分组。SHA-256 `D0AE1E55E3AC2930AE45730EDFF890A54BEDC73E2E4F5BA574B5ECA35B202217`。 | 旧程序的测试期望，不是目标来源的独立原始资料。 |
| V6.1 历史备份其余副本 | 14 份 NumberAttributes.cs 中 12 份为上述同一含五行哈希；12 份 SpecialPlayTests.cs 同一哈希。14 份 2026 CSV 同一哈希，均无五行列。 | 重复副本不是独立佐证。 |
| `D:\LotteryDataCenter-backups\preview-rule-catalog-before-release.csv` | 18 条目录中一条五行，annual、pending_review、禁用。 | 目录名称不构成号码规则。 |
| `D:\LotteryDataCenter-backups\preview-play-rules-before-release.csv` | 303 条玩法统计中 25 条五行，均 pending_review，ready_count 合计 0。 | 玩法识别统计不是号码映射。 |
| `D:\LotteryDataCenter-backups` 与 `D:\LotteryDataCenter-closure-backups` 下的 Preview SQL 快照 | 读取 13 份含规则目录的根目录 SQL 快照，仅在隔离内存 SQLite 导入规则目录和值的 INSERT；各份五行目录均 pending_review、禁用，五行规则值均 0。未执行其他 SQL。 | 快照中未找到可追溯的五行号码值。 |
| `D:\LotteryDataCenter-closure-backups\rule-sample-audit-20261229.csv` | 49 行汇总中没有 gameplay 等于五行的行。 | 样本汇总不能提供五行映射。 |

### 已检查的 SQL 快照文件

`D:\LotteryDataCenter-backups`：

- `preview-before-0031-20261228.sql`、`preview-before-0032-20261228.sql`
- `preview-before-0034-0035-20261228.sql`、`preview-before-0036-0037-20261228.sql`
- `preview-before-0038-0039-20261228.sql`、`preview-before-0040-20261228.sql`
- `preview-before-27b0086-20261229.sql`、`preview-before-final-0037-0038-20261228.sql`
- `preview-final-8b22cd7.sql`、`preview-release-0036-0037-20261228-1515.sql`
- `preview-unified-before-20261228.sql`

`D:\LotteryDataCenter-closure-backups`：

- `preview-before-deployment.sql`、`preview-before-merge-20261228-212018.sql`

## 一致性检查

从历史 C# 文件读取 30 项纳音序列，按旧函数的模运算重算 01–49，与专属测试中的两个显式验收表比较。此处为静态重算，未执行 C# 测试：

| 年份 | 不重复号码 | 不一致 | 金 / 木 / 水 / 火 / 土数量 |
|---|---:|---:|---|
| 2026 | 49 | 0 | 10 / 10 / 9 / 12 / 8 |
| 2027 | 49 | 0 | 10 / 10 / 10 / 11 / 8 |

计算：`index = ((year - number + 1 - 1984) mod 60 + 60) mod 60`，读取 `NaYinElements[floor(index/2)]`。此计算只复核旧备份，不代表来源采用该约定。没有从 2026 推断目标来源的 2027 生效边界，也未验证其他年份。

## 待核与恢复条件

需取得目标来源的原始年度号码表或有明确来源、适用年份及生效期号/日期的规则说明；确认五组覆盖 01–49、每号仅出现一次，并与来源原文逐号核对。若来源之间不同，分别保存来源与生效范围。没有这些证据时保持待核，不以文章预测、规则名称或旧代码替代来源证明。

## 工作区边界

调查时当前 HEAD 与本地 origin/main 均为 `15fb42e07b722639644a41bfeaa29ca003b253f4`。当前工作树有其他代理修改及未解决冲突；`audit-worktrees.mjs` 发现多个迁移冲突且部分工作树不可访问，不能据此选定开发基线。本次只新增本清单，未修改共享代码、迁移或数据，未部署、未线上写入。
