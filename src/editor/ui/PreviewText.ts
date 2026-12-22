// ── PreviewText ───────────────────────────────────────────────────────────────
// Titles and stickers in the preview: click to select, drag to move, double click to type.

import type { Project } from '../types.ts';
import { evaluateTextProp, textClipActiveAt, type TextClip } from '../TextClip.ts';
import type { TextEditOverlay } from '../TextEditOverlay.ts';

interface Host {
  project(): Project;
  time(): number;
  selected(): TextClip | null;
  select(id: string): void;
  commit(): void;
  live(): void;
  /** Typing ended. */
  edited(): void;
}

export function initPreviewText(canvas: HTMLCanvasElement, overlay: TextEditOverlay, host: Host): void {
  const measure = new OffscreenCanvas(1, 1).getContext('2d')!;

  const contains = (clip: TextClip, x: number, y: number): boolean => {
    const t = host.time() - clip.timelineStart;
    const value = (name: 'x' | 'y' | 'scaleX' | 'scaleY') => evaluateTextProp(clip, name, t) ?? clip[name];
    const { style } = clip;
    let halfW = style.fontSize / 2, halfH = halfW, shift = 0;
    if (!clip.shape) {
      measure.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize}px "${style.fontFamily}"`;
      const lines = clip.content.split('\n');
      halfW = Math.max(...lines.map(l => measure.measureText(l).width)) / 2;
      halfH = style.fontSize * 0.65 * lines.length;
      shift = style.align === 'left' ? halfW : style.align === 'right' ? -halfW : 0;
    }
    halfW = Math.max(30, halfW * Math.abs(value('scaleX')));
    halfH = Math.max(30, halfH * Math.abs(value('scaleY')));
    return Math.abs(x - value('x') - shift * value('scaleX')) <= halfW && Math.abs(y - value('y')) <= halfH;
  };

  const point = (e: MouseEvent) => {
    const rect = canvas.getBoundingClientRect();
    return { x: (e.clientX - rect.left) / rect.width * canvas.width, y: (e.clientY - rect.top) / rect.height * canvas.height };
  };

  /** The selected one if it's there, otherwise the topmost. */
  const find = (e: MouseEvent): TextClip | null => {
    const { x, y } = point(e);
    const visible = host.project().tracks.filter(t => t.kind === 'text' && !t.muted)
      .flatMap(t => t.textClips ?? []).filter(c => textClipActiveAt(c, host.time()) && contains(c, x, y));
    const selected = host.selected();
    return visible.find(c => c === selected) ?? visible.at(-1) ?? null;
  };

  let drag: { clip: TextClip; x: number; y: number; moved: boolean } | null = null;

  canvas.addEventListener('pointerdown', e => {
    if (overlay.isEditing || e.button !== 0) return;
    const clip = find(e);
    if (!clip) return;
    if (clip !== host.selected()) host.select(clip.id);
    drag = { clip, ...point(e), moved: false };
    try { canvas.setPointerCapture(e.pointerId); } catch { /* not a real pointer */ }
    e.preventDefault();
  });

  canvas.addEventListener('pointermove', e => {
    if (!drag) { if (e.buttons === 0) canvas.style.cursor = !overlay.isEditing && find(e) ? 'move' : ''; return; }
    const { x, y } = point(e);
    const dx = x - drag.x, dy = y - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < 4 * canvas.width / canvas.clientWidth) return;
    if (!drag.moved) { drag.moved = true; host.commit(); }
    drag.x = x;
    drag.y = y;
    const { clip } = drag;
    clip.x += dx;
    clip.y += dy;
    // An animation moves along as a whole
    for (const track of clip.keyframeTracks) {
      const by = track.property === 'x' ? dx : track.property === 'y' ? dy : 0;
      if (by) for (const k of track.keyframes) k.value += by;
    }
    host.live();
  });

  const end = () => {
    if (drag?.moved) host.commit();
    drag = null;
  };
  canvas.addEventListener('pointerup', end);
  canvas.addEventListener('pointercancel', end);

  canvas.addEventListener('dblclick', e => {
    const clip = find(e);
    if (!clip || clip.shape) return;
    void overlay.startEdit(clip, content => {
      host.commit();
      clip.content = content;
      host.commit();
      host.edited();
    });
  });
}
