/**
 * 降噪试听页（/denoise-lab）：本地音频 → 浏览器转 16 kHz 单声道 WAV → POST /denoise/process，
 * 原始 / 降噪后并排试听对比（可连续播放），参数面板可一键回填 / 写回会话降噪设置（配置中心 denoise 节）。
 *
 * 纪律：
 * - 用户可见文案全部来自 m.denoise.*（lab 为主、inject/common 复用），不在组件里写中文句子；
 * - 文件加载失败只落机器码（decodeCode），渲染时按码选文案；
 * - object URL 全部登记在 objectUrlsRef，移除文件 / 离开页面统一 revoke；对比试听的 Audio 在卡片卸载时停掉。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  CaretRightOutlined,
  DeleteOutlined,
  DownloadOutlined,
  PauseCircleOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  ReloadOutlined,
  StopOutlined,
} from '@ant-design/icons';
import { Alert, Button, Divider, InputNumber, Select, Slider, Spin, Tag, Tooltip, Typography, message } from 'antd';
import type {
  DenoiseCombinedOrder,
  DenoiseMode,
  DenoiseProcessResult,
  DenoiseSpectralAlgorithm,
} from '@cpmo/protocol';
import {
  DENOISE_COMBINED_ORDERS,
  DENOISE_MODES,
  DENOISE_NAMESPACE,
  DENOISE_SPECTRAL_ALGORITHMS,
} from '../utils/denoiseOptions';
import type { ConfigNamespaceDescriptor } from '../types/api';
import { fetchDenoiseStatus, processDenoiseAudio } from '../api/admin';
import { useConfig, useConfigMutation } from '../hooks/useConfig';
import { useMessages } from '../i18n/messages';
import { PageFrame } from '../layout/PageFrame';
import {
  ACCENT,
  BG_CONTAINER,
  BORDER_SUBTLE,
  FONT_UTILITY,
  RADIUS_CARD,
  STATUS_CRITICAL,
  STATUS_OK_FILL,
  STATUS_WARNING_FILL,
  SURFACE_SUBTLE,
  TEXT_SECONDARY,
  TEXT_TERTIARY,
} from '../theme/tokens';
import { DenoiseLabError, decodeAudioToWav, wavBase64ToObjectUrl, type DenoiseLabErrorCode } from '../utils/denoiseLab';

/** 一次最多带进试听的文件数（超出的整批不收，提示 maxFilesHint）。 */
export const MAX_LAB_FILES = 8;
/** 单文件 16 kHz PCM16 WAV 上限对应的分钟数（提示文案用）。 */
export const MAX_LAB_MINUTES = 6;

/** 试听面板参数（与配置中心 denoise 节同五个键）。 */
export type LabParams = {
  mode: DenoiseMode;
  spectralAlgorithm: DenoiseSpectralAlgorithm;
  spectralStrength: number;
  spectralFloor: number;
  combinedOrder: DenoiseCombinedOrder;
};

export const DEFAULT_LAB_PARAMS: LabParams = {
  mode: 'spectral',
  spectralAlgorithm: 'spectral_subtraction',
  spectralStrength: 1.5,
  spectralFloor: 0.05,
  combinedOrder: 'spectral-first',
};

const LAB_PARAM_KEYS = ['mode', 'spectralAlgorithm', 'spectralStrength', 'spectralFloor', 'combinedOrder'] as const;
type LabParamKey = (typeof LAB_PARAM_KEYS)[number];

const isLabParamKey = (key: string): key is LabParamKey => (LAB_PARAM_KEYS as readonly string[]).includes(key);

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function pickOption<T extends string>(options: readonly T[], value: unknown, fallback: T): T {
  return typeof value === 'string' && (options as readonly string[]).includes(value) ? (value as T) : fallback;
}

function pickNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** 配置中心描述符 → 面板参数（值缺失 / 形状不对时回落 fallback，不让脏配置把面板搞挂）。 */
export function labParamsFromDescriptor(descriptor: ConfigNamespaceDescriptor | undefined, fallback: LabParams = DEFAULT_LAB_PARAMS): LabParams {
  if (descriptor === undefined) return fallback;
  const valueOf = (key: LabParamKey): unknown => {
    const field = descriptor.fields.find((item) => item.key === key);
    return field?.value ?? field?.defaultValue;
  };
  return {
    mode: pickOption(DENOISE_MODES, valueOf('mode'), fallback.mode),
    spectralAlgorithm: pickOption(DENOISE_SPECTRAL_ALGORITHMS, valueOf('spectralAlgorithm'), fallback.spectralAlgorithm),
    spectralStrength: pickNumber(valueOf('spectralStrength'), fallback.spectralStrength),
    spectralFloor: pickNumber(valueOf('spectralFloor'), fallback.spectralFloor),
    combinedOrder: pickOption(DENOISE_COMBINED_ORDERS, valueOf('combinedOrder'), fallback.combinedOrder),
  };
}

/** 参数指纹（判定已有结果是否 stale）。 */
export function paramsKeyOf(params: LabParams): string {
  return JSON.stringify([params.mode, params.spectralAlgorithm, params.spectralStrength, params.spectralFloor, params.combinedOrder]);
}

/** 带符号一位小数的 dB 差值（rmsChange 的入参）。 */
export function formatSignedDb(delta: number): string {
  return `${delta >= 0 ? '+' : ''}${delta.toFixed(1)}`;
}

/** 单个试听文件的全部状态（加载 / 结果 / 错误都按文件隔离，一个失败不挡其他）。 */
interface LabFile {
  id: number;
  name: string;
  sizeBytes: number;
  status: 'decoding' | 'ready' | 'decodeFailed';
  /** 加载失败的机器码（文案在渲染层按码选）。 */
  decodeCode?: DenoiseLabErrorCode;
  wavBase64?: string;
  durationSec?: number;
  /** 转成 16 kHz WAV 后的原始音频试听地址。 */
  originalUrl?: string;
  processing: boolean;
  /** 处理失败的服务端报错原文（服务端中文）。 */
  error?: string;
  result?: DenoiseProcessResult;
  resultUrl?: string;
  /** 出这份结果时的参数指纹（与当前面板不同 = stale）。 */
  resultKey?: string;
}

type ModelTone = 'ok' | 'warn' | 'muted' | 'fail';

function ModelDot({ tone }: { tone: ModelTone }) {
  const color = tone === 'ok' ? STATUS_OK_FILL : tone === 'warn' ? STATUS_WARNING_FILL : tone === 'fail' ? STATUS_CRITICAL : TEXT_TERTIARY;
  return <span aria-hidden style={{ width: 7, height: 7, borderRadius: 999, background: color, flex: 'none' }} />;
}

/** 参数面板的一行：小标签 + 控件。 */
function ParamRow({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
        {label}
      </Typography.Text>
      {children}
    </div>
  );
}

interface DenoiseParamsPanelProps {
  params: LabParams;
  onParam: <K extends keyof LabParams>(key: K, value: LabParams[K]) => void;
  onLoadSession(): void;
  onApply(): void;
  applying: boolean;
  canLoadSession: boolean;
  fileLocked: boolean;
  modelNote: string;
  modelTone: ModelTone;
  effectiveModeLabel?: string;
}

