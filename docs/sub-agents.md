# Local coding agents

English · [简体中文](sub-agents.zh-CN.md) · [Developer guide](index.md)

CPM-o Desktop can delegate multi-step coding, file operations and research tasks to command-line agents installed on your computer. The app displays the work and brings questions and approval requests back to you.

## Supported integrations

| Profile | CLI | Default | Alternative |
| --- | --- | --- | --- |
| `claude` | Claude Code | ACP | Native interactive or headless mode |
| `codex` | Codex | ACP | Headless `exec` |
| `grok` | Grok | ACP | Headless mode |
| `opencode` | OpenCode | ACP | Headless mode |
| `openhands` | OpenHands | ACP | Headless mode |
| `dsh` | DeepSeek Harness | ACP | Headless mode |

ACP (Agent Client Protocol) lets the app handle sessions, questions and permissions consistently across agents. Available commands, models and features depend on your CLI version and service account.

Claude Code and Codex also offer native alternatives. Switch in Settings if the npm registry is unreachable or you need a CLI's native interaction features. Prefer ACP for the other profiles.

## Installation and sign-in

Follow the CLI vendor's instructions to install the program and sign in. CPM-o Desktop does not create service accounts or write CLI login credentials to the project configuration.

Enable the profile in **Settings → Tasks and tools**, select a workspace and adjust the model and permissions as needed. The first ACP run may download an adapter. On a restricted network, warm up the adapter in Settings beforehand or use a supported native alternative.

## Workspaces and permissions

The coding interface prefers the selected workspace or the only eligible one. It can use a temporary directory if the choice is unclear. Work directly in the workspace or use a separate Git worktree for a session, especially for extensive or experimental changes.

Profile policies govern tool calls. Approval cards let you allow or deny an operation or apply the current session policy. Questions appear on separate cards.

Commands still run with your local user privileges. Isolate risky work and keep keys, tokens and private conversations out of prompts, logs and screenshots.

## Sessions and tasks

The same profile and workspace can resume an earlier session if the CLI supports it. Changing the workspace, deleting session data or switching CLIs may prevent resumption.

View progress and results in the task list. On cancellation the app asks the CLI to stop and cleans up its child processes. After a forced exit, inspect the workspace for unfinished edits.

[User guide](user-guide.md) · [Coding interface](coding-front-door.md) · [Security policy](../SECURITY.md)
