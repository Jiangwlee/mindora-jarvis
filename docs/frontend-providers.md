# Foreground providers: Gemini Live, Qwen-Omni Realtime and MOSS Live

English · [简体中文](frontend-providers.zh-CN.md) · [Developer guide](index.md)

MiniCPM-o 5.5 (`o5-adapter.dialect = semantic-v5`) is the default. Three other real-time voice backends support function calling:

| Provider (`o5-adapter.dialect`) | Default model | Endpoint (`backendWsUrl`) | Authentication |
| --- | --- | --- | --- |
| `gemini-live` | `models/gemini-4-live` | `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent` | `x-goog-api-key` header |
| `qwen-omni-realtime` | `qwen3.8-omni-flash-realtime` | DashScope `wss://dashscope.aliyuncs.com/api-ws/v1/realtime` or a gateway using the same protocol | `Authorization: Bearer` |
| `moss-live` | `moss-live-1.0` | Ruiyu `wss://ruiyumaas.com/v1/realtime` with `?model=moss-live-1.0`; upstream `api.mosi.cn` | `Authorization: Bearer` (`MOSS_API_KEY`) |

> OpenAI GPT-Live (`gpt-live`, `/v1/live/sessions`) continues to use client delegation without foreground tools.

Switching providers affects only the foreground. The background brain, tool bridge, judge, evaluation cases, scenarios, metrics and evaluation workflow stay the same. Implementation:

- `packages/core/src/plugins/o5-adapter/wire-dialect.ts`: `WIRE_DIALECTS`, `THIRD_PARTY_REALTIME_DIALECTS`, `DIALECT_CAPABILITIES` and the `createWireCodec` factory.
- `wire-dialect-qwen-omni-realtime.ts`, `wire-dialect-gemini-live.ts` and `moss-live.ts` implement each protocol.
- `o5-adapter/index.ts`: configuration, connection URL (`buildBackendUrl`) and authentication headers (`buildAuthHeaders` / `PROVIDER_TOKEN_ENV`).

## Configuration

Edit the voice model in Settings or put these `o5-adapter` keys in `CPM_CONFIG_FILE` (default `~/.cpm-harness/config.json`). Settings changes apply on the next connection. Restart the app after editing the [configuration file](config-reference.md).

| Key | Meaning | Default |
| --- | --- | --- |
| `dialect` | Select `gemini-live`, `qwen-omni-realtime`, `moss-live` or MiniCPM-o 5.5's `semantic-v5`. | `semantic-v5` |
| `backendWsUrl` | WebSocket URL from the table above. Empty means unconfigured. | `''` |
| `backendToken` | Store the API key in Settings or the environment. Keep it out of examples, code, logs and commits. | `''` |
| `providerModel` | Gemini or Qwen model. Empty selects the provider default. Qwen appends `?model=` unless the URL already specifies it. Gemini sets `setup.model`, adding `models/` if needed. | `''` |
| `mossModel` | MOSS model ID. Empty selects `moss-live-1.0`. A URL's `model=` takes precedence. | `moss-live-1.0` |
| `providerVoice` | Empty selects Gemini's `Zephyr` or Qwen's `Tina`. The MOSS server chooses the voice. | `''` |
| `providerInputTranscription` | Request user captions for logging only. This may incur additional transcription charges. | `false` |
| `providerVadSilenceMs` | Silence in milliseconds before server VAD ends an utterance; 0 uses the server default. | `0` |
| `geminiNonBlockingTools` | Declare Gemini tools as `NON_BLOCKING` so conversation can continue while waiting for background work. | `true` |

MOSS also uses `mossUser` and `mossMemoryScope` (URL `user` and memory scope), `mossPersonaName` and `mossInstructions` (persona and rules in `session.update`), and `mossVideoSource` (camera `0x01`, screen `0x02`).

The bridge assembles task instructions, runtime context, tool routing, delegation rules and tool definitions. The codec joins the init text segments into provider instructions. It omits MiniCPM-o-specific `systemSegments`, reference audio, TTS prompt, checkpoint, `unit_policy` and the `[前台协议]` duplex block. The connection times out if session setup does not complete within `queueDoneTimeoutMs` after connecting.

The first nonempty credential wins:

1. `o5-adapter.backendToken` in the configuration file or Settings.
2. `O5_BACKEND_TOKEN`.
3. Gemini: `GEMINI_API_KEY` or `GOOGLE_API_KEY`; Qwen: `DASHSCOPE_API_KEY`; MOSS: `MOSS_API_KEY`.

