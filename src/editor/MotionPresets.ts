// ── MotionPresets ─────────────────────────────────────────────────────────────
// Ready-made movements, written as ordinary keyframes: on a transform effect of a
// video clip, or on a title or sticker itself. "Advanced" can change every one.
// Pure functions without browser APIs.

import type { Clip, Effect, Keyframe, KeyframeTrack } from './types.ts';
import { createTransformEffect } from './types.ts';
import type { TextClip } from './TextClip.ts';

/** Values by time. x and y are fractions of the frame, `scale` and `opacity` factors, `rotation` degrees. */
interface Motion {
  x?: Point[]; y?: Point[]; scale?: Point[]; rotation?: Point[]; opacity?: Point[];
}
/** Seconds, value. */
type Point = [number, number];

export interface MotionPreset {
  id: string;
  label: string;
  /** SVG content for the tile, on a 135 × 75 canvas. */
  icon: string;
  /** @param d Length in seconds. */
  motion: (d: number) => Motion;
}

/** How long something takes to come in or go out. */
const edge = (d: number) => Math.min(1, d * 0.4);
const range = (n: number) => Array.from({ length: n + 1 }, (_, i) => i / n);
const along = (d: number, n: number, f: (u: number) => number): Point[] => range(n).map(u => [u * d, f(u)]);

// ── Tile drawings ─────────────────────────────────────────────────────────────

const box = (x = 53, y = 28, w = 29, h = 18) => `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="1" class="b"/>`;
const arrow = (x: number, y: number, dx: number, dy: number, length = 16) => {
  const ex = x + dx * length, ey = y + dy * length;
  const wing = (s: number) => `${ex - dx * 5 + dy * 5 * s} ${ey - dy * 5 + dx * 5 * s}`;
  return `<path d="M${x} ${y}L${ex - dx * 7} ${ey - dy * 7}" stroke-dasharray="2 2.6"/>` +
    `<path d="M${ex - dx * 7} ${ey - dy * 7}L${ex} ${ey}M${wing(1)}L${ex} ${ey}L${wing(-1)}"/>`;
};
const path = (d: string) => `<path d="${d}"/>`;
const turned = `<g transform="rotate(-45 67 38)">${box(53, 28, 28, 20)}<rect x="64" y="34" width="6" height="8" rx="1" class="f"/></g>`;
const center = `${box()}<rect x="63.5" y="34.5" width="8" height="5" rx="1" class="f"/>`;

