// ── Curve ─────────────────────────────────────────────────────────────────────
// How a value changes over time: its keyframes can be dragged, and the handles of the chosen
// one bend the curve.

import type { InterpolationType, Keyframe } from '../types.ts';
import { evaluateTrack } from '../KeyframeEngine.ts';
import { button, hint, make, pick } from './Dom.ts';
import { NEAR, putKey, removeKey, trackOf, valueOf, type KeyHost, type KeyTarget, type Prop } from './Keyed.ts';

const CURVES: [InterpolationType, string][] = [['bezier', 'Smooth'], ['linear', 'Straight'], ['hold', 'Hold']];
const H = 170, LEFT = 58, RIGHT = 22, TOP = 18, BOTTOM = 28;
const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));
const tidy = (v: number) => Math.round(v * 10) / 10;

export class Curve {
  private place = make('div', 'v-gw');
  private bar = make('div', 'v-cb');
  private chosen: Keyframe | null = null;
  private dragging = false;
  private observer = new ResizeObserver(() => this.draw());
  /** The range of values, which stays while something is dragged. */
  private range = { lo: 0, hi: 1 };

  constructor(body: HTMLElement, private prop: Prop, private target: KeyTarget, private host: KeyHost & { seek(time: number): void }) {
    body.append(this.place, this.bar);
    this.place.addEventListener('pointerdown', e => this.down(e));
    this.place.addEventListener('dblclick', e => {
      if ((e.target as Element).closest('[data-k]')) return;
      this.host.commit();
      const time = clamp(this.point(e).t, 0, this.target.length);
      putKey(this.prop, { ...this.target, time: () => time }, trackOf(this.prop, this.target) ? evaluateTrack(trackOf(this.prop, this.target)!, time) : this.prop.get());
      this.chosen = this.keys.find(k => k.t === time) ?? null;
      this.changed();
    });
    this.place.addEventListener('keydown', e => this.key(e));
    this.observer.observe(this.place);
    this.chosen = this.keys.find(k => Math.abs(k.t - target.time()) < NEAR) ?? null;
    this.draw();
    this.showBar();
  }

  close(): void { this.observer.disconnect(); }
  update(): void { if (!this.dragging) this.draw(); }

  private get keys(): Keyframe[] { return trackOf(this.prop, this.target)?.keyframes ?? []; }

  private changed(): void {
    this.host.commit();
    this.host.live();
    this.draw();
    this.showBar();
  }

  // ── Drawing ─────────────────────────────────────────────────────────────────

  private get width(): number { return Math.max(260, this.place.clientWidth); }
  private x(t: number): number { return LEFT + t / Math.max(0.01, this.target.length) * (this.width - LEFT - RIGHT); }
  private y(v: number): number { const { lo, hi } = this.range; return TOP + (hi - v) / (hi - lo) * (H - TOP - BOTTOM); }
  private point(e: MouseEvent): { t: number; v: number } {
    const rect = this.place.getBoundingClientRect(), { lo, hi } = this.range;
    return {
      t: (e.clientX - rect.left - LEFT) / (this.width - LEFT - RIGHT) * this.target.length,
      v: hi - (e.clientY - rect.top - TOP) / (H - TOP - BOTTOM) * (hi - lo),
    };
  }

