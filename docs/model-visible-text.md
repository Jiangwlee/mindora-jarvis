# Model-visible text

English · [简体中文](model-visible-text.zh-CN.md) · [Developer guide](index.md)

Some strings serve two purposes: people see or enter them in the interface, and models read them as input. Editing a display name, hint or instruction can change the voice model’s input (MiniCPM-o 5.5 `session.init`, in `system.tools` or the task segment) or the background task model’s input (tool definitions and results on each ReAct turn).

## Why these changes are easy to miss

The interface can render normally, logs can be clean and ordinary type checks and tests can pass. Weeks later someone notices that the model no longer calls a tool, reads an internal marker aloud or gets a profile name wrong. It can be hard to trace that behavior back to a wording change.

An example from 0.2.60:

- In `0e9cb217`, removing `strict: true` from `WEB_SEARCH_TOOL_DEFINITION` fixed an OpenAI-compatible background gateway that rejected strict definitions with HTTP 400 `upstream_rejected`.
- The interaction bridge included the same constant in `DEFAULT_FOREGROUND_TOOLS`. That edit also changed MiniCPM-o 5.5’s `session.init` payload. The training data used a `tool_description` with `strict`.
- Nothing failed at runtime in the foreground. Six byte-for-byte checks in `foreground-prompt-{training-doc,locales}` caught the change.
- The fix in `c0bc7b4e` restored `strict: true` for the foreground and derived `WEB_SEARCH_TOOL_DEFINITION_RELAXED` for the background. Both share `description` and `parameters` to prevent drift.

## Three paths into the model

