import { afterEach, describe, expect, it, vi } from 'vitest';
import { cuaOverlayEventSchema, type CuaOverlayEvent } from '@cpmo/protocol';
import { LivePilotOverlay, shortcutCaps } from '../src/plugins/cua/livepilot-overlay';

function setup() {
  const events: CuaOverlayEvent[] = [];
  const view = new LivePilotOverlay(e => events.push(cuaOverlayEventSchema.parse(e)));
  view.begin();
  view.observe('see.frontmost', { window: { frame: [-900, -50, 600, 400], title: 'PRIVATE' }, selection: 'PRIVATE' });
  return { events, view };
}
afterEach(() => vi.useRealTimers());

describe('LivePilot desktop feedback', () => {
  it('shows shortcuts while withholding typed text and AX values', () => {
    const { events, view } = setup();
    view.action('act.key', { combo: 'cmd+shift+p' });
    expect(events.at(-1)).toMatchObject({ kind: 'keycap', keys: ['⌘', '⇧', 'P'], x: -600, y: 308 });
    for (const combo of ['7', 'a', 'shift+A', 'cmd+PRIVATE', 'PRIVATE']) expect(shortcutCaps(combo)).toEqual(['正在输入']);
    view.action('act.type', { text: 'PRIVATE' });
    view.action('act.set_value', { text: 'PRIVATE' });
    expect(events.at(-1)).toMatchObject({ kind: 'keycap', keys: ['正在输入'] });
    expect(JSON.stringify(events)).not.toContain('PRIVATE');
  });
  it('keeps drag endpoints, scroll direction, right and double click distinct', () => {
    const { view, events } = setup();
    view.action('act.drag', { from: {point: [-730, 10]}, to: {point: [12, 40]} });
    expect(events.at(-1)).toMatchObject({ mode: 'drag', x: -730, y: 10, x2: 12, y2: 40 });
    view.observe('sys.status', { pointer: [33, 55] });
    view.action('act.scroll', { dy: -500 });
    expect(events.at(-1)).toMatchObject({ mode: 'scroll', x: 33, y: 55, dy: 500 });
    view.action('act.click', { target: {point: [10, 11]}, count: 2 });
    expect(events.at(-1)).toMatchObject({ mode: 'double', x: 10, y: 11 });
    view.action('act.click', { target: {point: [12, 23]}, button: 'right' });
    expect(events.at(-1)).toMatchObject({ mode: 'right', x: 12, y: 23 });
  });
  it('keeps both tiled windows through readback and cancels delayed cleanup on the next job', () => {
    vi.useFakeTimers();
    const { view, events } = setup();
    const windows = [{ frame: [0, 0, 350, 600] }, { frame: [350, 0, 350, 600] }];
    view.observe('act.window_tile', { windows });
    view.observe('see.frontmost', { window: windows[0] });
    expect(events.at(-1)).toMatchObject({kind: 'ring', tone: 'window', x: 350});
    view.end(); vi.advanceTimersByTime(250); view.begin(); vi.advanceTimersByTime(1200);
    expect(events.at(-1)).toMatchObject({kind:'presence', on:true});
    view.end(); vi.advanceTimersByTime(1200);
    expect(events.at(-1)).toMatchObject({kind:'presence', on:false});
    view.observe('see.frontmost', { window: windows[0] });
    expect(events.at(-1)).toMatchObject({kind:'presence', on:false});
  });
});
