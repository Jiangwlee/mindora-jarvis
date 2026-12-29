import type { CuaCursorMode, CuaOverlayEvent } from '@cpmo/protocol';

type Params = Record<string, unknown>;
type Point = [number, number];
type Frame = [number, number, number, number];
const point = (v: unknown): v is Point => Array.isArray(v) && v.length === 2 && v.every(Number.isFinite);
const frame = (v: unknown): v is Frame => Array.isArray(v) && v.length === 4 && v.every(Number.isFinite) && v[2] > 0 && v[3] > 0;
const mods = new Map(Object.entries({ cmd: '⌘', command: '⌘', '⌘': '⌘', shift: '⇧', '⇧': '⇧', ctrl: '⌃', control: '⌃', '⌃': '⌃', opt: '⌥', option: '⌥', alt: '⌥', '⌥': '⌥', fn: 'fn' }));
const special = new Map(Object.entries({ enter: '↵', return: '↵', tab: '⇥', space: 'Space', esc: 'Esc', escape: 'Esc', delete: '⌫', backspace: '⌫', forwarddelete: '⌦', up: '↑', down: '↓', left: '←', right: '→', home: 'Home', end: 'End', pageup: 'PgUp', pagedown: 'PgDn' }));

// Never echo text, selections, the clipboard, or a sequence of individually typed characters.
export function shortcutCaps(combo: unknown): string[] {
  if (typeof combo !== 'string' || combo.length > 48) return ['正在输入'];
  const parts = combo.toLowerCase().split('+').map(p => p.trim());
  const key = parts.pop() ?? '';
  const symbols = parts.map(p => mods.get(p));
  if (symbols.length > 5 || symbols.some(s => !s)) return ['正在输入'];
  const last = special.get(key) ?? (/^f(?:[1-9]|1[0-2])$/.test(key) ||
    (symbols.some(s => s === '⌘' || s === '⌃' || s === '⌥') && /^[a-z0-9,./=\-]$/.test(key)) ? key.toUpperCase() : undefined);
  return last ? [...symbols as string[], last] : ['正在输入'];
}

/** Project the existing native RPCs into visual cues. No extra polling, screenshots or executor awaits. */
export class LivePilotOverlay {
  private front?: Frame;
  private pointer?: Point;
  private lastRect?: Frame;
  private active = false;
  private timer?: ReturnType<typeof setTimeout>;
  private windows = new Map<string, Frame>();
  private markedAt = 0;
  private tiled = false;
  constructor(private readonly send: (event: CuaOverlayEvent) => void) {}

  begin(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.active = true;
    this.lastRect = undefined;
    this.tiled = false;
    this.send({ type: 'cua.overlay', kind: 'presence', style: 'nova', state: 'working', on: true, ts: Date.now() });
  }
  end(): void {
    if (!this.active) return;
    this.active = false;
    this.timer = setTimeout(() => this.clear(), 1050);
  }
  clear(): void {
    if (!this.active && !this.timer) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.active = false;
    this.front = this.pointer = this.lastRect = undefined;
    this.windows.clear();
    this.send({ type: 'cua.overlay', kind: 'presence', on: false, ts: Date.now() });
  }
  private mark(id: string, [x, y, w, h]: Frame, tone: 'window' | 'control', ttlMs: number): void {
    this.send({ type: 'cua.overlay', kind: 'ring', tone, x, y, w, h, id, ttlMs, ts: Date.now() });
  }
  private markWindows(frames: Frame[]): void {
    const ids = new Map<string, Frame>();
    const now = Date.now();
    frames.slice(0, 8).forEach((rect, i) => {
      const id = `nova-window-${i}`;
      ids.set(id, rect);
      const prior = this.windows.get(id);
      if (prior && prior.every((v, j) => v === rect[j]) && now - this.markedAt < 2400) return;
      this.mark(id, rect, 'window', 5500);
    });
    if (now - this.markedAt >= 2400) this.markedAt = now;
    for (const id of this.windows.keys()) if (!ids.has(id)) this.send({ type: 'cua.overlay', kind: 'erase', id, ts: now });
    this.windows = ids;
  }
  observe(method: string, result: Params): void {
    if (!this.active || !result) return;
    if (point(result.pointer)) this.pointer = result.pointer;
    if (method === 'see.frontmost' || method === 'act.open') {
      const rect = (result.window as Params | undefined)?.frame;
      if (frame(rect)) {
        this.front = rect;
        if (this.tiled && [...this.windows.values()].some(f => f.every((v, j) => Math.abs(v - rect[j]!) < 2))) return;
        this.tiled = false;
        this.markWindows([rect]);
      } else if (method === 'see.frontmost' && !result.window) {
        this.front = undefined;
        this.markWindows([]);
      }
    } else if (method === 'act.window_tile' && Array.isArray(result.windows)) {
      this.tiled = true;
      this.markWindows(result.windows.map(w => w?.frame).filter(frame));
    } else if (method.startsWith('act.window_') && frame(result.frame)) {
      this.front = result.frame;
      this.markWindows([result.frame]);
    }
  }
  target(rect: unknown): void {
    if (this.active && frame(rect)) this.lastRect = rect;
  }
  private cursor(mode: CuaCursorMode, [x, y]: Point, extra: { dx?: number; dy?: number; x2?: number; y2?: number } = {}): void {
    this.send({ type: 'cua.overlay', kind: 'cursor', mode, x, y, ts: Date.now(), ...extra });
  }
  keycap(keys: string[], at?: unknown): void {
    if (!this.active) return;
    const f = this.front;
    const [x, y] = point(at) ? at : f ? [f[0] + f[2] / 2, f[1] + f[3] - 42] : this.pointer ?? [150, 110];
    this.send({ type: 'cua.overlay', kind: 'keycap', x, y, keys, ts: Date.now() });
  }
  action(method: string, p: Params): void {
    if (!this.active || !method.startsWith('act.')) return;
    const rect = this.lastRect;
    this.lastRect = undefined;
    if (method === 'act.open') {
      this.front = undefined;
      this.markWindows([]);
    }
    const dest = (p.target as Params | undefined)?.point;
    const origin: Point | undefined = point(dest) ? dest : rect ? [rect[0] + rect[2] / 2, rect[1] + rect[3] / 2] : this.pointer;
    if (rect) this.mark('nova-control', rect, 'control', 720);
    if (method === 'act.key') this.keycap(shortcutCaps(p.combo));
    if (method === 'act.type' || method === 'act.set_value') this.keycap(['正在输入']);
    if (method === 'act.drag') {
      const from = (p.from as Params | undefined)?.point;
      const to = (p.to as Params | undefined)?.point;
      if (point(from) && point(to)) this.cursor('drag', from, { x2: to[0], y2: to[1] });
    }
    if (!origin) return;
    if (method === 'act.click' || (method === 'act.press' && rect)) {
      this.cursor(p.button === 'right' ? 'right' : Number(p.count) > 1 ? 'double' : 'click', origin);
    } else if (method === 'act.move') this.cursor('move', origin);
    else if (method === 'act.scroll') this.cursor('scroll', origin, { dx: -Number(p.dx || 0), dy: -Number(p.dy || 0) });
    else if (method === 'act.set_value' && rect) this.cursor('type', origin);
  }
}