export const ANIMATIONS: MotionPreset[] = [
  { id: 'slide-down', label: 'In from above', icon: box() + arrow(67.5, 5, 0, 1, 19), motion: d => ({ y: [[0, -1], [edge(d), 0]] }) },
  { id: 'upward', label: 'Out at the top', icon: box() + arrow(67.5, 25, 0, -1, 19), motion: d => ({ y: [[d - edge(d), 0], [d, -1]] }) },
  { id: 'slide-up', label: 'In from below', icon: box() + arrow(67.5, 70, 0, -1, 19), motion: d => ({ y: [[0, 1], [edge(d), 0]] }) },
  { id: 'drop', label: 'Drop through', icon: arrow(67.5, 12, 0, 1, 31) + arrow(67.5, 48, 0, 1, 18),
    motion: d => ({ y: [[0, -1], [edge(d), 0], [d - edge(d), 0], [d, 1]] }) },
  { id: 'snake', label: 'Snake', icon: path('M1 67C16 45 27 33 40 41C54 49 64 66 78 54C92 41 100 38 124 38M118 32L125 38L118 44'),
    motion: d => ({ x: [[0, -0.75], [d, 0.75]], y: along(d, 6, u => 0.2 * Math.sin(u * 3 * Math.PI)), scale: [[0, 0.5]] }) },
  { id: 'pause', label: 'Pause', icon: arrow(38, 37, 1, 0, 21) + arrow(77, 37, 1, 0, 21) + '<path d="M64.5 30V44M71 30V44" stroke-width="3.5"/>',
    motion: d => ({ x: [[0, -1], [d * 0.3, 0], [d * 0.7, 0], [d, 1]] }) },
  { id: 'balloon', label: 'Balloon', icon: path('M60 75C62 58 85 60 85 46C85 32 69 32 69 12M63.5 18L69 11L75 18'),
    motion: d => ({ y: [[0, 0.8], [d, -0.8]], x: along(d, 4, u => 0.12 * Math.sin(u * 2 * Math.PI)), scale: [[0, 0.5]] }) },
  { id: 'loop', label: 'Loop', icon: path('M0 60H52C76 60 82 50 82 40A12 12 0 1 0 58 40C58 50 66 60 90 60H128M122 54L129 60L122 66'),
    motion: d => loops(d, 1) },
  { id: 'hill', label: 'Hill', icon: path('M0 62C35 15 85 12 124 59M124 50V60L114 58'),
    motion: d => ({ x: [[0, -0.75], [d, 0.75]], y: along(d, 2, u => 0.45 - 2.8 * u * (1 - u)), scale: [[0, 0.5]] }) },
  { id: 'tumble-weed', label: 'Tumbleweed',
    icon: path('M0 60H34C56 60 62 50 62 40A11 11 0 1 0 40 40C40 50 48 60 66 60C88 60 94 50 94 40A11 11 0 1 0 72 40C72 50 80 60 100 60H128M122 54L129 60L122 66'),
    motion: d => ({ ...loops(d, 2), rotation: [[0, 0], [d, 1080]], scale: [[0, 0.35]] }) },
  { id: 'vortex-in', label: 'Spin in', icon: turned + path('M37 52C26 36 34 18 57 24M51 17L58 25L49 28') + path('M97 24C109 42 100 60 78 53M84 60L77 52L86 49'),
    motion: d => ({ scale: [[0, 0], [edge(d), 1]], rotation: [[0, -540], [edge(d), 0]], opacity: [[0, 0], [edge(d) / 2, 1]] }) },
  { id: 'vortex-out', label: 'Spin out', icon: turned + path('M60 24C50 8 68 2 80 11M73 12L81 12L80 4') + path('M76 52C86 67 68 74 56 66M63 64L55 65L56 72'),
    motion: d => ({ scale: [[d - edge(d), 1], [d, 0]], rotation: [[d - edge(d), 0], [d, 540]], opacity: [[d - edge(d) / 2, 1], [d, 0]] }) },
  { id: 'zoom-in', label: 'Grow', icon: center + arrow(67.5, 25, 0, -1, 18) + arrow(67.5, 49, 0, 1, 18) + arrow(50, 37, -1, 0, 20) + arrow(85, 37, 1, 0, 20),
    motion: d => ({ scale: [[0, 0], [edge(d), 1]] }) },
  { id: 'zoom-out', label: 'Shrink', icon: center + arrow(67.5, 6, 0, 1, 18) + arrow(67.5, 69, 0, -1, 18) + arrow(29, 37, 1, 0, 20) + arrow(106, 37, -1, 0, 20),
    motion: d => ({ scale: [[d - edge(d), 1], [d, 0]] }) },
  { id: 'fade-in', label: 'Fade in', icon: `<g opacity=".5">${box(50, 31)}</g>${box()}`, motion: d => ({ opacity: [[0, 0], [edge(d), 1]] }) },
  { id: 'fade-out', label: 'Fade out', icon: `${box()}<g opacity=".5">${box(56, 25)}</g>`, motion: d => ({ opacity: [[d - edge(d), 1], [d, 0]] }) },
  { id: 'fade-both', label: 'Fade in and out', icon: `<g opacity=".5">${box(47, 34)}${box(59, 22)}</g>${box()}`,
    motion: d => ({ opacity: [[0, 0], [edge(d), 1], [d - edge(d), 1], [d, 0]] }) },
  { id: 'slide-right', label: 'In from the left', icon: box() + arrow(29, 37, 1, 0, 19), motion: d => ({ x: [[0, -1], [edge(d), 0]] }) },
  { id: 'slide-left', label: 'In from the right', icon: box() + arrow(106, 37, -1, 0, 19), motion: d => ({ x: [[0, 1], [edge(d), 0]] }) },
];

