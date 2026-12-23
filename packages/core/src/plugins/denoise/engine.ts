/**
 * 输入降噪引擎（主线程侧）：worker_threads 隔离，与 speaker-lock / asr 的 worker 模式一致。
 *
 * - 懒加载 worker（首次 process / offline 才拉起；关闭不占线程）；
 * - 每个会话一个 streamId（状态在 worker 内按 streamId 保存）；主线程按请求 id 对账，保证同一流的请求顺序；
 * - 失败不杀主流程：processStream 由调用方 fail-open（返回原片），processOffline 向试听页抛错；
 * - worker 空闲时 unref（不拦进程退出），有在途请求时 ref；stop() 退役 worker。
 */
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import type { DenoiseProcessMetrics, DenoiseResolvedWorkerConfig } from './types';
import type { DenoiseWorkerEvent, DenoiseWorkerRequest } from './worker-protocol';

export interface DenoiseEngineOptions {
  /** worker 脚本（缺省同目录 worker.js；测试可注入）。 */
  workerScript?: string;
  /** 随包 GTCRN 模型路径（缺省同目录 assets/gtcrn_simple.onnx）。 */
  modelPath?: string;
  /** 单条请求超时（ms；缺省流式 10s、离线 180s）。 */
  streamTimeoutMs?: number;
  offlineTimeoutMs?: number;
  log?: (kind: string, message: string, data?: unknown) => void;
}

export interface DenoiseEngineStatus {
  state: 'idle' | 'loading' | 'ready' | 'failed';
  detail?: string;
  loadMs?: number;
  lastComputeMs?: number;
}

type PendingJob =
  | {
      kind: 'stream';
      streamId: string;
      resolve: (pcm16: Uint8Array) => void;
      reject: (error: Error) => void;
      timer: NodeJS.Timeout;
    }
  | {
      kind: 'offline';
      resolve: (result: { pcm16: Uint8Array } & DenoiseProcessMetrics) => void;
      reject: (error: Error) => void;
      timer: NodeJS.Timeout;
    };

interface WorkerHandle {
  worker: Worker;
  readyAt?: number;
}

export class DenoiseEngine {
  private readonly workerScript: string;
  private readonly modelPath: string;
  private readonly streamTimeoutMs: number;
  private readonly offlineTimeoutMs: number;
  private readonly log?: DenoiseEngineOptions['log'];
  private handle: WorkerHandle | undefined;
  private readonly pending = new Map<number, PendingJob>();
  private nextId = 1;
  private stopped = false;
  private failed: string | undefined;
  private stats: { loadMs?: number; lastComputeMs?: number } = {};

  constructor(options: DenoiseEngineOptions = {}) {
    this.workerScript = options.workerScript ?? path.join(__dirname, 'worker.js');
    this.modelPath = options.modelPath ?? path.join(__dirname, 'assets', 'gtcrn_simple.onnx');
    this.streamTimeoutMs = options.streamTimeoutMs ?? 10_000;
    this.offlineTimeoutMs = options.offlineTimeoutMs ?? 180_000;
    this.log = options.log;
  }

  /** 模型文件路径（状态面展示用）。 */
  get resolvedModelPath(): string {
    return this.modelPath;
  }

  status(): DenoiseEngineStatus {
    if (this.failed !== undefined) return { state: 'failed', detail: this.failed, ...this.stats };
    if (this.handle === undefined) return { state: 'idle', ...this.stats };
    return { state: this.handle.readyAt === undefined ? 'loading' : 'ready', ...this.stats };
  }

