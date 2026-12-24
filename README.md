<p align="center">
  <img src="icon.svg" width="64" height="64" alt="">
</p>

<h1 align="center">DSH ACP Adapter</h1>

<p align="center">
  <a href="https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-rc.4"><img alt="DSH 0.3.0-rc.4" src="https://img.shields.io/badge/DSH-0.3.0--rc.4-4263EB"></a>
  <a href="https://www.npmjs.com/package/@zaimokuza/dsh-acp-adapter?activeTab=versions"><img alt="npm next" src="https://img.shields.io/npm/v/%40zaimokuza%2Fdsh-acp-adapter/next?label=npm%20next"></a>
  <a href="https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/actions/workflows/ci.yml/badge.svg?branch=0.3.0-alpha&amp;event=push"></a>
</p>

[English](README.en.md) · [安装与更新](#安装与更新) · [连接 Agent](#连接-agent) · [排障](docs/native-reuse.md#排障与反馈)

在 **DeepSeek Harness** 中通过预设连接 Codex 或 Google Antigravity。其他支持 ACP 的 Agent 可手动填写启动命令和参数。

![DSH 会话展示 Agent 的思考、代码差异、测试结果和剩余额度](docs/images/conversation-zh.png)

**展开工作详情**可查看 Agent 上报的思考、工具调用和代码差异。打开 **设置 → 外部 Agent 额度** 查询套餐与重置时间。截图为旧版示例，实际界面和用量取决于宿主与连接。

## 安装与更新

**首次安装**　在 DSH「关于」里确认版本，打开 **插件 → 添加插件**，粘贴匹配的完整包名，点击 **安装** 并启用。

| DSH           | 复制到「包名或地址」                         |
| ------------- | -------------------------------------------- |
| 0.3.0-rc.4    | `@zaimokuza/dsh-acp-adapter@0.3.0-rc.4.13`   |
| 0.3.0-alpha.1 | `@zaimokuza/dsh-acp-adapter@0.3.0-alpha.1.1` |

插件从 `0.4.0-rc.1` 起独立编号。请按兼容列表选择宿主。旧独立 ACP 预设的历史仍可查看，如需续聊，请先阅读[旧配置与迁移](docs/agent-compatibility.md#旧配置与迁移)。

**本地候选包**　`@zaimokuza/dsh-acp-adapter@0.4.0-rc.2` 适用于 DSH `0.3.0-rc.3` 和 `0.3.0-rc.4`。在安装包所在目录运行以下命令即可安装到 Web 配置。

```sh
dsh plugin --profile web add ./zaimokuza-dsh-acp-adapter-0.4.0-rc.2.tgz --save-exact
```

**通过 npm 包名安装后更新**　打开 **插件 → 已安装 → ACP 适配器 → 版本**，点击 **重新检查**。展开列表，勾选 **显示预发布版本**，在匹配的版本旁点击 **更新** 并确认。通过本地包或 Git 安装时，详情页没有这份版本列表。

> 看到「没有可直接安装的新版本」时也可以展开列表查看 RC。省略版本号会安装 npm 的 `latest`，可能与当前 DSH 不兼容。[其他版本](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/releases) · [迁移旧配置](docs/agent-compatibility.md#旧配置与迁移)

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

[宿主工具与归档](docs/permission-policy.md#会话工具) · [实验性功能](docs/native-reuse.md#dsh-实验性功能与-acp) · [接入其他 Agent](docs/agent-compatibility.md) · [反馈问题](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/issues)
