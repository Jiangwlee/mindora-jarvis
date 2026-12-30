# LivePilot 电脑操作模式

[English](livepilot-cua.md) · 简体中文 · [开发文档](index.zh-CN.md)

在 macOS 桌面端把桌宠切到「指令操作」，将控制方式 `cua.route` 选为 `livepilot`，再开始会话。用户可以一边说下一步，一边让电脑执行上一条指令。默认设置仍是 `asr`，原有 `o5` 直控模式也保留。

## 启用条件

前台使用支持工具调用的 MiniCPM-o 5.5 语音连接，开启前后台委派。指令模型使用 `cua.llmEndpoint`、`cua.llmModel` 和 `cua.llmApiKey`。后台要支持 OpenAI 兼容的流式工具调用。如果开启截图，还要能接收图像。无需运行 OpenGenie，也无需向 Python 进程提供密钥。

辅助功能权限用于读取控件和执行键鼠动作。截图需要 macOS 14 及以上和屏幕录制权限。`cua.screenshot=off` 关闭截图，`auto` 在控件稀少、自绘界面或后台要求查看时附图（无录屏权限时只用辅助功能，不阻止启动），`always` 每次观察都附图。AX 文字和所选截图会发送到配置的指令模型。`cua.dryRun=true` 会阻止桌面写入和命令执行，仍可能读取屏幕和调用模型。调试时可用下方完全离线的测试。

改动 CUA 设置会停止正在运行的 LivePilot 队列。请重新开始指令会话，让新配置生效。

## 桌宠和操作提示

![Nova 在浅色和深色背景下的五种状态](nova-states.png)

Nova 两侧的声纹读取当前输入设备的音量。没有输入或麦克风静音时自动收起。执行时光轨环绕，等待回复时歪头显示问号。图中声纹用模拟电平绘制。

LivePilot 卡片默认使用带圆角的 macOS 毛玻璃。`style.background` 为 `transparent`、`none` 或自定义颜色时不加原生底板，卡片内容自行决定透明度。`widget` 和 `fullscreen` 默认透明。

![星球 Nova 的聆听、思考、执行和询问状态，以及窗口高亮、点击与快捷键示例](nova-preview.png)

图中是模拟窗口。实际操作时，覆盖层根据 macOS 返回的窗口和控件位置绘制边框，鼠标指向当前操作点，拖拽显示路径，滚动显示方向。快捷键分键显示，普通字符和整段文本统一显示「正在输入」。这些标记表示操作位置和动作，执行结果看桌宠回执。按 Esc 或手动接管后，LivePilot 清除标记。系统开启减少动态效果时，指针直接定位。

每个显示器使用独立的透明、点击穿透窗口。新版桌面壳自带覆盖层。用尚未支持覆盖层的旧 macOS 壳加载本地开发构建时，先运行 `bash desktop/dev/build-overlay-host.sh`，将 `CPM_DESKTOP_RESOURCES` 指向仓库根目录，并给开发进程设置 `CPM_DEV_OVERLAY_HOST=1`。该兼容进程只加载本机 `/overlay`，跟随服务退出。新版壳无需开启它，以免重复绘制。

## 用 BlackHole 测语音输入

在桌宠麦克风菜单里明确选择 `BlackHole 2ch`，系统输出保留耳机或扬声器。点桌宠，等它进入聆听状态。在 Genie 语音测试台的「快速发送」打开「单句同时发给 Genie」，点「立即播放」。音色「试听」只走本机，剧本和 `genie-say` 会检查 Genie 的收音状态。测试台显示的 Genie 状态不代表桌宠的收音状态。测试桌宠时可先关闭 Genie 的「听」，避免两边同时执行。

指定 BlackHole 时，会话和输入电平检测都会关闭浏览器的回声消除、降噪和自动增益，避免 WebKit 把回送音频当作回声。切回物理麦克风或跟随系统默认时恢复原有处理。会话中点麦克风菜单看电平，服务端检查 `uplink_rms`。文字指令执行成功不能说明语音收到了。

## 怎样判断一条操作完成了

例如用户说「打开访达，然后进入下载目录，找出两个 PDF 并排显示」。前台通过 `delegate_task` 分步委派。工具返回 `queued` 表示排队成功。后台依次观察当前窗口、调用 `act` 或 `ops_group`、核对回执和界面变化。两扇窗口都占据约定的可用半屏后，布局核验才通过。桌宠收到的 `cua.event` 用不同的 `commandId` 区分队列条目。模型主动结束和已验证的窗口几何结果是两种证据，不能只凭 `done` 推断所有操作都已实机核验。

