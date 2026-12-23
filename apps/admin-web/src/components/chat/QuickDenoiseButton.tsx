/**
 * 语音栏「降噪」快捷设置（Popover）：会话输入降噪（namespace `denoise`）的就地开关。
 * - 读 useConfig('denoise')（配置中心缓存，与设置页同一份）；写 useConfigMutation('denoise')——选择即保存，
 *   300ms 防抖合并 + 串行 flush（同一时刻只有一个写入在飞，排队的键值合并成最后一组），快速拖动 / 连打不会打爆后端；
 * - 模式（Segmented）切换 off / spectral / neural / combined；按模式条件显示 spectralAlgorithm / spectralStrength /
 *   spectralFloor / combinedOrder（枚举显示名用 m.denoise.modes / spectralAlgorithms / combinedOrders）；
 * - 配置文件提供的字段（descriptor.fields[].source === 'file'）只读：控件禁用 + 一句 m.denoise.quick.locked 说明；
 * - 保存状态行（saving / saved / failed，失败带服务端给的中文原因）；底部「打开详细设置」深链设置弹窗的 denoise 面
 *   （openSettings({ ns: 'denoise' })，设置 › 对话 › 输入降噪）。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { LockOutlined, SoundOutlined } from '@ant-design/icons';
import { Button, InputNumber, Popover, Segmented, Select, Slider, Tooltip, Typography } from 'antd';
import type { DenoiseCombinedOrder, DenoiseMode, DenoiseSpectralAlgorithm } from '@cpmo/protocol';
import {
  DENOISE_COMBINED_ORDERS,
  DENOISE_MODES,
  DENOISE_SPECTRAL_ALGORITHMS,
} from '../../utils/denoiseOptions';
import { useConfig, useConfigMutation } from '../../hooks/useConfig';
import { useMessages } from '../../i18n/messages';
import { openSettings } from '../../store/settingsModal';
import type { ConfigNamespaceDescriptor } from '../../types/api';
import { ACCENT, ACCENT_SOFT_BG, BORDER_SUBTLE, STATUS_OK, TEXT_SECONDARY } from '../../theme/tokens';

/** 选择后合并进待发集合，隔这个窗口再发（连续改动合并成一次）。 */
const SAVE_DEBOUNCE_MS = 300;
/** 「已保存」提示停留时长。 */
const SAVED_HINT_MS = 2500;

/** denoise 面的缺省值（服务端注册表没到 / 字段没值时的兜底，与后端默认一致）。 */
const DENOISE_DEFAULTS = {
  mode: 'off' as DenoiseMode,
  spectralAlgorithm: 'wiener' as DenoiseSpectralAlgorithm,
  spectralStrength: 1.5,
  spectralFloor: 0.05,
  combinedOrder: 'neural-first' as DenoiseCombinedOrder,
};

function fieldOf(descriptor: ConfigNamespaceDescriptor | undefined, key: string) {
  return descriptor?.fields.find((field) => field.key === key);
}

/** 枚举字段当前值（合法值校验，坏值回落缺省）。 */
function enumValue<T extends string>(raw: unknown, options: readonly T[], fallback: T): T {
  return typeof raw === 'string' && (options as readonly string[]).includes(raw) ? (raw as T) : fallback;
}

/** 数值字段当前值（非法回落缺省）。 */
function numberValue(raw: unknown, fallback: number): number {
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : fallback;
}

type SaveState = 'idle' | 'saving' | 'saved' | 'failed';

