// ── KeyframeEditor ────────────────────────────────────────────────────────────
// "Advanced" of an animation: a slider for every property, the curve of one of them,
// and the settings of the chosen keyframe.

import type { Clip, InterpolationType, KeyframeTrack } from '../types.ts';
import { clipTimelineDuration } from '../types.ts';
import { evaluateTrack } from '../KeyframeEngine.ts';
import { GraphEditorPanel, type GraphView } from '../GraphEditorPanel.ts';
import { button, make, row, slider } from './Dom.ts';

export interface AnimatedProperty {
  /** As in KeyframeTrack.property. */
  property: string;
  label: string;
  min: number; max: number; step: number;
  /** The value without keyframes. */
  get: () => number;
  set: (value: number) => void;
}

export interface KeyframeTarget {
  keyframeTracks: KeyframeTrack[];
  properties: AnimatedProperty[];
  /** Seconds as the keyframes count them. */
  length: number;
  /** The playhead, as the keyframes count. */
  time: () => number;
}

interface Host {
  commit(): void;
  live(): void;
  /** Moves the playhead to a keyframe. */
  seek(time: number): void;
}

const same = (a: number, b: number) => Math.abs(a - b) < 0.004;
const CURVES: [InterpolationType, string][] = [['bezier', 'Smooth'], ['linear', 'Straight'], ['hold', 'Hold']];

export class KeyframeEditor {
  private graph: GraphEditorPanel;
  private view: GraphView = { scrollX: 0, zoom: 100, playheadTime: 0 };
  private rows = new Map<string, { set: (v: number) => void; diamond: HTMLButtonElement }>();
  private bar = make('div', 've-keyframe-bar');
  private graphPlace = make('div', 've-graph');
  private observer: ResizeObserver;

  constructor(body: HTMLElement, private target: KeyframeTarget, private host: Host, private shown: { property?: string }) {
    const list = make('div', 've-keyframe-rows');
    for (const p of target.properties) list.append(this.row(p));
    body.append(make('p', 've-hint', 'Move a slider to set a keyframe at the playhead.'), list, this.bar, this.graphPlace);
    this.graph = new GraphEditorPanel(this.graphPlace, this.view, () => { this.host.commit(); this.host.live(); this.update(); }, () => this.showBar());
    this.observer = new ResizeObserver(() => { this.fit(); this.graph.refresh(); });
    this.observer.observe(this.graphPlace);
    this.showGraph();
    this.update();
  }

  close(): void { this.observer.disconnect(); }

  private track(property: string): KeyframeTrack | undefined {
    return this.target.keyframeTracks.find(t => t.property === property);
  }

  private row(p: AnimatedProperty): HTMLElement {
    const control = slider({
      label: p.label, min: p.min, max: p.max, step: p.step, value: p.get(), key: `kf-${p.property.split('.').pop()}`,
      input: value => {
        this.put(p, value);
        this.show(p.property);
        this.host.live();
      },
    });
    const diamond = make('button', 've-diamond');
    diamond.type = 'button';
    diamond.addEventListener('click', () => {
      const track = this.track(p.property), time = this.target.time();
      const old = track?.keyframes.find(k => same(k.t, time));
      this.host.commit();
      if (track && old) this.remove(track, old.t);
      else this.put(p, track ? evaluateTrack(track, time) : p.get());
      this.host.commit();
      this.show(p.property);
      this.host.live();
    });
    this.rows.set(p.property, { set: control.set, diamond });
    const name = control.querySelector<HTMLElement>('.ve-slider-label')!;
    const show = button(p.label, () => this.show(p.property), { title: 'Show curve' });
    show.className = 've-slider-label ve-curve-name';
    show.dataset.property = p.property;
    name.replaceWith(show);
    return make('div', 've-keyframe-row', control, diamond);
  }

  /** Sets the value at the playhead. */
  private put(p: AnimatedProperty, value: number): void {
    const time = Math.min(this.target.length, Math.max(0, this.target.time()));
    let track = this.track(p.property);
    if (!track) this.target.keyframeTracks.push(track = { property: p.property, keyframes: [] });
    const old = track.keyframes.find(k => same(k.t, time));
    if (old) old.value = value;
    else {
      track.keyframes.push({ t: time, value, interpolation: 'bezier', handleIn: [0, 0], handleOut: [0, 0] });
      track.keyframes.sort((a, b) => a.t - b.t);
      // Handles a third of the way to the neighbors give an even curve
      const i = track.keyframes.findIndex(k => k.t === time), k = track.keyframes[i];
      const before = track.keyframes[i - 1], after = track.keyframes[i + 1];
      if (before) { k.handleIn = [(before.t - k.t) / 3, 0]; before.handleOut = [(k.t - before.t) / 3, before.handleOut[1]]; }
      if (after) { k.handleOut = [(after.t - k.t) / 3, 0]; after.handleIn = [(k.t - after.t) / 3, after.handleIn[1]]; }
    }
    this.update();
  }

