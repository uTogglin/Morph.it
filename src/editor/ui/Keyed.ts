// ── Keyed ─────────────────────────────────────────────────────────────────────
// A slider whose value can change over time: it shows the value at the playhead, and the
// diamond beside it adds or removes a keyframe there.

import type { Clip, Effect, InterpolationType, KeyframeTrack } from '../types.ts';
import type { TextClip } from '../TextClip.ts';
import { clipTimelineDuration } from '../types.ts';
import { evaluateTrack } from '../KeyframeEngine.ts';
import { keyframeTime } from '../Compositor.ts';
import type { Editor } from './Editor.ts';
import { icon } from '../../pages/video/icons.ts';
import { make, slider } from './Dom.ts';

export interface Prop {
  /** Name of the value, the same for every clip. */
  id: string;
  label: string;
  min: number; max: number; step: number;
  show: (v: number) => string;
  /** The value without keyframes, or its neutral one if there is no effect yet. */
  get: () => number;
  set: (value: number) => void;
  /** As in KeyframeTrack.property. Undefined while there is no effect. */
  property: () => string | undefined;
  /** Makes the effect if there is none. */
  ensure?: () => void;
  /** From the stored value to the one on the slider and back, if they differ. */
  scale?: { from: (stored: number) => number; to: (shown: number) => number };
  /** A second value that always gets the same. */
  twin?: Prop;
}

export interface KeyTarget {
  /** Asked for every time, since presets replace the list. */
  tracks: () => KeyframeTrack[];
  drop: (track: KeyframeTrack) => void;
  /** Seconds, as the keyframes count them. */
  length: number;
  /** The playhead, as the keyframes count. */
  time: () => number;
  curve: InterpolationType;
  /** Moving a slider sets a keyframe, also if there was none. */
  always: boolean;
}

export interface KeyHost { commit(): void; live(): void }

export const NEAR = 0.004;
export const keyAt = (track: KeyframeTrack | undefined, time: number) => track?.keyframes.find(k => Math.abs(k.t - time) < NEAR);

export function trackOf(prop: Prop, target: KeyTarget): KeyframeTrack | undefined {
  const property = prop.property();
  return property === undefined ? undefined : target.tracks().find(t => t.property === property);
}

export function valueOf(prop: Prop, target: KeyTarget): number {
  const track = trackOf(prop, target);
  return track?.keyframes.length ? evaluateTrack(track, target.time()) : prop.get();
}

const within = (target: KeyTarget) => Math.min(target.length, Math.max(0, target.time()));

/** Sets the value at the playhead. */
export function putKey(prop: Prop, target: KeyTarget, value: number): void {
  prop.ensure?.();
  let track = trackOf(prop, target);
  const time = within(target);
  if (!track) target.tracks().push(track = { property: prop.property()!, keyframes: [] });
  const old = keyAt(track, time);
  if (old) old.value = value;
  else {
    const all = track.keyframes;
    all.push({ t: time, value, interpolation: target.curve, handleIn: [0, 0], handleOut: [0, 0] });
    all.sort((a, b) => a.t - b.t);
    if (target.curve === 'bezier') {
      // Handles a third of the way to the neighbours give an even curve
      const i = all.findIndex(k => k.t === time), k = all[i], before = all[i - 1], after = all[i + 1];
      if (before) { k.handleIn = [(before.t - k.t) / 3, 0]; before.handleOut = [(k.t - before.t) / 3, before.handleOut[1]]; }
      if (after) { k.handleOut = [(after.t - k.t) / 3, 0]; after.handleIn = [(k.t - after.t) / 3, after.handleIn[1]]; }
    }
  }
  if (prop.twin) putKey(prop.twin, target, value);
}

export function removeKey(prop: Prop, target: KeyTarget, time: number): void {
  const track = trackOf(prop, target), old = keyAt(track, time);
  if (track && old) {
    track.keyframes = track.keyframes.filter(k => k !== old);
    if (track.keyframes.length === 0) {
      target.drop(track);
      prop.set(old.value); // Stays as it was
    }
  }
  if (prop.twin) removeKey(prop.twin, target, time);
}

