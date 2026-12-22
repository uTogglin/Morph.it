import CommonFormats from "src/CommonFormats.ts";
import { hex, readSVG } from "./svgShapes.ts";
import { checkSize, defineHandler, encodePNG, escapeXML, format, Reader, result, Writer, type Pixels } from "./util.ts";

/** Windows metafiles: EMF and WMF to SVG, SVG to EMF (upstream request #760). From [MS-EMF] and [MS-WMF]. */

interface Pen { color: string; width: number; dash: string; none: boolean; cap: string; join: string }
interface Brush { color: string; none: boolean }
interface FontInfo { family: string; size: number; weight: number; italic: boolean; underline: boolean; strike: boolean; angle: number }
type Matrix = [number, number, number, number, number, number];
interface State {
  pen: Pen; brush: Brush; font: FontInfo; textColor: string; align: number; evenOdd: boolean; world: Matrix; miter: number;
  windowX: number; windowY: number; windowW: number; windowH: number; viewX: number; viewY: number; viewW: number; viewH: number; mode: number;
  x: number; y: number; clip: string;
}
const multiply = (a: Matrix, b: Matrix): Matrix => [a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3], a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3], a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5]];
const n = (v: number) => { if (!Number.isFinite(v)) throw new Error("The picture is damaged (bad position)."); return String(+v.toFixed(2)); };
const MAX_RECORDS = 1_000_000, MAX_OUTPUT = 64 * 1024 * 1024;

