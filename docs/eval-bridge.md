# Evaluation bridge (eval-bridge)

English · [简体中文](eval-bridge.zh-CN.md) · [Developer guide](index.md)

The [evaluation plugin](../packages/core/src/plugins/eval-bridge/) connects an external evaluator to the app's real-time audio path. It reuses the voice adapter and task model without starting the admin interface, perception or desktop pet. Supply your own evaluator.

## Start the bridge

[Build from source](../README.md#quick-start) and configure model endpoints and credentials locally. Set the URL and session ID supplied by the evaluation service in the current process environment.

```sh
node packages/core/dist/eval-bridge-cli.js \
  --url "$CPM_EVAL_BRIDGE_URL" --session "$CPM_EVAL_SESSION_ID" \
  --protocol eval_bridge_v1 --profile full
```

Precedence is CLI arguments, environment variables, configuration file, Settings, then defaults. The evaluator receives audio, transcripts, tool calls and timings. Use synthetic samples and keep connection tokens out of logs and reports.

## Protocols

- `eval_bridge_v1`: the bridge sends `hello` and waits for `ready`. It receives audio frames and emits audio, transcripts, turn boundaries and latency. Tools run locally. The evaluator does not replace foreground tool definitions.
- `o5_semantic_v3` and `gpt_live`: tunnel to existing clients. Frames and available metrics depend on the integration.
- [evalServe](config-reference.md#evalserve) makes the admin service listen locally. It is off by default and requires a token. Use it separately from the outbound bridge above.

## Verification

```sh
pnpm --filter @cpmo/core exec vitest run test/eval-bridge.test.ts test/eval-faces-tunnel.test.ts
```

For comparable results, record the source and dataset revisions, protocol, profile, foreground and background models, tool permissions, sample count and scoring method. See [bridge settings](config-reference.md#evalbridge).
