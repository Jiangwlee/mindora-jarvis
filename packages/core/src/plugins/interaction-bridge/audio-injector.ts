/**
 * 手动音频注入队列（交互桥会话级；纯逻辑，单测直接覆盖）。
 *
 * 语义：
 * - 浏览器把整段音频预解码成 16 kHz 单声道 PCM16 发来（audio.inject），这里按到达顺序排队；
 * - 交互桥在下一块上行音频（audio.chunk，128ms / 2048 样本）到来时，用这里的 take() 取出等长片段
 *   替换麦克风内容（注入期间麦克风被丢弃，由注入片段占位）——音频时钟仍由浏览器持续上行驱动，不会断流；
 * - 一条播完（或中途被 stop）后，下一块上行帧自动恢复麦克风；队列里多条依次播放；
 * - 进度按 250ms 节流发 playing 回执；finished / stopped / error 即时发。
 *
 * 响度归一化（可选）：enqueue 传入 loudness 时对整段做「对齐目标响度 + 峰值保护」后再入队
 * （服务端统一处理，不依赖前端；样本数不变、时长不变，回执口径不变）。不同文件响度差异大，
 * 归一化后注入音频与麦克风语音响度可比，避免过载或听不到。异常时原样入队（旁路纪律）。
 */
import type { AudioInjectStateMessage } from '@cpmo/protocol';
import { normalizeOffline } from '../denoise/loudness';
import { float32ToPcm16, pcm16ToFloat32 } from '../denoise/spectral';

export interface AudioInjectItemInput {
  id: string;
  name?: string;
  pcm16: Uint8Array;
  sampleRate: number;
}

/** 注入音频的响度归一化参数（interaction-bridge 按 denoise 配置面 + 近端麦克风响度解析）。 */
export interface AudioInjectLoudnessOptions {
  /** match＝对齐 referenceDb（近端麦克风响度，缺省回落 targetRmsDb）；target＝对齐 targetRmsDb。 */
  normalize: 'match' | 'target';
  targetRmsDb: number;
  peakLimitDb: number;
  /** match 模式的对齐目标（近端麦克风 RMS dBFS）。 */
  referenceDb?: number;
}

interface ActiveItem {
  id: string;
  name?: string;
  pcm16: Uint8Array;
  totalSamples: number;
  durationMs: number;
  offset: number;
}

export interface AudioInjectTakeResult {
  pcm16: Uint8Array;
  events: AudioInjectStateMessage[];
}

export interface AudioInjectEnqueueResult {
  accepted: boolean;
  events: AudioInjectStateMessage[];
  error?: string;
}

const PROGRESS_INTERVAL_MS = 250;

function baseState(status: AudioInjectStateMessage['status'], queued: number): Omit<AudioInjectStateMessage, 'id'> {
  return { type: 'audio.inject.state', status, queued };
}

export class AudioInjector {
  private readonly pending: ActiveItem[] = [];
  /** pending[0] 的「playing」起始回执是否已发（上一条播完 / 停止后下一条在下一块开始时才发）。 */
  private started = false;
  private lastProgressEmitAt = 0;

  hasPending(): boolean {
    return this.pending.length > 0;
  }

  /** 当前正在播的条目与排队数（诊断 / 测试）。 */
  snapshot(): { active?: { id: string; progressMs: number; durationMs: number }; queued: number } {
    const active = this.pending[0];
    if (active === undefined) return { queued: 0 };
    return {
      active: { id: active.id, progressMs: this.progressMsOf(active), durationMs: active.durationMs },
      queued: this.pending.length - 1,
    };
  }

  enqueue(input: AudioInjectItemInput, loudness?: AudioInjectLoudnessOptions): AudioInjectEnqueueResult {
    const events: AudioInjectStateMessage[] = [];
    if (input.sampleRate !== 16_000) {
      const error = `只接受 16 kHz 单声道音频（收到 ${input.sampleRate} Hz）：请先转成 16 kHz PCM16`;
      events.push({
        ...baseState('error', this.pending.length),
        id: input.id,
        ...(input.name !== undefined ? { name: input.name } : {}),
        error,
      });
      return { accepted: false, events, error };
    }
    if (input.pcm16.length === 0 || input.pcm16.length % 2 !== 0) {
      const error = '音频数据为空或字节数不是偶数（PCM16 不完整）';
      events.push({
        ...baseState('error', this.pending.length),
        id: input.id,
        ...(input.name !== undefined ? { name: input.name } : {}),
        error,
      });
      return { accepted: false, events, error };
    }
    let pcm16 = input.pcm16;
    if (loudness !== undefined) {
      try {
        const normalized = normalizeOffline(pcm16ToFloat32(input.pcm16), loudness, loudness.referenceDb);
        pcm16 = float32ToPcm16(normalized.samples);
      } catch {
        // 归一化异常：原样入队（旁路纪律——响度处理绝不阻断注入）
      }
    }
    const totalSamples = pcm16.length / 2;
    const item: ActiveItem = {
      id: input.id,
      ...(input.name !== undefined ? { name: input.name } : {}),
      pcm16,
      totalSamples,
      durationMs: Math.round((totalSamples / 16_000) * 1000),
      offset: 0,
    };
    const wasEmpty = this.pending.length === 0;
    this.pending.push(item);
    if (wasEmpty) {
      this.started = true;
      events.push({
        ...baseState('playing', 0),
        id: item.id,
        ...(item.name !== undefined ? { name: item.name } : {}),
        progressMs: 0,
        durationMs: item.durationMs,
      });
    } else {
      events.push({
        ...baseState('queued', this.pending.length - 1),
        id: item.id,
        ...(item.name !== undefined ? { name: item.name } : {}),
        durationMs: item.durationMs,
      });
    }
    return { accepted: true, events };
  }