/** 左侧参数面板：模式 / 频谱参数 / 回填与应用 / 模型状态。 */
function DenoiseParamsPanel({ params, onParam, onLoadSession, onApply, applying, canLoadSession, fileLocked, modelNote, modelTone, effectiveModeLabel }: DenoiseParamsPanelProps) {
  const m = useMessages();
  const spectral = params.mode === 'spectral' || params.mode === 'combined';
  const optionsOf = <T extends string>(values: readonly T[], labels: Record<string, string>) =>
    values.map((value) => ({ value, label: labels[value] ?? value }));
  return (
    <section
      style={{
        flex: '1 1 260px',
        minWidth: 0,
        width: '100%',
        maxWidth: 420,
        boxSizing: 'border-box',
        background: BG_CONTAINER,
        border: `1px solid ${BORDER_SUBTLE}`,
        borderRadius: RADIUS_CARD,
        padding: '14px 16px 16px',
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
      }}
    >
      <div>
        <Typography.Text strong style={{ fontSize: 13 }}>
          {m.denoise.lab.algorithmTitle}
        </Typography.Text>
        <Typography.Text type="secondary" style={{ display: 'block', fontSize: 12, marginTop: 2 }}>
          {m.denoise.lab.paramsTitle}
        </Typography.Text>
      </div>
      <ParamRow label={m.denoise.lab.mode}>
        <Select<DenoiseMode>
          value={params.mode}
          onChange={(value) => onParam('mode', value)}
          options={optionsOf(DENOISE_MODES, m.denoise.modes)}
        />
      </ParamRow>
      {spectral && (
        <ParamRow label={m.denoise.lab.spectralAlgorithm}>
          <Select<DenoiseSpectralAlgorithm>
            value={params.spectralAlgorithm}
            onChange={(value) => onParam('spectralAlgorithm', value)}
            options={optionsOf(DENOISE_SPECTRAL_ALGORITHMS, m.denoise.spectralAlgorithms)}
          />
        </ParamRow>
      )}
      {spectral && (
        <ParamRow label={m.denoise.lab.spectralStrength}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <Slider
              style={{ flex: 1, margin: 0 }}
              min={0.1}
              max={4}
              step={0.1}
              value={params.spectralStrength}
              onChange={(value) => onParam('spectralStrength', value)}
            />
            <InputNumber
              size="small"
              style={{ width: 76 }}
              min={0.1}
              max={4}
              step={0.1}
              value={params.spectralStrength}
              onChange={(value) => {
                if (value !== null) onParam('spectralStrength', value);
              }}
            />
          </div>
        </ParamRow>
      )}
      {spectral && (
        <ParamRow label={m.denoise.lab.spectralFloor}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <Slider
              style={{ flex: 1, margin: 0 }}
              min={0}
              max={0.5}
              step={0.01}
              value={params.spectralFloor}
              onChange={(value) => onParam('spectralFloor', value)}
            />
            <InputNumber
              size="small"
              style={{ width: 76 }}
              min={0}
              max={0.5}
              step={0.01}
              value={params.spectralFloor}
              onChange={(value) => {
                if (value !== null) onParam('spectralFloor', value);
              }}
            />
          </div>
        </ParamRow>
      )}
      {params.mode === 'combined' && (
        <ParamRow label={m.denoise.lab.combinedOrder}>
          <Select<DenoiseCombinedOrder>
            value={params.combinedOrder}
            onChange={(value) => onParam('combinedOrder', value)}
            options={optionsOf(DENOISE_COMBINED_ORDERS, m.denoise.combinedOrders)}
          />
        </ParamRow>
      )}
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <Button size="small" onClick={onLoadSession} disabled={!canLoadSession}>
          {m.denoise.lab.useCurrent}
        </Button>
        <Button size="small" type="primary" loading={applying} disabled={fileLocked} onClick={onApply}>
          {m.denoise.lab.applyToSession}
        </Button>
      </div>
      {fileLocked && (
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {m.denoise.quick.locked}
        </Typography.Text>
      )}
      <Divider style={{ margin: '2px 0' }} />
      <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
        <ModelDot tone={modelTone} />
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {modelNote}
        </Typography.Text>
        {effectiveModeLabel !== undefined && (
          <Tag style={{ marginInlineEnd: 0, fontSize: 11, lineHeight: '18px' }}>{effectiveModeLabel}</Tag>
        )}
      </div>
    </section>
  );
}

interface DenoiseFileCardProps {
  file: LabFile;
  stale: boolean;
  /** 处理动作不可用（mode=off 或整批处理进行中）。 */
  disabled: boolean;
  onRemove(): void;
  onProcess(): void;
}

