/**
 * denoise 插件 —— 输入降噪（频谱 + 神经网络，可单体 / 组合）。
 *
 * - 配置面 namespace `denoise`（见 spec.ts）：设置页 / 对话页快捷设置 / PUT /api/v1/config/denoise /
 *   配置文件 ~/.cpm-harness/config.json 的 denoise 节统一读写；
 * - 会话路径：interaction-bridge 在 feedCerebellum（进 O5 的唯一咽喉）把上行 PCM16 交给本插件的流句柄，
 *   异物（worker 失败 / 超时）时 fail-open 返回原始音频，绝不吞音频时钟；
 * - 试听路径：POST /api/v1/denoise/process 经 gateway 调 processOffline（WAV 进出，任意采样率/声道转 16k 单声道）；
 * - 模型：随包 GTCRN（assets/gtcrn_simple.onnx，约 0.5MB，sherpa-onnx-node 1.12.34 加载，worker_threads 隔离）；
 * - 响度归一化（loudness.ts，配置 normalize/targetRmsDb/peakLimitDb）：降噪后补回被压低的响度（流式按语音段补偿）、
 *   注入音频对齐麦克风响度（interaction-bridge 在 enqueue 时归一化）、峰值保护；试听 /denoise/process 回执带增益指标。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Context } from 'cordis';
import { z } from 'zod';
import {
  DENOISE_COMBINED_ORDERS,
  DENOISE_MODES,
  DENOISE_NAMESPACE,
  DENOISE_NORMALIZE_MODES,
  DENOISE_PROCESS_MAX_BASE64_CHARS,
  DENOISE_SPECTRAL_ALGORITHMS,
  type DenoiseCombinedOrder,
  type DenoiseGateway,
  type DenoiseMode,
  type DenoiseNormalizeMode,
  type DenoiseProcessRequest,
  type DenoiseProcessResult,
  type DenoiseSpectralAlgorithm,
  type DenoiseSettings,
  type DenoiseStatus,
} from '@cpmo/protocol';
import { ConfigurablePlugin } from '../../services/configurable';
import { DenoiseEngine, type DenoiseEngineOptions } from './engine';
import { denoiseConfigSpec } from './spec';
import {
  decodeWavMono,
  encodePcm16Wav,
  parseWav,
  resampleMono,
  supportedWavFormat,
} from '../o5-adapter/init-audio';
import { pcm16ToFloat32, float32ToPcm16 } from './spectral';
import { normalizeOffline } from './loudness';
import type { DenoiseResolvedWorkerConfig } from './types';

export { denoiseConfigSpec } from './spec';
export { DenoiseEngine } from './engine';
export { SpectralDenoiser, spectralDenoisePcm16, fft } from './spectral';
export { pcm16ToFloat32, float32ToPcm16 } from './spectral';
export {
  gatedRmsDb,
  LoudnessCompensator,
  MicLoudnessTracker,
  normalizeOffline,
  rmsDb as loudnessRmsDb,
  softLimit,
} from './loudness';

declare module 'cordis' {
  interface Context {
    denoise: DenoiseCenter;
  }
}

export const SAMPLE_RATE = 16_000;
export const DEFAULT_DENOISE_MODEL_FILE = 'gtcrn_simple.onnx';

const processRequestSchema = z.object({
  audioBase64: z.string().min(1).max(DENOISE_PROCESS_MAX_BASE64_CHARS),
  mode: z.enum(DENOISE_MODES).optional(),
  spectralAlgorithm: z.enum(DENOISE_SPECTRAL_ALGORITHMS).optional(),
  spectralStrength: z.number().min(0.1).max(4).optional(),
  spectralFloor: z.number().min(0).max(0.5).optional(),
  combinedOrder: z.enum(DENOISE_COMBINED_ORDERS).optional(),
  normalize: z.enum(DENOISE_NORMALIZE_MODES).optional(),
  targetRmsDb: z.number().min(-40).max(0).optional(),
  peakLimitDb: z.number().min(-12).max(0).optional(),
});

/** 插件级注入项（测试调整 worker / 模型路径；不进配置面）。 */
export interface DenoisePluginConfig {
  workerScript?: string;
  modelPath?: string;
  engine?: DenoiseEngine;
  log?: (kind: string, message: string, data?: unknown) => void;
}

