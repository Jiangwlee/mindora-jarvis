/**
 * 响度归一化（loudness.ts）单测：
 * - 门控 RMS：静音段被门控剔除、短信号退化为整段平均、正弦/直流数值正确；
 * - normalizeOffline：match 补回降噪压低、target 对齐目标、off 原样、增益钳 ±24 dB、峰值精确缩放；
 * - softLimit：膝点以下原样、以上平滑压缩且绝不过 ±1；
 * - LoudnessCompensator（流式）：等长契约、语音段补偿（不抬回纯噪声）、增益钳 ±12 dB、target 模式；
 * - MicLoudnessTracker：无声块门控、EMA 收敛；
 * - AudioInjector 归一化：注入幅值按目标对齐（0.25 直流 → match 兜底 / target / 麦克风参考）。
 */
import { describe, expect, it } from 'vitest';
import {
  LOUDNESS_DB_FLOOR,
  LoudnessCompensator,
  MAX_OFFLINE_GAIN_DB,
  MAX_STREAM_GAIN_DB,
  MicLoudnessTracker,
  gatedRmsDb,
  normalizeOffline,
  peakAbs,
  rmsDb,
  softLimit,
} from '../src/plugins/denoise/loudness';
import { float32ToPcm16, pcm16ToFloat32 } from '../src/plugins/denoise/spectral';
import { AudioInjector } from '../src/plugins/interaction-bridge/audio-injector';

const SR = 16_000;

function sine(seconds: number, amplitude: number, freq: number, phase = 0): Float32Array {
  const n = Math.round(SR * seconds);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i += 1) out[i] = amplitude * Math.sin((2 * Math.PI * freq * i) / SR + phase);
  return out;
}

function dc(seconds: number, value: number): Float32Array {
  const out = new Float32Array(Math.round(SR * seconds));
  out.fill(value);
  return out;
}

/** 语音样信号：低幅噪声底 + 高出 20 dB 的「语音」正弦突发（每 0.5s 说 0.25s）。 */
function speechLike(seconds: number, speechDb: number, noiseDb: number): Float32Array {
  const n = Math.round(SR * seconds);
  const out = new Float32Array(n);
  const speechAmp = Math.pow(10, speechDb / 20);
  const noiseAmp = Math.pow(10, noiseDb / 20);
  let seed = 12345;
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed / 4294967296) * 2 - 1;
  };
  for (let i = 0; i < n; i += 1) {
    const t = i / SR;
    const inBurst = Math.floor(t * 4) % 2 === 0; // 0.25s 说 / 0.25s 停
    out[i] = noiseAmp * rand() * 0.3 + (inBurst ? speechAmp * Math.sin((2 * Math.PI * 300 * i) / SR) : 0);
  }
  return out;
}

describe('denoise / loudness 测量', () => {
  it('gatedRmsDb：直流 / 正弦数值正确', () => {
    expect(gatedRmsDb(dc(1, 0.25))).toBeCloseTo(-12.041, 2);
    // 幅值 0.5 的正弦 RMS = 0.5/√2 → -9.03 dBFS
    expect(gatedRmsDb(sine(2, 0.5, 440))).toBeCloseTo(-9.03, 1);
    expect(gatedRmsDb(new Float32Array(0))).toBe(LOUDNESS_DB_FLOOR);
    expect(gatedRmsDb(new Float32Array(SR))).toBe(LOUDNESS_DB_FLOOR);
  });

  it('gatedRmsDb：静音段被剔除（比全段平均更接近语音段响度）', () => {
    const speech = sine(1, 0.3, 300);
    const withSilence = new Float32Array(speech.length * 2);
    withSilence.set(speech, 0); // 后 1s 静音
    const plain = rmsDb(withSilence);
    const gated = gatedRmsDb(withSilence);
    expect(gated).toBeGreaterThan(plain + 2); // 静音占一半 → 全段平均低 ~3 dB，门控后只差边界块稀释
    expect(gated - rmsDb(speech)).toBeLessThan(1); // 边界块（语音/静音跨块）稀释 < 1 dB
    expect(gated - rmsDb(speech)).toBeGreaterThan(-1);
  });

  it('gatedRmsDb：短于一个块的信号退化为整段平均（注入片段常见 0.2s）', () => {
    const short = dc(0.256, 0.25);
    expect(gatedRmsDb(short)).toBeCloseTo(-12.041, 2);
  });
});

