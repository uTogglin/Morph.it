/**
 * Turns the pixels of a picture into SVG shapes. Has no access to the page, so it can run in a worker.
 *
 * - "bw" and "flat": the picture is split into a few plain colours and potrace draws the outline of each.
 * - "photo": VTracer draws many small patches of colour.
 */

export type TraceMode = "bw" | "flat" | "photo";

export interface Pixels {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

export interface TraceTools {
  /** Outlines of the marked pixels, one per shape, as SVG path data in tenths of a pixel with y pointing up */
  outline: (mask: Uint8Array, width: number, height: number, speckle: number, optimize: boolean) => Promise<string[]>;
  /** Traces a photo, returns a full SVG document */
  photo: (image: Pixels, speckle: number, optimize: boolean) => Promise<string>;
}

/** Most pixels that get traced. Bigger pictures are made smaller first. */
export const MAX_PIXELS = { bw: 9_000_000, flat: 4_000_000, photo: 1_500_000 };
const MAX_COLORS = 24;
/** Pixels less opaque than this count as empty */
const MIN_ALPHA = 128;
const EMPTY = 255;
/** Numbers from here on stand for see-through areas */
const SOFT = 200;
const MAX_SOFT = 32;
/** Longest SVG to make, in characters */
const MAX_SVG_SIZE = 4_000_000;

const luma = (d: ArrayLike<number>, i: number) => d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114;
const distance = (r: number, g: number, b: number, c: number[]) =>
  2 * (r - c[0]) ** 2 + 4 * (g - c[1]) ** 2 + 3 * (b - c[2]) ** 2;

/** Marks the blended pixels on edges between two colours, which are not colours of their own */
function findEdges ({ data, width, height }: Pixels): Uint8Array {
  const edges = new Uint8Array(width * height);
  const between = (p: number, a: number, b: number) => {
    let widest = 0, channel = 0;
    for (let c = 0; c < 4; c++) {
      const span = Math.abs(data[a * 4 + c] - data[b * 4 + c]);
      if (span > widest) { widest = span; channel = c; }
    }
    if (widest < 40) return false;
    const from = data[a * 4 + channel], share = (data[p * 4 + channel] - from) / (data[b * 4 + channel] - from);
    return share > 0.1 && share < 0.9;
  };
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * width + x, inX = x > 0 && x < width - 1, inY = y > 0 && y < height - 1;
      if ((inX && between(p, p - 1, p + 1)) || (inY && between(p, p - width, p + width))
        || (inX && inY && (between(p, p - width - 1, p + width + 1) || between(p, p - width + 1, p + width - 1)))) edges[p] = 1;
    }
  }
  return edges;
}

/** The main colours of a picture, most used first, and how much of it they cover */
function findColors ({ data }: Pixels, edges: Uint8Array, limit = MAX_COLORS): { colors: number[][]; coverage: number } {
  const bins = new Map<number, number[]>();
  let total = 0;
  for (let p = 0; p < edges.length; p++) {
    const i = p * 4;
    if (edges[p] || data[i + 3] < MIN_ALPHA) continue;
    const key = (data[i] >> 4) << 8 | (data[i + 1] >> 4) << 4 | data[i + 2] >> 4;
    const bin = bins.get(key);
    if (bin) { bin[0] += data[i]; bin[1] += data[i + 1]; bin[2] += data[i + 2]; bin[3]++; }
    else bins.set(key, [data[i], data[i + 1], data[i + 2], 1]);
    total++;
  }
  const found = [...bins.values()].sort((a, b) => b[3] - a[3]).map(b => [b[0] / b[3], b[1] / b[3], b[2] / b[3], b[3]]);
  // Join colours that are nearly the same
  let colors: number[][] = [];
  for (const c of found) {
    const near = colors.find(o => distance(c[0], c[1], c[2], o) < 9 * 26 ** 2);
    if (!near) { colors.push([...c]); continue; }
    const n = near[3] + c[3];
    for (let k = 0; k < 3; k++) near[k] = (near[k] * near[3] + c[k] * c[3]) / n;
    near[3] = n;
  }
  colors = colors.sort((a, b) => b[3] - a[3]).filter(c => c[3] > total * 0.0004).slice(0, limit);
  // Settle each colour on the middle of the pixels it stands for
  for (let round = 0; round < 3; round++) {
    const sums = colors.map(() => [0, 0, 0, 0]);
    for (const c of found) {
      const s = sums[nearest(c[0], c[1], c[2], colors)];
      for (let k = 0; k < 3; k++) s[k] += c[k] * c[3];
      s[3] += c[3];
    }
    colors = colors.map((c, i) => sums[i][3] ? [sums[i][0] / sums[i][3], sums[i][1] / sums[i][3], sums[i][2] / sums[i][3], sums[i][3]] : c);
  }
  let covered = 0;
  for (const c of found) if (distance(c[0], c[1], c[2], colors[nearest(c[0], c[1], c[2], colors)]) < 9 * 16 ** 2) covered += c[3];
  return { colors: colors.sort((a, b) => b[3] - a[3]), coverage: total ? covered / total : 1 };
}

