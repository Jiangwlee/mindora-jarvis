/**
 * 输入降噪 worker 协议（主线程 engine.ts ↔ worker.ts）。
 * worker 独立线程承载 CPU 密集处理（尤其 sherpa-onnx GTCRN 的同步 native 调用），
 * 绝不在音频主路径上阻塞音频时钟。
 */
import type { DenoiseCombinedOrder, DenoiseMode, DenoiseNormalizeMode, DenoiseSpectralAlgorithm } from '@cpmo/protocol';

/** 传给 worker 的生效参数（每条流按需比对；变了就重建内部降噪状态）。 */
export interface DenoiseWorkerConfig {
  mode: DenoiseMode;
  spectralAlgorithm: DenoiseSpectralAlgorithm;
  spectralStrength: number;
  spectralFloor: number;
  combinedOrder: DenoiseCombinedOrder;
  normalize: DenoiseNormalizeMode;
  targetRmsDb: number;
  peakLimitDb: number;
}

export interface DenoiseWorkerData {
  /** 随包 GTCRN 模型路径（缺省由主线程按 __dirname/assets 解析）。 */
  modelPath: string;
}

export type DenoiseWorkerRequest =
  | {
      type: 'stream.process';
      streamId: string;
      id: number;
      pcm16b64: string;
      config: DenoiseWorkerConfig;
    }
  | { type: 'stream.close'; streamId: string }
  | {
      type: 'offline.process';
      id: number;
      pcm16b64: string;
      config: DenoiseWorkerConfig;
    }
  | { type: 'stop' };

export type DenoiseWorkerEvent =
  | { type: 'stream.result'; streamId: string; id: number; pcm16b64: string }
  | { type: 'stream.error'; streamId: string; id: number; error: string }
  | {
      type: 'offline.result';
      id: number;
      pcm16b64: string;
      processingMs: number;
      rmsInDb: number;
      rmsOutDb: number;
      durationMs: number;
      /** 响度归一化应用的增益（dB）；normalize=off 时缺省。 */
      normalizeGainDb?: number;
    }
  | { type: 'offline.error'; id: number; error: string };

export const RMS_DB_FLOOR = -120;

export function rmsDbOf(samples: Float32Array): number {
  if (samples.length === 0) return RMS_DB_FLOOR;
  let sum = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const v = samples[i]!;
    if (Number.isFinite(v)) sum += v * v;
  }
  const rms = Math.sqrt(sum / samples.length);
  if (rms <= 0) return RMS_DB_FLOOR;
  return Math.max(RMS_DB_FLOOR, 20 * Math.log10(rms));
}
