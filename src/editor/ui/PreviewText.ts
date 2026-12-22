// ── PreviewText ───────────────────────────────────────────────────────────────
// Titles and stickers in the preview: click to select, drag to move, double click to type.

import type { Project } from '../types.ts';
import { evaluateTextProp, textClipActiveAt, type TextClip } from '../TextClip.ts';
import type { TextEditOverlay } from '../TextEditOverlay.ts';

interface Host {
  project(): Project;
  time(): number;
  selected(): TextClip | null;
  /** Not playing, and nothing else lies over the picture. */
  resting(): boolean;
  select(id: string): void;
  commit(): void;
  live(): void;
  /** Typing started, or ended without an id. */
  typing(id?: string): void;
  /** Typing ended. */
  edited(): void;
}

export function initPreviewText(canvas: HTMLCanvasElement, overlay: TextEditOverlay, host: Host): { update(): void } {
  const measure = new OffscreenCanvas(1, 1).getContext('2d')!;

  /** The middle of the words and half their size, in pixels of the picture. */
  const boxOf = (clip: TextClip, least: number) => {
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
    return {
      x: value('x') + shift * value('scaleX'), y: value('y'),
      halfW: Math.max(least, halfW * Math.abs(value('scaleX'))), halfH: Math.max(least, halfH * Math.abs(value('scaleY'))),
    };
  };
  const contains = (clip: TextClip, x: number, y: number): boolean => {
    const box = boxOf(clip, 30);
    return Math.abs(x - box.x) <= box.halfW && Math.abs(y - box.y) <= box.halfH;
  };

  // ── The frame around the selected one ───────────────────────────────────────
  const frame = document.createElement('div');
  frame.className = 'v-tsel';
  frame.hidden = true;
  canvas.after(frame);
  const update = () => {
    const clip = host.selected();
    frame.hidden = !clip || overlay.isEditing || !host.resting() || !textClipActiveAt(clip, host.time());
    if (frame.hidden || !clip) return;
    const { x, y, halfW, halfH } = boxOf(clip, 0), part = (v: number, of: number) => `${v / of * 100}%`;
    Object.assign(frame.style, {
      left: part(x, canvas.width), top: part(y, canvas.height), width: part(halfW * 2, canvas.width), height: part(halfH * 2, canvas.height),
      rotate: `${evaluateTextProp(clip, 'rotation', host.time() - clip.timelineStart) ?? clip.rotation}deg`,
    });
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
      host.typing();
      host.commit();
      clip.content = content;
      host.commit();
      host.edited();
    }).then(() => { if (overlay.isEditing) host.typing(clip.id); update(); });
  });
  return { update };
}
