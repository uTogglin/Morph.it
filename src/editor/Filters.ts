// ── Filters ───────────────────────────────────────────────────────────────────
// Ready-made effects. Each is one ordinary effect with a tag, so that it can be
// switched off again here and fine-tuned under the clip's "Effects".

import type { Clip, ColorCorrectParams, Effect, VignetteParams } from './types.ts';
import {
  LOOK_MODES, createBlurEffect, createColorCorrectEffect, createLookEffect, createSharpenEffect, createVignetteEffect,
} from './types.ts';

export interface FilterPreset {
  id: string;
  label: string;
  group: 'Colour' | 'Light and blur' | 'Stylised';
  create: () => Effect;
}

const color = (params: Partial<ColorCorrectParams>) => (): Effect => {
  const effect = createColorCorrectEffect();
  Object.assign(effect.params, params);
  return effect;
};
const vignette = (params: Partial<VignetteParams>) => (): Effect => {
  const effect = createVignetteEffect();
  Object.assign(effect.params, params);
  return effect;
};
const look = (name: string, amount: number) => () => createLookEffect(LOOK_MODES.indexOf(name), amount);

/** For the filters panel. Several can be combined. */
export const FILTERS: FilterPreset[] = [
  { id: 'mono', label: 'Black and white', group: 'Colour', create: color({ saturation: -1, contrast: 0.1 }) },
  { id: 'noir', label: 'Noir', group: 'Colour', create: color({ saturation: -1, contrast: 0.55, brightness: -0.05 }) },
  { id: 'sepia', label: 'Sepia', group: 'Colour', create: color({ saturation: -0.95, gainR: 1.14, gainG: 0.98, gainB: 0.74, liftR: 0.03 }) },
  { id: 'faded', label: 'Faded', group: 'Colour', create: color({ saturation: -0.3, contrast: -0.25, liftR: 0.05, liftG: 0.04, liftB: 0.07 }) },
  { id: 'sunset', label: 'Sunset', group: 'Colour', create: color({ temperature: 0.8, saturation: 0.25, gainG: 0.95 }) },
  { id: 'ice', label: 'Ice', group: 'Colour', create: color({ temperature: -0.9, saturation: -0.15, gainB: 1.12 }) },
  { id: 'cinema', label: 'Cinema', group: 'Colour', create: color({ contrast: 0.2, liftB: 0.06, liftR: -0.02, gainR: 1.08, gainB: 0.9 }) },
  { id: 'night', label: 'Night', group: 'Colour', create: color({ brightness: -0.18, temperature: -0.7, saturation: -0.35, gainB: 1.1 }) },
  { id: 'rose', label: 'Rose', group: 'Colour', create: color({ tint: 0.7, saturation: -0.1, liftR: 0.05 }) },
  { id: 'forest', label: 'Forest', group: 'Colour', create: color({ tint: -0.6, contrast: 0.12, saturation: 0.15 }) },

  { id: 'vignette', label: 'Vignette', group: 'Light and blur', create: vignette({ strength: 0.75, midpoint: 0.95, roundness: 0.8, feather: 0.9 }) },
  { id: 'spot', label: 'Dark edges', group: 'Light and blur', create: vignette({ strength: 1, midpoint: 0.8, roundness: 1, feather: 0.35 }) },
  { id: 'soft', label: 'Soft', group: 'Light and blur', create: () => createBlurEffect(6) },
  { id: 'blur', label: 'Blur', group: 'Light and blur', create: () => createBlurEffect(28) },
  { id: 'sharp', label: 'Sharp', group: 'Light and blur', create: () => createSharpenEffect(1) },

  { id: 'mirror', label: 'Mirror', group: 'Stylised', create: look('Mirror', 1) },
  { id: 'flip', label: 'Upside down', group: 'Stylised', create: look('Flip', 1) },
  { id: 'pixels', label: 'Pixels', group: 'Stylised', create: look('Pixels', 0.5) },
  { id: 'poster', label: 'Poster', group: 'Stylised', create: look('Poster', 0.75) },
  { id: 'negative', label: 'Negative', group: 'Stylised', create: look('Negative', 1) },
  { id: 'lines', label: 'Screen lines', group: 'Stylised', create: look('Lines', 0.6) },
  { id: 'kaleidoscope', label: 'Kaleidoscope', group: 'Stylised', create: look('Kaleidoscope', 0.35) },
  { id: 'sketch', label: 'Sketch', group: 'Stylised', create: look('Sketch', 1) },
];

/** For "Looks". Only one at a time. */
export const GRADES: FilterPreset[] = [
  { id: 'brighter', label: 'Brighter', group: 'Colour', create: color({ gammaR: 1.3, gammaG: 1.3, gammaB: 1.3 }) },
  { id: 'darker', label: 'Darker', group: 'Colour', create: color({ gammaR: 0.75, gammaG: 0.75, gammaB: 0.75 }) },
  { id: 'contrast', label: 'More contrast', group: 'Colour', create: color({ contrast: 0.3 }) },
  { id: 'flat', label: 'Less contrast', group: 'Colour', create: color({ contrast: -0.3 }) },
  { id: 'vivid', label: 'Vivid', group: 'Colour', create: color({ saturation: 0.5, contrast: 0.1 }) },
  { id: 'muted', label: 'Muted', group: 'Colour', create: color({ saturation: -0.4 }) },
  { id: 'warmer', label: 'Warmer', group: 'Colour', create: color({ temperature: 0.45 }) },
  { id: 'cooler', label: 'Cooler', group: 'Colour', create: color({ temperature: -0.45 }) },
  { id: 'shadows', label: 'Lift shadows', group: 'Colour', create: color({ liftR: 0.07, liftG: 0.07, liftB: 0.07, gammaR: 1.12, gammaG: 1.12, gammaB: 1.12 }) },
  { id: 'highlights', label: 'Soft highlights', group: 'Colour', create: color({ gainR: 0.86, gainG: 0.86, gainB: 0.86, gammaR: 1.15, gammaG: 1.15, gammaB: 1.15 }) },
];

export function hasPreset(clip: Clip, tag: string): boolean {
  return clip.effects.some(e => e.tag === tag);
}

export function removeEffects(clip: Clip, matches: (e: Effect) => boolean): void {
  const gone = clip.effects.filter(matches);
  clip.effects = clip.effects.filter(e => !gone.includes(e));
  clip.keyframeTracks = clip.keyframeTracks.filter(t => !gone.some(e => t.property.startsWith(`${e.id}.`)));
}

/** Adds an effect where it changes the picture itself, before the clip is moved around. */
export function addPictureEffect(clip: Clip, effect: Effect): void {
  const at = clip.effects.findIndex(e => e.kind === 'transform');
  clip.effects.splice(at < 0 ? clip.effects.length : at, 0, effect);
}

/** Switches a preset on or off. With `single`, it replaces the others of its kind. */
export function togglePreset(clip: Clip, preset: FilterPreset, kind: 'filter' | 'grade', single: boolean): void {
  const tag = `${kind}:${preset.id}`;
  const on = !hasPreset(clip, tag);
  removeEffects(clip, e => e.tag === tag || (single && !!e.tag?.startsWith(`${kind}:`)));
  if (!on) return;
  const effect = preset.create();
  effect.tag = tag;
  addPictureEffect(clip, effect);
}
