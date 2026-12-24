# 原生功能回归

先确定要验证哪一层。改动插件与 DSH 的交互时，先跑[受控场景](#选择场景)。验证发布包安装与旧会话，见[版本迁移](#版本迁移的补充验证)。只有问题依赖供应商、登录或实际推理时才需要[真实 Agent](#真实-agent-冒烟)。

## 运行

在插件根目录用 [`.nvmrc`](../../.nvmrc) 指定的 Node。插件依赖来自锁文件。浏览器测试还会用到 DSH 的 Web 测试环境，`DSH_UPSTREAM_CHECKOUT` 指向该源码目录，不改变插件的 npm 依赖。

首次准备时，设置源码路径，核对插件要求的宿主标签和实际检出的标签是否一致。

```sh
export DSH_UPSTREAM_CHECKOUT="${DSH_UPSTREAM_CHECKOUT:-$PWD/../reference/deepseek-harness}"
node --input-type=module -e 'import { DSH_SOURCE_TAG } from "./scripts/dsh-target.ts"; console.log(DSH_SOURCE_TAG)'
git -C "$DSH_UPSTREAM_CHECKOUT" describe --tags --exact-match HEAD
```

插件和 DSH 分别使用各自 `package.json` 指定的 pnpm。仅在需要准备或更新 DSH 时执行括号内的步骤。宿主的 `build:artifacts` 生成运行所需的 CLI、Host 和 Web 产物，`build:check` 只检查已有产物。

```sh
(
  cd "$DSH_UPSTREAM_CHECKOUT" &&
  corepack pnpm install --frozen-lockfile &&
  corepack pnpm run build:artifacts &&
  corepack pnpm --dir apps/web exec playwright install chromium
)
pnpm install --frozen-lockfile
pnpm build
pnpm test:e2e test/e2e/acp-elicitation-detail.e2e.ts
```

- Linux 缺少系统库时，按 [CI](../../.github/workflows/ci.yml) 用 Playwright 的 `install --with-deps chromium`。已装 Chrome 的场景可用 `DSH_E2E_BROWSER_CHANNEL=chrome`。
- 只改测试且插件产物仍有效时，直接运行最后一条。`pnpm test:e2e` 已包含 E2E 类型检查、[宿主校验](../../scripts/verify-dsh-reference.ts)和[依赖校验](../../scripts/verify-dev-dependencies.ts)。宿主测试进程可用 `DSH_E2E_NODE` 指定另一份兼容原生模块 ABI 的 Node。
- 比较两个候选包时，每次将 `DSH_E2E_ADAPTER_DIRECTORY` 指向解包后含 `package.json` 和 `lib/` 的目录，保持测试与宿主相同。[测试宿主](scaffold.ts)默认加载当前工作树。共享产物的使用顺序见 [AGENTS.md](../../AGENTS.md)。

## 已发布宿主兼容性矩阵

在上一级目录生成一次候选包后，在插件仓库中执行下列命令。请将 `candidate.tgz` 换成实际文件名。

```sh
export PLAYWRIGHT_BROWSERS_PATH="$PWD/.local/adapter-chromium"
pnpm exec playwright-core install --only-shell chromium
pnpm test:hosts ../candidate.tgz
```

矩阵按 `engines.dsh` 中列出的每个版本分别安装 npm CLI，核对 app-boot 和包摘要，不使用兼容性豁免。每行使用独立的临时配置，经真实插件管理器安装，检查 Web 和网关，用模拟 ACP 进程检查工具、浏览器显示、冷恢复与重放，再卸载并核对原始配置。任一行失败都会阻止发布。源码 E2E 仍使用开发依赖指定的精确标签。

## 选择场景

按功能或测试标题查找文件。直接传文件路径可以限定范围，`-t` 可进一步筛选标题。新增用例放在本目录下，命名为 `*.e2e.ts`，由[分片脚本](../../scripts/e2e-shards.ts)自动发现。

```sh
git grep -n -i -E 'AskUserQuestion|elicitation' -- 'test/e2e/*.e2e.ts'
pnpm test:e2e test/e2e/acp-elicitation-detail.e2e.ts -t 'AskUserQuestion'
node scripts/e2e-shards.ts
```

[常规 CI](../../.github/workflows/ci.yml) 保留三平台兼容性检查。当[分片脚本](../../scripts/e2e-shards.ts)确认整个 PR 只编辑已有的说明文档时，UI 检查只运行[插件详情与目录](registry-catalog.e2e.ts)。开发分支和 `main` 的推送、手动运行和无法确认范围的 PR 均跑完整分片。

开发分支、普通 PR 和发布包在 Apple 芯片上验证。向 `main` 提升本仓库的 `0.3.0-alpha` 及推送到 `main` 时，macOS 15 使用 Intel 运行器，保留相同的必需检查名称。手动运行默认使用 Apple 芯片，勾选 `macos_intel` 可复测 Intel 路径。任务摘要写明实际架构。若 macOS 任务在任何步骤执行前被取消，先核对 GitHub 注释。确认是运行器容量不足时，等本轮结束后只重跑该任务。重试不会更换架构。

不带过滤条件的 `pnpm test:e2e` 会运行全部已启用的场景。先检查终端里有没有遗留的真实测试开关。复现 CI 分片时使用该任务的参数，例如 `pnpm test:e2e --ci-shard 1/4`，不要附加文件或标题过滤。完整检查按耗时分为四片，每片串行执行且不重试。[原生一致性测试](native-parity.e2e.ts)的三个 Agent 各运行一次，第四片只分配其他场景。

- **实验性功能**　[终端、搜索与 Forge](optional-host-tools.e2e.ts)和[用户终端](browser-terminal-access.e2e.ts)验证宿主工具隔离、分支刷新和原生终端生命周期。[自动继续](session-auto-resume.e2e.ts)核对回执与取消，[Ralph](ralph.e2e.ts)验证原生工作流不进入 ACP 工具目录。[辅助模型](experimental-auxiliary.e2e.ts)与[插件索引和徽章技能](experimental-catalogs.e2e.ts)使用本地提供方和回环索引。[语音、翻译与 Office](optional-input-ui.e2e.ts)和[统计](optional-statistics.e2e.ts)核对原生控件与缺失值。Web 只验 Office 不可用的情况。
- **连接和输入框**　从[设置与添加](plugin-panel.e2e.ts)、[认证变化后重检](probe-refresh-health.e2e.ts)、[模型切换](acp-model-switch.e2e.ts)或[选项回显](composer-options.e2e.ts)进入。缓存时钟与刷新时机见[查询单测](../unit/client/account-query.spec.ts)。
- **会话连续性**　用[待发输入与恢复](recovery-queue.e2e.ts)核对草稿、原会话与重发，用[宿主指令交付](host-instruction-delivery.e2e.ts)区分插话和普通消息。[长会话](long-conversation.e2e.ts)可加 `DSH_E2E_LONG_FLOW=1` 扩大脚本化负载，无需模型登录。
- **界面与生命周期**　查看[触屏和悬停](hover-responsive.e2e.ts)、[键盘与导航](native-navigation.e2e.ts)、[插件停启](plugin-lifecycle.e2e.ts)。[活动节点](live-activity-definition.e2e.ts)直接用宿主 assembler，[插槽](native-slot-anchors.e2e.ts)用 jsdom，视觉问题需另跑浏览器。
- **桌面**　对使用 [launchBrowser](browser.ts) 的场景，设置 `DSH_E2E_ELECTRON=/绝对路径/Electron` 可用临时用户目录验证 Electron 渲染。安装包、preload、专有协议与更新需要在目标客户端验证。见 [Windows 桌面验收](windows-desktop.md)。

### 通用子会话审批专项

[无人值守成员](parent-permission-options.e2e.ts)覆盖原生和 ACP 父会话、多种选项、语言及嵌套成员。核对单次拒绝、审批归属、无执行记录，以及刷新后不重发。[外部策略](external-permission-policy.e2e.ts)覆盖允许、拒绝、异常、撤回和迟到答复。

### 如何判断结果

核对选中的测试数量和跳过项。用同一请求或会话 ID 串起原始选项、界面答复、协议回执、实际副作用和刷新后的状态。对拒绝、取消和重连，确认没有意外执行或重复派发。

支持失败采集的场景会写入 `.local/e2e-failures/`。重检与宿主指令用例可用 `DSH_E2E_EVIDENCE_LABEL=before` 或 `after` 区分证据。浏览器 trace 可能包含页面、网络数据和临时地址，分享前先脱敏。结果随本次 CI 或 PR 记录，注明候选版本、宿主、平台、实测范围和未覆盖项。

## 真实 Agent 冒烟

**限已授权的账号、模型、工具和用量。** 隔离的 DSH 工作区仍可能调用本机 CLI、读取已有登录、向供应商发送指令或执行原生工具。测试时限和工具计数不限制费用，取消前已发出的请求仍可能结算。先按文件定位开关和所需环境，避免整套启用。

```sh
git grep -n 'DSH_E2E_LIVE' -- 'test/e2e/live-*.e2e.ts'
```

### 会话与 Teams

[两轮对话](live-agents.e2e.ts)检查 Codex 的宿主指令、回复和刷新恢复。

```sh
DSH_E2E_LIVE=1 DSH_E2E_LIVE_PROFILES=codex \
DSH_E2E_LIVE_CODEX_MODEL="${CODEX_TEST_MODEL:?请选择获授权的模型}" \
pnpm test:e2e test/e2e/live-agents.e2e.ts
```

可用 DSH_E2E_LIVE_STEERING=1 测试插话。仅在获准使用对应模型和工具的范围内运行。

### 登录和额度

[添加预设](live-catalog-onboarding.e2e.ts)需要选择 antigravity 和明确的测试模型。[账户详情](live-account-details.e2e.ts)只检查 Codex 和 Antigravity。通用 ACP 的会话额度使用模拟连接测试。

## 其他真实 Agent 专项

先确认各文件的启用条件、命令和实际认证方式。以下专项都有独立开关。

- [Codex 输出](live-main-stream.e2e.ts)要求明确的 Codex 模型。

## 真实 Agent 续聊测试（按需开启）

- [独立 Antigravity ACP Server](live-antigravity.e2e.ts)与目录里的 `agy acp` 可使用不同登录。设置 `DSH_E2E_LIVE_ANTIGRAVITY=1`、指向独立 Server 绝对路径的 `DSH_E2E_LIVE_ANTIGRAVITY_COMMAND` 和已授权的 `DSH_E2E_LIVE_ANTIGRAVITY_MODEL`。按需用 `DSH_E2E_LIVE_ANTIGRAVITY_HARNESS` 指定外部 harness。
- [MCP 续聊](live-mcp-continuation.e2e.ts)使用 DSH_E2E_LIVE_MCP_CONTINUATION=1，显式选择 codex 或 antigravity，并提供获准使用的配置。

## 版本迁移的补充验证

### 原生 Web CLI 跨宿主升级

使用与改动对应的同一个 tarball。安装与升级脚本使用临时 DSH 配置，安装依赖需要访问 registry。以下命令要求本地已有旧版标签，`CANDIDATE_TGZ` 指向候选包。旧版选择与 [CI 的安装和升级步骤](../../.github/workflows/ci.yml)一致。

```sh
(
  set -eu
  candidate="${CANDIDATE_TGZ:?请指定候选包路径}"
  node scripts/install-gate.ts --tgz "$candidate"
  mkdir -p .local
  dir="$(mktemp -d "$PWD/.local/cli-upgrade.XXXXXX")"
  baseline="$dir/baseline"
  mkdir "$baseline"
  release=0.2.3-alpha.4.5
  git archive "v$release" package.json pnpm-lock.yaml pnpm-workspace.yaml | tar -x -C "$baseline"
  (cd "$baseline" && pnpm install --frozen-lockfile)
  old="$(npm pack --ignore-scripts --silent --pack-destination "$dir" "@zaimokuza/dsh-acp-adapter@$release")"
  node scripts/verify-cli-upgrade.mjs "$dir/$old" "$candidate" "$baseline"
)
```

[升级检查](../../scripts/verify-cli-upgrade.mjs)用两个版本的原生 CLI 操作同一临时 Web 配置。检查旧会话恢复、导入只注册一次、审计保留、拒绝降级后的重启，以及卸载后的数据。回退见[发布指南](../../docs/releasing.md)。

### Windows、旧数据库与历史预设

[Windows 普通用户脚本](../../scripts/windows-user-ci.ps1)给出旧版依赖安装和参数顺序。[会话升级](../../scripts/verify-session-upgrade.mjs)带 `--windows-state` 验证 Windows 旧状态目录与原会话恢复。省略该参数时，验证原生模式可恢复，已移除的独立 ACP 预设不再注册，旧会话记录保留且不会自动改用其他模式。[数据库升级](../../scripts/verify-sidecar-upgrade.mjs)独立验证历史压缩与还原。按各脚本指定的历史包和宿主配对复测。
