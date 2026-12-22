// ── SceneDetection ────────────────────────────────────────────────────────────
// Finds the hard cuts inside a clip by comparing small versions of its pictures.
// Load this module lazily, it pulls in mediabunny.

import { VideoSampleSink } from 'mediabunny';
import type { Clip } from './types.ts';
import { openMediaFile } from './MediaFile.ts';

const W = 32, H = 18;
/** Pictures per second that are looked at. */
const RATE = 10;
const MIN_SCENE_SECONDS = 0.5;

/** Brightness and color histogram plus a coarse picture. */
interface Look { pixels: Uint8ClampedArray; histogram: Float32Array }

function lookOf(ctx: OffscreenCanvasRenderingContext2D): Look {
  const pixels = ctx.getImageData(0, 0, W, H).data;
  const histogram = new Float32Array(48);
  for (let i = 0; i < pixels.length; i += 4) for (let c = 0; c < 3; c++) histogram[c * 16 + (pixels[i + c] >> 4)] += 1 / (W * H * 3);
  return { pixels, histogram };
}

/** 0 = same, 1 = nothing in common. */
function difference(a: Look, b: Look): number {
  let colors = 0, places = 0;
  for (let i = 0; i < a.histogram.length; i++) colors += Math.abs(a.histogram[i] - b.histogram[i]) / 2;
  for (let i = 0; i < a.pixels.length; i++) places += Math.abs(a.pixels[i] - b.pixels[i]);
  return colors * 0.6 + Math.min(1, places / (W * H * 3) / 80) * 0.4;
}

/**
 * Moments on the timeline where a new scene starts.
 * @param sensitivity 0–1; higher finds more.
 */
export async function findScenes(
  clip: Clip, sensitivity: number, onProgress: (p: number) => void, signal: AbortSignal,
): Promise<number[]> {
  const media = await openMediaFile(clip.sourceFile);
  try {
    if (!media.video) throw new Error('This browser can\'t read the pictures of this file.');
    const ctx = new OffscreenCanvas(W, H).getContext('2d', { willReadFrequently: true })!;
    const count = Math.max(2, Math.floor((clip.sourceEnd - clip.sourceStart) * RATE));
    const times = Array.from({ length: count }, (_, i) => clip.sourceStart + (i + 0.5) / RATE);
    const changes: number[] = [];
    let last: Look | null = null, i = 0;
    for await (const sample of new VideoSampleSink(media.video).samplesAtTimestamps(times)) {
      if (signal.aborted) { sample?.close(); throw signal.reason; }
      if (sample) {
        sample.draw(ctx, 0, 0, W, H);
        sample.close();
        const look = lookOf(ctx);
        changes[i] = last ? difference(last, look) : 0;
        last = look;
      } else changes[i] = 0;
      onProgress(++i / count);
    }

    const limit = 0.55 - 0.4 * sensitivity;
    const cuts: number[] = [];
    for (let k = 1; k < changes.length; k++) {
      // A cut stands out from its surroundings; fast movement doesn't
      const around = [changes[k - 2], changes[k - 1], changes[k + 1], changes[k + 2]].filter(v => v !== undefined);
      const usual = around.reduce((a, b) => a + b, 0) / Math.max(1, around.length);
      if (changes[k] < limit || changes[k] < usual * 2.5) continue;
      const at = await exactCut(media.video, ctx, times[k - 1], times[k]);
      if (at - (cuts.at(-1) ?? clip.sourceStart) >= MIN_SCENE_SECONDS && clip.sourceEnd - at >= MIN_SCENE_SECONDS) cuts.push(at);
    }
    return cuts.map(t => clip.timelineStart + (t - clip.sourceStart) / Math.abs(clip.speed));
  } finally {
    media.input.dispose();
  }
}

/** The start of the first picture that looks more like the one at `to` than the one at `from`. */
async function exactCut(
  track: ConstructorParameters<typeof VideoSampleSink>[0], ctx: OffscreenCanvasRenderingContext2D, from: number, to: number,
): Promise<number> {
  const looks: { t: number; look: Look }[] = [];
  for await (const sample of new VideoSampleSink(track).samples(from, to + 0.001)) {
    sample.draw(ctx, 0, 0, W, H);
    looks.push({ t: sample.timestamp, look: lookOf(ctx) });
    sample.close();
  }
  if (looks.length < 2) return to;
  let best = 1, most = 0;
  for (let i = 1; i < looks.length; i++) {
    const d = difference(looks[i - 1].look, looks[i].look);
    if (d > most) { most = d; best = i; }
  }
  return looks[best].t;
}
