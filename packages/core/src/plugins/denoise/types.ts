import type { DenoiseWorkerConfig } from './worker-protocol';

/** 与 worker 契约一致的生效参数。 */
export type DenoiseResolvedWorkerConfig = DenoiseWorkerConfig;

/** 离线降噪观测指标。 */
export interface DenoiseProcessMetrics {
  processingMs: number;
  rmsInDb: number;
  rmsOutDb: number;
  durationMs: number;
  /** 响度归一化应用的增益（dB）；normalize=off 时缺省。 */
  normalizeGainDb?: number;
}
