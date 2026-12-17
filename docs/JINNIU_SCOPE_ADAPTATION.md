# 金牛版来源站最终接入范围与隔离适配

检查对象：`https://wuujou.8onmt-kne3l-yqdoqc.cyou:17466/`
代码分支：`codex/batch3-jinniu-scope`
检查时间：2026-12-16（北京时间）

本分支已完成隔离实现、测试与 Preview 0019 迁移；来源配置、真实采集和长期自动调度仍按本次上线验收顺序执行。

## 结论

- 普通候选：12 个，其中 7 个直接候选、5 个必须过滤后才能验收。
- 暂不接入：7 个；没有创建正式采集配置。
- 多说评论：恢复为独立候选，但不是普通文章任务，也不创建高频 GitHub Actions 任务。
- 站点使用 HTTPS 非默认端口 `17466`。Preview Wrangler 配置已加入 `SOURCE_ALLOWED_HTTPS_PORTS=17466` 与 `SOURCE_ALLOWED_HTTPS_HOSTS=wuujou.8onmt-kne3l-yqdoqc.cyou` 的精确配对，不能只凭端口对所有主机放行。

## 普通栏目范围

| 栏目 | 模式 | 首页 section | 代表性内容证据 | 过滤/接入要求 |
|---|---|---|---|---|
| 挂牌解析 | 直接候选 | `#top_10` | `/topic/160693.html`：349 期解析正文，混有历史期 | 当前期块、广告节点、重复内容 |
| 金牛秘报 | 直接候选 | `#top_11` | `/topic/216309.html`：349 期正一特与表格 | 当前期块、历史结果 |
| 高手资料 | 直接候选 | `#top_12` | `/topic/617702.html`：高手帖349期、号码/生肖字段 | 当前期、外站详情、重复贴 |
| 平码专区 | 直接候选 | `#top_13` | `/topic/250945.html`：349期二中二分组 | 当前期与结构化字段 |
| 长沙淼哥 | 直接候选 | `#top_1` | `/topic/133200.html`：349 期可读正文 | 当前期块、历史期 |
| 大神公式 | 直接候选 | `#top_15` | `/topic/160287.html`：逐期公式，349 期可读 | 当前期、重复公式 |
| 东南漫画 | 直接候选 | `#top_2` | `/topic/583198.html`：349期漫画/正文及图片入口 | 当前期、图片顺序、广告 |
| 幽默视频 | 过滤候选 | `#top_18` | `/topic/160864.html`：349期文字样本 | 仅保留本站正文；视频资源另行识别，不把栏目名当视频 |
| 看图找特 | 过滤候选 | `#top_5` | `/topic/205460.html`：349期绝杀一头 | 分离全年入口、当前期、图集 |
| 红字解析 | 过滤候选 | `#top_4` | V2 证据为首页静态当前块，未确认独立详情 | 需要静态块适配；未直接启用为详情采集 |
| 传真三肖 | 过滤候选 | `#top_14` | V2 证据为同源静态三行中特，另有图库入口 | 仅同源静态块；外图库排除 |
| 无错杀料 | 过滤候选 | `#top_21` | `/topic/220981.html`：349期绝杀一头 | 分离图集、广告、历史期 |

这些数量来自已有页面证据和代表性打开结果，不等于一次完整全站验收。正式启用前仍需对当期候选逐项运行 Collector fixture/隔离来源测试；未知期号和最终地址不满足条件时跳过。

## 暂不接入

一语中特、精选平特、三期计划、二字经解、正版图库、正版玄机、冷肖冷码保持排除。原因分别包括诗句/空泛内容、外部图库详情、计划说明、无独立实质详情、外站图库依赖、当前期 `？00` 占位、统计/历史资料混排。没有创建正式 D1 配置。

## 普通栏目规则

新增 `collector/src/parsing/jinniu-rules.ts` 提供非激活模板：

- 首页统一使用 `listScopeSelector` 限定 section，再发现 `/topic/` 同站链接。
- `siteHost` + `contentPolicy=current-lottery` 限定最终详情页仍为本站。
- `articleLimitMode=imageLimitMode=auto`；`maxPages/maxRequests/maxArticles/maxImages/timeBudgetSeconds` 仅是安全上限。
- 复用现有 current issue、图片下载、幂等、partial/resume 和 R2 上传链路。
- 内容过滤是结构化的：切出当前期块，拒绝外站最终页、空正文、`？00/00` 占位、广告-only、没有彩票结构信号的页面；不解释诗句、不推算号码。