/** 一条会话流的降噪句柄（InteractionBridge 创建 / 关闭）。 */
export interface DenoiseStreamHandle {
  readonly id: string;
  /** 处理一块 PCM16（16k mono s16le）；返回等长结果；失败时 fail-open 返回原片。 */
  process(pcm16: Uint8Array): Promise<Uint8Array>;
  close(): void;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function rmsDbOfPcm16(pcm16: Uint8Array): number {
  const samples = pcm16ToFloat32(pcm16);
  if (samples.length === 0) return -120;
  let sum = 0;
  for (let i = 0; i < samples.length; i += 1) sum += samples[i]! * samples[i]!;
  const rms = Math.sqrt(sum / samples.length);
  return rms <= 0 ? -120 : Math.max(-120, 20 * Math.log10(rms));
}

export class DenoiseCenter extends ConfigurablePlugin<typeof denoiseConfigSpec.schema> {
  private readonly engine: DenoiseEngine;
  private streamSeq = 0;
  private failedLogged = false;
  private readonly log: DenoisePluginConfig['log'];

  constructor(ctx: Context, options: DenoisePluginConfig = {}) {
    super(ctx, denoiseConfigSpec);
    this.log = options.log;
    this.engine =
      options.engine ??
      new DenoiseEngine({
        ...(options.workerScript !== undefined ? { workerScript: options.workerScript } : {}),
        ...(options.modelPath !== undefined ? { modelPath: options.modelPath } : {}),
        ...(options.log !== undefined ? { log: options.log } : {}),
      });
    ctx.on('dispose', () => this.engine.stop());
  }

  /** 模型路径（随包 assets 或测试注入）。 */
  get modelPath(): string {
    return this.engine.resolvedModelPath;
  }

  /** 是否应当对会话上行做降噪（插件启用且 mode ≠ off）。 */
  get active(): boolean {
    return this.enabled && this.config.mode !== 'off';
  }

  /** 当前生效参数（配置面取值；含插件总开关之外的全部字段）。 */
  get settings(): DenoiseResolvedWorkerConfig {
    const config = this.config;
    return {
      mode: config.mode,
      spectralAlgorithm: config.spectralAlgorithm,
      spectralStrength: config.spectralStrength,
      spectralFloor: config.spectralFloor,
      combinedOrder: config.combinedOrder,
      normalize: config.normalize,
      targetRmsDb: config.targetRmsDb,
      peakLimitDb: config.peakLimitDb,
    };
  }

  /** 响度归一化参数（注入路径用；与降噪模式正交，mode=off 也生效）。 */
  get loudness(): Pick<DenoiseSettings, 'normalize' | 'targetRmsDb' | 'peakLimitDb'> {
    const config = this.config;
    return {
      normalize: config.normalize,
      targetRmsDb: config.targetRmsDb,
      peakLimitDb: config.peakLimitDb,
    };
  }

  status(): DenoiseStatus {
    const settings = this.settings;
    const modelPath = this.modelPath;
    let sizeBytes = 0;
    let exists = false;
    try {
      const stat = fs.statSync(modelPath);
      exists = stat.isFile();
      sizeBytes = exists ? stat.size : 0;
    } catch {
      exists = false;
    }
    const engineStatus = this.engine.status();
    return {
      namespace: DENOISE_NAMESPACE,
      enabled: this.enabled,
      mode: settings.mode,
      effectiveMode: this.enabled ? settings.mode : 'off',
      settings,
      available: {
        modes: DENOISE_MODES,
        spectralAlgorithms: DENOISE_SPECTRAL_ALGORITHMS,
        combinedOrders: DENOISE_COMBINED_ORDERS,
        normalizeModes: DENOISE_NORMALIZE_MODES,
      },
      model: {
        id: 'gtcrn',
        label: 'GTCRN（轻量神经网络语音增强）',
        path: modelPath,
        bundled: exists,
        state: exists ? 'installed' : 'missing',
        sizeBytes,
      },
      engine: engineStatus,
    };
  }

  /** 打开一条会话降噪流（状态在 worker 内按 streamId 保存）。 */
  createStream(): DenoiseStreamHandle {
    const id = `denoise-${process.pid}-${++this.streamSeq}`;
    let closed = false;
    const center = this;
    return {
      id,
      async process(pcm16: Uint8Array): Promise<Uint8Array> {
        if (closed || !center.active || pcm16.length < 2) return pcm16;
        if (pcm16.length % 2 !== 0) return pcm16;
        try {
          const output = await center.engine.processStream(id, pcm16, center.settings);
          center.failedLogged = false;
          return output.length === pcm16.length ? output : pcm16;
        } catch (error) {
          // 旁路纪律：降噪失败绝不吞音频时钟——返回原片，仅首次记一行日志
          if (!center.failedLogged) {
            center.failedLogged = true;
            const message = String(error instanceof Error ? error.message : error);
            center.log?.('denoise.stream.failopen', `降噪处理失败，已回落原始音频：${message}`);
            console.warn(`[denoise] 降噪处理失败，已回落原始音频：${message}`);
          }
          return pcm16;
        }
      },
      close(): void {
        if (closed) return;
        closed = true;
        center.engine.closeStream(id);
      },
    };
  }