Choose one of the examples below. Set the key in Settings or use the indicated environment variable, outside the JSON file.

**Gemini Live** — `export GEMINI_API_KEY=<your-key>`

```json
{
  "o5-adapter": {
    "dialect": "gemini-live",
    "backendWsUrl": "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent",
    "providerModel": "models/gemini-4-live",
    "providerVoice": "Zephyr"
  }
}
```

**Qwen-Omni Realtime** — `export DASHSCOPE_API_KEY=<your-key>`. For a compatible gateway, use its URL and key.

```json
{
  "o5-adapter": {
    "dialect": "qwen-omni-realtime",
    "backendWsUrl": "wss://dashscope.aliyuncs.com/api-ws/v1/realtime",
    "providerModel": "qwen3.8-omni-flash-realtime",
    "providerVoice": "Tina"
  }
}
```

**MOSS Live** — `export MOSS_API_KEY=<your-key>`

```json
{
  "o5-adapter": {
    "dialect": "moss-live",
    "backendWsUrl": "wss://ruiyumaas.com/v1/realtime",
    "mossModel": "moss-live-1.0"
  }
}
```

For these providers **Test connection** performs only a WebSocket handshake. It sends no `session.update`, `setup` or `media.configure`, and opens no billable session. The readiness check validates the URL and credentials without MiniCPM-o-specific warnings such as missing TTS prompt audio.

## Event mapping

The bridge consumes internal semantic events. Codecs translate the wire protocol.

| Harness | gemini-live | qwen-omni-realtime | moss-live |
| --- | --- | --- | --- |
| `session.init` | `{setup}` with model, voice, systemInstruction, `functionDeclarations` (`parametersJsonSchema`) and outputAudioTranscription | Beta `session.update`: `modalities`, `voice`, `turn_detection` and nested Chat tools, without tool_choice | `attach_session` → `session.update` with persona, instructions and flat `session.tools` → `session.updated` → `media.mode(tagged-v1)` + `media.configure(playback:'server')` → `media.configured` → `video.state` / `mic_state` |
| Allow audio | `setupComplete` | `session.updated` | Both `session.updated` and `media.configured` succeed after `session.created` |
| Incoming browser audio: 16 kHz PCM16 chunks as they arrive, no one-second wire units | `realtimeInput.audio` (16 kHz) | `input_audio_buffer.append` (16 kHz) | tagged-v1 binary: `0x00` + 20 ms PCM16LE. Split into 640-byte frames and carry remaining bytes forward. |
| `response.spoken.delta` (24 kHz f32le) | `serverContent.modelTurn.parts[].inlineData` + `outputTranscription` | `response.audio.delta` / `response.audio_transcript.delta`, converting PCM16 to f32le | Binary 48 kHz PCM16LE after `response.audio.context`; emit only the new suffix of each `output.transcript.*` snapshot per run_id. |
| `spoken.end(turn_eos)` | `turnComplete` | `response.done` | Completed `response.ended` without a local interrupt. `response.done` only recovers tool calls. |
| `spoken.end(listen)` on interruption | `interrupted` | `input_audio_buffer.speech_started` during playback | Server VAD `input.speech.started` / `response.interrupted`. Manual interruption suppresses residual output until the end. |
| `response.tool_call.done` | Serialize arguments from `toolCall.functionCalls[]` | `response.function_call_arguments.done` once per call_id. Recover a missing name from `output_item.added/done`. | `response.function_call_arguments.done`. Deduplicate repeats from `response.done.response.output` by call_id and restore original names. |
| `response.tool_call.aborted` | `toolCallCancellation.ids` | — | — |
| `input.tool_result` | `toolResponse` with `{result}`. For NON_BLOCKING use `scheduling: WHEN_IDLE`, or `SILENT` for `【忽略】`. | `conversation.item.create(function_call_output)` + `response.create`. Wait for any current `response.done`. `【忽略】` closes the call without speech. After a new speech turn, use system context as described below. | `conversation.item.create(function_call_output)` followed by `response.create {response:{call_ids:[callId]}}`. Omit `event_id` on both to avoid `invalid_public_request`. |
| `input.interrupt` | Discard remaining audio locally until turnComplete / interrupted. | `response.cancel` and drop remaining audio locally. | Suppress remaining audio and transcripts locally. On `response.interrupted` / `ended`, emit `spoken.end(listen)` to resume. |
| `input.standalone` with `standaloneEnabled` | `realtimeInput.text`; progress uses `clientContent(turnComplete=false)`. | Typed messages and notifications use a user `input_text` item + `response.create`. Progress uses system `input_text` without starting another response. | Unsupported; absent from `DIALECTS_WITH_STANDALONE`. |
| Session errors | WebSocket close code and reason from ws-client; top-level `error` closes the session. | Before `session.updated`, close and pass through the error. Later errors are logged only. | Top-level string/object errors, errors in `session.updated` or `media.configured`, and `session.closing` map to `session.closed`. On `media_configure_failed`, send no binary data. |

