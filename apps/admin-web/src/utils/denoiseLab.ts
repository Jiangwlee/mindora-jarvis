/**
 * 降噪试听页（/denoise-lab）的浏览器端音频前处理：
 * - decodeAudioToWav：任意浏览器可解码的音频文件 → 16 kHz 单声道 PCM16 WAV（44 字节标准头，/denoise/process 的入参形状）；
 *   解码用 OfflineAudioContext.decodeAudioData（不占输出设备、无需用户手势），重采样用离线渲染
 *   （多声道由 Web Audio 的降混规则合成单声道）；
 * - float32ToPcm16 / pcm16ToWavBase64 / wavBase64ToObjectUrl：纯函数，单测 test/denoise-lab.test.ts 直接测；
 * - 失败形态带机器码（unsupported / tooLarge），文案由页面按码选 i18n 键，这里不写中文。
 * WAV 头拼装与分块 base64 复用 utils/voiceAudio.ts（与服务端上传同一条管线，不另抄一份）。
 */
import { DENOISE_PROCESS_MAX_WAV_BYTES } from './denoiseOptions';
import { bytesToBase64, pcm16ToWav } from './voiceAudio';

/** 试听统一采样率（服务端处理管线与返回的 WAV 都是 16 kHz 单声道）。 */
export const DENOISE_SAMPLE_RATE = 16_000;

/** 解码 / 转码失败形态（页面按码映射文案，不在这里落用户可见句子）。 */
export type DenoiseLabErrorCode = 'unsupported' | 'tooLarge';

export class DenoiseLabError extends Error {
  readonly code: DenoiseLabErrorCode;

  constructor(code: DenoiseLabErrorCode) {
    super(code);
    this.name = 'DenoiseLabError';
    this.code = code;
  }
}

/** Float32 样本 → PCM16（先夹到 -1..1；负半轴满幅 -32768、正半轴 32767）。 */
export function float32ToPcm16(samples: Float32Array): Int16Array {
  const out = new Int16Array(samples.length);
  for (let index = 0; index < samples.length; index += 1) {
    const sample = Math.max(-1, Math.min(1, samples[index]!));
    out[index] = Math.round(sample < 0 ? sample * 0x8000 : sample * 0x7fff);
  }
  return out;
}

/** PCM16 → 整体 WAV base64（POST /denoise/process 的 audioBase64；采样率缺省 16 kHz）。 */
export function pcm16ToWavBase64(pcm: Int16Array, sampleRate: number = DENOISE_SAMPLE_RATE): string {
  return bytesToBase64(pcm16ToWav(pcm, sampleRate));
}

export interface DecodedDenoiseAudio {
  /** 16 kHz 单声道 PCM16 WAV 的整体 base64（试听接口入参）。 */
  wavBase64: string;
  /** 同一份 WAV 字节（本地「原始音频」试听用 object URL）。 */
  wav: Uint8Array;
  /** 恒为 DENOISE_SAMPLE_RATE。 */
  sampleRate: number;
  durationSec: number;
}

/** 解码任意音频文件并重采样为 16 kHz 单声道 PCM16 WAV。失败抛 DenoiseLabError（unsupported / tooLarge）。 */
export async function decodeAudioToWav(file: Blob): Promise<DecodedDenoiseAudio> {
  const offline = (globalThis as { OfflineAudioContext?: typeof OfflineAudioContext }).OfflineAudioContext;
  if (typeof offline !== 'function') throw new DenoiseLabError('unsupported');
  let rendered: AudioBuffer;
  try {
    // 解码上下文 1 帧即可（decodeAudioData 的结果与上下文长度无关）
    const decoder = new offline(1, 1, DENOISE_SAMPLE_RATE);
    const decoded = await decoder.decodeAudioData(await file.arrayBuffer());
    if (!Number.isFinite(decoded.duration) || decoded.duration <= 0) throw new Error('empty audio');
    const frames = Math.max(1, Math.ceil(decoded.duration * DENOISE_SAMPLE_RATE));
    const resampler = new offline(1, frames, DENOISE_SAMPLE_RATE);
    const source = resampler.createBufferSource();
    source.buffer = decoded;
    source.connect(resampler.destination);
    source.start();
    rendered = await resampler.startRendering();
  } catch {
    throw new DenoiseLabError('unsupported');
  }
  const pcm = float32ToPcm16(rendered.getChannelData(0));
  const wav = pcm16ToWav(pcm, DENOISE_SAMPLE_RATE);
  if (wav.byteLength > DENOISE_PROCESS_MAX_WAV_BYTES) throw new DenoiseLabError('tooLarge');
  return { wavBase64: bytesToBase64(wav), wav, sampleRate: DENOISE_SAMPLE_RATE, durationSec: rendered.duration };
}

/** 处理结果的 WAV base64 → 播放用 object URL（调用方负责 revoke）。 */
export function wavBase64ToObjectUrl(wavBase64: string): string {
  const binary = atob(wavBase64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }));
}
