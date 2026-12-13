# 已确认 Bug 与设计风险历史

记录时间：2026-12-12。状态只使用：`OPEN`、`PARTIAL`、`UNVERIFIED`、`FIXED_WITH_EVIDENCE`。本阶段不修复下列业务问题。

| 编号 | 首次发现 | 影响模块 | 证据 | 当前状态 | 相关 Commit / Worker | 回归验证 | 是否已验证修复 |
|---|---|---|---|---|---|---|---|
| BUG-001 | 2026-12-12 | 动态调度 | Preview D1 `auto_scheduler=0`，代码会提前返回 | OPEN | Worker `f0aa5961...`；`scheduler.ts` | 现有 scheduler tests；线上仍关闭 | 否 |
| BUG-002 | 2026-12-12 | Dispatch/Task 状态 | Task 166 succeeded，但 `collector:166` dispatch timeout，GitHub completed | OPEN | `42e21c94...`；Worker `f0aa5961...` | dispatch tests 未覆盖迟到成功 | 否 |
| BUG-003 | 2026-12-12 | 文章归属/清理 | source=2 的 107 篇文章 `category_id=NULL`、`archive_date=NULL` | OPEN | `collector-api.ts:653-657` | 无线上历史数据修复验证 | 否 |
| BUG-004 | 2026-12-12 | D1 迁移 | Preview 已应用 `0014_remove_article_review_and_add_collection_cleanup.sql`，main 和本地缺失 | OPEN | D1 applied 2026-12-12 07:42:36Z | 仅做只读比对 | 否 |
| BUG-005 | 历史运行 | 精华帖子 | 固定入口曾 no_update，normalized root index 的 Task 166 成功并提交 36 篇 | PARTIAL | `7bf138e`、`81a5394` | 有手动成功；自动稳定性未验证 | 否 |
| BUG-006 | 历史运行 | 高手精帖 | 当前配置 `gsb.aspx?id=5261`，历史 Task payload 使用 5262；Task 165 no_update | OPEN | Worker `f0aa5961...` | parser tests；无稳定线上成功 | 否 |
| BUG-007 | 历史审查 | 管理后台 | CSP 没有 `connect-src`，脚本使用 admin API fetch | OPEN | `admin-view.ts:42-46,461-500` | 无真实登录页面 fetch 验证 | 否 |
| BUG-008 | 历史审查 | 调度范围 | D1 同时存在七栏、xinsui-48 和 fixture；动态选择未证明严格白名单 | OPEN | `collection-schedule.ts:112-183` | 有调度单测；无实时白名单验收 | 否 |
| BUG-009 | 历史审查 | Scheduler | legacy categories 与 dynamic columns 代码并存 | UNVERIFIED | `scheduler.ts:8-60` | 未同时开启验证 | 否 |
| BUG-010 | 历史审查 | Forum 分页 | registry maxPages=1 与 schedule safety maxPages=20 并存 | UNVERIFIED | collector rules / D1 schedule JSON | 有 parser tests，无完整多页实采 | 否 |
| BUG-011 | 历史审查 | 审核状态 | D1 articles 仍为 `pending_review`，页面仍显示审核状态 | OPEN | `admin-view.ts:181-185,286+` | 无“去掉审核”的完整迁移证据 | 否 |
| BUG-012 | 历史审查 | 版本追踪 | Cloudflare deployment Source Unknown，不能映射 Git Commit | OPEN | Worker `f0aa5961...` | 无 bundle/commit manifest | 否 |

## 处理规则

- 本文件中 OPEN/PARTIAL/UNVERIFIED 项不得在后续报告中写成已解决。
- 修复必须增加针对性回归测试，并记录修改前后 Commit、Worker Version、数据库迁移和真实运行证据。
- 若问题需要改 D1/R2、Secrets、Cron 或 Production，必须单独取得授权。