function nearest (r: number, g: number, b: number, colors: number[][]): number {
  let best = 0, least = Infinity;
  for (let k = 0; k < colors.length; k++) {
    const d = distance(r, g, b, colors[k]);
    if (d < least) { least = d; best = k; }
  }
  return best;
}

/** Picks the mode that suits a picture */
export function detectMode (image: Pixels): TraceMode {
  const { data, width, height } = image;
  const edges = findEdges(image);
  let solid = 0, inner = 0, ink = 0, paper = 0, same = 0, pairs = 0;
  for (let p = 0; p < edges.length; p++) {
    const i = p * 4;
    if (data[i + 3] < MIN_ALPHA) continue;
    solid++;
    if (!edges[p]) {
      inner++;
      const grey = Math.max(data[i], data[i + 1], data[i + 2]) - Math.min(data[i], data[i + 1], data[i + 2]) < 24;
      if (grey && data[i + 1] > 224) paper++;
      else if (grey && data[i + 1] < 72) ink++;
    }
    if (p % width === width - 1) continue;
    pairs++;
    if (data[i] === data[i + 4] && data[i + 1] === data[i + 5] && data[i + 2] === data[i + 6]) same++;
  }
  // Dark lines on white paper
  if (solid === width * height && paper > ink && paper + ink > inner * 0.95) return "bw";
  return same > pairs * 0.8 || findColors(image, edges).coverage > 0.985 ? "flat" : "photo";
}

/** Limits a photo to a number of colours, so soft gradients keep their steps when they are traced */
function reduceColors ({ data, width, height }: Pixels, count: number): Pixels {
  const key = (i: number) => (data[i] >> 3) << 10 | (data[i + 1] >> 3) << 5 | data[i + 2] >> 3;
  const bins = new Map<number, number[]>();
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] < MIN_ALPHA) continue;
    const bin = bins.get(key(i));
    if (bin) { bin[0] += data[i]; bin[1] += data[i + 1]; bin[2] += data[i + 2]; bin[3]++; }
    else bins.set(key(i), [data[i], data[i + 1], data[i + 2], 1]);
  }
  const all = [...bins.values()].map(b => [b[0] / b[3], b[1] / b[3], b[2] / b[3], b[3]]);
  const mean = (group: number[][]) => {
    const sum = [0, 0, 0, 0];
    for (const c of group) { for (let k = 0; k < 3; k++) sum[k] += c[k] * c[3]; sum[3] += c[3]; }
    return [sum[0] / sum[3], sum[1] / sum[3], sum[2] / sum[3], sum[3]];
  };
  // Keep splitting the group whose colours differ most
  const measure = (group: number[][]) => {
    const center = mean(group), spread = [0, 0, 0];
    for (const c of group) for (let k = 0; k < 3; k++) spread[k] += (c[k] - center[k]) ** 2 * c[3];
    const channel = spread.indexOf(Math.max(...spread));
    return { group, center, channel, spread: spread[channel] };
  };
  const groups = all.length ? [measure(all)] : [];
  while (groups.length && groups.length < count) {
    const at = groups.reduce((best, g, i) => g.spread > groups[best].spread ? i : best, 0);
    const { group, center, channel, spread } = groups[at];
    if (spread < 1) break;
    groups.splice(at, 1, measure(group.filter(c => c[channel] <= center[channel])), measure(group.filter(c => c[channel] > center[channel])));
  }
  let colors = groups.map(g => g.center);
  for (let round = 0; round < 3; round++) {
    const near: number[][][] = colors.map(() => []);
    for (const c of all) near[nearest(c[0], c[1], c[2], colors)].push(c);
    colors = colors.map((c, i) => near[i].length ? mean(near[i]) : c);
  }
  const lookup = new Map<number, number[]>();
  for (const [k, b] of bins) lookup.set(k, colors[nearest(b[0] / b[3], b[1] / b[3], b[2] / b[3], colors)]);
  const out = new Uint8ClampedArray(data.length);
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] < MIN_ALPHA) continue;
    const c = lookup.get(key(i))!;
    out[i] = c[0]; out[i + 1] = c[1]; out[i + 2] = c[2]; out[i + 3] = 255;
  }
  return { data: out, width, height };
}

