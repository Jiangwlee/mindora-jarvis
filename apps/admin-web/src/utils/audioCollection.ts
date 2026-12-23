/**
 * 音频合集的解码与持久化（对话页语音栏「音频注入」用，store/audioCollection 是它的状态面）：
 * - decodeAudioFileToPcm16：本地音频文件（WAV / MP3 / M4A / OGG…浏览器能解的都行）→ 16 kHz 单声道 PCM16——
 *   Web Audio decodeAudioData 解码（返回文件原采样率 / 声道数），再经 OfflineAudioContext(1, …, 16000) 重采样 + 混单声道；
 *   单文件时长上限 30 分钟，超限抛 AudioDecodeError{code:'too_long'}（界面按 m.denoise.inject.limit 提示）；
 * - 注入协议按原始字节限 16 MB（INTERACTION_INJECT_MAX_BYTES，约 8.7 分钟）：更长的合集条目在「注入」动作前按
 *   INJECT_MAX_DURATION_MS 拦下（单文件 30 分钟是合集口径，注入前还有一道协议口径）；
 * - IndexedDB 持久化（db `cpm-audio-collection` / store `items`，逐条 {id,name,durationMs,pcm16,addedAt}）：
 *   加载 / 保存 / 删除 / 清空；IndexedDB 不可用（Node 测试 / 隐私模式）或任何一步失败时静默降级为仅内存，不报错；
 * - 纯函数（float32→PCM16、时长 mm:ss、PCM16→base64、记录⇄样本视图、总时长预算裁剪）独立导出，Node 单测只碰它们
 *   （test/audio-collection.test.ts；AudioContext / IndexedDB 不在 Node 里实例化）。
 */
import { INTERACTION_INJECT_MAX_BYTES } from './denoiseOptions';
import { bytesToBase64 } from './voiceAudio';

/** 注入与合集统一采样率（16 kHz 单声道 PCM16，与上行麦克风同款）。 */
export const INJECT_SAMPLE_RATE = 16_000;
/** 单个音频文件的时长上限（30 分钟；超限拒收，m.denoise.inject.limit）。 */
export const AUDIO_COLLECTION_MAX_FILE_MS = 30 * 60 * 1000;
/** 合集总时长上限（约 30 分钟；超出时旧条目先走、最近保留）。 */
export const AUDIO_COLLECTION_MAX_TOTAL_MS = 30 * 60 * 1000;
/** 单次注入的原始字节上限（协议 INTERACTION_INJECT_MAX_BYTES）。 */
export const INJECT_MAX_BYTES = INTERACTION_INJECT_MAX_BYTES;
/** 协议字节上限折算的单条注入最大时长（约 8.7 分钟）。 */
export const INJECT_MAX_DURATION_MS = Math.floor((INJECT_MAX_BYTES / (INJECT_SAMPLE_RATE * 2)) * 1000);

/** decodeAudioFileToPcm16 的失败类别（机器码，界面按码换文案）。 */
export type AudioDecodeErrorCode = 'decode_failed' | 'too_long';

export class AudioDecodeError extends Error {
  constructor(readonly code: AudioDecodeErrorCode, readonly detail?: string) {
    super(detail ?? code);
    this.name = 'AudioDecodeError';
  }
}

// ─── 纯函数（Node 可单测） ─────────────────────────────────────

/** 浮点样本（Web Audio 的 -1..1）→ PCM16（-1→-32768、1→+32767，超界夹住）。 */
export function float32ToInt16(samples: Float32Array): Int16Array {
  const out = new Int16Array(samples.length);
  for (let index = 0; index < samples.length; index += 1) {
    const value = samples[index] ?? 0;
    const clamped = value < -1 ? -1 : value > 1 ? 1 : value;
    out[index] = Math.round(clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff);
  }
  return out;
}

/** 时长毫秒 → mm:ss（00:07 / 01:05 / 29:59；进位到秒）。 */
export function formatDurationMs(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

/** PCM16 → base64（分块 btoa，避免大参数栈溢出；与 voiceAudio.bytesToBase64 同一实现）。 */
export function pcm16ToBase64(samples: Int16Array): string {
  return bytesToBase64(new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength));
}