/** 单个文件的试听卡：原始 / 降噪后播放器、指标、对比试听、下载、重新处理。 */
function DenoiseFileCard({ file, stale, disabled, onRemove, onProcess }: DenoiseFileCardProps) {
  const m = useMessages();
  const compareRef = useRef<{ first: HTMLAudioElement; second: HTMLAudioElement } | null>(null);
  const [comparing, setComparing] = useState(false);

  const stopCompare = useCallback(() => {
    const pair = compareRef.current;
    compareRef.current = null;
    if (pair === null) return;
    pair.first.onended = null;
    pair.second.onended = null;
    pair.first.pause();
    pair.second.pause();
    setComparing(false);
  }, []);

  // 卸载（含移除文件）时停掉对比试听
  useEffect(() => stopCompare, [stopCompare]);

  const toggleCompare = (): void => {
    if (comparing) {
      stopCompare();
      return;
    }
    if (file.originalUrl === undefined || file.resultUrl === undefined) return;
    const first = new Audio(file.originalUrl);
    const second = new Audio(file.resultUrl);
    first.onended = () => {
      void second.play().catch(() => stopCompare());
    };
    second.onended = () => {
      compareRef.current = null;
      setComparing(false);
    };
    compareRef.current = { first, second };
    setComparing(true);
    void first.play().catch(() => stopCompare());
  };

  const decodeErrorText =
    file.status === 'decodeFailed'
      ? m.denoise.inject.decodeFailed(file.name, file.decodeCode === 'tooLarge' ? m.denoise.inject.limit(MAX_LAB_MINUTES) : m.denoise.lab.unsupported)
      : undefined;
  const result = file.result;
  const statValue = { fontFamily: FONT_UTILITY, color: undefined } as const;

  return (
    <article
      style={{
        background: BG_CONTAINER,
        border: `1px solid ${BORDER_SUBTLE}`,
        borderRadius: RADIUS_CARD,
        padding: '12px 14px',
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <Typography.Text strong ellipsis style={{ flex: 1, minWidth: 0, fontSize: 13 }}>
          {file.name}
        </Typography.Text>
        {file.durationSec !== undefined && (
          <Typography.Text type="secondary" style={{ fontFamily: FONT_UTILITY, fontSize: 12, flex: 'none' }}>
            {m.common.duration.seconds(Math.round(file.durationSec * 10) / 10)}
          </Typography.Text>
        )}
        <Tooltip title={m.denoise.lab.remove}>
          <Button type="text" size="small" aria-label={m.denoise.lab.remove} icon={<DeleteOutlined />} onClick={onRemove} />
        </Tooltip>
      </div>

      {file.status === 'decoding' && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Spin size="small" />
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {m.denoise.inject.loading}
          </Typography.Text>
        </div>
      )}
      {decodeErrorText !== undefined && <Alert type="error" showIcon message={decodeErrorText} />}
      {file.error !== undefined && <Alert type="error" showIcon message={m.denoise.lab.processFailed(file.error)} />}

      {file.status === 'ready' && (
        <>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))', gap: 12 }}>
            <div style={{ minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4 }}>
                <span aria-hidden style={{ width: 6, height: 6, borderRadius: 999, background: TEXT_TERTIARY, flex: 'none' }} />
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  {m.denoise.lab.original}
                </Typography.Text>
              </div>
              <audio controls preload="metadata" src={file.originalUrl} style={{ width: '100%', height: 36 }} />
            </div>
            <div style={{ minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4 }}>
                <span aria-hidden style={{ width: 6, height: 6, borderRadius: 999, background: ACCENT, flex: 'none' }} />
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  {m.denoise.lab.processed}
                </Typography.Text>
                {stale && (
                  <Tag color="warning" style={{ marginInlineEnd: 0, fontSize: 11, lineHeight: '18px' }}>
                    {m.denoise.lab.stale}
                  </Tag>
                )}
              </div>
              {result !== undefined && file.resultUrl !== undefined ? (
                <audio controls preload="metadata" src={file.resultUrl} style={{ width: '100%', height: 36 }} />
              ) : file.processing ? (
                <div
                  style={{
                    height: 36,
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    paddingLeft: 12,
                    borderRadius: 8,
                    border: `1px dashed ${BORDER_SUBTLE}`,
                    background: SURFACE_SUBTLE,
                  }}
                >
                  <Spin size="small" />
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    {m.denoise.lab.processing}
                  </Typography.Text>
                </div>
              ) : (
                <div
                  style={{
                    height: 36,
                    display: 'flex',
                    alignItems: 'center',
                    paddingLeft: 8,
                    borderRadius: 8,
                    border: `1px dashed ${BORDER_SUBTLE}`,
                    background: SURFACE_SUBTLE,
                  }}
                >
                  <Button size="small" type="primary" ghost disabled={disabled} onClick={onProcess}>
                    {m.denoise.lab.processAll}
                  </Button>
                </div>
              )}
            </div>
          </div>

          {result !== undefined && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 16px', fontSize: 12, color: TEXT_SECONDARY }}>
              <span>
                {m.denoise.lab.duration}
                <b style={statValue}> {m.common.duration.seconds(Math.round((result.durationMs / 1000) * 10) / 10)}</b>
              </span>
              <span>
                {m.denoise.lab.processTime}
                <b style={statValue}> {result.processingMs} ms</b>
              </span>
              <span>
                {m.denoise.lab.rmsIn}
                <b style={statValue}> {result.rmsInDb.toFixed(1)} dB</b>
              </span>
              <span>
                {m.denoise.lab.rmsOut}
                <b style={statValue}> {result.rmsOutDb.toFixed(1)} dB</b>
              </span>
              <span>{m.denoise.lab.rmsChange(formatSignedDb(result.rmsOutDb - result.rmsInDb))}</span>
            </div>
          )}

          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <Tooltip title={m.denoise.lab.compareHint}>
              <Button
                size="small"
                icon={comparing ? <PauseCircleOutlined /> : <PlayCircleOutlined />}
                disabled={result === undefined || file.resultUrl === undefined}
                onClick={toggleCompare}
              >
                {m.denoise.lab.compare}
              </Button>
            </Tooltip>
            {stale && !file.processing && (
              <Button size="small" icon={<ReloadOutlined />} disabled={disabled} onClick={onProcess}>
                {m.denoise.lab.reprocess}
              </Button>
            )}
            <div style={{ flex: 1 }} />
            <Button
              size="small"
              icon={<DownloadOutlined />}
              disabled={file.resultUrl === undefined}
              href={file.resultUrl}
              download={`${file.name.replace(/\.[^.]+$/, '') || file.name}.denoise.wav`}
            >
              {m.denoise.lab.download}
            </Button>
          </div>
        </>
      )}
    </article>
  );
}

