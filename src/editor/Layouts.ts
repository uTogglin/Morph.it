// ── Layouts ───────────────────────────────────────────────────────────────────
// Places for a clip that is shown over another one ("picture in picture").

import type { Clip, Effect, TransformParams } from './types.ts';
import { createTransformEffect } from './types.ts';
import { removeEffects } from './Filters.ts';

export interface Layout { id: string; label: string; x: number; y: number; scale: number }

/** x and y are fractions of the frame, from the middle. */
export const LAYOUTS: Layout[] = [
  { id: 'top-left', label: 'Top left', x: -0.31, y: -0.31, scale: 0.32 },
  { id: 'top-right', label: 'Top right', x: 0.31, y: -0.31, scale: 0.32 },
  { id: 'bottom-left', label: 'Bottom left', x: -0.31, y: 0.31, scale: 0.32 },
  { id: 'bottom-right', label: 'Bottom right', x: 0.31, y: 0.31, scale: 0.32 },
  { id: 'left', label: 'Left half', x: -0.25, y: 0, scale: 0.5 },
  { id: 'right', label: 'Right half', x: 0.25, y: 0, scale: 0.5 },
  { id: 'center', label: 'Center', x: 0, y: 0, scale: 0.6 },
];

export function layoutEffect(clip: Clip): Effect | undefined {
  return clip.effects.find(e => e.tag?.startsWith('layout:'));
}

export function removeLayout(clip: Clip): void {
  removeEffects(clip, e => !!e.tag?.startsWith('layout:'));
}

export function applyLayout(clip: Clip, id: string, width: number, height: number): void {
  const layout = LAYOUTS.find(l => l.id === id);
  if (!layout) return;
  const effect = layoutEffect(clip) ?? createTransformEffect();
  effect.tag = `layout:${id}`;
  const params = effect.params as TransformParams;
  Object.assign(params, { x: layout.x * width, y: layout.y * height, scaleX: layout.scale, scaleY: layout.scale });
  if (clip.effects.includes(effect)) return;
  // After pan and zoom, which moves within the picture; before the animation, which moves all of it
  const animation = clip.effects.findIndex(e => e.tag?.startsWith('anim:'));
  clip.effects.splice(animation < 0 ? clip.effects.length : animation, 0, effect);
}
