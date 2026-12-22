/** Separable box-blur approximation of Gaussian blur on ImageData alpha channel (O(n·r) per pass) */
export function applyGaussianBlur(data: ImageData, w: number, h: number, radius: number) {
  const pixels = data.data;
  const size = w * h;
  const alphas = new Float32Array(size);
  for (let i = 0; i < size; i++) alphas[i] = pixels[i * 4 + 3];

  const tmp = new Float32Array(size);

  // 3-pass box blur approximates Gaussian
  let src = alphas, dst = tmp;
  for (let pass = 0; pass < 3; pass++) {
    // Horizontal pass
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let sum = 0, count = 0;
        for (let dx = -radius; dx <= radius; dx++) {
          const nx = Math.min(w - 1, Math.max(0, x + dx));
          sum += src[y * w + nx];
          count++;
        }
        dst[y * w + x] = sum / count;
      }
    }
    // Vertical pass
    const src2 = dst, dst2 = (pass < 2) ? (dst === tmp ? alphas : tmp) : alphas;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let sum = 0, count = 0;
        for (let dy = -radius; dy <= radius; dy++) {
          const ny = Math.min(h - 1, Math.max(0, y + dy));
          sum += src2[ny * w + x];
          count++;
        }
        dst2[y * w + x] = sum / count;
      }
    }
    src = dst2;
    dst = dst2 === tmp ? alphas : tmp;
  }
  for (let i = 0; i < size; i++) pixels[i * 4 + 3] = Math.round(alphas[i]);
}
