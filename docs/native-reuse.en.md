# Using ACP sessions in DSH

[中文](native-reuse.md) · [Input and switching](#sessions-and-input) · [Tools and results](#tools-and-results) · [Usage](#account-and-usage) · [Experimental features](#experimental-dsh-features-with-acp) · [Troubleshooting](#troubleshooting-and-feedback)

DSH handles input, conversations and Host tools. The external Agent manages its model, context and built-in tools. **Check the Agent and workspace before sending.** The Agent and its model provider may receive your messages, attachments and referenced chats.

## Sessions and input

| Goal                      | Steps                                                                                                                                                                                                                                                                    |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Select a model and mode   | Choose the Agent in the DSH model menu. If a successful probe returns no named models, select the Agent’s current configuration. Use the Agent menu in the composer for modes, speed and other model-specific options. Check the confirmed values after connection.      |
| Commands and skills       | Select `+` for session tools and Agent commands. Type `/` to search commands and skills. Check the inserted text before sending. Workspace skills use `$name` in Codex and `/name` in Antigravity. A native skill takes precedence over a host skill with the same name. |
| Add instructions mid-turn | Enter queues a message by default. If **Send behavior while busy** is **Steer**, use Cmd/Ctrl+Enter to queue. Steering may interrupt a request if the Agent cannot accept input mid-turn.                                                                                |
| Switch providers          | Changing Agents or returning to a native model defaults to a blank conversation. Choose a handoff to edit the summary. Review the content and attachments before sending. [Handoff scope](permission-policy.en.md#session-tools)                                         |
| Branch from history       | Select a completed reply, or use `/side` in an idle chat with the side chat extension. The Agent must support `session/fork` at a verifiable position. If the result is unknown, check the session list before creating another branch.                                  |
| Resume an imported chat   | Import DeepSeek chats under **Settings → General → Data management**. A native model can continue with the history. Choosing ACP opens an independent session and keeps the original chat and draft.                                                                     |

Choosing a model explicitly in a main chat can update the DSH global default and affect blank chats that inherit it. Changing a member’s model affects only that member.

Drag a chat into the composer to insert a reference or onto the sidebar to open it. Check the recipient before referencing another workspace. If read access or sharing scope cannot be verified, remove the reference or adjust sharing before sending.

The session panel displays sessions and tasks known to DSH. Agents manage their own subtasks. DSH can show activity the Agent reports.

Forking starts a separate conversation and leaves the original conversation and workspace files intact. To restore a session, the adapter verifies its local binding and uses `session/resume` or requests replay with `session/load`. A session list alone cannot establish identity or prove deletion.

<details>
<summary>How session bindings, forks and history are verified</summary>

- On first binding, only ordinary chats that always used the same ACP route and have no execution record can reuse history and instructions admitted by DSH. Mid-turn injection requires explicit support from the active connection. If cancellation is necessary, the adapter waits for outstanding results and approvals to settle.
- Forking requires a verified parent binding, an idle parent and a completed fork point. For earlier replies the adapter checks an Agent cursor, or compares Codex history through the selected message with the complete child replay, before sending the first input. Registration recovery reuses a known child ID.
- Independent forks and vendor subtasks do not automatically become managed DSH members. External Agents use their own subagents.
- DSH owns history. For unloaded, unarchived JSONL chats with ACP bindings, the adapter can repair an incorrect empty-list marker after verifying history, related records and the cache. This leaves history intact and sends no input.
- The plugin database stores bindings, dispatch, audit and settlement. During a plugin reload in the same Host, `acpHostContinuity` retains work in progress and local results awaiting persistence. Confirmed remote results only need a local write. Hosts have separate memory queues.

</details>

## Tools and results

| In the chat              | What to check                                                                                                                                                                                                                                                         |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Reasoning and replies    | DSH can display only content the Agent reports. Reasoning translation sends expanded text to the selected translation service.                                                                                                                                        |
| Tools and terminal       | Standard mode offers eligible DSH tools through `dsh_host`. Details for native Agent tools depend on what the Agent reports.                                                                                                                                          |
| Diffs and file summaries | Each diff refers to a single call. Check version control before committing because Agent edits may be missing from the host summary.                                                                                                                                  |
| Files and references     | Open files delivered through `present` from their file cards. Check the path before following local file links.                                                                                                                                                       |
| Notices and compaction   | Ordinary sessions with controls and activity storage negotiate these features. Notices are temporary. Compaction summaries update by ID and replay is applied after a successful load.                                                                                |
| Native child sessions    | Associated children and directed messages appear as read-only activities. Children do not inherit parent tool access. Claude AIR keeps its own channel.                                                                                                               |
| Plans and tasks          | Plans are tracked by ID. A verified Agent in an ordinary session with plan display and storage can finish a turn with a plan alone. With **Replace Todo** on and an active Timeline tree, the tree appears above the composer and the plan stays in the conversation. |
| Approvals                | The Agent controls its own tools. DSH checks its tools, arguments and sandbox separately. A parent may display a member’s request. Execution and audit stay with that member. See [permissions](permission-policy.en.md).                                             |

<details>
<summary>Host tool execution boundaries</summary>

- The bridge only exposes allowlisted tools admitted by the current `ToolStep`. Removal or replacement revokes the old definition. When PTC offers only `run_code`, the Agent uses its own capabilities. Choose Standard mode for DSH tools and skills.
- The adapter withholds the DSH Office skill, document tools, workspace dependency loader and `read_image`. File previews and native Agent tools work independently.
- Computer Use follows the host settings and session tools. Worktree changes also require protocol support and directory continuity. Antigravity currently omits `enter_worktree` and `exit_worktree`. Start a chat in the target worktree instead.
- Remote execution affects supported DSH tools. The Agent process, login and built-in tools stay where configured. If all operations need DSH auditing, also restrict built-in tools at the Agent.

</details>

## Account and usage

Open **Settings → External Agent Quotas** or refresh that page to query current limits. Connection checks and chats do not poll for quotas. Results depend on permissions, CLI sign-in and provider support.

Context usage, speed and token totals are separate from subscription limits. Totals include reported usage only. Missing cache reads show **Cache unknown**. Mixed reporting shows **Partial cache data**. An explicit zero with positive input can yield a 0% hit rate.

- **Devin and Codex** use verified local sign-ins. Check the active account and usage window.
- **Claude Agent and Antigravity**. The adapter shows verified first-party CLI limits. For third-party services or API keys, check with the provider.
- **OpenCode** Go quotas require a local Console sign-in. Check other models with their providers.
- **CodeBuddy and GitHub Copilot**. Eligible profiles link to a plan page or usage guide. Check the browser’s signed-in account. Private deployments may use an organization-specific portal.

<details>
<summary>Account isolation and data sources</summary>

- When a manual refresh finds no account data, the Host may query the sole idle bound connection for supported sign-in or quota information. Only sanitized quota periods and percentages are shown. Balances from different sources stay separate. Account and quota notifications invalidate Host previews. Refresh an open page to see changes.
- Devin, Codex and Antigravity can reuse a Host memory preview for the same profile. Devin and Codex verify the sign-in file revision on preview. Antigravity uses memory caching. The page expires a snapshot at the first window reset or after ten minutes without polling. Refresh after switching accounts.
- Devin checks `auth status` and the standard `devin/credentials.toml`. Usage requests go only to `https://server.codeium.com` using Host proxy settings with redirects blocked. The user, team and plan must match. Only a temporary transport failure with all three still verified can retain a stale value with a warning. On-demand balances are signed USD amounts. For custom logins or failed queries, check [Devin usage](https://app.devin.ai/settings/usage).
- Codex takes the plan from the ChatGPT quota response and can fall back to the current account response on failure. Claude Agent’s `get_usage` and OpenCode’s `experimental.usage.limits` send no chat prompt.

</details>

## Experimental DSH features with ACP

Check the [DSH plugin list](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/packages/util/official-bundles/src/plugin-manager.ts) and your platform. Most features are under **Plugins** or **Plugins → More**. Tool access requires a mode that exposes the tool and an Agent with MCP support.

| Feature                                        | Conditions and limitations                                                                                                                                                                                                                                                                        |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Office read-only preview                       | Supported desktop clients prefer native previews for DOCX, XLSX and PPTX. Web and fallback previews display XLS and XLSX directly. Word and PowerPoint files require conversion to PDF by the host. Previewing does not grant the Agent access to files.                                          |
| Voice input and read aloud                     | Local transcription is available. Cloud recognition uploads audio and read aloud uploads text. Charges may apply.                                                                                                                                                                                 |
| Persistent terminals                           | During takeover the Agent can still read. Hand back control to allow input and signals. Set `readUserTerminals: false` to block reads of terminals you created.                                                                                                                                   |
| Timeline, auto authorization review and titles | The current ACP model cannot perform scheduled reports, DSH Auto Review, automatic titles or auxiliary `/compact` calls. Automatic titles require a separate native model, transmit prompts and may incur charges. Failed reviews block tools. Reports can miss Agent tools and direct MCP calls. |
| Connectors, search and sharing                 | Disable each connector or server to stop its tools. Shared chats can search the current chat or events in a single chat readable by everyone. LiveShare guests cannot drive ACP directly, including in forks.                                                                                     |
| Session auto-resume and Ralph                  | Resume sends a new continuation message that may incur charges. Check delivery of the last request first. Ralph creates a new ACP child session and hands off work each turn.                                                                                                                     |
| Change requests, worktrees and hosts           | Linked repositories can show PRs or MRs. Enable execution hosts in the profile and start a new chat.                                                                                                                                                                                              |
| Custom indexes and badge skill                 | Install plugins under **Discover**. Creator can use `plugin_market`. The `dsh-badge` skill requires a mode that can load skills.                                                                                                                                                                  |
| Developer tools                                | A zero total can mean unknown usage. Redact sensitive information in Host `fetch` logs before sharing.                                                                                                                                                                                            |

## Troubleshooting and feedback

| Symptom                         | What to try                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| New tasks fail after an upgrade | Check DSH and adapter versions. See [legacy profiles and migration](agent-compatibility.en.md#legacy-profiles-and-migration) for old presets or disabled profiles. Review the [storage format](storage-maintenance.md#english) before downgrading.                                                                                           |
| Launch or login fails           | Check the executable’s absolute path, credentials and environment on the DSH machine. Restore a moved working directory first.                                                                                                                                                                                                               |
| The session disconnects         | Send a new message to attempt recovery or choose **Reconnect original session**. Resolve login, exclusive lock or missing session ID errors first. When the target matches but explicitly lacks restore support, the adapter can start an Agent session with up to four visible, confirmed exchanges, each text limited to 4,096 characters. |
| The model cannot be confirmed   | Only for a message confirmed unsent, choose **Reconnect and confirm model**, verify the model, then choose **Resend unsent message**. Confirmation itself sends no message. Resetting context prevents resending that input.                                                                                                                 |
| The outcome is unknown          | Choose **View delivery status** below the original message and check the outcome before retrying.                                                                                                                                                                                                                                            |

Open **More actions → Troubleshooting and feedback** in an established ACP chat. This requires read access to that chat. Search covers loaded records. Choose **Load earlier records** to extend the range.

Choose **Export safe summary → Download JSON**. Export the latest records by default or start from the beginning. Audit and activity revision lists each have a limit of 5,000 records, independent of filters and search. The file stays on your machine. Include versions and error IDs when reporting a problem. **Copy technical details** may contain commands or paths. A DSH session ZIP may also contain messages, arguments and attachments. Inspect and redact before sharing.
