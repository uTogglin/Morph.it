/** A video that can't fit the size limit even at the lowest bitrate: no encode is tried */
export class CannotFit extends Error {}

/** The least sound gets when space is tight, in every encoder (AAC and Opus) */
export const TIGHT_AUDIO_BPS = 64_000;
/**
 * Lowest average video bitrate worth trying. Still pictures (slides, a screen with little motion) can come out
 * below the bitrate asked for, so this is well under the encoders' own 50 kb/s floor.
 */
const VIDEO_FLOOR_BPS = 25_000;

/**
 * Whether a video this long can fit `targetBytes` at all: the sound at its tightest plus the least video.
 * @param audioBps What the sound takes, when it is copied and may be under the tightest encode.
 */
export function canFit(targetBytes: number, duration: number, hasAudio: boolean, audioBps = TIGHT_AUDIO_BPS): boolean {
  return !(targetBytes > 0 && duration > 0) || (VIDEO_FLOOR_BPS + (hasAudio ? audioBps : 0)) * duration / 8 <= targetBytes * 1.05;
}

/** The sound's bitrate for a total budget: the usual 96 kb/s, or 64 kb/s when the picture would starve */
export function audioFor(totalBps: number, hasAudio: boolean): number {
  if (!hasAudio) return 0;
  return totalBps - 96_000 >= 300_000 ? 96_000 : TIGHT_AUDIO_BPS;
}

export interface FitSize { width?: number; height?: number; frameRate?: number }

/** Bits per pixel per frame below which H.264 starts to smear; under it a smaller picture looks better */
export const MIN_BITS_PER_PIXEL = 0.06;
/**
 * The same for a video that is only converted: one that looks good with few bits (a screen recording, slides) needs
 * few in H.264 too, about half as many again as in a newer codec, and shouldn't be made smaller for nothing.
 */
export function bitsForSame(width: number, height: number, fps: number, sourceBps: number): number {
  const own = sourceBps / (width * height * (fps > 0 ? fps : 30));
  return own > 0 ? Math.min(own * 1.5, MIN_BITS_PER_PIXEL) : MIN_BITS_PER_PIXEL;
}
const SHORT_SIDES = [2160, 1440, 1080, 720, 540, 480, 360];

/**
 * The frame rate and size that keep a video sharp at this bitrate: above 30 fps goes to 30 first,
 * then the picture steps down (1080p → 720p → 540p…) until each pixel gets enough bits. Never below 360p.
 * @param minBits What is enough, per pixel per frame
 */
export function fitToBitrate(width: number, height: number, fps: number, bitrate: number, minBits = MIN_BITS_PER_PIXEL): FitSize {
  if (!(width > 0 && height > 0 && bitrate > 0)) return {};
  const fit: FitSize = {};
  let rate = fps > 0 ? fps : 30;
  const enough = (w: number, h: number) => bitrate / (w * h * rate) >= minBits;
  if (rate > 31 && !enough(width, height)) fit.frameRate = rate = 30;
  if (enough(width, height)) return fit;

  const short = Math.min(width, height);
  const steps = SHORT_SIDES.filter(side => side < short);
  const side = steps.find(s => enough(width * s / short, height * s / short)) ?? steps.at(-1);
  if (!side) return fit;
  fit.width = Math.max(2, Math.round(width * side / short / 2) * 2);
  fit.height = Math.max(2, Math.round(height * side / short / 2) * 2);
  return fit;
}
