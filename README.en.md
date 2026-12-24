<p align="center">
  <img src="icon.svg" width="64" height="64" alt="">
</p>

<h1 align="center">DSH ACP Adapter</h1>

<p align="center">
  <a href="https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-rc.4"><img alt="DSH 0.3.0-rc.4" src="https://img.shields.io/badge/DSH-0.3.0--rc.4-4263EB"></a>
  <a href="https://www.npmjs.com/package/@zaimokuza/dsh-acp-adapter?activeTab=versions"><img alt="npm next" src="https://img.shields.io/npm/v/%40zaimokuza%2Fdsh-acp-adapter/next?label=npm%20next"></a>
  <a href="https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/actions/workflows/ci.yml/badge.svg?branch=0.3.0-alpha&amp;event=push"></a>
</p>

[中文](README.md) · [Install and update](#install-and-update) · [Connect an Agent](#connect-an-agent) · [Troubleshooting](docs/native-reuse.en.md#troubleshooting-and-feedback)

Use Codex or Google Antigravity in **DeepSeek Harness** with the built-in presets. Add other ACP Agents manually with their executable and arguments.

![A DSH conversation showing reasoning, a code diff, test results and remaining quota](docs/images/conversation-en.png)

**Expand work details** to inspect reasoning, tool calls and code changes reported by the Agent. Open **Settings → External Agent Quotas** for plan and reset information. Screenshots show an earlier build with sample data.

## Install and update

**First install** Check your DSH version in About. Open **Plugins → Add plugin**, paste the matching package spec, select **Install** and enable the adapter.

| DSH           | Paste into “Package name or address”         |
| ------------- | -------------------------------------------- |
| 0.3.0-rc.4    | `@zaimokuza/dsh-acp-adapter@0.3.0-rc.4.13`   |
| 0.3.0-alpha.1 | `@zaimokuza/dsh-acp-adapter@0.3.0-alpha.1.1` |

Starting with `0.4.0-rc.1`, the adapter has its own version sequence. Choose a supported DSH release from the compatibility information. You can still view sessions created with the retired ACP preset. See [legacy profiles and migration](docs/agent-compatibility.en.md#legacy-profiles-and-migration) before resuming them.

**Local candidate** `@zaimokuza/dsh-acp-adapter@0.4.0-rc.3` targets DSH `0.3.0-rc.3` or `0.3.0-rc.4`. From the directory containing the tarball, run the following command to install it in the Web profile.

```sh
dsh plugin --profile web add ./zaimokuza-dsh-acp-adapter-0.4.0-rc.3.tgz --save-exact
```

**Updating an npm install** Go to **Plugins → Installed → ACP adapter → Versions** and select **Check again**. Expand the list, enable **Show prereleases**, then select **Update** beside the compatible version and confirm. The version list is unavailable for local packages and Git installs.

> You can expand the list to check for RCs even if DSH shows no recommended update. Omitting the version installs npm’s `latest`, which may be incompatible with your host. [Other versions](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/releases) · [Migrate older profiles](docs/agent-compatibility.en.md#legacy-profiles-and-migration)

## Connect an Agent

1. [Install the Agent CLI and sign in](docs/agent-compatibility.en.md#launch-and-sign-in) on the computer running DSH.
2. Open **Plugins → ACP adapter → Add Agent**. Choose a preset or add a manual connection. Save and wait for the connection check.
3. Open the model menu at the bottom right of a new conversation. Choose an Agent by its icon and name. If the connected Agent lists no models, use **Agent current configuration**.

On Windows, enter a directly executable program for manual connections. If an Agent only ships an npm .cmd launcher, use node.exe with the entry script path as its first argument. The adapter automatically resolves supported npm launchers only for Codex.

## Start working

- **Choose a mode** in the composer. Select `+` for session tools and Agent commands, or type `/` to pick a skill. [Commands and skills](docs/native-reuse.en.md#sessions-and-input) · [Account usage](docs/native-reuse.en.md#account-and-usage)
- **Review actions** before approving them. The Agent controls its own tools. DSH separately checks permissions and arguments for host tools. [Permission settings](docs/permission-policy.en.md)
- **Inspect results** by expanding an edit or opening a file delivered through DSH. Supported formats open in the sidebar. [Tools and results](docs/native-reuse.en.md#tools-and-results)
- **Hand off work** when switching Agents, or start a blank conversation. Review the workspace, summary and attachments before sending. The Agent and its model provider may receive the selected content. [Sessions and handoffs](docs/native-reuse.en.md#sessions-and-input)

[Host tools and archiving](docs/permission-policy.en.md#session-tools) · [Experimental features](docs/native-reuse.en.md#experimental-dsh-features-with-acp) · [Other Agents](docs/agent-compatibility.en.md) · [Report an issue](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/issues)