/** Finds see-through areas such as shadows. Edges that are merely smoothed don't count. */
function findSoft (image: Pixels): Uint8Array | null {
  const { data, width, height } = image;
  const soft = new Uint8Array(width * height);
  let count = 0;
  for (let p = 0; p < soft.length; p++) {
    const alpha = data[p * 4 + 3];
    if (alpha < 12 || alpha > 243) continue;
    // Look a little further than a smoothed edge is wide
    const x = p % width, y = (p - x) / width;
    let partly = 0;
    for (let ny = Math.max(0, y - 2); ny <= Math.min(height - 1, y + 2); ny++) {
      for (let nx = Math.max(0, x - 2); nx <= Math.min(width - 1, x + 2); nx++) {
        const a = data[(ny * width + nx) * 4 + 3];
        if (a >= 12 && a <= 243) partly++;
      }
    }
    if (partly > 14) { soft[p] = 1; count++; }
  }
  return count > soft.length * 0.002 ? soft : null;
}

/** Gives every pixel the number of its colour, at `scale` times the size of the picture */
function assignColors (image: Pixels, scaled: Pixels, colors: number[][]): Uint8Array {
  const { data, width, height } = image;
  const edges = findEdges(image);
  const own = new Uint8Array(width * height).fill(EMPTY - 1);
  for (let p = 0; p < own.length; p++) {
    if (data[p * 4 + 3] < MIN_ALPHA) own[p] = EMPTY;
    else if (!edges[p]) own[p] = nearest(data[p * 4], data[p * 4 + 1], data[p * 4 + 2], colors);
  }
  const labels = new Uint8Array(scaled.width * scaled.height);
  const fx = width / scaled.width, fy = height / scaled.height;
  const choices: number[] = [];
  for (let y = 0; y < scaled.height; y++) {
    const sy = Math.min(height - 1, Math.floor((y + 0.5) * fy));
    let last = -1;
    for (let x = 0; x < scaled.width; x++) {
      const sx = Math.min(width - 1, Math.floor((x + 0.5) * fx)), p = y * scaled.width + x, i = p * 4;
      if (scaled.data[i + 3] < MIN_ALPHA) { labels[p] = EMPTY; continue; }
      if (sx !== last) {
        // A blended pixel can only be one of the colours around it
        last = sx;
        choices.length = 0;
        for (let reach = 1; reach < 3 && !choices.length; reach++) {
          for (let ny = Math.max(0, sy - reach); ny <= Math.min(height - 1, sy + reach); ny++) {
            for (let nx = Math.max(0, sx - reach); nx <= Math.min(width - 1, sx + reach); nx++) {
              const c = own[ny * width + nx];
              if (c < EMPTY - 1 && !choices.includes(c)) choices.push(c);
            }
          }
        }
      }
      const r = scaled.data[i], g = scaled.data[i + 1], b = scaled.data[i + 2];
      if (!choices.length) { labels[p] = nearest(r, g, b, colors); continue; }
      let best = choices[0], least = Infinity;
      for (const c of choices) {
        const d = distance(r, g, b, colors[c]);
        if (d < least) { least = d; best = c; }
      }
      labels[p] = best;
    }
  }
  return labels;
}

const hex = (c: number[]) => {
  const s = "#" + c.slice(0, 3).map(v => Math.round(v).toString(16).padStart(2, "0")).join("");
  return /^#(.)\1(.)\2(.)\3$/.test(s) ? "#" + s[1] + s[3] + s[5] : s;
};

