// ── Transitions ───────────────────────────────────────────────────────────────
// A transition belongs to the clip after the cut (clip.transitionIn). It takes half
// of its time from either side, so nothing on the timeline moves. During it, both
// clips show what their files have beyond the cut, or stand still if there is nothing.

import type { Clip, Track } from './types.ts';
import { clipTimelineDuration } from './types.ts';

type Ctx = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;
type Draw = (ctx: Ctx, a: CanvasImageSource, b: CanvasImageSource, p: number, w: number, h: number) => void;

export interface TransitionKind {
  id: string;
  label: string;
  group: 'Fades' | 'Wipes' | 'Slides' | 'Shapes';
  draw: Draw;
}

/** Clips that are at most this far apart (seconds) count as touching. */
export const TOUCH = 0.02;
export const DEFAULT_TRANSITION_SECONDS = 1;

const TURN = Math.PI * 2;
const smooth = (p: number) => p * p * (3 - 2 * p);

function through(color: string): Draw {
  return (ctx, a, b, p, w, h) => {
    ctx.drawImage(p < 0.5 ? a : b, 0, 0, w, h);
    ctx.globalAlpha = 1 - Math.abs(2 * p - 1);
    ctx.globalCompositeOperation = 'source-atop';
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, w, h);
  };
}

/** Shows the second picture inside a growing shape. */
function reveal(shape: (ctx: Ctx, p: number, w: number, h: number) => void): Draw {
  return (ctx, a, b, p, w, h) => {
    ctx.drawImage(a, 0, 0, w, h);
    ctx.beginPath();
    shape(ctx, p, w, h);
    ctx.clip();
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(b, 0, 0, w, h);
  };
}

function push(dx: number, dy: number): Draw {
  return (ctx, a, b, p, w, h) => {
    const s = smooth(p);
    ctx.drawImage(a, dx * w * s, dy * h * s, w, h);
    ctx.drawImage(b, dx * w * (s - 1), dy * h * (s - 1), w, h);
  };
}

function cover(dx: number, dy: number): Draw {
  return (ctx, a, b, p, w, h) => {
    const s = smooth(p) - 1;
    ctx.drawImage(a, 0, 0, w, h);
    ctx.clearRect(dx * w * s, dy * h * s, w, h);
    ctx.drawImage(b, dx * w * s, dy * h * s, w, h);
  };
}

