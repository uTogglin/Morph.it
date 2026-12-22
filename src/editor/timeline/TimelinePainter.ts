// ── TimelinePainter ───────────────────────────────────────────────────────────
// Draws the timeline on its canvas. Only what is in view is drawn, and pictures and
// waveforms are only asked for then. The colours are those of the page.

import type { Clip, Project } from '../types.ts';
import { clipSourceTime, clipTimelineDuration } from '../types.ts';
import { isEmpty, isText, itemDuration, itemEnd, itemsOf, type Item } from '../TimelineEdits.ts';
import { clipGainAt } from '../ClipGain.ts';
import { transitionInto } from '../Transitions.ts';
import { drawSticker, findSticker } from '../Stickers.ts';
import type { Filmstrip } from '../Filmstrip.ts';
import type { WaveformCache } from '../WaveformCache.ts';
import {
  FILM_EDGE, RULER_HEIGHT, clipTop, headerWidth, rowTop, rulerStep, scrollbarX, scrollbarY, timecode, timeOf, xOf,
  type Row, type TimelineState,
} from './TimelineLayout.ts';

/** The mark of a transition is a square on the middle of the cut. */
export const BADGE = 30;

const NAMES = {
  accent: '--r', onAccent: '--on', ink: '--ink', quiet: '--q', pen: '--pen', line: '--btnln', film: '--film', hole: '--hole',
  title: '--title', lit: '--lit', onLit: '--onlit', sound: '--snd1', soundEnd: '--snd2', wave: '--sndink',
};
type Colours = Record<keyof typeof NAMES, string>;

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
  /** The clip under the mouse. */
  hovered: string | null;
}

export class TimelinePainter {
  private ctx: CanvasRenderingContext2D;
  private colours: Colours | null = null;
  private font = 'sans-serif';

  constructor(
    private canvas: HTMLCanvasElement, private strips: Filmstrip, private waves: WaveformCache,
    private redraw: () => void,
  ) {
    this.ctx = canvas.getContext('2d')!;
  }

  /** The background or the accent changed. */
  restyle(): void { this.colours = null; }

  private get c(): Colours {
    if (this.colours) return this.colours;
    const style = getComputedStyle(this.canvas);
    this.font = style.fontFamily;
    return this.colours = Object.fromEntries(Object.entries(NAMES).map(([name, css]) => [name, style.getPropertyValue(css).trim() || '#888'])) as Colours;
  }

  paint({ project, state, rows, drag, hovered }: PaintInput): void {
    const { canvas, ctx } = this;
    const width = canvas.clientWidth, height = canvas.clientHeight;
    if (width === 0 || height === 0) return;
    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(width * dpr), h = Math.round(height * dpr);
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    // ── Tracks ────────────────────────────────────────────────────────────────
    ctx.save();
    ctx.beginPath();
    ctx.rect(headerWidth - 3, RULER_HEIGHT, width - headerWidth + 3, height - RULER_HEIGHT);
    ctx.clip();
    const inView = rows.filter(r => rowTop(state, r) <= height && rowTop(state, r) + r.height >= RULER_HEIGHT);
    const empty = isEmpty(project);
    for (const row of inView) {
      if (row.main) this.film(state, row, width);
      if (empty) this.emptyLane(state, row, width);
    }
    // Film and clips end where the headers begin
    for (const row of inView) this.items(state, row, width, drag, hovered);
    if (drag) this.drag(state, drag, width);
    ctx.restore();

    this.ruler(project, state, width, height, empty);
    this.scrollbars(project, state, rows, width, height);
  }

  /** The strip that the clips of the main track lie on. */
  private film(state: TimelineState, row: Row, width: number): void {
    const { ctx, c } = this;
    const start = xOf(state, 0), left = Math.max(headerWidth, start), top = rowTop(state, row) + row.clipY - FILM_EDGE, height = row.clipHeight + FILM_EDGE * 2;
    ctx.fillStyle = c.film;
    ctx.fillRect(left, top, width - left, height);
    ctx.fillStyle = c.hole;
    ctx.beginPath();
    for (let x = start + Math.max(0, Math.floor((left - start) / 20)) * 20; x < width; x += 20) {
      if (x + 4 < left) continue;
      ctx.roundRect(x + 4, top + 7, 12, 9, 2.5);
      ctx.roundRect(x + 4, top + height - 15, 12, 9, 2.5);
    }
    ctx.fill();
  }

