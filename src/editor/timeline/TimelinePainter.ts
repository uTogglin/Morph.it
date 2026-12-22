// ── TimelinePainter ───────────────────────────────────────────────────────────
// Draws the timeline on its canvas. Only what is in view is drawn, and pictures and
// waveforms are only asked for then.

import type { Clip, Project } from '../types.ts';
import { clipSourceTime } from '../types.ts';
import { isText, itemDuration, itemEnd, itemsOf, mainTrack, type Item } from '../TimelineEdits.ts';
import { clipEnd, transitionInto } from '../Transitions.ts';
import { findSticker } from '../Stickers.ts';
import type { Filmstrip } from '../Filmstrip.ts';
import type { WaveformCache } from '../WaveformCache.ts';
import {
  HEADER_WIDTH, RULER_HEIGHT, clipTop, rowTop, rulerStep, scrollbarX, scrollbarY, timecode, timeOf, xOf,
  type Row, type TimelineState,
} from './TimelineLayout.ts';

export const COLORS = {
  background: '#0e0f11', row: '#121420', mainRow: '#0e0f11', line: '#0c0e14',
  ruler: '#5c6678', tick: '#353c4a', text: '#ffffff',
  title: '#92309f', titleLine: '#c052c4', sticker: '#553c9e', stickerLine: '#8468cf',
  video: '#4d5db5', videoEmpty: '#222a45', audio: ['#01a696', '#048e81'], audioLine: '#0fa394', wave: '#6de5dc',
  selected: '#f0c63c', playhead: '#ff4d55', scrollbar: '#3a3f53',
};

export const BADGE = { width: 38, height: 17 };
const FONT = "'Open Sans', 'Segoe UI', system-ui, sans-serif";

/** What the pointer is doing, for drawing. */
export interface DragView {
  /** Clips at the place where they would be dropped. */
  floating: { item: Item; row: Row; start: number; top: number }[];
  insertAt?: { row: Row; time: number };
  /** Y of a new track that would be made. */
  newTrackY?: number;
}

export interface PaintInput {
  project: Project;
  state: TimelineState;
  rows: Row[];
  drag: DragView | null;
}

export class TimelinePainter {
  private ctx: CanvasRenderingContext2D;
  private hatch: CanvasPattern;

  private accent = '';

  constructor(
    private canvas: HTMLCanvasElement, private strips: Filmstrip, private waves: WaveformCache,
    private redraw: () => void,
  ) {
    this.ctx = canvas.getContext('2d')!;
    const tile = new OffscreenCanvas(5, 5), t = tile.getContext('2d')!;
    t.fillStyle = '#3a4050'; t.fillRect(0, 0, 5, 5);
    t.strokeStyle = '#10131a'; t.lineWidth = 2;
    for (const o of [-5, 0, 5]) { t.beginPath(); t.moveTo(o - 1, 6); t.lineTo(o + 6, -1); t.stroke(); }
    this.hatch = this.ctx.createPattern(tile, 'repeat')!;
  }

  paint({ project, state, rows, drag }: PaintInput): void {
    const { canvas, ctx } = this;
    const width = canvas.clientWidth, height = canvas.clientHeight;
    if (width === 0 || height === 0) return;
    const dpr = window.devicePixelRatio || 1;
    this.accent = getComputedStyle(canvas).color; // From the styles, as is the rest of the accent
    const w = Math.round(width * dpr), h = Math.round(height * dpr);
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = COLORS.background;
    ctx.fillRect(0, 0, width, height);

    // ── Tracks ────────────────────────────────────────────────────────────────
    ctx.save();
    ctx.beginPath();
    ctx.rect(HEADER_WIDTH, RULER_HEIGHT, width - HEADER_WIDTH, height - RULER_HEIGHT);
    ctx.clip();
    ctx.fillStyle = COLORS.row;
    ctx.fillRect(HEADER_WIDTH, RULER_HEIGHT, width, height);
    for (const row of rows) {
      const y = rowTop(state, row);
      if (y > height || y + row.height < RULER_HEIGHT) continue;
      if (row.main) { ctx.fillStyle = COLORS.mainRow; ctx.fillRect(HEADER_WIDTH, y, width, row.height); }
      ctx.fillStyle = COLORS.line;
      ctx.fillRect(HEADER_WIDTH, y + row.height - 1, width, 1);
    }
    this.connectors(project, state, rows, width);
    for (const row of rows) {
      const y = rowTop(state, row);
      if (y > height || y + row.height < RULER_HEIGHT) continue;
      this.items(state, row, width, drag);
    }
    if (drag) this.drag(state, drag, width);
    ctx.restore();

    this.ruler(project, state, width, height);
    this.scrollbars(project, state, rows, width, height);
  }

  // ── Clips ───────────────────────────────────────────────────────────────────