/** Smooth resize. Empty pixels don't tint the ones next to them. */
function resize ({ data, width, height }: Pixels, toWidth: number, toHeight: number): Pixels {
  // Where each new row or column starts, and how much every old one adds to it
  const plan = (from: number, to: number) => {
    const ratio = from / to, reach = Math.max(1, ratio);
    return Array.from({ length: to }, (_, i) => {
      const center = (i + 0.5) * ratio - 0.5;
      const start = Math.max(0, Math.ceil(center - reach)), end = Math.min(from - 1, Math.floor(center + reach));
      const weights: number[] = [];
      for (let k = start; k <= end; k++) weights.push(Math.max(1e-6, 1 - Math.abs(k - center) / reach));
      const sum = weights.reduce((a, b) => a + b, 0);
      return { start, weights: weights.map(w => w / sum) };
    });
  };
  const columns = plan(width, toWidth), rows = plan(height, toHeight);
  const out = new Uint8ClampedArray(toWidth * toHeight * 4);
  // Rows already resized sideways, kept only while they are needed
  const ready = new Map<number, Float32Array>();
  const getRow = (y: number) => {
    let row = ready.get(y);
    if (row) return row;
    row = new Float32Array(toWidth * 4);
    for (let x = 0; x < toWidth; x++) {
      const { start, weights } = columns[x], o = x * 4;
      for (let k = 0; k < weights.length; k++) {
        const i = (y * width + start + k) * 4, alpha = data[i + 3] * weights[k];
        row[o] += data[i] * alpha; row[o + 1] += data[i + 1] * alpha; row[o + 2] += data[i + 2] * alpha; row[o + 3] += alpha;
      }
    }
    ready.set(y, row);
    return row;
  };
  const line = new Float32Array(toWidth * 4);
  for (let y = 0; y < toHeight; y++) {
    const { start, weights } = rows[y];
    for (const known of ready.keys()) if (known < start) ready.delete(known);
    line.fill(0);
    for (let k = 0; k < weights.length; k++) {
      const row = getRow(start + k), w = weights[k];
      for (let i = 0; i < line.length; i++) line[i] += row[i] * w;
    }
    for (let i = 0, o = y * toWidth * 4; i < line.length; i += 4, o += 4) {
      const alpha = line[i + 3];
      if (alpha <= 0) continue;
      out[o] = line[i] / alpha; out[o + 1] = line[i + 1] / alpha; out[o + 2] = line[i + 2] / alpha; out[o + 3] = alpha;
    }
  }
  return { data: out, width: toWidth, height: toHeight };
}

/** Splits see-through areas into a few steps of colour and opacity */
function findSoftLayers ({ data }: Pixels, soft: Uint8Array) {
  const groups = new Map<number, number[]>();
  const key = (i: number) => (data[i] >> 6) << 8 | (data[i + 1] >> 6) << 6 | (data[i + 2] >> 6) << 4 | data[i + 3] >> 5;
  for (let p = 0; p < soft.length; p++) {
    if (!soft[p]) continue;
    const i = p * 4, group = groups.get(key(i));
    if (group) { for (let c = 0; c < 4; c++) group[c] += data[i + c]; group[4]++; }
    else groups.set(key(i), [data[i], data[i + 1], data[i + 2], data[i + 3], 1]);
  }
  const kept = [...groups].sort((a, b) => b[1][4] - a[1][4]).slice(0, MAX_SOFT);
  const colors = kept.map(([, g]) => g.slice(0, 4).map(v => v / g[4]));
  const known = new Map(kept.map(([k], n) => [k, n]));
  const labels = new Uint8Array(soft.length).fill(EMPTY);
  for (let p = 0; p < soft.length; p++) {
    if (!soft[p]) continue;
    const i = p * 4;
    let n = known.get(key(i));
    if (n === undefined) {
      let least = Infinity;
      for (const [k, c] of colors.entries()) {
        const d = distance(data[i], data[i + 1], data[i + 2], c) * data[i + 3] / 255 + 9 * (data[i + 3] - c[3]) ** 2;
        if (d < least) { least = d; n = k; }
      }
    }
    labels[p] = SOFT + n!;
  }
  return { colors, labels };
}