/** Crosses the frame with full circles on the way. */
function loops(d: number, count: number): Motion {
  const size = 0.17, n = 8 * count;
  // A third of the way before the circles, a third after
  const at = (u: number) => Math.min(1, Math.max(0, (u - 0.25) / 0.5));
  const turn = (u: number) => at(u) * count * 2 * Math.PI;
  const points = [0, ...range(n).map(u => 0.25 + u * 0.5), 1];
  return {
    x: points.map((u): Point => [u * d, -0.8 + 1.6 * u + size * 0.8 * Math.sin(turn(u))]),
    y: points.map((u): Point => [u * d, 0.2 - size * (1 - Math.cos(turn(u)))]),
    scale: [[0, 0.4]],
  };
}

const frame = (x: number, y: number, w: number, h: number, dashed = false) =>
  `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="1.5" ${dashed ? 'stroke-dasharray="3 3"' : ''}/>`;

/** Slow camera movements that never show the edge of the picture. */
export const PANS: MotionPreset[] = [
  { id: 'zoom-in', label: 'Zoom in', icon: frame(12, 9, 111, 57, true) + frame(38, 22, 59, 31) + arrow(16, 12, 0.87, 0.5, 20) + arrow(119, 63, -0.87, -0.5, 20),
    motion: d => ({ scale: [[0, 1], [d, 1.4]] }) },
  { id: 'zoom-out', label: 'Zoom out', icon: frame(12, 9, 111, 57) + frame(38, 22, 59, 31, true) + arrow(35, 21, -0.87, -0.5, 20) + arrow(100, 54, 0.87, 0.5, 20),
    motion: d => ({ scale: [[0, 1.4], [d, 1]] }) },
  { id: 'left', label: 'Pan left', icon: frame(66, 15, 55, 45, true) + frame(14, 15, 55, 45) + arrow(88, 37, -1, 0, 42),
    motion: d => ({ scale: [[0, 1.3]], x: [[0, -0.15], [d, 0.15]] }) },
  { id: 'right', label: 'Pan right', icon: frame(14, 15, 55, 45, true) + frame(66, 15, 55, 45) + arrow(47, 37, 1, 0, 42),
    motion: d => ({ scale: [[0, 1.3]], x: [[0, 0.15], [d, -0.15]] }) },
  { id: 'up', label: 'Pan up', icon: frame(32, 34, 71, 34, true) + frame(32, 7, 71, 34) + arrow(67.5, 56, 0, -1, 36),
    motion: d => ({ scale: [[0, 1.3]], y: [[0, -0.15], [d, 0.15]] }) },
  { id: 'down', label: 'Pan down', icon: frame(32, 7, 71, 34, true) + frame(32, 34, 71, 34) + arrow(67.5, 19, 0, 1, 36),
    motion: d => ({ scale: [[0, 1.3]], y: [[0, 0.15], [d, -0.15]] }) },
  { id: 'corner', label: 'To the corner', icon: frame(12, 9, 111, 57, true) + frame(66, 9, 57, 30) + arrow(42, 50, 0.87, -0.5, 34),
    motion: d => ({ scale: [[0, 1], [d, 1.6]], x: [[0, 0], [d, -0.3]], y: [[0, 0], [d, 0.3]] }) },
];

// ── Applying ──────────────────────────────────────────────────────────────────

/** Keyframes on a smooth curve that doesn't overshoot, still at the first and last if `ease`. */
export function smoothKeyframes(points: Point[], ease: boolean): Keyframe[] {
  const slope = points.map((_, i) => {
    if (i === 0 || i === points.length - 1) return 0;
    const [t0, v0] = points[i - 1], [t1, v1] = points[i], [t2, v2] = points[i + 1];
    return (v1 - v0) * (v2 - v1) <= 0 ? 0 : (v2 - v0) / (t2 - t0);
  });
  if (!ease && points.length > 1) {
    const first = points.length - 1;
    slope[0] = (points[1][1] - points[0][1]) / (points[1][0] - points[0][0]) * (first > 1 ? 1.5 : 1);
    slope[first] = (points[first][1] - points[first - 1][1]) / (points[first][0] - points[first - 1][0]) * (first > 1 ? 1.5 : 1);
  }
  return points.map(([t, value], i) => {
    const before = i > 0 ? (t - points[i - 1][0]) / 3 : 0;
    const after = i < points.length - 1 ? (points[i + 1][0] - t) / 3 : 0;
    return {
      t, value, interpolation: 'bezier',
      handleIn: [-before, -before * slope[i]], handleOut: [after, after * slope[i]],
    };
  });
}

