/**
 * 会话开场预热（interaction.sessionOpenerEnabled / sessionOpenerPrompt）：O5 会话 session.created 后、用户开口前，
 * 自动注入一条 standalone 引子（origin=typed，由方言 codec 包成「当作用户在跟你说话」），让语音模型主动说一句开场白，
 * 缓解「停在 listen 不回复」。纪律：
 * - 开关开 + O5 语音模型（semantic-v5）+ standaloneEnabled 开 + 首个后端会话建立 → 发一次（默认文案 / 自定义文案）；记 session_opener_sent。
 * - 总开关关（standaloneEnabled=false）→ 不发，记 session_opener_skipped(channel_unsupported)。
 * - gpt-live（支持 standalone 但非 O5 语音模型）→ 不发，记 session_opener_skipped(dialect_excluded)。
 * - 细开关关（sessionOpenerEnabled=false）→ 不发，记 session_opener_skipped(disabled)。
 * - 每会话只注入一次：第二次 session.created（轮换 / 重连）不重发，记 session_opener_skipped(already_fired)。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from 'cordis';
import type { InteractionServerMessage, O5ClientEvent } from '@cpmo/protocol';
import { UNIT_PCM16_BYTES } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { ContentBlockStore } from '../src/services/content-blocks';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as wireLedgerPlugin from '../src/plugins/wire-ledger';
import * as forkPlugin from '../src/plugins/fork';
import * as taskSessionPlugin from '../src/plugins/task-session';
import * as o5AdapterPlugin from '../src/plugins/o5-adapter';
import * as brainPlugin from '../src/plugins/brain';
import * as bridgePlugin from '../src/plugins/interaction-bridge';
import type { LlmClient } from '../src/plugins/brain';
import * as userPromptPlugin from '../src/plugins/user-prompt';
import * as agentRunnerPlugin from '../src/plugins/agent-runner';
import * as codingAgentPlugin from '../src/plugins/coding-agent';
import { ExecutorService } from '../src/services/executor';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const V4 = { dialect: 'semantic-v5' };
const LIVE = { dialect: 'gpt-live', backendWsUrl: 'wss://live.invalid/v1/live/sessions' };
/** 与 interaction-bridge DEFAULT_SESSION_OPENER_PROMPT 逐字一致（内置默认引子）。 */
const DEFAULT_OPENER = '用户刚刚接通语音，还没开口。请你主动、自然地用一句话简短打招呼，并询问有什么可以帮忙的。保持口语、简短。';
const contexts: Context[] = [];
const tick = () => new Promise((resolve) => setImmediate(resolve));
const stubLlm: LlmClient = { chat: async () => ({ content: '好的。', toolCalls: [] }) };
type Standalone = Extract<O5ClientEvent, { type: 'input.standalone' }>;
const standalones = (events: readonly O5ClientEvent[]) => events.filter((event): event is Standalone => event.type === 'input.standalone');

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
});