语音和文字委派共用 `livepilot.worker`。MiniCPM-o 5.5 听清一步就提交一步，入队即返回静默回执。后台一次只操作一扇目标窗口。单独打开白名单应用可直达本机，核对进程和前台窗口。连续按键和固定控件可用 `ops_group`，每步检查接管和窗口变化，组后重新观察。问答卡、图片和画布仍由同一个规划器处理。

| 用户意图 | `cmd` | 执行行为 |
| --- | --- | --- |
| 下一步、补充 | `new`、`also` | 排队或补充当前任务，长停顿不会清空队列 |
| 改主意 | `replace` | 取消当前工作和排队操作，切到新目标 |
| 全部停止、只跳当前 | `stop`、`skip` | 清空队列或保留后续条目 |
| 暂停、继续 | `pause`、`resume` | 保留任务和执行顺序 |
| 删除、提前、改目标 | `drop`、`front`、`edit` | 按队列编号操作 |
| 回答问题 | `answer` | 绑定当前问题，保留确认和跳过规则 |
| 改变回复方式 | `preference` | 只在本次会话更新语音偏好 |

点击按钮、输入文字、跳过和取消通过 `cua.answer` 的问题 ID 处理。需要确认的动作仍须确认同一窗口上的同一操作。接管键鼠暂停，Esc 停止。

同一队列项会在内存里保留最近 12 次导航尝试，包括工具回执和界面前后的状态编号。即使点击和按键都成功，规划器也能看到来回切换的顺序。再次从同一状态执行同一操作并回到相同结果时，后续重放会在执行前被拦截。用户明确要求重复指定次数时沿用原有计数规则。回答「换一种方法」后保留这些证据，重新观察当前界面。更改队列目标或进入下一项后单独计数。操作摘要不写入磁盘，不保存截图或输入正文。`livepilot_recovery` 和 `livepilot_replay_blocked` 记录恢复和拦截次数。

单独要求打开文档、下载、图片等系统目录时，优先通过 `act.open` 打开相应的用户目录，核对 Finder 前台窗口和目录名。`livepilot_folder_open` 中的 `verified` 表示核对结果。复合指令、带其他路径的指令、用户有补充要求或演练模式仍走规划器。

普通桌面截图排除助手卡片。简笔画等单独绘图任务直接参考原图，核对画布加载、渲染错误和原卡片回执后结束。需要检查现有画布时，`card_read` 可提供单张 WebView 预览。关闭截图、卡片包含表单或设置 `preview=false` 时不自动附图。`livepilot_card_receipt` 仅记录画布、预览和成功标记。

## 和 OpenGenie 的接法差异

LivePilot 借鉴 OpenGenie Skydive 的全双工电脑操作方式：前台持续听取语音指令，后台观察并操作当前窗口。它使用桌面端自己的麦克风和本机辅助进程，无需另外安装 OpenGenie。

