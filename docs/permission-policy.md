# ACP 会话权限

[English](permission-policy.en.md) · [团队](#团队范围与后台运行) · [会话交接](#会话工具) · [项目授权](#opencode-项目工具授权) · [组织策略](policy-plugins.md)

**需要人工确认时**，请检查 Agent 的询问规则和 DSH 的审批设置。Agent 直接执行自带工具时，DSH 可能收不到审批请求。

遇到同名或空白选项，先核对旁边标注的范围。持续允许可能影响后续操作。等待期间操作有变或已结束时，旧请求会取消，请以新请求为准。

## 会话中的 Agent 模式与 DSH 工具权限

选择 ACP 模型后，可在输入框预选连接检查返回的设置；若未手动预选，新会话在 Agent 提供 `auto`（如 Antigravity、CodeBuddy）或 `agent`（如 Codex 的 Auto review）模式时默认启用该模式，并将已确认的模式持久化保存在本地 Sidecar 中，在 MCP 工具桥刷新、空闲进程重连或 DSH 重启恢复原会话时自动还原，避免模式静默降级。部分空闲会话允许在断线时预选下次模式，其他设置需重连后修改。运行中或仅有查看权限时只读。

选择 ACP 模型后，通过输入区的 Agent 菜单切换模式。适配器只对当前 `dsh_host` 桥上身份核实的内置工具按下列规则答复 ACP 授权请求。宿主权限和组织策略仍然生效。

- **全模式常驻放行**：第一层核心交互与技能加载工具（`present`、`ask_user_question`、`todo_write`、`skill`）与只读内置补充工具（`web_fetch`、`cordis_inspect`、`list_mcp_resources`、`list_mcp_resource_templates`、`read_mcp_resource`、`schedule_list`、`schedule_view`）在所有模式（含 `plan` / `read-only`）下自动放行，避免 `ask_user_question` 先弹权限卡再弹提问卡的双重交互。
- **`auto` / `agent` 及更高自动执行模式联动放行**：当外部 Agent 处于 `auto`、`agent`、`agent-full-access` 等自动执行模式时，有状态内置宿主补充工具（`cua_run_code`、`schedule_create`、`schedule_edit`、`create_agent_session`、`enter_worktree`、`exit_worktree`、`forge_*`）按单次授权自动放行，交由 DSH 自身权限体系（如 CUA 按目标应用与系统键鼠的独立授权、宿主补充开关及执行守卫）单点把关；一旦在会话中切换为 `default`、`accept-edits`、`workspace-write`、`plan`、`read-only` 等更低模式，下一次调用立即恢复 ACP 授权询问。
- **第三方外部连接器始终保留审批**：宿主转发的外部 MCP 连接器工具（`mcp__*`）在任何模式下均不自动代批。

| 操作                          | 生效范围                                                                                                                     |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| 在 Agent 菜单切换已公布的模式 | Agent 决定自己的工具能否执行、何时发出 ACP 授权请求。                                                                        |
| 修改 DSH 工具权限预设         | 影响本会话的 DSH 工具沙箱和原生审批。具备权限的用户仍可显式执行 DSH 命令 `/permission <preset>`。该命令不会更改 Agent 模式。 |
| 同意一次 ACP 请求             | 仅答复原请求。随后通过工具桥执行的 DSH 工具仍受 DSH 工具目录、沙箱和执行守卫约束。                                           |

DSH 默认使用 `ask`。`never` 会直接拒绝需要原生审批的请求。`danger-full-access` 同时选择宽松沙箱和 `never`，无需审批的操作仍可运行。选择 ACP 模型会保留 DSH 权限预设。

## 团队范围与后台运行

外部 Agent 管理自己的委派和后台任务。ACP 适配器不向外部 Agent 提供 DSH 团队工具，也没有单独的委派或 AI 审批设置。后台任务需要人工答复时可能被拒绝。

## 会话工具

在 ACP 适配器设置中，**允许模型新建 Agent 会话** 默认关闭，对整个插件生效。

- 开启 **允许模型新建 Agent 会话** 后，工作区所有者在主会话发起请求时，模型可用 `create_agent_session` 为已配置的 Agent 和它列出的模型新建独立会话。新会话不继承原聊天历史。模型还可附上首个任务，执行时可能产生费用。子智能体和共享访客不能用此工具新建会话。

关闭该开关后，仍可手动新建会话或交接摘要。自动发送首个任务或交接内容要求两端的 DSH 工具都在本机执行。

交接会发送摘要与选择的材料。适配器不提供 `read_handoff_history`。旧配置中的 Office 开关也不能启用宿主 Office 技能或工具。

**归档清理默认关闭。** 开启后也会扫描历史归档。外部删除一旦受理，撤销归档无法恢复已删除的会话。适配器会核对原安装实例、绑定、工作区和目录。无法确认目标或删除结果时保留本地记录。若设置页提示清理未完成，请核对原 Agent 与宿主日志。结果未知的请求不会自动重发。其他会话仍依赖的交接草稿会保留。

## 本机文件与 DSH 工具

本机文件分流只改变通过 DSH MCP 公布的工具目录。Agent 原生读写受 Agent 规则管理，DSH 的工具中间件只处理发送给 DSH 的调用。要求在 DSH 观察、快照或审查所有文件操作的项目应使用相应的 DSH 文件入口，并在 Agent 端配置组织所需的限制。此功能不会在 Agent 权限文件中添加规则。

## OpenCode 项目工具授权

如使用 Windows 上的 `@opencode/cli`，可填写 npm 启动器 `opencode.cmd` 和参数 `acp`，或指定实际 `bin/opencode.exe` 的完整路径。

1. 在插件详情编辑本机 OpenCode 配置，展开 **OpenCode 项目工具授权**。
2. 选择本机项目的绝对目录，填写 DSH MCP 工具原名，例如 `todo_write`，保存。授权只针对该目录和工具。移除该行并保存即可撤销。
3. 使用直启的 `opencode acp` 和 Build 模式。插件以私有临时配置和合成请求核验 CLI 的权限行为，不调用模型。业务进程核对相同发行文件后才为本次连接生成规则。

已有 Ask、Deny 规则优先。Build 可能已默认放行某些操作。只有本来需要询问且没有其他规则匹配时，项目授权才会减少询问。DSH 仍检查参数与执行权限。

支持指定主机或动态解析主机的文件工具继续由 DSH 处理，不能按名称授权或分流到本机。选择主机本身仍按 DSH 规则审批。

规则保存在 DSH 的 Agent 配置中，由 OpenCode 通过进程私有配置读取。原 OpenCode 配置文件保持不变。Windows 上请使用该账户专用的临时目录。SSH、不同目录、其他模式、无法安全合并的内联配置或无法核实的 CLI、连接、服务和工具均不适用项目授权。

## Antigravity 的项目命令授权

命令和 MCP 工具分别授权。即使 CLI 保存了 Global Allow 或 Project 规则，ACP 在新会话或重连时仍可能询问。插件不提供按项目记住命令的选项。若需人工确认，请保留 Agent 的询问规则。

## CodeBuddy 的人工规则

CodeBuddy 的 `auto` 模式可能直接写入，即使配置了 `permissions.ask`，DSH 也未必收到请求。需要人工确认时，请在隔离项目中先验证 `default` 模式及实际使用的规则。