/** 只装会话主干（不连真端点）；o5-adapter / interaction config 在插件装载前写入；created !== false 时派发首个 session.created。 */
async function createHarness(
  config: Record<string, unknown>,
  options: {
    fc?: boolean; created?: boolean; interaction?: Record<string, unknown>; coding?: Record<string, unknown>;
    surface?: 'coding' | 'cua'; cuaFrame?: string; livePilotCalls?: unknown[]; onLiveClose?: () => void;
    asrSpy?: () => void; disableTranscription?: () => void; standby?: boolean;
  } = {},
) {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(ContentBlockStore);
  ctx.plugin(AgentBusService);
  // coding 前台插件（给了 coding 配置才装）：开场白在 coding 前台会话里另看 coding-agent.sessionOpenerEnabled
  if (options.coding !== undefined) ctx.plugin(ExecutorService, { workspacesRoot: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-opener-')), 'workspaces') });
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  for (const [key, value] of Object.entries(options.coding ?? {})) ctx.configCenter.set('coding-agent', key, value);
  ctx.configCenter.set('o5-adapter', 'backendWsUrl', 'wss://203.0.113.10:7029/e/demo/v1/realtime?mode=audio');
  for (const [key, value] of Object.entries(config)) ctx.configCenter.set('o5-adapter', key, value);
  for (const [key, value] of Object.entries(options.interaction ?? {})) ctx.configCenter.set('interaction', key, value);
  ctx.plugin(wireLedgerPlugin);
  ctx.plugin(forkPlugin);
  ctx.plugin(taskSessionPlugin);
  ctx.plugin(o5AdapterPlugin);
  ctx.plugin(brainPlugin, { llm: stubLlm });
  if (options.coding !== undefined) {
    ctx.plugin(userPromptPlugin);
    ctx.plugin(agentRunnerPlugin);
    ctx.plugin(codingAgentPlugin);
  }
  if (options.surface === 'cua') {
    // 假 cua 插件：O5 路线 live 会话 + 视频帧泵；captureVideoFrame 永远截回同一帧（模拟 cua-helper 的真实屏幕帧）。
    const frame = options.cuaFrame ?? Buffer.from([0xff, 0xd8, 0xc0]).toString('base64');
    if (options.asrSpy) ctx.provide('asr', { enabled: true, streamBegin: options.asrSpy } as never);
    if (options.disableTranscription) ctx.provide('recording', {
      enabled: true, disableTranscription: options.disableTranscription, feedUserAudio() {}, noteUnit() {}, endSession() {},
    } as never);
    ctx.provide('cua', {
      config: { speculative: true, prewarmIntervalSec: 60 }, enabled: true, prewarmEnabled: true,
      status: () => ({ llmConfigured: true }),
      route: options.livePilotCalls ? 'livepilot' : 'o5',
      warmUp: () => undefined,
      openLiveSession: () => ({
        commandId: 'cua-live-test',
        // Trap reintroduction of the old partial-transcript path, even with speculative mode on.
        probe: options.asrSpy,
        answer: (reply: unknown) => options.livePilotCalls?.push(reply),
        callTool: async (call: unknown) => { options.livePilotCalls?.push(call); return { ok: true, text: '{}' }; },
        close: () => options.onLiveClose?.(),
      }),
      captureVideoFrame: async () => frame,
      o5Prompt: () => 'CUA_O5_PROMPT',
    } as never);
  }
  ctx.plugin(bridgePlugin, { connect: async () => {} });
  await tick();
  contexts.push(ctx);
  const messages: InteractionServerMessage[] = [];
  const outbound: O5ClientEvent[] = [];
  ctx.o5.onOutbound((event) => outbound.push(event));
  if (options.standby) {
    const connect = vi.spyOn(o5AdapterPlugin.O5WsClient.prototype, 'connect').mockImplementation(async function (this: o5AdapterPlugin.O5WsClient) {
      this.dispatch({ type: 'session.created', session_id: 'standby-ready' });
    });
    try { ctx.interactionBridge.prepareLivePilot(true); } finally { connect.mockRestore(); }
  }
  const duplex = ctx.interactionBridge.createDuplex();
  duplex.onMessage((message) => messages.push(message));
  duplex.start();
  duplex.handleClientMessage({ type: 'session.start', options: { muteOnConnect: false, ...(options.fc !== undefined ? { fc: options.fc } : {}), ...(options.surface !== undefined ? { surface: options.surface } : {}) } });
  await tick();
  await tick();
  const fireCreated = async (sessionId: string): Promise<void> => {
    ctx.o5.ws.dispatch({ type: 'session.created', session_id: sessionId });
    await tick();
  };
  if (options.created !== false) await fireCreated('stub-sess-1');
  const notes = (type: string): Array<Record<string, unknown>> =>
    (ctx.sqlite.db.prepare('SELECT event_json FROM wire_events WHERE event_type = ? ORDER BY id').all(`bridge.${type}`) as Array<{ event_json: string }>).map(
      (row) => JSON.parse(row.event_json) as Record<string, unknown>,
    );
  return { ctx, duplex, messages, outbound, fireCreated, notes };
}

describe('会话开场预热：session.created 后主动注入一条开场引子', () => {
  it('v4 + 文本通道开 + 首次 created：发一次默认引子（origin=typed，outbound 不带 origin 字段），记 session_opener_sent', async () => {
    const { outbound, notes } = await createHarness({ ...V4, standaloneEnabled: true });
    expect(standalones(outbound)).toEqual([{ type: 'input.standalone', text: DEFAULT_OPENER }]);
    expect(notes('session_opener_sent')).toEqual([expect.objectContaining({ chars: Array.from(DEFAULT_OPENER).length })]);
    expect(notes('session_opener_skipped')).toEqual([]);
  });

  it('coding 前台会话：默认不打招呼（coding-agent.sessionOpenerEnabled 默认关），记 skipped(coding_surface_disabled)；打开就照常发', async () => {
    const off = await createHarness({ ...V4, standaloneEnabled: true }, { coding: {}, surface: 'coding' });
    await tick();
    expect(standalones(off.outbound)).toEqual([]);
    expect(off.notes('session_opener_skipped')).toEqual([expect.objectContaining({ reason: 'coding_surface_disabled' })]);
    const on = await createHarness({ ...V4, standaloneEnabled: true }, { coding: { sessionOpenerEnabled: true }, surface: 'coding' });
    expect(standalones(on.outbound)).toEqual([{ type: 'input.standalone', text: DEFAULT_OPENER }]);
    // session.state 回报发起界面（台账据此标会话、coding 前台只回灌自己的）
    const states = on.messages.filter((message) => message.type === 'session.state');
    expect(states.length).toBeGreaterThan(0);
    expect(states.every((message) => message.type === 'session.state' && message.surface === 'coding')).toBe(true);
  });

  it('原管理界面会话（不带 surface）：coding 前台的开关关着也照常打招呼；session.state 不带 surface', async () => {
    const { outbound, messages } = await createHarness({ ...V4, standaloneEnabled: true }, { coding: {} });
    expect(standalones(outbound)).toEqual([{ type: 'input.standalone', text: DEFAULT_OPENER }]);
    expect(messages.some((message) => message.type === 'session.state' && message.surface !== undefined)).toBe(false);
  });

  it('自定义引子文案：发自定义文案（非默认）', async () => {
    const custom = '你好呀，我在，有什么可以帮你的吗？';
    const { outbound } = await createHarness({ ...V4, standaloneEnabled: true }, { interaction: { sessionOpenerPrompt: custom } });
    expect(standalones(outbound)).toEqual([{ type: 'input.standalone', text: custom }]);
  });

  it('gpt-live + 文本通道开：开场引子是 MiniCPM-o 5.5 语音模型特性，不对 gpt-live 注入，记 skipped(dialect_excluded)', async () => {
    // gpt-live 的就绪 lifecycle(session.created) 由解码服务端 session.started 帧产生（见 wire-dialect-gpt-live）
    const { ctx, outbound, notes } = await createHarness({ ...LIVE, standaloneEnabled: true }, { created: false });
    ctx.o5.ws.dispatch({ type: 'session.started', session: { id: 'live-1' } });
    await tick();
    expect(standalones(outbound)).toEqual([]);
    expect(notes('session_opener_sent')).toEqual([]);
    expect(notes('session_opener_skipped')).toEqual([expect.objectContaining({ reason: 'dialect_excluded' })]);
  });


  it('semantic-v5 + standalone 总开关关：文本通道不可用，不发，记 skipped(channel_unsupported)', async () => {
    const { outbound, notes } = await createHarness({ ...V4, standaloneEnabled: false });
    expect(standalones(outbound)).toEqual([]);
    expect(notes('session_opener_skipped')).toEqual([expect.objectContaining({ reason: 'channel_unsupported' })]);
  });

  it('细开关 sessionOpenerEnabled=false（总开关 + 方言都支持）：不发，记 skipped(disabled)', async () => {
    const { outbound, notes } = await createHarness({ ...V4, standaloneEnabled: true }, { interaction: { sessionOpenerEnabled: false } });
    expect(standalones(outbound)).toEqual([]);
    expect(notes('session_opener_sent')).toEqual([]);
    expect(notes('session_opener_skipped')).toEqual([expect.objectContaining({ reason: 'disabled' })]);
  });

  it('第二次 session.created（轮换 / 重连）：不重发，记 skipped(already_fired)', async () => {
    const h = await createHarness({ ...V4, standaloneEnabled: true });
    expect(standalones(h.outbound)).toHaveLength(1);
    await h.fireCreated('stub-sess-2');
    expect(standalones(h.outbound)).toHaveLength(1); // 仍只有首次那一条
    expect(h.notes('session_opener_skipped')).toEqual([expect.objectContaining({ reason: 'already_fired' })]);
  });
});

describe('cua surface（桌宠「指令操作」O5 路线）：浏览器黑帧不覆盖 cua 帧泵的屏幕帧', () => {
  it('surface=cua：O5 的 unit 视频帧只认 cua 帧泵截屏，浏览器发来的 video.frame 一律丢弃', async () => {
    const cuaFrame = Buffer.from([0xff, 0xd8, 0x11, 0x22]).toString('base64');
    const blackFrame = Buffer.from([0x00, 0x00, 0x00]).toString('base64');
    const { ctx, duplex, messages } = await createHarness({ ...V4, standaloneEnabled: false }, { surface: 'cua', cuaFrame });
    await tick(); // 视频帧泵第一拍（captureVideoFrame → lastVideoFrame）落定
    const framed: Array<string[] | undefined> = [];
    ctx.o5.onUnitFramed((unit) => framed.push(unit.input.video_frames));
    // 浏览器侧在 unit 切点前发来的占位黑帧（旧客户端会发）：必须被丢弃，不能顶掉 cua 刚截到的屏幕帧
    duplex.handleClientMessage({ type: 'video.frame', jpeg: blackFrame, source: 'camera' });
    duplex.handleClientMessage({ type: 'audio.chunk', pcm16: Buffer.alloc(UNIT_PCM16_BYTES).toString('base64'), seq: 0 });
    await tick();
    await tick();
    expect(framed).toEqual([[cuaFrame]]);
    // session.state 回报发起界面（浏览器据此不再发黑帧）：最后一条带 surface=cua
    const states = messages.filter((message) => message.type === 'session.state');
    expect(states.length).toBeGreaterThan(0);
    expect(states.every((message) => message.type === 'session.state' && message.surface === 'cua')).toBe(true);
  });
});


describe('LivePilot CUA surface', () => {
  it('uses the Skydive task-only front and one silent dispatch policy', async () => {
    const h = await createHarness({ ...V4, standaloneEnabled: true }, { surface: 'cua', fc: true, livePilotCalls: [] });
    await h.fireCreated('again');
    expect(standalones(h.outbound)).toMatchObject([{ origin: 'progress', text: expect.stringContaining('不要等待用户说完') }]);
    const init = h.outbound.find(event => event.type === 'session.init');
    expect(init?.system.segments).toHaveLength(1);
    const prompt = init?.system.segments[0];
    if (prompt?.kind !== 'text') throw Error('Expected the LivePilot text prompt');
    expect(prompt.text).toContain('ai_non_spoken可提前响应');
    expect(prompt.text).toContain('边说边做');
    expect(prompt.text.slice(0, 600)).toContain('听清“打开计算器”就调用');
    expect(init?.config).not.toHaveProperty('non_spoken_scheduling');
    expect(init?.system.tools[0]?.function.parameters).toMatchObject({
      properties: { cmd: { enum: ['new', 'answer', 'replace', 'stop', 'skip', 'also', 'pause', 'resume', 'drop', 'front', 'edit', 'preference'] } },
    });
  });
  it('claims a ready standby without sending a second init or waiting for another created event', async () => {
    const h = await createHarness({ ...V4, standaloneEnabled: true }, {
      surface: 'cua', fc: true, livePilotCalls: [], created: false, standby: true,
    });
    expect(h.notes('livepilot_preconnect')).toMatchObject([{ ready: true }]);
    expect(h.ctx.o5.preconnectedSessionId).toBe('standby-ready');
    expect(h.outbound.map(event => event.type)).toEqual(['session.init', 'input.standalone']);
    expect(h.messages).toContainEqual(expect.objectContaining({ type: 'cua.event', kind: 'ready' }));
  });
  it('orders the LivePilot policy before cold buffered audio without waiting for session.created', async () => {
    const h = await createHarness({ ...V4, standaloneEnabled: true }, { surface: 'cua', fc: true, livePilotCalls: [], created: false });
    const pcm16 = Buffer.alloc(UNIT_PCM16_BYTES, 32).toString('base64');
    h.duplex.handleClientMessage({ type: 'audio.chunk', pcm16, seq: 0 });
    await tick();
    expect(h.outbound.slice(0, 3).map(event => event.type)).toEqual(['session.init', 'input.standalone', 'input.append']);
    await h.fireCreated('ready');
    expect(standalones(h.outbound)).toHaveLength(1);
  });
  it('forwards consecutive LivePilot audio units before the previous ACK', async () => {
    const { duplex, outbound } = await createHarness(V4, { surface: 'cua', fc: true, livePilotCalls: [] });
    const pcm16 = Buffer.alloc(UNIT_PCM16_BYTES, 32).toString('base64');
    for (let seq = 0; seq < 5; seq++) duplex.handleClientMessage({ type: 'audio.chunk', pcm16, seq });
    await tick();
    expect(outbound.filter(e => e.type === 'input.append').map(e => e.input_id))
      .toEqual(['unit_001', 'unit_002', 'unit_003', 'unit_004', 'unit_005']);
  });
  it('routes an interactive reply directly to the current CUA worker without text injection', async () => {
    const livePilotCalls: unknown[] = [];
    const { duplex, outbound } = await createHarness(V4, { surface: 'cua', fc: true, livePilotCalls });
    const answer = { type: 'cua.answer', questionId: '55556c58-55e3-482d-a120-458b667b7777', reply: { kind: 'text', text: '选择蓝色' } } as const;
    duplex.handleClientMessage(answer);
    expect(livePilotCalls).toEqual([answer]);
    expect(JSON.stringify(outbound)).not.toContain('选择蓝色');
  });
  it.each([false, true])('routes microphone audio to O5 alone with recording=%s', async recording => {
    const livePilotCalls: unknown[] = [];
    const asrSpy = vi.fn();
    const disableTranscription = recording ? vi.fn() : undefined;
    const { ctx, duplex } = await createHarness(V4, { surface: 'cua', fc: true, livePilotCalls, asrSpy, disableTranscription });
    if (disableTranscription) expect(disableTranscription).toHaveBeenCalledOnce();
    const framed = vi.fn();
    ctx.o5.onUnitFramed(framed);
    duplex.handleClientMessage({ type: 'audio.chunk', pcm16: Buffer.alloc(UNIT_PCM16_BYTES, 32).toString('base64'), seq: 0 });
    await tick();
    expect(framed).toHaveBeenCalledOnce();
    expect(asrSpy).not.toHaveBeenCalled();
    expect(livePilotCalls).toEqual([]);
    const args = { cmd: 'new', task: '计算五乘四十三减二十一加五等于多少' };
    ctx.o5.handleServerEvent({ type: 'response.tool_call.done', tool_call_id: 'o5-only', name: 'delegate_task', args_raw: JSON.stringify(args) });
    await tick();
    expect(livePilotCalls).toMatchObject([{ name: 'delegate_task', args }]);
  });
  it('keeps O5 audio-only and intercepts delegate_task before Brain', async () => {
    const livePilotCalls: unknown[] = [];
    let closed = false;
    const { ctx, outbound } = await createHarness(V4, { surface: 'cua', fc: true, livePilotCalls, onLiveClose: () => { closed = true; } });
    const init = outbound.find(event => event.type === 'session.init');
    expect(init?.generate_audio).toBe(true);
    expect(init?.tts_prompt_audio).toMatchObject({ source: 'base64', format: 'wav', data: expect.stringMatching(/^UklGR/) });
    expect(init?.system.segments).toHaveLength(1);
    expect(init?.input_mode).toBe('audio');
    expect(init?.system.tools.map(tool => tool.function.name)).toEqual(['delegate_task']);
    expect(JSON.stringify(init?.system.segments)).toContain('LivePilot');
    ctx.o5.handleServerEvent({ type: 'response.tool_call.done', tool_call_id: 'cua-1', name: 'delegate_task', args_raw: '{"cmd":"pause"}' });
    await tick();
    expect(livePilotCalls).toMatchObject([{ name: 'delegate_task', args: { cmd: 'pause' } }]);
    expect(outbound.find(event => event.type === 'input.tool_result' && event.tool_call_id === 'cua-1')).toMatchObject({ result: '{}' });
    ctx.o5.ws.dispatch({ type: 'session.closed', reason: 'test' });
    await tick();
    expect(closed).toBe(true);
  });
});
