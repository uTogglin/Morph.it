// ── Tiles ─────────────────────────────────────────────────────────────────────
// The grids of presets. Their pictures show the clip as it is at the playhead, or a plain
// scene if there is none. They are drawn when they come into view, and again in place.

import type { Clip, Effect } from '../types.ts';
import { clipSourceTime } from '../types.ts';
import { EffectChain } from '../EffectChain.ts';
import type { Filmstrip } from '../Filmstrip.ts';
import { clipEnd } from '../Transitions.ts';
import { make } from './Dom.ts';

export const TILE = { width: 256, height: 144 };

export interface TileOptions {
  id: string;
  label: string;
  on?: boolean;
  run: () => void;
  /** SVG content on a 135 × 75 canvas. */
  svg?: string;
  picture: (canvas: HTMLCanvasElement) => void;
  /** Called with 0–1 while the pointer is over it. */
  animate?: (canvas: HTMLCanvasElement, p: number) => void;
}

// ── Pictures on the screen ────────────────────────────────────────────────────

interface Drawn { draw: (canvas: HTMLCanvasElement) => void; seen: boolean; busy: boolean }
const onScreen = new Map<HTMLCanvasElement, Drawn>();
const watcher = new IntersectionObserver(entries => {
  for (const { target, isIntersecting } of entries) {
    const drawn = onScreen.get(target as HTMLCanvasElement);
    if (!drawn) continue;
    const first = isIntersecting && !drawn.seen;
    drawn.seen = isIntersecting;
    if (first) drawn.draw(target as HTMLCanvasElement);
  }
}, { rootMargin: '60px' });

/** Draws a canvas whenever it's in view and its picture may have changed. */
export function drawWhenSeen(canvas: HTMLCanvasElement, draw: (canvas: HTMLCanvasElement) => void): void {
  onScreen.set(canvas, { draw, seen: false, busy: false });
  watcher.observe(canvas);
}

/** Draws all pictures in view again. */
export function redrawTiles(): void {
  for (const [canvas, drawn] of onScreen) {
    if (!canvas.isConnected) { onScreen.delete(canvas); watcher.unobserve(canvas); continue; }
    if (drawn.seen && !drawn.busy) drawn.draw(canvas);
  }
}

// ── Grid ──────────────────────────────────────────────────────────────────────

export function tileGrid(label: string, tiles: TileOptions[]): HTMLElement {
  const grid = make('div', 'v-tiles', ...tiles.map(tile));
  grid.setAttribute('role', 'group');
  grid.setAttribute('aria-label', label);
  return grid;
}

function tile(options: TileOptions): HTMLElement {
  const canvas = make('canvas');
  canvas.width = TILE.width;
  canvas.height = TILE.height;
  const picture = make('span', 'pt', canvas);
  if (options.svg) picture.insertAdjacentHTML('beforeend', `<svg class="an" viewBox="0 0 135 75" aria-hidden="true">${options.svg}</svg>`);
  const element = make('button', 'v-t', picture, make('b', '', options.label));
  element.type = 'button';
  element.dataset.key = `tile-${options.id}`;
  element.dataset.preset = options.id;
  if (options.on !== undefined) element.setAttribute('aria-pressed', String(options.on));
  drawWhenSeen(canvas, options.picture);
  if (options.animate) hoverAnimation(element, canvas, options.animate, options.picture);
  element.addEventListener('click', options.run);
  return element;
}