export const TRANSITIONS: TransitionKind[] = [
  { id: 'dissolve', label: 'Dissolve', group: 'Fades', draw: (ctx, a, b, p, w, h) => {
    ctx.globalAlpha = 1 - p;
    ctx.drawImage(a, 0, 0, w, h);
    ctx.globalAlpha = p;
    ctx.globalCompositeOperation = 'lighter'; // Adds up to full opacity
    ctx.drawImage(b, 0, 0, w, h);
  } },
  { id: 'black', label: 'Through black', group: 'Fades', draw: through('#000') },
  { id: 'white', label: 'Through white', group: 'Fades', draw: through('#fff') },
  { id: 'zoom', label: 'Zoom', group: 'Fades', draw: (ctx, a, b, p, w, h) => {
    const at = (picture: CanvasImageSource, scale: number) =>
      ctx.drawImage(picture, w * (1 - scale) / 2, h * (1 - scale) / 2, w * scale, h * scale);
    at(a, 1 + smooth(p) * 1.5);
    ctx.globalAlpha = smooth(p);
    at(b, 2.5 - smooth(p) * 1.5);
  } },

  { id: 'wipe-right', label: 'Wipe right', group: 'Wipes', draw: reveal((c, p, w, h) => c.rect(0, 0, w * p, h)) },
  { id: 'wipe-left',  label: 'Wipe left', group: 'Wipes', draw: reveal((c, p, w, h) => c.rect(w * (1 - p), 0, w * p, h)) },
  { id: 'wipe-down',  label: 'Wipe down', group: 'Wipes', draw: reveal((c, p, w, h) => c.rect(0, 0, w, h * p)) },
  { id: 'wipe-up',    label: 'Wipe up', group: 'Wipes', draw: reveal((c, p, w, h) => c.rect(0, h * (1 - p), w, h * p)) },
  { id: 'diagonal', label: 'Diagonal', group: 'Wipes', draw: reveal((c, p, w, h) => {
    const x = (w + h) * p;
    c.moveTo(0, 0); c.lineTo(x, 0); c.lineTo(x - h, h); c.lineTo(Math.min(0, x - h), h);
  }) },
  { id: 'blinds', label: 'Blinds', group: 'Wipes', draw: reveal((c, p, w, h) => {
    for (let i = 0; i < 8; i++) c.rect(0, h * i / 8, w, h * p / 8);
  }) },
  { id: 'clock', label: 'Clock', group: 'Wipes', draw: reveal((c, p, w, h) => {
    c.moveTo(w / 2, h / 2);
    c.arc(w / 2, h / 2, w + h, -TURN / 4, -TURN / 4 + TURN * p);
  }) },

  { id: 'push-left',  label: 'Push left', group: 'Slides', draw: push(-1, 0) },
  { id: 'push-right', label: 'Push right', group: 'Slides', draw: push(1, 0) },
  { id: 'push-up',    label: 'Push up', group: 'Slides', draw: push(0, -1) },
  { id: 'push-down',  label: 'Push down', group: 'Slides', draw: push(0, 1) },
  { id: 'cover-left', label: 'Cover left', group: 'Slides', draw: cover(-1, 0) },
  { id: 'cover-up',   label: 'Cover up', group: 'Slides', draw: cover(0, -1) },

  { id: 'circle', label: 'Circle', group: 'Shapes', draw: reveal((c, p, w, h) => {
    c.arc(w / 2, h / 2, Math.hypot(w, h) / 2 * smooth(p), 0, TURN);
  }) },
  { id: 'diamond', label: 'Diamond', group: 'Shapes', draw: reveal((c, p, w, h) => {
    const r = (w + h) / 2 * smooth(p);
    c.moveTo(w / 2, h / 2 - r); c.lineTo(w / 2 + r, h / 2); c.lineTo(w / 2, h / 2 + r); c.lineTo(w / 2 - r, h / 2);
  }) },
  { id: 'doors', label: 'Doors', group: 'Shapes', draw: reveal((c, p, w, h) => {
    const s = smooth(p);
    c.rect(w * (1 - s) / 2, 0, w * s, h);
  }) },
  { id: 'tiles', label: 'Tiles', group: 'Shapes', draw: reveal((c, p, w, h) => {
    const size = Math.max(w, h) / 12;
    for (let y = 0; y * size < h; y++) {
      for (let x = 0; x * size < w; x++) {
        // A fixed order that looks random
        const order = ((x * 73 + y * 151) * 47 % 97) / 97;
        const s = Math.min(1, Math.max(0, p * 2 - order)) * size;
        if (s > 0) c.rect((x + 0.5) * size - s / 2, (y + 0.5) * size - s / 2, s + 0.5, s + 0.5);
      }
    }
  }) },
];

export function findTransition(kind: string): TransitionKind {
  return TRANSITIONS.find(t => t.id === kind) ?? TRANSITIONS[0];
}

/** Draws the moment `p` (0–1) of a transition on an empty canvas. */
export function drawTransition(
  ctx: Ctx, kind: string, a: CanvasImageSource, b: CanvasImageSource, p: number, w: number, h: number,
): void {
  ctx.save();
  findTransition(kind).draw(ctx, a, b, Math.min(1, Math.max(0, p)), w, h);
  ctx.restore();
}

// ── Position on the timeline ──────────────────────────────────────────────────

export function clipEnd(clip: Clip): number {
  return clip.timelineStart + clipTimelineDuration(clip);
}

/** The clip on the same track that ends where this one starts. */
export function clipBefore(track: Track, clip: Clip): Clip | null {
  return track.clips.find(c => c !== clip && Math.abs(clipEnd(c) - clip.timelineStart) <= TOUCH) ?? null;
}

/** The transition into a clip, if it has one and touches the clip before it. */
export function transitionInto(track: Track, clip: Clip): { from: Clip; kind: string; duration: number } | null {
  if (!clip.transitionIn) return null;
  const from = clipBefore(track, clip);
  if (!from) return null;
  // Short enough that the transitions at both ends of a clip can't overlap
  const duration = Math.min(clip.transitionIn.duration, clipTimelineDuration(from), clipTimelineDuration(clip));
  return { from, kind: clip.transitionIn.kind, duration };
}
