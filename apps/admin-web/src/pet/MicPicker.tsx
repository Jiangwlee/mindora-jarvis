import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AudioOutlined, CheckOutlined, CloseOutlined, DownOutlined, ReloadOutlined } from '@ant-design/icons';
import { audioDeviceOptions, FOLLOW_SYSTEM } from '../components/audio/deviceOptions';
import { useSystemAudioDevices } from '../hooks/useAudioDevices';
import { useMessages } from '../i18n/messages';
import { devicesAreLabelled } from '../store/audioDevices';
import { useInteractionSessionStore } from '../store/interactionSession';

/** Both pet renderers live in a click-through, non-activating window. Keep the
 * picker out of the clipped, zoomed bubbles and never acquire a mic on mount. */
export function MicPicker({ onSelect, disabled }: {
  onSelect: (id: string | undefined) => Promise<void>;
  disabled: boolean;
}) {
  const { audio, common, pet } = useMessages();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const anchor = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const devices = useInteractionSessionStore(s => s.micDevices);
  const chosen = useInteractionSessionStore(s => s.micDeviceId);
  const label = useInteractionSessionStore(s => s.micDeviceLabel);
  const active = useInteractionSessionStore(s => s.micActive);
  const fallback = useInteractionSessionStore(s => s.micFallbackLabel);
  const refresh = useInteractionSessionStore(s => s.refreshAudioDevices);
  const system = useSystemAudioDevices({ panelOpen: open });
  const defaultName = system?.supported ? system.defaultInput?.name : undefined;
  // WebKit 在首次采集前隐藏设备，不应把保留的选择误标为已断开。
  const choices = chosen && label && !devicesAreLabelled(devices) && !devices.some(d => d.deviceId === chosen)
    ? [...devices, { deviceId: chosen, label }] : devices;
  const options = audioDeviceOptions({ devices: choices, selected: chosen, selectedLabel: label || audio.input.label,
    systemDefaultName: defaultName, words: audio.input, notConnected: audio.current.notConnected });
  const title = `${audio.input.label} · ${active?.label || label || defaultName || audio.input.followSystem}`;

  useLayoutEffect(() => {
    const card = panel.current;
    const trigger = anchor.current;
    if (!open || !card || !trigger) return;
    const position = () => {
      const r = trigger.getBoundingClientRect();
      const above = r.top >= card.offsetHeight + 9 || r.top > window.innerHeight / 2;
      const y = above ? r.top - card.offsetHeight - 5 : r.bottom + 5;
      card.style.top = `${Math.max(4, Math.min(y, window.innerHeight - card.offsetHeight - 4))}px`;
      card.style.left = `${Math.max(4, Math.min(r.right - card.offsetWidth, window.innerWidth - card.offsetWidth - 4))}px`;
    };
    position();
    const resize = new ResizeObserver(position);
    resize.observe(card);
    resize.observe(trigger);
    window.addEventListener('resize', position);
    return () => { resize.disconnect(); window.removeEventListener('resize', position); };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const dismiss = (e: PointerEvent) => {
      if (!panel.current?.contains(e.target as Node) && !anchor.current?.contains(e.target as Node)) setOpen(false);
    };
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    window.addEventListener('pointerdown', dismiss, true);
    window.addEventListener('keydown', escape);
    return () => {
      window.removeEventListener('pointerdown', dismiss, true);
      window.removeEventListener('keydown', escape);
    };
  }, [open]);

  async function revealNames() {
    setBusy(true);
    setError('');
    try {
      // WKWebView may hide all IDs before the first user-granted capture.
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      try { await refresh(); } finally { stream.getTracks().forEach(track => track.stop()); }
    } catch (cause) {
      setError(audio.input.probeFailed(cause instanceof Error ? cause.message : String(cause)));
    } finally { setBusy(false); }
  }

  async function select(value: string) {
    setBusy(true);
    setError('');
    const id = value === FOLLOW_SYSTEM ? undefined : value;
    try {
      if (id !== chosen || fallback !== null) await onSelect(id);
      if (useInteractionSessionStore.getState().micDeviceId === id) setOpen(false);
    } catch (cause) {
      const name = options.find(item => item.value === value)?.label ?? audio.input.label;
      setError(audio.toast.switchFailed(name, cause instanceof Error ? cause.message : String(cause)));
    } finally { setBusy(false); }
  }

  return <>
    <button ref={anchor} className="chip pet-mic-picker" data-interactive title={title} aria-label={title}
      aria-haspopup="dialog" aria-expanded={open} onClick={() => {
        if (!open) { setError(''); void refresh(); }
        setOpen(!open);
      }}>
      <AudioOutlined /><DownOutlined />
    </button>
    {open && createPortal(
      <div ref={panel} role="dialog" aria-label={audio.input.label} className="pet-menu pet-mic-panel" data-interactive>
        <div className="pet-mic-heading">
          <strong>{audio.input.label}</strong>
          <button title={common.refresh} aria-label={common.refresh} onClick={() => void refresh()}><ReloadOutlined /></button>
          <button title={common.close} aria-label={common.close} onClick={() => setOpen(false)}><CloseOutlined /></button>
        </div>
        {active && <MicLevel />}
        {options.map(option => {
          const checked = option.value === (chosen ?? FOLLOW_SYSTEM);
          return <button key={option.value} className="pet-menu-item" aria-pressed={checked} title={option.label}
            disabled={busy || disabled || option.disabled} onClick={() => void select(option.value)}>
            <span className="pet-menu-check">{checked && <CheckOutlined />}</span>
            <span className="pet-mic-name">{option.label}</span>
          </button>;
        })}
        {!devicesAreLabelled(devices) && !active && <button className="pet-menu-item" disabled={busy || disabled}
          onClick={() => void revealNames()}>{pet.allowMic}</button>}
        {fallback !== null && <small>{audio.input.missing(fallback)}</small>}
        {error && <small role="alert">{error}</small>}
      </div>, document.body)}
  </>;
}

function MicLevel() {
  const { audio } = useMessages();
  const level = useInteractionSessionStore(s => s.micLevel);
  const muted = useInteractionSessionStore(s => s.muted);
  return <meter aria-label={audio.input.meterLabel} title={muted ? audio.input.levelMuted : audio.input.levelHint}
    min={0} max={1} value={muted ? 0 : level} />;
}
