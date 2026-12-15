# Preview D1 迁移漂移分析

审查时间：2026-12-12 22:40（Asia/Shanghai）。本报告只读，不执行迁移、回滚、改名或数据修复。

## 发现

Preview `lottery-data-admin-cpu-preview` 实际迁移记录包含：

```text
0001_init.sql
0002_task_source_article_id.sql
0003_task_category.sql
0004_published_content_views.sql
0005_admin_auth.sql
0006_collection_execution.sql
0007_image_upload_ledger.sql
0008_multi_source_management.sql
0009_collector_dispatches.sql
0010_collector_dispatch_recovery.sql
0011_fixture_collection.sql
0012_collection_control_plane.sql
0013_dispatch_status_tracking.sql
0014_collection_control_settings.sql
0013_auto_collection_modes.sql
0014_remove_article_review_and_add_collection_cleanup.sql
0015_forum_issue_identity.sql
```

干净 `origin/main=8ff470e...` 的迁移文件包含前述公共迁移，但不包含 `0014_remove_article_review_and_add_collection_cleanup.sql`；当前本地根目录也不包含该文件。该文件在 Git 历史中没有可供当前 checkout 直接复现的提交记录，但 Preview D1 的 applied_at 为 `2026-12-12 07:42:36`。

## 结构影响

Preview 当前 schema 仍可读到 `articles.review_status`，同时应用了一个名称暗示移除审核状态并增加清理能力的迁移。这说明“迁移名称、实际 schema 和 main 文件集合”没有形成可复现链路，不能根据文件名推断业务状态已经移除。

## 结论

这是**迁移来源漂移**，不是可以通过重跑旧 SQL 解决的普通缺失文件。直接补文件、重命名、修改 `d1_migrations` 或回滚都可能破坏既有数据。

## 安全修复方案（待批准）

1. 从 Preview 读取该迁移实际 SQL 的可信来源和 schema diff，先建立脱敏副本及 SHA-256。
2. 对比 `origin/main` 当前 schema、Preview schema、迁移历史和应用代码实际查询，列出新增列/索引/约束及数据影响。
3. 确认该迁移是否已通过某个历史 Worktree 或未推送分支应用；不要仅凭文件名认领来源。
4. 若需要纳入 main，使用新的、唯一编号的前向迁移或经过批准的迁移归档，不改写已应用记录。
5. 在隔离 D1 复现并执行 schema/data integrity 测试后，才考虑 Preview 修复。
6. Production 迁移必须另行审批；本阶段不做任何迁移。

## 2026-12-13 Worktree 反向核对

本次只读扫描了根仓库的 6 个 Git Worktree，没有改名、补号、执行 SQL 或修改 D1：

| 来源 | HEAD | 迁移冲突证据 |
|---|---|---|
| D:\LotteryDataCenter | 15628b1 | 0001–0013_auto_collection_modes；缺少 0014_remove_article_review_and_add_collection_cleanup |
| d81-release | 6acdb5c | 0001–0012 |
| d82-dispatch-status | 889804b | 0001–0014_collection_control_settings |
| d90-forum-index-fix | 7bf138e | 0013_auto_collection_modes 与 0013_dispatch_status_tracking 重复 |
| lottery-auto-preview | c346ca4 | 0013 重复，且同时存在 0014_collection_control_settings 与 0014_remove_article_review_and_add_collection_cleanup |
| task-cleanup-repair | 8ff470e | 与 origin/main 同 SHA，但 origin/main 自身也包含两个 0013 文件 |

结论：重复编号不是单一旧 Worktree 的孤立问题；origin/main、多个 Worktree 和 Preview 已应用历史之间同时存在编号/名称漂移。后续只能先建立“已应用迁移 -> 原始 SQL SHA-256 -> 规范归档名”的映射，再使用新的唯一前向迁移。不能通过删除、改名或覆盖已有迁移消除冲突。