## 多说评论专项

内置浏览器实际打开 `/pinglun.html` 的结果：

- 页面同源地址实际渲染 `#lgyPl_v2_id`；可见评论总数约 `39642`，分页显示到 `1322` 页。
- 有“最新/最早/最热”、昵称搜索 `commentSearchKeyword`、正文搜索 `commentMsgSearch` 和搜索按钮。
- 真实评论节点为 `.ecomment`，作者/时间/正文分别为 `.ecommentauthor`、`.ecommenttime`、`.ecommentcontent`。
- 页面外围存在大量外链推广；解析器只读取 `#lgyPl_v2_id .ecomment`，不会把外围外链当评论。
- 页面内联初始化显示 `lgyPl_v2.init`、`site_id1=67`，并加载外部评论组件脚本。外部组件是评论实现依赖，不是文章详情跳转；来源页面本身仍是唯一采集入口。

新增 `collector/src/comments/jinniu-comments.ts`，并补充 Worker/D1 评论实现：

- 支持 currentIssue、nicknameQuery、watchlist、blocklist、include/exclude keywords。
- 返回 `current-lottery/historical/conversation/advertisement/unknown` 分类。
- Collector 离线解析器保留指纹游标；Worker 优先使用真实 `record.html` JSONP 的 `data[].id` 作为 `native-id`，无 ID 时才使用作者、时间、正文指纹。正文、点赞数和作者可 UPSERT 更新。
- Worker 解析 `reference_data[]` 并在 `collection_comments.reply_to_id` 建立回复关系；同时读取正文 `img` 的 `src/data-src` URL。
- 用独立 `JinniuCommentCursor` 保存页游标和最后一个 commentKey；轮询契约不创建 GitHub Actions 任务。
- 新增 `cloudflare/migrations/0019_jinniu_comments.sql`：评论、图片关联、增量游标、筛选规则、关注/屏蔽名单和运行记录表；新增 `cloudflare/src/jinniu-comment-sync.ts` 与 `comment-scheduler.ts`。环境变量 `COMMENT_SYNC_ENABLED` 默认未开启，因此不声称已经上线高频评论采集。
- 评论同步器现在复用文章图片存储链路下载新字节，执行类型/大小/来源校验、SHA-256 去重、R2 写入、D1 `images` 与 `comment_images` 关联；图片失败保留评论、不推进游标，并返回 `partial/backoff` 等待重试。生命周期孤儿清理会保留仍被评论引用的图片。

## 验证结果

- Collector TypeScript：通过。
- Collector Build：通过。
- Collector 全量测试：`66/66 PASS`（包含本次金牛版规则、静态块、评论和过滤测试）。
- Cloudflare TypeScript：通过。
- 金牛版/动态导航/评论图片定向测试：通过；评论图片字节、R2 对象和 D1 关联有专门测试。
- Cloudflare 隔离全量：`33/33` 文件通过；其中 I4 测试夹具改为按当前北京时间生成同日开奖时间，避免 Node 固定历史时间与 D1 `datetime('now')` 产生假失败，原业务断言未弱化。
- Preview D1：已从 `d648ac78-5e57-44b8-9e08-d275d9a58104` 完成缺失的 `0019_jinniu_comments.sql`；迁移后评论相关六表存在，现有业务数据数量保持为来源/栏目/文章/图片/任务/Run/ledger/评论均为 0。
- 真实采集/Dispatch/自动调度：未执行。

## 尚未完成的上线前条件

1. 需要部署前核对并记录 Preview Worker 采用本分支 Wrangler 变量 `SOURCE_ALLOWED_HTTPS_PORTS=17466`、精确主机白名单和评论图片 CDN 白名单。
2. 红字解析、传真三肖已经有“按静态内容块生成独立文章”的离线适配器和测试；真实来源接入前仍需用当期页面 fixture 核对实际 block selector，不能把整页保存为一篇文章。
3. 多说评论的 D1 表、JSONP 接口同步器、回复关系、UPSERT/游标/筛选、图片 R2 链路和 Worker 内部调度代码已实现并通过隔离测试；`COMMENT_SYNC_ENABLED` 仍保持关闭，真实评论入库验收尚未执行。
4. 12 个普通栏目尚未写入 Preview，也未进行真实当前期采集验收。