describe('denoise / normalizeOffline', () => {
  it('match：被压低的降噪输出补回到参考响度，峰值受 ceiling 保护', () => {
    const denoised = sine(3, 0.1, 300); // 「降噪后」语音（-23 dBFS）
    const referenceDb = -10; // 参考（输入）响度
    const result = normalizeOffline(denoised, { normalize: 'match', targetRmsDb: -20, peakLimitDb: -1 }, referenceDb);
    expect(result.gainDb).toBeCloseTo(referenceDb - gatedRmsDb(denoised), 1);
    expect(gatedRmsDb(result.samples)).toBeCloseTo(referenceDb, 0.5);
    expect(result.peakDb).toBeLessThanOrEqual(-1 + 1e-6);
    expect(peakAbs(result.samples)).toBeLessThanOrEqual(Math.pow(10, -1 / 20) + 1e-9);
  });

  it('target：输出对齐 targetRmsDb；参考无能量的 match 不动', () => {
    const quiet = sine(3, 0.01, 300);
    const result = normalizeOffline(quiet, { normalize: 'target', targetRmsDb: -20, peakLimitDb: -1 });
    expect(gatedRmsDb(result.samples)).toBeCloseTo(-20, 0.5);
    expect(result.gainDb).toBeGreaterThan(0);
    // match 且参考静音（≤ -80 dBFS）：原样
    const silentRef = normalizeOffline(quiet, { normalize: 'match', targetRmsDb: -20, peakLimitDb: -1 }, -120);
    expect(silentRef.gainDb).toBe(0);
    expect(Array.from(silentRef.samples)).toEqual(Array.from(quiet));
  });

  it('off：原样返回（字节级）', () => {
    const x = sine(1, 0.4, 500);
    const result = normalizeOffline(x, { normalize: 'off', targetRmsDb: -20, peakLimitDb: -1 });
    expect(result.gainDb).toBe(0);
    expect(Array.from(result.samples)).toEqual(Array.from(x));
  });

  it('增益钳 ±24 dB：极安静信号最多抬 24 dB，不无限放大噪声底', () => {
    const ultraQuiet = sine(3, 0.001, 300); // -63 dBFS
    const result = normalizeOffline(ultraQuiet, { normalize: 'target', targetRmsDb: 0, peakLimitDb: -1 });
    expect(result.gainDb).toBeCloseTo(MAX_OFFLINE_GAIN_DB, 1);
  });

  it('峰值保护：增益后超 ceiling 整段精确缩放，峰值恰等于 ceiling', () => {
    // 被压低的输出 + 高参考 → 大增益；正弦峰 0.1×增益超 ceiling
    const denoised = sine(2, 0.1, 300);
    const result = normalizeOffline(denoised, { normalize: 'match', targetRmsDb: -20, peakLimitDb: -6 }, -5);
    const ceiling = Math.pow(10, -6 / 20);
    expect(peakAbs(result.samples)).toBeCloseTo(ceiling, 6);
    expect(result.peakDb).toBeCloseTo(-6, 4);
    // 无削波：没有样本贴满 ±1
    for (let i = 0; i < result.samples.length; i += 1) {
      expect(Math.abs(result.samples[i]!)).toBeLessThanOrEqual(ceiling + 1e-9);
      expect(Number.isFinite(result.samples[i]!)).toBe(true);
    }
  });

  it('match 无参考（注入兜底）：回落 targetRmsDb', () => {
    const clip = dc(0.256, 0.25); // -12.04 dBFS
    const result = normalizeOffline(clip, { normalize: 'match', targetRmsDb: -20, peakLimitDb: -1 });
    expect(result.gainDb).toBeCloseTo(-20 - -12.041, 1);
    expect(gatedRmsDb(result.samples)).toBeCloseTo(-20, 1);
  });
});

