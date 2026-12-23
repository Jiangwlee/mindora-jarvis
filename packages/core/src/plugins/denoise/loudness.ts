/**
 * 响度归一化（loudness）：纯 TS、零依赖，16 kHz 单声道 PCM16 流 / 离线共用。
 *
 * 测量口径：门控 RMS（dBFS）——沿用 ITU-R BS.1770 / EBU R128 的门控思想
 * （400 ms 块 / 100 ms 步进、绝对门 -70 dBFS、相对门 -10 dB），测量量为 RMS 而非
 * K 加权 LUFS：BS.1770 的 K 加权滤波器系数只对 48 kHz 定义，16 kHz 语音上
 * 重设计的 shelf 对 RMS 的影响约 1 dB 量级，而门控（剔除静音段）才是主要校正项。
 *
 * 三条使用路径：
 * - 离线（试听 /denoise/process、手动注入整段音频）：normalizeOffline——测门控 RMS、
 *   按目标对齐（增益钳 ±24 dB）、峰值超限精确缩放到 ceiling；
 * - 在线流式（会话上行降噪后）：LoudnessCompensator——只对「语音块」（输入显著高于
 *   自身噪声底）估计输入/输出功率比，慢速跟踪 + 块内斜坡 + 软限幅，绝不动样本数；
 * - 注入目标：MicLoudnessTracker——近端麦克风响度的门控功率 EMA，注入音频对齐它。
 */
import type { DenoiseNormalizeMode } from '@cpmo/protocol';
import { pcm16ToFloat32 } from './spectral';

export const LOUDNESS_DB_FLOOR = -120;
/** 门控测量的块长 / 步进（BS.1770 的 400 ms / 75% 重叠同款节奏）。 */
export const LOUDNESS_BLOCK_MS = 400;
export const LOUDNESS_HOP_MS = 100;
/** 绝对门（dBFS）/ 相对门（dB）。 */
const ABS_GATE_DB = -70;
const REL_GATE_DB = 10;
/** 离线归一化增益钳（dB）。 */
export const MAX_OFFLINE_GAIN_DB = 24;
/** 流式补偿增益钳（dB）。 */
export const MAX_STREAM_GAIN_DB = 12;
/** 流式语音门：输入块 RMS 需高于自身噪声底这么多 dB 才参与补偿估计。 */
const SPEECH_FLOOR_MARGIN_DB = 12;
/** 输入噪声底抬升速率（dB/s）：块间只允许缓慢上探，静音间歇不会被当成底噪抬走。 */
const FLOOR_RISE_DB_PER_SECOND = 1;
/** 麦克风响度跟踪：低于该 RMS（dBFS）的块不参与（与 interaction-bridge 的语音门一致）。 */
const MIC_GATE_DB = -45;
/** 麦克风响度 EMA 系数（128 ms 块下 τ ≈ 2.6 s）。 */
const MIC_EMA_ALPHA = 0.05;
/** 流式增益平滑系数（每块向目标靠近 30%，128 ms 块下约 0.5 s 收敛）。 */
const GAIN_SMOOTHING = 0.3;
/** 语音块功率峰值的衰减速率（dB/s）：快攻慢放——瞬时锁定最响的语音块，长停顿里缓慢回落。 */
const PEAK_DECAY_DB_PER_SECOND = 2;
/** 无能量判定：门控 RMS 低于该值（dBFS）视为无声，不做增益。 */
const SILENCE_DB = -80;

export interface LoudnessNormalizeOptions {
  normalize: DenoiseNormalizeMode;
  targetRmsDb: number;
  peakLimitDb: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function dbToPower(db: number): number {
  return Math.pow(10, db / 10);
}

function dbToAmplitude(db: number): number {
  return Math.pow(10, db / 20);
}

/** 全段平均 RMS（dBFS）；空段返回 LOUDNESS_DB_FLOOR。 */
export function rmsDb(samples: Float32Array): number {
  if (samples.length === 0) return LOUDNESS_DB_FLOOR;
  let sum = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const v = samples[i]!;
    if (Number.isFinite(v)) sum += v * v;
  }
  const mean = sum / samples.length;
  if (mean <= 0) return LOUDNESS_DB_FLOOR;
  return Math.max(LOUDNESS_DB_FLOOR, 10 * Math.log10(mean));
}

/** 平均功率（mean square）；非有限样本按 0 计。 */
function meanSquare(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const v = samples[i]!;
    if (Number.isFinite(v)) sum += v * v;
  }
  return sum / samples.length;
}

/** 峰值绝对值。 */
export function peakAbs(samples: Float32Array): number {
  let peak = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const v = Math.abs(samples[i]!);
    if (Number.isFinite(v) && v > peak) peak = v;
  }
  return peak;
}

/**
 * 门控 RMS（dBFS）：400 ms 块 / 100 ms 步进，绝对门 -70 dBFS、相对门 -10 dB
 * （BS.1770 / EBU R128 的门控节奏，测量量为 RMS）。短于一个块的信号退化为整段
 * 平均 RMS（无门控）——注入片段常见 0.2–2 s，保持可预期。
 */