  private emptyLane(state: TimelineState, row: Row, width: number): void {
    const { ctx, c } = this;
    const x = xOf(state, 0), y = rowTop(state, row) + row.clipY, h = row.clipHeight;
    ctx.beginPath();
    if (row.main) { ctx.fillStyle = '#ffffff0d'; ctx.fillRect(x, y, width, h); }
    else { ctx.roundRect(x + 0.5, y + 0.5, width, h - 1, 4); ctx.strokeStyle = c.line; ctx.lineWidth = 1; ctx.stroke(); }
    const text = row.main ? 'Your clips line up here' : row.track.kind === 'text' ? 'Titles and stickers' : row.track.kind === 'audio' ? 'Music and voice' : '';
    this.label(text, x + 16, y + h / 2, 400, row.main ? '#a3a3a9' : c.quiet);
  }

  // ── Clips ───────────────────────────────────────────────────────────────────

  private items(state: TimelineState, row: Row, width: number, drag: DragView | null, hovered: string | null): void {
    const { ctx } = this;
    ctx.globalAlpha = row.track.muted ? 0.35 : 1;
    const inView = itemsOf(row.track).filter(i => xOf(state, itemEnd(i)) > headerWidth && xOf(state, i.timelineStart) < width &&
      !drag?.floating.some(f => f.item === i));
    ctx.save();
    ctx.beginPath();
    ctx.rect(headerWidth, 0, width, 1e5);
    ctx.clip();
    for (const item of inView) this.item(state, row, item, xOf(state, item.timelineStart), clipTop(state, row, item), width);
    ctx.restore();
    for (const item of inView) {
      const x = xOf(state, item.timelineStart), y = clipTop(state, row, item), w = (itemEnd(item) - item.timelineStart) * state.zoom;
      const selected = state.selection.has(item.id);
      if (selected) this.selection(x, y, w, row.clipHeight);
      if (selected || item.id === hovered) this.grips(x, y, w, row.clipHeight);
    }
    if (row.track.kind === 'video') {
      for (const clip of row.track.clips) {
        if (transitionInto(row.track, clip)) this.badge(xOf(state, clip.timelineStart), clipTop(state, row, clip) + row.clipHeight / 2, state.transition === clip.id);
      }
    }
    ctx.globalAlpha = 1;
  }

