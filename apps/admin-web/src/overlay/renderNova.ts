import { clamp, clamp01, easeOutCubic, type OverlayLayout } from './base';
import { FONT_STACK, roundRectPath } from './canvasText';
import { KEYCAP_MS, ringOpacity, ringRectAt, type OverlayState, type RingState } from './overlayState';

// Four bright corner arcs sit inside the window. The outside stays transparent,
// including the title bar, and the dark under-stroke keeps contrast on white.
export function drawFocus(ctx: CanvasRenderingContext2D, ring: RingState, now: number, layout: OverlayLayout): void {
  const rect = ringRectAt(ring, now);
  const control = ring.tone === 'control';
  const pad = control ? -3 : 2;
  const x = rect.x + pad, y = rect.y + pad, w = rect.w - 2 * pad, h = rect.h - 2 * pad;
  if (x > layout.width + 16 || y > layout.height + 16 || x + w < -16 || y + h < -16 || w <= 0 || h <= 0) return;
  const radius = Math.min(control ? 11 : 16, w / 4, h / 4);
  const arm = Math.min(control ? 14 : 43, w * .37, h * .37);
  const phase = layout.reduceMotion ? .4 : (now - ring.createdAt) / 1150;
  const glow = .76 + .2 * Math.sin(phase * Math.PI);
  const gradient = ctx.createLinearGradient(x, y, x + w, y + h);
  gradient.addColorStop(0, '#61f4ff'); gradient.addColorStop(.35, '#6485ff');
  gradient.addColorStop(.7, '#9257ff'); gradient.addColorStop(1, '#ffa7ce');
  ctx.save();
  const alpha = ringOpacity(ring, now);
  ctx.globalAlpha = alpha;
  roundRectPath(ctx, x, y, w, h, radius);
  if (control) { ctx.fillStyle = '#8174ff23'; ctx.fill(); }
  ctx.lineWidth = control ? 3.5 : 3; ctx.strokeStyle = '#24204b77'; ctx.stroke();
  ctx.shadowColor = '#7458ffcf'; ctx.shadowBlur = control ? 9 : 13;
  ctx.lineWidth = control ? 2.3 : 1.8; ctx.strokeStyle = gradient; ctx.stroke();
  ctx.shadowBlur = 0;
  if (!control) {
    ctx.save();
    ctx.setLineDash([1, 6]); ctx.lineDashOffset = layout.reduceMotion ? 0 : -phase * 21;
    ctx.globalAlpha = alpha * glow; ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 1.2; ctx.stroke();
    ctx.restore();
  }
  for (const sx of [1, -1]) for (const sy of [1, -1]) {
    ctx.save(); ctx.translate(sx > 0 ? x : x + w, sy > 0 ? y : y + h); ctx.scale(sx, sy);
    ctx.beginPath(); ctx.moveTo(0, arm); ctx.arcTo(0, 0, arm, 0, Math.min(arm, radius)); ctx.lineTo(arm, 0);
    ctx.strokeStyle = sx === sy ? '#6262ff' : '#9364ff'; ctx.lineWidth = control ? 4 : 5;
    ctx.shadowColor = ctx.strokeStyle; ctx.shadowBlur = 8; ctx.stroke();
    ctx.shadowBlur = 0; ctx.lineWidth = control ? 1.6 : 2; ctx.strokeStyle = sx === sy ? '#bdffff' : '#ffe4ff'; ctx.stroke();
    ctx.restore();
  }
  ctx.restore();
}

