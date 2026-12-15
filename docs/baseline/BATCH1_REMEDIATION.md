# Batch1 验收阻断项整改记录

本文件只记录第一批整合的验证工具、测试环境和非业务配置整改，不修改 Cloudflare/Collector 业务逻辑或历史迁移 SQL。

## 迁移比较口径

Windows 工作树在 `core.autocrlf=true` 时可能将 Git Blob 的 LF 物化为 CRLF。校验脚本保留原始工作树 SHA-256 作为证据，迁移不可变比较使用 UTF-8 文本规范化后的 SHA-256；文件名仍是不可变身份的一部分。Git Blob SHA-1 与原始文件 SHA-256 不混用。

## Collector 测试依赖

Cloudflare 的两个本地集成套件通过 `../../github-collector/collector/src/...` 引用独立 Collector Checkout。本批使用独立测试 Worktree `github-collector`，固定提交 `9a0ae661f78248294e871b728c0814405c575779`（包含 fixture client/catalog），不复制或覆盖 Canonical 的业务源码。CI 使用同一提交的第二个 checkout，保证 Windows 与 GitHub CI 路径一致。

## 调度计数诊断

`collection-management.test.ts` 的失败为期望 1、实际 2。一个记录来自手动运行接口写入的手动窗口证据，另一个来自动态调度器写入的 `dynamic:<date>...` 窗口证据；第二次动态调度返回 0，未发现重复动态任务。测试查询已限定 `window_key LIKE 'dynamic:%'`，仅验证动态调度记录。

测试中的手动限额断言原先会访问真实开奖 API，导致测试期号 341 被线上当前期覆盖为 347。测试现在用 503 的本地 fetch stub 明确模拟“期号接口不可用”，验证 local fallback 和显式测试输入，不访问外部网络。

## no_update 测试缺口

候选版本的 `collection-publication.ts` 已实现“文章既未新增也未更新时写入 `no_update`”的行为，但现有 Cloudflare 测试套件没有覆盖该完整行为的专门测试。基线断言现在验证真实业务分支和现有重复/超时测试，不再把某个管理测试文件是否包含字符串冒充行为覆盖；该 no_update 行为测试缺口保留在最终报告中。
