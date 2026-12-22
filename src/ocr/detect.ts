// Turns the text detector's probability map into boxes (DBNet post-processing),
// following PaddleOCR's DBPostProcess with the values from the model's config.

export type Point = [number, number];
/** Corners clockwise from the top left, as the text is read. */
export type Quad = [Point, Point, Point, Point];

const THRESH = 0.2, BOX_THRESH = 0.45, UNCLIP = 1.4, MAX_BOXES = 3000, MIN_SIDE = 3;

interface Rect { cx: number; cy: number; ux: number; uy: number; w: number; h: number }

function convexHull(points: Point[]): Point[] {
  points.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const half = (list: Point[]) => {
    const hull: Point[] = [];
    for (const p of list) {
      for (;;) {
        const a = hull[hull.length - 2], b = hull[hull.length - 1];
        if (!a || (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]) > 0) break;
        hull.pop();
      }
      hull.push(p);
    }
    hull.pop();
    return hull;
  };
  return [...half(points), ...half([...points].reverse())];
}

/** Smallest rotated rectangle around the points: one side always lies on a hull edge. */
function minAreaRect(points: Point[]): Rect | null {
  const hull = convexHull(points);
  if (hull.length < 3) return null;
  let best: Rect | null = null;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i], b = hull[(i + 1) % hull.length];
    const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const ux = (b[0] - a[0]) / length, uy = (b[1] - a[1]) / length;
    let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
    for (const [x, y] of hull) {
      const u = x * ux + y * uy, v = y * ux - x * uy;
      if (u < minU) minU = u;
      if (u > maxU) maxU = u;
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
    }
    const w = maxU - minU, h = maxV - minV;
    if (best && w * h >= best.w * best.h) continue;
    const u = (minU + maxU) / 2, v = (minV + maxV) / 2;
    best = { cx: u * ux - v * uy, cy: u * uy + v * ux, ux, uy, w, h };
  }
  return best;
}

function corners({ cx, cy, ux, uy, w, h }: Rect): Quad {
  const at = (u: number, v: number): Point => [cx + u * ux - v * uy, cy + u * uy + v * ux];
  const points = [at(-w / 2, -h / 2), at(w / 2, -h / 2), at(w / 2, h / 2), at(-w / 2, h / 2)].sort((a, b) => a[0] - b[0]);
  const [tl, bl] = points[0][1] <= points[1][1] ? [points[0], points[1]] : [points[1], points[0]];
  const [tr, br] = points[2][1] <= points[3][1] ? [points[2], points[3]] : [points[3], points[2]];
  return [tl, tr, br, bl];
}

/** Average probability inside the rectangle. */
function score(map: Float32Array, width: number, height: number, r: Rect): number {
  const quad = corners(r);
  const xs = quad.map(p => p[0]), ys = quad.map(p => p[1]);
  const x0 = Math.max(0, Math.floor(Math.min(...xs))), x1 = Math.min(width - 1, Math.ceil(Math.max(...xs)));
  const y0 = Math.max(0, Math.floor(Math.min(...ys))), y1 = Math.min(height - 1, Math.ceil(Math.max(...ys)));
  let sum = 0, n = 0;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const dx = x - r.cx, dy = y - r.cy;
      if (Math.abs(dx * r.ux + dy * r.uy) > r.w / 2 + 0.5 || Math.abs(dy * r.ux - dx * r.uy) > r.h / 2 + 0.5) continue;
      sum += map[y * width + x];
      n++;
    }
  }
  return n ? sum / n : 0;
}

/** Boxes in map pixels, multiplied by the two scales. */
export function boxesFromMap(map: Float32Array, width: number, height: number, scaleX: number, scaleY: number): Quad[] {
  const seen = new Uint8Array(width * height);
  const stack: number[] = [];
  const quads: Quad[] = [];
  for (let start = 0; start < map.length && quads.length < MAX_BOXES; start++) {
    if (seen[start] || !(map[start] > THRESH)) continue;
    // Only the ends of each row matter for the outline.
    const rows = new Map<number, Point>();
    seen[start] = 1;
    stack.push(start);
    while (stack.length) {
      const i = stack.pop()!, x = i % width, y = (i - x) / width;
      const row = rows.get(y);
      if (!row) rows.set(y, [x, x]);
      else if (x < row[0]) row[0] = x;
      else if (x > row[1]) row[1] = x;
      for (let ny = Math.max(0, y - 1); ny <= Math.min(height - 1, y + 1); ny++) {
        for (let nx = Math.max(0, x - 1); nx <= Math.min(width - 1, x + 1); nx++) {
          const j = ny * width + nx;
          if (!seen[j] && map[j] > THRESH) { seen[j] = 1; stack.push(j); }
        }
      }
    }
    const outline: Point[] = [];
    for (const [y, [a, b]] of rows) {
      outline.push([a, y]);
      if (b > a) outline.push([b, y]);
    }
    const rect = minAreaRect(outline);
    if (!rect || Math.min(rect.w, rect.h) < MIN_SIDE || score(map, width, height, rect) < BOX_THRESH) continue;
    // The detector marks a shrunken core of each line; grow it back.
    const grow = (rect.w * rect.h * UNCLIP) / (2 * (rect.w + rect.h));
    rect.w += 2 * grow;
    rect.h += 2 * grow;
    quads.push(corners(rect).map(([x, y]) => [
      Math.max(0, Math.min(width, x)) * scaleX,
      Math.max(0, Math.min(height, y)) * scaleY,
    ]) as Quad);
  }
  return quads;
}
