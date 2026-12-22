import CommonFormats from "src/CommonFormats.ts";
import { hex, readSVG, type Point } from "./svgShapes.ts";
import { decodeText, defineHandler, format, Reader, result, startsWith, Writer } from "./util.ts";

/**
 * Embroidery machine files (upstream request #295), in units of 0.1 mm.
 * The format details follow pyembroidery (MIT licence).
 */

type Command = "stitch" | "jump" | "color";
interface Step { x: number; y: number; type: Command }
/** Steps have absolute positions, with y pointing down. One colour per "color" step, plus the first. */
interface Pattern { steps: Step[]; colors: number[] }

const MAX_STEPS = 2_000_000;
const DEFAULT_COLORS = [0x000000, 0xd32f2f, 0x1976d2, 0x388e3c, 0xfbc02d, 0x7b1fa2, 0xf57c00, 0x0097a7, 0x5d4037, 0xc2185b];

const PEC_COLORS = [0x000000, 0x0e1f7c, 0x0a55a3, 0x008777, 0x4b6baf, 0xed171f, 0xd15c00, 0x913697, 0xe49acb, 0x915fac, 0x9ed67d, 0xe8a900, 0xfeba35, 0xffff00, 0x70bc1f, 0xba9800, 0xa8a8a8, 0x7d6f00, 0xffffb3, 0x4f5556, 0x000000, 0x0b3d91, 0x770176, 0x293133, 0x2a1301, 0xf64a8a, 0xb27624, 0xfcbbc5, 0xfe370f, 0xf0f0f0, 0x6a1c8a, 0xa8ddc4, 0x2584bb, 0xfeb343, 0xfff36b, 0xd0a660, 0xd15400, 0x66ba49, 0x134a46, 0x878787, 0xd8ccc6, 0x435607, 0xfdd9de, 0xf993bc, 0x003822, 0xb2afd4, 0x686ab0, 0xefe3b9, 0xf73866, 0xb54b64, 0x132b1a, 0xc70156, 0xfe9e32, 0xa8deeb, 0x00673e, 0x4e2990, 0x2f7e20, 0xffcccc, 0xffd911, 0x095ba6, 0xf0f970, 0xe3f35b, 0xff9900, 0xfff08d, 0xffc8c8];
const JEF_COLORS = [0x000000, 0x000000, 0xffffff, 0xffff17, 0xff6600, 0x2f5933, 0x237336, 0x65c2c8, 0xab5a96, 0xf669a0, 0xff0000, 0xb1704e, 0x0b2f84, 0xe4c35d, 0x481a05, 0xac9cc7, 0xfcf294, 0xf999b7, 0xfab381, 0xc9a480, 0x970533, 0xa0b8cc, 0x7fc21c, 0xe5e5e5, 0x889b9b, 0x98d6bd, 0xb2e1e3, 0x368ba0, 0x4f83ab, 0x386a91, 0x071650, 0xf999a2, 0xf9676b, 0xe3311f, 0xe2a188, 0xb59474, 0xe4cf99, 0xffcb00, 0xe1add4, 0xc3007e, 0x80004b, 0x540571, 0xb10525, 0xcae0c0, 0x899856, 0x5c941a, 0x003114, 0x5dae94, 0x4cbf8f, 0x007772, 0x595b61, 0xfffff2, 0xb15818, 0xcb8a07, 0x986c80, 0x98692d, 0x4d3419, 0x4c330b, 0x33200a, 0x523a97, 0x0d217e, 0x1e77ac, 0xb2dd53, 0xf33689, 0xde649e, 0x984161, 0x4c5612, 0x4c881f, 0xe4de79, 0xcb8a1a, 0xcba21c, 0xff9805, 0xfcb257, 0xffe505, 0xf0331f, 0x1a842d, 0x386cae, 0xe3c4b4, 0xe3ac81];

class Builder {
  steps: Step[] = [];
  x = 0; y = 0;
  add(type: Command, dx = 0, dy = 0) { this.x += dx; this.y += dy; this.steps.push({ x: this.x, y: this.y, type }); }
}