export function gatedRmsDb(samples: Float32Array, sampleRate = 16_000): number {
  if (samples.length === 0) return LOUDNESS_DB_FLOOR;
  const block = Math.max(1, Math.round((sampleRate * LOUDNESS_BLOCK_MS) / 1000));
  const hop = Math.max(1, Math.round((sampleRate * LOUDNESS_HOP_MS) / 1000));
  if (samples.length <= block) {
    const mean = meanSquare(samples);
    return mean <= 0 ? LOUDNESS_DB_FLOOR : Math.max(LOUDNESS_DB_FLOOR, 10 * Math.log10(mean));
  }
  const powers: number[] = [];
  for (let start = 0; start < samples.length; start += hop) {
    const end = Math.min(samples.length, start + block);
    const power = meanSquare(samples.subarray(start, end));
    if (power > dbToPower(ABS_GATE_DB)) powers.push(power);
  }
  if (powers.length === 0) return LOUDNESS_DB_FLOOR;
  let loud = powers.reduce((sum, p) => sum + p, 0) / powers.length;
  const relativeThreshold = loud / dbToPower(REL_GATE_DB);
  const kept = powers.filter((p) => p >= relativeThreshold);
  if (kept.length > 0) loud = kept.reduce((sum, p) => sum + p, 0) / kept.length;
  return Math.max(LOUDNESS_DB_FLOOR, 10 * Math.log10(loud));
}

/**
 * 软限幅：|x| ≤ ceiling 原样通过；超过后在 [ceiling, 1] 之间用 tanh 膝平滑压缩，
 * 渐近线为 0 dBFS——绝不削波成方波，也绝不超过 ±1。
 */
export function softLimit(x: number, ceiling: number): number {
  if (!Number.isFinite(x)) return 0;
  const a = Math.abs(x);
  const limit = Math.min(1, Math.max(0.05, ceiling));
  if (a <= limit) return x;
  const headroom = 1 - limit;
  if (headroom <= 1e-6) return x >= 0 ? 1 : -1;
  const shaped = limit + headroom * Math.tanh((a - limit) / headroom);
  return x >= 0 ? shaped : -shaped;
}

export interface OfflineNormalizeResult {
  samples: Float32Array;
  /** 实际应用的增益（dB，含峰值缩放；0 = 未动）。 */
  gainDb: number;
  /** 归一化前 / 后的门控 RMS（dBFS）。 */
  loudnessBeforeDb: number;
  loudnessAfterDb: number;
  /** 最终峰值（dBFS）。 */
  peakDb: number;
}

/**
 * 离线响度归一化（整段已知，可做精确对齐 + 精确峰值缩放）：
 * - match：对齐 referenceDb（试听＝原始输入的门控 RMS；注入＝近端麦克风响度）；参考缺失时回落 targetRmsDb；
 * - target：对齐 targetRmsDb；
 * - 增益钳 ±24 dB；归一化开启时峰值超限整体精确缩放到 ceiling（无软削波失真）。
 * 参考无能量（match 且 referenceDb ≤ -80）或自身无能量（≤ -80 dBFS）时不做增益。
 */
export function normalizeOffline(
  samples: Float32Array,
  options: LoudnessNormalizeOptions,
  referenceDb?: number,
): OfflineNormalizeResult {
  const beforeDb = gatedRmsDb(samples);
  let gainDb = 0;
  if (options.normalize !== 'off' && beforeDb > SILENCE_DB) {
    const hasReference = referenceDb !== undefined && Number.isFinite(referenceDb);
    const silentReference = hasReference && referenceDb! <= SILENCE_DB;
    const targetDb =
      options.normalize === 'target' ? options.targetRmsDb : hasReference ? referenceDb! : options.targetRmsDb;
    if (!silentReference) gainDb = clamp(targetDb - beforeDb, -MAX_OFFLINE_GAIN_DB, MAX_OFFLINE_GAIN_DB);
  }
  const gain = dbToAmplitude(gainDb);
  const out = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    const v = samples[i]!;
    out[i] = Number.isFinite(v) ? v * gain : 0;
  }
  let peak = peakAbs(out);
  const ceiling = dbToAmplitude(options.peakLimitDb);
  if (options.normalize !== 'off' && peak > ceiling && peak > 0) {
    const scale = ceiling / peak;
    for (let i = 0; i < out.length; i += 1) out[i] = out[i]! * scale;
    gainDb += 20 * Math.log10(scale);
    peak = ceiling;
  }
  return {
    samples: out,
    gainDb,
    loudnessBeforeDb: beforeDb,
    loudnessAfterDb: gatedRmsDb(out),
    peakDb: peak > 0 ? 20 * Math.log10(peak) : LOUDNESS_DB_FLOOR,
  };
}