export function QuickDenoiseButton() {
  const words = useMessages().denoise.quick;
  const modeLabels = useMessages().denoise.modes;
  const modeShortLabels = useMessages().denoise.modesShort;
  const algorithmLabels = useMessages().denoise.spectralAlgorithms;
  const orderLabels = useMessages().denoise.combinedOrders;
  const config = useConfig('denoise');
  const mutation = useConfigMutation('denoise');
  const descriptor = config.data;

  const [open, setOpen] = useState(false);
  /** 本地草稿（改过的键优先于服务端值；保存成功 + 缓存刷新后清空）。 */
  const [draft, setDraft] = useState<Record<string, unknown>>({});
  const [saveState, setSaveState] = useState<SaveState>('idle');
  const [saveError, setSaveError] = useState<string | null>(null);
  /** 待发键值（防抖窗口内合并）。 */
  const pendingRef = useRef<Record<string, unknown>>({});
  const busyRef = useRef(false);
  const timerRef = useRef<number | undefined>(undefined);

  const valueOf = (key: string): unknown => (key in draft ? draft[key] : (fieldOf(descriptor, key)?.value ?? fieldOf(descriptor, key)?.defaultValue));
  const locked = (key: string): boolean => fieldOf(descriptor, key)?.source === 'file';
  const ready = descriptor !== undefined;

  const flush = useCallback(() => {
    if (busyRef.current) return;
    const values = pendingRef.current;
    if (Object.keys(values).length === 0) return;
    pendingRef.current = {};
    busyRef.current = true;
    setSaveState('saving');
    mutation.mutate(values, {
      onSuccess: () => {
        busyRef.current = false;
        setSaveState('saved');
        flush(); // 排队里的新改动接着发（串行）
      },
      onError: (error) => {
        busyRef.current = false;
        setSaveState('failed');
        setSaveError(error instanceof Error ? error.message : String(error));
        flush();
      },
    });
  }, [mutation]);
  const flushRef = useRef(flush);
  flushRef.current = flush;

  const save = useCallback(
    (values: Record<string, unknown>) => {
      pendingRef.current = { ...pendingRef.current, ...values };
      setSaveState((prev) => (prev === 'saved' ? 'saving' : prev));
      window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => flushRef.current(), SAVE_DEBOUNCE_MS);
    },
    [],
  );

  // 卸载（离开对话页）：防抖窗口里还没发的补发出去，别丢用户的最后一次改动
  useEffect(
    () => () => {
      window.clearTimeout(timerRef.current);
      flushRef.current();
    },
    [],
  );

  // 服务端新数据落地且没有在途 / 待发改动：草稿退位给服务端值（保存成功后缓存失效 → 这里同步）
  useEffect(() => {
    if (!busyRef.current && Object.keys(pendingRef.current).length === 0) setDraft({});
  }, [config.dataUpdatedAt]);

  // 「已保存」提示到点收回
  useEffect(() => {
    if (saveState !== 'saved') return undefined;
    const timer = window.setTimeout(() => setSaveState('idle'), SAVED_HINT_MS);
    return () => window.clearTimeout(timer);
  }, [saveState]);

  const mode = enumValue(valueOf('mode'), DENOISE_MODES, DENOISE_DEFAULTS.mode);
  const algorithm = enumValue(valueOf('spectralAlgorithm'), DENOISE_SPECTRAL_ALGORITHMS, DENOISE_DEFAULTS.spectralAlgorithm);
  const strength = numberValue(valueOf('spectralStrength'), DENOISE_DEFAULTS.spectralStrength);
  const floor = numberValue(valueOf('spectralFloor'), DENOISE_DEFAULTS.spectralFloor);
  const order = enumValue(valueOf('combinedOrder'), DENOISE_COMBINED_ORDERS, DENOISE_DEFAULTS.combinedOrder);

  const setDraftAndSave = (key: string, value: unknown): void => {
    setDraft((prev) => ({ ...prev, [key]: value }));
    save({ [key]: value });
  };

  const controlsDisabled = (key: string): boolean => !ready || locked(key);
  const spectralVisible = mode === 'spectral' || mode === 'combined';
  const lockedVisible = spectralVisible ? ['mode', 'spectralAlgorithm', 'spectralStrength', 'spectralFloor', ...(mode === 'combined' ? ['combinedOrder'] : [])] : ['mode'];
  const anyLocked = lockedVisible.some(locked);

  const content = (
    <div style={{ width: 300, maxWidth: '78vw', display: 'flex', flexDirection: 'column', gap: 12, fontSize: 12.5 }}>
      <Typography.Text type="secondary" style={{ fontSize: 11.5 }}>
        {words.help}
      </Typography.Text>
      <section style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <Typography.Text strong style={{ fontSize: 12 }}>
          {words.mode}
        </Typography.Text>
        <Segmented
          block
          value={mode}
          disabled={controlsDisabled('mode')}
          onChange={(value) => setDraftAndSave('mode', value as DenoiseMode)}
          options={DENOISE_MODES.map((item) => ({ value: item, label: modeShortLabels[item] }))}
        />
      </section>
      {spectralVisible && (
        <>
          <section style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <Typography.Text strong style={{ fontSize: 12 }}>
              {words.spectralAlgorithm}
            </Typography.Text>
            <Select
              size="small"
              value={algorithm}
              disabled={controlsDisabled('spectralAlgorithm')}
              onChange={(value) => setDraftAndSave('spectralAlgorithm', value)}
              options={DENOISE_SPECTRAL_ALGORITHMS.map((item) => ({ value: item, label: algorithmLabels[item] }))}
            />
          </section>
          <section style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <Typography.Text strong style={{ fontSize: 12 }}>
                {words.spectralStrength}
              </Typography.Text>
              <InputNumber
                size="small"
                min={0.1}
                max={4}
                step={0.1}
                value={strength}
                aria-label={words.spectralStrength}
                disabled={controlsDisabled('spectralStrength')}
                onChange={(value) => {
                  if (value !== null) setDraftAndSave('spectralStrength', value);
                }}
              />
            </div>
            <Slider
              min={0.1}
              max={4}
              step={0.1}
              value={strength}
              disabled={controlsDisabled('spectralStrength')}
              ariaLabelForHandle={words.spectralStrength}
              tooltip={{ formatter: (value) => (value === undefined ? '' : value.toFixed(1)) }}
              onChange={(value) => setDraft((prev) => ({ ...prev, spectralStrength: value }))}
              onChangeComplete={(value) => save({ spectralStrength: value })}
            />
          </section>
          <section style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <Typography.Text strong style={{ fontSize: 12 }}>
                {words.spectralFloor}
              </Typography.Text>
              <InputNumber
                size="small"
                min={0}
                max={0.5}
                step={0.01}
                value={floor}
                aria-label={words.spectralFloor}
                disabled={controlsDisabled('spectralFloor')}
                onChange={(value) => {
                  if (value !== null) setDraftAndSave('spectralFloor', value);
                }}
              />
            </div>
            <Slider
              min={0}
              max={0.5}
              step={0.01}
              value={floor}
              disabled={controlsDisabled('spectralFloor')}
              ariaLabelForHandle={words.spectralFloor}
              tooltip={{ formatter: (value) => (value === undefined ? '' : value.toFixed(2)) }}
              onChange={(value) => setDraft((prev) => ({ ...prev, spectralFloor: value }))}
              onChangeComplete={(value) => save({ spectralFloor: value })}
            />
          </section>
        </>
      )}
      {mode === 'combined' && (
        <section style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <Typography.Text strong style={{ fontSize: 12 }}>
            {words.combinedOrder}
          </Typography.Text>
          <Select
            size="small"
            value={order}
            disabled={controlsDisabled('combinedOrder')}
            onChange={(value) => setDraftAndSave('combinedOrder', value)}
            options={DENOISE_COMBINED_ORDERS.map((item) => ({ value: item, label: orderLabels[item] }))}
          />
        </section>
      )}
      {anyLocked && (
        <Typography.Text type="secondary" style={{ fontSize: 11 }}>
          <LockOutlined style={{ marginRight: 4 }} />
          {words.locked}
        </Typography.Text>
      )}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, borderTop: `1px solid ${BORDER_SUBTLE}`, paddingTop: 8 }}>
        {saveState === 'saving' ? (
          <Typography.Text type="secondary" style={{ fontSize: 11 }}>
            {words.saving}
          </Typography.Text>
        ) : saveState === 'saved' ? (
          <Typography.Text style={{ fontSize: 11, color: STATUS_OK }}>{words.saved}</Typography.Text>
        ) : saveState === 'failed' ? (
          <Typography.Text type="danger" style={{ fontSize: 11 }} ellipsis>
            {words.failed(saveError ?? '')}
          </Typography.Text>
        ) : (
          <span />
        )}
        <a onClick={() => openSettings({ ns: 'denoise' })} style={{ fontSize: 11.5, flex: 'none' }}>
          {words.detail}
        </a>
      </div>
    </div>
  );

  const active = mode !== 'off';
  const label = active ? words.buttonActive(modeLabels[mode]) : words.button;
  return (
    <Popover trigger="click" placement="topRight" open={open} onOpenChange={setOpen} content={content} destroyOnHidden>
      <Tooltip title={open ? undefined : label}>
        <Button
          aria-label={label}
          aria-haspopup="dialog"
          aria-expanded={open}
          icon={<SoundOutlined />}
          loading={config.isLoading && !ready}
          style={active ? { borderColor: ACCENT, color: ACCENT, background: ACCENT_SOFT_BG } : undefined}
        />
      </Tooltip>
    </Popover>
  );
}