- `screenshot=auto` 不会绕过系统权限。不能截图时，连续两次只刷新且界面不变会停下提问。当前任务中的关键词与聚焦搜索框内容一致时，同名可定位结果优先进入 AX 列表，模型仍须核对类别和打开后的内容。`CUA_TRACE=1` 的 `livepilot_obs` 只记数量、耗时和标记（含 `capture_blocked`、`search_active`、`search_hits`），不记搜索词或元素内容。
- `interaction-bridge` 仅将 LivePilot 语音交给 MiniCPM-o 5.5 理解，禁用独立转写。前台只注册 `delegate_task`，按当前模型配置决定是否生成聊天音频。开启语音回复时，主会话和朗读连接都通过 `tts_prompt_audio` 提交与 OpenGenie 相同的随包默认 WAV。若资源缺失，保留语音输入和文字回复。委派和操作回执保持安静。用户可说“先别说话”“以后做完都说一声”“恢复默认”。明确的会话偏好持续到断开，临时偏好持续五分钟。偏好只匹配明确表达，不额外请求语言模型。
- 问题先显示，短问题和按需朗读的结果通过同一 MiniCPM-o 5.5 端点的无工具连接读取。只送朗读文字和静音，不送麦克风或截图。文字或音频未通过核对时保留字幕。开口、点击回答或新委派都会取消前一段朗读。
- 纯音频 semantic-v5 连接每秒分帧，按 `input_id` 配对 ACK。有声输入不等待 ACK。至少两包未确认时，所有 50 毫秒窗口都低于 −44 dBFS 的连续静音才可省略。保留首包尾音、打断、强制提交和工具回执后的时钟。网关排队和连接前的缓冲仍有限。`uplink_rms` 保留本地每一拍，`livepilot_quiet_skipped` 单独计数，`livepilot_outbox_ms` 记录提交给适配器到写入 WebSocket 的时长，`livepilot_start_wait_ms` 记录提交给适配器到服务报告开始处理的间隔，`unit_rtt_ms` 统计到提交完成的总时长。
- 开口时触发节流预热。开启 `cua.speculative` 后，当前语音没有委派或聊天回复时，优先在说话超过 1.8 秒并短暂停顿后提醒 MiniCPM-o 5.5 判断首步。持续说话满 3 秒也可触发。首次提醒不等模型回包，冷启动时随音频按序缓存。之后至少连续收到两次 `no_action` 才能再提醒一次，两次间隔至少 3.5 秒。提醒不包含操作目标，不会自行入队。若仍在说话，单步打开应用经核验后会将简短回执送回 MiniCPM-o 5.5。已委派后的提醒另计，间隔至少 3.5 秒并短暂停顿后继续说话时，最多两次。计算器等待完整算式和后台等待确认期间不发提醒。新一轮开口后，上一轮迟到且尚未入队的委派会被取消，`stop` 仍然生效。已经入队的操作保留。
- 开启预热且间隔大于零时，桌宠进入指令模式或会话结束回到空闲时，会提前建立一条 MiniCPM-o 5.5 连接。仅提交会话初始化信息，包含工具描述、提示词和配置的随包音色，不开麦，不截图，不执行工具。遇到排队就释放，最多保留 60 秒，不循环续连。空闲超过 60 秒后，鼠标重新移入桌宠窗口可再次预热。点击后仍会检查端点、鉴权、工具和提示词是否一致。复用时 `bridge.livepilot_preconnect` 记录点击时连接是否已就绪。开场规则在第一包音频之前发送。
- `cua.prewarmEnabled` 和 `cua.prewarmIntervalSec` 也控制后台规划模型的预热。后台预热只发一个最多生成 1 token 的请求，不触发并发补发。需要模型规划时取消未完成的预热。
- `livepilot-session.ts` 启动一个 Python 队列进程。模型请求走 Node 的 `CuaPlanStream`，保留超时和并发补发机制。后台用专用中文提示词。`cua.maxRounds` 默认 6，最多 30。`cua.maxSteps` 默认 12，组合动作按条计数，单组最多 16 步。Shell 仅限只读命令白名单，经 Harness 的 `executor` 策略检查，演练时禁用。
- 桌面操作通过 `desktop/cua-helper` 的 `livepilot` 方法执行。屏幕指示复用 Harness 覆盖层。卡片由辅助进程内的 WebKit 渲染，支持创建、列举、修改、正文和画布回读、关闭。画布只能使用内联资源，不接 OpenGenie 的本地服务、卡片收藏或外部工具。覆盖层和卡片位置行为与 OpenGenie 独立应用有差异。
- 跨会话摘要默认关闭。启用 `cua.livePilotRemember` 后，`CPM_DATA_DIR/cua/livepilot-recent.json` 以 `0600` 权限保留 6 小时内最多 16 条摘要。可能含文件名。输入、剪贴板和敏感任务有过滤，摘要不保存截图和 AX 树。重连只恢复上下文，未完成的任务不会自动执行。关闭记忆或将 `historyTurns` 设为 0 可清除已有摘要。Harness 原有录音和会话日志仍由各自设置管理。

## 本地构建与验证

从仓库根目录运行。开发时用 `uv` 选择 Python 3.12，桌面包使用内置 Python。辅助进程只需系统框架。最后一条测试使用本机 Swift 进程读取 AX，模型由本地固定响应替代，全程演练，不截图、不发送真实按键。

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

用 `CUA_TRACE=1` 查看 `livepilot_speech_start`、`livepilot_first_reminder`、`livepilot_engine`、`livepilot_delegate`、`livepilot_ack`、`livepilot_queue_start`、`livepilot_dispatch`、`livepilot_open_verified`、`livepilot_ops_group` 和 `livepilot_turn`。`speaking` 表示本机语音活动检测状态，含尾部静音。`wait_ms` 表示入队到开始处理的时间，`llm_first_block_ms` 表示规划请求到首个完整工具调用的时间。首个动作请求时间不能代替动作生效时间。验证边说边做时还要对齐录音最后一个有声帧、原生回执以及后续观察。