/**
 * 在线流式响度补偿（降噪输出的增益恢复）：绝不改变样本数 / 音频时钟。
 *
 * - 「语音门」：对每块输入做噪声底最小统计（立即下探、≤1 dB/s 缓慢抬升），只有输入块
 *   RMS 显著高于噪声底（+12 dB）才视为语音块——纯噪声输入（底＝电平）永远不触发补偿，
 *   不会把降噪刚压掉的噪声又抬回来；
 * - 语音块上对输入 / 输出功率做「峰值跟踪」（快攻慢放，衰减 2 dB/s）：锁定语音核心块的
 *   电平，不被跨语音边界的部分覆盖块稀释（250 ms 突发 + 128 ms 块下 EMA 会偏低 ~2 dB）；
 * - match：期望增益＝sqrt(输入语音功率峰值 / 输出语音功率峰值)，即补回降噪对语音的压低；
 * - target：期望增益把输出语音对齐 targetRmsDb；
 * - 增益钳 ±12 dB、块间 30% 平滑（约 0.5 s 收敛）+ 块内线性斜坡（无拉链噪声）；
 * - 输出过 ceiling 软限幅（膝点平滑、渐近 0 dBFS）。
 */
export class LoudnessCompensator {
  private readonly mode: 'match' | 'target';
  private readonly targetRmsDb: number;
  private readonly ceiling: number;
  private inFloorPower: number | undefined;
  private inSpeechPeak: number | undefined;
  private outSpeechPeak: number | undefined;
  private gain = 1;

  constructor(options: LoudnessNormalizeOptions) {
    this.mode = options.normalize === 'target' ? 'target' : 'match';
    this.targetRmsDb = options.targetRmsDb;
    this.ceiling = dbToAmplitude(options.peakLimitDb);
  }

  /** 当前增益（dB；测试 / 观测用）。 */
  get currentGainDb(): number {
    return 20 * Math.log10(this.gain);
  }

  /**
   * 处理一块：input＝降噪前上行、output＝降噪后（增益前），返回与 output 等长的补偿结果。
   * 两个数组等长（调用方保证，等长是音频时钟红线）。
   */
  process(input: Float32Array, output: Float32Array): Float32Array {
    if (output.length === 0) return output;
    const inPower = meanSquare(input);
    const outPower = meanSquare(output);
    if (this.inFloorPower === undefined) {
      this.inFloorPower = inPower;
    } else if (inPower < this.inFloorPower) {
      this.inFloorPower = inPower;
    } else {
      const rise = dbToPower((input.length / 16_000) * FLOOR_RISE_DB_PER_SECOND);
      this.inFloorPower = Math.min(inPower, this.inFloorPower * rise);
    }
    const speechMargin = dbToPower(SPEECH_FLOOR_MARGIN_DB);
    if (inPower > this.inFloorPower * speechMargin) {
      // 语音块功率峰值跟踪（快攻慢放）：立即锁定最响的语音块、随后每块缓慢回落 2 dB/s
      const decay = 1 / dbToPower((input.length / 16_000) * PEAK_DECAY_DB_PER_SECOND);
      this.inSpeechPeak = Math.max(inPower, (this.inSpeechPeak ?? 0) * decay);
      this.outSpeechPeak = Math.max(outPower, (this.outSpeechPeak ?? 0) * decay);
    }
    let desired = this.gain;
    if (this.inSpeechPeak !== undefined && this.outSpeechPeak !== undefined && this.outSpeechPeak > 0) {
      if (this.mode === 'target') {
        desired = Math.sqrt(dbToPower(this.targetRmsDb) / this.outSpeechPeak);
      } else {
        desired = Math.sqrt(this.inSpeechPeak / this.outSpeechPeak);
      }
      desired = clamp(desired, dbToAmplitude(-MAX_STREAM_GAIN_DB), dbToAmplitude(MAX_STREAM_GAIN_DB));
      if (!Number.isFinite(desired)) desired = this.gain;
    }
    const nextGain = this.gain + (desired - this.gain) * GAIN_SMOOTHING;
    const out = new Float32Array(output.length);
    const prev = this.gain;
    for (let i = 0; i < output.length; i += 1) {
      const t = output.length === 1 ? 1 : i / (output.length - 1);
      const g = prev + (nextGain - prev) * t;
      out[i] = softLimit(output[i]! * g, this.ceiling);
    }
    this.gain = nextGain;
    return out;
  }
}

/**
 * 近端麦克风响度跟踪（注入音频的对齐目标）：对真实麦克风块做 -45 dBFS 门控的功率 EMA。
 * 无声块不参与（防拖低目标）；reset 只在跟踪器自身生命周期边界调用。
 */
export class MicLoudnessTracker {
  private powerEma: number | undefined;

  observe(samples: Float32Array): void {
    if (samples.length === 0) return;
    const power = meanSquare(samples);
    if (power <= dbToPower(MIC_GATE_DB)) return;
    this.powerEma = this.powerEma === undefined ? power : this.powerEma + MIC_EMA_ALPHA * (power - this.powerEma);
  }

  observePcm16(pcm16: Uint8Array): void {
    this.observe(pcm16ToFloat32(pcm16));
  }

  /** 近端麦克风响度（RMS dBFS）；还没有有效观测时 undefined。 */
  get rmsDb(): number | undefined {
    if (this.powerEma === undefined || this.powerEma <= 0) return undefined;
    return Math.max(LOUDNESS_DB_FLOOR, 10 * Math.log10(this.powerEma));
  }

  reset(): void {
    this.powerEma = undefined;
  }
}