/** Turns a potrace outline into plain coordinates, because not everything that reads SVGs knows transforms */
function placePath (d: string, scale: number, height: number): string {
  const digits = scale < 0.03 ? 1000 : 100;
  let out = "", command = "", index = 0;
  // Rounding each step on its own would add up to a visible shift
  let x = 0, y = 0, startX = 0, startY = 0, atX = 0, atY = 0, lastX = 0, lastY = 0;
  const round = (n: number) => Math.round(n * digits);
  const print = (n: number) => String(n / digits).replace(/^(-?)0\./, "$1.");
  const tokens = d.match(/[a-z]|-?[\d.]+/gi) ?? [];
  while (index < tokens.length) {
    if (/[a-z]/i.test(tokens[index])) command = tokens[index++];
    if (command === "z" || command === "Z") {
      out += "z";
      x = startX; y = startY;
      atX = round(x * scale); atY = round(height - y * scale);
      continue;
    }
    const relative = command === command.toLowerCase();
    const pairs = command === "c" || command === "C" ? 3 : 1;
    const values: string[] = [];
    for (let k = 0; k < pairs; k++) {
      lastX = Number(tokens[index++]) + (relative ? x : 0);
      lastY = Number(tokens[index++]) + (relative ? y : 0);
      const px = round(lastX * scale), py = round(height - lastY * scale);
      // Moves are absolute, the rest is relative to the last point
      values.push(...command === "M" || command === "m" ? [print(px), print(py)] : [print(px - atX), print(py - atY)]);
    }
    x = lastX; y = lastY;
    atX = round(x * scale); atY = round(height - y * scale);
    out += (command === "M" || command === "m" ? "M" : command.toLowerCase()) + values.join(" ").replace(/ -/g, "-");
    if (command === "M" || command === "m") { startX = x; startY = y; command = "l"; }
  }
  return out;
}

function fit (image: Pixels, max: number): Pixels {
  const scale = Math.sqrt(max / (image.width * image.height));
  if (scale >= 1) return image;
  return resize(image, Math.max(1, Math.floor(image.width * scale)), Math.max(1, Math.floor(image.height * scale)));
}

/** Brightness that best splits a picture into dark and light */
function findThreshold ({ data }: Pixels): number {
  const counts = new Array<number>(256).fill(0);
  let total = 0, sum = 0, low = 255, high = 0;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] < MIN_ALPHA) continue;
    const l = Math.round(luma(data, i));
    counts[l]++; total++; sum += l;
    low = Math.min(low, l); high = Math.max(high, l);
  }
  if (high - low < 60) return 128;
  let dark = 0, darkSum = 0, most = 0, from = 128, to = 128;
  for (let t = 0; t < 256; t++) {
    dark += counts[t]; darkSum += t * counts[t];
    if (!dark || dark === total) continue;
    const gap = dark * (total - dark) * (darkSum / dark - (sum - darkSum) / (total - dark)) ** 2;
    if (gap > most * 1.000001) { most = gap; from = t; }
    if (gap >= most) to = t;
  }
  return Math.min(200, Math.max(60, (from + to) / 2 + 1));
}

/** Adds the pixels of later colours that touch the mask, so no gap can show where two colours meet */
function spread (mask: Uint8Array, labels: Uint8Array, k: number, width: number, height: number, reach: number) {
  for (let round = 0; round < reach; round++) {
    for (let p = 0; p < mask.length; p++) {
      if (mask[p] || labels[p] >= SOFT || labels[p] <= k) continue;
      const x = p % width, near = round + 1;
      const touches = (q: number) => mask[q] > 0 && mask[q] <= near;
      if ((x > 0 && touches(p - 1)) || (x < width - 1 && touches(p + 1))
        || (p >= width && touches(p - width)) || (p < mask.length - width && touches(p + width))) mask[p] = near + 1;
    }
  }
}

/** Few plain colours that don't overlap, for embroidery. DST files hold 15 thread colours. */
export async function traceSimple (image: Pixels, tools: TraceTools, size = { width: image.width, height: image.height }): Promise<string> {
  const mode = detectMode(image) === "bw" ? "bw" : "flat";
  return traceOnce(image, mode, true, MAX_PIXELS.photo, 1, tools, size, 15);
}

/**
 * @param size Size to give the SVG, if the picture was made smaller before
 */
export async function traceImage (
  image: Pixels, mode: TraceMode, optimize: boolean, tools: TraceTools, size = { width: image.width, height: image.height }
): Promise<string> {
  let budget = MAX_PIXELS[mode], svg = "";
  for (let attempt = 0; attempt < 4; attempt++) {
    svg = await traceOnce(image, mode, optimize, budget, attempt, tools, size);
    if (svg.length <= MAX_SVG_SIZE) break;
    // Too much detail for a usable SVG: try again with a smaller picture
    budget = Math.min(budget, image.width * image.height) / 2.5;
  }
  return svg;
}