class Canvas {
  out: string[] = [];
  defs: string[] = [];
  size = 0;
  path: string[] | null = null;
  finished = "";
  stack: State[] = [];
  objects = new Map<number, { pen?: Pen; brush?: Brush; font?: FontInfo }>();
  state: State = {
    pen: { color: "#000000", width: 0, dash: "", none: false, cap: "round", join: "round" }, brush: { color: "#ffffff", none: false },
    font: { family: "Arial", size: 12, weight: 400, italic: false, underline: false, strike: false, angle: 0 }, textColor: "#000000", align: 0, evenOdd: true, miter: 10,
    world: [1, 0, 0, 1, 0, 0], windowX: 0, windowY: 0, windowW: 1, windowH: 1, viewX: 0, viewY: 0, viewW: 1, viewH: 1, mode: 1, x: 0, y: 0, clip: ""
  };
  /** Units per device pixel for the metric mapping modes. */
  constructor(readonly perMM = 96 / 25.4) {}
  emit(text: string) {
    if ((this.size += text.length) > MAX_OUTPUT) throw new Error("The picture is too complex.");
    this.out.push(this.state.clip ? `<g clip-path="url(#${this.state.clip})">${text}</g>` : text);
  }
  matrix(): Matrix {
    const s = this.state;
    let sx = 1, sy = 1;
    if (s.mode === 7 || s.mode === 8) {
      sx = s.viewW / (s.windowW || 1); sy = s.viewH / (s.windowH || 1);
      if (s.mode === 7) { const m = Math.min(Math.abs(sx), Math.abs(sy)); sx = Math.sign(sx) * m; sy = Math.sign(sy) * m; }
    } else if (s.mode > 1) { const unit = [0, 0, 0.1, 0.01, 0.254, 0.0254, 25.4 / 1440][s.mode] ?? 1; sx = unit * this.perMM; sy = -sx; }
    return multiply(s.world, [sx, 0, 0, sy, s.viewX - s.windowX * sx, s.viewY - s.windowY * sy]);
  }
  at(x: number, y: number): [number, number] { const m = this.matrix(); return [x * m[0] + y * m[2] + m[4], x * m[1] + y * m[3] + m[5]]; }
  p(x: number, y: number) { return this.at(x, y).map(n).join(" "); }
  scale() { const m = this.matrix(); return Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2])) || 1; }
  strokeStyle() {
    const { pen, miter } = this.state, width = Math.max(1, pen.width * this.scale());
    return pen.none ? `stroke="none"` : `stroke="${pen.color}" stroke-width="${n(width)}"${pen.dash ? ` stroke-dasharray="${pen.dash.split(" ").map(v => n(+v * width)).join(" ")}"` : ""}${pen.cap !== "butt" ? ` stroke-linecap="${pen.cap}"` : ""} stroke-linejoin="${pen.join}"${pen.join === "miter" ? ` stroke-miterlimit="${n(Math.max(1, miter))}"` : ""}`;
  }
  draw(d: string, fill: boolean, stroke = true) {
    if (!d) return;
    if (this.path) { this.path.push(d); return; }
    const { brush, evenOdd } = this.state, filled = fill && !brush.none;
    if (!filled && (!stroke || this.state.pen.none)) return;
    this.emit(`<path d="${d}" fill="${filled ? brush.color : "none"}"${filled && evenOdd ? ` fill-rule="evenodd"` : ""} ${stroke ? this.strokeStyle() : `stroke="none"`}/>`);
  }
  poly(points: [number, number][], close: boolean) { return points.length ? `M${points.map(p => this.p(...p)).join("L")}${close ? "Z" : ""}` : ""; }
  bezier(points: [number, number][]) {
    if (points.length < 4) return "";
    let d = `M${this.p(...points[0])}`;
    for (let i = 1; i + 2 < points.length; i += 3) d += `C${this.p(...points[i])} ${this.p(...points[i + 1])} ${this.p(...points[i + 2])}`;
    return d;
  }
  /** Continues from the current position, inside a path or on its own. */
  to(text: string, last: [number, number]) {
    const start = `M${this.p(this.state.x, this.state.y)}`;
    [this.state.x, this.state.y] = last;
    if (this.path) this.path.push(this.path.length ? text : start + text); else this.draw(start + text, false);
  }
  rect(l: number, t: number, r: number, b: number) { return this.poly([[l, t], [r, t], [r, b], [l, b]], true); }
  ellipse(l: number, t: number, r: number, b: number, from = 0, to = 2 * Math.PI, kind: "all" | "arc" | "chord" | "pie" = "all") {
    const cx = (l + r) / 2, cy = (t + b) / 2, rx = (r - l) / 2, ry = (b - t) / 2, count = Math.max(1, Math.ceil(Math.abs(to - from) / (Math.PI / 2) - 1e-9)), step = (to - from) / count, k = 4 / 3 * Math.tan(step / 4);
    const spot = (a: number, da = 0): string => this.p(cx + rx * (Math.cos(a) - da * Math.sin(a)), cy + ry * (Math.sin(a) + da * Math.cos(a)));
    let d = kind === "pie" ? `M${this.p(cx, cy)}L${spot(from)}` : `M${spot(from)}`;
    for (let i = 0; i < count; i++) { const a = from + i * step, e = a + step; d += `C${spot(a, k)} ${spot(e, -k)} ${spot(e)}`; }
    return d + (kind === "arc" ? "" : "Z");
  }
  arc(l: number, t: number, r: number, b: number, sx: number, sy: number, ex: number, ey: number, kind: "arc" | "chord" | "pie", clockwise = false) {
    const cx = (l + r) / 2, cy = (t + b) / 2, rx = Math.abs(r - l) / 2 || 1, ry = Math.abs(b - t) / 2 || 1;
    const from = Math.atan2((sy - cy) / ry, (sx - cx) / rx);
    let to = Math.atan2((ey - cy) / ry, (ex - cx) / rx);
    // Counter-clockwise on the screen means falling angles, because y points down
    if (clockwise) { while (to <= from) to += 2 * Math.PI; } else while (to >= from) to -= 2 * Math.PI;
    return this.ellipse(Math.min(l, r), Math.min(t, b), Math.max(l, r), Math.max(t, b), from, to, kind);
  }
  round(l: number, t: number, r: number, b: number, w: number, h: number) {
    const x = Math.min(Math.abs(w) / 2, Math.abs(r - l) / 2), y = Math.min(Math.abs(h) / 2, Math.abs(b - t) / 2), k = 0.5523, [cx, cy] = [x * (1 - k), y * (1 - k)];
    return `M${this.p(l + x, t)}L${this.p(r - x, t)}C${this.p(r - cx, t)} ${this.p(r, t + cy)} ${this.p(r, t + y)}L${this.p(r, b - y)}C${this.p(r, b - cy)} ${this.p(r - cx, b)} ${this.p(r - x, b)}L${this.p(l + x, b)}C${this.p(l + cx, b)} ${this.p(l, b - cy)} ${this.p(l, b - y)}L${this.p(l, t + y)}C${this.p(l, t + cy)} ${this.p(l + cx, t)} ${this.p(l + x, t)}Z`;
  }
  text(text: string, x: number, y: number, dx?: number[]) {
    text = text.replace(/\0+$/, "");
    const { font, align, textColor } = this.state;
    if (align & 1) { x = this.state.x; y = this.state.y; }
    if (!text.trim() || this.path) return;
    const size = Math.abs(font.size) * this.scale() * (font.size > 0 ? 0.88 : 1), [px, py] = this.at(x, y), anchor = (align & 6) === 6 ? "middle" : align & 2 ? "end" : "start";
    const drop = (align & 24) === 24 ? 0 : align & 8 ? -0.21 * size : 0.9 * size;
    const length = dx?.length === text.length && text.length > 1 ? dx.reduce((a, b) => a + b, 0) * Math.abs(this.matrix()[0] || this.scale()) : 0;
    this.emit(`<text x="${n(px)}" y="${n(py + drop)}" font-family="${escapeXML(font.family)}, sans-serif" font-size="${n(size)}" fill="${textColor}"${font.weight >= 600 ? ` font-weight="${font.weight}"` : ""}${font.italic ? ` font-style="italic"` : ""}${font.underline || font.strike ? ` text-decoration="${[font.underline && "underline", font.strike && "line-through"].filter(Boolean).join(" ")}"` : ""}${anchor !== "start" ? ` text-anchor="${anchor}"` : ""}${font.angle ? ` transform="rotate(${n(-font.angle / 10)} ${n(px)} ${n(py)})"` : ""}${length > 0 ? ` textLength="${n(length)}" lengthAdjust="spacingAndGlyphs"` : ""} xml:space="preserve">${escapeXML(text)}</text>`);
  }
  async image(picture: Pixels | null, x: number, y: number, w: number, h: number) {
    if (!picture) return;
    const png = await encodePNG(picture), m = this.matrix();
    let data = "";
    for (let i = 0; i < png.length; i += 8190) data += btoa(String.fromCharCode(...png.subarray(i, i + 8190)));
    this.emit(`<image width="1" height="1" preserveAspectRatio="none" transform="matrix(${[w * m[0], w * m[1], h * m[2], h * m[3]].map(v => String(+v.toFixed(4))).join(" ")} ${this.p(x, y)})" href="data:image/png;base64,${data}"/>`);
  }
  clip(d: string) {
    if (!d) { this.state.clip = ""; return; }
    const id = `c${this.defs.length + 1}`;
    this.defs.push(`<clipPath id="${id}"${this.state.clip ? ` clip-path="url(#${this.state.clip})"` : ""}><path d="${d}"/></clipPath>`);
    this.state.clip = id;
  }
  select(id: number) {
    const stock: Record<number, () => void> = {
      0: () => this.state.brush = { color: "#ffffff", none: false }, 1: () => this.state.brush = { color: "#c0c0c0", none: false }, 2: () => this.state.brush = { color: "#808080", none: false }, 3: () => this.state.brush = { color: "#404040", none: false },
      4: () => this.state.brush = { color: "#000000", none: false }, 5: () => this.state.brush = { color: "#000000", none: true }, 6: () => this.state.pen = { ...this.state.pen, color: "#ffffff", width: 0, none: false, dash: "" },
      7: () => this.state.pen = { ...this.state.pen, color: "#000000", width: 0, none: false, dash: "" }, 8: () => this.state.pen = { ...this.state.pen, none: true }
    };
    if (id >= 0x80000000) { stock[id - 0x80000000]?.(); return; }
    const o = this.objects.get(id);
    if (o?.pen) this.state.pen = o.pen;
    if (o?.brush) this.state.brush = o.brush;
    if (o?.font) this.state.font = o.font;
  }
  save() { if (this.stack.length > 10_000) throw new Error("The picture is damaged."); this.stack.push({ ...this.state }); }
  restore(count: number) {
    const keep = count < 0 ? this.stack.length + count : count - 1;
    if (keep >= 0 && keep < this.stack.length) { this.state = this.stack[keep]; this.stack.length = keep; }
  }
  svg(x: number, y: number, w: number, h: number, width: number, height: number) {
    if (!this.out.length) throw new Error("There is nothing drawable in this picture. It may use EMF+ only, which isn't supported.");
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${n(width)}" height="${n(height)}" viewBox="${[x, y, w, h].map(n).join(" ")}">\n${this.defs.length ? `<defs>${this.defs.join("")}</defs>\n` : ""}${this.out.join("\n")}\n</svg>\n`;
  }
}

