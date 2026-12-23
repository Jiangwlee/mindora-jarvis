/**
 * 频谱降噪（SpectralDenoiser / spectralDenoisePcm16）单测：
 * - 流式 process 严格等长、chunk 大小任意不改变结果；flush 尾段补齐后与离线一-shot 一致；
 * - 两种算法对稳态底噪有可测抑制，同时不把语音能量压没；
 * - FFT 往返精确。
 */
import { describe, expect, it } from 'vitest';
import {
  SPECTRAL_PAD,
  SpectralDenoiser,
  fft,
  float32ToPcm16,
  pcm16ToFloat32,
  spectralDenoisePcm16,
} from '../src/plugins/denoise/spectral';

const SR = 16_000;

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296 * 2 - 1;
  };
}

/** 1s 纯噪声 + 1s 语音样多音 + 2s 纯噪声。 */
function noisySample(): Float32Array {
  const rand = rng(7);
  const n = SR * 4;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    let v = rand() * 0.05;
    if (i >= SR && i < 2 * SR) {
      const t = i / SR;
      const env = 0.6 + 0.4 * Math.sin(2 * Math.PI * 3 * t);
      v += env * (0.3 * Math.sin(2 * Math.PI * 300 * t) + 0.12 * Math.sin(2 * Math.PI * 800 * t));
    }
    out[i] = v;
  }
  return out;
}

function rmsDb(samples: Float32Array, from = 0, to = samples.length): number {
  let sum = 0;
  for (let i = from; i < to; i += 1) sum += samples[i]! * samples[i]!;
  return 10 * Math.log10(sum / Math.max(1, to - from) + 1e-12);
}

describe('denoise / spectral', () => {
  it('FFT 正反变换往返误差 < 1e-4', () => {
    const n = 512;
    const re = new Float32Array(n);
    const im = new Float32Array(n);
    const rand = rng(11);
    const original = new Float32Array(n);
    for (let i = 0; i < n; i += 1) {
      original[i] = rand();
      re[i] = original[i]!;
    }
    fft(re, im, false);
    fft(re, im, true);
    for (let i = 0; i < n; i += 1) {
      expect(Math.abs(re[i]! - original[i]!)).toBeLessThan(1e-4);
      expect(Math.abs(im[i]!)).toBeLessThan(1e-4);
    }
  });

  for (const algorithm of ['spectral_subtraction', 'wiener'] as const) {
    it(`${algorithm}：等长输出，稳态底噪明显压低、语音段基本保留`, () => {
      const clean = noisySample();
      const input = float32ToPcm16(clean);
      const output = spectralDenoisePcm16(input, { algorithm, strength: 1.5, floor: 0.05 });
      expect(output.length).toBe(input.length);
      const denoised = pcm16ToFloat32(output);
      // 前 0.5s 是噪声估计热身（不切人声），所以首秒整体只降 3 dB 以上；尾段 2s 纯噪声至少降 6 dB；
      // 语音段最多损失 8 dB（多音样信号会被当稳态部分压一点属预期）
      const noiseIn = rmsDb(clean, 0, SR);
      const noiseOut = rmsDb(denoised, 0, SR);
      expect(noiseIn - noiseOut).toBeGreaterThan(3);
      const tailOut = rmsDb(denoised, 2 * SR, 4 * SR);
      expect(rmsDb(clean, 2 * SR, 4 * SR) - tailOut).toBeGreaterThan(6);
      const speechIn = rmsDb(clean, SR, 2 * SR);
      const speechOut = rmsDb(denoised, SR, 2 * SR);
      expect(speechIn - speechOut).toBeLessThan(8);
      // 输出无 NaN / 越界
      for (let i = 0; i < denoised.length; i += 1) expect(Number.isFinite(denoised[i]!)).toBe(true);
    });

    it(`${algorithm}：任意分块流式输出逐块等长，拼接 + flush 与离线结果一致`, () => {
      const clean = noisySample();
      const pcm = float32ToPcm16(clean);
      const offline = spectralDenoisePcm16(pcm, { algorithm, strength: 1.5, floor: 0.05 });
      const denoiser = new SpectralDenoiser({ algorithm, strength: 1.5, floor: 0.05 });
      const chunks: Float32Array[] = [];
      for (let offset = 0; offset < pcm.length; offset += 4096) {
        const part = pcm16ToFloat32(pcm.subarray(offset, Math.min(pcm.length, offset + 4096)));
        const out = denoiser.process(part);
        expect(out.length).toBe(part.length);
        chunks.push(out);
      }
      const tail = denoiser.flush();
      const total = chunks.reduce((sum, c) => sum + c.length, 0) + tail.length;
      const merged = new Float32Array(total);
      let at = 0;
      for (const chunk of chunks) {
        merged.set(chunk, at);
        at += chunk.length;
      }
      merged.set(tail, at);
      // 去掉初始延迟零后与离线等价
      const realigned = merged.subarray(SPECTRAL_PAD, SPECTRAL_PAD + (pcm.length / 2));
      expect(realigned.length).toBe(pcm.length / 2);
      const offlineSamples = pcm16ToFloat32(offline);
      let maxDiff = 0;
      for (let i = 0; i < offlineSamples.length; i += 1) {
        const diff = Math.abs(realigned[i]! - offlineSamples[i]!);
        if (diff > maxDiff) maxDiff = diff;
      }
      expect(maxDiff).toBeLessThan(1e-3);
    });
  }
});
