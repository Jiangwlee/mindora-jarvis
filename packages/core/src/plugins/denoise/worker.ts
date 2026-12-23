/**
 * 输入降噪 worker（worker_threads 内运行，宿主见 engine.ts）。
 *
 * - 频谱类：SpectralDenoiser（纯 TS，有状态流式；离线一-shot 用同一算法再对齐）；
 * - 神经网络：sherpa-onnx-node（版本红线 1.12.34，同 speaker-lock / asr）的 GTCRN 模型
 *   （随包 gtcrn_simple.onnx，约 0.5 MB）；流式用 OnlineSpeechDenoiser（帧移 256 样本），
 *   离线用 OfflineSpeechDenoiser（更快，输出按输入长度补/截尾部）；
 * - 组合：按 combinedOrder 串接（spectral-first / neural-first），每级都保持与输入等长；
 * - 响度归一化（loudness.ts）：流式在降噪后按语音段做增益补偿（等长 + 软限幅）；离线整段
 *   门控 RMS 对齐（match＝输入 / target＝目标）+ 峰值精确缩放，回执带 normalizeGainDb；
 * - 每个流状态独立（streamId）：谱减噪声统计 / 在线神经隐状态互不影响；配置变更自动重建状态；
 * - 出错按请求返回 error（不杀 worker），由主线程决定 fail-open（会话音频回落原始）或向试听页报错。
 */
import fs from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';
import type { DenoiseCombinedOrder, DenoiseMode, DenoiseSpectralAlgorithm } from '@cpmo/protocol';
import {
  SPECTRAL_PAD,
  SpectralDenoiser,
  float32ToPcm16,
  pcm16ToFloat32,
} from './spectral';
import { LoudnessCompensator, gatedRmsDb, normalizeOffline } from './loudness';
import {
  rmsDbOf,
  type DenoiseWorkerConfig,
  type DenoiseWorkerData,
  type DenoiseWorkerEvent,
  type DenoiseWorkerRequest,
} from './worker-protocol';

/* eslint-disable @typescript-eslint/no-explicit-any */

const SAMPLE_RATE = 16_000;

interface StreamState {
  configKey: string;
  mode: DenoiseMode;
  spectral?: SpectralDenoiser;
  neural?: NeuralStream;
  combinedOrder: DenoiseCombinedOrder;
  /** 响度补偿（normalize=off 时缺省；configKey 变化即随状态重建）。 */
  loudness?: LoudnessCompensator;
}

function configKeyOf(config: DenoiseWorkerConfig): string {
  return [
    config.mode,
    config.spectralAlgorithm,
    config.spectralStrength,
    config.spectralFloor,
    config.combinedOrder,
    config.normalize,
    config.targetRmsDb,
    config.peakLimitDb,
  ].join('|');
}

/** 在线 GTCRN 流。输出长度与输入严格对齐（首块前补内部延迟的零，尾段 flush 补回）。 */
class NeuralStream {
  private online: any;
  private started = false;
  private carry = new Float32Array(0);

  constructor(private readonly modelPath: string) {}

  private ensureOnline(): any {
    if (this.online !== undefined) return this.online;
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const sherpa = require('sherpa-onnx-node') as any;
    this.online = new sherpa.OnlineSpeechDenoiser({
      model: { gtcrn: { model: this.modelPath }, numThreads: 1, debug: false, provider: 'cpu' },
    });
    return this.online;
  }

