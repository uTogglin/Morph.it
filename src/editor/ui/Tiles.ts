// ── Tiles ─────────────────────────────────────────────────────────────────────
// The grids of presets. Their pictures show the selected clip, or a drawn landscape.

import type { Clip, Effect } from '../types.ts';
import { clipSourceTime } from '../types.ts';
import { EffectChain } from '../EffectChain.ts';
import type { Filmstrip } from '../Filmstrip.ts';
import { icon, type IconName } from './Icons.ts';
import { make } from './Dom.ts';

export const TILE = { width: 270, height: 150 };

export interface TileOptions {
  id: string;
  label: string;
  on?: boolean;
  run: () => void;
  /** SVG content on a 135 × 75 canvas. */
  svg?: string;
  icon?: IconName;
  picture?: (canvas: HTMLCanvasElement) => void;
  /** Called with 0–1 while the pointer is over it. */
  animate?: (canvas: HTMLCanvasElement, p: number) => void;
  title?: string;
}

export function tileGrid(label: string, tiles: TileOptions[]): HTMLElement {
  const grid = make('div', 've-tiles');
  grid.setAttribute('role', 'group');
  grid.setAttribute('aria-label', label);
  grid.append(...tiles.map(tile));
  return grid;
}

function tile(options: TileOptions): HTMLElement {
  const element = make('button', 've-tile');
  element.type = 'button';
  element.dataset.key = `tile-${options.id}`;
  element.dataset.preset = options.id;
  if (options.on !== undefined) element.setAttribute('aria-pressed', String(options.on));
  if (options.title) element.title = options.title;
  const picture = make('span', 've-tile-picture');
  if (options.picture) {
    const canvas = make('canvas');
    canvas.width = TILE.width;
    canvas.height = TILE.height;
    options.picture(canvas);
    picture.append(canvas);
    if (options.animate) hoverAnimation(element, canvas, options.animate, options.picture);
  }
  if (options.svg) picture.insertAdjacentHTML('beforeend', `<svg class="ve-tile-motion" viewBox="0 0 135 75" aria-hidden="true">${options.svg}</svg>`);
  if (options.icon) picture.insertAdjacentHTML('beforeend', icon(options.icon));
  element.append(picture, make('span', 've-tile-label', options.label));
  element.addEventListener('click', options.run);
  return element;
}