describe('denoise / softLimit', () => {
  it('膝点以下原样、以上平滑压缩且 |y| < 1、膝点连续', () => {
    const ceiling = Math.pow(10, -1 / 20); // -1 dBFS ≈ 0.891
    expect(softLimit(0.5, ceiling)).toBe(0.5);
    expect(softLimit(-0.5, ceiling)).toBe(-0.5);
    expect(softLimit(ceiling, ceiling)).toBeCloseTo(ceiling, 12);
    // 膝点附近斜率连续（+10% 输入只多一点输出）
    const justAbove = softLimit(ceiling * 1.001, ceiling);
    expect(justAbove).toBeGreaterThan(ceiling);
    expect(justAbove - ceiling).toBeLessThan(ceiling * 0.001 * 1.5);
    // 深度过载也绝不过 ±1
    expect(softLimit(100, ceiling)).toBeLessThanOrEqual(1);
    expect(softLimit(-100, ceiling)).toBeGreaterThanOrEqual(-1);
    expect(softLimit(1e9, ceiling)).toBeLessThanOrEqual(1);
    expect(softLimit(Number.NaN, ceiling)).toBe(0);
  });
});

describe('denoise / LoudnessCompensator（流式补偿）', () => {
  it('match：降噪压低语音 6 dB，若干块后补回（等长、无 NaN、增益有界）', () => {
    const compensator = new LoudnessCompensator({ normalize: 'match', targetRmsDb: -20, peakLimitDb: -1 });
    const input = speechLike(6, -18, -45); // 语音 -18 dB / 噪底 -45 dB
    const attenuated = new Float32Array(input.length);
    for (let i = 0; i < input.length; i += 1) attenuated[i] = input[i]! * 0.5; // 模拟降噪压低 6 dB
    const chunk = 2048;
    const outTotal: number[] = [];
    for (let start = 0; start < input.length; start += chunk) {
      const inPart = input.subarray(start, Math.min(input.length, start + chunk));
      const outPart = attenuated.subarray(start, Math.min(attenuated.length, start + chunk));
      const boosted = compensator.process(inPart, outPart);
      expect(boosted.length).toBe(outPart.length); // 等长红线
      for (const v of boosted) expect(Number.isFinite(v)).toBe(true);
      outTotal.push(...boosted);
    }
    const restored = new Float32Array(outTotal);
    // 语音段（前 6s 里的偶数 0.25s 突发）输出 RMS 与输入差 ≤ 2 dB
    let inSpeechSum = 0;
    let outSpeechSum = 0;
    let speechCount = 0;
    for (let i = 0; i < input.length; i += 1) {
      const t = i / SR;
      if (Math.floor(t * 4) % 2 === 0) {
        inSpeechSum += input[i]! * input[i]!;
        outSpeechSum += restored[i]! * restored[i]!;
        speechCount += 1;
      }
    }
    const inRms = 10 * Math.log10(inSpeechSum / speechCount + 1e-12);
    const outRms = 10 * Math.log10(outSpeechSum / speechCount + 1e-12);
    expect(Math.abs(inRms - outRms)).toBeLessThan(2);
    expect(compensator.currentGainDb).toBeLessThanOrEqual(MAX_STREAM_GAIN_DB + 1e-6);
    expect(compensator.currentGainDb).toBeGreaterThanOrEqual(-MAX_STREAM_GAIN_DB - 1e-6);
    // 增益收敛到 ~6 dB（补回压低量）
    expect(compensator.currentGainDb).toBeGreaterThan(3);
  });

  it('纯噪声输入（底＝电平）不触发补偿：增益保持 0 dB（不把降噪压掉的噪声抬回来）', () => {
    const compensator = new LoudnessCompensator({ normalize: 'match', targetRmsDb: -20, peakLimitDb: -1 });
    let seed = 999;
    const rand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return (seed / 4294967296) * 2 - 1;
    };
    for (let block = 0; block < 30; block += 1) {
      const input = new Float32Array(2048);
      const output = new Float32Array(2048);
      for (let i = 0; i < 2048; i += 1) {
        input[i] = rand() * 0.05; // -30.8 dBFS 稳态白噪声
        output[i] = input[i]! * 0.1; // 「降噪」压掉 20 dB
      }
      compensator.process(input, output);
    }
    expect(Math.abs(compensator.currentGainDb)).toBeLessThan(0.5);
  });

  it('target：把输出语音对齐 targetRmsDb', () => {
    const compensator = new LoudnessCompensator({ normalize: 'target', targetRmsDb: -20, peakLimitDb: -1 });
    const input = speechLike(6, -18, -60);
    const chunk = 2048;
    const outParts: Float32Array[] = [];
    for (let start = 0; start < input.length; start += chunk) {
      const inPart = input.subarray(start, Math.min(input.length, start + chunk));
      const outPart = compensator.process(inPart, inPart); // 「降噪」不改变电平
      outParts.push(outPart);
    }
    const restored = new Float32Array(input.length);
    let at = 0;
    for (const part of outParts) {
      restored.set(part, at);
      at += part.length;
    }
    // 收敛后（最后 2s）的语音段 RMS 对齐目标（补偿是慢速自适应，开场几秒在收敛中）
    let speechSum = 0;
    let speechCount = 0;
    for (let i = 4 * SR; i < input.length; i += 1) {
      const t = i / SR;
      if (Math.floor(t * 4) % 2 === 0) {
        speechSum += restored[i]! * restored[i]!;
        speechCount += 1;
      }
    }
    const outSpeechRms = 10 * Math.log10(speechSum / speechCount + 1e-12);
    expect(Math.abs(outSpeechRms - -20)).toBeLessThan(2);
  });

  it('过载输出被软限幅：峰值不过 ceiling 渐近 0 dBFS，样本数不变', () => {
    const compensator = new LoudnessCompensator({ normalize: 'match', targetRmsDb: -20, peakLimitDb: -3 });
    const input = speechLike(4, -6, -60); // 很响的语音
    const chunk = 2048;
    let maxAbs = 0;
    for (let start = 0; start < input.length; start += chunk) {
      const inPart = input.subarray(start, Math.min(input.length, start + chunk));
      const boosted = compensator.process(inPart, inPart);
      expect(boosted.length).toBe(inPart.length);
      for (const v of boosted) {
        expect(Math.abs(v)).toBeLessThanOrEqual(1);
        if (Math.abs(v) > maxAbs) maxAbs = Math.abs(v);
      }
    }
    // -3 dBFS ceiling 的软限幅：深压缩后可以到接近 1，但绝不会贴满
    expect(maxAbs).toBeLessThanOrEqual(1);
  });
});