  /** 处理一块流式 PCM16（16k mono s16le）；返回等长去噪后 PCM16。 */
  processStream(streamId: string, pcm16: Uint8Array, config: DenoiseResolvedWorkerConfig): Promise<Uint8Array> {
    return new Promise<Uint8Array>((resolve, reject) => {
      const handle = this.ensureWorker();
      if (handle === undefined) {
        reject(new Error(this.failed ?? '降噪 worker 不可用'));
        return;
      }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        const job = this.pending.get(id);
        if (job === undefined) return;
        this.pending.delete(id);
        job.reject(new Error('降噪处理超时'));
      }, this.streamTimeoutMs);
      timer.unref();
      this.pending.set(id, { kind: 'stream', streamId, resolve, reject, timer });
      handle.worker.ref();
      const request: DenoiseWorkerRequest = {
        type: 'stream.process',
        streamId,
        id,
        pcm16b64: Buffer.from(pcm16).toString('base64'),
        config,
      };
      handle.worker.postMessage(request);
    });
  }

  /** 关闭某条流的内部状态（会话结束 / 切换时调用）。 */
  closeStream(streamId: string): void {
    const handle = this.handle;
    if (handle === undefined) return;
    const request: DenoiseWorkerRequest = { type: 'stream.close', streamId };
    try {
      handle.worker.postMessage(request);
    } catch {
      // worker 已退出：无需处理
    }
  }

  /** 离线一-shot 处理（试听页用，失败抛错）。 */
  processOffline(pcm16: Uint8Array, config: DenoiseResolvedWorkerConfig): Promise<{ pcm16: Uint8Array } & DenoiseProcessMetrics> {
    return new Promise((resolve, reject) => {
      const handle = this.ensureWorker();
      if (handle === undefined) {
        reject(new Error(this.failed ?? '降噪 worker 不可用'));
        return;
      }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        const job = this.pending.get(id);
        if (job === undefined) return;
        this.pending.delete(id);
        job.reject(new Error('离线降噪处理超时'));
      }, this.offlineTimeoutMs);
      timer.unref();
      this.pending.set(id, { kind: 'offline', resolve, reject, timer });
      handle.worker.ref();
      const request: DenoiseWorkerRequest = {
        type: 'offline.process',
        id,
        pcm16b64: Buffer.from(pcm16).toString('base64'),
        config,
      };
      handle.worker.postMessage(request);
    });
  }

  /** 停止：退役 worker，在途请求全部拒绝。 */
  stop(): void {
    this.stopped = true;
    this.rejectAll(new Error('降噪引擎已停止'));
    this.retireWorker();
  }

  private retireWorker(): void {
    const handle = this.handle;
    this.handle = undefined;
    if (handle === undefined) return;
    try {
      const request: DenoiseWorkerRequest = { type: 'stop' };
      handle.worker.postMessage(request);
      handle.worker.unref();
      // 给 worker 一点时间自行退出；超时强制 terminate
      const timer = setTimeout(() => {
        void handle.worker.terminate().catch(() => undefined);
      }, 500);
      timer.unref();
    } catch {
      void handle.worker.terminate().catch(() => undefined);
    }
  }

  private rejectAll(error: Error): void {
    for (const job of this.pending.values()) {
      clearTimeout(job.timer);
      job.reject(error);
    }
    this.pending.clear();
  }

  private ensureWorker(): WorkerHandle | undefined {
    if (this.stopped) return undefined;
    if (this.handle !== undefined) return this.handle;
    let worker: Worker;
    try {
      worker = new Worker(this.workerScript, { workerData: { modelPath: this.modelPath } });
    } catch (error) {
      this.failed = `无法启动降噪线程：${String(error instanceof Error ? error.message : error)}`;
      this.log?.('denoise.engine.failed', this.failed);
      return undefined;
    }
    const handle: WorkerHandle = { worker };
    this.handle = handle;
    worker.unref();
    worker.on('message', (event: DenoiseWorkerEvent) => this.onMessage(event));
    worker.on('error', (error) => {
      if (this.handle !== handle) return;
      this.failed = `降噪线程异常：${String(error instanceof Error ? error.message : error)}`;
      this.log?.('denoise.engine.error', this.failed);
      this.rejectAll(new Error(this.failed));
      this.handle = undefined;
    });
    worker.on('exit', (code) => {
      if (this.handle !== handle) return;
      this.handle = undefined;
      if (this.pending.size > 0) {
        this.failed = `降噪线程意外退出（code=${code}）`;
        this.log?.('denoise.engine.exit', this.failed);
        this.rejectAll(new Error(this.failed));
      }
    });
    return handle;
  }

  private onMessage(event: DenoiseWorkerEvent): void {
    if (event.type === 'stream.result' || event.type === 'stream.error' || event.type === 'offline.result' || event.type === 'offline.error') {
      const job = this.pending.get(event.id);
      if (job === undefined) return;
      this.pending.delete(event.id);
      clearTimeout(job.timer);
      const handle = this.handle;
      if (this.pending.size === 0) handle?.worker.unref();
      if (handle !== undefined) {
        if (handle.readyAt === undefined) {
          handle.readyAt = Date.now();
          this.stats.loadMs = 0;
        }
      }
      if (event.type === 'stream.result') {
        if (job.kind !== 'stream') {
          job.reject(new Error('降噪 worker 回执类型不匹配'));
          return;
        }
        const bytes = new Uint8Array(Buffer.from(event.pcm16b64, 'base64'));
        job.resolve(bytes);
      } else if (event.type === 'stream.error') {
        job.reject(new Error(event.error));
      } else if (event.type === 'offline.result') {
        if (job.kind !== 'offline') {
          job.reject(new Error('降噪 worker 回执类型不匹配'));
          return;
        }
        this.stats.lastComputeMs = event.processingMs;
        job.resolve({
          pcm16: new Uint8Array(Buffer.from(event.pcm16b64, 'base64')),
          processingMs: event.processingMs,
          rmsInDb: event.rmsInDb,
          rmsOutDb: event.rmsOutDb,
          durationMs: event.durationMs,
          ...(event.normalizeGainDb !== undefined ? { normalizeGainDb: event.normalizeGainDb } : {}),
        });
      } else {
        job.reject(new Error(event.error));
      }
    }
  }
}