function hoverAnimation(element: HTMLElement, canvas: HTMLCanvasElement, draw: (c: HTMLCanvasElement, p: number) => void, still: (c: HTMLCanvasElement) => void): void {
  let frame = 0;
  const stop = () => { if (frame) { cancelAnimationFrame(frame); frame = 0; still(canvas); } };
  const start = () => {
    if (frame || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const from = performance.now();
    const step = (now: number) => {
      if (!canvas.isConnected) { frame = 0; return; }
      // A second of movement, then half a second of rest
      draw(canvas, Math.min(1, Math.max(0, (now - from) % 1700 - 200) / 1000));
      frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
  };
  element.addEventListener('pointerenter', start);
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

export class TilePictures {
  private scenes = new Map<string, OffscreenCanvas>();
  private filtered = new Map<string, ImageBitmap>();
  private filteredOf = '';
  private awaited: { file: File; time: number }[] = [];
  private queue: { key: string; effects: Effect[] }[] = [];
  private working = false;
  private clip: Clip | null = null;
  private chain: EffectChain | null = null;

  constructor(private strips: Filmstrip, private onReady: () => void) {}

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

  private ofClip(clip: Clip): ImageBitmap | null {
    return this.frame(clip.sourceFile, clipSourceTime(clip, clip.timelineStart) + (clip.sourceEnd - clip.sourceStart) * 0.4);
  }

  /** The picture of a clip in the middle, or a drawn scene until it's there. */
  of(clip: Clip | null, scene: 'day' | 'dusk' = 'day'): OffscreenCanvas {
    const picture = clip && this.ofClip(clip);
    if (!picture) return this.scene(scene);
    const canvas = new OffscreenCanvas(TILE.width, TILE.height);
    drawCover(canvas, picture);
    return canvas;
  }

  /** Whether `of` gives the clip's own picture already. */
  key(clip: Clip | null): string {
    return clip && this.ofClip(clip) ? `${clip.id}@${clip.sourceStart}-${clip.sourceEnd}` : 'scene';
  }

  /** The picture with an effect, or null until it's ready. */
  withEffects(clip: Clip | null, id: string, create: () => Effect[]): ImageBitmap | null {
    this.clip = clip;
    const base = this.key(clip);
    if (base !== this.filteredOf) {
      for (const picture of this.filtered.values()) picture.close();
      this.filtered.clear();
      this.queue = [];
      this.filteredOf = base;
    }
    const ready = this.filtered.get(id);
    if (ready) return ready;
    if (!this.queue.some(q => q.key === id)) this.queue.push({ key: id, effects: create() });
    if (!this.working) void this.work();
    return null;
  }

  private async work(): Promise<void> {
    this.working = true;
    try {
      this.chain ??= new EffectChain(TILE.width, TILE.height);
      while (this.queue.length > 0) {
        const base = this.filteredOf;
        const { key, effects } = this.queue.shift()!;
        // A radius counts in pixels of the full picture
        for (const { params } of effects) if ('radius' in params) params.radius = Math.max(1, params.radius * TILE.width / 1920 * 1.5);
        const picture = await createImageBitmap(this.of(this.clip));
        const result = await this.chain.process(picture, effects, { ...TILE, framing: undefined });
        picture.close();
        if (base === this.filteredOf) this.filtered.set(key, result); else result.close();
      }
    } catch (e) {
      console.warn('[editor] could not draw a preset:', e);
      this.queue = [];
    } finally {
      this.working = false;
    }
    this.onReady();
  }

  private scene(name: 'day' | 'dusk'): OffscreenCanvas {
    let canvas = this.scenes.get(name);
    if (!canvas) {
      this.scenes.set(name, canvas = new OffscreenCanvas(TILE.width, TILE.height));
      drawScene(canvas.getContext('2d')!, name === 'dusk');
    }
    return canvas;
  }
}

/** Hills by the sea with a small house. */
function drawScene(ctx: OffscreenCanvasRenderingContext2D, dusk: boolean): void {
  const { width: w, height: h } = TILE;
  const gradient = (from: number, to: number, ...colors: string[]) => {
    const g = ctx.createLinearGradient(0, from, 0, to);
    colors.forEach((c, i) => g.addColorStop(i / (colors.length - 1), c));
    return g;
  };
  ctx.fillStyle = dusk ? gradient(0, h, '#2b2357', '#c0567a', '#ffb56b') : gradient(0, h, '#5d7f9e', '#9db4c4', '#dcd3c6');
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = dusk ? '#ffd38a' : '#f7f0dc';
  ctx.beginPath();
  ctx.arc(w * 0.72, h * (dusk ? 0.52 : 0.27), 13, 0, Math.PI * 2);
  ctx.fill();
  const hill = (base: number, height: number, wave: number, shift: number, fillStyle: string | CanvasGradient) => {
    ctx.fillStyle = fillStyle;
    ctx.beginPath();
    ctx.moveTo(0, h);
    for (let x = 0; x <= w; x += 3) ctx.lineTo(x, base - height * (0.5 + 0.5 * Math.sin(x / wave + shift)) - height * 0.12 * Math.sin(x / 7 + shift * 3));
    ctx.lineTo(w, h);
    ctx.fill();
  };
  hill(h * 0.7, 38, 46, 0.6, dusk ? '#5b3b6e' : '#5a7389');
  ctx.fillStyle = dusk ? gradient(h * 0.68, h, '#d9788a', '#3f2f66') : gradient(h * 0.68, h, '#7f9db0', '#2c5270');
  ctx.fillRect(0, h * 0.7, w, h * 0.3);
  hill(h * 0.98, 46, 88, 1.7, dusk ? '#2a1d3f' : '#4a4334');
  ctx.fillStyle = dusk ? '#f7e3c4' : '#efe6d6';
  ctx.fillRect(33, h * 0.4, 11, 34);
  ctx.fillRect(44, h * 0.53, 22, 15);
  ctx.fillStyle = dusk ? '#a33d52' : '#a6503c';
  ctx.beginPath();
  ctx.moveTo(30, h * 0.4); ctx.lineTo(38.5, h * 0.31); ctx.lineTo(47, h * 0.4);
  ctx.moveTo(42, h * 0.53); ctx.lineTo(55, h * 0.46); ctx.lineTo(69, h * 0.53);
  ctx.fill();
}
