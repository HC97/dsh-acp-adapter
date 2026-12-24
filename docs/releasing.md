# 发布与回退

## 开发分支

在 `HC97/dsh-acp-adapter` 的 `feature` 分支开发和验证功能、修复及发布准备。日常 PR 以 `feature` 为目标，验证通过后向本仓库的 `main` 提交合并请求。构建基线由 `package.json` 的 `devDependencies["@deepseek-ai/dsh"]` 指定。

仅改文档时保留当前版本，无需打标签或运行发布工作流。文档 PR 同样遵守上述分支范围。

## 版本与兼容范围

适配器从 `0.4.0-rc.1` 起独立采用 SemVer。按插件自身的功能和兼容性变更递增版本，Git 标签使用 `v<插件版本>`，带预发布标识的版本在 GitHub 上标为预发布。宿主升级不会自动扩大已发布包的兼容范围。即使只扩大宿主范围，也要发布新的插件版本，保留原包和标签。

- 构建、类型生成和源码回归使用精确的 DSH 开发依赖，所有 DSH 开发包版本一致。更新基线时同步更新锁文件，检查客户端平台模块和会话格式。
- 运行范围由 `engines.dsh` 声明。用 `||` 分隔具体的已测版本，包含构建基线。先在候选分支填入待测集合，运行 `pnpm sync:host-peers` 同步现有 DSH 可选 peer。该命令保留其他依赖和开发版本。缺少的版本、重复项和开放范围会被拒绝。
- 运行[已发布宿主兼容性矩阵](../test/e2e/README.md#已发布宿主兼容性矩阵)。各版本须通过同一包的安装和启动、真实网关、浏览器控件、模拟 ACP 工具调用、重启恢复与卸载验证。若宿主接口变更涉及数据迁移，另做旧会话升级和误降级测试。未通过的宿主不能加入支持列表。

## 发布到 GitHub Releases

本仓库只通过 GitHub Releases 分发。保留插件原有包标识，避免已有配置指向另一个插件。清单中的 `private: true` 防止意外发布到 npm。`npm pack` 负责制作本地安装包，宿主依赖和历史升级测试仍使用已有的公开依赖。

1. 在 `feature` 更新插件版本、[更新记录](../CHANGELOG.md)、两份 README 和插件详情。记录实际测试范围。通过 PR 合入 `main`，等待合并提交的 push CI 成功。
2. 仓库所有者使用已登录且可查看规则的 GitHub CLI 核对 `HC97/dsh-acp-adapter`。将 `$tag` 设置为 `v<插件版本>`，`$sha` 设置为远端 `main` 最新提交的完整 SHA。运行 `node scripts/check-release-tag.ts preflight "$tag" "$sha"`，核对版本、CI、标签未占用和保护规则。
3. 仅为已经核实的提交创建并向 `origin` 推送该标签。仅所有者可以创建 `v*` 标签，禁止更新和删除。推送后运行 `node scripts/check-release-tag.ts audit "$tag" "$sha"` 核对创建记录。禁止移动标签。
4. [发布工作流](../.github/workflows/publish.yml) 由标签触发。手动补跑同样要选择该标签。工作流冻结目录快照，运行完整打包检查、记录摘要并用同一包验证支持的 DSH 版本。发布任务验证仓库、标签、提交、main 的 CI 结果、包内清单和 SHA-256。
5. 在 GitHub Release 草稿中上传 `.tgz` 和 `.tgz.sha256`，回读核对后公开。预发布标签生成预发布版本。在匹配的 DSH 上按 [README](../README.md#安装与更新) 验证实际下载包。GitHub 自动提供的源代码归档不包含构建结果。

### 失败恢复

保留原工作流和测试通过的产物。优先只重跑失败任务。重试会核对草稿内容和已有资产，发现冲突会停止。已发布版本只校验，不替换资产。若实际交付内容需要改变，递增版本重新执行。不要将不同构建的安装包和摘要混用。

## Agent 目录快照

完整目录快照仅用作构建输入。安装包保留 Codex 预设和版本对照，运行时不联网刷新。发布前的 Registry 同步只有完整验证通过才替换本次构建输入。网络或校验失败时沿用该标签中的已验证快照。实际使用的 JSON、哈希和报告保存在 `release-registry-snapshot` CI artifact，工作流重试应复用它。同步成功可能改变包内容却不回写 Git tag，因此复现发行须使用归档快照或实际发布 tarball，不能只 checkout 标签。

如需离线演练同一次运行的快照复用，在 [Manual checks](../.github/workflows/manual-checks.yml) 勾选 `registry_checkpoint`，首次成功后重跑该任务。

要更新仓库里的回退基线，手动运行 [registry sync 工作流](../.github/workflows/registry-sync.yml)，检查 `registry-snapshot-for-review` 的报告，只将成功验证的两个 JSON 通过普通 PR 放回 `assets/registry/`。`fallback` 结果不代表新目录。目录快照校验也不等于逐个 Agent 的运行验收。

同步报告只核对两个预设的图标。查看[图标来源](../assets/agent-icons/sources.json)和[授权说明](../assets/agent-icons/NOTICE.md)，核实固定 ACP CDN 地址、内容摘要和对应产品。

复核小尺寸、深浅色和产品标识。确认变更后再更新图标、来源和摘要，运行图标与目录回归测试。

## 桌面版本与回退

跨宿主升级先备份配置、会话和插件数据库，再按[迁移验证步骤](../test/e2e/README.md#版本迁移的补充验证)核对旧会话恢复、审计保留和误降级拒绝。DSH 0.3 会跳过不兼容的旧插件。回退需要使用与旧插件匹配的宿主，并按宿主的迁移说明处理其数据。

桌面安装包单独构建。更新时核对已验证的 GitHub Release 安装包和 SHA-256。仅发布适配器不会改变已有桌面安装包。

仍需跨越 DSH 0.2.3-alpha.2 → alpha.3 的原生 SQLite 用户，请先按 [DSH SQLite 迁移指南](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.3/docs/upgrade-guide/v0.2.3-alpha.2/sqlite-event-rows/guide.zh.md) 停机备份宿主数据库及相关日志。

回退时通过 DSH 原生插件管理安装此前已验证的精确版本，保留会话数据，并按 README 重启宿主、刷新页面。若目标插件早于数据库压缩支持，先用当前版本工具[还原新建或已转换的插件数据库](storage-maintenance.md)，成功后再安装旧版。桌面回退还需同步恢复版本和 integrity 清单，重新生成并验收安装产物。