  private items(state: TimelineState, row: Row, width: number, drag: DragView | null): void {
    const { ctx } = this;
    ctx.globalAlpha = row.track.muted ? 0.45 : 1;
    const all = itemsOf(row.track);
    const inView = all.filter(i => xOf(state, itemEnd(i)) > HEADER_WIDTH && xOf(state, i.timelineStart) < width &&
      !drag?.floating.some(f => f.item === i));
    for (const item of inView) this.item(state, row, item, xOf(state, item.timelineStart), clipTop(state, row, item), width, all.indexOf(item));
    for (const item of inView) {
      if (state.selection.has(item.id)) {
        this.selection(xOf(state, item.timelineStart), clipTop(state, row, item), (itemEnd(item) - item.timelineStart) * state.zoom, row.clipHeight);
      }
    }
    if (row.track.kind === 'video') {
      for (const clip of row.track.clips) {
        const transition = transitionInto(row.track, clip);
        if (transition) this.badge(xOf(state, clip.timelineStart), clipTop(state, row, clip) + row.clipHeight - BADGE.height + 1, state.transition === clip.id);
      }
    }
    ctx.globalAlpha = 1;
  }

  private item(state: TimelineState, row: Row, item: Item, x: number, y: number, width: number, index: number): void {
    const { ctx } = this;
    const w = Math.max(3, (itemEnd(item) - item.timelineStart) * state.zoom - 1), h = row.clipHeight;
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, 5);
    if (isText(item)) {
      ctx.fillStyle = item.shape ? COLORS.sticker : COLORS.title;
      ctx.fill();
      ctx.clip();
      if (item.shape) stickerIcon(ctx, x + 16, y + h / 2); else titleIcon(ctx, x + 8, y + h / 2 - 7);
      this.label(item.shape ? findSticker(item.shape).label : item.content.replace(/\s+/g, ' '), x + (item.shape ? 32 : 34), y + h / 2, 12.5);
      ctx.restore();
      return;
    }
    if (row.track.kind === 'audio') {
      ctx.fillStyle = COLORS.audio[index % 2];
      ctx.fill();
      ctx.clip();
      this.wave(state, item, x, y, w, h, width);
      this.label(item.sourceFile.name, x + 9, y + h / 2, 12.5, 0.85);
      ctx.restore();
      return;
    }
    ctx.fillStyle = COLORS.videoEmpty;
    ctx.fill();
    ctx.clip();
    this.pictures(state, item, x, y, w, h, width);
    ctx.restore();
    ctx.strokeStyle = COLORS.video;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.roundRect(x + 0.5, y + 0.5, w - 1, h - 1, 5);
    ctx.stroke();
    if (item.effects.some(e => e.enabled) || item.framing) {
      if (w > 26) star(ctx, x + 15, y + 12);
    }
  }

  private pictures(state: TimelineState, clip: Clip, x: number, y: number, w: number, h: number, width: number): void {
    const { ctx } = this;
    // The first picture tells the shape of all
    const first = this.strips.get(clip.sourceFile, this.moment(clip.sourceStart, 1));
    const each = first ? Math.max(12, h * first.width / first.height) : h * 16 / 9;
    const step = 2 ** Math.floor(Math.log2(Math.max(0.25, each / state.zoom * Math.abs(clip.speed))));
    const from = Math.max(0, Math.floor((HEADER_WIDTH - x) / each));
    let last: ImageBitmap | null = first;
    for (let i = from; i * each < w && x + i * each < width; i++) {
      const time = clipSourceTime(clip, clip.timelineStart + (i * each + 1) / state.zoom);
      const picture = i === 0 ? first : this.strips.get(clip.sourceFile, this.moment(time, step));
      // Until it's ready, its neighbor fills the space
      last = picture ?? last;
      if (last) ctx.drawImage(last, x + i * each, y, each + 0.5, h);
    }
  }

  /** Rounded, so that scrolling and zooming a little doesn't need new pictures. */
  private moment(time: number, step: number): number {
    return Math.max(0, Math.round(time / step) * step);
  }

  private wave(state: TimelineState, clip: Clip, x: number, y: number, w: number, h: number, width: number): void {
    const peaks = this.waves.getPeaks(clip.id);
    if (!peaks) { this.waves.requestDecode(clip.id, clip.sourceFile, this.redraw, clip.mediaDuration); return; }
    const { ctx } = this;
    const perSecond = peaks.length / Math.max(0.001, this.waves.getDuration(clip.id));
    const at = (px: number) => clipSourceTime(clip, clip.timelineStart + (px - x) / state.zoom) * perSecond;
    ctx.fillStyle = COLORS.wave;
    ctx.beginPath();
    const to = Math.min(width, x + w);
    for (let px = Math.max(HEADER_WIDTH, x); px < to; px++) {
      const [a, b] = [at(px), at(px + 1)].sort((m, n) => m - n);
      let peak = 0;
      for (let i = Math.max(0, Math.floor(a)); i <= b && i < peaks.length; i++) peak = Math.max(peak, peaks[i]);
      const height = 3 + Math.min(1, Math.sqrt(peak) * clip.audioGain) * (h - 7);
      ctx.rect(px, y + h - height, 1, height);
    }
    ctx.fill();
  }

  private label(text: string, x: number, y: number, size: number, alpha = 1): void {
    const { ctx } = this;
    const before = ctx.globalAlpha;
    ctx.globalAlpha = before * alpha;
    ctx.fillStyle = COLORS.text;
    ctx.font = `${size}px ${FONT}`;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.fillText(text.slice(0, 120), Math.max(x, HEADER_WIDTH + 6), y + 0.5);
    ctx.globalAlpha = before;
  }

  /** A frame with a handle at each end that looks like film. */
  private selection(x: number, y: number, w: number, h: number): void {
    const { ctx } = this;
    w = Math.max(6, w - 1);
    ctx.save();
    ctx.globalAlpha = 1;
    ctx.beginPath();
    ctx.roundRect(x - 0.5, y - 0.5, w + 1, h + 1, 5);
    ctx.strokeStyle = COLORS.selected;
    ctx.lineWidth = 2.5;
    ctx.stroke();
    ctx.clip();
    ctx.fillStyle = COLORS.selected;
    const handle = w > 20 ? 4.5 : 2;
    ctx.fillRect(x, y, handle, h);
    ctx.fillRect(x + w - handle, y, handle, h);
    ctx.fillStyle = '#20222c';
    if (handle > 3) for (let d = y + 5; d < y + h - 3; d += 5) { ctx.fillRect(x + 1.4, d, 1.8, 2); ctx.fillRect(x + w - 3.2, d, 1.8, 2); }
    ctx.restore();
  }

  private badge(x: number, y: number, selected: boolean): void {
    const { ctx } = this;
    const { width: w, height: h } = BADGE, left = x - w / 2;
    ctx.save();
    ctx.translate(left, y);
    ctx.beginPath();
    ctx.roundRect(0, 0, w, h, 4);
    ctx.fillStyle = '#101217';
    ctx.fill();
    const jag = () => { ctx.moveTo(18, 1); ctx.lineTo(18, 4); ctx.lineTo(23, h / 2); ctx.lineTo(18, h - 4); ctx.lineTo(18, h - 1); };
    ctx.save();
    ctx.clip();
    ctx.beginPath();
    jag();
    ctx.lineTo(w, h); ctx.lineTo(w, 0);
    ctx.fillStyle = this.hatch;
    ctx.fill();
    ctx.restore();
    ctx.strokeStyle = selected ? COLORS.selected : '#ffffff';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.roundRect(0, 0, w, h, 4);
    ctx.stroke();
    ctx.lineWidth = 2;
    ctx.beginPath();
    jag();
    ctx.stroke();
    ctx.restore();
  }

  /** Lines from the clips of linked tracks to the main clip they move with. */
  private connectors(project: Project, state: TimelineState, rows: Row[], width: number): void {
    const { ctx } = this;
    const main = rows.find(r => r.main), track = mainTrack(project);
    if (!main || !track) return;
    const top = rowTop(state, main) + 9, bottom = top + main.clipHeight;
    ctx.lineWidth = 1.5;
    for (const row of rows) {
      if (row.main || row.track.unlinked) continue;
      for (const item of itemsOf(row.track)) {
        const x = Math.round(xOf(state, item.timelineStart)) + 1.5;
        if (x < HEADER_WIDTH || x > width) continue;
        const t = item.timelineStart + 1e-3;
        if (!track.clips.some(c => c.timelineStart <= t && clipEnd(c) > t)) continue;
        const y = clipTop(state, row, item);
        ctx.strokeStyle = isText(item) ? (item.shape ? COLORS.stickerLine : COLORS.titleLine) : row.track.kind === 'audio' ? COLORS.audioLine : COLORS.video;
        ctx.beginPath();
        if (row.y < main.y) { ctx.moveTo(x, y + row.clipHeight - 5); ctx.lineTo(x, top + 4); }
        else { ctx.moveTo(x, bottom - 4); ctx.lineTo(x, y + 5); }
        ctx.stroke();
      }
    }
  }

  private drag(state: TimelineState, drag: DragView, width: number): void {
    const { ctx } = this;
    for (const { item, row, start, top } of drag.floating) {
      ctx.globalAlpha = 0.8;
      this.item(state, row, item, xOf(state, start), top, width, 0);
      this.selection(xOf(state, start), top, itemDuration(item) * state.zoom, row.clipHeight);
      ctx.globalAlpha = 1;
    }
    ctx.fillStyle = this.accent;
    if (drag.insertAt) {
      const { row, time } = drag.insertAt;
      ctx.fillRect(xOf(state, time) - 1.5, rowTop(state, row) + 3, 3, row.height - 6);
    }
    if (drag.newTrackY !== undefined) ctx.fillRect(HEADER_WIDTH, drag.newTrackY - 1, width, 2);
  }

  // ── Ruler, markers, playhead ────────────────────────────────────────────────

  private ruler(project: Project, state: TimelineState, width: number, height: number): void {
    const { ctx } = this;
    ctx.save();
    ctx.beginPath();
    ctx.rect(HEADER_WIDTH, 0, width - HEADER_WIDTH, height);
    ctx.clip();
    const step = rulerStep(state.zoom), parts = step * 1000 % 15 === 0 && step >= 15 ? 3 : 5;
    ctx.font = `10.5px ${FONT}`;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.letterSpacing = '0.3px';
    const last = timeOf(state, width);
    for (let i = Math.max(0, Math.floor(state.scrollX / step - 1)) * parts; i * step / parts <= last; i++) {
      const x = Math.round(xOf(state, i * step / parts)) - 0.5;
      const major = i % parts === 0;
      ctx.fillStyle = COLORS.tick;
      ctx.fillRect(x, major ? 14 : 18, 1, major ? 9 : 5);
      if (major) { ctx.fillStyle = COLORS.ruler; ctx.fillText(timecode(i * step / parts, step < 1), x, 7); }
    }
    ctx.letterSpacing = '0px';

    for (const marker of project.markers ?? []) {
      const x = xOf(state, marker.t);
      ctx.fillStyle = this.accent;
      ctx.beginPath();
      ctx.moveTo(x - 3.5, 15.5); ctx.lineTo(x + 3.5, 15.5); ctx.lineTo(x + 3.5, 23); ctx.lineTo(x, 26.5); ctx.lineTo(x - 3.5, 23);
      ctx.fill();
    }

    const x = xOf(state, state.playheadTime);
    ctx.fillStyle = COLORS.playhead;
    ctx.fillRect(Math.round(x) - 0.5, 4, 1.3, height);
    ctx.beginPath();
    ctx.roundRect(x - 5, 0, 10, 10, 2);
    ctx.moveTo(x - 5, 8); ctx.lineTo(x + 5, 8); ctx.lineTo(x + 5, 11); ctx.lineTo(x, 16); ctx.lineTo(x - 5, 11);
    ctx.fill();
    ctx.restore();
  }

  private scrollbars(project: Project, state: TimelineState, rows: Row[], width: number, height: number): void {
    const { ctx } = this;
    ctx.fillStyle = COLORS.scrollbar;
    const x = scrollbarX(state, project, width), y = scrollbarY(state, rows, height);
    ctx.beginPath();
    if (x) ctx.roundRect(x.from, height - 7, x.length, 5, 2.5);
    if (y) ctx.roundRect(width - 7, y.from, 5, y.length, 2.5);
    ctx.fill();
  }
}