  process(samples: Float32Array): Float32Array {
    const online = this.ensureOnline();
    const result = online.run({ samples, sampleRate: SAMPLE_RATE });
    let out: Float32Array = result.samples ?? new Float32Array(0);
    if (!this.started) {
      this.started = true;
      // OnlineSpeechDenoiser 有固定内部延迟（帧移 256 样本）：首块输出比输入短，前补零保持等长
      const pad = Math.max(0, samples.length - out.length);
      if (pad > 0) {
        const shifted = new Float32Array(pad + out.length);
        shifted.set(out, pad);
        out = shifted;
      }
    }
    const combined = new Float32Array(this.carry.length + out.length);
    combined.set(this.carry, 0);
    combined.set(out, this.carry.length);
    if (combined.length >= samples.length) {
      const produced = combined.slice(0, samples.length);
      this.carry = combined.slice(samples.length);
      return produced;
    }
    // 偶发短缺（异常块长）：末尾补零保持等长契约，不吞后续流
    const padded = new Float32Array(samples.length);
    padded.set(combined, 0);
    this.carry = new Float32Array(0);
    return padded;
  }

  flush(): Float32Array {
    if (this.online === undefined) return new Float32Array(0);
    const result = this.online.flush(false);
    const tail: Float32Array = result?.samples ?? new Float32Array(0);
    const combined = new Float32Array(this.carry.length + tail.length);
    combined.set(this.carry, 0);
    combined.set(tail, this.carry.length);
    this.carry = new Float32Array(0);
    return combined;
  }
}

function createStreamState(config: DenoiseWorkerConfig, modelPath: string): StreamState {
  const needsSpectral = config.mode === 'spectral' || config.mode === 'combined';
  const needsNeural = config.mode === 'neural' || config.mode === 'combined';
  return {
    configKey: configKeyOf(config),
    mode: config.mode,
    combinedOrder: config.combinedOrder,
    ...(needsSpectral
      ? {
          spectral: new SpectralDenoiser({
            algorithm: config.spectralAlgorithm,
            strength: config.spectralStrength,
            floor: config.spectralFloor,
          }),
        }
      : {}),
    ...(needsNeural ? { neural: new NeuralStream(modelPath) } : {}),
  };
}

function ensureModelFile(modelPath: string): void {
  if (!fs.existsSync(modelPath)) {
    throw new Error(`神经网络降噪模型缺失：${modelPath}（随包安装不完整，请重新安装或检查资源目录）`);
  }
}

function getOfflineDenoiser(modelPath: string): any {
  ensureModelFile(modelPath);
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const sherpa = require('sherpa-onnx-node') as any;
  return new sherpa.OfflineSpeechDenoiser({
    model: { gtcrn: { model: modelPath }, numThreads: 1, debug: false, provider: 'cpu' },
  });
}

/** 把任意长度结果对齐到原长度（离线神经输出常略短：尾部补零 / 截尾）。 */
function fitLength(samples: Float32Array, length: number): Float32Array {
  if (samples.length === length) return samples;
  const out = new Float32Array(length);
  out.set(samples.subarray(0, Math.min(length, samples.length)), 0);
  return out;
}

function spectralOffline(samples: Float32Array, config: DenoiseWorkerConfig): Float32Array {
  const denoiser = new SpectralDenoiser({
    algorithm: config.spectralAlgorithm as DenoiseSpectralAlgorithm,
    strength: config.spectralStrength,
    floor: config.spectralFloor,
  });
  const streamed = denoiser.process(samples);
  const tail = denoiser.flush();
  const out = new Float32Array(samples.length);
  const cut = Math.min(SPECTRAL_PAD, streamed.length);
  out.set(streamed.subarray(cut), 0);
  const tailCount = Math.max(0, Math.min(tail.length, samples.length - cut));
  if (tailCount > 0) out.set(tail.subarray(0, tailCount), cut);
  return out;
}

function neuralOffline(samples: Float32Array, modelPath: string): Float32Array {
  const denoiser = getOfflineDenoiser(modelPath);
  const result = denoiser.run({ samples, sampleRate: SAMPLE_RATE });
  const out: Float32Array = result?.samples ?? new Float32Array(0);
  return fitLength(out, samples.length);
}

