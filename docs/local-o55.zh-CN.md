# 在 harness 部署本地 MiniCPM-o 5.5 Q4_K_M

[English](local-o55.md) · 简体中文 · [开发文档](index.zh-CN.md)

在 Apple Silicon Mac 上打开「设置 › 模型与端点 › 本地 MiniCPM-o 5.5 · Q4_K_M」，点「一键部署并使用」。看到「已就绪」后，回到开始页，开启语音和工具调用，新建会话。端点是 `ws://127.0.0.1:8066/v1/realtime`，协议为 `semantic-v5`，无需 Token。不要同时打开旧版部署或另一个模型实例。

## 首次准备

建议 32 GB 统一内存。安装 Xcode Command Line Tools（`xcode-select --install`）与 [uv](https://docs.astral.sh/uv/getting-started/installation/)。首次构建需要 Git、Python 3.12 和 CMake 等依赖，缺少缓存时需要联网。源码运行 harness 的步骤见 [README](../README.zh-CN.md)。

## 权重来源

首次使用无需手动下载。公开版包含 Q4_K_M 主模型和 9 个组件，共约 23 GiB。原始主模型要转换为 LES，下载前会检查剩余下载量及转换空间，建议首次预留 50 GiB。

- **自动选择**（默认）：优先使用完整的本地权重。找不到时从 [ModelScope](https://modelscope.cn/models/openbmb/MiniCPM-o-5_5-gguf) 下载，某个文件失败后自动改从 [Hugging Face](https://huggingface.co/openbmb/MiniCPM-o-5_5-gguf) 下载该文件。
- **ModelScope / Hugging Face**：直接使用指定平台的公开版，不使用手动安装的权重。已有旧版部署、想试公开版时选这两项之一。
- **仅本地**：只检查本地目录，不下载权重。首次编译引擎仍可能需要联网。

两个平台的文件内容相同，共用 `~/Library/Caches/cpm-harness/o55/weights/<版本>/`。下载时显示当前来源和进度，逐文件检查大小和 SHA-256 后才写入正式文件。点击「停止」保留已下载文件和未完成的 `.part`，下次部署可续传，也可切换平台继续。

### 本地目录

「自动选择」和「仅本地」按以下顺序查找：

1. 启动 admin-server 时指定的 `CPM_O55_MODELS` 目录（如有）。
2. 已有部署的 `~/o55-duplex/models`，要求主模型与组件齐全。
3. `~/Downloads/MiniCPM-o-5.5-Q4_K_M`。

测试指定的本地权重时，可在仓库根目录执行 `CPM_O55_MODELS="$HOME/Downloads/MiniCPM-o-5.5-Q4_K_M" pnpm dev`，再从设置页部署。显式指定的目录缺少文件时会直接报错，不会切换到其他权重。

目录布局（也兼容文件名里的 `5_5`）：

```text
model.gguf                         # 或 MiniCPM-o-5_5-Q4_K_M.gguf
audio/MiniCPM-o-5.5-audio-F16.gguf
vision/MiniCPM-o-5.5-vision-F16.gguf
tts/MiniCPM-o-5.5-tts-F16.gguf
tts/projector.gguf                 # 或 MiniCPM-o-5_5-projector-F16.gguf
token2wav-gguf/causal_hift.gguf
token2wav-gguf/encoder.gguf
token2wav-gguf/flow_extra.gguf
token2wav-gguf/flow_matching.gguf
token2wav-gguf/prompt_cache.gguf
```

启动时检查 GGUF 文件头和语音缓存步数。按 [llama.cpp-omni 的部署说明](https://github.com/OpenBMB/llama.cpp-omni/blob/151327f1755f0f63c5dd5e3b7ad1245d160ae09f/docs/SKILL.md) 编译固定版本的 Metal 引擎。在独立构建目录中按 5 步或 10 步缓存选择语音配置。已有 LES 权重直接复用，原始权重会转换并逐字节验证，建议额外留出至少 25 GiB。构建与转换结果缓存在 `~/Library/Caches/cpm-harness/o55/`；运行时仍需要原始目录中的组件。

## 启动与停止

- harness 管理引擎（回环端口 19095）和本地 WebSocket 网关（8066），不需要启动 Demo 或 Python worker。端口被占用时先关闭旧实例，再重试。
- 服务加载成功后自动保存并切换前台语音端点。若配置文件锁定了端点或部署时刷新了页面，可在解除锁定后点「使用」。后台任务模型需单独配置。
- 一次只支持一个会话，工具在会话开始时注册。长提示词首次加载可能超过 30 秒，本地会话会等至少 120 秒。请等「模型准备中」消失再说话：收到 `session.created` 后才开启麦克风上行，准备期间的声音不缓存、不补发，也不补静音。工具调用模式可能慢于实时。
- 「停止」可取消准备或结束部署。退出 harness 管理服务也会停止引擎。已保存的端点和缓存保留；下次使用前重新点「一键部署并使用」，或切换其他语音端点。

## 部署接口

仅限本机访问管理服务：

- `POST /api/v1/local/o55/start`：请求体如 `{"source":"modelscope"}`。可选值为 `auto`（默认）、`modelscope`、`huggingface`、`local`。
- `GET /api/v1/local/o55`：查询阶段、目录、端点及下载进度，不触发下载。`phase` 为 `ready` 时可以连接。
- `POST /api/v1/local/o55/stop`：取消下载、准备或停止服务。

两个仓库的提交版本、文件路径、字节数和 SHA-256 固定在 [hubs.ts](../packages/admin-server/src/o55/hubs.ts)。更新版本时需核对两边的文件内容一致，并确认语音缓存步数与引擎匹配。