  private draw(): void {
    const { keys, prop, width: W } = this;
    const from = prop.scale?.from ?? ((v: number) => v);
    const label = (v: number) => prop.show(from(v));
    const values = keys.length ? keys.map(k => k.value) : [prop.get()];
    const low = Math.min(...values), high = Math.max(...values);
    if (!this.dragging) {
      // A flat line gets some room above and below, so that it can be bent
      const room = Math.max((high - low) * 0.22, (prop.max - prop.min) * 0.02);
      this.range = { lo: low - room, hi: high + room };
    }
    const base = this.y(this.range.lo) + 0.5;
    const lines = [...new Set([low, (low < 0 && high > 0) ? 0 : (low + high) / 2, high])].filter((v, i, all) => !i || Math.abs(this.y(v) - this.y(all[i - 1])) > 16);
    const step = [0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 30, 60, 120, 300, 600, 1800].find(s => s / Math.max(0.01, this.target.length) * (W - LEFT - RIGHT) > 52) ?? 3600;
    let path = '', extra = '';
    keys.forEach((k, i) => {
      const next = keys[i + 1], X = this.x(k.t), Y = this.y(k.value);
      if (!i) path = `M${LEFT} ${Y}H${X}`;
      if (!next) { path += `H${W - RIGHT}`; return; }
      if (k.interpolation === 'hold') path += `H${this.x(next.t)}V${this.y(next.value)}`;
      else if (k.interpolation === 'linear') path += `L${this.x(next.t)} ${this.y(next.value)}`;
      else {
        const dt = next.t - k.t;
        path += `C${this.x(k.t + clamp(k.handleOut[0], 0, dt))} ${this.y(k.value + k.handleOut[1])} ${this.x(next.t + clamp(next.handleIn[0], -dt, 0))} ${this.y(next.value + next.handleIn[1])} ${this.x(next.t)} ${this.y(next.value)}`;
      }
    });
    if (!keys.length) path = `M${LEFT} ${this.y(values[0])}H${W - RIGHT}`;
    const { chosen } = this, at = chosen ? keys.indexOf(chosen) : -1;
    if (chosen && at >= 0) {
      const handle = (which: 'in' | 'out', [dt, dv]: [number, number]) => {
        const hx = this.x(chosen.t + dt), hy = this.y(chosen.value + dv);
        extra += `<path class="hl" d="M${this.x(chosen.t)} ${this.y(chosen.value)}L${hx} ${hy}"/><circle class="hc" cx="${hx}" cy="${hy}" r="5"/><circle data-k="${at}" data-handle="${which}" cx="${hx}" cy="${hy}" r="14" fill="transparent"/>`;
      };
      if (keys[at - 1]?.interpolation === 'bezier') handle('in', chosen.handleIn);
      if (keys[at + 1] && chosen.interpolation === 'bezier') handle('out', chosen.handleOut);
    }
    const focused = (document.activeElement as Element | null)?.closest?.('.v-gw [data-k]')?.getAttribute('data-k');
    this.place.innerHTML = `<svg width="${W}" height="${H}" role="group" aria-label="Curve of ${prop.label} over time">` +
      lines.map(v => `<path class="gl" d="M${LEFT} ${this.y(v)}H${W - RIGHT}"/><text x="${LEFT - 9}" y="${this.y(v) + 4.5}" text-anchor="end">${label(v)}</text>`).join('') +
      Array.from({ length: Math.floor(this.target.length / step + 1e-6) + 1 }, (_, i) => `<text x="${this.x(i * step)}" y="${H - 7}" text-anchor="middle">${tidy(i * step)} s</text>`).join('') +
      `<path class="pl" d="M${this.x(clamp(this.target.time(), 0, this.target.length))} 6V${base}"/><path class="cu" d="${path}"/>` +
      keys.map((k, i) => {
        const X = this.x(k.t), Y = this.y(k.value);
        return `<g data-k="${i}" tabindex="0" role="button" aria-label="Keyframe at ${k.t.toFixed(2)} seconds: ${label(k.value)}. Arrow keys move it."><circle cx="${X}" cy="${Y}" r="16" fill="transparent"/><path class="kp${k === chosen ? ' on' : ''}" d="M${X} ${Y - 7}l7 7-7 7-7-7z"/></g>`;
      }).join('') + extra +
      (chosen && at >= 0 ? `<text class="now" x="${W - RIGHT}" y="${H - BOTTOM - 6}" text-anchor="end">${chosen.t.toFixed(1)} s: ${label(chosen.value)}</text>` : '') + '</svg>';
    if (focused) this.place.querySelector<SVGElement>(`g[data-k="${focused}"]`)?.focus({ preventScroll: true });
  }

  // ── Input ───────────────────────────────────────────────────────────────────

  private down(e: PointerEvent): void {
    const hit = (e.target as Element).closest<SVGElement>('[data-k]');
    if (e.button !== 0) return;
    if (!hit) {
      const seek = (ev: PointerEvent) => this.host.seek(clamp(this.point(ev).t, 0, this.target.length));
      seek(e);
      this.follow(e, seek, () => {});
      return;
    }
    e.preventDefault();
    const { keys } = this, i = Number(hit.dataset.k), k = keys[i], side = hit.dataset.handle;
    this.chosen = k;
    this.host.commit();
    const from = this.point(e), start = { t: k.t, v: k.value };
    let moved = false;
    this.dragging = true;
    this.draw();
    this.showBar();
    this.place.querySelector<SVGElement>(`g[data-k="${i}"]`)?.focus({ preventScroll: true });
    const { min, max, scale } = this.prop, to = scale?.to ?? ((v: number) => v);
    this.follow(e, ev => {
      const { t, v } = this.point(ev);
      if (!moved && Math.hypot(ev.clientX - e.clientX, ev.clientY - e.clientY) < 3) return;
      moved = true;
      if (side === 'in') k.handleIn = [clamp(t - k.t, (keys[i - 1]?.t ?? 0) - k.t, 0), v - k.value];
      else if (side === 'out') k.handleOut = [clamp(t - k.t, 0, (keys[i + 1]?.t ?? this.target.length) - k.t), v - k.value];
      else {
        k.t = clamp(start.t + t - from.t, i ? keys[i - 1].t + 0.02 : 0, keys[i + 1] ? keys[i + 1].t - 0.02 : this.target.length);
        k.value = clamp(start.v + v - from.v, to(min), to(max));
        this.twin();
      }
      this.draw();
      this.host.live();
    }, () => { this.dragging = false; if (moved) this.changed(); else { this.host.seek(k.t); this.draw(); } });
  }

