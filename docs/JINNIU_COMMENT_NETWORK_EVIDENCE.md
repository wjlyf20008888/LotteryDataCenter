# 金牛版评论接口网络证据

检查时间：2026-12-16（北京时间）
页面：`https://wuujou.8onmt-kne3l-yqdoqc.cyou:17466/pinglun.html`

## 已确认

内置浏览器打开页面后实际看到评论组件、总数约 `39642`、分页约 `1322` 页、排序“最新/最早/最热”、昵称字段 `commentSearchKeyword`、正文字段 `commentMsgSearch`、容器 `#lgyPl_v2_id` 和评论节点 `.ecomment`。

页面内联初始化为 `lgyPl_v2.init(67, 0, ...)`，并加载 `main42.js` 评论组件。组件源码实际定义的读取请求为：

```text
{server}record.html?callback=?&orderby={plid|saytime|hot}
  &id=67&page={page}&lastid={lastid}&last_top={last_top}
  &key_word={nickname}&key_msg_word={body}&classid=0&id2=
```

首页请求省略 `page/lastid/last_top`；翻页携带上一页最后一条的 `id` 和 `top`；排序使用 `plid`、`saytime`、`hot`；昵称和正文搜索分别填入 `key_word`、`key_msg_word`。

返回值是 JSONP，形态为 `callback({...})`，关键字段为：

- `total`：评论总数。
- `page`、`page_total`：当前页和总页数。
- `data[]`：评论记录。
- `data[].id`：原生评论 ID，当前实现优先使用该字段做幂等身份。
- `data[].username`、`data[].time`、`data[].content`、`data[].top`、`data[].images`：作者、Unix 时间、正文 HTML、点赞数、图片数组。
- `reference_data[]`：回复/引用信息；当前隔离实现按 `id` 建立 `collection_comments.reply_to_id` 关系。

页面不会把评论 API 固定写死在本站域名；页面配置先给出服务候选列表，组件逐个探测可用服务并使用 `{server}com/record.html`。本分支的 Worker 同样先读取页面配置、从页面列出的 HTTPS 服务中选择可用服务，再访问 `record.html`，没有把某一个外部服务域名硬编码为唯一依赖。

## 证据边界

内置浏览器的 Network hook 在本次会话中反复超时，未取得浏览器 Network 面板导出的单条请求日志；因此不把浏览器 hook 结果冒充为已捕获。上面的接口路径、参数和 JSONP 结构来自页面实际加载的 `main42.js` 代码，并以同一接口的只读 HTTP 响应验证了返回字段。

## 采集设计对应关系

- 不轮询 1322 页：默认读取最新评论页并保持少量重叠页。
- 使用 `data[].id` 作为 `native-id`；没有 ID 时才使用作者、时间、正文指纹。
- 只有评论写入成功后才推进 `comment_sync_state.cursor_json`。
- `like_count`、正文和作者使用 UPSERT 更新。
- `reference_data[]` 的回复和正文 `img[data-src]` 已解析；当前同步器会把能匹配到已有 D1 `images.source_url` 的图片建立 `comment_images` 关联，但不会在本轮直接下载新字节到 R2。
- 页面外围广告链接不作为评论数据；分类和屏蔽规则在入库前执行，但仍保留必要的过滤原因以便后台复核。
- 轮询由 Worker 内部调度函数承载，不创建 GitHub Actions 任务；当前环境变量默认关闭，未启动线上轮询。