const color = (r: Reader) => { const c: [number, number, number] = [r.u8(), r.u8(), r.u8()]; r.skip(1); return hex(c); };
const DASHES = ["", "3 1", "1 1", "3 1 1 1", "3 1 1 1 1 1"];
const makePen = (style: number, width: number, tint: string): Pen => ({
  color: tint, width: Math.abs(width), none: (style & 15) === 5, dash: DASHES[style & 15] ?? "",
  cap: ["round", "square", "butt"][style >> 8 & 15] ?? "round", join: ["round", "bevel", "miter"][style >> 12 & 15] ?? "round"
});

/** Device-independent bitmap: header and pixels. */
function readDIB(bytes: Uint8Array, header: number, data: number, usage: number): Pixels | null {
  const r = new Reader(bytes, header), size = r.u32();
  let width: number, height: number, bits: number, method = 0, used = 0;
  if (size === 12) { width = r.u16(); height = r.u16(); r.skip(2); bits = r.u16(); }
  else { width = r.i32(); height = r.i32(); r.skip(2); bits = r.u16(); method = r.u32(); r.skip(12); used = r.u32(); }
  const down = height < 0;
  height = Math.abs(height);
  checkSize(width, height, 50_000_000);
  if ((method !== 0 && method !== 3) || usage === 1 || ![1, 4, 8, 16, 24, 32].includes(bits)) return null;
  r.seek(header + size);
  const palette: number[][] = [];
  if (bits <= 8) for (let i = 0; i < Math.min(used || 1 << bits, 256); i++) { const [b, g, x] = r.take(3); if (size !== 12) r.skip(1); palette.push([x, g, b]); }
  const mask = method === 3 && bits > 8 ? [r.u32(), r.u32(), r.u32()] : bits === 16 ? [0x7c00, 0x3e0, 0x1f] : [0xff0000, 0xff00, 0xff];
  if (data < 0) data = r.pos;
  const stride = Math.ceil(width * bits / 32) * 4;
  if (data + stride * height > bytes.length) throw new Error("The picture inside this file is cut off.");
  const out = new Uint8ClampedArray(width * height * 4), pick = (v: number, m: number) => { const shift = 31 - Math.clz32(m & -m); return ((v & m) >>> shift) * 255 / (m >>> shift); };
  let alpha = false;
  for (let y = 0; y < height; y++) {
    const row = data + (down ? y : height - 1 - y) * stride;
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      if (bits <= 8) { const c = palette[bytes[row + (x * bits >> 3)] >> 8 - bits - x * bits % 8 & (1 << bits) - 1] ?? [0, 0, 0]; out[o] = c[0]; out[o + 1] = c[1]; out[o + 2] = c[2]; }
      else if (bits === 16) { const v = bytes[row + x * 2] | bytes[row + x * 2 + 1] << 8; mask.forEach((m, i) => { out[o + i] = m ? pick(v, m) : 0; }); }
      else { const i = row + x * bits / 8; out[o] = bytes[i + 2]; out[o + 1] = bytes[i + 1]; out[o + 2] = bytes[i]; if (bits === 32 && bytes[i + 3]) { out[o + 3] = bytes[i + 3]; alpha = true; } }
    }
  }
  if (!alpha) for (let i = 3; i < out.length; i += 4) out[i] = 255;
  return { width, height, data: out };
}
const crop = (p: Pixels | null, x: number, y: number, w: number, h: number): Pixels | null => {
  if (!p || (x === 0 && y === 0 && w === p.width && h === p.height) || w <= 0 || h <= 0 || x < 0 || y < 0 || x + w > p.width || y + h > p.height) return p;
  const data = new Uint8ClampedArray(w * h * 4);
  for (let row = 0; row < h; row++) data.set(p.data.subarray(((y + row) * p.width + x) * 4, ((y + row) * p.width + x + w) * 4), row * w * 4);
  return { width: w, height: h, data };
};

