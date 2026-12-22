// ── ClipGain ──────────────────────────────────────────────────────────────────
// The volume of a single clip over time. Shared by the preview and the export.

import type { Clip } from './types.ts';
import { clipTimelineDuration } from './types.ts';

/** Volume of the clip, `t` seconds after its start on the timeline. */
export function clipGainAt(clip: Clip, t: number): number {
  let gain = clip.audioGain;
  if (clip.fadeIn) gain *= Math.min(1, Math.max(0, t / clip.fadeIn));
  if (clip.fadeOut) gain *= Math.min(1, Math.max(0, (clipTimelineDuration(clip) - t) / clip.fadeOut));
  return gain;
}