const ACROSS = new Set(['snake', 'balloon', 'loop', 'hill', 'tumble-weed']);

function tracksOf(preset: MotionPreset, d: number, map: (field: keyof Motion) => { property: string; value: (v: number) => number }[]): KeyframeTrack[] {
  const motion = preset.motion(d);
  return (Object.keys(motion) as (keyof Motion)[]).flatMap(field => map(field).map(({ property, value }) => ({
    property,
    keyframes: smoothKeyframes(motion[field]!, !ACROSS.has(preset.id)).map(k => ({
      ...k, value: value(k.value),
      // Offsets scale like the values, but don't shift
      handleIn: [k.handleIn[0], value(k.handleIn[1]) - value(0)] as [number, number],
      handleOut: [k.handleOut[0], value(k.handleOut[1]) - value(0)] as [number, number],
    })),
  })));
}

export type MotionTool = 'anim' | 'pan';

export function motionPreset(tool: MotionTool, id: string): MotionPreset | undefined {
  return (tool === 'anim' ? ANIMATIONS : PANS).find(p => p.id === id);
}

/** The effect that holds the clip's animation (or pan and zoom), if it has one. */
export function motionEffect(clip: Clip, tool: MotionTool): Effect | undefined {
  return clip.effects.find(e => e.tag?.startsWith(`${tool}:`));
}

export function removeMotion(clip: Clip, tool: MotionTool): void {
  const effect = motionEffect(clip, tool);
  if (!effect) return;
  clip.effects = clip.effects.filter(e => e !== effect);
  clip.keyframeTracks = clip.keyframeTracks.filter(t => !t.property.startsWith(`${effect.id}.`));
}

export function applyMotion(clip: Clip, tool: MotionTool, id: string, width: number, height: number): void {
  const preset = motionPreset(tool, id);
  if (!preset) return;
  removeMotion(clip, tool);
  const effect = createTransformEffect();
  effect.tag = `${tool}:${id}`;
  const length = clip.sourceEnd - clip.sourceStart; // Keyframes count in source time
  const factor: Record<string, number> = { x: width, y: height };
  clip.keyframeTracks.push(...tracksOf(preset, length, field =>
    (field === 'scale' ? ['scaleX', 'scaleY'] : [field])
      .map(name => ({ property: `${effect.id}.${name}`, value: v => v * (factor[name] ?? 1) }))));
  // The camera moves over the picture; layouts and animations move the finished picture
  const animation = clip.effects.findIndex(e => /^(anim|layout):/.test(e.tag ?? ''));
  if (tool === 'pan' && animation >= 0) clip.effects.splice(animation, 0, effect);
  else clip.effects.push(effect);
}

const TEXT_PROPERTIES = new Set(['x', 'y', 'scaleX', 'scaleY', 'rotation', 'opacity', 'charReveal']);

export function removeTextMotion(clip: TextClip): void {
  clip.keyframeTracks = clip.keyframeTracks.filter(t => !TEXT_PROPERTIES.has(t.property));
  clip.motion = undefined;
}

export function applyTextMotion(clip: TextClip, id: string, width: number, height: number): void {
  const preset = motionPreset('anim', id);
  if (!preset) return;
  removeTextMotion(clip);
  clip.motion = id;
  // Things that aren't as large as the frame needn't shrink to cross it
  const base = (name: string, v: number): number => {
    switch (name) {
      case 'x': return clip.x + v * width;
      case 'y': return clip.y + v * height;
      case 'scaleX': return clip.scaleX * v;
      case 'scaleY': return clip.scaleY * v;
      case 'opacity': return clip.style.opacity * v;
      default: return clip.rotation + v;
    }
  };
  clip.keyframeTracks.push(...tracksOf(preset, clip.duration, field => {
    if (field === 'scale' && ACROSS.has(id)) return [];
    return (field === 'scale' ? ['scaleX', 'scaleY'] : [field]).map(name => ({ property: name, value: v => base(name, v) }));
  }));
}