async function readEMF(bytes: Uint8Array): Promise<string> {
  const r = new Reader(bytes);
  if (r.u32() !== 1 || bytes.length < 88 || String.fromCharCode(...bytes.subarray(40, 44)) !== " EMF") throw new Error("This is not an EMF file.");
  const headerSize = r.u32(), bounds = [r.i32(), r.i32(), r.i32(), r.i32()], frame = [r.i32(), r.i32(), r.i32(), r.i32()];
  r.seek(72);
  const device = [r.u32(), r.u32()], mm = [r.u32() || 1, r.u32() || 1], c = new Canvas(device[0] / mm[0] || 96 / 25.4);
  r.seek(headerSize);
  for (let count = 0; ; count++) {
    if (count > MAX_RECORDS) throw new Error("The picture is too complex.");
    if (r.left < 8) throw new Error("The EMF file is cut off.");
    const start = r.pos, type = r.u32(), size = r.u32(), s = c.state;
    if (size < 8 || size % 4 || start + size > bytes.length) throw new Error("The EMF file is damaged or cut off.");
    if (type === 14) break;
    const point = (): [number, number] => [r.i32(), r.i32()], short = (): [number, number] => [r.i16(), r.i16()];
    const points = (small: boolean, total = r.u32()) => { if (total * (small ? 4 : 8) > start + size - r.pos) throw new Error("The EMF file is damaged."); return Array.from({ length: total }, small ? short : point); };
    const small = type >= 85 && type <= 92;
    switch (type) {
      case 2: case 85: r.skip(16); c.draw(c.bezier(points(small)), false); break;
      case 3: case 86: r.skip(16); c.draw(c.poly(points(small), true), true); break;
      case 4: case 87: r.skip(16); c.draw(c.poly(points(small), false), false); break;
      case 5: case 88: { r.skip(16); const p = points(small); let d = ""; for (let i = 0; i + 2 < p.length; i += 3) d += `C${c.p(...p[i])} ${c.p(...p[i + 1])} ${c.p(...p[i + 2])}`; if (d) c.to(d, p[Math.floor(p.length / 3) * 3 - 1]); break; }
      case 6: case 89: { r.skip(16); const p = points(small); if (p.length) c.to(p.map(q => `L${c.p(...q)}`).join(""), p.at(-1)!); break; }
      case 7: case 8: case 90: case 91: {
        r.skip(16);
        const groups = r.u32(), total = r.u32();
        if (groups * 4 > size) throw new Error("The EMF file is damaged.");
        const counts = Array.from({ length: groups }, () => r.u32()), all = points(small, total), close = type === 8 || type === 91;
        let at = 0;
        const d = counts.map(k => c.poly(all.slice(at, at += k), close));
        if (close) c.draw(d.join(""), true); else c.draw(d.join(""), false);
        break;
      }
      case 9: s.windowW = r.i32(); s.windowH = r.i32(); break;
      case 10: s.windowX = r.i32(); s.windowY = r.i32(); break;
      case 11: s.viewW = r.i32(); s.viewH = r.i32(); break;
      case 12: s.viewX = r.i32(); s.viewY = r.i32(); break;
      case 15: { const [x, y] = point(), tint = color(r), [px, py] = c.at(x, y); c.emit(`<rect x="${n(px)}" y="${n(py)}" width="1" height="1" fill="${tint}"/>`); break; }
      case 17: s.mode = r.u32(); break;
      case 19: s.evenOdd = r.u32() !== 2; break;
      case 22: s.align = r.u32(); break;
      case 24: s.textColor = color(r); break;
      case 27: [s.x, s.y] = point(); if (c.path) c.path.push(`M${c.p(s.x, s.y)}`); break;
      case 30: { const [l, t] = point(), [x, y] = point(); c.clip(c.rect(l, t, x, y)); break; }
      case 33: c.save(); break;
      case 34: c.restore(r.i32()); break;
      case 35: s.world = [r.f32(), r.f32(), r.f32(), r.f32(), r.f32(), r.f32()]; break;
      case 36: { const m: Matrix = [r.f32(), r.f32(), r.f32(), r.f32(), r.f32(), r.f32()], mode = r.u32(); s.world = mode === 1 ? [1, 0, 0, 1, 0, 0] : mode === 2 ? multiply(m, s.world) : mode === 3 ? multiply(s.world, m) : m; break; }
      case 37: c.select(r.u32()); break;
      case 38: { const id = r.u32(), style = r.u32(), width = r.i32(); r.skip(4); c.objects.set(id, { pen: makePen(style & 15, width, color(r)) }); break; }
      case 39: { const id = r.u32(), style = r.u32(); c.objects.set(id, { brush: { color: color(r), none: style === 1 } }); break; }
      case 40: c.objects.delete(r.u32()); break;
      case 42: { const [l, t] = point(), [x, y] = point(); c.draw(c.ellipse(l, t, x, y), true); break; }
      case 43: { const [l, t] = point(), [x, y] = point(); c.draw(c.rect(l, t, x, y), true); break; }
      case 44: { const [l, t] = point(), [x, y] = point(), [w, h] = point(); c.draw(c.round(l, t, x, y, w, h), true); break; }
      case 45: case 46: case 47: { const [l, t] = point(), [x, y] = point(), a = point(), b = point(); c.draw(c.arc(l, t, x, y, ...a, ...b, type === 45 ? "arc" : type === 46 ? "chord" : "pie"), type !== 45); break; }
      case 54: { const p = point(); c.to(`L${c.p(...p)}`, p); break; }
      case 58: s.miter = r.u32(); break;
      case 59: c.path = []; c.finished = ""; break;
      case 60: c.finished = c.path?.join("") ?? ""; c.path = null; break;
      case 61: c.path?.push("Z"); break;
      case 62: c.draw(c.finished, true, false); c.finished = ""; break;
      case 63: c.draw(c.finished, true); c.finished = ""; break;
      case 64: c.draw(c.finished, false); c.finished = ""; break;
      case 67: if (r.u32() === 5) s.clip = ""; c.clip(c.finished); c.finished = ""; break;
      case 68: c.path = null; c.finished = ""; break;
      case 75: { r.skip(4); if (r.u32() === 5) s.clip = ""; break; }
      case 76: case 77: case 81: case 80: case 114: {
        r.skip(16);
        const [x, y] = point();
        let w: number, h: number, sx: number, sy: number, sw: number, sh: number, usage = 0, header: number, data: number, op = 0xcc0020;
        if (type === 81) { [sx, sy, sw, sh] = [r.i32(), r.i32(), r.i32(), r.i32()]; header = r.u32(); r.skip(4); data = r.u32(); r.skip(4); usage = r.u32(); op = r.u32(); w = r.i32(); h = r.i32(); }
        else if (type === 80) { [sx, sy, sw, sh] = [r.i32(), r.i32(), r.i32(), r.i32()]; header = r.u32(); r.skip(4); data = r.u32(); r.skip(4); usage = r.u32(); w = sw; h = sh; }
        else { w = r.i32(); h = r.i32(); op = r.u32(); sx = r.i32(); sy = r.i32(); r.skip(28); usage = r.u32(); header = r.u32(); r.skip(4); data = r.u32(); r.skip(4); [sw, sh] = type === 76 ? [w, h] : [r.i32(), r.i32()]; if (type === 114) op = 0xcc0020; }
        if (!header) { if (op === 0xf00021 || op === 0x42 || op === 0xff0062) { const { brush } = s; if (op !== 0xf00021) s.brush = { color: op === 0x42 ? "#000000" : "#ffffff", none: false }; c.draw(c.rect(x, y, x + w, y + h), true, false); s.brush = brush; } break; }
        const picture = readDIB(bytes.subarray(start, start + size), header, data, usage);
        // StretchDIBits counts the source from the bottom row
        await c.image(picture && crop(picture, sx, type === 81 || type === 80 ? picture.height - sy - sh : sy, sw, sh), x, y, w, h);
        break;
      }
      case 82: {
        const id = r.u32(), height = r.i32(); r.skip(4);
        const angle = r.i32(); r.skip(4);
        const weight = r.i32(), italic = !!r.u8(), underline = !!r.u8(), strike = !!r.u8(); r.skip(5);
        c.objects.set(id, { font: { family: utf16(r.take(64)).split("\0")[0] || "Arial", size: height || 12, weight, italic, underline, strike, angle } });
        break;
      }
      case 83: case 84: {
        r.skip(28); // bounds, graphics mode and scale
        const [x, y] = point(), length = r.u32(), at = r.u32(), options = r.u32(), gaps = r.skip(16).u32(), wide = type === 84;
        if (at + length * (wide ? 2 : 1) > size) throw new Error("The EMF file is damaged.");

        const raw = bytes.subarray(start + at, start + at + length * (wide ? 2 : 1)), dx = gaps && gaps + length * 4 <= size && !(options & 0x2000) ? Array.from({ length }, (_, i) => r.view.getUint32(start + gaps + i * 4, true)) : undefined;
        if (!(options & 0x10)) c.text(wide ? utf16(raw) : new TextDecoder("windows-1252").decode(raw), x, y, dx); // glyph numbers can't be read as text
        break;
      }
      case 95: { const id = r.u32(); r.skip(16); const style = r.u32(), width = r.u32(), kind = r.u32(); c.objects.set(id, { pen: { ...makePen(style, width, color(r)), ...(kind === 1 && { none: true }) } }); break; }
    }
    r.seek(start + size);
  }
  // The frame is in 0.01 mm, the bounds in device pixels
  const px = device[0] / mm[0] / 100, py = device[1] / mm[1] / 100;
  let [x, y, w, h] = [frame[0] * px, frame[1] * py, (frame[2] - frame[0]) * px, (frame[3] - frame[1]) * py];
  const [bw, bh] = [bounds[2] - bounds[0] + 1, bounds[3] - bounds[1] + 1];
  // GDI+ often writes a frame that is too large by one factor in both directions
  const scaled = bw > 4 && bh > 4 && bw < w && Math.abs(w / bw / (h / bh) - 1) < 0.02 && Math.abs(bounds[0] - x) < 2 && Math.abs(bounds[1] - y) < 2;
  if (!(w > 0 && h > 0) || scaled) [x, y, w, h] = [bounds[0], bounds[1], bw, bh];
  if (!(w > 0 && h > 0)) throw new Error("The EMF file has no size.");
  return c.svg(x, y, w, h, w, h);
}
const utf16 = (b: Uint8Array) => new TextDecoder("utf-16le").decode(b);

