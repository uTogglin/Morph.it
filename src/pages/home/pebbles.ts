/**
 * A picture comes apart into pebbles and settles as a page. Everything comes from one seed, so it is the
 * same every time.
 *   1. fill the plane with stones of six sizes
 *   2. give each stone the ground nearest to it (weighted Voronoi), so that they fit like a dry stone wall
 *   3. the looser a stone is, the wider its gap and the rounder its corners
 */
import { accentAt, look } from "../../ui/look.ts";
import { WAVE } from "./wave-colours.ts";

type Point = [x: number, y: number];
type Rect = [x: number, y: number, w: number, h: number];
type Colour = number[];

export interface Scene {
  image: string;
  /** Size that all other numbers are in */
  W: number; H: number;
  seed: number;
  /** Size of the stones, and the gap between loose ones */
  size: number; gap: number;
  /** How far loose stones have moved, and how long they are stretched along the stream */
  lift: number; stretch: number;
  /** Where no stones go (the drop area), where the picture and the page are */
  clear: Rect; photo: Rect; page: Rect;
  /** The stream from the picture to the page, as a Bézier curve, and half its width along the way */
  curve: Point[];
  half: (t: number) => number;
  /** Where in the picture's width the colours of the stream start */
  from: number;
  /** How loose the picture is at a point (0 whole, 1 loose), and from where to where the page settles */
  loose: (x: number, y: number) => number;
  settle: [number, number];
  /** Writes the page */
  sheet: (k: CanvasRenderingContext2D, image: HTMLImageElement) => void;
}

enum Part { Stream, Photo, Page }
/** What a point belongs to: t along the stream, e across it (1 is its edge), v the same with a side, tx/ty its direction, L how loose, D how likely a stone is here */
interface Place { t: number; e: number; v: number; tx: number; ty: number; L: number; D: number; part: Part }
interface Stone extends Place { x: number; y: number; r: number; K: number; on: boolean }
interface Pebble {
  x: number; y: number; cx: number; cy: number; shape: Path2D; r: number; L: number; part: Part;
  turn: number; angle: number; colour: string; mixColour: () => string;
  /** 1: one colour, 0: shows the picture or the page */
  flat: number;
  phase: number; speed: number;
  /** Pushed aside by the mouse */
  sx: number; sy: number;
  now: [x: number, y: number, turn: number, scale: number];
}

const clamp = (v: number) => Math.max(0, Math.min(1, v));
export const smooth = (a: number, b: number, v: number) => { v = clamp((v - a) / (b - a)); return v * v * (3 - 2 * v); };
const between = (a: number, b: number, t: number) => a + (b - a) * t;
const blend = <T extends number[]>(a: T, b: number[], t: number) => a.map((v, i) => v + (b[i] - v) * t) as T;
const inside = (x: number, y: number, [rx, ry, w, h]: Rect) => x >= rx && y >= ry && x <= rx + w && y <= ry + h;
const rgb = (hex: string): Colour => [0, 2, 4].map(i => parseInt(hex.slice(i, i + 2), 16));

/** The part of a polygon on one side of a line */
function cut(polygon: Point[], nx: number, ny: number, d: number): Point[] {
  const out: Point[] = [];
  polygon.forEach((a, i) => {
    const b = polygon[(i + 1) % polygon.length], u = a[0] * nx + a[1] * ny - d, v = b[0] * nx + b[1] * ny - d;
    if (u <= 0) out.push(a);
    if ((u < 0) !== (v < 0)) { const t = u / (u - v); out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]); }
  });
  return out;
}

/** The colour of the picture at a point, 0 to 1 */
function pick(u: number, v: number): Colour {
  u = Math.abs(u) % 2;
  if (u > 1) u = 2 - u;
  const i = Math.min(69, Math.floor(u * 70)) + 70 * Math.min(46, Math.floor(clamp(v) * 47));
  return rgb(WAVE.substr(i * 6, 6));
}

