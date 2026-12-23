# Permissions in an ACP session

[中文](permission-policy.md) · [Teams](#team-scoped-rules-and-background-runs) · [Handoffs](#session-tools) · [Project grants](#opencode-project-tool-permissions) · [Organization policies](policy-plugins.en.md)

**Need a person to answer every request?** Check the Agent’s own rules and DSH approval settings. An Agent can run its own tools without sending an approval request to DSH.

Check the scope beside blank or duplicate options. A standing grant can affect future calls. A pending request is cancelled if the operation changes or finishes. Verify any new request before answering.

## Agent modes and DSH tool permissions in a conversation

After selecting an ACP model, you can preselect settings from the connection check. When no mode is explicitly preselected, new sessions default to `auto` (such as Antigravity and CodeBuddy) or `agent` (such as Codex Auto review) whenever offered by the Agent, and durably restore the confirmed mode across MCP bridge refreshes, idle reconnects and DSH restarts. Some idle sessions let you choose the next mode while disconnected. Reconnect to change other settings. Controls are read-only during a turn or with view-only access.

For ACP models, use the Agent mode menu. The adapter can answer verified built-in calls on the current `dsh_host` bridge. Host authorization and organization policy still apply.

- **All modes**: Core Layer-1 UI and skill loader tools (`present`, `ask_user_question`, `todo_write`, `skill`) and read-only built-in supplements (`web_fetch`, `cordis_inspect`, `list_mcp_resources`, `list_mcp_resource_templates`, `read_mcp_resource`, `schedule_list`, `schedule_view`) are approved automatically even in `plan` / `read-only`, preventing double popups before `ask_user_question` forms.
- **`auto` / `agent` and higher autonomous modes**: Stateful built-in host supplements (`cua_run_code`, `schedule_create`, `schedule_edit`, `create_agent_session`, `enter_worktree`, `exit_worktree`, `forge_*`) are approved per call so DSH’s own safeguards (such as CUA per-application and system-input consent, host switches and execution guards) govern without redundant ACP popups; switching down to `default`, `accept-edits`, `workspace-write`, `plan` or `read-only` immediately restores ACP permission prompts on the next call.
- **External `mcp__*` connectors**: Third-party MCP connector tools forwarded by the host are never auto-approved by the adapter.

| Action                                      | Scope                                                                                                                                                                                               |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Choose an advertised mode in the Agent menu | The Agent decides which of its own tools can run and when to request ACP permission.                                                                                                                |
| Change the DSH permission preset            | Changes the sandbox and approval policy for DSH tools. Use the Host permission settings. The ACP composer yields `/permission` to the external Agent, so typing it does not change the Host preset. |
| Allow one ACP request                       | Replies to that request. A subsequent DSH tool call through the bridge still passes the DSH tool directory, sandbox and execution checks.                                                           |

DSH defaults to `ask`. The `never` policy immediately rejects requests requiring native approval. The `danger-full-access` preset combines a permissive sandbox with `never`. Operations requiring no approval may still run. Choosing ACP preserves the DSH permission preset.

## Team-scoped rules and background runs

External Agents manage their own delegation and background work. The ACP adapter does not expose DSH team tools or offer separate delegation and AI review controls. A background operation may be declined if it needs a human response.

## Session tools

In ACP adapter settings, **Allow models to start Agent chats** is off by default. It applies to the whole plugin.

- **Allow models to start Agent chats** lets a model use `create_agent_session` during a workspace owner’s request in a main chat. It can start an independent chat with a configured Agent and one of its listed models. The new chat starts without the original history. An optional first task may incur model charges. Subagents and guests cannot use this tool to start chats.

With the switch off, you can still start chats manually or hand off a summary. Automatic delivery of a first task or handoff requires local DSH tool execution in both chats.

A handoff sends the summary and selected material. The bridge does not expose `read_handoff_history`. The host Office skill and tools remain unavailable even if an old profile enables them.

**Archive cleanup is off by default.** Enabling it includes previously archived sessions. Undo cannot restore an external session once deletion has been accepted. The adapter checks the original installation, binding, workspace and directory. If it cannot verify the target or confirm deletion it retains local records. Check the original Agent and host logs if settings report an incomplete cleanup. The adapter does not repeat an uncertain deletion automatically. Shared drafts survive cleanup.

## Local files and DSH tools

Local file routing changes the DSH MCP directory. Native Agent operations use the Agent’s permissions. DSH tool middleware observes calls made through DSH. Projects requiring DSH auditing or snapshots for all file operations should retain the corresponding DSH tools and configure the required restrictions on the Agent. Enabling routing leaves native permission files untouched.

## OpenCode project tool permissions

On Windows with `@opencode/cli`, specify the npm launcher `opencode.cmd` and argument `acp`, or the full path to `bin/opencode.exe`.

1. Edit the local OpenCode profile in plugin details and open **OpenCode project tool permissions**.
2. Select the absolute local project directory, enter an exact DSH MCP tool name such as `todo_write` and save. The grant applies only to this directory and tool. Remove the row and save to revoke it.
3. Use a direct `opencode acp` launch in Build mode. The adapter checks CLI behavior with private temporary settings and synthetic permission requests without calling a model. The running process verifies the same distribution before generating a rule for this connection.

Existing Ask and Deny rules take precedence. Build may already allow some actions. A project grant saves a prompt only when the tool would otherwise ask and no other rule matches. DSH still checks arguments and execution rights.

File tools that accept an explicit host or resolve one dynamically stay on DSH. They are ineligible for name-based grants and local file routing. Host selection has its own approval rules.

DSH stores grants in the Agent profile. OpenCode reads them through process-private configuration, leaving existing files intact. Use a per-user temporary directory on Windows. Project grants exclude SSH, other directories or modes, incompatible inline settings and unverifiable CLIs, connections, services or tools.

## Antigravity project command grants

Shell commands and MCP tools have separate grants. ACP may still prompt on a new or reconnected session after a CLI Global Allow or Project rule. The adapter has no option to remember a command for a project. Keep the Agent’s ask rules when a person must confirm.

## Human confirmation in CodeBuddy

CodeBuddy `auto` can write files without sending DSH a request, even with `permissions.ask` configured. If human approval is required, verify `default` mode and the actual rules in an isolated project first.
