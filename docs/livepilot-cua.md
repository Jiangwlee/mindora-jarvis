# LivePilot computer control

English · [简体中文](livepilot-cua.zh-CN.md) · [Developer guide](index.md)

On the macOS desktop app, switch the desktop pet to **Command control**, set `cua.route` to `livepilot`, then start a session. Speak the next instruction while the Mac carries out the previous one. The default route is still `asr`; direct `o5` control remains available.

## Requirements

Use a foreground MiniCPM-o 5.5 voice connection with tool calling and background delegation enabled. Set `cua.llmEndpoint`, `cua.llmModel` and `cua.llmApiKey` for the instruction model. It must support OpenAI-compatible streaming tool calls and, if screenshots are enabled, image input. You do not need to run OpenGenie or provide credentials to the Python process.

Accessibility permission lets the helper read controls and use the keyboard and mouse. Screenshots require macOS 14 or later and Screen Recording permission. Set `cua.screenshot` to `off` for no screenshots, `auto` to include one when controls are sparse, the UI is custom-drawn or the planner requests it, or `always` for every observation. In automatic mode, missing Screen Recording permission limits observations to accessibility data without blocking startup. Accessibility (AX) text and selected screenshots go to the configured instruction model. With `cua.dryRun=true`, the assistant can still read the screen and call the model but cannot change the desktop or execute commands. For offline testing, see the last section.

Changing CUA settings stops the active LivePilot queue. Restart the command session to continue.

## The pet and action feedback

![Five Nova states in light and dark modes](nova-states.png)

The waveforms beside Nova show input volume. They disappear when the microphone is muted or idle. A light trail circles the pet during execution and a question mark appears when it awaits an answer. The illustration uses simulated levels.

LivePilot cards normally use rounded macOS glass. Setting `style.background` to `transparent`, `none` or a custom color removes the native backing and lets the content control transparency. The `widget` and `fullscreen` styles default to transparent.

![Nova listening, thinking, acting and asking, with window, click and shortcut indicators](nova-preview.png)

The illustration uses simulated windows. At runtime, the overlay outlines windows and controls reported by macOS and points to the action location. Drags show a path, scrolls show direction and shortcuts show individual keys. Ordinary characters and complete text appear only as “Typing”. These markers indicate where the action runs. Check the pet's receipt for the outcome. Esc or manual takeover clears the markers. Reduce Motion makes the pointer jump directly to its destination.

Each display gets a transparent, click-through window. Recent shells include the overlay. With an older macOS shell and a local development build, run `bash desktop/dev/build-overlay-host.sh`, set `CPM_DESKTOP_RESOURCES` to the repository root and pass `CPM_DEV_OVERLAY_HOST=1` to the development process. The compatibility host loads only the local `/overlay` page and exits with the service. Leave it disabled on newer shells to avoid duplicate rendering.

## Test voice input with BlackHole

Select **BlackHole 2ch** explicitly in the pet's microphone menu and keep headphones or speakers as the system output. Click the pet and wait for it to start listening. In the Genie voice test console, open Quick Send (快速发送), enable “Send the same sentence to Genie” (单句同时发给 Genie) and click “Play now” (立即播放). Voice previews play locally only. Scripts and `genie-say` check whether Genie is listening. The console shows Genie’s input status, not the pet’s. Turn off listening in Genie when testing the pet so both do not act.

Explicit BlackHole selection disables browser echo cancellation, noise suppression and automatic gain control for the session and input meter. Otherwise WebKit may remove loopback audio as echo. Switching to a physical microphone or the system default restores normal processing. Check the pet's input meter and the server's `uplink_rms` during a call. Successful typed commands do not establish that voice input works.

## Confirm that an action finished

For “Open Finder, go to Downloads and put two PDFs side by side”, the foreground uses `delegate_task` for each step. A `queued` result confirms only that the step entered the queue. The background observes the current window, calls `act` or `ops_group`, checks receipts and observes the result. The layout passes verification only when the two windows occupy the intended halves of the usable display. The pet distinguishes entries by `commandId` in `cua.event`. A model returning `done` does not by itself verify the window geometry or every action.

Voice and text requests share `livepilot.worker`. MiniCPM-o 5.5 submits each complete step and immediately gets a silent receipt. The background targets one window at a time. Opening a single allowlisted app can run locally, with checks on the process and foreground window. For key sequences and stable controls, `ops_group` checks for takeover and window changes at each step, then observes again after the group. The same planner handles questions, images and canvases.