describe('denoise / MicLoudnessTracker', () => {
  it('无声块不参与；有声块 EMA 收敛到语音响度；初始 undefined', () => {
    const tracker = new MicLoudnessTracker();
    expect(tracker.rmsDb).toBeUndefined();
    tracker.observe(new Float32Array(2048)); // 静音
    expect(tracker.rmsDb).toBeUndefined();
    for (let i = 0; i < 40; i += 1) tracker.observe(sine(0.128, 0.1, 300)); // -23 dBFS 语音块
    expect(tracker.rmsDb).not.toBeUndefined();
    expect(tracker.rmsDb!).toBeCloseTo(-23, 0.5);
    tracker.reset();
    expect(tracker.rmsDb).toBeUndefined();
  });

  it('observePcm16 与 observe 一致', () => {
    const tracker = new MicLoudnessTracker();
    const samples = sine(0.128, 0.2, 440);
    for (let i = 0; i < 10; i += 1) tracker.observePcm16(float32ToPcm16(samples));
    expect(tracker.rmsDb!).toBeCloseTo(-17, 0.5); // 0.2/√2 ≈ 0.141 → -17 dBFS
    const pcmBack = pcm16ToFloat32(float32ToPcm16(samples));
    expect(gatedRmsDb(pcmBack)).toBeCloseTo(-17, 0.5);
  });
});