async function readWMF(bytes: Uint8Array): Promise<string> {
  const r = new Reader(bytes), c = new Canvas(), s0 = c.state;
  let box: number[] | null = null, inch = 96;
  if (r.u32() === 0x9ac6cdd7) { r.skip(2); box = [r.i16(), r.i16(), r.i16(), r.i16()]; inch = r.u16() || 96; r.seek(22); } else r.seek(0);
  const start = r.pos, kind = r.u16(), words = r.u16();
  if ((kind !== 1 && kind !== 2) || words !== 9) throw new Error("This is not a WMF file.");
  r.seek(start + 18);
  s0.mode = 8;
  let sized = !!box, free: number[] = [], next = 0;
  if (box) { [s0.windowX, s0.windowY] = box; s0.windowW = box[2] - box[0]; s0.windowH = box[3] - box[1]; }
  const add = (o: { pen?: Pen; brush?: Brush; font?: FontInfo }) => { free.sort((a, b) => a - b); c.objects.set(free.shift() ?? next++, o); };
  // Everything is first drawn in window units, one unit for one pixel
  const fit = () => { const s = c.state; s.viewW = s.windowW; s.viewH = s.windowH; };
  fit();
  for (let count = 0; r.left >= 6; count++) {
    if (count > MAX_RECORDS) throw new Error("The picture is too complex.");
    const at = r.pos, size = r.u32() * 2, type = r.u16(), s = c.state;
    if (size < 6 || at + size > bytes.length) throw new Error("The WMF file is damaged or cut off.");
    if (!type) break;
    const yx = (): [number, number] => { const y = r.i16(); return [r.i16(), y]; }, points = (k: number) => Array.from({ length: k }, (): [number, number] => [r.i16(), r.i16()]);
    switch (type) {
      case 0x20b: [s.windowX, s.windowY] = yx(); break;
      case 0x20c: { [s.windowW, s.windowH] = yx(); if (!sized) { box = [s.windowX, s.windowY, s.windowX + s.windowW, s.windowY + s.windowH]; sized = true; } fit(); break; }
      case 0x106: s.evenOdd = r.u16() !== 2; break;
      case 0x12e: s.align = r.u16(); break;
      case 0x209: s.textColor = color(r); break;
      case 0x1e: c.save(); break;
      case 0x127: c.restore(r.i16()); break;
      case 0x12d: c.select(r.u16()); break;
      case 0x1f0: { const id = r.u16(); if (c.objects.delete(id)) free.push(id); break; }
      case 0x2fa: { const style = r.u16(), width = r.i16(); r.skip(2); add({ pen: makePen(style, width, color(r)) }); break; }
      case 0x2fc: { const style = r.u16(); add({ brush: { color: color(r), none: style === 1 } }); break; }
      case 0x2fb: { const height = r.i16(); r.skip(2); const angle = r.i16(); r.skip(2); const weight = r.i16(), italic = !!r.u8(), underline = !!r.u8(), strike = !!r.u8(); r.skip(5); add({ font: { family: new TextDecoder("windows-1252").decode(r.take(Math.min(32, at + size - r.pos))).split("\0")[0] || "Arial", size: height || 12, weight, italic, underline, strike, angle } }); break; }
      case 0xf7: case 0x6ff: case 0x142: case 0x1f9: add({ brush: { color: "#808080", none: type === 0xf7 || type === 0x6ff } }); break; // palettes, regions and pattern brushes also use a slot
      case 0x214: [s.x, s.y] = yx(); break;
      case 0x213: { const p = yx(); c.to(`L${c.p(...p)}`, p); break; }
      case 0x324: c.draw(c.poly(points(r.u16()), true), true); break;
      case 0x325: c.draw(c.poly(points(r.u16()), false), false); break;
      case 0x538: { const counts = Array.from({ length: r.u16() }, () => r.u16()); c.draw(counts.map(k => c.poly(points(k), true)).join(""), true); break; }
      case 0x41b: case 0x418: { const [x, y] = yx(), [l, t] = yx(); c.draw(type === 0x41b ? c.rect(l, t, x, y) : c.ellipse(l, t, x, y), true); break; }
      case 0x61c: { const [w, h] = yx(), [x, y] = yx(), [l, t] = yx(); c.draw(c.round(l, t, x, y, w, h), true); break; }
      case 0x817: case 0x81a: case 0x830: { const e = yx(), b = yx(), [x, y] = yx(), [l, t] = yx(); c.draw(c.arc(l, t, x, y, ...b, ...e, type === 0x817 ? "arc" : type === 0x81a ? "pie" : "chord"), type !== 0x817); break; }
      case 0x521: { const length = r.u16(), raw = r.take(length); r.skip(length & 1); const [x, y] = yx(); c.text(new TextDecoder("windows-1252").decode(raw), x, y); break; }
      case 0xa32: { const [x, y] = yx(), length = r.u16(), options = r.u16(); if (options & 6) r.skip(8); const raw = r.take(length); r.skip(length & 1); c.text(new TextDecoder("windows-1252").decode(raw), x, y, at + size - r.pos >= length * 2 ? Array.from({ length }, () => r.i16()) : undefined); break; }
      case 0x61d: { r.skip(4); const [w, h] = [r.i16(), r.i16()].reverse(), [x, y] = yx(); c.draw(c.rect(x, y, x + w, y + h), true, false); break; }
      case 0xb41: case 0xf43: {
        r.skip(4); const usage = type === 0xf43 ? r.u16() : 0;
        const sh = r.i16(), sw = r.i16(), sy = r.i16(), sx = r.i16(), h = r.i16(), w = r.i16(), y = r.i16(), x = r.i16();
        if (size > (type === 0xf43 ? 28 : 26) + 12) { const picture = readDIB(bytes.subarray(0, at + size), r.pos, -1, usage); await c.image(picture && crop(picture, sx, type === 0xf43 ? picture.height - sy - sh : sy, sw, sh), x, y, w, h); }
        break;
      }
    }
    r.seek(at + size);
  }
  if (!box || box[2] === box[0] || box[3] === box[1]) throw new Error("The WMF file has no size.");
  const w = Math.abs(box[2] - box[0]), h = Math.abs(box[3] - box[1]), scale = sized && inch !== 96 ? 96 / inch : Math.min(1, 1200 / Math.max(w, h));
  return c.svg(Math.min(0, box[2] - box[0]), Math.min(0, box[3] - box[1]), w, h, w * scale, h * scale);
}

