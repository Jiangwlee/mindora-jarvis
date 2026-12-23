/**
 * 输入降噪 / 音频注入的共享常量与枚举（前端运行时用）。
 *
 * 只做 type-only 引 @cpmo/protocol 的类型；不直接 import @cpmo/protocol 的运行时值——
 * packages/protocol 的 CJS 产物用 __exportStar 再导出，Vite/Rollup 的 CJS 互操作静态分析认不出这些命名导出，
 * 构建会报 "not exported by dist/index.js"。这里的取值与协议 / 后端保持一致（测试对照）。
 */
import type { DenoiseCombinedOrder, DenoiseMode, DenoiseSpectralAlgorithm } from '@cpmo/protocol';

export const DENOISE_NAMESPACE = 'denoise';
export const DENOISE_MODES: readonly DenoiseMode[] = ['off', 'spectral', 'neural', 'combined'];
export const DENOISE_SPECTRAL_ALGORITHMS: readonly DenoiseSpectralAlgorithm[] = ['spectral_subtraction', 'wiener'];
export const DENOISE_COMBINED_ORDERS: readonly DenoiseCombinedOrder[] = ['spectral-first', 'neural-first'];

/** 与服务端 DENOISE_PROCESS_MAX_WAV_BYTES（12 MB WAV 原始字节）一致。 */
export const DENOISE_PROCESS_MAX_WAV_BYTES = 12 * 1024 * 1024;

/** 与服务端 INTERACTION_INJECT_MAX_BYTES（16 MB PCM16 原始字节，约 8.7 分钟）一致。 */
export const INTERACTION_INJECT_MAX_BYTES = 16 * 1024 * 1024;
