/**
 * 语音栏「音频注入」按钮 + 音频合集面板（手动注入 UI）：
 * - 按钮随时可点（模型没就绪也能管理合集——添加 / 试听 / 移除不受会话影响），只有「注入会话」按
 *   modelReady（voiceControlsReady）且会话已连接解锁；
 * - 面板 = 本机音频合集（IndexedDB 持久化，重启仍在；store/audioCollection）：多选添加（也可整块拖进来）、
 *   逐条试听（PCM16 → WAV blob + Audio 元素，卸载 / 切换即停并回收 URL）、注入、移除、清空；
 * - 注入把条目整段 base64 一次发出（audio.inject），服务端在会话音频时钟上逐块替换上行麦克风、播完自动恢复；
 *   进度 / 停止 / 排队数 / 完成通知全部来自 audio.inject.state 回执（store/audioCollection.applyInjectState 投影，
 *   不在本地假装）。注入前另有协议字节上限（16 MB ≈ 8.7 分钟）的就地拦截；
 * - 纯展示拆成 AudioInjectPanelView（数据全走 props，静态渲染可测）；AudioInjectPanel 接 store / 会话动作。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { CaretRightOutlined, ClearOutlined, DeleteOutlined, PlayCircleOutlined, PlaySquareOutlined, StopOutlined, UploadOutlined } from '@ant-design/icons';
import { Alert, Badge, Button, Drawer, Empty, Popconfirm, Progress, Tooltip, Typography, message } from 'antd';
import { useInteractionSessionStore } from '../../store/interactionSession';
import { useAudioCollectionStore, type AudioCollectionItem, type AudioInjectView } from '../../store/audioCollection';
import { useMessages, type Messages } from '../../i18n/messages';
import {
  INJECT_MAX_BYTES,
  INJECT_MAX_DURATION_MS,
  INJECT_SAMPLE_RATE,
  formatDurationMs,
  pcm16ToBase64,
} from '../../utils/audioCollection';
import { pcm16ToWav } from '../../utils/voiceAudio';
import { ACCENT, BORDER_SUBTLE, FONT_UTILITY } from '../../theme/tokens';

type InjectWords = Messages['denoise']['inject'];

export interface AudioInjectPanelViewProps {
  words: InjectWords;
  items: readonly AudioCollectionItem[];
  adding: boolean;
  addingName?: string;
  errors: readonly string[];
  inject: AudioInjectView;
  /** 语音模型就绪（voiceControlsReady）：只闸「注入」动作。 */
  modelReady: boolean;
  /** 会话已连接：注入 / 停止注入的硬闸。 */
  sessionActive: boolean;
  onAddFiles(files: FileList | File[]): void;
  onRemove(id: string): void;
  onClear(): void;
  onInject(item: AudioCollectionItem): void;
  onStopInject(): void;
  onDismissErrors(): void;
  /** 面板内试听开关（PCM16 → WAV blob；父层持有 Audio 元素时也可注入实现）。 */
  previewingId: string | null;
  onPreview(item: AudioCollectionItem): void;
  onStopPreview(): void;
  /** Popconfirm 的取消按钮文案（common.cancel）。 */
  cancelText: string;
}

