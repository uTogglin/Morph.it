// ── Compositor ────────────────────────────────────────────────────────────────
// Decides what is visible at a moment of the timeline and draws it. The preview and
// the export both use this, so that they show the same.

import type { Clip, Effect, Project, Track } from './types.ts';
import { adjustmentClipActiveAt, clipActiveAt, clipSourceTime, clipTimelineDuration } from './types.ts';
import { clipEnd, drawTransition, transitionInto } from './Transitions.ts';
import { evaluateEffectParam } from './KeyframeEngine.ts';
import { textClipActiveAt } from './TextClip.ts';
import type { EffectChain } from './EffectChain.ts';
import type { TextRenderer } from './TextRenderer.ts';

type Ctx = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;

export interface Layer {
  clip: Clip;
  /** During a transition, the clip that this one is mixed into. */
  next?: { clip: Clip; kind: string; progress: number };
}

/** The visible video clips, bottom one first. */
export function layersAt(project: Project, t: number): Layer[] {
  const layers: Layer[] = [];
  for (const track of project.tracks) {
    if (track.kind !== 'video' || track.muted) continue;
    const mixed = new Set<Clip>();
    for (const clip of track.clips) {
      const transition = clip.transitionIn && transitionInto(track, clip);
      if (!transition) continue;
      const progress = (t - clip.timelineStart) / transition.duration + 0.5;
      if (progress < 0 || progress >= 1) continue;
      layers.push({ clip: transition.from, next: { clip, kind: transition.kind, progress } });
      mixed.add(transition.from).add(clip);
    }
    for (const clip of track.clips) if (!mixed.has(clip) && clipActiveAt(clip, t)) layers.push({ clip });
  }
  return layers;
}

export function clipsOf(layers: Layer[]): Clip[] {
  return layers.flatMap(l => l.next ? [l.clip, l.next.clip] : [l.clip]);
}

/** When the clip can be seen, including the transitions at its ends. */
export function visibleRange(track: Track, clip: Clip): { from: number; to: number } {
  const into = transitionInto(track, clip);
  const next = track.clips.find(c => c.transitionIn && transitionInto(track, c)?.from === clip);
  const out = next && transitionInto(track, next);
  return {
    from: clip.timelineStart - (into?.duration ?? 0) / 2,
    to: clipEnd(clip) + (out?.duration ?? 0) / 2,
  };
}

/** The moment of the source file to show. Beyond the ends of the file, its first or last picture stands still. */
export function sourceTimeAt(clip: Clip, t: number): number {
  const time = Math.max(0, clipSourceTime(clip, t));
  const from = clip.timelineStart, to = from + clipTimelineDuration(clip);
  if ((t >= from && t < to) || !clip.mediaDuration) return time;
  return Math.min(time, Math.max(clip.sourceEnd - 0.04, clip.mediaDuration - 0.04));
}

/** The position in the clip that keyframes refer to. */
export function keyframeTime(clip: Clip, t: number): number {
  return clipSourceTime(clip, t) - clip.sourceStart;
}

export function animatedEffects(clip: Pick<Clip, 'effects' | 'keyframeTracks'>, time: number): Effect[] {
  return clip.effects.map(e =>
    clip.keyframeTracks.some(kt => kt.property.startsWith(e.id + '.'))
      ? { ...e, params: evaluateEffectParam(e, clip as Clip, time) }
      : e
  );
}

export interface ComposeOptions {
  /** Changes a clip for display, e.g. to show it uncropped while the crop is edited. */
  view?: (clip: Clip) => Clip;
  /** The title that is being typed in the preview, which draws it itself. */
  typing?: string;
  /** Called between slow steps; throw to stop. */
  check?: () => void;
}

/** Where the two pictures of a transition are mixed, so that lower tracks don't get in the way. */
const mixers = new WeakMap<Ctx, OffscreenCanvasRenderingContext2D>();
function mixer(ctx: Ctx, width: number, height: number): OffscreenCanvasRenderingContext2D {
  let mix = mixers.get(ctx);
  if (!mix || mix.canvas.width !== width || mix.canvas.height !== height) {
    mixers.set(ctx, mix = new OffscreenCanvas(width, height).getContext('2d')!);
  }
  mix.clearRect(0, 0, width, height);
  return mix;
}

/** Draws one moment of the project over the canvas, which has the project's size. */
export async function compose(
  ctx: Ctx, project: Project, t: number, layers: Layer[],
  frameOf: (clip: Clip) => VideoFrame | null | undefined,
  chain: EffectChain, text: TextRenderer, { view = c => c, typing, check }: ComposeOptions = {},
): Promise<void> {
  const { width, height } = project;
  const picture = async (source: Clip): Promise<ImageBitmap | null> => {
    const frame = frameOf(source);
    if (!frame) return null;
    const clip = view(source);
    const effects = animatedEffects(clip, keyframeTime(clip, t));
    const bitmap = await chain.process(frame, effects, { width, height, framing: clip.framing });
    check?.();
    return bitmap;
  };

  // Phase 1 — video clips
  for (const layer of layers) {
    const a = await picture(layer.clip);
    const b = layer.next ? await picture(layer.next.clip) : null;
    if (a && b) {
      const mix = mixer(ctx, width, height);
      drawTransition(mix, layer.next!.kind, a, b, layer.next!.progress, width, height);
      ctx.drawImage(mix.canvas, 0, 0);
    } else if (a ?? b) ctx.drawImage((a ?? b)!, 0, 0, width, height);
    a?.close();
    b?.close();
  }

  // Phase 2 — adjustment layers on the composited result
  for (const track of project.tracks) {
    if (track.kind !== 'adjustment' || track.muted) continue;
    for (const clip of track.adjustmentClips ?? []) {
      if (!adjustmentClipActiveAt(clip, t)) continue;
      const composite = await createImageBitmap(ctx.canvas);
      const bitmap = await chain.process(composite, animatedEffects(clip, t - clip.timelineStart));
      composite.close();
      ctx.drawImage(bitmap, 0, 0, width, height);
      bitmap.close();
      check?.();
    }
  }

  // Phase 3 — titles and stickers on top of everything
  for (const track of project.tracks) {
    if (track.kind !== 'text' || track.muted) continue;
    for (const clip of track.textClips ?? []) {
      if (!textClipActiveAt(clip, t) || clip.id === typing) continue;
      const bitmap = text.render(clip, t - clip.timelineStart);
      ctx.drawImage(bitmap, 0, 0);
      bitmap.close();
    }
  }
}
