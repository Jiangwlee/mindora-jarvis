/**
 * 音频合集（utils/audioCollection 纯函数 + store/audioCollection）：
 * - 纯函数：float32→PCM16 的映射与夹取、时长 mm:ss、PCM16→base64（与 Buffer 一致、跨分块边界）、
 *   IndexedDB 记录 ⇄ Int16Array 视图（byteOffset / 奇数字节）、总时长预算裁剪（旧先走、最近保留、单条兜底）；
 * - store：hydrate 加载持久化（重复调用不重载）、addFiles 逐个解码（失败 / 超限跳过并收集本地化 errors、
 *   预算超限时裁掉最旧并同步删持久化）、removeItem / clear、applyInjectState 的回执投影（playing 进度 / queued 计数 /
 *   finished / stopped / error 通知，按当前语言）、resetInjectState 复位。
 * 纯 Node：解码与 IndexedDB 用桩替换（AudioContext / indexedDB 不在 Node 里实例化），文案断言按 zh-CN 取。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/utils/audioCollection', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/audioCollection')>();
  return {
    ...actual,
    decodeAudioFileToPcm16: vi.fn(),
    loadPersistedAudioItems: vi.fn(),
    persistAudioItem: vi.fn(),
    deletePersistedAudioItem: vi.fn(),
    clearPersistedAudioItems: vi.fn(),
  };
});

import {
  AUDIO_COLLECTION_MAX_FILE_MS,
  INJECT_MAX_BYTES,
  INJECT_MAX_DURATION_MS,
  AudioDecodeError,
  decodeAudioFileToPcm16,
  deletePersistedAudioItem,
  clearPersistedAudioItems,
  float32ToInt16,
  formatDurationMs,
  loadPersistedAudioItems,
  pcm16ToRecordBytes,
  pcm16ToBase64,
  persistAudioItem,
  recordToPcm16,
  totalDurationMs,
  trimToTotalBudget,
  type AudioCollectionRecord,
} from '../src/utils/audioCollection';
import { useAudioCollectionStore, type AudioCollectionItem } from '../src/store/audioCollection';
import { getMessages } from '../src/i18n/messages';
import { useLocaleStore } from '../src/i18n/locale';
import type { AudioInjectStateMessage } from '@cpmo/protocol';

const m = getMessages('zh-CN');
const MINUTE = 60_000;

function fakeFile(name: string): File {
  return { name, size: 1_024 } as unknown as File;
}

function item(overrides: Partial<AudioCollectionItem> & { id: string }): AudioCollectionItem {
  return { name: `${overrides.id}.wav`, durationMs: 60_000, pcm16: new Int16Array([1, -1]), addedAt: 1_000, ...overrides };
}

function resetStore(): void {
  useAudioCollectionStore.setState({ items: [], loaded: false, adding: false, addingName: undefined, errors: [], inject: { status: 'idle', seq: 0 } });
}

beforeEach(() => {
  vi.clearAllMocks();
  resetStore();
  useLocaleStore.setState({ preference: 'zh-CN', locale: 'zh-CN' });
  vi.mocked(loadPersistedAudioItems).mockResolvedValue([]);
  vi.mocked(persistAudioItem).mockResolvedValue(true);
  vi.mocked(deletePersistedAudioItem).mockResolvedValue(true);
  vi.mocked(clearPersistedAudioItems).mockResolvedValue(true);
});

describe('float32ToInt16', () => {
  it('−1..1 线性映射到 −32768..32767，越界夹取', () => {
    const out = float32ToInt16(Float32Array.of(0, 1, -1, 0.5, -0.5, 2, -2));
    expect(Array.from(out)).toEqual([0, 32_767, -32_768, 16_384, -16_384, 32_767, -32_768]);
  });

  it('空输入给出空数组', () => {
    expect(float32ToInt16(new Float32Array(0)).length).toBe(0);
  });
});

describe('formatDurationMs', () => {
  it('mm:ss（进位到秒，负数与 0 都是 00:00）', () => {
    expect(formatDurationMs(0)).toBe('00:00');
    expect(formatDurationMs(400)).toBe('00:00'); // 0.4s 舍到 0
    expect(formatDurationMs(7_000)).toBe('00:07');
    expect(formatDurationMs(65_000)).toBe('01:05');
    expect(formatDurationMs(1_799_400)).toBe('29:59');
    expect(formatDurationMs(1_800_000)).toBe('30:00');
    expect(formatDurationMs(-5_000)).toBe('00:00');
  });
});

describe('pcm16ToBase64 / 记录字节视图', () => {
  it('与 Buffer 的 base64 一致（跨 0x8000 分块边界）', () => {
    const samples = new Int16Array(70_000).map((_, index) => (index * 31) % 65_536 - 32_768);
    expect(pcm16ToBase64(samples)).toBe(Buffer.from(new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength)).toString('base64'));
    expect(pcm16ToBase64(new Int16Array(0))).toBe('');
  });

  it('记录字节只含视图内样本（共享 buffer 不拖走邻居）；读回按 byteOffset 对齐，奇数字节截断', () => {
    const host = new Int16Array([101, 202, 303, 404, 505, 606]);
    const view = host.subarray(2, 5); // [303, 404, 505]
    const bytes = pcm16ToRecordBytes(view);
    expect(bytes.byteLength).toBe(6);
    expect(Array.from(recordToPcm16({ pcm16: bytes }))).toEqual([303, 404, 505]);
    // ArrayBuffer 形态（IndexedDB 里存整段 buffer）
    expect(Array.from(recordToPcm16({ pcm16: bytes.buffer as ArrayBuffer }))).toEqual([303, 404, 505]);
    // 奇数字节：多出的那半个样本丢弃
    const odd = new Uint8Array([0x01, 0x00, 0xff]);
    expect(recordToPcm16({ pcm16: odd }).length).toBe(1);
    expect(recordToPcm16({ pcm16: odd })[0]).toBe(1);
  });
});

describe('总时长预算', () => {
  it('totalDurationMs 累加', () => {
    expect(totalDurationMs([{ durationMs: 10 }, { durationMs: 25 }])).toBe(35);
  });

  it('不超预算原样保留', () => {
    const items = [item({ id: 'a', durationMs: 10 * MINUTE }), item({ id: 'b', durationMs: 15 * MINUTE })];
    expect(trimToTotalBudget(items, 30 * MINUTE)).toEqual({ kept: items, removed: [] });
  });

  it('超预算从最旧丢起、最近保留（刚加入的在末尾最后被考虑）', () => {
    const items = [
      item({ id: 'old1', durationMs: 12 * MINUTE, addedAt: 1 }),
      item({ id: 'old2', durationMs: 8 * MINUTE, addedAt: 2 }),
      item({ id: 'new', durationMs: 15 * MINUTE, addedAt: 3 }),
    ];
    const { kept, removed } = trimToTotalBudget(items, 30 * MINUTE);
    expect(kept.map((entry) => entry.id)).toEqual(['old2', 'new']);
    expect(removed.map((entry) => entry.id)).toEqual(['old1']);
    expect(totalDurationMs(kept)).toBeLessThanOrEqual(30 * MINUTE);
  });

  it('只剩一条时不再丢（单文件上限 ≤ 总上限，单条一定装得下）', () => {
    const only = item({ id: 'big', durationMs: 30 * MINUTE });
    expect(trimToTotalBudget([only], 10 * MINUTE)).toEqual({ kept: [only], removed: [] });
  });

  it('常量口径：单文件 / 合集总帽 30 分钟；注入字节帽折算约 8.7 分钟', () => {
    expect(AUDIO_COLLECTION_MAX_FILE_MS).toBe(30 * MINUTE);
    expect(INJECT_MAX_BYTES).toBe(16 * 1024 * 1024);
    expect(INJECT_MAX_DURATION_MS).toBe(524_288);
  });
});

describe('音频合集 store', () => {
  it('hydrate：加载持久化条目（含字节 → 样本视图），重复调用不再读库', async () => {
    const record: AudioCollectionRecord = { id: 'r1', name: 'hello.wav', durationMs: 9_500, pcm16: new Uint8Array([0x01, 0x00, 0x00, 0x80]), addedAt: 42 };
    vi.mocked(loadPersistedAudioItems).mockResolvedValue([record]);
    await useAudioCollectionStore.getState().hydrate();
    const state = useAudioCollectionStore.getState();
    expect(state.loaded).toBe(true);
    expect(state.items).toEqual([{ id: 'r1', name: 'hello.wav', durationMs: 9_500, pcm16: new Int16Array([1, -32_768]), addedAt: 42 }]);
    await useAudioCollectionStore.getState().hydrate();
    expect(vi.mocked(loadPersistedAudioItems)).toHaveBeenCalledTimes(1);
  });

  it('addFiles：逐个解码、持久化，过程中 adding=true 且带当前文件名，结束复位', async () => {
    vi.mocked(decodeAudioFileToPcm16).mockImplementation(async (file: File) => {
      const state = useAudioCollectionStore.getState();
      expect(state.adding).toBe(true);
      expect(state.addingName).toBe(file.name);
      return { pcm16: new Int16Array([7, -7]), durationMs: 3_000 };
    });
    await useAudioCollectionStore.getState().addFiles([fakeFile('one.wav'), fakeFile('two.wav')]);
    const state = useAudioCollectionStore.getState();
    expect(state.items.map((entry) => entry.name)).toEqual(['one.wav', 'two.wav']);
    expect(state.items.every((entry) => entry.durationMs === 3_000)).toBe(true);
    expect(state.errors).toEqual([]);
    expect(state.adding).toBe(false);
    expect(state.addingName).toBeUndefined();
    expect(vi.mocked(persistAudioItem)).toHaveBeenCalledTimes(2);
    const persisted = vi.mocked(persistAudioItem).mock.calls[0]?.[0];
    expect(persisted).toMatchObject({ name: 'one.wav', durationMs: 3_000 });
    expect(Array.from((persisted?.pcm16 as Uint8Array) ?? [])).toEqual([7, 0, 0xf9, 0xff]); // 小端 PCM16
  });

  it('addFiles：解码失败 / 超限跳过并按当前语言收集原因，成功条目照常入库', async () => {
    vi.mocked(decodeAudioFileToPcm16)
      .mockRejectedValueOnce(new AudioDecodeError('decode_failed', 'Unsupported format'))
      .mockRejectedValueOnce(new AudioDecodeError('too_long'))
      .mockResolvedValueOnce({ pcm16: new Int16Array([1]), durationMs: 1_000 });
    await useAudioCollectionStore.getState().addFiles([fakeFile('bad.wav'), fakeFile('long.wav'), fakeFile('good.wav')]);
    const state = useAudioCollectionStore.getState();
    expect(state.items.map((entry) => entry.name)).toEqual(['good.wav']);
    expect(state.errors).toEqual([
      m.denoise.inject.decodeFailed('bad.wav', 'Unsupported format'),
      m.denoise.inject.decodeFailed('long.wav', m.denoise.inject.limit(30)),
    ]);
    expect(vi.mocked(persistAudioItem)).toHaveBeenCalledTimes(1);
  });

  it('addFiles：合集总时长超预算时裁掉最旧条目并同步删除持久化', async () => {
    useAudioCollectionStore.setState({
      items: [item({ id: 'old', durationMs: 25 * MINUTE, addedAt: 1 }), item({ id: 'mid', durationMs: 4 * MINUTE, addedAt: 2 })],
      loaded: true,
    });
    vi.mocked(decodeAudioFileToPcm16).mockResolvedValue({ pcm16: new Int16Array([2]), durationMs: 10 * MINUTE });
    await useAudioCollectionStore.getState().addFiles([fakeFile('new.wav')]);
    const state = useAudioCollectionStore.getState();
    // 25 + 4 + 10 > 30：最旧的 old（25min）被裁，剩 mid + new = 14min
    expect(state.items.map((entry) => entry.id)).toEqual(['mid', expect.any(String)]);
    expect(vi.mocked(deletePersistedAudioItem)).toHaveBeenCalledWith('old');
    expect(vi.mocked(persistAudioItem)).toHaveBeenCalledTimes(1);
  });

  it('removeItem / clear：内存与持久化一起动，合集为空时清空是空操作', async () => {
    useAudioCollectionStore.setState({ items: [item({ id: 'a' }), item({ id: 'b' })], loaded: true });
    useAudioCollectionStore.getState().removeItem('a');
    expect(useAudioCollectionStore.getState().items.map((entry) => entry.id)).toEqual(['b']);
    expect(vi.mocked(deletePersistedAudioItem)).toHaveBeenCalledWith('a');
    useAudioCollectionStore.getState().clear();
    expect(useAudioCollectionStore.getState().items).toEqual([]);
    expect(vi.mocked(clearPersistedAudioItems)).toHaveBeenCalledTimes(1);
    useAudioCollectionStore.getState().clear();
    expect(vi.mocked(clearPersistedAudioItems)).toHaveBeenCalledTimes(1); // 空合集不再发
  });

  it('dismissErrors：清空错误列表', () => {
    useAudioCollectionStore.setState({ errors: ['x'] });
    useAudioCollectionStore.getState().dismissErrors();
    expect(useAudioCollectionStore.getState().errors).toEqual([]);
  });
});

describe('注入回执投影 applyInjectState', () => {
  const frame = (overrides: Partial<AudioInjectStateMessage> & { status: AudioInjectStateMessage['status'] }): AudioInjectStateMessage =>
    ({ type: 'audio.inject.state', ...overrides } as AudioInjectStateMessage);

  it('playing：记 activeId / 名称 / 进度 / 时长 / 排队数，seq 递增', () => {
    const store = useAudioCollectionStore.getState();
    store.applyInjectState(frame({ status: 'queued', id: 'i1', name: 'hello.wav', queued: 1 }));
    store.applyInjectState(frame({ status: 'playing', id: 'i1', name: 'hello.wav', progressMs: 1_280, durationMs: 9_500, queued: 0 }));
    expect(useAudioCollectionStore.getState().inject).toEqual({
      status: 'playing',
      activeId: 'i1',
      activeName: 'hello.wav',
      progressMs: 1_280,
      durationMs: 9_500,
      queued: 0,
      seq: 2,
    });
  });

  it('playing 不带时长时沿用上一帧（老服务端只在开头带一次）', () => {
    const store = useAudioCollectionStore.getState();
    store.applyInjectState(frame({ status: 'playing', id: 'i1', name: 'a.wav', durationMs: 9_500 }));
    store.applyInjectState(frame({ status: 'playing', id: 'i1', progressMs: 2_560 }));
    expect(useAudioCollectionStore.getState().inject.durationMs).toBe(9_500);
  });

  it('正在播时又排进一条：播放态不动（不换成新排队那条），只更新排队数', () => {
    const store = useAudioCollectionStore.getState();
    store.applyInjectState(frame({ status: 'playing', id: 'a', name: 'a.wav', progressMs: 1_280, durationMs: 9_500 }));
    store.applyInjectState(frame({ status: 'queued', id: 'b', name: 'b.wav', queued: 1 }));
    const inject = useAudioCollectionStore.getState().inject;
    expect(inject.status).toBe('playing');
    expect(inject.activeId).toBe('a');
    expect(inject.activeName).toBe('a.wav');
    expect(inject.progressMs).toBe(1_280);
    expect(inject.queued).toBe(1);
  });

  it('空闲时排队：记录新排队的那条与排队数', () => {
    useAudioCollectionStore.getState().applyInjectState(frame({ status: 'queued', id: 'b', name: 'b.wav', queued: 2 }));
    expect(useAudioCollectionStore.getState().inject).toMatchObject({ status: 'queued', activeId: 'b', activeName: 'b.wav', queued: 2 });
  });

  it('finished / stopped / error：出对应通知（按当前语言），error 同时留原文', () => {
    const store = useAudioCollectionStore.getState();
    store.applyInjectState(frame({ status: 'playing', id: 'i1', name: 'a.wav' }));
    store.applyInjectState(frame({ status: 'finished', name: 'a.wav' }));
    expect(useAudioCollectionStore.getState().inject).toMatchObject({ status: 'finished', notice: m.denoise.inject.finished('a.wav') });
    store.applyInjectState(frame({ status: 'stopped' }));
    expect(useAudioCollectionStore.getState().inject).toMatchObject({ status: 'stopped', notice: m.denoise.inject.stopped });
    store.applyInjectState(frame({ status: 'error', error: 'boom' }));
    expect(useAudioCollectionStore.getState().inject).toMatchObject({ status: 'error', error: 'boom', notice: m.denoise.inject.error('boom') });
    expect(useAudioCollectionStore.getState().inject.seq).toBe(4);
  });

  it('resetInjectState：复位回初始视图，再次调用是空操作（不换引用）', () => {
    const store = useAudioCollectionStore.getState();
    store.applyInjectState(frame({ status: 'playing', id: 'i1', name: 'a.wav', progressMs: 1 }));
    useAudioCollectionStore.getState().resetInjectState();
    expect(useAudioCollectionStore.getState().inject).toEqual({ status: 'idle', seq: 0 });
    const before = useAudioCollectionStore.getState().inject;
    useAudioCollectionStore.getState().resetInjectState();
    expect(useAudioCollectionStore.getState().inject).toBe(before);
  });
});