export function drawKeycaps(ctx: CanvasRenderingContext2D, caps: NonNullable<OverlayState['keycap']>, now: number, layout: OverlayLayout): void {
  if (caps.x < 0 || caps.y < 0 || caps.x >= layout.width || caps.y >= layout.height) return;
  const elapsed = now - caps.since;
  const intro = layout.reduceMotion ? 1 : easeOutCubic(clamp01(elapsed / 105));
  ctx.save();
  ctx.globalAlpha = intro * clamp01((KEYCAP_MS - elapsed) / 250);
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  const font = (key: string) => `600 ${key.length > 1 ? 14 : 19}px ${FONT_STACK}`;
  const widths = caps.keys.map(k => { ctx.font = font(k); return Math.max(33, Math.ceil(ctx.measureText(k).width) + 18); });
  const width = widths.reduce((sum, n) => sum + n + 5, 11);
  const scale = Math.min(1, Math.max(1, layout.width - 20) / width);
  const x = clamp(caps.x - width * scale / 2, 10, layout.width - width * scale - 10);
  const y = clamp(caps.y - 25, 12, layout.height - 62);
  ctx.translate(x, y + 7 * (1 - intro)); ctx.scale(scale, scale);
  roundRectPath(ctx, 0, 0, width, 49, 15);
  ctx.shadowColor = '#17133d66'; ctx.shadowBlur = 14; ctx.shadowOffsetY = 4;
  ctx.fillStyle = '#18162eee'; ctx.fill(); ctx.shadowBlur = ctx.shadowOffsetY = 0;
  ctx.lineWidth = 1.2; ctx.strokeStyle = '#b1a6ffcc'; ctx.stroke();
  let offset = 8;
  caps.keys.forEach((key, i) => {
    const w = widths[i]!;
    const last = i === caps.keys.length - 1;
    roundRectPath(ctx, offset, 9, w, 33, 8); ctx.fillStyle = last ? '#5844c5' : '#35344e'; ctx.fill();
    const top = 6 + (1 - intro) * 3;
    roundRectPath(ctx, offset, top, w, 33, 8);
    const paint = ctx.createLinearGradient(0, top, 0, top + 33);
    paint.addColorStop(0, last ? '#948aff' : '#514e71'); paint.addColorStop(1, last ? '#6557ec' : '#323049');
    ctx.fillStyle = paint; ctx.fill(); ctx.strokeStyle = '#ffffff45'; ctx.lineWidth = 1; ctx.stroke();
    ctx.fillStyle = '#fff'; ctx.font = font(key); ctx.fillText(key, offset + w / 2, top + 17);
    offset += w + 5;
  });
  ctx.restore();
}

/** The pointer tip is the exact action coordinate. */
export function drawNovaPointer(ctx: CanvasRenderingContext2D, x: number, y: number, tilt: number, scale: number, fade: number): void {
  ctx.save(); ctx.translate(x, y); ctx.rotate(tilt - .09); ctx.scale(scale, scale);
  ctx.globalAlpha = fade;
  const paint = ctx.createLinearGradient(0, 0, 18, 31);
  paint.addColorStop(0, '#a5ffff'); paint.addColorStop(.42, '#796bff'); paint.addColorStop(1, '#5336cd');
  ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(25, 15); ctx.quadraticCurveTo(28, 17, 24, 18);
  ctx.lineTo(16, 19); ctx.lineTo(21, 29); ctx.quadraticCurveTo(22, 31, 18, 32); ctx.lineTo(16, 33);
  ctx.lineTo(10, 22); ctx.lineTo(5, 28); ctx.quadraticCurveTo(3, 30, 3, 26); ctx.closePath();
  ctx.shadowColor = '#352086a8'; ctx.shadowBlur = 6; ctx.shadowOffsetY = 2;
  ctx.strokeStyle = '#fff'; ctx.lineWidth = 3.5; ctx.stroke(); ctx.shadowBlur = ctx.shadowOffsetY = 0;
  ctx.fillStyle = paint; ctx.fill();
  ctx.beginPath(); ctx.moveTo(2, 3); ctx.lineTo(11, 18); ctx.lineTo(23, 16); ctx.closePath();
  ctx.fillStyle = '#e0f5ff77'; ctx.fill();
  ctx.restore();
}
