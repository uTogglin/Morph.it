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
/**
 * Bits per pixel per frame that encoders can't go under when there is some movement: they are at their coarsest then,
 * and the video comes out bigger than asked. Only fewer frames or pixels make it smaller.
 */
const LEAST_BITS_PER_PIXEL = 0.012;
const SHORT_SIDES = [2160, 1440, 1080, 720, 540, 480, 360];
/** Only for a video that wouldn't fit at 360p */
const SMALLEST_SIDE = 240;

const scaled = (width: number, height: number, side: number) => {
  const short = Math.min(width, height);
  return { width: Math.max(2, Math.round(width * side / short / 2) * 2), height: Math.max(2, Math.round(height * side / short / 2) * 2) };
};

/**
 * The frame rate and size that keep a video sharp at this bitrate: above 30 fps goes to 30 first,
 * then the picture steps down (1080p → 720p → 540p…) until each pixel gets enough bits. Below 360p, or
 * under film speed, only when it couldn't be made small enough otherwise: half the frames go first, 240p comes last.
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
  if (side) Object.assign(fit, scaled(width, height, side));

  const possible = () => bitrate / ((fit.width ?? width) * (fit.height ?? height) * rate) >= Math.min(LEAST_BITS_PER_PIXEL, minBits);
  if (!possible() && rate >= 23) fit.frameRate = rate = Math.round(rate / 2);
  if (!possible() && short > SMALLEST_SIDE) Object.assign(fit, scaled(width, height, SMALLEST_SIDE));
  return fit;
}

/**
 * The next size to try for a video that came out too big because the encoder can't make this picture any coarser.
 * Half the frames weigh about 0.7 times as much, and a smaller picture a little more than its share of the pixels.
 * @param got The bitrate it came out at
 * @param room The bitrate it has to come down to
 * @returns null when a lower bitrate would still do, or nothing smaller is left
 */
export function shrinkFit(width: number, height: number, fps: number, now: FitSize, got: number, room: number): FitSize | null {
  const w = now.width ?? width, h = now.height ?? height, rate = now.frameRate ?? (fps > 0 ? fps : 30);
  let part = Math.max(room, 1) / got;
  if (part >= 1 || got / (w * h * rate) > LEAST_BITS_PER_PIXEL * 2.5) return null;
  const fit = { ...now }, from = Math.min(w, h);
  if (rate >= 23) { fit.frameRate = Math.round(rate / 2); part /= 0.7; }
  const steps = [...SHORT_SIDES, SMALLEST_SIDE].filter(side => side < from);
  const side = part < 1 ? steps.find(s => (s / from) ** 1.6 <= part) ?? steps.at(-1) : undefined;
  if (side) Object.assign(fit, scaled(width, height, side));
  return side || fit.frameRate !== now.frameRate ? fit : null;
}