async function traceOnce (image: Pixels, mode: TraceMode, optimize: boolean, budget: number, attempt: number, tools: TraceTools, size: { width: number; height: number }, simple = 0): Promise<string> {
  image = fit(image, budget);
  const pixels = image.width * image.height;
  // Tracing at a larger size makes use of the soft edges, so the outlines come out much smoother
  const scale = pixels < 40_000 && mode !== "photo" ? 4 : pixels * 4 <= budget ? 2 : 1;
  const scaled = scale === 1 ? image : resize(image, image.width * scale, image.height * scale);
  const soft = mode === "bw" || simple ? null : findSoft(image);

  let colors: number[][] = [];
  let labels: Uint8Array = new Uint8Array(scaled.width * scaled.height).fill(EMPTY);
  if (mode === "bw") {
    colors = [[255, 255, 255], [0, 0, 0]];
    const threshold = findThreshold(image);
    for (let p = 0; p < labels.length; p++) {
      if (scaled.data[p * 4 + 3] >= MIN_ALPHA) labels[p] = luma(scaled.data, p * 4) < threshold ? 1 : 0;
    }
  } else if (mode === "flat") {
    colors = findColors(image, findEdges(image), simple || MAX_COLORS).colors;
    if (colors.length) labels = assignColors(image, scaled, colors);
  }

  // Photo shapes keep the coordinates they were traced at
  const view = mode === "photo" ? scaled : image;
  const shapes: string[] = [];
  const mask = new Uint8Array(labels.length);
  const draw = async (color: number[], opacity = 1) => {
    const outlines = await tools.outline(mask, scaled.width, scaled.height, optimize ? 4 + attempt * 6 : 2, optimize);
    const style = `fill="${hex(color)}"${opacity < 1 ? ` fill-opacity="${opacity.toFixed(2)}"` : ""}`;
    for (const d of outlines) shapes.push(`<path ${style} d="${placePath(d, view.width / scaled.width / 10, view.height)}"/>`);
  };

  if (soft) {
    const layers = findSoftLayers(image, soft);
    for (let p = 0; p < labels.length; p++) {
      const x = Math.floor(p % scaled.width / scale), y = Math.floor(p / scaled.width / scale), from = y * image.width + x;
      if (soft[from]) labels[p] = layers.labels[from];
      else if (mode === "photo" && image.data[from * 4 + 3] >= MIN_ALPHA) labels[p] = 0;
    }
    for (const [k, color] of layers.colors.entries()) {
      for (let p = 0; p < labels.length; p++) mask[p] = labels[p] === SOFT + k ? 1 : 0;
      // Solid shapes are drawn on top, so this can reach under all of them
      spread(mask, labels, -1, scaled.width, scaled.height, scale + 1);
      await draw(color, color[3] / 255);
    }
  }

  for (let k = 0; k < colors.length; k++) {
    let any = false, full = true;
    for (let p = 0; p < labels.length; p++) {
      mask[p] = labels[p] === k ? 1 : 0;
      if (mask[p]) any = true;
      if (labels[p] >= SOFT) full = false;
    }
    if (!any) continue;
    // The first colour can fill the whole picture if nothing is see-through
    if (full && !shapes.length && !simple) shapes.push(`<path fill="${hex(colors[k])}" d="M0 0H${view.width}V${view.height}H0z"/>`);
    else {
      spread(mask, labels, k, scaled.width, scaled.height, scale + 1);
      await draw(colors[k]);
    }
  }

  let photo = "";
  if (mode === "photo") {
    const reduced = reduceColors(scaled, optimize ? 64 : 128);
    for (let p = 0; p < labels.length; p++) if (labels[p] >= SOFT && labels[p] !== EMPTY) reduced.data[p * 4 + 3] = 0;
    photo = (await tools.photo(reduced, (optimize ? 3 : 2) + attempt * 2, optimize)).replace(/^[\s\S]*?<svg[^>]*>\s*|\s*<\/svg>\s*$/g, "");
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size.width}" height="${size.height}" viewBox="0 0 ${view.width} ${view.height}">${shapes.join("\n")}${photo}</svg>`;
}
