# ACP Agent compatibility and setup

[中文](agent-compatibility.md) · [Sessions and tools](native-reuse.en.md) · [Permissions](permission-policy.en.md)

Choose a verified entry in **Add Agent** when available. For other Agents, enter the command and arguments manually and test the ACP connection. The active connection determines which models, reasoning options and session recovery features are available.

## Launch and sign in

Install the CLI and any required ACP adapter. Sign in from a terminal. The plugin runs the ACP command for you, so you can close the terminal after signing in.

| Agent                                                      | ACP command | Authentication    |
| ---------------------------------------------------------- | ----------- | ----------------- |
| [Antigravity CLI](https://antigravity.google/docs/cli/acp) | `agy acp`   | `agy acp --login` |
| Codex                                                      | `codex-acp` | `codex login`     |

## Differences that affect your workflow

| Agent       | What to check                                                                                                                    |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Codex       | Forking an earlier turn requires a verifiable message position and history replay. Keep the original chat if verification fails. |
| Antigravity | Use local `agy acp`. The version and arguments for the independent Registry ACP server do not apply to this command.             |

### Manual ACP connections

Enter the executable and its arguments separately. Configure login on the DSH host. A profile name, icon or registry ID cannot enable a dedicated adapter.

DSH uses model, reasoning and mode choices reported by the connection. To switch models in the same conversation, the Agent must identify itself, advertise loadSession and confirm a unique model selection on the original session. If confirmation fails, check the selected model and the original session before resending.

Generic connections use ACP messages, tools, permissions and session updates. The adapter ignores private review events and vendor model files. A manual quota refresh can query an existing idle connection.

## Legacy profiles and migration

<details>
<summary>A new task fails after an upgrade or an old profile will not start</summary>

- **`Unknown agent preset: acp-adapter`**. Under **Settings → Agent presets → Standard mode**, choose **Set as new task default**. Select the Agent in the model menu. History for chats created with the standalone ACP preset is retained. To resume the original chat, review the [storage and rollback steps](storage-maintenance.md#english) and use a compatible pair such as DSH `0.3.0-rc.3` with adapter `0.3.0-rc.3.2`.
- **Kimi**. Profiles with `runtime: kimi`, or ID `kimi` with no runtime, stay disabled. Settings and history are retained. The adapter will neither probe nor launch these profiles or switch them to generic ACP. You can remove them manually.

</details>