function processOfflineSamples(samples: Float32Array, config: DenoiseWorkerConfig, modelPath: string): Float32Array {
  if (config.mode === 'off' || samples.length === 0) return fitLength(samples, samples.length);
  if (config.mode === 'spectral') return spectralOffline(samples, config);
  if (config.mode === 'neural') return neuralOffline(samples, modelPath);
  // combined
  if (config.combinedOrder === 'neural-first') {
    return spectralOffline(neuralOffline(samples, modelPath), config);
  }
  return neuralOffline(spectralOffline(samples, config), modelPath);
}

function processStreamChunk(state: StreamState, samples: Float32Array): Float32Array {
  if (state.mode === 'off' || samples.length === 0) return samples;
  if (state.mode === 'spectral') return state.spectral!.process(samples);
  if (state.mode === 'neural') return state.neural!.process(samples);
  if (state.combinedOrder === 'neural-first') {
    return state.spectral!.process(state.neural!.process(samples));
  }
  return state.neural!.process(state.spectral!.process(samples));
}

function main(): void {
  const port = parentPort;
  if (!port) return;
  const data = (workerData ?? {}) as Partial<DenoiseWorkerData>;
  const modelPath = typeof data.modelPath === 'string' ? data.modelPath : '';
  const streams = new Map<string, StreamState>();

  const post = (event: DenoiseWorkerEvent): void => port.postMessage(event);

  port.on('message', (request: DenoiseWorkerRequest) => {
    if (request.type === 'stop') {
      streams.clear();
      process.exit(0);
    }
    if (request.type === 'stream.close') {
      streams.delete(request.streamId);
      return;
    }
    if (request.type === 'stream.process') {
      try {
        const samples = pcm16ToFloat32(Buffer.from(request.pcm16b64, 'base64'));
        const key = configKeyOf(request.config);
        let state = streams.get(request.streamId);
        if (state === undefined || state.configKey !== key) {
          state = createStreamState(request.config, modelPath);
          streams.set(request.streamId, state);
        }
        let processed = fitLength(processStreamChunk(state, samples), samples.length);
        // 响度补偿：等长不变（音频时钟红线），只按语音段估计增益、软限幅防过载
        if (request.config.normalize !== 'off') {
          if (state.loudness === undefined) state.loudness = new LoudnessCompensator(request.config);
          processed = state.loudness.process(samples, processed);
        }
        post({
          type: 'stream.result',
          streamId: request.streamId,
          id: request.id,
          pcm16b64: Buffer.from(float32ToPcm16(processed)).toString('base64'),
        });
      } catch (error) {
        post({
          type: 'stream.error',
          streamId: request.streamId,
          id: request.id,
          error: String(error instanceof Error ? error.message : error),
        });
      }
      return;
    }
    if (request.type === 'offline.process') {
      try {
        const pcm = new Uint8Array(Buffer.from(request.pcm16b64, 'base64'));
        const samples = pcm16ToFloat32(pcm);
        const startedAt = Date.now();
        const processed = processOfflineSamples(samples, request.config, modelPath);
        // 离线响度归一化：match＝对齐输入（试听 A/B 等响）、target＝对齐目标；峰值精确缩放
        let final = processed;
        let normalizeGainDb: number | undefined;
        if (request.config.normalize !== 'off') {
          const referenceDb = request.config.normalize === 'match' ? gatedRmsDb(samples) : undefined;
          const normalized = normalizeOffline(processed, request.config, referenceDb);
          final = normalized.samples;
          normalizeGainDb = normalized.gainDb;
        }
        const processingMs = Date.now() - startedAt;
        post({
          type: 'offline.result',
          id: request.id,
          pcm16b64: Buffer.from(float32ToPcm16(final)).toString('base64'),
          processingMs,
          rmsInDb: rmsDbOf(samples),
          rmsOutDb: rmsDbOf(final),
          durationMs: Math.round((samples.length / SAMPLE_RATE) * 1000),
          ...(normalizeGainDb !== undefined ? { normalizeGainDb } : {}),
        });
      } catch (error) {
        post({ type: 'offline.error', id: request.id, error: String(error instanceof Error ? error.message : error) });
      }
    }
  });
}

main();