In `DIALECT_CAPABILITIES`, all three use `foregroundTools=true` (tools and delegation instructions at init), `forceListen=false` (interrupt via `input.interrupt`), `narratesBackfill=false` (wrap results in spoken delivery instructions), `rotation=false` and `o5Native=false`. Only MOSS sets `video=true`.

## Differences and limits

- **Video:** Gemini and Qwen fall back to audio and display a notice. MOSS sends camera or screen JPEGs over tagged-v1 using `mossVideoSource`.
- **Rotation:** all three use provider session and context limits. Gemini's `goAway` is logged only; MOSS's `session.closing` ends the session.
- **Tool updates:** `input.tool_definition` / `liveToolUpdateEnabled` are unavailable. New tools apply next session.
- **Gemini interrupts:** there is no client cancel frame. Manual interruption mutes output locally while generation continues. Server VAD yields on `interrupted`.
- **MOSS interrupts and tools:** manual interruption also acts locally. VAD yields on `response.interrupted`. Names must match `/^[A-Za-z_][A-Za-z0-9_]{0,63}$/`. The codec aliases reserved `web_search` to `search_web` and skips invalid tools and tools beyond the 128 limit.
- **Gemini NON_BLOCKING:** verified on `models/gemini-4-live`. Disable `geminiNonBlockingTools` for incompatible models. They then wait for tool results before accepting new speech.
- **Qwen results after interruption:** DashScope invalidates pending IDs on a new audio turn. At `speech_started`, the codec switches late results to system context to avoid `Unknown function call id`. It does not send `response.create` while you speak. VAD's next automatic response can use the result.
- **MOSS endpoint:** Ruiyu defaults to `wss://ruiyumaas.com/v1/realtime?model=moss-live-1.0` (upstream `api.mosi.cn`, `moss-live-1.1`). Override with `backendWsUrl`. An explicit URL model wins.
- **Captions:** the foreground writes `delegate_task.message` itself. `providerInputTranscription` is for logging only.
- **Usage:** `response.done.usage` and `usageMetadata` go to the wire log without conversion to seconds in `model_metrics`.
- **MiniCPM-o only:** context estimation, `/v1/info` probing and the voice library.
- **Settings:** saved endpoints recognize all three dialects, including legacy MOSS `api.mosi.cn` URLs. The editor offers `omni`, `gpt-live`, `moss-live`, `gemini-live` and `qwen-omni-realtime`. Gemini and Qwen presets fill in the official address, protocol, model and voice listed above. Saved models and voices use `o5-adapter.providerModel` and `providerVoice`. Select the dialect in the configuration or backend dialect menu.

## Tests

Under `packages/core/test/`:

- `wire-dialect-frontend-providers.test.ts` covers provider switching, validation, URLs, auth, init, audio, tools, results, interruptions and errors. `moss-live.test.ts` exercises handshake gating, aliases, deduplication, framing, suppression, `session.closing` and a real `O5WsClient` with a local stub.
- `o5-adapter-frontend-providers.test.ts` uses a real client and local WebSocket stubs to check headers, gating, results, interrupts, MOSS tagged-v1 audio and media failures, and Gemini binary frames.
- `interaction-bridge-frontend-providers.test.ts` checks tools, exclusion of MiniCPM-o protocol segments, delegation results and interruptions.
- Recorded live checks (2026-12-17; short sessions with `delegate_task`, backfill and spoken completion):
  - Google `models/gemini-4-live` accepted `parametersJsonSchema` and `NON_BLOCKING`, emitted a toolCall and spoke after a `WHEN_IDLE` toolResponse through turn_eos.
  - Qwen `qwen3.8-omni-flash-realtime` through a compatible gateway emitted a function_call after session.updated and spoke through turn_eos after the result.
  - Ruiyu `moss-live-1.0` passed real voice input, explicit delegation to the brain, spoken backfill, manual and voice interruption, reconnect and invalid-key 401 checks. Ordinary weather questions tended to get a direct answer. Tagged-v1 input and 48-to-24 kHz output produced no protocol error frames.