describe('interaction-bridge / AudioInjector 响度归一化', () => {
  const sampleAt = (bytes: Uint8Array, index: number): number =>
    new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getInt16(index * 2, true);

  function dcPcm(samples: number, value: number): Uint8Array {
    const out = new Uint8Array(samples * 2);
    const view = new DataView(out.buffer);
    for (let i = 0; i < samples; i += 1) view.setInt16(i * 2, value, true);
    return out;
  }

  it('不传 loudness：字节级原样（现有行为）', () => {
    const injector = new AudioInjector();
    const data = dcPcm(2048, 8192);
    injector.enqueue({ id: 'a', pcm16: data, sampleRate: 16_000 });
    const first = injector.take(2048, 1000)!;
    expect(Array.from(first.pcm16)).toEqual(Array.from(data));
  });

  it('match 无麦克风参考（兜底 targetRmsDb=-20）：0.25 直流注入被缩到 ≈0.0998', () => {
    const injector = new AudioInjector();
    injector.enqueue(
      { id: 'a', pcm16: dcPcm(4096, 8192), sampleRate: 16_000 },
      { normalize: 'match', targetRmsDb: -20, peakLimitDb: -1 },
    );
    const first = injector.take(2048, 1000)!;
    const expected = 0.25 * Math.pow(10, (-20 - 20 * Math.log10(0.25)) / 20);
    expect(sampleAt(first.pcm16, 0) / 32768).toBeCloseTo(expected, 3);
    expect(sampleAt(first.pcm16, 2047) / 32768).toBeCloseTo(expected, 3);
    // 等长 / 时长不变
    expect(first.pcm16.length).toBe(2048 * 2);
  });

  it('match 带麦克风参考：对齐参考响度', () => {
    const injector = new AudioInjector();
    injector.enqueue(
      { id: 'a', pcm16: dcPcm(2048, 8192), sampleRate: 16_000 },
      { normalize: 'match', targetRmsDb: -20, peakLimitDb: -1, referenceDb: -30 },
    );
    const first = injector.take(2048, 1000)!;
    const expected = 0.25 * Math.pow(10, (-30 - 20 * Math.log10(0.25)) / 20);
    expect(sampleAt(first.pcm16, 0) / 32768).toBeCloseTo(expected, 3);
  });

  it('target：过响片段被压到目标且峰值 ≤ ceiling；多条排队每条独立归一化', () => {
    const injector = new AudioInjector();
    const loud = dcPcm(2048, 32000); // 峰值 ≈ -0.2 dBFS，RMS -0.19 dBFS
    const quiet = dcPcm(2048, 300); // ≈ -40.8 dBFS
    injector.enqueue({ id: 'loud', pcm16: loud, sampleRate: 16_000 }, { normalize: 'target', targetRmsDb: -20, peakLimitDb: -3 });
    injector.enqueue({ id: 'quiet', pcm16: quiet, sampleRate: 16_000 }, { normalize: 'target', targetRmsDb: -20, peakLimitDb: -3 });
    const first = injector.take(2048, 1000)!;
    const second = injector.take(2048, 1100)!;
    expect(first.events.some((e) => e.status === 'finished' && e.id === 'loud')).toBe(true);
    const loudOut = sampleAt(first.pcm16, 0) / 32768;
    expect(loudOut).toBeCloseTo(Math.pow(10, -20 / 20), 2); // 对齐 -20 dBFS
    const quietOut = sampleAt(second.pcm16, 0) / 32768;
    expect(quietOut).toBeCloseTo(Math.pow(10, -20 / 20), 2); // 同样对齐 -20 dBFS
    // 时长 / 回执口径不变
    expect(second.events.some((e) => e.status === 'finished' && e.id === 'quiet')).toBe(true);
  });

  it('纯数字静音注入：原样（无能量不做增益）', () => {
    const injector = new AudioInjector();
    injector.enqueue({ id: 'a', pcm16: dcPcm(2048, 0), sampleRate: 16_000 }, { normalize: 'target', targetRmsDb: -20, peakLimitDb: -1 });
    const first = injector.take(2048, 1000)!;
    expect(sampleAt(first.pcm16, 0)).toBe(0);
    expect(sampleAt(first.pcm16, 2047)).toBe(0);
  });
});
