# 部署版本追踪

每次构建都必须从不可变 Git Commit 生成元数据，并在部署后补齐 Cloudflare 运行标识。缺少任何字段时写入 `null` 和 `missingEvidence`，不得猜测或用可变分支名代替。

## 必填字段

- 根仓库 `gitCommit` 与 `gitTreeSha`
- 根仓库源文件集合 `sourceTreeSha256`
- Collector checkout `collectorCheckoutSha`、`collectorGitTreeSha`、`collectorTreeSha256`
- 构建产物 `artifactSha256`
- `buildAt`（ISO 8601，记录 UTC；展示时可转换为 Asia/Shanghai）
- 目标环境与 Worker 名称
- Cloudflare `workerVersionId` 与 `deploymentId`
- GitHub Actions `actionsRunId`（如由 Actions 构建）
- 已应用迁移名称及文件 SHA-256 清单

## 生成方式

在仓库根目录执行：

```text
node scripts/create-build-metadata.mjs --artifact path/to/build-artifact.zip --out build/deployment-metadata.json
```

脚本会校验 Collector 布局只能唯一落在 `collector/` 或嵌套 `github-collector/`，并计算根提交、Git tree、Collector tree 和构建产物哈希。Worker Version、Deployment、环境和 Actions Run 通过受控环境变量传入；不得把 Token、Secret、Cookie 或 Authorization 头写入元数据。

## 发布后记录

部署完成后读取 Cloudflare 返回的 Worker Version ID 和 Deployment ID，写回同一发布记录，并保存构建产物哈希、测试结果和回滚版本。后台、Worker、Collector、GitHub Actions 与 D1 迁移必须引用同一条发布记录；无法验证的字段标记为未验证，不能宣称源码与线上版本已对应。

## Preview 绑定保护

Preview Worker 的统一部署入口是 `cloudflare/scripts/deploy-preview-protected.mjs`，`cloudflare/package.json` 的 `deploy` 和 `deploy:preview` 均指向该入口。脚本在调用 Wrangler 前通过 Cloudflare API 读取当前 Worker settings，只保留绑定名称和类型，不读取绑定值。

- 必须存在 `CLIENT_READ_TOKEN:secret_text`、`DB:d1` 和 `IMAGES_BUCKET:r2_bucket`。
- `CLIENT_READ_TOKEN` 为 `plain_text`、缺失或类型变化时，部署在上传前阻断；不得自动删除、转换或打印其值。
- 通过 Wrangler `--keep-vars` 保留用户在后台添加的普通变量；Wrangler 的 Secret 增量语义保留已有 Secret。
- 部署后再次读取绑定名称和类型，任何原有绑定丢失或类型变化都判定为失败。
- 部署前记录已有 Worker Version；部署后必须发现不同的新 Worker Version，并从 `wrangler deployments list --json` 找到对应 Deployment ID；未产生新版本、部署被取消或无法关联 Deployment 时，发布直接判定失败，不生成成功验收证据。
- 该入口固定 `wrangler.admin-preview.toml` 和 `lottery-data-center-preview`，不允许切换 Production。

部署脚本需要 `CLOUDFLARE_API_TOKEN` 仅用于绑定预检和部署后的绑定复核；脚本不会把该值或任何 Secret 写入报告。绑定回归测试使用名称/类型夹具，覆盖后台新增普通变量、新增 Secret、绑定删除和类型变化场景。