export default function DenoiseLabPage() {
  const m = useMessages();
  const config = useConfig(DENOISE_NAMESPACE);
  const descriptor = config.data;
  const applyMutation = useConfigMutation(DENOISE_NAMESPACE);
  const statusQuery = useQuery({ queryKey: ['denoise', 'status'], queryFn: fetchDenoiseStatus, staleTime: 30_000, retry: 1 });

  const [params, setParams] = useState<LabParams>(DEFAULT_LAB_PARAMS);
  const [files, setFiles] = useState<LabFile[]>([]);
  const [processingAll, setProcessingAll] = useState(false);
  const seededRef = useRef(false);
  const touchedRef = useRef(false);
  const abortRef = useRef(false);
  const nextIdRef = useRef(1);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const objectUrlsRef = useRef<Set<string>>(new Set());

  const paramsKey = paramsKeyOf(params);

  // 配置中心到位后回填一次面板（用户已手动改过则不打扰）。配置里 mode=off（默认未开降噪）时保留试听默认的频谱档，
  // 否则一打开试听页按钮全禁用；用户仍可点「载入当前会话设置」或「应用到会话设置」显式读写 off。
  useEffect(() => {
    if (seededRef.current || descriptor === undefined || touchedRef.current) return;
    seededRef.current = true;
    setParams((prev) => {
      const loaded = labParamsFromDescriptor(descriptor, prev);
      return loaded.mode === 'off' ? { ...loaded, mode: 'spectral' } : loaded;
    });
  }, [descriptor]);

  // 离开页面统一回收 object URL
  useEffect(() => {
    const urls = objectUrlsRef.current;
    return () => {
      urls.forEach((url) => URL.revokeObjectURL(url));
      urls.clear();
    };
  }, []);

  const updateParam = useCallback(<K extends keyof LabParams>(key: K, value: LabParams[K]): void => {
    touchedRef.current = true;
    setParams((prev) => ({ ...prev, [key]: value }));
  }, []);

  const loadSessionParams = useCallback((): void => {
    setParams((prev) => labParamsFromDescriptor(descriptor, prev));
  }, [descriptor]);

  const fileLocked =
    descriptor?.fileOverrides === true ||
    (descriptor?.fields ?? []).some((field) => isLabParamKey(field.key) && field.source === 'file');

  const applyToSession = useCallback((): void => {
    if (fileLocked) return;
    applyMutation.mutate({ ...params }, {
      onSuccess: () => void message.success(m.denoise.lab.applied),
      onError: (error) => void message.error(m.denoise.lab.applyFailed(reasonOf(error))),
    });
  }, [applyMutation, fileLocked, m.denoise.lab.applied, m.denoise.lab.applyFailed, params]);

  const decodeFile = useCallback(async (id: number, file: File): Promise<void> => {
    try {
      const decoded = await decodeAudioToWav(file);
      const url = URL.createObjectURL(new Blob([decoded.wav], { type: 'audio/wav' }));
      objectUrlsRef.current.add(url);
      setFiles((prev) => prev.map((item) => (item.id === id ? { ...item, status: 'ready', wavBase64: decoded.wavBase64, durationSec: decoded.durationSec, originalUrl: url } : item)));
    } catch (error) {
      const code: DenoiseLabErrorCode = error instanceof DenoiseLabError ? error.code : 'unsupported';
      setFiles((prev) => prev.map((item) => (item.id === id ? { ...item, status: 'decodeFailed', decodeCode: code } : item)));
    }
  }, []);

  const onPickFiles = (list: FileList | null): void => {
    if (list === null || list.length === 0) return;
    const incoming = Array.from(list);
    const room = MAX_LAB_FILES - files.length;
    if (room <= 0) {
      message.warning(m.denoise.lab.maxFilesHint(MAX_LAB_FILES));
      return;
    }
    const accepted = incoming.slice(0, room);
    if (accepted.length < incoming.length) message.warning(m.denoise.lab.maxFilesHint(MAX_LAB_FILES));
    const added: LabFile[] = accepted.map((file) => ({ id: nextIdRef.current++, name: file.name, sizeBytes: file.size, status: 'decoding', processing: false }));
    setFiles((prev) => [...prev, ...added]);
    void Promise.all(accepted.map((file, index) => decodeFile(added[index]!.id, file)));
    if (fileInputRef.current !== null) fileInputRef.current.value = '';
  };

  const removeFile = (id: number): void => {
    for (const item of files) {
      if (item.id !== id) continue;
      for (const url of [item.originalUrl, item.resultUrl]) {
        if (url === undefined) continue;
        URL.revokeObjectURL(url);
        objectUrlsRef.current.delete(url);
      }
    }
    setFiles((prev) => prev.filter((item) => item.id !== id));
  };

  const runFiles = async (targets: readonly LabFile[]): Promise<void> => {
    const key = paramsKeyOf(params);
    for (const target of targets) {
      if (abortRef.current) break;
      setFiles((prev) => prev.map((item) => (item.id === target.id ? { ...item, processing: true, error: undefined } : item)));
      try {
        const result = await processDenoiseAudio({ audioBase64: target.wavBase64!, ...params });
        const url = wavBase64ToObjectUrl(result.wavBase64);
        objectUrlsRef.current.add(url);
        setFiles((prev) => prev.map((item) => (item.id === target.id ? { ...item, processing: false, result, resultUrl: url, resultKey: key } : item)));
      } catch (error) {
        const text = reasonOf(error);
        setFiles((prev) => prev.map((item) => (item.id === target.id ? { ...item, processing: false, error: text } : item)));
      }
    }
  };

  const readyFiles = useMemo(() => files.filter((item) => item.status === 'ready' && item.wavBase64 !== undefined && !item.processing), [files]);
  const allProcessed = readyFiles.length > 0 && readyFiles.every((item) => item.result !== undefined);
  const canProcess = params.mode !== 'off' && readyFiles.length > 0;

  const processAll = (): void => {
    if (processingAll || !canProcess) return;
    abortRef.current = false;
    setProcessingAll(true);
    void runFiles(readyFiles).finally(() => setProcessingAll(false));
  };

  const processOne = (id: number): void => {
    if (processingAll) return;
    const target = files.find((item) => item.id === id);
    if (target === undefined || target.wavBase64 === undefined || target.processing) return;
    void runFiles([target]);
  };

  const cancelProcessing = (): void => {
    abortRef.current = true;
  };

  const modelState = statusQuery.data?.model.state;
  const modelNote =
    statusQuery.data !== undefined
      ? m.denoise.lab.modelNote(modelState === 'installed' ? m.denoise.lab.modelInstalled : m.denoise.lab.modelMissing)
      : statusQuery.isError
        ? m.denoise.lab.statusFailed(reasonOf(statusQuery.error))
        : m.denoise.lab.statusLoading;
  const modelTone: ModelTone =
    statusQuery.data !== undefined ? (modelState === 'installed' ? 'ok' : 'warn') : statusQuery.isError ? 'fail' : 'muted';
  const effectiveModeLabel = statusQuery.data !== undefined ? m.denoise.modes[statusQuery.data.effectiveMode] : undefined;

  return (
    <PageFrame title={m.denoise.lab.title} description={m.denoise.lab.subtitle}>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16, alignItems: 'flex-start', maxWidth: 1280, width: '100%' }}>
        <DenoiseParamsPanel
          params={params}
          onParam={updateParam}
          onLoadSession={loadSessionParams}
          onApply={applyToSession}
          applying={applyMutation.isPending}
          canLoadSession={descriptor !== undefined}
          fileLocked={fileLocked}
          modelNote={modelNote}
          modelTone={modelTone}
          effectiveModeLabel={effectiveModeLabel}
        />
        <section style={{ flex: '2 1 360px', minWidth: 0, width: '100%', display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <Typography.Text strong style={{ fontSize: 13 }}>
              {m.denoise.lab.filesTitle}
            </Typography.Text>
            <div style={{ flex: 1 }} />
            {processingAll ? (
              <>
                <Spin size="small" />
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  {m.denoise.lab.processing}
                </Typography.Text>
                <Button icon={<StopOutlined />} onClick={cancelProcessing}>
                  {m.common.cancel}
                </Button>
              </>
            ) : (
              <Button type="primary" icon={<CaretRightOutlined />} disabled={!canProcess} onClick={processAll}>
                {allProcessed ? m.denoise.lab.reprocess : m.denoise.lab.processAll}
              </Button>
            )}
            <Button icon={<PlusOutlined />} onClick={() => fileInputRef.current?.click()}>
              {m.denoise.lab.addFiles}
            </Button>
            <input
              ref={fileInputRef}
              type="file"
              accept="audio/*"
              multiple
              hidden
              onChange={(event) => {
                onPickFiles(event.target.files);
                event.target.value = '';
              }}
            />
          </div>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {m.denoise.lab.addFilesHint} · {m.denoise.lab.maxFilesHint(MAX_LAB_FILES)}
          </Typography.Text>
          {files.length === 0 ? (
            <div
              style={{
                border: `1px dashed ${BORDER_SUBTLE}`,
                borderRadius: RADIUS_CARD,
                padding: '36px 20px',
                textAlign: 'center',
                color: TEXT_SECONDARY,
                fontSize: 13,
              }}
            >
              {m.denoise.lab.empty}
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {files.map((file) => (
                <DenoiseFileCard
                  key={file.id}
                  file={file}
                  stale={file.result !== undefined && file.resultKey !== paramsKey}
                  disabled={params.mode === 'off' || processingAll}
                  onRemove={() => removeFile(file.id)}
                  onProcess={() => processOne(file.id)}
                />
              ))}
            </div>
          )}
        </section>
      </div>
    </PageFrame>
  );
}