1. **Tool definitions** (descriptions, parameter descriptions and enums) go into foreground `session.init` → `system.tools` and into every background chat request. MiniCPM-o 5.5 is sensitive to changes in the tool set (see [architecture, §14](architecture.md#14-red-lines)). Some definitions use getters evaluated on every turn. Database changes can affect the next request without a restart.
2. **Tool results** (`BrainToolResult.spoken`) return to the model as tool messages. The model reads help text before it speaks to the user.
3. **Task text and mailbox updates** such as `【画布事件】…` become input to the next ReAct turn.

## Inventory

Line numbers refer to `release/0.2.62` after `9e658f19`. Search for the symbol if a line has moved. Plugin paths below are relative to `packages/core/src/plugins/` unless otherwise specified. The tests in `model-visible-text.test.ts` check **whether a string reaches the model**, so an ordinary wording change should pass and a broken connection should fail.

### 1. Shared foreground and background tool definitions — highest risk

| Item | Details |
| --- | --- |
| Text and source | `WEB_SEARCH_TOOL_DEFINITION` (`description`, `parameters`, `strict`) in `brain/center-tools.ts:375`; relaxed version at line 418. |
| Path | Foreground: `interaction-bridge/index.ts:596` → `DEFAULT_FOREGROUND_TOOLS` → `composeForegroundPrompt` → MiniCPM-o 5.5 `system.tools`. Background: `createWebSearchTool` uses the derived version without `strict`. |
| Risk | A missing property or an extra sentence can change model behavior without an error. Duplicating the definition by hand lets the two copies drift. |
| Tests | `foreground-prompt-training-doc.test.ts` compares the training fixture `tool_description.json` byte for byte. `foreground-prompt-locales.test.ts` checks the Chinese baseline. Group 1 in `model-visible-text.test.ts` checks the foreground constant, required `strict` flag and a relaxed variant that removes only that flag and shares the same `parameters` object. |

Other entries in `DEFAULT_FOREGROUND_TOOLS` (from `interaction-bridge/index.ts:590`) include `SHOW_CARD_TOOL_DEFINITION` (`packages/protocol/src/show-card-tool.ts`), `CALCULATE_TOOL_DEFINITION` (`brain/calculate-tool.ts`, with a derived foreground description), `MAP_SEARCH_TOOL_DEFINITION`, `RETRIEVE_MEMORY_TOOL_DEFINITION`, `TAKE_PHOTO_TOOL_DEFINITION` and `READING_COMPANION_TOOL_DEFINITIONS`. When only one model needs a change, derive a variant and reuse the unchanged descriptions and parameter objects.

### 2. User-defined agent profile names — high risk

| Item | Details |
| --- | --- |
| Text and source | Names like `claude` and `codex`, plus profile overrides in Capabilities › Sub-agents › Settings. These are user-defined keys in `agent-runner.profiles` (`agentProfileSchema`), merged by `effectiveAgentProfiles` in `agent-runner/profiles.ts`. |
| Path 1 | The `run_agent` description lists available profiles (`runAgentToolDescription` in `agent-runner/report.ts:99` via `toolDescription()` in `agent-runner/index.ts:339`). The `profile` description names `defaultProfile`; its enum lists the choices (`brain/tools.ts:556–557`). |
| Paths 2 and 3 | The `profile` parameter descriptions for `agent_status` and `scan_local_agents` list the profiles (`brain/agent-tools.ts:137,283`). |
| Path 4 | In coding sessions, `delegate_task` can include an `agent` enum and `name=label` pairs (`withDelegateAgentParam` in `interaction-bridge/index.ts:536` and `delegateAgentChoices` in `coding-agent/index.ts:512`). These go directly into MiniCPM-o 5.5’s `session.init`. |
| Risk | Getters expose new names verbatim on the next turn, without escaping or clipping. Removing the lists leaves the model guessing, often choosing `claude`. Path 4 changes the trained tool set and is limited to coding sessions with `coding-agent.delegateAgentParam` enabled. |
| Tests | Partial: `brain-agent-tools.test.ts` covers aliases and key phrases; `delegate-agent-param.test.ts` covers path 4. Group 3 in `model-visible-text.test.ts` checks custom names on paths 1–3. |

### 3. Agent driver labels and installation hints — high risk

| Item | Details |
| --- | --- |
| Text | Driver `label` and `installHint`, e.g. `Claude Code` and instructions to run `npm i -g @anthropic-ai/claude-code` or `brew install claude-code`, then sign in with `claude`. |
| Source | Under `agent-runner/drivers/`: `claude.ts:311/314`, `codex.ts:171/174`, `grok.ts:39/42`, `opencode.ts:109/112`, `openhands.ts:99/102`, `dsh.ts:91/94`, `generic.ts:45/48`. Fields are declared in `types.ts:49/55`. |
| Path | `gateway.ts:82` and `runner.ts:230` copy the fields into `AgentCliStatus`. In `status-report.ts:80`, `unavailableReason` combines the missing binary path and hint. `profileLine` puts this in the `agent_status` result for the model to relay. `run-support.ts:76` also includes it in failed `run_agent` results. |
| Risk | Give actionable installation instructions that fit the 6 KB `AGENT_STATUS_MAX_BYTES` budget and `flatClip(reason, 120)`. For Claude and Codex via ACP, `gateway.ts:65` replaces the driver hint with adapter instructions based on the local cache. |
| Tests | Group 4 in `model-visible-text.test.ts` checks both steps separately: driver → non-adapter status, then status → tool result. |

### 4. User-named favorite canvas templates — high risk

| Item | Details |
| --- | --- |
| Text and source | The `name` from `favorite_canvas` or the canvas interface is stored in `canvas_templates.name` by `favorite` (`canvas/index.ts:346`). At line 454, `templateHints()` joins up to 10 entries (`TEMPLATE_HINT_LIMIT`) as `tpl:<id>=<name>` separated by `、`. |
| Path | `BrainToolExecutor.definitions()` reads the `show_canvas` definition getter each turn (`canvas/index.ts:641`). It appends the hints to the description at line 653. |
| Risk | Names enter the background model verbatim. Without the hints it may use a preset or regenerate custom code instead of reusing a favorite. Without a limit the prompt grows with the database. |
| Tests | `canvas-center.test.ts:253` checks this incidentally. Group 2 in `model-visible-text.test.ts` checks verbatim names and verifies that reading the same getter after saving another template updates the list. |

### 5. Canvas titles in task text

| Item | Details |
| --- | --- |
| Text and source | `【画布事件】画布「<title>」（canvas_id=…）：<action> …` includes a user- or model-supplied title (`canvas/index.ts:339`). |
| Path | An interaction goes through REST to the owning task’s brain mailbox, then into the next ReAct turn. `canvas.mailboxEventsEnabled` defaults to on (lines 67/83). The spoken `show_canvas` result also includes the title (line 684). |
| Risk | Like `【忽略】` and `【追加指令】`, the internal marker `【画布事件】` should not be spoken. Update prompts explaining it if the prefix changes, including the `show_canvas` description at line 652. |
| Tests | Partial: mailbox round trips in `canvas-center.test.ts`. No dedicated marker test. |

### 6. Labels in claimed-action guards

| Item | Details |
| --- | --- |
| Text and source | Each entry in `CLAIMED_ACTION_GUARDS` (`brain/claimed-actions.ts:31` onward) has a label, e.g. `打开文件 / 网页（open_path）` or `写好（file_write 写成文件，或 publish_content_block 登记成内容卡片）`. |
| Path | `unmetClaimedActions()` inserts matching labels into a corrective message starting with `【系统】你的结论说已经…`. The task model gets an extra turn to perform the action it claimed to have completed. |
| Risk | Labels are instructions. Naming tools such as `open_path` is deliberate. Vague text can waste the extra turn and its tokens. |
| Tests | Partial: `dialog-review-1010.test.ts` checks behavior and selected phrases; `brain-map-tool.test.ts` checks the display action. There is no general test for every label reaching the corrective message. |

### 7. Chinese protocol markers — do not translate

| Item | Details |
| --- | --- |
| Text and source | `PIPE_IGNORE_ACK = '【忽略】'` in `brain/reply-routing.ts:24` and `TASK_CANCELLED_BACKFILL_NOTICE = '后台任务已取消。'` in `brain/task-stop.ts:49`. See also the content card marker below. |
| Runtime | `backfillAllPipes`, `closeTaskPipes` and related code in `interaction-bridge/index.ts` send the exact strings. The foreground model recognizes those literals. |
| Prompts | The same strings appear in `DEFAULT_DELEGATION_CONTRACT` (`interaction-bridge/prompts.ts:89/90`), `DEFAULT_DELEGATION_CONTRACT_EN` (`prompts-en.ts:37/38`), `FOREGROUND_DELEGATION_PROTOCOL_EN` (line 70) and both coding prompts (`coding-agent/foreground-prompt.ts:157/188`). |
| Risk | If a prompt says to stay silent on `[ignore]` but receives `【忽略】`, the model may speak the marker or report cancellation as a conclusion. Keep the Chinese literals even in English sessions. `CJK_MARKER_WHITELIST` in `packages/core/test/prompt-locale-harness.ts:98` lists exceptions. `hasCjkOutsideMarkers` flags other CJK text in English prompts and tool descriptions. |
| Tests | `foreground-prompt-locales.test.ts`, `prompt-language-session.test.ts` and `tool-locale.test.ts` check the whitelist. `coding-foreground-prompt.test.ts:19` checks literals. Group 5 in `model-visible-text.test.ts` checks the two constants, their whitelist entries and their use in both languages. |

The third exception, `「已备好内容卡片」`, is repeated in four places: `brain/content-block-tools.ts:178` generates the hint, `packages/protocol/src/show-content-block-tool.ts:92` adds it to the result, and `packages/protocol/src/show-card-tool.ts:232/244` explains how to use it. Update all four together until they share a constant.

### 8. Spoken aliases for agents

| Item | Details |
| --- | --- |
| Text and source | For example, `cloud code / CloudCode / 克劳德扣的` → Claude Code (`claude`); `CloudX / code X / codecs / 扣得克斯 / 寇德克斯` → Codex (`codex`). See `AGENT_PROFILE_ALIASES` and `agentAliasDescription()` in `packages/protocol/src/agent-aliases.ts:65`. |
| Path | The descriptions of `agent_status` and `scan_local_agents` include the list (`brain/agent-tools.ts:130,277`). `resolveAgentProfileAlias` normalizes arguments with the same table. |
| Risk | After removal, a transcript can still contain an alias the model passes along, but the runner may reject it as an unknown profile. |
| Tests | `brain-agent-tools.test.ts:129/169/225` checks individual aliases. |

### 9. Approved foreground extensions in session.init

| Item | Details |
| --- | --- |
| Text and source | The full `name` and `description` of a user or third-party tool. It must be approved, active and enabled for the frontend in the three-level controls. See `frontendDefinitions()` in `tool-registry/index.ts:513`. |
| Path | `interaction-bridge/index.ts:7009` adds the definitions to the foreground tool set. The routing hint `DYNAMIC_TOOLS_HINT` (`foreground-segments.ts:155`, English in `prompts-en.ts:131`) substitutes the tool names for `{tools}` and tells the model to follow their descriptions. |
| Risk | External text reaches MiniCPM-o 5.5’s `session.init`, changing the trained tool set. Review is the point at which to check that content. |
| Tests | Partial: `tool-registry.test.ts` and `foreground-tools.test.ts` cover toggles and routing. No dedicated content test. |

### 10. Agent failures and unknown profiles

| Item | Details |
| --- | --- |
| Text and source | Missing executable (binary path, install hint and where to change `binPath`), unknown profile (enabled names and where to add one) and disabled profile (where to enable it). See `agent-runner/run-support.ts:76` and `agent-runner/index.ts:356/358`. |
| Path | `run_agent` returns `AgentRunResult.error` to the task model, which explains the next steps to the user. |
| Risk | The model relies on these directions to Capabilities › Sub-agents › Settings. If controls move, update the messages or the model will send users to the wrong place. |
| Tests | Partial: failure paths in `agent-runner.test.ts`. No dedicated wording test. |

## Before changing a string

1. **Trace all three paths.** Look for tool and parameter descriptions, enums, `BrainToolResult.spoken`, task text and mailbox updates. Search uses of the constant for `definition`, `spoken`, `mailbox` and `send(`.
2. **Identify the consumers.** The foreground has a trained tool set; the background may use any OpenAI-compatible gateway. For a change to just one, derive a variant like `WEB_SEARCH_TOOL_DEFINITION_RELAXED` and share unchanged descriptions and parameters.
3. **Check for protocol markers.** For `【忽略】`, `后台任务已取消。`, `【画布事件】`, `【后台提问】` and similar markers, update producers and prompts together, including both languages and both coding prompts. Preserve literal Chinese markers in English prompts and keep `CJK_MARKER_WHITELIST` in sync.
4. **Check foreground prompts and definitions against training fixtures.** From `packages/core`, run `npx vitest run test/foreground-prompt-training-doc.test.ts test/foreground-prompt-locales.test.ts`. Coordinate intentional changes with training and update the fixtures; keep the byte-level assertions. When replacing a default prompt, add its previous fingerprint to `HISTORICAL_DEFAULT_FINGERPRINTS` in [prompt-freshness.ts](../packages/protocol/src/prompt-freshness.ts).
5. **Account for user and third-party input.** Profile names, canvas template names and extension descriptions can change every turn. Check item limits and result budgets such as `AGENT_STATUS_MAX_BYTES`.
6. **Add a regression test.** Check that the text reaches the model or that two uses share a source. Avoid freezing incidental wording. Follow `packages/core/test/model-visible-text.test.ts` and update this inventory.
