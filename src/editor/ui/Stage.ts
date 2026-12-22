// ── Stage ─────────────────────────────────────────────────────────────────────
// What lies over the preview picture: the frame for cropping and for regions, and
// picking a color.

import { make } from './Dom.ts';

/** Fractions of the picture. */
export interface Rect { x: number; y: number; w: number; h: number }

export interface RectOptions {
  rect: Rect;
  /** Where the frame may be; default: the whole picture. */
  bounds?: Rect;
  /** Width divided by height, in fractions of the picture. */
  aspect?: number;
  round?: boolean;
  /** Darkens what is outside. */
  shade?: boolean;
  label: string;
  /** Called for every change. */
  change: (rect: Rect) => void;
  /** Called when the frame is let go. */
  done: () => void;
}

const HANDLES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'] as const;
const FULL: Rect = { x: 0, y: 0, w: 1, h: 1 };
const MIN = 0.03;
const clamp = (v: number, from: number, to: number) => Math.min(to, Math.max(from, v));

export class Stage {
  private box: HTMLElement | null = null;
  private options: RectOptions | null = null;
  private stopPicking: (() => void) | null = null;

  /** @param element Has exactly the size of the preview picture. */
  constructor(readonly element: HTMLElement, private canvas: HTMLCanvasElement) {}

  get showsRect(): boolean { return this.box !== null; }

  showRect(options: RectOptions): void {
    if (this.box && this.options) {
      // Keep the element (and its focus and pointer) while dragging
      this.options = options;
      this.place();
      return;
    }
    this.options = options;
    const box = this.box = make('div', 've-rect');
    box.tabIndex = 0;
    box.setAttribute('role', 'group');
    box.setAttribute('aria-label', `${options.label}. Arrow keys move it, with Shift they change its size.`);
    for (const id of HANDLES) {
      const handle = make('span', `ve-rect-handle ve-rect-${id}`);
      handle.dataset.handle = id;
      box.append(handle);
    }
    box.addEventListener('pointerdown', e => this.grab(e));
    box.addEventListener('keydown', e => this.key(e));
    this.element.append(box);
    this.place();
  }

  hideRect(): void {
    this.box?.remove();
    this.box = null;
    this.options = null;
  }

  private place(): void {
    const { box, options } = this;
    if (!box || !options) return;
    const { x, y, w, h } = options.rect;
    Object.assign(box.style, { left: `${x * 100}%`, top: `${y * 100}%`, width: `${w * 100}%`, height: `${h * 100}%` });
    box.classList.toggle('ve-rect-round', !!options.round);
    box.classList.toggle('ve-rect-shade', !!options.shade);
  }

  private set(rect: Rect): void {
    if (!this.options) return;
    this.options.rect = rect;
    this.place();
    this.options.change(rect);
  }

  private grab(e: PointerEvent): void {
    if (e.button !== 0 || !this.box || !this.options) return;
    e.preventDefault();
    e.stopPropagation();
    this.box.focus({ preventScroll: true });
    const handle = (e.target as HTMLElement).dataset.handle ?? '';
    const from = { ...this.options.rect };
    const size = this.element.getBoundingClientRect();
    const { box } = this;
    try { box.setPointerCapture(e.pointerId); } catch { /* not a real pointer */ }
    const move = (ev: PointerEvent) => {
      if (this.options) this.set(resize(from, handle, (ev.clientX - e.clientX) / size.width, (ev.clientY - e.clientY) / size.height, this.options));
    };
    const up = () => {
      box.removeEventListener('pointermove', move);
      box.removeEventListener('pointerup', up);
      box.removeEventListener('pointercancel', up);
      this.options?.done();
    };
    box.addEventListener('pointermove', move);
    box.addEventListener('pointerup', up);
    box.addEventListener('pointercancel', up);
  }

  private key(e: KeyboardEvent): void {
    const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    if (!step || !this.options) return;
    e.preventDefault();
    e.stopPropagation();
    this.set(resize(this.options.rect, e.shiftKey ? 'se' : '', step[0] * 0.01, step[1] * 0.01, this.options));
    this.options.done();
  }

  /** Lets the user click on a color of the picture (r, g, b from 0 to 1). */
  pickColor(picked: (rgb: [number, number, number]) => void, ended: () => void): void {
    this.cancelPicking();
    const layer = make('div', 've-pick');
    layer.title = 'Click the color';
    this.element.append(layer);
    this.stopPicking = () => { layer.remove(); this.stopPicking = null; ended(); };
    layer.addEventListener('pointerdown', e => {
      e.preventDefault();
      e.stopPropagation();
      const rect = this.element.getBoundingClientRect();
      const { width, height } = this.canvas;
      const x = clamp(Math.round((e.clientX - rect.left) / rect.width * width) - 2, 0, width - 5);
      const y = clamp(Math.round((e.clientY - rect.top) / rect.height * height) - 2, 0, height - 5);
      const { data } = this.canvas.getContext('2d')!.getImageData(x, y, 5, 5);
      const mean = (channel: number) => { let sum = 0; for (let i = channel; i < data.length; i += 4) sum += data[i]; return sum / 25 / 255; };
      const rgb: [number, number, number] = [mean(0), mean(1), mean(2)];
      this.cancelPicking();
      picked(rgb);
    });
  }

  get picking(): boolean { return this.stopPicking !== null; }
  cancelPicking(): void { this.stopPicking?.(); }
}

/** The frame after dragging a handle, or the whole frame if there is no handle. */
export function resize(from: Rect, handle: string, dx: number, dy: number, { bounds = FULL, aspect }: Pick<RectOptions, 'bounds' | 'aspect'>): Rect {
  const right = bounds.x + bounds.w, bottom = bounds.y + bounds.h;
  if (!handle) {
    return { ...from, x: clamp(from.x + dx, bounds.x, right - from.w), y: clamp(from.y + dy, bounds.y, bottom - from.h) };
  }
  let x0 = from.x, y0 = from.y, x1 = from.x + from.w, y1 = from.y + from.h;
  if (handle.includes('w')) x0 = clamp(x0 + dx, bounds.x, x1 - MIN);
  if (handle.includes('e')) x1 = clamp(x1 + dx, x0 + MIN, right);
  if (handle.includes('n')) y0 = clamp(y0 + dy, bounds.y, y1 - MIN);
  if (handle.includes('s')) y1 = clamp(y1 + dy, y0 + MIN, bottom);
  if (aspect) {
    const growsWithHeight = handle === 'n' || handle === 's';
    let w = growsWithHeight ? (y1 - y0) * aspect : x1 - x0, h = w / aspect;
    // The opposite side stays, so the frame can only grow as far as there is room from there
    const roomX = handle.includes('w') ? x1 - bounds.x : right - x0;
    const roomY = handle.includes('n') ? y1 - bounds.y : bottom - y0;
    const scale = Math.min(1, roomX / w, roomY / h);
    w *= scale; h *= scale;
    if (handle.includes('w')) x0 = x1 - w; else x1 = x0 + w;
    if (handle.includes('n')) y0 = y1 - h; else y1 = y0 + h;
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}
