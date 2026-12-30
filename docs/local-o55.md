# Run MiniCPM-o 5.5 Q4_K_M locally

English · [简体中文](local-o55.zh-CN.md) · [Developer guide](index.md)

On an Apple Silicon Mac, open **Settings → Models and endpoints → Local MiniCPM-o 5.5 · Q4_K_M** and select **Deploy and use**. Once the status is **Ready**, return to the start page, enable voice and tool calling, and start a new session. The endpoint is `ws://127.0.0.1:8066/v1/realtime`, using `semantic-v5` without a token. Stop any previous deployment or other model instance first.

## First-time setup

We recommend 32 GB of unified memory. Install Xcode Command Line Tools (`xcode-select --install`) and [uv](https://docs.astral.sh/uv/getting-started/installation/). The first build needs Git, Python 3.12, CMake and other dependencies. You need an internet connection for anything not cached. See the [README](../README.md) to run the harness from source.

## Weight sources

No manual download is required. The public release contains the main Q4_K_M model and nine components, about 23 GiB in total. The main model needs conversion to LES. Setup checks the remaining download and conversion space before starting. Allow 50 GiB for the first installation.

- **Automatic** (default): prefer a complete local set. Otherwise download from [ModelScope](https://modelscope.cn/models/openbmb/MiniCPM-o-5_5-gguf), retrying individual failed files on [Hugging Face](https://huggingface.co/openbmb/MiniCPM-o-5_5-gguf).
- **ModelScope / Hugging Face**: use the public release from that platform, ignoring manually installed weights. Choose one to try the public weights alongside an older installation.
- **Local only**: check local directories without downloading weights. The first engine build may still require internet access.

Both platforms serve identical files and share `~/Library/Caches/cpm-harness/o55/weights/<version>/`. Setup shows the active source and progress, then checks each file's size and SHA-256 before moving it into place. **Stop** preserves completed files and unfinished `.part` files. Resume later, even from the other platform.

### Local directories

Automatic and Local only search in this order:

1. `CPM_O55_MODELS`, if set when starting admin-server.
2. `~/o55-duplex/models` from an existing installation, with all components present.
3. `~/Downloads/MiniCPM-o-5.5-Q4_K_M`.

To test a specific set, run `CPM_O55_MODELS="$HOME/Downloads/MiniCPM-o-5.5-Q4_K_M" pnpm dev` from the repository root and deploy from Settings. Missing files in an explicitly selected directory cause an error rather than a fallback.

Expected layout (filenames using `5_5` are also accepted):

```text
model.gguf                         # or MiniCPM-o-5_5-Q4_K_M.gguf
audio/MiniCPM-o-5.5-audio-F16.gguf
vision/MiniCPM-o-5.5-vision-F16.gguf
tts/MiniCPM-o-5.5-tts-F16.gguf
tts/projector.gguf                 # or MiniCPM-o-5_5-projector-F16.gguf
token2wav-gguf/causal_hift.gguf
token2wav-gguf/encoder.gguf
token2wav-gguf/flow_extra.gguf
token2wav-gguf/flow_matching.gguf
token2wav-gguf/prompt_cache.gguf
```

Startup checks GGUF headers and the speech cache step count. Setup builds the pinned Metal engine using the [llama.cpp-omni deployment instructions](https://github.com/OpenBMB/llama.cpp-omni/blob/151327f1755f0f63c5dd5e3b7ad1245d160ae09f/docs/SKILL.md), selecting the 5- or 10-step speech configuration in a separate build directory. Existing LES weights are reused. Conversion of raw weights includes byte-for-byte verification and needs at least 25 GiB of extra space. Builds and conversions are cached in `~/Library/Caches/cpm-harness/o55/`. Keep the original components available at runtime.

## Starting and stopping

- The harness manages the engine (loopback port 19095) and WebSocket gateway (8066). No demo or Python worker is needed. If a port is busy, stop the previous instance and retry.
- After loading, the app saves and selects the foreground voice endpoint. If a file locks the endpoint or you refreshed during deployment, remove the lock if necessary and select **Use**. Configure the background task model separately.
- Only one session can run at once. Tools register at session start. Long prompts may take over 30 seconds to load; the local session allows at least 120 seconds. **Wait for model preparation to finish before speaking.** Microphone transmission starts on `session.created`. Earlier audio is discarded without buffering, replay or silence padding. Tool calling can run slower than real time.
- **Stop** cancels preparation or stops the deployment. Quitting the admin service also stops the engine. The endpoint and cache remain. Select **Deploy and use** again next time or switch to another voice endpoint.

## Deployment API

Access the admin service locally:

- `POST /api/v1/local/o55/start`: for example, `{"source":"modelscope"}`. Choices: `auto` (default), `modelscope`, `huggingface`, `local`.
- `GET /api/v1/local/o55`: read the phase, directories, endpoint and progress without starting a download. Connect when `phase` is `ready`.
- `POST /api/v1/local/o55/stop`: cancel downloading or preparation, or stop the service.

[hubs.ts](../packages/admin-server/src/o55/hubs.ts) pins each repository revision, path, byte count and SHA-256. For updates, verify that both repositories provide identical files and the speech cache step count matches the engine.