// ── Small icons ───────────────────────────────────────────────────────────────

function star(ctx: CanvasRenderingContext2D, x: number, y: number): void {
  ctx.fillStyle = '#0b0c0f';
  ctx.beginPath();
  ctx.arc(x, y, 9, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  for (let i = 0; i < 10; i++) {
    const r = i % 2 ? 2.7 : 5.8, a = i * Math.PI / 5 - Math.PI / 2;
    ctx.lineTo(x + r * Math.cos(a), y + r * Math.sin(a));
  }
  ctx.fill();
}

function titleIcon(ctx: CanvasRenderingContext2D, x: number, y: number): void {
  ctx.strokeStyle = '#d9a8ea';
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.moveTo(x, y + 4); ctx.lineTo(x, y + 1); ctx.lineTo(x + 11, y + 1); ctx.lineTo(x + 11, y + 4);
  ctx.moveTo(x + 5.5, y + 1); ctx.lineTo(x + 5.5, y + 13);
  ctx.moveTo(x + 9, y + 8); ctx.lineTo(x + 9, y + 6.5); ctx.lineTo(x + 18, y + 6.5); ctx.lineTo(x + 18, y + 8);
  ctx.moveTo(x + 13.5, y + 6.5); ctx.lineTo(x + 13.5, y + 13);
  ctx.stroke();
}

function stickerIcon(ctx: CanvasRenderingContext2D, x: number, y: number): void {
  ctx.strokeStyle = '#c3a6f2';
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.arc(x, y, 7.5, -0.1, -Math.PI / 2 - 0.1);
  ctx.quadraticCurveTo(x + 0.5, y - 0.5, x + 7.5, y - 0.8);
  ctx.closePath();
  ctx.stroke();
}
