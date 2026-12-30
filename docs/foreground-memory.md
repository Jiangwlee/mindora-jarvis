# Foreground memory and session handoff

English · [简体中文](foreground-memory.zh-CN.md) · [Developer guide](index.md)

Foreground memory gives a new connection a bounded amount of conversation context. The background maintains long-term memory separately. See the [architecture](architecture.md) and [user guide](user-guide.md).

| Component | Behavior |
| --- | --- |
| [Raw archive](config-reference.md#foreground-archive) | Off by default. Saves media and messages locally in `foreground-l0/` without size-based cleanup. Disabling affects future sessions only. Deleting a session deletes its archive. |
| [Text compression](config-reference.md#foreground-memory) | Reads committed text from `session_transcript` in batches and extracts summaries and events with source references. It does not automatically summarize raw media. |
| Retrieval | `retrieve_memory` searches titles and returns the original text of relevant events. Keyword search still works without vectors. |
| [Rotation](config-reference.md#rotation) | `rotation.enabled` defaults to off. When enabled, usage from the endpoint or a local estimate determines when to switch. `text` uses model compression; `recent` carries recent text verbatim. |

## Connection handoff

Two-stage prewarming requires an audio session with standalone events and tool calling enabled. The old connection continues to process input while the new one loads memory. During a pause, the bridge synchronizes changes and waits for confirmation. The diagnostic event `prefill_ready` means the new connection is warm; only `prefill_promoted` confirms that it took over.

Keep task identities separate from model call IDs. Background tasks can continue during handoff, but a call ID from the old connection cannot carry a tool result on the new one. See [handoff logic](../packages/core/src/plugins/interaction-bridge/handoff-delta.ts) and the [rotation plugin](../packages/core/src/plugins/session-rotation/).
