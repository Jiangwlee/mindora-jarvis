/**
 * 输入降噪（denoise）共享类型：配置面（namespace `denoise`）的枚举/取值、状态与试听接口（/api/v1/denoise/*）。
 *
 * 实现位于 core `plugins/denoise`：频谱类（谱减法 / 维纳滤波，纯 TS）与神经网络（sherpa-onnx GTCRN）可单独使用或组合；
 * 会话上行音频在 interaction-bridge 的 feedCerebellum 处（进 O5 的咽喉）应用同一条链。
 */
export const DENOISE_NAMESPACE = 'denoise';

/** 降噪模式：off=关闭；spectral=仅频谱；neural=仅神经网络；combined=组合（顺序见 combinedOrder）。 */
export const DENOISE_MODES = ['off', 'spectral', 'neural', 'combined'] as const;
export type DenoiseMode = (typeof DENOISE_MODES)[number];

/** 频谱降噪算法：spectral_subtraction=谱减法；wiener=维纳滤波（决策导向先验 SNR）。 */
export const DENOISE_SPECTRAL_ALGORITHMS = ['spectral_subtraction', 'wiener'] as const;
export type DenoiseSpectralAlgorithm = (typeof DENOISE_SPECTRAL_ALGORITHMS)[number];

/** 组合模式的处理顺序：spectral-first = 先频谱后神经网络；neural-first = 先神经网络后频谱。 */
export const DENOISE_COMBINED_ORDERS = ['spectral-first', 'neural-first'] as const;
export type DenoiseCombinedOrder = (typeof DENOISE_COMBINED_ORDERS)[number];

/**
 * 响度归一化：off＝不做响度处理（完全维持原样）；match＝向输入对齐（默认——降噪后补回被
 * 压低的响度、手动注入音频对齐近端麦克风响度，试听输出与原音频等响便于对比）；target＝统一
 * 对齐到 targetRmsDb。开启时始终带峰值保护（peakLimitDb）。
 */
export const DENOISE_NORMALIZE_MODES = ['off', 'match', 'target'] as const;
export type DenoiseNormalizeMode = (typeof DENOISE_NORMALIZE_MODES)[number];

/** 当前生效的降噪参数（配置面取值，随配置热生效）。 */
export interface DenoiseSettings {
  mode: DenoiseMode;
  spectralAlgorithm: DenoiseSpectralAlgorithm;
  /** 谱减 / 维纳的过减强度（越大越激进，1.5 左右默认）。 */
  spectralStrength: number;
  /** 残留噪声底（增益下限，0..0.5；越大保留越多底噪、越少音乐噪声）。 */
  spectralFloor: number;
  combinedOrder: DenoiseCombinedOrder;
  /** 响度归一化模式（见 DENOISE_NORMALIZE_MODES）。 */
  normalize: DenoiseNormalizeMode;
  /** target 模式对齐到的响度（RMS dBFS，-40..0）；match 模式下注入音频无麦克风参考时也用它兜底。 */
  targetRmsDb: number;
  /** 峰值保护上限（dBFS，-12..0）：归一化后超过上限被压回（离线精确缩放 / 流式软限幅）。 */
  peakLimitDb: number;
}

/** 试听接口请求参数：缺省项取当前生效配置（或代码默认值）。 */
export interface DenoiseProcessRequest extends Partial<DenoiseSettings> {
  /** 待处理音频：WAV 文件整体 base64（PCM/float 均可，任意采样率/声道；服务端转 16k 单声道）。 */
  audioBase64: string;
}

/** 试听接口返回：处理后的 16 kHz 单声道 PCM16 WAV + 观测数据。 */
export interface DenoiseProcessResult {
  /** 处理后的 WAV 整体 base64（16 kHz 单声道 PCM16，可直接播放）。 */
  wavBase64: string;
  sampleRate: number;
  durationMs: number;
  processingMs: number;
  /** 输入 / 输出 RMS（dBFS；同一口径便于肉眼对账）。 */
  rmsInDb: number;
  rmsOutDb: number;
  /** 本次实际使用的模式与参数（请求缺省项回落配置后的结果）。 */
  mode: DenoiseMode;
  spectralAlgorithm: DenoiseSpectralAlgorithm;
  spectralStrength: number;
  spectralFloor: number;
  combinedOrder: DenoiseCombinedOrder;
  /** 本次生效的响度归一化参数（与 resolved 配置一致；新字段可缺省以兼容旧回执）。 */
  normalize?: DenoiseNormalizeMode;
  targetRmsDb?: number;
  peakLimitDb?: number;
  /** 本次应用的响度归一化增益（dB；0＝未动）。normalize=off 或 mode=off 时缺省。 */
  normalizeGainDb?: number;
}

/** 试听上传上限：WAV 原始字节数（接口 JSON 体 20MB，base64 后需留余量）。 */
export const DENOISE_PROCESS_MAX_WAV_BYTES = 12 * 1024 * 1024;
export const DENOISE_PROCESS_MAX_BASE64_CHARS = Math.ceil(DENOISE_PROCESS_MAX_WAV_BYTES / 3) * 4;

/** 神经网络降噪模型（随包 GTCRN）状态。 */
export interface DenoiseModelInfo {
  id: 'gtcrn';
  label: string;
  path: string;
  /** 随包携带（true）还是缺失（false；缺失时 neural 模式会报错并回落）。 */
  bundled: boolean;
  state: 'installed' | 'missing';
  sizeBytes: number;
}

export interface DenoiseEngineStatus {
  state: 'idle' | 'loading' | 'ready' | 'failed';
  detail?: string;
  loadMs?: number;
  lastComputeMs?: number;
}

/** GET /api/v1/denoise/status。 */
export interface DenoiseStatus {
  namespace: string;
  enabled: boolean;
  /** 配置里的 mode（原样）。 */
  mode: DenoiseMode;
  /** 实际生效模式（插件停用后回落 off）。 */
  effectiveMode: DenoiseMode;
  settings: DenoiseSettings;
  available: {
    modes: readonly DenoiseMode[];
    spectralAlgorithms: readonly DenoiseSpectralAlgorithm[];
    combinedOrders: readonly DenoiseCombinedOrder[];
    normalizeModes: readonly DenoiseNormalizeMode[];
  };
  model: DenoiseModelInfo;
  engine: DenoiseEngineStatus;
}

/** admin-server 输入降噪网关（由 core denoise 插件提供）。 */
export interface DenoiseGateway {
  status(): DenoiseStatus;
  process(request: DenoiseProcessRequest): Promise<DenoiseProcessResult>;
}
