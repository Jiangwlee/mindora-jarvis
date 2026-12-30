# Coding interface

English · [简体中文](coding-front-door.zh-CN.md) · [Developer guide](index.md)

[User guide](user-guide.md) · [Local agents](sub-agents.md) · [Settings](config-reference.md#coding-agent)

`apps/coding-web` is a separate Vite app. During development, open <http://localhost:46180>. In a packaged build, the local server mounts it at `/coding-front/`. Both interfaces share task, permission and session services.

1. Voice sessions identify themselves with `surface: "coding"`. The foreground sends requests via `delegate_task`. With `coding-agent.delegateAgentParam` enabled it can also specify an `agent`.
2. The [coding plugin](../packages/core/src/plugins/coding-agent/) resolves the workspace and agent profile, then runs the local CLI. If no workspace is selected and the choice is ambiguous, it can use a temporary directory. A Git worktree isolates file changes; commands still run with your local privileges.
3. The app stores task state, activity and diffs. Each agent retains its own session ID when you switch agents. On resuming a call, `continueCallHistory` can add previous conversation and tool results to the voice model's context.

The voice model sees the shared screen. To send an image to a coding agent that accepts images, the foreground calls `take_photo` separately. Use a demo project and synthetic conversation when reporting issues.

See the [route tests](../packages/admin-server/test/coding-routes.test.ts) for the API and the [coding agent tests](../packages/core/test/coding-agent.test.ts) for task flow.
