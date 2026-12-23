/**
 * 音频合集 store（zustand，对话页「音频注入」面板的唯一数据面）：
 * - items：本机合集（utils/audioCollection 的 IndexedDB 持久化；加载失败 / 不可用静默降级内存）；
 *   addFiles 多选逐个解码（16 kHz 单声道 PCM16），超限 / 解码失败的跳过并把原因收进 errors（本组件语言现取文案）；
 *   总时长超预算时旧条目先走（trimToTotalBudget，最近的保留）；
 * - inject：服务端 audio.inject.state 回执的投影（排队 / 播放进度 / 播完 / 停止 / 失败 + 通知文案），
 *   由 interactionSession 的 handleServerMessage 转交——依赖方向单向 interactionSession → 本 store，
 *   本 store 不反向依赖会话 store（注入动作由面板调 useInteractionSessionStore.injectAudio）；
 * - 通知文案（finished / stopped / error）在非 React 环境按当前语言现取：getMessages(useLocaleStore.getState().locale)。
 */
import { create } from 'zustand';
import type { AudioInjectStateMessage } from '@cpmo/protocol';
import { useLocaleStore } from '../i18n/locale';
import { getMessages } from '../i18n/messages';
import {
  AUDIO_COLLECTION_MAX_FILE_MS,
  AudioDecodeError,
  decodeAudioFileToPcm16,
  deletePersistedAudioItem,
  clearPersistedAudioItems,
  generateAudioItemId,
  loadPersistedAudioItems,
  pcm16ToRecordBytes,
  persistAudioItem,
  recordToPcm16,
  trimToTotalBudget,
} from '../utils/audioCollection';

/** 合集条目（pcm16 = 16 kHz 单声道 PCM16，试听 / 注入直接用）。 */
export interface AudioCollectionItem {
  id: string;
  name: string;
  durationMs: number;
  pcm16: Int16Array;
  addedAt: number;
}

/** 注入回执状态（audio.inject.state.status，idle = 本地初始 / 会话收口后的复位）。 */
export type AudioInjectStatus = 'idle' | 'queued' | 'playing' | 'finished' | 'stopped' | 'error';

export interface AudioInjectView {
  status: AudioInjectStatus;
  /** 正在播 / 排队的条目（回执带的 id / name）。 */
  activeId?: string;
  activeName?: string;
  progressMs?: number;
  durationMs?: number;
  /** 还在排队的条数（不含正在播的）。 */
  queued?: number;
  /** 回执 status=error 的原因原文。 */
  error?: string;
  /** 给用户看的一句话通知（finished / stopped / error 时置）。 */
  notice?: string;
  /** 回执序号（每次 applyInjectState +1，界面据此区分同状态的新通知）。 */
  seq: number;
}

export interface AudioCollectionState {
  items: AudioCollectionItem[];
  /** IndexedDB 首次加载完成（此后 items 即权威视图）。 */
  loaded: boolean;
  adding: boolean;
  /** 正在解码的文件名（面板 loading 行显示）。 */
  addingName?: string;
  /** 最近一次 addFiles 跳过的文件与原因（已本地化；新一次 addFiles 重置）。 */
  errors: string[];
  inject: AudioInjectView;
  /** 首次加载 IndexedDB（重复调用安全：已加载直接返回）。 */
  hydrate(): Promise<void>;
  /** 多选加入：逐个解码 → 跳过超限 / 失败并收集 errors → 预算裁剪（旧先走）→ 持久化。 */
  addFiles(files: FileList | File[]): Promise<void>;
  removeItem(id: string): void;
  clear(): void;
  /** 服务端 audio.inject.state 回执 → 更新注入视图与通知。 */
  applyInjectState(message: AudioInjectStateMessage): void;
  /** 复位注入视图（会话断开 / 新会话时调用，不留「正在注入」残影）。 */
  resetInjectState(): void;
  dismissErrors(): void;
}

/** 当前语言的注入文案（非 React 环境现取，与 interactionSession 的 toast 口径一致）。 */
function injectWords() {
  return getMessages(useLocaleStore.getState().locale).denoise.inject;
}

function recordToItem(record: { id: string; name: string; durationMs: number; pcm16: ArrayBuffer | Uint8Array; addedAt: number }): AudioCollectionItem {
  return { id: record.id, name: record.name, durationMs: record.durationMs, pcm16: recordToPcm16(record), addedAt: record.addedAt };
}

const PRISTINE_INJECT: AudioInjectView = { status: 'idle', seq: 0 };