  private item(state: TimelineState, row: Row, item: Item, x: number, y: number, width: number): void {
    const { ctx, c } = this;
    const w = Math.max(3, (itemEnd(item) - item.timelineStart) * state.zoom - 1), h = row.clipHeight;
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, 4);
    if (isText(item)) {
      ctx.fillStyle = c.title;
      ctx.fill();
      ctx.clip();
      const left = Math.max(x, headerWidth) + 14;
      if (item.shape) {
        ctx.save();
        ctx.translate(left + 10, y + h / 2);
        drawSticker(ctx, item.shape, 22, '#161618');
        ctx.restore();
      }
      this.label(item.shape ? findSticker(item.shape).label : item.content.replace(/\s+/g, ' '), left + (item.shape ? 30 : 0), y + h / 2, 500, '#161618');
    } else if (row.track.kind === 'audio') {
      const fill = ctx.createLinearGradient(0, y, 0, y + h);
      fill.addColorStop(0, c.sound);
      fill.addColorStop(1, c.soundEnd);
      ctx.fillStyle = fill;
      ctx.fill();
      ctx.clip();
      this.wave(state, item, x, y, w, h, width);
    } else {
      this.pictures(state, item, x, y, w, h, width);
      if (w > 34 && (item.effects.some(e => e.enabled) || item.framing)) star(ctx, x + 16, y + h - 15);
    }
    ctx.restore();
  }

  /** The clip as frames of a film. */
  private pictures(state: TimelineState, clip: Clip, x: number, y: number, w: number, h: number, width: number): void {
    const { ctx } = this;
    // The first picture tells the shape of all
    const first = this.strips.get(clip.sourceFile, this.moment(clip.sourceStart, 1));
    const wanted = Math.max(h * 0.5, Math.min(h * 1.9, first ? h * first.width / first.height : h * 16 / 9));
    const count = Math.max(1, Math.round(w / wanted)), each = w / count;
    const gap = Math.min(2, each / 6), cell = each - gap * 2;
    const step = 2 ** Math.floor(Math.log2(Math.max(0.25, each / state.zoom * Math.abs(clip.speed))));
    let last: ImageBitmap | null = first;
    for (let i = Math.max(0, Math.floor((headerWidth - x) / each)); i < count && x + i * each < width; i++) {
      const time = clipSourceTime(clip, clip.timelineStart + (i * each + 1) / state.zoom);
      const picture = i === 0 ? first : this.strips.get(clip.sourceFile, this.moment(time, step));
      // Until it's ready, its neighbour fills the space
      last = picture ?? last;
      const left = x + i * each + gap;
      ctx.save();
      ctx.beginPath();
      ctx.roundRect(left, y, cell, h, 3);
      ctx.fillStyle = '#26262b';
      ctx.fill();
      if (last) {
        ctx.clip();
        const scale = Math.max(cell / last.width, h / last.height), pw = last.width * scale, ph = last.height * scale;
        ctx.drawImage(last, left + (cell - pw) / 2, y + (h - ph) / 2, pw, ph);
      }
      ctx.restore();
    }
  }

  /** Rounded, so that scrolling and zooming a little doesn't need new pictures. */
  private moment(time: number, step: number): number {
    return Math.max(0, Math.round(time / step) * step);
  }

  /** The loudness to both sides of the middle, with the volume and fades of the clip. */
  private wave(state: TimelineState, clip: Clip, x: number, y: number, w: number, h: number, width: number): void {
    const peaks = this.waves.getPeaks(clip.id);
    if (!peaks) { this.waves.requestDecode(clip.id, clip.sourceFile, this.redraw, clip.mediaDuration); return; }
    const { ctx } = this;
    const perSecond = peaks.length / Math.max(0.001, this.waves.getDuration(clip.id));
    const at = (px: number) => clipSourceTime(clip, clip.timelineStart + (px - x) / state.zoom) * perSecond;
    const from = Math.max(headerWidth, x), to = Math.min(width, x + w), middle = y + h / 2, length = clipTimelineDuration(clip);
    const heights: number[] = [];
    // Always on the same places of the file, so that it doesn't flicker while it's scrolled
    const start = x + Math.floor((from - x) / 2) * 2;
    for (let px = start; px <= to + 2; px += 2) {
      const [a, b] = [at(px), at(px + 2)].sort((m, n) => m - n);
      let peak = 0;
      for (let i = Math.max(0, Math.floor(a)); i <= b && i < peaks.length; i++) peak = Math.max(peak, peaks[i]);
      const gain = clipGainAt(clip, Math.max(0, Math.min(length, (px - x) / state.zoom)));
      heights.push(1 + Math.min(1, Math.sqrt(peak) * gain) * (h * 0.46 - 1));
    }
    ctx.beginPath();
    heights.forEach((v, i) => ctx.lineTo(start + i * 2, middle - v));
    for (let i = heights.length - 1; i >= 0; i--) ctx.lineTo(start + i * 2, middle + heights[i]);
    ctx.fillStyle = this.c.wave;
    ctx.fill();
  }

  private label(text: string, x: number, y: number, weight: number, colour: string): void {
    const { ctx } = this;
    void this.c; // Reads the font
    ctx.fillStyle = colour;
    ctx.font = `${weight} 15px ${this.font}`;
    ctx.letterSpacing = '-0.15px';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.fillText(text.slice(0, 120), x, y + 0.5);
    ctx.letterSpacing = '0px';
  }

  private selection(x: number, y: number, w: number, h: number): void {
    const { ctx } = this;
    ctx.save();
    ctx.globalAlpha = 1;
    ctx.beginPath();
    ctx.roundRect(x - 1.5, y - 2.5, Math.max(6, w - 1) + 3, h + 5, 5);
    ctx.strokeStyle = this.c.accent;
    ctx.lineWidth = 2.5;
    ctx.stroke();
    ctx.restore();
  }

  /** What the ends of a clip are held at. */
  private grips(x: number, y: number, w: number, h: number): void {
    if (w < 26) return;
    const { ctx } = this;
    ctx.save();
    ctx.globalAlpha = 1;
    for (const left of [x + 4, x + w - 9]) {
      if (left < headerWidth) continue;
      ctx.beginPath();
      ctx.roundRect(left - 1, y + h * 0.22 - 1, 6, h * 0.56 + 2, 3);
      ctx.fillStyle = '#000000a6';
      ctx.fill();
      ctx.beginPath();
      ctx.roundRect(left, y + h * 0.22, 4, h * 0.56, 2);
      ctx.fillStyle = '#ffffff';
      ctx.fill();
    }
    ctx.restore();
  }

  private badge(x: number, y: number, selected: boolean): void {
    if (x + BADGE / 2 < headerWidth) return;
    const { ctx, c } = this;
    ctx.save();
    ctx.translate(x, y);
    ctx.beginPath();
    ctx.roundRect(-BADGE / 2 - 2, -BADGE / 2 - 2, BADGE + 4, BADGE + 4, 11);
    ctx.fillStyle = '#0a0a0b';
    ctx.fill();
    ctx.beginPath();
    ctx.roundRect(-BADGE / 2, -BADGE / 2, BADGE, BADGE, 9);
    ctx.fillStyle = selected ? c.accent : c.lit;
    ctx.fill();
    // One picture that goes over into the next
    ctx.strokeStyle = selected ? c.onAccent : c.onLit;
    ctx.lineWidth = 1.5;
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.rect(-7.5, -5.5, 7, 11);
    ctx.moveTo(2.5, -5.5); ctx.lineTo(8, 0); ctx.lineTo(2.5, 5.5); ctx.closePath();
    ctx.stroke();
    ctx.restore();
  }

  private drag(state: TimelineState, drag: DragView, width: number): void {
    const { ctx, c } = this;
    for (const { item, row, start, top } of drag.floating) {
      ctx.globalAlpha = 0.85;
      this.item(state, row, item, xOf(state, start), top, width);
      this.selection(xOf(state, start), top, itemDuration(item) * state.zoom, row.clipHeight);
      ctx.globalAlpha = 1;
    }
    ctx.fillStyle = c.accent;
    if (drag.insertAt) {
      const { row, time } = drag.insertAt;
      ctx.beginPath();
      ctx.roundRect(xOf(state, time) - 2, rowTop(state, row) + row.clipY - 8, 4, row.clipHeight + 16, 2);
      ctx.fill();
    }
    if (drag.newTrackY !== undefined) ctx.fillRect(headerWidth, drag.newTrackY + 4, width, 3);
  }

  // ── Ruler, markers, playhead ────────────────────────────────────────────────

  private ruler(project: Project, state: TimelineState, width: number, height: number, empty: boolean): void {
    const { ctx, c } = this;
    ctx.save();
    ctx.beginPath();
    ctx.rect(headerWidth - 8, 0, width - headerWidth + 8, height);
    ctx.clip();
    const { step, parts } = rulerStep(state.zoom);
    ctx.font = `400 13px ${this.font}`;
    ctx.textBaseline = 'middle';
    const last = timeOf(state, width);
    for (let i = Math.max(0, Math.floor(state.scrollX / step - 1)) * parts; i * step / parts <= last; i++) {
      const x = xOf(state, i * step / parts);
      if (x < headerWidth - 1) continue;
      ctx.fillStyle = c.pen;
      ctx.fillRect(Math.round(x), RULER_HEIGHT - 6, 1, 6);
      if (i % parts) continue;
      ctx.fillStyle = c.quiet;
      ctx.textAlign = i === 0 ? 'left' : 'center';
      const text = timecode(i * step / parts, step < 1);
      if (i === 0 || x - ctx.measureText(text).width / 2 >= headerWidth) ctx.fillText(text, x, 8);
    }

    for (const marker of project.markers ?? []) {
      const x = xOf(state, marker.t);
      if (x < headerWidth - 1) continue;
      ctx.fillStyle = c.ink;
      ctx.beginPath();
      const top = RULER_HEIGHT - 15;
      ctx.moveTo(x - 6, top); ctx.lineTo(x + 6, top); ctx.lineTo(x + 6, top + 9.5); ctx.lineTo(x, top + 15); ctx.lineTo(x - 6, top + 9.5);
      ctx.fill();
    }

    const x = xOf(state, state.playheadTime);
    if (!empty && x >= headerWidth - 1) {
      ctx.fillStyle = '#0000004d';
      ctx.fillRect(x - 2, 10, 4, height);
      ctx.fillStyle = c.accent;
      ctx.fillRect(x - 1, 10, 2, height);
      ctx.beginPath();
      ctx.roundRect(x - 7, 0, 14, 16, [4, 4, 7, 7]);
      ctx.fill();
    }
    ctx.restore();
  }

  private scrollbars(project: Project, state: TimelineState, rows: Row[], width: number, height: number): void {
    const { ctx } = this;
    ctx.fillStyle = this.c.pen;
    const x = scrollbarX(state, project, width), y = scrollbarY(state, rows, height);
    ctx.beginPath();
    if (x) ctx.roundRect(x.from, height - 8, x.length, 5, 2.5);
    if (y) ctx.roundRect(width - 8, y.from, 5, y.length, 2.5);
    ctx.fill();
  }
}

/** Marks clips with effects. */
function star(ctx: CanvasRenderingContext2D, x: number, y: number): void {
  ctx.fillStyle = '#000000b3';
  ctx.beginPath();
  ctx.arc(x, y, 9.5, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  for (let i = 0; i < 8; i++) {
    const r = i % 2 ? 1.9 : 6, a = i * Math.PI / 4 - Math.PI / 2;
    ctx.lineTo(x + r * Math.cos(a), y + r * Math.sin(a));
  }
  ctx.fill();
}