| Intent | `cmd` | Effect |
| --- | --- | --- |
| Next step or addition | `new`, `also` | Queue a step or add to the current task. Long pauses do not clear the queue. |
| Change direction | `replace` | Cancel current and queued work, then switch to the new goal. |
| Stop all or skip one | `stop`, `skip` | Clear the queue or keep later entries. |
| Pause or continue | `pause`, `resume` | Preserve tasks and order. |
| Remove, prioritize or edit | `drop`, `front`, `edit` | Address entries by queue number. |
| Answer | `answer` | Bind the reply to the current question, retaining confirmation and skip rules. |
| Change response style | `preference` | Update voice preferences for this session only. |

Buttons, typed answers, skips and cancellations use the question ID in `cua.answer`. Confirmation must apply to the same action in the same window. Taking over the keyboard or mouse pauses execution; Esc stops it.

Each entry keeps its last 12 navigation attempts in memory, including tool receipts and state IDs before and after each action. Even when clicks and keys succeed, the planner can detect cycles. Repeating the same action from the same state to the same result is blocked before dispatch. Explicit repeat counts are respected. “Try another way” keeps the evidence and triggers a fresh observation. Editing the goal or advancing the queue resets the count. Action summaries stay in memory, without screenshots or typed text. `livepilot_recovery` and `livepilot_replay_blocked` count recoveries and blocked attempts.

A standalone request to open a system folder such as Documents, Downloads or Pictures first tries `act.open`, checking that Finder is in front and the folder name matches. See `livepilot_folder_open` for `verified`. Compound requests, other paths, extra instructions and dry runs still use the planner.

Normal desktop screenshots exclude assistant cards. Simple drawings use the original image and stop after checking the final image, load errors and local card receipt. To inspect an existing canvas, `card_read` can return a single WebView preview. Screenshots off, a form in the card or `preview=false` prevents automatic previews. `livepilot_card_receipt` records only the card operation, canvas presence and success.

## How this integration differs from OpenGenie

LivePilot draws on OpenGenie Skydive's full-duplex design. The foreground listens continuously while the background observes and controls the current window. It uses this desktop app's microphone and local helper. No separate OpenGenie installation is required.