  /** The value that goes along gets the same keyframes. */
  private twin(): void {
    const { twin } = this.prop;
    const other = twin && trackOf(twin, this.target);
    if (other) other.keyframes = structuredClone(this.keys);
  }

  private follow(e: PointerEvent, move: (e: PointerEvent) => void, end: () => void): void {
    const { place } = this;
    try { place.setPointerCapture(e.pointerId); } catch { /* not a real pointer */ }
    const done = () => {
      place.removeEventListener('pointermove', move);
      for (const type of ['pointerup', 'pointercancel']) place.removeEventListener(type, done);
      end();
    };
    place.addEventListener('pointermove', move);
    for (const type of ['pointerup', 'pointercancel']) place.addEventListener(type, done);
  }

  private key(e: KeyboardEvent): void {
    const g = (e.target as Element).closest<SVGElement>('g[data-k]');
    if (!g) return;
    const { keys } = this, i = Number(g.dataset.k), k = keys[i];
    const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] }[e.key];
    if (step) {
      this.host.commit();
      k.t = clamp(k.t + step[0] / 30, i ? keys[i - 1].t + 0.02 : 0, keys[i + 1] ? keys[i + 1].t - 0.02 : this.target.length);
      k.value += step[1] * (this.range.hi - this.range.lo) / 50;
    } else if (e.key === 'Delete' || e.key === 'Backspace') { this.remove(k); e.preventDefault(); e.stopPropagation(); return; }
    else if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    e.stopPropagation();
    this.chosen = k;
    this.twin();
    if (step) this.changed(); else { this.host.seek(k.t); this.draw(); this.showBar(); }
  }

  private remove(k: Keyframe): void {
    const i = this.keys.indexOf(k);
    this.host.commit();
    removeKey(this.prop, this.target, k.t);
    this.chosen = this.keys[Math.max(0, i - 1)] ?? null;
    this.changed();
  }

  // ── Buttons ─────────────────────────────────────────────────────────────────

  private showBar(): void {
    const { keys } = this, chosen = this.chosen && keys.includes(this.chosen) ? this.chosen : null;
    const go = (direction: number) => {
      const time = chosen?.t ?? this.target.time();
      const next = direction > 0 ? keys.find(k => k.t > time + NEAR) : keys.filter(k => k.t < time - NEAR).at(-1);
      if (!next) return;
      this.chosen = next;
      this.host.seek(next.t);
      this.draw();
      this.showBar();
      this.bar.querySelector<HTMLElement>(`[data-key="b-${direction > 0 ? 'Next' : 'Previous'} keyframe"]`)?.focus({ preventScroll: true });
    };
    const className = 'st-b';
    this.bar.replaceChildren(
      button('', () => go(-1), { name: 'prev', title: 'Previous keyframe', className, disabled: !keys.length }),
      button('', () => go(1), { name: 'next', title: 'Next keyframe', className, disabled: !keys.length }),
      ...(chosen ? [
        pick('Curve after this keyframe', CURVES, chosen.interpolation, v => {
          this.host.commit();
          chosen.interpolation = v;
          this.twin();
          this.changed();
          this.bar.querySelector<HTMLElement>('[aria-checked="true"]')?.focus({ preventScroll: true });
        }),
        button('', () => this.remove(chosen), { name: 'bin', title: 'Delete keyframe', className }),
      ] : [keys.length ? hint('Choose a keyframe to change its curve.') : button('Add a keyframe here', () => {
        this.host.commit();
        putKey(this.prop, this.target, valueOf(this.prop, this.target));
        this.chosen = this.keys[0] ?? null;
        this.changed();
      }, { name: 'dia', className })]),
    );
  }
}
