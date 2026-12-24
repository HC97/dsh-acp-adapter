<p align="center">
  <img src="icon.svg" width="64" height="64" alt="">
</p>

<h1 align="center">DSH ACP Adapter</h1>

<p align="center">
  <a href="https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-rc.4"><img alt="DSH 0.3.0-rc.4" src="https://img.shields.io/badge/DSH-0.3.0--rc.4-4263EB"></a>
  <a href="https://github.com/HC97/dsh-acp-adapter/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/HC97/dsh-acp-adapter/actions/workflows/ci.yml/badge.svg?branch=feature&amp;event=push"></a>
</p>

[English](README.en.md) · [安装与更新](#安装与更新) · [连接 Agent](#连接-agent) · [排障](docs/native-reuse.md#排障与反馈)

在 **DeepSeek Harness** 中通过预设连接 Codex 或 Google Antigravity。其他支持 ACP 的 Agent 可手动填写启动命令和参数。

![DSH 会话展示 Agent 的思考、代码差异、测试结果和剩余额度](docs/images/conversation-zh.png)

**展开工作详情**可查看 Agent 上报的思考、工具调用和代码差异。打开 **设置 → 外部 Agent 额度** 查询套餐与重置时间。截图为旧版示例，实际界面和用量取决于宿主与连接。

## 安装与更新

本仓库通过 [GitHub Releases](https://github.com/HC97/dsh-acp-adapter/releases) 分发，保留原插件标识，便于已有配置继续识别。示例版本 `@zaimokuza/dsh-acp-adapter@0.4.0-rc.3` 支持 DSH `0.3.0-rc.3` 和 `0.3.0-rc.4`。

下载匹配版本的 `.tgz` 和 `.tgz.sha256` 附件。在下载目录先核对校验值，再安装到 Web 配置。请按实际版本替换文件名。

```sh
shasum -a 256 -c zaimokuza-dsh-acp-adapter-0.4.0-rc.3.tgz.sha256 &&
  dsh plugin --profile web add ./zaimokuza-dsh-acp-adapter-0.4.0-rc.3.tgz --save-exact --ignore-scripts
```

在 Windows 上可用 `Get-FileHash -Algorithm SHA256` 与校验文件比对。也可以在 **插件 → 添加插件** 中输入已验证安装包的绝对路径。安装后重启 DSH 并刷新页面，更新时重复以上步骤。上游 npm 包有独立的发布周期。[迁移旧配置](docs/agent-compatibility.md#旧配置与迁移)

## 连接 Agent

1. 在运行 DSH 的电脑上[安装并登录 Agent CLI](docs/agent-compatibility.md#启动与登录)。
2. 打开 **插件 → ACP 适配器 → 添加 Agent**，选择预设或手动添加。保存后等待连接检查完成。
3. 在新会话右下角打开模型菜单，按图标和名称选择 Agent。若连接成功但没有列出模型，选择 **Agent 当前配置**。

Windows 上手动连接时，请填写可直接启动的程序。仅提供 npm .cmd 启动脚本的 Agent 可将 node.exe 填为程序，将实际入口脚本路径作为第一个参数。插件仅为 Codex 预设自动解析受支持的 npm 启动脚本。

## 开始工作

- **调整模式与输入**　在输入区选择 Agent 模式，点 `+` 查看会话工具和 Agent 命令，输入 `/` 选择技能。[命令与技能](docs/native-reuse.md#会话与输入) · [套餐与额度](docs/native-reuse.md#查看账户与用量)
- **审查操作**　Agent 自带工具遵循它的权限设置。调用 DSH 工具时，宿主还会检查参数与授权。[会话权限](docs/permission-policy.md)
- **查看成果**　展开编辑记录核对差异。通过 DSH 交付的文件可从文件卡片打开，支持的格式可在侧栏预览。[工具与结果](docs/native-reuse.md#工具与结果)
- **接续任务**　更换 Agent 时可新建空白会话或交接已有工作。发送前请核对工作区、摘要和附件，所选内容可能会交给 Agent 及其模型服务。[会话与交接](docs/native-reuse.md#会话与输入)

[宿主工具与归档](docs/permission-policy.md#会话工具) · [实验性功能](docs/native-reuse.md#dsh-实验性功能与-acp) · [接入其他 Agent](docs/agent-compatibility.md) · [反馈问题](https://github.com/HC97/dsh-acp-adapter/issues)
