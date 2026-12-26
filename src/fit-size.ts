export interface FitSize { width?: number; height?: number; frameRate?: number }

/** Bits per pixel per frame below which H.264 starts to smear; under it a smaller picture looks better */
const MIN_BITS_PER_PIXEL = 0.06;
const SHORT_SIDES = [2160, 1440, 1080, 720, 540, 480, 360];

/**
 * The frame rate and size that keep a video sharp at this bitrate: above 30 fps goes to 30 first,
 * then the picture steps down (1080p → 720p → 540p…) until each pixel gets enough bits. Never below 360p.
 */
export function fitToBitrate(width: number, height: number, fps: number, bitrate: number): FitSize {
  if (!(width > 0 && height > 0 && bitrate > 0)) return {};
  const fit: FitSize = {};
  let rate = fps > 0 ? fps : 30;
  const enough = (w: number, h: number) => bitrate / (w * h * rate) >= MIN_BITS_PER_PIXEL;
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