- **Observation:** `screenshot=auto` respects system permissions. After two unchanged refreshes without screen access, the assistant stops to ask. When task keywords match the focused search box, matching results on the current screen rank higher in the AX list. The model must still check their type and opened content. With `CUA_TRACE=1`, `livepilot_obs` logs counts, timings and flags such as `capture_blocked`, `search_active` and `search_hits`, never the query or element text.
- **Speech:** `interaction-bridge` sends LivePilot speech only to MiniCPM-o 5.5 and disables separate transcription. The foreground registers only `delegate_task`. The model settings determine whether chat audio is generated. When voice replies are on, the main and read-aloud connections pass the same bundled default WAV as OpenGenie via `tts_prompt_audio`. Missing audio resources leave voice input and text replies available. Delegation and action receipts stay silent. Say “Stay quiet for now”, “Tell me when you finish each task” or “Restore defaults”. Explicit session preferences last until disconnect; temporary ones last five minutes. Only explicit wording matches, without an extra model request.
- **Questions:** text appears first. A separate connection to the same MiniCPM-o 5.5 endpoint reads short questions and requested results without tools. It receives only the verified text and silence, never microphone input or screenshots. If text or audio verification fails, only captions remain. Clicking, speaking or delegating again cancels the previous reading.
- **Audio flow:** an audio-only `semantic-v5` connection frames one unit per second and matches acknowledgements by `input_id`. Speech does not wait for an ACK. With at least two packets outstanding, continuous silence can be omitted only when every 50 ms window is below −44 dBFS. The first trailing silence packet, interruptions, forced listening and post-tool clock ticks are preserved. Queue and preconnection buffering remain bounded. `uplink_rms` covers every local tick; `livepilot_quiet_skipped` counts omissions. `livepilot_outbox_ms` measures submission to WebSocket write, `livepilot_start_wait_ms` measures submission to the service reporting that processing started, and `unit_rtt_ms` measures time through commit.
- **Early delegation:** speech onset triggers rate-limited prewarming. With `cua.speculative` enabled and no delegation or chat reply yet, a short pause after 1.8 seconds can prompt MiniCPM-o 5.5 to identify a first step. Three seconds of continuous speech can also trigger this. The first reminder does not wait for a response; cold starts buffer it in audio-clock order. A retry requires at least two consecutive `no_action` results and 3.5 seconds between reminders. A reminder contains no target and cannot queue work itself. A verified one-step app launch can report back while you are speaking. After delegation, at most two further reminders are allowed, at least 3.5 seconds apart, on resuming after a short pause. No reminders interrupt arithmetic or pending confirmations. A new utterance cancels late unqueued requests from the previous one, except `stop`. Already queued work stays in place.
- **Voice preconnection:** with prewarming enabled and a positive interval, entering command mode or returning to idle opens a MiniCPM-o 5.5 connection with tool definitions, prompts and the bundled voice. It does not open the microphone, capture the screen or run tools. It releases a queued connection immediately and retains an idle one for at most 60 seconds without looping. Moving back over the pet after 60 idle seconds can trigger another attempt. Clicking checks the endpoint, credentials, tools and prompts before reuse. `bridge.livepilot_preconnect` records readiness at click time. Opening rules precede the first audio packet.
- **Planner prewarming:** `cua.prewarmEnabled` and `cua.prewarmIntervalSec` also govern the planner. It sends one request capped at one output token without hedging, and cancels an unfinished warm-up when planning starts.
- **Queue:** `livepilot-session.ts` launches a Python process. Node's `CuaPlanStream` handles model requests, timeouts and hedged retries. The background uses a dedicated Chinese prompt. `cua.maxRounds` defaults to 6 (maximum 30). `cua.maxSteps` defaults to 12; grouped actions count individually, with at most 16 steps per group. Shell commands are restricted to a read-only allowlist, checked by the harness `executor` policy and disabled in dry runs.
- **Desktop:** `desktop/cua-helper` executes actions via `livepilot`. Indicators reuse the harness overlay. WebKit in the helper renders cards and supports creating, listing, editing, reading text and canvases, and closing cards. Canvases accept inline resources only. They do not connect to OpenGenie local services, saved cards or external tools. Overlay and card placement differ from the standalone app.
- **Session summaries:** off by default. With `cua.livePilotRemember` enabled, `CPM_DATA_DIR/cua/livepilot-recent.json` (mode `0600`) retains up to 16 summaries from the past six hours. They may include filenames. Filtering covers typed input, clipboard data and sensitive tasks. No screenshots or AX trees are stored in summaries. Reconnecting restores context without replaying unfinished tasks. Disable memory or set `historyTurns` to 0 to clear summaries. Separate settings still govern recordings and session logs.

## Local build and verification

Run from the repository root. Development uses `uv` to select Python 3.12. Desktop packages include Python. The helper needs only system frameworks. The last test uses a local Swift process to read AX with fixed local model responses. It runs entirely in dry mode without screenshots or real keystrokes.

```sh
pnpm install --frozen-lockfile
export CPM_LIVEPILOT_PYTHON="$(uv python find 3.12)"
bash desktop/cua-helper/build.sh
pnpm --filter @cpmo/protocol build
pnpm --filter @cpmo/core build
pnpm --filter @cpmo/admin-server build
pnpm --filter @cpmo/admin-web build
pnpm --filter @cpmo/core exec vitest run test/livepilot-speech.test.ts test/session-rotation.test.ts test/cua-livepilot.test.ts test/cua-planner-runner.test.ts test/cua-helper-client.test.ts test/interaction-bridge-session-opener.test.ts
pnpm --filter @cpmo/admin-web exec vitest run test/pet-cua.test.ts
pnpm --filter @cpmo/admin-server exec vitest run test/cua-feed.test.ts
for file in packages/core/test/livepilot/*.py; do "$CPM_LIVEPILOT_PYTHON" -B "$file" || exit 1; done
node scripts/test-livepilot.mjs
```

Set `CUA_TRACE=1` to inspect `livepilot_speech_start`, `livepilot_first_reminder`, `livepilot_engine`, `livepilot_delegate`, `livepilot_ack`, `livepilot_queue_start`, `livepilot_dispatch`, `livepilot_open_verified`, `livepilot_ops_group` and `livepilot_turn`. The `speaking` flag includes the local voice detector's trailing silence. `wait_ms` measures time in the queue; `llm_first_block_ms` measures the time from a planning request to its first complete tool call. A request timestamp does not establish when the action took effect. To verify action during speech, align the final voiced frame with native receipts and subsequent observations.