function setValue(prop: Prop, target: KeyTarget, value: number): void {
  if (target.always || trackOf(prop, target)) { putKey(prop, target, value); return; }
  prop.ensure?.();
  prop.set(value);
  prop.twin?.set(value);
}

export interface Keyed { el: HTMLElement; update: () => void }

/** @param onCurve Makes the name a button that shows the curve. */
export function keyed(prop: Prop, target: KeyTarget, host: KeyHost, onCurve?: () => void): Keyed {
  const from = prop.scale?.from ?? (v => v), to = prop.scale?.to ?? (v => v);
  const control = slider({
    label: prop.label, min: prop.min, max: prop.max, step: prop.step, value: from(valueOf(prop, target)), show: prop.show, key: `kf-${prop.id}`,
    input: v => { setValue(prop, target, to(v)); mark(); host.live(); },
  });
  const diamond = make('button', 'v-kf');
  diamond.type = 'button';
  diamond.innerHTML = icon('dia');
  diamond.dataset.key = `dia-${prop.id}`;
  diamond.addEventListener('click', () => {
    host.commit();
    const time = target.time();
    if (keyAt(trackOf(prop, target), time)) removeKey(prop, target, time);
    else putKey(prop, target, valueOf(prop, target));
    host.commit();
    mark();
    host.live();
  });
  control.head.append(diamond);
  if (onCurve) {
    const name = make('button', 'v-cv', prop.label);
    name.type = 'button';
    name.title = 'Show its curve';
    name.dataset.key = `curve-${prop.id}`;
    name.addEventListener('click', onCurve);
    control.head.querySelector('label')!.replaceWith(name);
    control.range.setAttribute('aria-label', prop.label);
  }
  const mark = () => {
    const track = trackOf(prop, target), on = !!keyAt(track, target.time());
    diamond.classList.toggle('has', !!track?.keyframes.length);
    diamond.setAttribute('aria-pressed', String(on));
    diamond.title = on ? 'Remove the keyframe here' : 'Add a keyframe here';
    diamond.setAttribute('aria-label', `${on ? 'Remove' : 'Add'} keyframe: ${prop.label}`);
  };
  mark();
  return { el: control, update: () => { control.set(from(valueOf(prop, target))); mark(); } };
}

// ── Values of clips and effects ───────────────────────────────────────────────

const dropFrom = (owner: { keyframeTracks: KeyframeTrack[] }) => (track: KeyframeTrack) => { owner.keyframeTracks = owner.keyframeTracks.filter(t => t !== track); };

/** Keyframes of a clip count in the time of its file. */
export function clipKeys(editor: Editor, clip: Clip, curve: InterpolationType = 'linear', always = false): KeyTarget {
  return {
    tracks: () => clip.keyframeTracks, drop: dropFrom(clip), curve, always,
    length: clipTimelineDuration(clip) * Math.abs(clip.speed), time: () => keyframeTime(clip, editor.engine.time),
  };
}

export function textKeys(editor: Editor, text: TextClip): KeyTarget {
  return {
    tracks: () => text.keyframeTracks, drop: dropFrom(text), curve: 'bezier', always: true,
    length: text.duration, time: () => editor.engine.time - text.timelineStart,
  };
}

/** The moment on the timeline of a time in the keyframes. */
export const clipMoment = (clip: Clip, t: number) => clip.timelineStart + t / Math.abs(clip.speed);

export type Range = [id: string, label: string, min: number, max: number, step: number, show: (v: number) => string];

/** A value of an effect. `neutral` is what it is while there is no effect. */
export function param([id, label, min, max, step, show]: Range, find: () => Effect | undefined, more: Partial<Prop> & { neutral?: number } = {}): Prop {
  const params = () => find()?.params as unknown as Record<string, number> | undefined;
  const { neutral = 0, ...rest } = more;
  return {
    id, label, min, max, step, show,
    get: () => params()?.[id] ?? neutral,
    set: v => { const p = params(); if (p) p[id] = v; },
    property: () => { const effect = find(); return effect && `${effect.id}.${id}`; },
    ...rest,
  };
}