export function AudioInjectPanelView(props: AudioInjectPanelViewProps) {
  const { words, items, inject } = props;
  const inputRef = useRef<HTMLInputElement | null>(null);
  const injectEnabled = props.modelReady && props.sessionActive;
  const activeItem = (inject.status === 'playing' || inject.status === 'queued') && inject.activeId !== undefined ? items.find((item) => item.id === inject.activeId) : undefined;
  const noticeType = inject.status === 'error' ? 'error' : inject.status === 'finished' ? 'success' : 'info';
  const pickFiles = (files: FileList | null): void => {
    if (files !== null && files.length > 0) props.onAddFiles(files);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12, fontSize: 12.5 }}>
      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
        {words.description}
      </Typography.Text>

      <div
        onDragOver={(event) => event.preventDefault()}
        onDrop={(event) => {
          event.preventDefault();
          pickFiles(event.dataTransfer.files);
        }}
        style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 10px', border: `1px dashed ${BORDER_SUBTLE}`, borderRadius: 8 }}
      >
        <Button type="primary" icon={<UploadOutlined />} loading={props.adding} onClick={() => inputRef.current?.click()}>
          {words.addFiles}
        </Button>
        <Typography.Text type="secondary" style={{ fontSize: 11 }}>
          {words.addFilesHint}
        </Typography.Text>
        <input
          ref={inputRef}
          type="file"
          accept="audio/*"
          multiple
          hidden
          aria-hidden="true"
          tabIndex={-1}
          onChange={(event) => {
            pickFiles(event.target.files);
            event.target.value = '';
          }}
        />
      </div>

      {props.adding && (
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {words.loading}
          {props.addingName !== undefined && props.addingName !== '' ? ` · ${props.addingName}` : ''}
        </Typography.Text>
      )}

      {props.errors.length > 0 && (
        <Alert
          type="warning"
          showIcon
          closable
          onClose={props.onDismissErrors}
          message={props.errors[0]}
          style={{ padding: '6px 10px', fontSize: 12 }}
          description={
            props.errors.length > 1 ? (
              <ul style={{ margin: 0, paddingLeft: 16, fontSize: 12 }}>
                {props.errors.slice(1).map((text, index) => (
                  <li key={index}>{text}</li>
                ))}
              </ul>
            ) : undefined
          }
        />
      )}

      {inject.notice !== undefined && inject.status !== 'playing' && inject.status !== 'queued' && (
        <Alert type={noticeType} showIcon message={inject.notice} style={{ padding: '6px 10px', fontSize: 12 }} />
      )}

      {inject.status === 'queued' && (inject.queued ?? 0) > 0 && (
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {words.queued(inject.queued ?? 0)}
        </Typography.Text>
      )}

      {!injectEnabled && items.length > 0 && (
        <Typography.Text type="secondary" style={{ fontSize: 11.5 }}>
          {props.sessionActive ? words.notReady : words.noSession}
        </Typography.Text>
      )}

      {items.length === 0 ? (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={words.empty} style={{ margin: '8px 0' }} />
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column' }}>
          {items.map((item) => {
            const playing = activeItem?.id === item.id && inject.status === 'playing';
            const percent = playing && inject.durationMs !== undefined && inject.durationMs > 0 ? Math.min(100, Math.round(((inject.progressMs ?? 0) / inject.durationMs) * 100)) : undefined;
            return (
              <div key={item.id} style={{ padding: '8px 0', borderTop: `1px solid ${BORDER_SUBTLE}`, display: 'flex', flexDirection: 'column', gap: playing ? 6 : 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <div style={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'baseline', gap: 8 }}>
                    <Typography.Text strong ellipsis style={{ fontSize: 12.5, minWidth: 0 }}>
                      {item.name}
                    </Typography.Text>
                    <Typography.Text type="secondary" style={{ fontSize: 11, flex: 'none', fontFamily: FONT_UTILITY }}>
                      {formatDurationMs(item.durationMs)}
                    </Typography.Text>
                  </div>
                  {playing && (inject.queued ?? 0) > 0 && (
                    <Typography.Text type="secondary" style={{ fontSize: 11, flex: 'none' }}>
                      {words.queued(inject.queued ?? 0)}
                    </Typography.Text>
                  )}
                  <Tooltip title={props.previewingId === item.id ? words.stopPreview : words.preview}>
                    <Button
                      size="small"
                      type="text"
                      aria-label={props.previewingId === item.id ? words.stopPreview : words.preview}
                      icon={props.previewingId === item.id ? <StopOutlined /> : <PlayCircleOutlined />}
                      onClick={() => (props.previewingId === item.id ? props.onStopPreview() : props.onPreview(item))}
                    />
                  </Tooltip>
                  <Tooltip title={injectEnabled ? words.inject : props.sessionActive ? words.notReady : words.noSession}>
                    <span>
                      <Button size="small" type={playing ? 'primary' : 'default'} icon={<CaretRightOutlined />} disabled={!injectEnabled} onClick={() => props.onInject(item)}>
                        {words.inject}
                      </Button>
                    </span>
                  </Tooltip>
                  <Tooltip title={words.remove}>
                    <Button size="small" type="text" danger aria-label={words.remove} icon={<DeleteOutlined />} disabled={props.adding} onClick={() => props.onRemove(item.id)} />
                  </Tooltip>
                </div>
                {playing && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    {percent !== undefined && <Progress percent={percent} size="small" showInfo={false} strokeColor={ACCENT} />}
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <Typography.Text type="secondary" style={{ fontSize: 11, flex: 1, minWidth: 0 }} ellipsis>
                        {words.playing(inject.activeName ?? item.name, formatDurationMs(inject.progressMs ?? 0), formatDurationMs(inject.durationMs ?? item.durationMs))}
                      </Typography.Text>
                      <Button size="small" danger icon={<StopOutlined />} disabled={!props.sessionActive} onClick={props.onStopInject}>
                        {words.stopInject}
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      <div style={{ borderTop: `1px solid ${BORDER_SUBTLE}`, paddingTop: 10, display: 'flex', alignItems: 'center', gap: 10 }}>
        <Typography.Text type="secondary" style={{ fontSize: 11, flex: 1, minWidth: 0 }}>
          {words.persisted}
        </Typography.Text>
        <Popconfirm title={words.clear} okText={words.clear} cancelText={props.cancelText} onConfirm={props.onClear} disabled={items.length === 0}>
          <Button size="small" danger icon={<ClearOutlined />} disabled={items.length === 0}>
            {words.clear}
          </Button>
        </Popconfirm>
      </div>
    </div>
  );
}

/** 面板（接 store 与会话动作）：试听音频的生命周期挂在这里（面板卸载 / 换条目即停并回收 blob URL）。 */
function AudioInjectPanel({ modelReady, sessionActive, cancelText }: { modelReady: boolean; sessionActive: boolean; cancelText: string }) {
  const words = useMessages().denoise.inject;
  const items = useAudioCollectionStore((state) => state.items);
  const adding = useAudioCollectionStore((state) => state.adding);
  const addingName = useAudioCollectionStore((state) => state.addingName);
  const errors = useAudioCollectionStore((state) => state.errors);
  const inject = useAudioCollectionStore((state) => state.inject);
  const addFiles = useAudioCollectionStore((state) => state.addFiles);
  const removeItem = useAudioCollectionStore((state) => state.removeItem);
  const clear = useAudioCollectionStore((state) => state.clear);
  const dismissErrors = useAudioCollectionStore((state) => state.dismissErrors);

  const [previewingId, setPreviewingId] = useState<string | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const urlRef = useRef<string | null>(null);
  const stopPreview = useCallback((): void => {
    audioRef.current?.pause();
    audioRef.current = null;
    if (urlRef.current !== null) {
      URL.revokeObjectURL(urlRef.current);
      urlRef.current = null;
    }
    setPreviewingId(null);
  }, []);
  const playPreview = useCallback(
    (item: AudioCollectionItem): void => {
      stopPreview();
      try {
        // PCM16 → 标准 WAV blob 再交给 <audio>：浏览器统一解码播放，不经 AudioContext（自动播放策略友好）
        const url = URL.createObjectURL(new Blob([pcm16ToWav([item.pcm16], INJECT_SAMPLE_RATE)], { type: 'audio/wav' }));
        const audio = new Audio(url);
        urlRef.current = url;
        audioRef.current = audio;
        audio.onended = () => stopPreview();
        void audio.play().catch(() => stopPreview());
        setPreviewingId(item.id);
      } catch {
        stopPreview();
      }
    },
    [stopPreview],
  );
  // 面板卸载（Drawer 关掉即销毁）：停播并回收 blob URL
  useEffect(() => stopPreview, [stopPreview]);

  const onInject = (item: AudioCollectionItem): void => {
    const session = useInteractionSessionStore.getState();
    if (session.status !== 'connected') {
      void message.error(words.noSession);
      return;
    }
    if (!modelReady) {
      void message.error(words.notReady);
      return;
    }
    if (item.pcm16.byteLength > INJECT_MAX_BYTES) {
      // 单文件 30 分钟是合集口径；注入另有协议字节上限（16 MB ≈ 8.7 分钟），就地拦下并说明
      void message.error(words.error(words.limit(Number((INJECT_MAX_DURATION_MS / 60_000).toFixed(1)))));
      return;
    }
    // 注入回执的 id 用合集条目 id：面板按 inject.activeId 找条目展示实时进度 / 排队数
    const sent = session.injectAudio({ id: item.id, name: item.name, pcm16: pcm16ToBase64(item.pcm16), sampleRate: INJECT_SAMPLE_RATE });
    if (!sent) void message.error(words.noSession);
  };
  const onStopInject = (): void => {
    if (!useInteractionSessionStore.getState().stopAudioInject()) void message.error(words.noSession);
  };

  return (
    <AudioInjectPanelView
      words={words}
      items={items}
      adding={adding}
      addingName={addingName}
      errors={errors}
      inject={inject}
      modelReady={modelReady}
      sessionActive={sessionActive}
      onAddFiles={(files) => void addFiles(files)}
      onRemove={removeItem}
      onClear={clear}
      onInject={onInject}
      onStopInject={onStopInject}
      onDismissErrors={dismissErrors}
      previewingId={previewingId}
      onPreview={playPreview}
      onStopPreview={stopPreview}
      cancelText={cancelText}
    />
  );
}

export interface AudioInjectButtonProps {
  /** 语音模型就绪（voiceControlsReady）：只闸「注入」动作，按钮本身随时可点（管理合集不受会话影响）。 */
  modelReady: boolean;
  /** 会话已连接（status === 'connected' 且未暂停）。 */
  sessionActive: boolean;
  /** voicebar = 语音栏（与旁边按钮同款）；start = 开始页（圆形大按钮，和音频设备按钮并列）。 */
  variant?: 'voicebar' | 'start';
}

/** 音频合集 Drawer（受控；语音栏「⋯」更多菜单与开始页圆钮共用）。 */
export function AudioInjectDrawer({
  open,
  onClose,
  modelReady,
  sessionActive,
}: {
  open: boolean;
  onClose(): void;
  modelReady: boolean;
  sessionActive: boolean;
}) {
  const words = useMessages().denoise.inject;
  const common = useMessages().common;
  const hydrate = useAudioCollectionStore((state) => state.hydrate);
  useEffect(() => {
    if (open) void hydrate();
  }, [open, hydrate]);
  return (
    <Drawer
      title={words.title}
      placement="right"
      width={430}
      open={open}
      onClose={onClose}
      destroyOnHidden
      styles={{ body: { paddingTop: 4 } }}
    >
      <AudioInjectPanel modelReady={modelReady} sessionActive={sessionActive} cancelText={common.cancel} />
    </Drawer>
  );
}

/** 开始页圆钮（打开合集面板）；挂载即预加载合集（IndexedDB），打开面板零等待。 */
export function AudioInjectButton({ modelReady, sessionActive, variant = 'voicebar' }: AudioInjectButtonProps) {
  const words = useMessages().denoise.inject;
  const [open, setOpen] = useState(false);
  const itemCount = useAudioCollectionStore((state) => state.items.length);
  const hydrate = useAudioCollectionStore((state) => state.hydrate);
  useEffect(() => {
    void hydrate();
  }, [hydrate]);

  return (
    <>
      <Tooltip title={words.tooltip}>
        <Badge count={itemCount} size="small" color={ACCENT} offset={[-4, 4]}>
          <Button
            aria-label={words.button}
            aria-haspopup="dialog"
            aria-expanded={open}
            icon={<PlaySquareOutlined />}
            shape={variant === 'start' ? 'circle' : undefined}
            size={variant === 'start' ? 'large' : undefined}
            onClick={() => setOpen(true)}
          />
        </Badge>
      </Tooltip>
      <AudioInjectDrawer open={open} onClose={() => setOpen(false)} modelReady={modelReady} sessionActive={sessionActive} />
    </>
  );
}
