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