function readDST(bytes: Uint8Array): Pattern {
  if (bytes.length < 515 || !startsWith(bytes, "LA:")) throw new Error("This is not a Tajima DST file.");
  const header = decodeText(bytes.subarray(0, 512)), b = new Builder();
  const colors = [...header.matchAll(/TC:#([0-9a-f]{6})/gi)].map(m => parseInt(m[1], 16));
  let sequin = false;
  for (let i = 512; i + 2 < bytes.length; i += 3) {
    const [b0, b1, b2] = [bytes[i], bytes[i + 1], bytes[i + 2]];
    const bit = (v: number, plus: number, minus: number) => (v >> plus & 1) - (v >> minus & 1);
    const dx = bit(b0, 0, 1) + 9 * bit(b0, 2, 3) + 3 * bit(b1, 0, 1) + 27 * bit(b1, 2, 3) + 81 * bit(b2, 2, 3);
    const dy = -(bit(b0, 7, 6) + 9 * bit(b0, 5, 4) + 3 * bit(b1, 7, 6) + 27 * bit(b1, 5, 4) + 81 * bit(b2, 5, 4));
    if ((b2 & 0xf3) === 0xf3) break;
    if ((b2 & 0xc3) === 0xc3) b.add("color", dx, dy);
    else if ((b2 & 0x43) === 0x43) { sequin = !sequin; b.add("jump", dx, dy); }
    else b.add((b2 & 0x83) === 0x83 ? "jump" : "stitch", dx, dy);
  }
  return { steps: b.steps, colors };
}

function readEXP(bytes: Uint8Array): Pattern {
  const r = new Reader(bytes), b = new Builder();
  while (r.left >= 2) {
    const x = r.i8(), y = r.i8();
    if (x !== -128) { b.add("stitch", x, -y); continue; }
    const control = y & 255;
    if (r.left < 2) break;
    const dx = r.i8(), dy = -r.i8();
    if (control === 0x80) continue; // thread trim
    if (control === 0x02) b.add("stitch", dx, dy);
    else if (control === 0x04) b.add("jump", dx, dy);
    else if (control === 0x01) { b.add("color"); if (dx || dy) b.add("jump", dx, dy); }
    else throw new Error("This is not a Melco EXP file.");
  }
  return { steps: b.steps, colors: [] };
}

function readJEF(bytes: Uint8Array): Pattern {
  const r = new Reader(bytes), start = r.u32();
  r.skip(20);
  const count = r.u32();
  if (start < 0x74 || start > bytes.length || count > 1000) throw new Error("This is not a Janome JEF file.");
  r.seek(116);
  const colors = Array.from({ length: count }, () => JEF_COLORS[Math.abs(r.i32()) % JEF_COLORS.length]);
  r.seek(start);
  const b = new Builder();
  while (r.left >= 2) {
    const x = r.i8(), y = r.i8();
    if (x !== -128) { b.add("stitch", x, -y); continue; }
    if (y === 0x10 || r.left < 2) break;
    const dx = r.i8(), dy = -r.i8();
    if (y === 0x02) b.add("jump", dx, dy); else if (y === 0x01) b.add("color", dx, dy); else break;
  }
  return { steps: b.steps, colors };
}

/** Threads listed in the PES header, from version 5 on. */
function pesThreads(r: Reader, version: string): number[] {
  const text = () => { r.skip(r.u8()); };
  const gaps: Record<string, number[]> = { "0050": [24, 24], "0055": [24, 24], "0056": [24, 24], "0060": [36, 24], "0070": [36, 24], "0080": [38, 26], "0090": [14, 30, 34], "0100": [14, 38, 34] };
  const gap = gaps[version];
  if (!gap) return [];
  try {
    r.skip(4);
    for (let i = 0; i < 5; i++) text();
    gap.forEach((n, i) => { r.skip(n); if (i < gap.length - 1) text(); });
    if (r.u16() || r.u16() || r.u16()) return []; // fills and motifs come before the threads
    return Array.from({ length: Math.min(r.u16(), 1000) }, () => {
      text();
      const color = r.u8() << 16 | r.u8() << 8 | r.u8();
      r.skip(5); text(); text(); text();
      return color;
    });
  } catch { return []; }
}
function readPES(bytes: Uint8Array): Pattern {
  const r = new Reader(bytes), magic = r.ascii(8);
  if (!/^#PE[SC]\d{4}$/.test(magic)) throw new Error("This is not a Brother PES file.");
  let threads: number[] = [];
  if (magic.startsWith("#PES")) { const at = r.u32(); threads = pesThreads(r, magic.slice(4)); r.seek(at); }
  const pec = r.pos;
  r.seek(pec + 48);
  const count = (r.u8() + 1) & 255, table = [...r.take(count)];
  let colors: number[];
  if (threads.length >= count) colors = threads.slice(0, count);
  else {
    // Fewer threads than blocks: each new palette number takes the next thread
    const map = new Map<number, number>();
    colors = table.map(n => { if (!map.has(n)) map.set(n, threads.shift() ?? PEC_COLORS[n % PEC_COLORS.length]); return map.get(n)!; });
  }
  r.seek(pec + 532);
  const b = new Builder();
  for (;;) {
    if (r.left < 2) break;
    let v = r.u8();
    if (v === 0xff) break;
    if (v === 0xfe && r.bytes[r.pos] === 0xb0) { r.skip(2); b.add("color"); continue; }
    let jump = false;
    const value = () => {
      if (!(v & 0x80)) return v > 63 ? v - 128 : v;
      if (v & 0x30) jump = true;
      const n = (v & 15) << 8 | r.u8();
      return n > 2047 ? n - 4096 : n;
    };
    const dx = value(); v = r.u8();
    const dy = value();
    b.add(jump ? "jump" : "stitch", dx, dy);
  }
  return { steps: b.steps, colors };
}

function readVP3(bytes: Uint8Array): Pattern {
  if (!startsWith(bytes, "%vsm%")) throw new Error("This is not a Husqvarna/Pfaff VP3 file.");
  const r = new Reader(bytes, 6, false), text = () => { r.skip(r.u16()); };
  text(); r.skip(7); text(); r.skip(32);
  const centerX = r.i32() / 100, centerY = -r.i32() / 100;
  r.skip(27); text(); r.skip(24); text();
  const count = r.u16(), b = new Builder(), colors: number[] = [];
  for (let i = 0; i < count; i++) {
    if (i) b.add("color");
    r.skip(3);
    const end = r.u32() + r.pos;
    const x = r.i32() / 100 + centerX, y = -r.i32() / 100 + centerY;
    b.add("jump", x - b.x, y - b.y);
    const shades = r.u8(); r.skip(1);
    let color = 0;
    for (let k = 0; k < shades; k++) { color = r.u8() << 16 | r.u8() << 8 | r.u8(); r.skip(3); }
    colors.push(color);
    r.skip(2); text(); text(); text(); r.skip(18);
    while (r.pos + 1 < end) {
      const dx = r.i8(), dy = r.i8();
      if (dx !== -128) b.add("stitch", dx, dy);
      else if (dy === 1) {
        const x = r.i16(), y = r.i16();
        b.add(Math.hypot(x, y) > 121 ? "jump" : "stitch", x, y); // no machine sews stitches over 12.1 mm
        if (r.pos + 1 < end) r.skip(2);
      }
    }
    r.seek(end);
  }
  return { steps: b.steps, colors };
}

/** Outlines become running stitches, filled areas become rows of stitches. */
async function readDrawing(bytes: Uint8Array): Promise<Pattern> {
  const { shapes } = await readSVG(bytes, 0.05), scale = 254 / 96;
  const b = new Builder(), colors: number[] = [];
  const goto = (x: number, y: number, type: Command) => {
    b.add(type, x - b.x, y - b.y);
    if (b.steps.length > 400_000) throw new Error("The drawing needs too many stitches. Use a smaller or simpler one.");
  };
  const sew = (from: Point, to: Point, length: number) => {
    const n = Math.max(1, Math.ceil(Math.hypot(to[0] - from[0], to[1] - from[1]) / length));
    for (let i = 1; i <= n; i++) goto(from[0] + (to[0] - from[0]) * i / n, from[1] + (to[1] - from[1]) * i / n, "stitch");
  };
  const use = (color: number) => { if (colors.at(-1) !== color) { if (colors.length) b.add("color"); colors.push(color); } };
  for (const shape of shapes) {
    const lines = shape.lines.map(l => ({ ...l, points: l.points.map(([x, y]): Point => [x * scale, y * scale]) }));
    if (shape.fill) {
      const edges = lines.flatMap(({ points }) => points.map((p, i) => [p, points[(i + 1) % points.length]] as const)).filter(([p, q]) => p[1] !== q[1]);
      let top = Infinity, bottom = -Infinity;
      for (const [p] of edges) { top = Math.min(top, p[1]); bottom = Math.max(bottom, p[1]); }
      const [r0, g0, b0] = shape.fill;
      let started = false, reverse = false;
      for (let y = top + 2; y < bottom; y += 4) { // rows 0.4 mm apart
        const crossings = edges.filter(([p, q]) => (p[1] <= y) !== (q[1] <= y)).map(([p, q]) => ({ x: p[0] + (y - p[1]) * (q[0] - p[0]) / (q[1] - p[1]), turn: q[1] > p[1] ? 1 : -1 })).sort((p, q) => p.x - q.x);
        const spans: [number, number][] = [];
        let winding = 0;
        crossings.forEach((c, i) => {
          winding += shape.evenOdd ? 1 : c.turn;
          const inside = shape.evenOdd ? winding & 1 : winding;
          if (inside && crossings[i + 1] && crossings[i + 1].x - c.x > 1) spans.push([c.x, crossings[i + 1].x]);
        });
        if (reverse) spans.reverse().forEach(s => s.reverse());
        for (const [i, [from, to]] of spans.entries()) {
          if (!started) use(r0 << 16 | g0 << 8 | b0);
          const near = started && i === 0 && Math.hypot(b.x - from, b.y - y) < 40;
          if (near) sew([b.x, b.y], [from, y], 30); else { goto(from, y, "jump"); goto(from, y, "stitch"); }
          started = true;
          sew([from, y], [to, y], 30);
        }
        reverse = !reverse;
      }
    }
    if (shape.stroke) {
      const [r0, g0, b0] = shape.stroke;
      use(r0 << 16 | g0 << 8 | b0);
      for (const { points, closed } of lines) {
        const path = closed ? [...points, points[0]] : points;
        goto(path[0][0], path[0][1], "jump"); goto(path[0][0], path[0][1], "stitch");
        let last = path[0];
        for (const [i, p] of path.entries()) {
          // Curves have very short segments: join them into 2.5 mm stitches
          if (i && (Math.hypot(p[0] - last[0], p[1] - last[1]) >= 15 || i === path.length - 1)) { sew(last, p, 25); last = p; }
        }
      }
    }
  }
  if (!b.steps.length) throw new Error("The drawing has no lines or areas to embroider (text must be converted to paths first).");
  return { steps: b.steps, colors };
}

interface Move { dx: number; dy: number; type: Command; x: number; y: number }
/** Rounds and centres the pattern and splits moves that are longer than the format allows. */
function* moves(pattern: Pattern, max: number): Generator<Move> {
  const { cx, cy } = bounds(pattern);
  let x = 0, y = 0;
  for (const step of pattern.steps) {
    const tx = Math.round(step.x - cx), ty = Math.round(step.y - cy);
    if (step.type === "color") { yield { dx: 0, dy: 0, type: "color", x, y }; if (tx === x && ty === y) continue; }
    const n = Math.max(1, Math.ceil(Math.max(Math.abs(tx - x), Math.abs(ty - y)) / max)), sx = x, sy = y;
    for (let i = 1; i <= n; i++) {
      const nx = Math.round(sx + (tx - sx) * i / n), ny = Math.round(sy + (ty - sy) * i / n);
      yield { dx: nx - x, dy: ny - y, type: step.type === "stitch" && i === n ? "stitch" : step.type === "stitch" ? "stitch" : "jump", x: nx, y: ny };
      x = nx; y = ny;
    }
  }
}
function bounds({ steps }: Pattern) {
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (const { x, y, type } of steps) if (type === "stitch") { left = Math.min(left, x); right = Math.max(right, x); top = Math.min(top, y); bottom = Math.max(bottom, y); }
  return { left, top, right, bottom, width: right - left, height: bottom - top, cx: Math.round((left + right) / 2), cy: Math.round((top + bottom) / 2) };
}

function writeDST(pattern: Pattern, name: string): Uint8Array {
  const steps = [...moves(pattern, 121)], box = bounds(pattern), half = (v: number) => String(Math.round(v / 2)).padStart(5);
  const last = steps.at(-1)!, signed = (v: number) => (v < 0 ? "-" : "+") + String(Math.abs(v)).padStart(5);
  const w = new Writer();
  w.add(`LA:${name.padEnd(16)}\rST:${String(steps.length + 1).padStart(7)}\rCO:${String(steps.filter(s => s.type === "color").length).padStart(3)}\r` +
    `+X:${half(box.width)}\r-X:${half(box.width)}\r+Y:${half(box.height)}\r-Y:${half(box.height)}\rAX:${signed(last.x)}\rAY:${signed(-last.y)}\rMX:+    0\rMY:+    0\rPD:******\r`);
  // Colours are an extension most programs read
  for (const color of pattern.colors.slice(0, 15)) w.add(`TC:${hexColor(color)},,\r`);
  w.add("\x1a").add(" ".repeat(512 - w.length));
  for (const step of steps) {
    if (step.type === "color") { w.add("\0\0\xc3"); continue; }
    let b0 = 0, b1 = 0, b2 = step.type === "jump" ? 0x83 : 3;
    // Balanced ternary digits, each with its own pair of bits
    const digit = (value: number, weight: number) => value > (weight - 1) / 2 ? 1 : value < -(weight - 1) / 2 ? -1 : 0;
    let x = step.dx, y = -step.dy, d: number;
    d = digit(x, 81); x -= 81 * d; if (d) b2 |= d > 0 ? 4 : 8;
    d = digit(x, 27); x -= 27 * d; if (d) b1 |= d > 0 ? 4 : 8;
    d = digit(x, 9); x -= 9 * d; if (d) b0 |= d > 0 ? 4 : 8;
    d = digit(x, 3); x -= 3 * d; if (d) b1 |= d > 0 ? 1 : 2;
    if (x) b0 |= x > 0 ? 1 : 2;
    d = digit(y, 81); y -= 81 * d; if (d) b2 |= d > 0 ? 32 : 16;
    d = digit(y, 27); y -= 27 * d; if (d) b1 |= d > 0 ? 32 : 16;
    d = digit(y, 9); y -= 9 * d; if (d) b0 |= d > 0 ? 32 : 16;
    d = digit(y, 3); y -= 3 * d; if (d) b1 |= d > 0 ? 128 : 64;
    if (y) b0 |= y > 0 ? 128 : 64;
    w.u8(b0).u8(b1).u8(b2);
  }
  return w.add("\0\0\xf3").done();
}

function writeEXP(pattern: Pattern): Uint8Array {
  const w = new Writer();
  for (const { dx, dy, type } of moves(pattern, 127)) {
    if (type === "color") { w.add("\x80\x01\0\0"); continue; }
    if (type === "jump") w.add("\x80\x04");
    w.u8(dx).u8(-dy);
  }
  return w.done();
}

const distance = (a: number, b: number) => {
  // "Redmean": a cheap stand-in for how different two colours look
  const [r1, r2] = [a >> 16, b >> 16], mean = (r1 + r2) / 2, r = r1 - r2, g = (a >> 8 & 255) - (b >> 8 & 255), l = (a & 255) - (b & 255);
  return (2 + mean / 256) * r * r + 4 * g * g + (2 + (255 - mean) / 256) * l * l;
};
/** Nearest palette numbers; neighbouring blocks with different colours never get the same one. */
function palette(colors: number[], table: number[]): number[] {
  const out: number[] = [];
  for (const [i, color] of colors.entries()) {
    let best = -1;
    for (let n = 1; n < table.length; n++) {
      if (i && colors[i - 1] !== color && out[i - 1] === n) continue;
      if (best < 0 || distance(color, table[n]) < distance(color, table[best])) best = n;
    }
    out.push(best);
  }
  return out;
}
/** One colour for each block, even when the file named fewer. */
function blockColors(pattern: Pattern): number[] {
  const blocks = pattern.steps.filter(s => s.type === "color").length + 1;
  return Array.from({ length: blocks }, (_, i) => pattern.colors[i] ?? DEFAULT_COLORS[i % DEFAULT_COLORS.length]);
}

function writeJEF(pattern: Pattern): Uint8Array {
  const steps = [...moves(pattern, 127)], colors = palette(blockColors(pattern), JEF_COLORS), box = bounds(pattern);
  const w = new Writer(), width = Math.round(box.width), height = Math.round(box.height), hw = Math.round(width / 2), hh = Math.round(height / 2);
  const now = new Date(), two = (v: number) => String(v).padStart(2, "0");
  w.u32(0x74 + colors.length * 8).u32(0x14);
  w.add(`${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}\0\0`);
  w.u32(colors.length).u32(steps.reduce((n, s) => n + (s.type === "stitch" ? 1 : 2), 1));
  w.u32(width < 500 && height < 500 ? 1 : width < 1260 && height < 1100 ? 3 : width < 1400 && height < 2000 ? 2 : width < 2000 && height < 2000 ? 4 : 0);
  w.u32(hw).u32(hh).u32(hw).u32(hh);
  for (const [x, y] of [[550, 550], [250, 250], [700, 1000], [700, 1000]]) {
    const ok = x >= hw && y >= hh;
    for (let i = 0; i < 2; i++) w.u32(ok ? x - hw : 0xffffffff).u32(ok ? y - hh : 0xffffffff);
  }
  for (const c of colors) w.u32(c);
  for (const _ of colors) w.u32(0x0d);
  for (const { dx, dy, type } of steps) {
    if (type !== "stitch") w.add(type === "color" ? "\x80\x01" : "\x80\x02");
    w.u8(dx).u8(-dy);
  }
  return w.add("\x80\x10").done();
}

function writePES(pattern: Pattern, name: string): Uint8Array {
  const colors = palette(blockColors(pattern), PEC_COLORS), box = bounds(pattern), w = new Writer();
  if (colors.length > 255) throw new Error("PES files can hold at most 255 colour changes.");
  // Version 1 with only the machine data (PEC) that every program and machine reads
  w.add("#PES0001").u32(22).zeros(10);
  w.add(`LA:${name.slice(0, 8).padEnd(16)}\r${" ".repeat(12)}\xff\0\x06\x26${" ".repeat(12)}`).u8(colors.length - 1);
  for (const c of colors) w.u8(c);
  w.add(" ".repeat(463 - colors.length));
  const start = w.length;
  w.zeros(5).add("\x31\xff\xf0").u16(Math.round(box.width)).u16(Math.round(box.height)).u16(0x1e0).u16(0x1b0);
  const long = (v: number, flag: number) => { const n = v & 0xfff; w.u8(0x80 | flag | n >> 8).u8(n & 255); };
  let second = true, first = true, jumping = true;
  for (const { dx, dy, type } of moves(pattern, 2047)) {
    if (type === "color") { if (jumping) w.u16(0); jumping = false; w.u8(0xfe).u8(0xb0).u8(second ? 2 : 1); second = !second; }
    else if (type === "jump") { const flag = first ? 0x10 : 0x20; long(dx, flag); long(dy, flag); jumping = true; }
    else { if (jumping && (dx || dy)) w.u16(0); jumping = false; for (const v of [dx, dy]) if (v > -64 && v < 63) w.u8(v & 127); else long(v, 0); }
    first = false;
  }
  w.u8(0xff);
  const out = w.length - start;
  // Preview pictures for the machine's screen: all colours, then one for each
  const icon = (block: number) => {
    const picture = new Uint8Array(6 * 38), s = Math.min(42 / (box.width || 1), 32 / (box.height || 1));
    let n = 0, px = NaN, py = NaN;
    for (const step of pattern.steps) {
      const x = 24 + (step.x - (box.left + box.right) / 2) * s, y = 19 + (step.y - (box.top + box.bottom) / 2) * s;
      if (step.type === "color") n++;
      else if (step.type === "stitch" && !Number.isNaN(px) && (block < 0 || n === block)) {
        const k = Math.max(1, Math.ceil(Math.max(Math.abs(x - px), Math.abs(y - py))));
        for (let i = 0; i <= k; i++) {
          const ix = Math.round(px + (x - px) * i / k), iy = Math.round(py + (y - py) * i / k);
          if (ix >= 0 && ix < 48 && iy >= 0 && iy < 38) picture[iy * 6 + (ix >> 3)] |= 1 << (ix & 7);
        }
      }
      px = x; py = y;
    }
    return picture;
  };
  for (let i = -1; i < colors.length; i++) w.add(icon(i));
  const bytes = w.done();
  bytes[start + 2] = out & 255; bytes[start + 3] = out >> 8 & 255; bytes[start + 4] = out >> 16 & 255;
  return bytes;
}

const hexColor = (c: number) => hex([c >> 16 & 255, c >> 8 & 255, c & 255]);
function writeSVG(pattern: Pattern): string {
  const box = bounds(pattern), margin = 20, colors = blockColors(pattern), n = (v: number) => +v.toFixed(1);
  const width = box.width + margin * 2, height = box.height + margin * 2;
  let block = 0, path = "", out = "", pen = false, x = 0, y = 0;
  const flush = () => { if (path) out += `<path stroke="${hexColor(colors[block])}" d="${path.trim()}"/>\n`; path = ""; pen = false; };
  for (const step of pattern.steps) {
    if (step.type === "color") { flush(); block++; }
    else if (step.type === "jump") pen = false;
    else { if (!pen) path += `M${n(x)} ${n(y)}`; path += `L${n(step.x)} ${n(step.y)}`; pen = true; }
    x = step.x; y = step.y;
  }
  flush();
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${n(width / 10)}mm" height="${n(height / 10)}mm" viewBox="${n(box.left - margin)} ${n(box.top - margin)} ${n(width)} ${n(height)}">\n<g fill="none" stroke-width="4" stroke-linecap="round" stroke-linejoin="round">\n${out}</g>\n</svg>\n`;
}

const machine = (name: string, id: string, mime: string, direction: "from" | "both") => format(name, id, id, mime, "vector", direction);
const formats = [
  machine("Tajima Embroidery", "dst", "application/x-dst", "both"),
  machine("Brother Embroidery", "pes", "application/x-pes", "both"),
  machine("Melco/Bernina Embroidery", "exp", "application/x-melco-exp", "both"),
  machine("Janome Embroidery", "jef", "application/x-jef", "both"),
  machine("Husqvarna/Pfaff Embroidery", "vp3", "application/x-vp3", "from"),
  machine("Brother Embroidery Card", "pec", "application/x-pec", "from"),
  CommonFormats.SVG.supported("svg", true, true)
];

export default defineHandler("embroidery", formats, async (file, input, output) => {
  const read: Record<string, (b: Uint8Array) => Pattern | Promise<Pattern>> = { dst: readDST, pes: readPES, pec: readPES, exp: readEXP, jef: readJEF, vp3: readVP3, svg: readDrawing };
  const pattern = await read[input.internal](file.bytes);
  if (pattern.steps.length > MAX_STEPS) throw new Error("The design has too many stitches.");
  if (!pattern.steps.some(s => s.type === "stitch")) throw new Error("The design has no stitches in it.");
  // A colour change after the last stitch starts nothing
  while (pattern.steps.at(-1)!.type !== "stitch") pattern.steps.pop();
  const box = bounds(pattern);
  if (Math.max(box.width, box.height) > 100_000) throw new Error("The file is damaged (the design is impossibly large).");
  const name = file.name.replace(/\.[^.]*$/, "").replace(/[^\x20-\x7e]/g, "_").slice(0, 16) || "Untitled";
  switch (output.internal) {
    case "dst": return result(file, output, writeDST(pattern, name));
    case "exp": return result(file, output, writeEXP(pattern));
    case "jef": return result(file, output, writeJEF(pattern));
    case "pes": return result(file, output, writePES(pattern, name));
    default: return result(file, output, writeSVG(pattern));
  }
}, { maxBytes: 64 * 1024 * 1024 });