/** Six tones of the accent, dark to light */
const accentTones = () => ([[.42, 1.25], [.57, 1.4], [.69, 1.2], [.8, .9], [.95, .12], [.85, .55]] as const)
  .map(([lightness, strength]) => rgb(accentAt(lightness, strength).slice(1)));

function makePebbles(scene: Scene) {
  const { W, H, size, photo, page, curve } = scene;
  let seed = scene.seed;
  const random = () => {
    seed |= 0; seed = seed + 0x6D2B79F5 | 0;
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
  const [px, py, pw, ph] = photo;

  const stream = Array.from({ length: 121 }, (_, i) => {
    const t = i / 120, u = 1 - t;
    const at = (k: 0 | 1) => u * u * u * curve[0][k] + 3 * u * u * t * curve[1][k] + 3 * u * t * t * curve[2][k] + t * t * t * curve[3][k];
    const slope = (k: 0 | 1) => 3 * u * u * (curve[1][k] - curve[0][k]) + 6 * u * t * (curve[2][k] - curve[1][k]) + 3 * t * t * (curve[3][k] - curve[2][k]);
    const a = slope(0), b = slope(1), n = Math.hypot(a, b);
    return [at(0), at(1), a / n, b / n];
  });
  const placeAt = (x: number, y: number): Place => {
    let nearest = 1e9, i = 0;
    stream.forEach((p, k) => { const d = (p[0] - x) ** 2 + (p[1] - y) ** 2; if (d < nearest) { nearest = d; i = k; } });
    const t = i / 120, p = stream[i], half = scene.half(t), side = (x - p[0]) * -p[3] + (y - p[1]) * p[2], e = Math.sqrt(nearest) / half;
    const place: Place = { t, e, v: side / half, tx: p[2], ty: p[3], L: 1, D: (i === 0 || i === 120) && e > .3 ? 0 : 1 - smooth(.72, 1.12, e), part: Part.Stream };
    if (inside(x, y, photo)) {
      const l = scene.loose(x, y);
      if (l < 1.6 || place.D < .05) { place.part = Part.Photo; place.L = clamp(l); place.D = Math.max(l < 1 ? 1 : 1 - smooth(1, 1.45, l), place.D); }
    }
    if (inside(x, y, page)) { place.part = Part.Page; place.L = 1 - smooth(scene.settle[0], scene.settle[1], Math.hypot(x - curve[3][0], y - curve[3][1])); place.D = 1; }
    return place;
  };

  // 1. Stones, the big ones first
  const stones: Stone[] = [], grid = new Map<number, Stone[]>(), CELL = 60;
  const key = (a: number, b: number) => (a + 100) * 1000 + b + 100;
  /** Runs `see` for the stones around a point until it returns false */
  const around = (x: number, y: number, r: number, see: (q: Stone) => boolean | void) => {
    const n = Math.ceil(r / CELL), a = Math.floor(x / CELL), b = Math.floor(y / CELL);
    for (let i = a - n; i <= a + n; i++) for (let j = b - n; j <= b + n; j++) for (const q of grid.get(key(i, j)) ?? []) if (see(q) === false) return false;
    return true;
  };
  for (const [radius, chance] of [[27, .5], [21, .7], [16.5, 1], [11.5, 1], [7.8, 1], [5, 1]]) {
    const r = radius * size, tries = W * H / (r * r) * 3.2;
    for (let i = 0; i < tries; i++) {
      const x = random() * (W + 80) - 40, y = random() * (H + 80) - 40;
      if (random() > chance) continue;
      const p = placeAt(x, y);
      const max = p.part === Part.Page ? 17 : p.part === Part.Photo && p.L < 1 ? 25 : p.e > 1.7 ? 17 : between(29, 5.5, smooth(.12, 1.05, p.e));
      const min = p.part === Part.Page ? 11 : p.part === Part.Photo && p.L < .5 ? 16 : p.e > 1.3 ? 16 : 0;
      if (radius > max || radius < min) continue;
      const K = 1 + scene.stretch * p.L * (p.part === Part.Page ? .3 : 1);
      const free = around(x, y, (r + 30 * size) * K, q => {
        const dx = q.x - x, dy = q.y - y;
        return Math.hypot((dx * p.tx + dy * p.ty) / K, dy * p.tx - dx * p.ty) > (q.r + r) * .93;
      });
      if (!free) continue;
      const stone: Stone = { x, y, r, K, ...p, on: random() < p.D };
      stones.push(stone);
      const cell = key(Math.floor(x / CELL), Math.floor(y / CELL));
      if (!grid.has(cell)) grid.set(cell, []);
      grid.get(cell)!.push(stone);
    }
  }

  // 2. and 3. Their shapes. Stones that haven't come loose stay one piece with the picture or the page.
  const whole = { photo: new Path2D(), page: new Path2D() };
  const pebbles: Pebble[] = [];
  let tones = accentTones();
  const tone = (l: number) => { l = clamp(l) * 3.999; const i = Math.floor(l); return blend(tones[i], tones[i + 1], l - i); };
  for (const o of stones) {
    if (!o.on) continue;
    const { L, tx, ty, K } = o, still = L < (o.part === Part.Page ? .14 : .03);
    const gap = still ? 0 : between(.7, scene.gap, L) + (L > .9 ? o.e * 1.6 : 0), R = o.r * between(6, 1.34, clamp(L * 3));
    let P: Point[] = Array.from({ length: 20 }, (_, i) => {
      const a = R * K * Math.cos(i * .31416), b = R * Math.sin(i * .31416);
      return [o.x + a * tx - b * ty, o.y + a * ty + b * tx];
    });
    const box = o.part === Part.Photo ? photo : o.part === Part.Page ? page : null;
    if (box && L < .5) {
      P = cut(P, -1, 0, -box[0]); P = cut(P, 0, -1, -box[1]);
      P = cut(P, 1, 0, box[0] + box[2]); P = cut(P, 0, 1, box[1] + box[3]);
    }
    if (o.part === Part.Photo) P = cut(P, 0, 1, py + ph - 1.5);
    around(o.x, o.y, (R + 34 * size) * K, q => {
      if (q === o || !P.length || box && L < .5 && q.part !== o.part) return;
      const dx = q.x - o.x, dy = q.y - o.y, a = (dx * tx + dy * ty) / K, b = dy * tx - dx * ty, d = Math.hypot(a, b);
      const m = (d * d + o.r * o.r - q.r * q.r) / (2 * d), na = a / d / K, nb = b / d, l = Math.hypot(na, nb);
      const nx = (na * tx - nb * ty) / l, ny = (na * ty + nb * tx) / l;
      P = cut(P, nx, ny, o.x * nx + o.y * ny + m / l - gap / 2);
    });
    if (P.length < 3 || L > .4 && P.some(p => p[1] < 3 || inside(p[0], p[1], scene.clear))) continue;
    let area = 0, edge = 0;
    P.forEach((a, i) => { const b = P[(i + 1) % P.length]; area += (a[0] * b[1] - b[0] * a[1]) / 2; edge += Math.hypot(a[0] - b[0], a[1] - b[1]); });
    if (L > .4 && (edge * edge / area > 21 || area < 14 * size)) continue; // no splinters
    if (still) {
      const path = o.part === Part.Photo ? whole.photo : whole.page;
      P.forEach((p, i) => i ? path.lineTo(...p) : path.moveTo(...p));
      path.closePath();
      continue;
    }
    const corner = between(.05, .25, clamp(L * 1.7));
    for (let k = 0; k < 3; k++) P = P.flatMap((a, i) => { const b = P[(i + 1) % P.length]; return [blend(a, b, corner), blend(a, b, 1 - corner)]; });
    let cx = 0, cy = 0;
    P.forEach(p => { cx += p[0] / P.length; cy += p[1] / P.length; });
    const shape = new Path2D();
    P.forEach((p, i) => i ? shape.lineTo(p[0] - cx, p[1] - cy) : shape.moveTo(p[0] - cx, p[1] - cy));
    shape.closePath();

    const isPhoto = o.part === Part.Photo, j = (random() - .5) * .24, t = isPhoto ? o.t * L * L : o.t;
    const spray = o.r < 13 * size && L > .8 && random() < .3;
    const own = spray ? pick(.27 + random() * .12, .27 + random() * .24) : isPhoto ? pick((cx - px) / pw, (cy - py) / ph)
      : pick(scene.from + o.t * .5 + (random() - .5) * .1, .52 + o.v * .4);
    const light = (own[0] * .3 + own[1] * .55 + own[2] * .15) / 255;
    const c1 = (light - .2) * 1.2 + (random() - .5) * .22, c2 = Math.max(smooth(.06, .5, t + j), isPhoto ? .75 * L * (1 - light) : 0);
    const c3 = clamp(light * .8 + random() * .5), c4 = smooth(.6, .97, t + j * 1.1);
    const mixColour = () => `rgb(${blend(blend(own, tone(c1), c2), blend(tones[5], [255, 255, 255], c3), c4).map(Math.round)})`;
    const go = L * L * (isPhoto ? scene.lift * (.8 + random() * .4) : 0);
    pebbles.push({
      x: cx + tx * go, y: cy + ty * go, cx, cy, shape, r: o.r, L, part: o.part,
      turn: (random() - .5) * .75 * L * L, angle: Math.atan2(ty, tx), colour: mixColour(), mixColour,
      flat: isPhoto ? (spray || L > .5 && P.some(p => !inside(p[0], p[1], [px + 1, py + 1, pw - 2, ph - 2])) ? 1 : smooth(.55, 1, L) * .8)
        : o.part === Part.Page ? smooth(.25, .8, L) : 1,
      phase: random() * 6.283, speed: .7 + random() * .6, sx: 0, sy: 0, now: [0, 0, 0, 1],
    });
  }
  pebbles.sort((a, b) => a.r - b.r);
  return { whole, pebbles, recolour() { tones = accentTones(); for (const p of pebbles) p.colour = p.mixColour(); } };
}

/** Draws the scene and lets it drift while it is on screen. Returns a function that ends it. */
export async function pebbles(canvas: HTMLCanvasElement, scene: Scene): Promise<() => void> {
  const { W, H, size, photo, page } = scene;
  const image = new Image();
  image.src = scene.image;
  await Promise.all([
    image.decode(),
    // Without the font the page is written in another one
    Promise.all([document.fonts.load('600 24px "Libre Franklin"'), document.fonts.load('400 13px "Libre Franklin"')]).catch(() => {}),
  ]);
  const { whole, pebbles, recolour } = makePebbles(scene);

  const sheet = document.createElement("canvas");
  sheet.width = page[2] * 3;
  sheet.height = page[3] * 3;
  const k = sheet.getContext("2d")!;
  k.scale(3, 3);
  k.fillStyle = "#fbf9fe";
  k.fillRect(0, 0, page[2], page[3]);
  scene.sheet(k, image);

  const ctx = canvas.getContext("2d")!, dots = Math.min(2, Math.max(1.5, devicePixelRatio || 1));
  canvas.width = W * dots;
  canvas.height = H * dots;
  const pattern = (source: HTMLImageElement | HTMLCanvasElement, [x, y, w]: Rect) => {
    const p = ctx.createPattern(source, "repeat")!;
    p.setTransform(new DOMMatrix().translate(x, y).scale(w / source.width));
    return p;
  };
  const wholes = [[whole.photo, pattern(image, photo), photo], [whole.page, pattern(sheet, page), page]] as const;

  let mouse: Point = [-999, -999];
  const draw = (time: number) => {
    ctx.setTransform(dots, 0, 0, dots, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const dark = look.theme !== "light";
    for (const [path, fill, rect] of wholes) {
      ctx.save();
      ctx.beginPath();
      ctx.roundRect(...rect, 8);
      ctx.clip();
      ctx.fillStyle = ctx.strokeStyle = fill;
      ctx.fill(path);
      ctx.lineWidth = 1.2;
      ctx.stroke(path);
      ctx.restore();
    }
    for (const o of pebbles) {
      const m = o.L * o.L, T = time / 1000 * .42 * o.speed, q = Math.sin(T + o.phase) - Math.sin(o.phase);
      const dx = Math.cos(o.angle) * q * 4.5 * m, dy = Math.sin(o.angle) * q * 4.5 * m + (Math.cos(T * .8 + o.phase) - Math.cos(o.phase)) * 2 * m;
      let tx = 0, ty = 0;
      const ax = o.x - mouse[0], ay = o.y - mouse[1], d = Math.hypot(ax, ay);
      if (d < 120 && d > 1) { const push = (1 - d / 120) ** 2 * 20 * m * (1.3 - o.r / 60); tx = ax / d * push; ty = ay / d * push; }
      o.sx += (tx - o.sx) * .12;
      o.sy += (ty - o.sy) * .12;
      o.now = [o.x + dx + o.sx, o.y + dy + o.sy, o.turn + q * .06 * m, 1 - .04 * m];
    }
    // Shadows
    for (const o of pebbles) {
      if (o.L < .15) continue;
      const [x, y, turn, scale] = o.now;
      ctx.setTransform(dots * scale, 0, 0, dots * scale, (x + 2 * o.L * size) * dots, (y + (3 + o.r * .12) * o.L * size) * dots);
      ctx.rotate(turn);
      ctx.fillStyle = dark ? `rgba(9,5,15,${.5 * o.L * (o.part === Part.Page ? o.L * .8 : 1)})` : `rgba(74,59,102,${.22 * o.L})`;
      ctx.fill(o.shape);
    }
    for (const o of pebbles) {
      const [x, y, turn, scale] = o.now;
      ctx.setTransform(dots * scale, 0, 0, dots * scale, x * dots, y * dots);
      ctx.rotate(turn);
      ctx.fillStyle = o.colour;
      ctx.fill(o.shape);
      if (o.part !== Part.Stream && o.flat < 1) {
        const [rx, ry, rw, rh] = o.part === Part.Photo ? photo : page;
        ctx.save();
        ctx.clip(o.shape);
        ctx.globalAlpha = 1 - o.flat;
        ctx.drawImage(o.part === Part.Photo ? image : sheet, rx - o.cx, ry - o.cy, rw, rh);
        ctx.restore();
      }
      if (o.L > .4) { ctx.lineWidth = .9; ctx.strokeStyle = `rgba(255,255,255,${.22 * o.L})`; ctx.stroke(o.shape); }
    }
  };
  let time = 0;
  draw(time);

  const ends: (() => void)[] = [look.onChange(() => { recolour(); draw(time); })];

  // Moves only while it can be seen, about 30 times a second
  const still = matchMedia("(prefers-reduced-motion: reduce)");
  let onScreen = false, frame = 0, last = 0;
  const step = (now: number) => {
    if (now - last > 30) { time += Math.min(60, now - last); last = now; draw(time); }
    frame = requestAnimationFrame(step);
  };
  const update = () => {
    cancelAnimationFrame(frame);
    if (onScreen && !still.matches && !document.hidden) frame = requestAnimationFrame(step);
  };
  const observer = new IntersectionObserver(entries => { onScreen = entries.at(-1)!.isIntersecting; update(); });
  observer.observe(canvas);
  still.addEventListener("change", update);
  document.addEventListener("visibilitychange", update);
  const follow = (e: PointerEvent) => {
    if (e.pointerType === "touch" || !onScreen) return;
    const r = canvas.getBoundingClientRect(), z = W / r.width;
    mouse = [(e.clientX - r.left) * z, (e.clientY - r.top) * z];
  };
  window.addEventListener("pointermove", follow);
  ends.push(() => {
    cancelAnimationFrame(frame);
    observer.disconnect();
    still.removeEventListener("change", update);
    document.removeEventListener("visibilitychange", update);
    window.removeEventListener("pointermove", follow);
  });
  return () => { for (const end of ends) end(); };
}