  /** 试听页离线处理：WAV（base64）→ 16k 单声道 PCM16 → 降噪 → WAV（base64）。 */
  async processOffline(request: DenoiseProcessRequest): Promise<DenoiseProcessResult> {
    const parsed = processRequestSchema.parse(request);
    const buffer = Buffer.from(parsed.audioBase64, 'base64');
    if (buffer.length === 0) throw new Error('音频数据为空');
    const format = parseWav(buffer, '待处理音频');
    if (!supportedWavFormat(format)) {
      throw new Error(
        `音频编码不支持（格式码 0x${format.formatTag.toString(16)}、${format.bitsPerSample} 位、${format.channels} 声道）：请用 WAV（PCM 8/16/24/32 位或 float32/64）`,
      );
    }
    const mono = decodeWavMono(buffer, format);
    if (mono.length === 0) throw new Error('音频没有采样数据');
    const resampled = resampleMono(mono, format.sampleRate, SAMPLE_RATE);
    const pcm16 = float32ToPcm16(resampled);
    const base = this.settings;
    const resolved: DenoiseResolvedWorkerConfig = {
      mode: (parsed.mode ?? base.mode) as DenoiseMode,
      spectralAlgorithm: (parsed.spectralAlgorithm ?? base.spectralAlgorithm) as DenoiseSpectralAlgorithm,
      spectralStrength: clamp(parsed.spectralStrength ?? base.spectralStrength, 0.1, 4),
      spectralFloor: clamp(parsed.spectralFloor ?? base.spectralFloor, 0, 0.5),
      combinedOrder: (parsed.combinedOrder ?? base.combinedOrder) as DenoiseCombinedOrder,
      normalize: (parsed.normalize ?? base.normalize) as DenoiseNormalizeMode,
      targetRmsDb: clamp(parsed.targetRmsDb ?? base.targetRmsDb, -40, 0),
      peakLimitDb: clamp(parsed.peakLimitDb ?? base.peakLimitDb, -12, 0),
    };
    const startedAt = Date.now();
    let outputPcm16: Uint8Array;
    let processingMs: number;
    let rmsOutDb: number;
    let normalizeGainDb: number | undefined;
    if (resolved.mode === 'off') {
      outputPcm16 = pcm16;
      processingMs = 0;
      rmsOutDb = rmsDbOfPcm16(pcm16);
      // mode=off + normalize=target：不降噪也做纯响度归一化（「修响度」用法）；match 对自己无意义（增益恒 0）
      if (resolved.normalize === 'target') {
        const normalized = normalizeOffline(resampled, resolved);
        outputPcm16 = float32ToPcm16(normalized.samples);
        rmsOutDb = rmsDbOfPcm16(outputPcm16);
        normalizeGainDb = normalized.gainDb;
      }
    } else {
      const result = await this.engine.processOffline(pcm16, resolved);
      outputPcm16 = result.pcm16;
      processingMs = result.processingMs;
      rmsOutDb = result.rmsOutDb;
      normalizeGainDb = result.normalizeGainDb;
      // 总耗时包含服务端解码 / 重采样，便于试听页展示端到端成本
      processingMs = Math.max(processingMs, Date.now() - startedAt);
    }
    const wav = encodePcm16Wav(pcm16ToFloat32(outputPcm16), SAMPLE_RATE);
    return {
      wavBase64: wav.toString('base64'),
      sampleRate: SAMPLE_RATE,
      durationMs: Math.round((pcm16.length / 2 / SAMPLE_RATE) * 1000),
      processingMs,
      rmsInDb: rmsDbOfPcm16(pcm16),
      rmsOutDb,
      ...(normalizeGainDb !== undefined ? { normalizeGainDb } : {}),
      ...resolved,
    };
  }
}

/** admin-server 网关（GET /denoise/status + POST /denoise/process）。 */
export function createDenoiseGateway(center: DenoiseCenter): DenoiseGateway {
  return {
    status: () => center.status(),
    process: (request) => center.processOffline(request),
  };
}

export const name = 'denoise';

export const inject = {
  configCenter: { required: true },
  configRegistry: { required: true },
};

export function apply(ctx: Context, config: DenoisePluginConfig = {}): void {
  ctx.provide('denoise', new DenoiseCenter(ctx, config));
}