/** IndexedDB 里的一条合集记录（pcm16 = PCM16 字节，ArrayBuffer 或 Uint8Array）。 */
export interface AudioCollectionRecord {
  id: string;
  name: string;
  durationMs: number;
  pcm16: ArrayBuffer | Uint8Array;
  addedAt: number;
}

/** 记录里的 PCM16 字节 → Int16Array 视图（奇数字节截断到整样本；视图不拷贝）。 */
export function recordToPcm16(record: Pick<AudioCollectionRecord, 'pcm16'>): Int16Array {
  const bytes = record.pcm16 instanceof Uint8Array ? record.pcm16 : new Uint8Array(record.pcm16);
  return new Int16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 2));
}

/** Int16Array → 自有缓冲的 PCM16 字节（IndexedDB 存储形态；拷出独立 buffer，防共享视图被 structured clone 拖走整段）。 */
export function pcm16ToRecordBytes(samples: Int16Array): Uint8Array {
  return new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength).slice();
}

/** 条目 id：优先 crypto.randomUUID，环境没有时退时间戳 + 随机串。 */
export function generateAudioItemId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return `audio-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** 合集总时长（ms）。 */
export function totalDurationMs(items: readonly { durationMs: number }[]): number {
  return items.reduce((sum, item) => sum + item.durationMs, 0);
}

export interface BudgetTrim<T> {
  /** 预算内留下的条目（保持原顺序）。 */
  kept: T[];
  /** 被裁掉的条目（按从旧到新的顺序）。 */
  removed: T[];
}

/**
 * 总时长预算裁剪：合计超过 cap 时从最旧的一头丢起（最近的保留；刚 add 的在末尾，天然最后被考虑），
 * 至少留一条（单文件上限 ≤ 总上限，单条一定装得下）。纯函数，加条目 / 界面预算判断共用。
 */
export function trimToTotalBudget<T extends { durationMs: number }>(items: readonly T[], capMs: number = AUDIO_COLLECTION_MAX_TOTAL_MS): BudgetTrim<T> {
  const kept = [...items];
  const removed: T[] = [];
  while (kept.length > 1 && totalDurationMs(kept) > capMs) {
    const oldest = kept.shift();
    if (oldest === undefined) break;
    removed.push(oldest);
  }
  return { kept, removed };
}

// ─── 文件解码（浏览器） ────────────────────────────────────────

/** 解码用的 AudioContext（普通 AudioContext 优先——decodeAudioData 与运行状态无关；拿不到退 OfflineAudioContext）。 */
function createDecodeContext(): BaseAudioContext {
  if (typeof AudioContext !== 'undefined') return new AudioContext();
  if (typeof OfflineAudioContext !== 'undefined') return new OfflineAudioContext(1, 1, INJECT_SAMPLE_RATE);
  throw new AudioDecodeError('decode_failed', 'Web Audio unavailable');
}

/**
 * 本地音频文件 → 16 kHz 单声道 PCM16：decodeAudioData 按文件原样解码，再经 OfflineAudioContext(1, ceil(duration×16000), 16000)
 * 重采样 + 混单声道（浏览器重采样器，与上行麦克风同目标制式）。时长超 30 分钟抛 too_long。
 */
export async function decodeAudioFileToPcm16(file: File): Promise<{ pcm16: Int16Array; durationMs: number }> {
  let decoded: AudioBuffer;
  const context = createDecodeContext();
  try {
    decoded = await context.decodeAudioData(await file.arrayBuffer());
  } catch (cause) {
    throw new AudioDecodeError('decode_failed', cause instanceof Error ? cause.message : String(cause));
  } finally {
    if (context instanceof AudioContext) void context.close();
  }
  if (!Number.isFinite(decoded.duration) || decoded.duration <= 0) throw new AudioDecodeError('decode_failed', 'no audio track');
  const durationMs = Math.round(decoded.duration * 1000);
  if (durationMs > AUDIO_COLLECTION_MAX_FILE_MS) throw new AudioDecodeError('too_long');
  const frames = Math.max(1, Math.ceil(decoded.duration * INJECT_SAMPLE_RATE));
  const offline = new OfflineAudioContext(1, frames, INJECT_SAMPLE_RATE);
  const source = offline.createBufferSource();
  source.buffer = decoded;
  source.connect(offline.destination);
  source.start(0);
  const rendered = await offline.startRendering();
  return { pcm16: float32ToInt16(rendered.getChannelData(0)), durationMs };
}

// ─── IndexedDB 持久化（不可用 / 失败一律静默降级） ──────────────

const DB_NAME = 'cpm-audio-collection';
const DB_VERSION = 1;
const STORE_NAME = 'items';

let dbPromise: Promise<IDBDatabase | null> | null = null;

function hasIndexedDB(): boolean {
  return typeof indexedDB !== 'undefined' && indexedDB !== null;
}

/** 打开（并按需建库 / 建 store）；失败 / 不可用回 null（结果缓存，重开不重复）。 */
function openCollectionDb(): Promise<IDBDatabase | null> {
  if (!hasIndexedDB()) return Promise.resolve(null);
  if (dbPromise === null) {
    dbPromise = new Promise<IDBDatabase | null>((resolve) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME, { keyPath: 'id' });
      };
      request.onsuccess = () => resolve(request.result);
      // 打不开（隐私模式 / 版本升级被占）：降级内存，不报错
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
    }).catch(() => null);
  }
  return dbPromise;
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('indexeddb request failed'));
  });
}

/** 单个 store 事务里跑一条读取请求；IndexedDB 不可用 / 出错回 fallback（静默降级）。 */
async function runStoreRequest<T>(mode: IDBTransactionMode, fallback: T, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  try {
    const db = await openCollectionDb();
    if (db === null) return fallback;
    const tx = db.transaction(STORE_NAME, mode);
    return await requestToPromise(run(tx.objectStore(STORE_NAME)));
  } catch {
    return fallback;
  }
}

/** 单个 store 事务里跑一条写请求；请求成功 true，IndexedDB 不可用 / 出错 false（静默降级）。 */
async function runStoreWrite<T>(run: (store: IDBObjectStore) => IDBRequest<T>): Promise<boolean> {
  try {
    const db = await openCollectionDb();
    if (db === null) return false;
    const tx = db.transaction(STORE_NAME, 'readwrite');
    await requestToPromise(run(tx.objectStore(STORE_NAME)));
    return true;
  } catch {
    return false;
  }
}

/** 台账里读回来的值像不像一条合集记录（坏行跳过，不让一条脏数据拖垮整个合集）。 */
function isAudioCollectionRecord(value: unknown): value is AudioCollectionRecord {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.id === 'string' &&
    record.id !== '' &&
    typeof record.name === 'string' &&
    typeof record.durationMs === 'number' &&
    typeof record.addedAt === 'number' &&
    (record.pcm16 instanceof Uint8Array || record.pcm16 instanceof ArrayBuffer)
  );
}

/** 全量加载（按加入时间从旧到新；IndexedDB 不可用 / 读失败回空表 = 内存形态）。 */
export async function loadPersistedAudioItems(): Promise<AudioCollectionRecord[]> {
  const records = await runStoreRequest<unknown[]>('readonly', [], (store) => store.getAll() as IDBRequest<unknown[]>);
  return records.filter(isAudioCollectionRecord).sort((a, b) => a.addedAt - b.addedAt);
}

/** 保存一条（成功 true；降级 / 失败 false——调用方静默，合集仍在内存里）。 */
export async function persistAudioItem(item: AudioCollectionRecord): Promise<boolean> {
  return runStoreWrite((store) => store.put(item));
}

/** 删除一条。 */
export async function deletePersistedAudioItem(id: string): Promise<boolean> {
  return runStoreWrite((store) => store.delete(id));
}

/** 清空全部。 */
export async function clearPersistedAudioItems(): Promise<boolean> {
  return runStoreWrite((store) => store.clear());
}