async function writeEMF(bytes: Uint8Array): Promise<Uint8Array> {
  const { width, height, shapes } = await readSVG(bytes, 0.05), SCALE = 16;
  const w = new Writer();
  let records = 1;
  const record = (type: number, body: Uint8Array) => { w.u32(type).u32(8 + body.length).add(body); records++; };
  const u32s = (...v: number[]) => new Uint8Array(new Int32Array(v).buffer), at = (v: number) => Math.round(v * SCALE);
  const dpi = 96, mmW = Math.round(width / dpi * 2540), mmH = Math.round(height / dpi * 2540), description = "Morph.it\0SVG\0\0";
  // A 1920 x 1080 device at 96 dpi
  w.u32(1).u32(108 + description.length * 2).u32(0).u32(0).u32(Math.ceil(width)).u32(Math.ceil(height)).u32(0).u32(0).u32(mmW).u32(mmH).add(" EMF").u32(0x10000).u32(0).u32(0).u16(3).u16(0)
    .u32(description.length).u32(108).u32(0).u32(1920).u32(1080).u32(508).u32(286).u32(0).u32(0).u32(0).u32(508000).u32(285750);
  for (const c of description) w.u16(c.charCodeAt(0));
  record(17, u32s(8)); record(9, u32s(at(width), at(height))); record(11, u32s(Math.round(width), Math.round(height))); record(18, u32s(1));
  const tint = ([r, g, b]: readonly number[]) => r | g << 8 | b << 16;
  for (const shape of shapes) {
    record(19, u32s(shape.evenOdd ? 1 : 2));
    if (shape.fill) { record(39, u32s(1, 0, tint(shape.fill), 0)); record(37, u32s(1)); } else record(37, u32s(-0x7ffffffb));
    if (shape.stroke) { record(95, u32s(2, 0, 0, 0, 0, 0x12200, Math.max(1, at(shape.strokeWidth)), 0, tint(shape.stroke), 0, 0)); record(37, u32s(2)); } else record(37, u32s(-0x7ffffff8));
    record(59, new Uint8Array());
    for (const { points, closed } of shape.lines) {
      if (!points.length) continue;
      record(27, u32s(at(points[0][0]), at(points[0][1])));
      if (points.length > 1) record(6, u32s(0, 0, -1, -1, points.length - 1, ...points.slice(1).flatMap(p => [at(p[0]), at(p[1])])));
      if (closed) record(61, new Uint8Array());
    }
    record(60, new Uint8Array());
    record(shape.fill && shape.stroke ? 63 : shape.fill ? 62 : 64, u32s(0, 0, -1, -1));
    record(37, u32s(-0x7ffffffb)); record(37, u32s(-0x7ffffff8));
    if (shape.fill) record(40, u32s(1));
    if (shape.stroke) record(40, u32s(2));
  }
  record(14, u32s(0, 16, 20));
  w.patch32(48, w.length).patch32(52, records);
  const out = w.done();

  return out;
}

const EMF = (direction: "from" | "to") => format("Enhanced Metafile", "emf", "emf", "image/emf", ["image", "vector"], direction);
export const metafileReader = defineHandler("metafile", [
  EMF("from"), format("Windows Metafile", "wmf", "wmf", "image/wmf", ["image", "vector"], "from"), CommonFormats.SVG.builder("svg").allowTo()
], async (file, input, output) => result(file, output, await (input.internal === "emf" ? readEMF : readWMF)(file.bytes)), { maxBytes: 64 * 1024 * 1024 });

export const metafileWriter = defineHandler("metafilewriter", [CommonFormats.SVG.builder("svg").allowFrom(), EMF("to")],
  async (file, _input, output) => result(file, output, await writeEMF(file.bytes)), { maxBytes: 32 * 1024 * 1024 });