export const useAudioCollectionStore = create<AudioCollectionState>()((set, get) => ({
  items: [],
  loaded: false,
  adding: false,
  addingName: undefined,
  errors: [],
  inject: PRISTINE_INJECT,

  async hydrate() {
    if (get().loaded) return;
    const records = await loadPersistedAudioItems();
    // hydrate 期间理论上不会有并发 addFiles（面板挂载即 hydrate）；真并发时保内存里已有的
    set((state) => ({ loaded: true, items: state.items.length > 0 ? state.items : records.map(recordToItem) }));
  },

  async addFiles(files) {
    const list = Array.from(files);
    if (list.length === 0) return;
    set({ adding: true, addingName: undefined, errors: [] });
    try {
      for (const file of list) {
        set({ addingName: file.name });
        let decoded: { pcm16: Int16Array; durationMs: number };
        try {
          decoded = await decodeAudioFileToPcm16(file);
        } catch (cause) {
          const words = injectWords();
          // 单文件超 30 分钟 → 专门的 limit 文案；其余（浏览器解不了 / 没有音轨）带原始原因
          const reason =
            cause instanceof AudioDecodeError && cause.code === 'too_long'
              ? words.limit(Math.round(AUDIO_COLLECTION_MAX_FILE_MS / 60_000))
              : cause instanceof Error
                ? cause.message
                : String(cause);
          set((state) => ({ errors: [...state.errors, words.decodeFailed(file.name, reason)] }));
          continue;
        }
        const item: AudioCollectionItem = {
          id: generateAudioItemId(),
          name: file.name,
          durationMs: decoded.durationMs,
          pcm16: decoded.pcm16,
          addedAt: Date.now(),
        };
        // 总时长预算：装不下时旧条目先走（刚加的在末尾，最后被考虑）
        const { kept, removed } = trimToTotalBudget([...get().items, item]);
        set({ items: kept });
        for (const dropped of removed) void deletePersistedAudioItem(dropped.id);
        void persistAudioItem({ id: item.id, name: item.name, durationMs: item.durationMs, pcm16: pcm16ToRecordBytes(item.pcm16), addedAt: item.addedAt });
      }
    } finally {
      set({ adding: false, addingName: undefined });
    }
  },

  removeItem(id) {
    const items = get().items;
    if (!items.some((item) => item.id === id)) return;
    set({ items: items.filter((item) => item.id !== id) });
    void deletePersistedAudioItem(id);
  },

  clear() {
    if (get().items.length === 0) return;
    set({ items: [] });
    void clearPersistedAudioItems();
  },

  applyInjectState(message) {
    const words = injectWords();
    const prev = get().inject;
    const seq = prev.seq + 1;
    let next: AudioInjectView;
    switch (message.status) {
      case 'queued': {
        // 正在播的时候又排进一条：播放态不动，只更新排队数（queued 帧的 id/name 是新排队的那条，别顶掉正在播的）
        const stillPlaying = prev.status === 'playing';
        next = {
          status: stillPlaying ? 'playing' : 'queued',
          ...(stillPlaying
            ? { activeId: prev.activeId, activeName: prev.activeName, progressMs: prev.progressMs, durationMs: prev.durationMs }
            : { activeId: message.id ?? prev.activeId, activeName: message.name ?? prev.activeName }),
          queued: message.queued,
          seq,
        };
        break;
      }
      case 'playing':
        next = {
          status: 'playing',
          activeId: message.id ?? prev.activeId,
          activeName: message.name ?? prev.activeName,
          progressMs: message.progressMs,
          durationMs: message.durationMs ?? prev.durationMs,
          queued: message.queued,
          seq,
        };
        break;
      case 'finished':
        next = { status: 'finished', notice: words.finished(message.name ?? prev.activeName ?? ''), seq };
        break;
      case 'stopped':
        next = { status: 'stopped', notice: words.stopped, seq };
        break;
      case 'error':
        next = { status: 'error', error: message.error ?? '', notice: words.error(message.error ?? ''), seq };
        break;
      default:
        next = prev;
        break;
    }
    set({ inject: next });
  },

  resetInjectState() {
    const current = get().inject;
    if (current.status === 'idle' && current.notice === undefined && current.error === undefined && current.seq === 0) return;
    set({ inject: PRISTINE_INJECT });
  },

  dismissErrors() {
    if (get().errors.length === 0) return;
    set({ errors: [] });
  },
}));
