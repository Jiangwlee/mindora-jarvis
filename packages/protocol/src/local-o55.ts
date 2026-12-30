/** Embedded MiniCPM-o 5.5 engine. Only this loopback URL bypasses cloud auth. */
export const LOCAL_O55_ENDPOINT = 'ws://127.0.0.1:8066/v1/realtime';
export const O55_SOURCES = ['auto', 'modelscope', 'huggingface', 'local'] as const;
export type O55Source = typeof O55_SOURCES[number];
export type O55Preparation = 'checking' | 'downloading' | 'building' | 'packing' | 'verifying';
export interface O55Status {
  supported: boolean;
  phase: O55Preparation | 'idle' | 'loading' | 'ready' | 'stopping' | 'error';
  error?: string;
  endpoint: string;
  models: string;
  source: O55Source;
  localDirectory: string;
  hubDirectory: string;
  download?: { receivedBytes: number; totalBytes: number; source: string };
}
