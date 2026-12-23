/**
 * 手动音频注入队列 AudioInjector 单测：
 * - 等长替换（2048 样本/块）、末尾不足补零、播完恢复 undefined；
 * - 多条排队依次播；queued / playing / progress / finished / stopped 回执；
 * - stop(id) 与 stop(undefined) 语义；非法采样率 / 空数据拒绝。
 */
import { describe, expect, it } from 'vitest';
import { AudioInjector } from '../src/plugins/interaction-bridge/audio-injector';

function pcm(samples: number, value = 1): Uint8Array {
  const out = new Uint8Array(samples * 2);
  const view = new DataView(out.buffer);
  for (let i = 0; i < samples; i += 1) view.setInt16(i * 2, value + i, true);
  return out;
}

function sampleAt(bytes: Uint8Array, index: number): number {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getInt16(index * 2, true);
}

describe('interaction-bridge / AudioInjector', () => {
  it('单条注入：逐块等长、尾块补零、finished 回执、播完返回 undefined', () => {
    const injector = new AudioInjector();
    const data = pcm(5000, 100);
    const result = injector.enqueue({ id: 'a', name: 'a.wav', pcm16: data, sampleRate: 16_000 });
    expect(result.accepted).toBe(true);
    expect(result.events[0]).toMatchObject({ type: 'audio.inject.state', status: 'playing', id: 'a', progressMs: 0, durationMs: 313 });
    expect(injector.hasPending()).toBe(true);

    const first = injector.take(2048, 1000)!;
    expect(first.pcm16.length).toBe(2048 * 2);
    expect(sampleAt(first.pcm16, 0)).toBe(100);
    expect(sampleAt(first.pcm16, 2047)).toBe(100 + 2047);

    const second = injector.take(2048, 1100)!;
    expect(sampleAt(second.pcm16, 0)).toBe(100 + 2048);
    expect(sampleAt(second.pcm16, 2047)).toBe(100 + 4095);

    const third = injector.take(2048, 1200)!;
    // 剩 904 个样本（100+4096 .. 100+4999），其余补零
    expect(sampleAt(third.pcm16, 0)).toBe(100 + 4096);
    expect(sampleAt(third.pcm16, 903)).toBe(100 + 4999);
    expect(sampleAt(third.pcm16, 904)).toBe(0);
    expect(sampleAt(third.pcm16, 2047)).toBe(0);
    expect(third.events.some((e) => e.status === 'finished' && e.id === 'a')).toBe(true);
    expect(injector.hasPending()).toBe(false);
    expect(injector.take(2048, 1300)).toBeUndefined();
  });

  it('多条排队：第二条收到 queued；第一条播完后下一块开始第二条并回 playing', () => {
    const injector = new AudioInjector();
    injector.enqueue({ id: 'a', pcm16: pcm(2048, 1), sampleRate: 16_000 });
    const queued = injector.enqueue({ id: 'b', name: 'b', pcm16: pcm(2048, 500), sampleRate: 16_000 });
    expect(queued.accepted).toBe(true);
    expect(queued.events[0]).toMatchObject({ status: 'queued', id: 'b', queued: 1 });

    const first = injector.take(2048, 1000)!;
    expect(first.events.some((e) => e.status === 'finished' && e.id === 'a')).toBe(true);
    expect(first.events.some((e) => e.status === 'playing' && e.id === 'a')).toBe(false);
    // 同一块不跨条拼接（第一条正好占满）
    expect(sampleAt(first.pcm16, 0)).toBe(1);

    const second = injector.take(2048, 1128)!;
    expect(second.events.some((e) => e.status === 'playing' && e.id === 'b')).toBe(true);
    expect(sampleAt(second.pcm16, 0)).toBe(500);
    expect(second.events.some((e) => e.status === 'finished' && e.id === 'b')).toBe(true);
  });

  it('playing 进度按 250ms 节流回执', () => {
    const injector = new AudioInjector();
    injector.enqueue({ id: 'long', pcm16: pcm(16_000 * 2, 1), sampleRate: 16_000 }); // 2 秒
    const t0 = injector.take(2048, 1000)!;
    expect(t0.pcm16.length).toBe(2048 * 2);
    let progressEvents = t0.events.filter((e) => e.status === 'playing').length;
    expect(progressEvents).toBeLessThanOrEqual(1);
    for (let i = 1; i <= 10; i += 1) {
      const r = injector.take(2048, 1000 + i * 100)!;
      progressEvents += r.events.filter((e) => e.status === 'playing').length;
    }
    expect(progressEvents).toBeGreaterThanOrEqual(3);
    expect(progressEvents).toBeLessThanOrEqual(5);
  });

  it('stop：带 id 只停该条；不带 id 清空当前与队列', () => {
    const injector = new AudioInjector();
    injector.enqueue({ id: 'a', pcm16: pcm(4096, 1), sampleRate: 16_000 });
    injector.enqueue({ id: 'b', pcm16: pcm(4096, 2), sampleRate: 16_000 });
    injector.take(2048, 1000);

    const removeQueued = injector.stop('b', 1100);
    expect(removeQueued[0]).toMatchObject({ status: 'stopped', id: 'b', queued: 0 });
    expect(injector.snapshot().active?.id).toBe('a');

    const stopActive = injector.stop('a', 1200);
    expect(stopActive[0]).toMatchObject({ status: 'stopped', id: 'a' });
    expect(injector.hasPending()).toBe(false);
    expect(injector.take(2048, 1300)).toBeUndefined();

    injector.enqueue({ id: 'c', pcm16: pcm(4096, 3), sampleRate: 16_000 });
    injector.enqueue({ id: 'd', pcm16: pcm(4096, 4), sampleRate: 16_000 });
    const all = injector.stop(undefined, 1400);
    expect(all[0]).toMatchObject({ status: 'stopped', id: 'c', queued: 0 });
    expect(injector.hasPending()).toBe(false);
  });

  it('拒绝非 16k / 空 / 奇数字节数据并回 error', () => {
    const injector = new AudioInjector();
    const badRate = injector.enqueue({ id: 'x', pcm16: pcm(10), sampleRate: 44_100 });
    expect(badRate.accepted).toBe(false);
    expect(badRate.events[0]).toMatchObject({ status: 'error', id: 'x' });
    expect(badRate.error).toContain('16 kHz');

    const empty = injector.enqueue({ id: 'y', pcm16: new Uint8Array(0), sampleRate: 16_000 });
    expect(empty.accepted).toBe(false);
    const odd = injector.enqueue({ id: 'z', pcm16: new Uint8Array(3), sampleRate: 16_000 });
    expect(odd.accepted).toBe(false);
    expect(injector.hasPending()).toBe(false);
  });

  it('clear 静默清空、不发回执', () => {
    const injector = new AudioInjector();
    injector.enqueue({ id: 'a', pcm16: pcm(2048), sampleRate: 16_000 });
    injector.clear();
    expect(injector.hasPending()).toBe(false);
    expect(injector.take(2048, 1000)).toBeUndefined();
  });
});
