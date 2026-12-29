# 2026 五行候选核验

基线 `d609b71c1fbbf9ec470257ec1855b28a9590e9cd`。结论为 **49 个号码与旧版纳音算法及验收表一致，目标来源和生效范围仍未确认**。候选仅供人工核对，保持 `pending_review`、禁用，不据此启用或覆盖配置。

## 逐号证据

- `D:\LotteryManager_V6.1-backups\net462-auto-balance-before-r37-20261221-174544` 下的 `src/LotteryManager.V6_1.Domain/NumberAttributes.cs`，SHA-256 `56FFA78E6496324EF767669714764D6A0E9C624A5D59DB562FC9B0356B242337`。旧函数以 `year - number + 1` 相对 1984 取模 60，再以整数除 2 索引 30 组纳音。
- 同一备份的 `tests/LotteryManager.V6_1.Tests/SpecialPlayTests.cs`，SHA-256 `D0AE1E55E3AC2930AE45730EDFF890A54BEDC73E2E4F5BA574B5ECA35B202217`，列出 2026 验收分组。独立读取旧算法和该表，并执行当前 `getHistoricalNaYinCandidate(2026)`，三者逐号比较，49 个唯一号码，0 处不一致。

| 五行 | 2026 候选号码 |
| --- | --- |
| 金 | 04、05、12、13、26、27、34、35、42、43 |
| 木 | 08、09、16、17、24、25、38、39、46、47 |
| 水 | 01、14、15、22、23、30、31、44、45 |
| 火 | 02、03、10、11、18、19、32、33、40、41、48、49 |
| 土 | 06、07、20、21、28、29、36、37 |

## 适用性与边界

- 当前 `D:\LotteryManager_V6.1\src\LotteryManager.V6_1.Domain\NumberAttributes.cs`（SHA-256 `2D943FB47FA3981C66C9B335E52D241C81813D2CCA9BC2A89BFF95EDEDB6B2B1`）不含五行实现。`fixtures/attributes_2026.csv`（SHA-256 `567CDBF8335E9AACEBCFE399D472AB113776F50281288E49F9719465A605D3BC`）覆盖 49 号但无五行列。当前 `docs/01_项目范围.md` 明确取消五行。旧验收表与算法来自同一项目，不能证明采集来源采用该规则。
- 本仓库 `f20be75` 引入候选与显式导入；`0030_lotterymanager_verified_number_attributes_2026.sql` 的基准不包含五行。现有历史证据清单 `five-elements-history-evidence-20261230.md` 记录了相同限制。另对两个本地备份目录的 13 份 `preview-*.sql` 快照，仅将规则目录和值表导入内存 SQLite 检查，五行目录均为 annual、待核、禁用，五行值均为 0。快照不能证明当前线上配置。
- Git 历史 `0c7ee49` 的 `0029` 将五行建为 annual、pending_review、禁用；本地备份中 12 份算法文件和 12 份测试与上述哈希相同，属于副本，不能算独立来源。当前 V6.1 范围仅新澳门六合彩特码资料，不能据此认定目标采集栏目适用五行。
- 未找到目标来源标识、2026 年首末适用期号或起止日期。年份标签不能证明从第 1 期或 1 月 1 日生效，也不能证明全年有效。需取得对应来源的原始年度表及生效期号或日期，逐号核对并人工记录范围后再决定是否启用。

## 配置保护

当前候选返回禁用、待核，来源与边界均未确认。现有显式导入要求目录待核且禁用、所选年度无值；其他年度仅允许该机制生成且未经修改的完整候选。导入写入待核值，来源标识和期号/日期边界留空。已有人工配置不应被历史候选替换。本次未执行导入、启用或线上写入，未修改迁移。

指定 checkout 起始时干净，HEAD 与本地 `origin/main` 均为上述基线。跨 Worktree 审计返回 1，报告 2 组迁移冲突及 9 个错误；未采用其他工作树。结束时发现 `article-organizer-rule-recognition.ts` 和 `lottery-verification-rules.test.ts` 有并发改动，本次未修改或还原这两个文件。
