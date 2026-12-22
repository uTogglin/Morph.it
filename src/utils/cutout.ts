/** Applies a low-resolution matte to a full-resolution image. */

type Pixels = Uint8ClampedArray;

/** Longest side used when estimating the colours either side of an edge. */
const ESTIMATE_SIZE = 512;

function boxBlur(src: Float32Array, w: number, h: number, r: number): Float32Array {
  const tmp = new Float32Array(src.length);
  const out = new Float32Array(src.length);
  const pass = (from: Float32Array, to: Float32Array, lines: number, len: number, lineStep: number, step: number) => {
    for (let l = 0; l < lines; l++) {
      const base = l * lineStep;
      let sum = 0;
      for (let i = 0; i <= Math.min(r, len - 1); i++) sum += from[base + i * step];
      for (let i = 0; i < len; i++) {
        to[base + i * step] = sum;
        if (i + r + 1 < len) sum += from[base + (i + r + 1) * step];
        if (i - r >= 0) sum -= from[base + (i - r) * step];
      }
    }
  };
  // Sums are left unnormalised: callers only use ratios of equally blurred maps.
  pass(src, tmp, h, w, w, 1);
  pass(tmp, out, w, h, 1, w);
  return out;
}

/**
 * Remove the old background's colour from semi-transparent edge pixels.
 *
 * Hair and soft edges are a mix of subject and background. Fading only their
 * alpha leaves a visible halo of the old background, so estimate the local
 * colour on both sides and solve for the subject's share (blur fusion).
 */
export function decontaminateEdges(px: Pixels, matte: Uint8ClampedArray, W: number, H: number): void {
  const scale = Math.min(1, ESTIMATE_SIZE / Math.max(W, H));
  const w = Math.max(1, Math.round(W * scale)), h = Math.max(1, Math.round(H * scale));
  const n = w * h;
  // Interleaving would be slower here than eight flat planes.
  const fg = [0, 1, 2, 3].map(() => new Float32Array(n));
  const bg = [0, 1, 2, 3].map(() => new Float32Array(n));
  for (let y = 0; y < h; y++) {
    const sy = Math.min(H - 1, Math.floor((y + 0.5) / h * H));
    for (let x = 0; x < w; x++) {
      const s = sy * W + Math.min(W - 1, Math.floor((x + 0.5) / w * W));
      const i = y * w + x, a = matte[s] / 255;
      for (let c = 0; c < 3; c++) {
        fg[c][i] = px[s * 4 + c] * a;
        bg[c][i] = px[s * 4 + c] * (1 - a);
      }
      fg[3][i] = a;
      bg[3][i] = 1 - a;
    }
  }
  const radius = Math.max(2, Math.round(Math.max(w, h) / 64));
  const F = fg.map(p => boxBlur(p, w, h, radius));
  const B = bg.map(p => boxBlur(p, w, h, radius));

  for (let y = 0; y < H; y++) {
    const row = Math.min(h - 1, Math.floor(y / H * h)) * w;
    for (let x = 0; x < W; x++) {
      const s = y * W + x, m = matte[s];
      if (m === 0 || m === 255) continue;
      const i = row + Math.min(w - 1, Math.floor(x / W * w));
      const fw = F[3][i], bw = B[3][i];
      if (fw < 0.5 || bw < 0.5) continue; // too little evidence on one side
      const a = m / 255;
      for (let c = 0; c < 3; c++) {
        const f = F[c][i] / fw, b = B[c][i] / bw;
        px[s * 4 + c] = f + a * (px[s * 4 + c] - a * f - (1 - a) * b);
      }
    }
  }
}

/**
 * On a flat background, keep anything whose colour clearly differs from it.
 * This rescues captions and logos the model does not regard as a subject.
 *
 * On a photographic background there is no single background colour, so the
 * matte is left alone; applying it there is what used to paste chunks of the
 * old background back in.
 */
export function keepFlatBackgroundGraphics(px: Pixels, matte: Uint8ClampedArray): boolean {
  const sum = [0, 0, 0];
  let count = 0;
  for (let i = 0; i < matte.length; i++) {
    if (matte[i] >= 30) continue;
    for (let c = 0; c < 3; c++) sum[c] += px[i * 4 + c];
    count++;
  }
  if (!count) return false;
  // Refine once around the mean: the dropped graphics themselves skew it.
  let mean = sum.map(v => v / count);
  let inliers = 0;
  const near = [0, 0, 0];
  const distance = (i: number) =>
    Math.hypot(px[i * 4] - mean[0], px[i * 4 + 1] - mean[1], px[i * 4 + 2] - mean[2]);
  for (let i = 0; i < matte.length; i++) {
    if (matte[i] >= 30 || distance(i) > 60) continue;
    for (let c = 0; c < 3; c++) near[c] += px[i * 4 + c];
    inliers++;
  }
  if (inliers < count * 0.5) return false;
  mean = near.map(v => v / inliers);
  let flat = 0;
  for (let i = 0; i < matte.length; i++) if (matte[i] < 30 && distance(i) < 12) flat++;
  if (flat < count * 0.7) return false;

  for (let i = 0; i < matte.length; i++) {
    const t = Math.min(1, Math.max(0, (distance(i) - 16) / 40));
    const keep = t * t * (3 - 2 * t) * 255;
    if (keep > matte[i]) matte[i] = keep;
  }
  return true;
}

export function compositeCutout(
  image: ImageBitmap,
  matte: Uint8ClampedArray,
  matteSize: number,
  keepGraphics: boolean,
): OffscreenCanvas {
  const W = image.width, H = image.height;

  // Upscale the matte smoothly via its own opaque canvas.
  const small = new OffscreenCanvas(matteSize, matteSize);
  const smallCtx = small.getContext("2d")!;
  const smallData = smallCtx.createImageData(matteSize, matteSize);
  for (let i = 0; i < matte.length; i++) {
    smallData.data[i * 4] = matte[i];
    smallData.data[i * 4 + 3] = 255;
  }
  smallCtx.putImageData(smallData, 0, 0);

  const canvas = new OffscreenCanvas(W, H);
  const c = canvas.getContext("2d", { willReadFrequently: true })!;
  c.imageSmoothingQuality = "high";
  c.drawImage(small, 0, 0, W, H);
  const scaled = c.getImageData(0, 0, W, H).data;
  const alpha = new Uint8ClampedArray(W * H);
  for (let i = 0; i < alpha.length; i++) alpha[i] = scaled[i * 4];

  c.clearRect(0, 0, W, H);
  c.drawImage(image, 0, 0);
  const out = c.getImageData(0, 0, W, H);
  const px = out.data;

  const restored = keepGraphics && keepFlatBackgroundGraphics(px, alpha);
  if (!restored) decontaminateEdges(px, alpha, W, H);
  // Multiply rather than replace, so existing transparency survives.
  for (let i = 0; i < alpha.length; i++) px[i * 4 + 3] = (px[i * 4 + 3] * alpha[i]) / 255;
  c.putImageData(out, 0, 0);
  return canvas;
}