function hoverAnimation(element: HTMLElement, canvas: HTMLCanvasElement, draw: (c: HTMLCanvasElement, p: number) => void, still: (c: HTMLCanvasElement) => void): void {
  let frame = 0;
  const busy = (on: boolean) => { const drawn = onScreen.get(canvas); if (drawn) drawn.busy = on; };
  const stop = () => { if (frame) { cancelAnimationFrame(frame); frame = 0; busy(false); still(canvas); } };
  const start = () => {
    if (frame || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const from = performance.now();
    busy(true);
    const step = (now: number) => {
      if (!canvas.isConnected) { frame = 0; return; }
      // A second of movement, then half a second of rest
      draw(canvas, Math.min(1, Math.max(0, (now - from) % 1700 - 200) / 1000));
      frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
  };
  element.addEventListener('pointerenter', e => { if (e.pointerType !== 'touch') start(); });
  element.addEventListener('pointerleave', stop);
  element.addEventListener('focus', () => { if (element.matches(':focus-visible')) start(); });
  element.addEventListener('blur', stop);
}

/** Fills the canvas with a picture, cutting off what is too much. */
export function drawCover(canvas: HTMLCanvasElement | OffscreenCanvas, picture: CanvasImageSource & { width: number; height: number }): void {
  const ctx = canvas.getContext('2d') as CanvasRenderingContext2D;
  const scale = Math.max(canvas.width / picture.width, canvas.height / picture.height);
  const w = picture.width * scale, h = picture.height * scale;
  ctx.drawImage(picture, (canvas.width - w) / 2, (canvas.height - h) / 2, w, h);
}

/** Darkens a tile, so that what is drawn on it stands out. */
export function shade(canvas: HTMLCanvasElement, amount: number): CanvasRenderingContext2D {
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = `rgb(12 12 16 / ${amount})`;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  return ctx;
}

// ── Pictures of clips ─────────────────────────────────────────────────────────

/** Seconds between two moments that get pictures of their own. */
const STEP = 0.5;

export class TilePictures {
  private scenes = new Map<boolean, OffscreenCanvas>();
  private filtered = new Map<string, { of: string; picture: ImageBitmap }>();
  private filteredClip = '';
  private awaited: { file: File; time: number }[] = [];
  private queue = new Map<string, () => Effect[]>();
  private working = false;
  private clip: Clip | null = null;
  private chain: EffectChain | null = null;
  /** The playhead, once it rests. */
  private moment = 0;

  constructor(private strips: Filmstrip) {}

  /** The playhead rests here now. Returns whether other pictures belong to it. */
  setMoment(time: number): boolean {
    const moment = Math.round(time / STEP) * STEP;
    if (moment === this.moment) return false;
    this.moment = moment;
    return true;
  }

  /** A picture of a file, or null until it's there. */
  frame(file: File, time: number): ImageBitmap | null {
    const picture = this.strips.get(file, time);
    if (!picture) this.awaited.push({ file, time });
    return picture;
  }

  /** Whether a picture that was missing is there now. */
  arrived(): boolean {
    if (!this.awaited.some(a => this.strips.has(a.file, a.time))) return false;
    this.awaited = [];
    return true;
  }

  /** The time in its file that stands for a clip. */
  private timeOf(clip: Clip): number {
    const inside = this.moment >= clip.timelineStart && this.moment < clipEnd(clip);
    const time = inside ? clipSourceTime(clip, this.moment) : clip.sourceStart + (clip.sourceEnd - clip.sourceStart) * 0.4;
    return Math.max(0, Math.round(time / STEP) * STEP);
  }

  /** The picture of a clip, or a plain scene until it's there. */
  of(clip: Clip | null, dark = false): OffscreenCanvas {
    const picture = clip && this.frame(clip.sourceFile, this.timeOf(clip));
    if (!picture) return this.scene(dark);
    const canvas = new OffscreenCanvas(TILE.width, TILE.height);
    drawCover(canvas, picture);
    return canvas;
  }

  private key(clip: Clip | null): string {
    if (!clip) return 'scene';
    const time = this.timeOf(clip);
    return `${clip.id}@${this.strips.has(clip.sourceFile, time) ? time : ''}`;
  }

  /** The picture with an effect. Until it's ready the one from before, or null. */
  withEffects(clip: Clip | null, id: string, create: () => Effect[]): ImageBitmap | null {
    this.clip = clip;
    if ((clip?.id ?? '') !== this.filteredClip) { this.clear(); this.filteredClip = clip?.id ?? ''; }
    const old = this.filtered.get(id);
    if (old?.of !== this.key(clip)) {
      this.queue.set(id, create);
      if (!this.working) void this.work();
    }
    return old?.picture ?? null;
  }

  clear(): void {
    for (const { picture } of this.filtered.values()) picture.close();
    this.filtered.clear();
    this.queue.clear();
    this.filteredClip = '';
  }

  private async work(): Promise<void> {
    this.working = true;
    try {
      this.chain ??= new EffectChain(TILE.width, TILE.height);
      while (this.queue.size > 0) {
        const { clip } = this, of = this.key(clip);
        const [id, create] = this.queue.entries().next().value!;
        this.queue.delete(id);
        const effects = create();
        // A radius counts in pixels of the full picture
        for (const { params } of effects) if ('radius' in params) params.radius = Math.max(1, params.radius * TILE.width / 1920 * 1.5);
        // WebGL doesn't turn an ImageBitmap over, as it does with a frame of a video
        const picture = await createImageBitmap(this.of(clip), { imageOrientation: 'flipY' });
        const result = await this.chain.process(picture, effects, { ...TILE, framing: undefined });
        picture.close();
        if (this.clip?.id !== clip?.id) { result.close(); continue; }
        this.filtered.get(id)?.picture.close();
        this.filtered.set(id, { of, picture: result });
      }
    } catch (e) {
      console.warn('[editor] could not draw a preset:', e);
      this.queue.clear();
    } finally {
      this.working = false;
    }
    redrawTiles();
  }

  private scene(dark: boolean): OffscreenCanvas {
    let canvas = this.scenes.get(dark);
    if (!canvas) {
      this.scenes.set(dark, canvas = new OffscreenCanvas(TILE.width, TILE.height));
      drawScene(canvas.getContext('2d')!, dark);
    }
    return canvas;
  }
}

/** Hills in quiet greys, with a little colour so that filters show. */
function drawScene(ctx: OffscreenCanvasRenderingContext2D, dark: boolean): void {
  const { width: w, height: h } = TILE;
  const sky = ctx.createLinearGradient(0, 0, 0, h);
  sky.addColorStop(0, dark ? '#4a4652' : '#7d8894');
  sky.addColorStop(1, dark ? '#a08d8a' : '#cfc9bf');
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = dark ? '#d9c3a5' : '#f3eee2';
  ctx.beginPath();
  ctx.arc(w * 0.7, h * 0.34, 15, 0, Math.PI * 2);
  ctx.fill();
  const hill = (base: number, height: number, wave: number, shift: number, colour: string) => {
    ctx.fillStyle = colour;
    ctx.beginPath();
    ctx.moveTo(0, h);
    for (let x = 0; x <= w; x += 4) ctx.lineTo(x, base - height * (0.5 + 0.5 * Math.sin(x / wave + shift)));
    ctx.lineTo(w, h);
    ctx.fill();
  };
  hill(h * 0.8, 36, 44, 0.6, dark ? '#5d5662' : '#77807f');
  hill(h, 42, 80, 1.7, dark ? '#36323c' : '#545a50');
}