  /**
   * 为一块上行音频（samples 个样本）取注入片段；无待播条目返回 undefined（调用方保留麦克风原片）。
   * 返回的 pcm16 恒为 samples*2 字节：当前条目剩余不足时尾部补零，并立即发 finished。
   */
  take(samples: number, now: number): AudioInjectTakeResult | undefined {
    const active = this.pending[0];
    if (active === undefined || samples <= 0) return undefined;
    const events: AudioInjectStateMessage[] = [];
    if (!this.started) {
      this.started = true;
      events.push({
        ...baseState('playing', this.pending.length - 1),
        id: active.id,
        ...(active.name !== undefined ? { name: active.name } : {}),
        progressMs: this.progressMsOf(active),
        durationMs: active.durationMs,
      });
      this.lastProgressEmitAt = now;
    }
    const out = new Uint8Array(samples * 2);
    let filledSamples = 0;
    const remainingSamples = active.totalSamples - active.offset;
    const copySamples = Math.min(samples, remainingSamples);
    if (copySamples > 0) {
      const from = active.offset * 2;
      const to = from + copySamples * 2;
      out.set(active.pcm16.subarray(from, to), 0);
      active.offset += copySamples;
      filledSamples = copySamples;
    }
    if (active.offset >= active.totalSamples) {
      events.push({
        ...baseState('finished', this.pending.length - 1),
        id: active.id,
        ...(active.name !== undefined ? { name: active.name } : {}),
        progressMs: active.durationMs,
        durationMs: active.durationMs,
      });
      this.pending.shift();
      this.started = false;
      this.lastProgressEmitAt = 0;
    } else if (now - this.lastProgressEmitAt >= PROGRESS_INTERVAL_MS) {
      this.lastProgressEmitAt = now;
      events.push({
        ...baseState('playing', this.pending.length - 1),
        id: active.id,
        ...(active.name !== undefined ? { name: active.name } : {}),
        progressMs: this.progressMsOf(active),
        durationMs: active.durationMs,
      });
    }
    // 注：filledSamples < samples 时 remainder 保持全零（条目播完后的 128ms 块尾静音），不跨条目拼接
    void filledSamples;
    return { pcm16: out, events };
  }

  /** 停止：不带 id 清空当前与整个队列；带 id 移除该条（当前则立刻停止，排队中则移出队列）。 */
  stop(id: string | undefined, now: number): AudioInjectStateMessage[] {
    const events: AudioInjectStateMessage[] = [];
    if (this.pending.length === 0) {
      if (id !== undefined) {
        events.push({ ...baseState('stopped', 0), id });
      }
      return events;
    }
    if (id === undefined) {
      const active = this.pending[0]!;
      events.push({
        ...baseState('stopped', 0),
        id: active.id,
        ...(active.name !== undefined ? { name: active.name } : {}),
        progressMs: this.progressMsOf(active),
        durationMs: active.durationMs,
      });
      this.pending.length = 0;
      this.started = false;
      this.lastProgressEmitAt = 0;
      return events;
    }
    const index = this.pending.findIndex((item) => item.id === id);
    if (index < 0) {
      events.push({ ...baseState('stopped', Math.max(0, this.pending.length - 1)), id });
      return events;
    }
    const removed = this.pending[index]!;
    this.pending.splice(index, 1);
    if (index === 0) {
      events.push({
        ...baseState('stopped', this.pending.length),
        id: removed.id,
        ...(removed.name !== undefined ? { name: removed.name } : {}),
        progressMs: this.progressMsOf(removed),
        durationMs: removed.durationMs,
      });
      this.started = false;
      this.lastProgressEmitAt = 0;
    } else {
      events.push({
        ...baseState('stopped', this.pending.length - 1),
        id: removed.id,
        ...(removed.name !== undefined ? { name: removed.name } : {}),
        durationMs: removed.durationMs,
      });
    }
    void now;
    return events;
  }

  /** 会话收尾：静默清空（不发回执）。 */
  clear(): void {
    this.pending.length = 0;
    this.started = false;
    this.lastProgressEmitAt = 0;
  }

  private progressMsOf(item: ActiveItem): number {
    return Math.min(item.durationMs, Math.round((item.offset / 16_000) * 1000));
  }
}