  private remove(track: KeyframeTrack, time: number): void {
    const p = this.target.properties.find(q => q.property === track.property);
    const last = track.keyframes.length === 1 ? track.keyframes[0].value : null;
    track.keyframes = track.keyframes.filter(k => !same(k.t, time));
    if (track.keyframes.length === 0) {
      this.target.keyframeTracks.splice(this.target.keyframeTracks.indexOf(track), 1);
      if (last !== null) p?.set(last); // Stays as it was
    }
  }

  private fit(): void {
    // The list of properties inside the graph is hidden, so the curve has the full width
    const width = this.graphPlace.clientWidth;
    if (width > 0) this.view.zoom = width * 0.94 / Math.max(0.01, this.target.length);
    this.view.scrollX = -width * 0.03 / this.view.zoom;
  }

  private show(property: string): void {
    this.shown.property = property;
    this.showGraph();
  }

  private showGraph(): void {
    const property = this.rows.has(this.shown.property ?? '') ? this.shown.property!
      : this.target.properties.find(p => this.track(p.property))?.property ?? this.target.properties[0].property;
    this.shown.property = property;
    this.fit();
    if (this.graph.property !== property || !this.graph.visible) {
      this.graph.show({ keyframeTracks: this.target.keyframeTracks } as unknown as Clip, property);
    }
    for (const b of this.graphPlace.parentElement?.querySelectorAll<HTMLElement>('.ve-curve-name') ?? []) {
      b.setAttribute('aria-pressed', String(b.dataset.property === property));
    }
    this.update();
    this.showBar();
  }

  /** The playhead moved, or a value changed. */
  update(): void {
    const time = this.view.playheadTime = this.target.time();
    for (const p of this.target.properties) {
      const track = this.track(p.property), view = this.rows.get(p.property);
      if (!view) continue;
      const on = !!track?.keyframes.some(k => same(k.t, time));
      view.set(track?.keyframes.length ? evaluateTrack(track, time) : p.get());
      view.diamond.classList.toggle('ve-has', !!track);
      view.diamond.setAttribute('aria-pressed', String(on));
      view.diamond.title = on ? 'Remove keyframe' : 'Add keyframe';
      view.diamond.setAttribute('aria-label', `${view.diamond.title}: ${p.label}`);
    }
    this.graph?.refresh();
  }

  private showBar(): void {
    const track = this.track(this.graph?.property ?? '');
    if (!track) { this.bar.replaceChildren(); return; }
    const step = (direction: number) => {
      const time = this.target.time();
      const all = track.keyframes.filter(k => direction > 0 ? k.t > time + 0.004 : k.t < time - 0.004);
      const next = direction > 0 ? all[0] : all[all.length - 1];
      if (!next) return;
      this.graph.select(next);
      this.host.seek(next.t);
      this.showBar();
    };
    const selected = this.graph.selected;
    const parts: HTMLElement[] = [
      button('', () => step(-1), { name: 'previous', title: 'Previous keyframe' }),
      button('', () => step(1), { name: 'next', title: 'Next keyframe' }),
    ];
    if (selected) {
      const curve = make('select', 've-select');
      curve.setAttribute('aria-label', 'Curve after this keyframe');
      for (const [id, label] of CURVES) curve.add(new Option(label, id, false, id === selected.interpolation));
      curve.addEventListener('change', () => {
        this.host.commit();
        selected.interpolation = curve.value as InterpolationType;
        this.host.commit();
        this.host.live();
        this.graph.refresh();
      });
      parts.push(curve, button('Delete keyframe', () => {
        this.host.commit();
        this.remove(track, selected.t);
        this.host.commit();
        this.graph.select(null);
        this.showGraph();
        this.host.live();
      }));
    } else parts.push(make('span', 've-hint', 'Click a keyframe to change its curve.'));
    this.bar.replaceChildren(row(...parts));
  }
}

/** Seconds of the source file that a clip shows, which is how its keyframes count. */
export const keyframeLength = (clip: Clip): number => clipTimelineDuration(clip) * Math.abs(clip.speed);
