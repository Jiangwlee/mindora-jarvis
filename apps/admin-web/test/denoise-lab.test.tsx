/**
 * 降噪试听页（/denoise-lab）：
 * - 纯函数：float32ToPcm16 夹紧换算、pcm16ToWavBase64 头与 base64 往返、decodeAudioToWav 在没有
 *   OfflineAudioContext 的环境（Node）如实抛 unsupported、labParamsFromDescriptor 取值与回落、
 *   paramsKeyOf / formatSignedDb（stale 判定与 RMS 变化的口径）；
 * - 页面薄壳静态渲染（假 /api/v1 + 同款 query key 预取）：标题 / 副标题 / 参数面板（默认档）/
 *   模型状态一句 / 空态文案；配置文件锁定的 descriptor 让「应用到会话设置」渲染成禁用。
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConfigNamespaceDescriptor, DenoiseStatus } from '@cpmo/protocol';
import { fetchConfigNamespace, fetchDenoiseStatus } from '../src/api/admin';
import { useLocaleStore } from '../src/i18n/locale';
import DenoiseLabPage, { DEFAULT_LAB_PARAMS, formatSignedDb, labParamsFromDescriptor, paramsKeyOf } from '../src/pages/DenoiseLabPage';
import { DenoiseLabError, float32ToPcm16, pcm16ToWavBase64 } from '../src/utils/denoiseLab';
import { mockApi, type MockApi } from './helpers/mockApi';
import { seedStore } from './helpers/ssrStore';

// ─── 纯函数 ────────────────────────────────────────────────

describe('denoiseLab 纯函数', () => {
  it('float32ToPcm16：夹紧到 -1..1，正负满幅 32767 / -32768', () => {
    const pcm = float32ToPcm16(new Float32Array([0, 0.5, -0.5, 2, -2, 1, -1]));
    expect(Array.from(pcm)).toEqual([0, 16_384, -16_384, 32_767, -32_768, 32_767, -32_768]);
  });

  it('pcm16ToWavBase64：44 字节标准头（16 kHz 单声道 PCM16）+ base64 往返样本照拷', () => {
    const base64 = pcm16ToWavBase64(new Int16Array([0, 1, -1, 32_767, -32_768]));
    const wav = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
    const view = new DataView(wav.buffer);
    const ascii = (start: number, length: number): string => String.fromCharCode(...wav.subarray(start, start + length));
    expect(wav.length).toBe(44 + 10);
    expect(ascii(0, 4)).toBe('RIFF');
    expect(view.getUint32(4, true)).toBe(36 + 10);
    expect(ascii(8, 8)).toBe('WAVEfmt ');
    expect(view.getUint16(20, true)).toBe(1); // PCM
    expect(view.getUint16(22, true)).toBe(1); // 单声道
    expect(view.getUint32(24, true)).toBe(16_000);
    expect(view.getUint32(28, true)).toBe(32_000);
    expect(view.getUint16(34, true)).toBe(16);
    expect(ascii(36, 4)).toBe('data');
    expect(view.getUint32(40, true)).toBe(10);
    expect(Array.from(wav.subarray(44))).toEqual([0, 0, 1, 0, 0xff, 0xff, 0xff, 0x7f, 0x00, 0x80]);
  });

  it('decodeAudioToWav：没有 OfflineAudioContext 的环境如实抛 unsupported（不在工具里造句）', async () => {
    const { decodeAudioToWav } = await import('../src/utils/denoiseLab');
    const failure = await decodeAudioToWav(new Blob([])).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(DenoiseLabError);
    expect((failure as DenoiseLabError).code).toBe('unsupported');
  });
});

// ─── 参数面板取值 / stale 口径 ────────────────────────────

const field = (key: string, extra: Partial<ConfigNamespaceDescriptor['fields'][number]>): ConfigNamespaceDescriptor['fields'][number] => ({
  key,
  kind: 'number',
  defaultValue: undefined,
  value: undefined,
  uiHint: { label: key, tier: 'common' },
  ...extra,
});

const DESCRIPTOR: ConfigNamespaceDescriptor = {
  namespace: 'denoise',
  label: '输入降噪',
  version: 3,
  fields: [
    field('mode', { kind: 'enum', enumOptions: ['off', 'spectral', 'neural', 'combined'], defaultValue: 'spectral', value: 'combined', source: 'db' }),
    field('spectralAlgorithm', { kind: 'enum', enumOptions: ['spectral_subtraction', 'wiener'], defaultValue: 'spectral_subtraction', value: 'wiener', source: 'db' }),
    field('spectralStrength', { defaultValue: 1.5, value: 2.5, source: 'db' }),
    field('spectralFloor', { defaultValue: 0.05, value: 0.1, source: 'db' }),
    field('combinedOrder', { kind: 'enum', enumOptions: ['spectral-first', 'neural-first'], defaultValue: 'spectral-first', value: 'neural-first', source: 'db' }),
  ],
};

describe('labParamsFromDescriptor / paramsKeyOf / formatSignedDb', () => {
  it('按 key 取当前值（value 优先、缺 value 落 defaultValue）', () => {
    expect(labParamsFromDescriptor(DESCRIPTOR)).toEqual({
      mode: 'combined',
      spectralAlgorithm: 'wiener',
      spectralStrength: 2.5,
      spectralFloor: 0.1,
      combinedOrder: 'neural-first',
    });
    const onlyMode: ConfigNamespaceDescriptor = { ...DESCRIPTOR, fields: DESCRIPTOR.fields.slice(0, 1) };
    expect(labParamsFromDescriptor(onlyMode, { ...DEFAULT_LAB_PARAMS, spectralStrength: 3 })).toEqual({
      mode: 'combined',
      spectralAlgorithm: DEFAULT_LAB_PARAMS.spectralAlgorithm,
      spectralStrength: 3,
      spectralFloor: DEFAULT_LAB_PARAMS.spectralFloor,
      combinedOrder: DEFAULT_LAB_PARAMS.combinedOrder,
    });
  });

  it('脏值（不认识的枚举 / 非数字）回落 fallback，不把面板搞挂', () => {
    const dirty: ConfigNamespaceDescriptor = {
      ...DESCRIPTOR,
      fields: [
        field('mode', { kind: 'enum', enumOptions: [], defaultValue: 'nope', value: 'also-nope' }),
        field('spectralStrength', { defaultValue: 'big', value: null }),
      ],
    };
    const params = labParamsFromDescriptor(dirty, { ...DEFAULT_LAB_PARAMS, mode: 'off' });
    expect(params.mode).toBe('off');
    expect(params.spectralStrength).toBe(DEFAULT_LAB_PARAMS.spectralStrength);
  });

  it('descriptor 缺席时原样回落', () => {
    expect(labParamsFromDescriptor(undefined, DEFAULT_LAB_PARAMS)).toBe(DEFAULT_LAB_PARAMS);
  });

  it('paramsKeyOf：只有数值变化也算参数变化（stale 判定的口径）', () => {
    const a = { ...DEFAULT_LAB_PARAMS, spectralStrength: 1.5 };
    expect(paramsKeyOf(a)).toBe(paramsKeyOf({ ...a }));
    expect(paramsKeyOf(a)).not.toBe(paramsKeyOf({ ...a, spectralStrength: 1.6 }));
    expect(paramsKeyOf(a)).not.toBe(paramsKeyOf({ ...a, mode: 'combined' as const }));
  });

  it('formatSignedDb：带符号一位小数', () => {
    expect(formatSignedDb(-12.34)).toBe('-12.3');
    expect(formatSignedDb(0.04)).toBe('+0.0');
    expect(formatSignedDb(3.25)).toBe('+3.3');
  });
});

// ─── 页面薄壳静态渲染 ──────────────────────────────────────

const STATUS: DenoiseStatus = {
  namespace: 'denoise',
  enabled: true,
  mode: 'spectral',
  effectiveMode: 'spectral',
  settings: { mode: 'spectral', spectralAlgorithm: 'spectral_subtraction', spectralStrength: 1.5, spectralFloor: 0.05, combinedOrder: 'spectral-first' },
  available: { modes: ['off', 'spectral', 'neural', 'combined'], spectralAlgorithms: ['spectral_subtraction', 'wiener'], combinedOrders: ['spectral-first', 'neural-first'] },
  model: { id: 'gtcrn', label: 'GTCRN', path: '/models/gtcrn.onnx', bundled: true, state: 'installed', sizeBytes: 1_234_567 },
  engine: { state: 'ready' },
};

describe('DenoiseLabPage 静态渲染', () => {
  let api: MockApi;

  afterEach(() => {
    api.restore();
    vi.unstubAllGlobals();
  });

  const renderPage = async (): Promise<string> => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await Promise.all([
      client.prefetchQuery({ queryKey: ['config', 'denoise'], queryFn: () => fetchConfigNamespace('denoise') }),
      client.prefetchQuery({ queryKey: ['denoise', 'status'], queryFn: fetchDenoiseStatus }),
    ]);
    return renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/denoise-lab']}>
          <DenoiseLabPage />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  };

  it('标题 / 副标题 / 参数面板（默认档频谱 + 三项频谱参数，未到 combined 不出组合顺序）/ 模型一句 / 空态', async () => {
    // 静态渲染读 store 初始态：两边都播种成 zh-CN
    seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
    api = mockApi({
      '/api/v1/config/denoise': () => DESCRIPTOR,
      '/api/v1/denoise/status': () => STATUS,
    });
    const html = await renderPage();
    expect(html).toContain('降噪试听');
    expect(html).toContain('选择音频文件，试用频谱 / 神经网络 / 组合降噪');
    expect(html).toContain('降噪算法');
    expect(html).toContain('算法参数（本次试听）');
    // 静态渲染不跑 effect：面板保持默认档（spectral），频谱三参数在、组合顺序不在
    expect(html).toContain('频谱降噪');
    expect(html).toContain('降噪强度');
    expect(html).toContain('残留底噪');
    expect(html).not.toContain('组合顺序');
    expect(html).toContain('神经网络模型 GTCRN：已随包就绪');
    expect(html).toContain('还没有选择音频文件');
    expect(html).toContain('一次最多 8 个文件');
    expect(html).toContain('应用到会话设置');
  });

  it('配置文件提供 denoise 节时（fileOverrides）按只读渲染：锁定提示在、应用按钮禁用', async () => {
    seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
    const locked: ConfigNamespaceDescriptor = { ...DESCRIPTOR, fileOverrides: true };
    api = mockApi({
      '/api/v1/config/denoise': () => locked,
      '/api/v1/denoise/status': () => STATUS,
    });
    const html = await renderPage();
    expect(html).toContain('该配置由配置文件提供，当前只读');
    expect(html).toMatch(/<button[^>]*disabled[^>]*>/);
  });
});
