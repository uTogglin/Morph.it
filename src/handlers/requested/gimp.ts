import CommonFormats from "src/CommonFormats.ts";
import { checkSize, defineHandler, encodePNG, format, inflate, Reader, result, startsWith, type Pixels } from "./util.ts";

/** GIMP pictures: draws the visible layers over each other. */

const TILE = 64;
/** GIMP's layer modes (old and new numbers) and their canvas names. */
const MODES: Record<number, GlobalCompositeOperation> = {
  2: "destination-over", 3: "multiply", 4: "screen", 5: "overlay", 6: "difference", 7: "lighter", 9: "darken", 10: "lighten", 11: "hue", 12: "saturation", 13: "color", 14: "luminosity", 16: "color-dodge", 17: "color-burn", 18: "hard-light", 19: "soft-light",
  23: "overlay", 24: "hue", 25: "saturation", 26: "color", 27: "luminosity", 29: "destination-over", 30: "multiply", 31: "screen", 32: "difference", 33: "lighter", 35: "darken", 36: "lighten", 37: "hue", 38: "saturation", 39: "color", 40: "luminosity", 42: "color-dodge", 43: "color-burn", 44: "hard-light", 45: "soft-light", 52: "exclusion", 54: "darken", 55: "lighten", 56: "luminosity", 58: "destination-out"
};
/** Modes a canvas doesn't have, on values from 0 to 255. */
const OTHER_MODES: Record<number, (below: number, above: number) => number> = {
  8: (b, a) => b - a, 34: (b, a) => b - a, 15: (b, a) => b * 256 / (a + 1), 41: (b, a) => b * 256 / (a + 1),
  20: (b, a) => b - a + 128, 46: (b, a) => b - a + 128, 21: (b, a) => b + a - 128, 47: (b, a) => b + a - 128, 50: (b, a) => b + 2 * a - 255, 53: (b, a) => b + a - 255
};

interface Header { version: number; base: number; compression: number; colors: Uint8Array; sample: (view: DataView, at: number) => number; depth: number; alpha: (view: DataView, at: number) => number }

/** Bytes per value, and how to turn one into 0–255. */
function precision(version: number, code: number): Pick<Header, "sample" | "alpha" | "depth"> {
  const own = values(version, code, false);
  // Transparency is never gamma-corrected
  return { ...own, alpha: values(version, code, true).sample };
}
function values(version: number, code: number, plain: boolean): Pick<Header, "sample" | "depth"> {
  if (version < 4) code = 150;
  else if (version === 4) code = [150, 250, 300, 500, 600][code] ?? 0;
  else if (version < 7) code += code >= 400 ? 100 : 0;
  const linear = !plain && code % 100 === 0, little = version < 12;
  const finish = (v: number) => (linear ? v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055 : v) * 255;
  switch (Math.floor(code / 100)) {
    case 1: return { depth: 1, sample: linear ? (v, at) => finish(v.getUint8(at) / 255) : (v, at) => v.getUint8(at) };
    case 2: return { depth: 2, sample: (v, at) => finish(v.getUint16(at, little) / 65535) };
    case 3: return { depth: 4, sample: (v, at) => finish(v.getUint32(at, little) / 4294967295) };
    case 5: return { depth: 2, sample: (v, at) => {
      const bits = v.getUint16(at, little), exponent = bits >> 10 & 31, part = bits & 1023;
      return finish((bits & 0x8000 ? -1 : 1) * (exponent ? 2 ** (exponent - 15) * (1 + part / 1024) : 2 ** -24 * part));
    } };
    case 6: return { depth: 4, sample: (v, at) => finish(v.getFloat32(at, little)) };
    case 7: return { depth: 8, sample: (v, at) => finish(v.getFloat64(at, little)) };
  }
  throw new Error("This GIMP file uses an unknown colour depth.");
}

function properties(r: Reader): Map<number, Reader> {
  const found = new Map<number, Reader>();
  for (;;) {
    const type = r.u32(), size = r.u32();
    if (!type) return found;
    found.set(type, new Reader(r.take(size), 0, false));
  }
}

/** Each tile keeps the first bytes of all its pixels together, then the second ones, and so on. */
function unpackRuns(r: Reader, count: number, size: number): Uint8Array {
  const out = new Uint8Array(count * size);
  for (let plane = 0; plane < size; plane++) for (let i = 0; i < count;) {
    const code = r.u8();
    let length = code < 128 ? code + 1 : 256 - code;
    if (code === 127 || code === 128) length = r.u16();
    if (i + length > count) throw new Error("The GIMP file is damaged.");
    if (code < 128) { const value = r.u8(); while (length--) out[plane + i++ * size] = value; }
    else for (const value of r.take(length)) out[plane + i++ * size] = value;
  }
  return out;
}

/** All values of a layer or mask, with their size in bytes per pixel. */
async function readTiles(bytes: Uint8Array, at: number, pointer: (r: Reader) => number, header: Header) {
  const r = new Reader(bytes, at, false), width = r.u32(), height = r.u32(), size = r.u32();
  checkSize(width, height);
  if (size < 1 || size > 32) throw new Error("The GIMP file is damaged.");
  r.seek(pointer(r)).skip(8);
  const out = new Uint8Array(width * height * size);
  for (let y = 0; y < height; y += TILE) for (let x = 0; x < width; x += TILE) {
    const start = pointer(r), w = Math.min(TILE, width - x), h = Math.min(TILE, height - y);
    if (!start) throw new Error("The GIMP file is damaged.");
    const tile = new Reader(bytes, 0, false).seek(start), whole = w * h * size;
    let data: Uint8Array;
    if (header.compression === 0) data = tile.take(whole);
    else if (header.compression === 1) data = unpackRuns(tile, w * h, size);
    else if (header.compression === 2) data = await inflate(bytes.subarray(start, start + whole * 2 + 1024), whole);
    else throw new Error("This GIMP file uses an unknown compression.");
    if (data.length < whole) throw new Error("The GIMP file is damaged.");
    for (let row = 0; row < h; row++) out.set(data.subarray(row * w * size, (row + 1) * w * size), ((y + row) * width + x) * size);
  }
  return { width, height, size, data: out, view: new DataView(out.buffer) };
}

async function readXCF(bytes: Uint8Array): Promise<Pixels> {
  if (!startsWith(bytes, "gimp xcf ")) throw new Error("This is not a GIMP picture.");
  const r = new Reader(bytes, 9, false), version = Number(/^v(\d{3})/.exec(r.ascii(5))?.[1] ?? 0);
  const width = r.u32(), height = r.u32(), base = r.u32();
  checkSize(width, height);
  const header: Header = { version, base, ...precision(version, version >= 4 ? r.u32() : 0), compression: 0, colors: new Uint8Array() };
  const settings = properties(r), pointer = (from: Reader) => version >= 11 ? from.u64() : from.u32();
  header.compression = settings.get(17)?.u8() ?? 0;
  const map = settings.get(1);
  if (map) header.colors = map.take(map.u32() * 3);
  const offsets: number[] = [];
  for (let at = pointer(r); at; at = pointer(r)) offsets.push(at);

  const canvas = new OffscreenCanvas(width, height), context = canvas.getContext("2d", { willReadFrequently: true })!;
  // The file starts with the top layer
  for (const offset of offsets.reverse()) {
    const l = new Reader(bytes, 0, false).seek(offset).skip(8), type = l.u32();
    l.skip(l.u32());
    const p = properties(l), pixels = pointer(l), maskAt = pointer(l);
    if (p.get(8)?.u32() === 0) continue;
    // A group already holds the picture of the layers inside it
    if ((p.get(30)?.length ?? 0) > 4) continue;
    const opacity = p.get(33)?.f32() ?? (p.get(6)?.u32() ?? 255) / 255, mode = p.get(7)?.u32() ?? 0;
    const place = p.get(15), left = place?.i32() ?? 0, top = place?.i32() ?? 0;
    if (!opacity) continue;

    const layer = await readTiles(bytes, pixels, pointer, header), count = layer.width * layer.height, data = new Uint8ClampedArray(count * 4);
    const { depth, sample } = header, kind = type >> 1, hasAlpha = !!(type & 1), alphaAt = (kind === 0 ? 3 : 1) * depth;
    if (layer.size !== (alphaAt + (hasAlpha ? depth : 0))) throw new Error("The GIMP file is damaged.");
    for (let i = 0; i < count; i++) {
      const from = i * layer.size, to = i * 4;
      if (kind === 2) { const color = layer.data[from] * 3; for (let c = 0; c < 3; c++) data[to + c] = header.colors[color + c]; }
      else if (kind === 1) data[to] = data[to + 1] = data[to + 2] = sample(layer.view, from);
      else for (let c = 0; c < 3; c++) data[to + c] = sample(layer.view, from + c * depth);
      data[to + 3] = hasAlpha ? header.alpha(layer.view, from + alphaAt) : 255;
    }
    if (maskAt && (p.get(11)?.u32() ?? 1)) {
      const m = new Reader(bytes, 0, false).seek(maskAt).skip(8);
      m.skip(m.u32());
      properties(m);
      const mask = await readTiles(bytes, pointer(m), pointer, header);
      if (mask.width === layer.width && mask.height === layer.height) {
        for (let i = 0; i < count; i++) data[i * 4 + 3] = data[i * 4 + 3] * header.alpha(mask.view, i * mask.size) / 255;
      }
    }
    const blend = OTHER_MODES[mode];
    if (blend) {
      const below = context.getImageData(left, top, layer.width, layer.height).data;
      for (let i = 0; i < data.length; i += 4) {
        // Without anything below, the layer shows as it is
        const share = below[i + 3] / 255;
        for (let c = 0; c < 3; c++) data[i + c] = Math.max(0, Math.min(255, blend(below[i + c], data[i + c]))) * share + data[i + c] * (1 - share);
      }
    }
    const picture = new OffscreenCanvas(layer.width, layer.height);
    picture.getContext("2d")!.putImageData(new ImageData(data, layer.width, layer.height), 0, 0);
    context.globalAlpha = Math.min(1, opacity);
    context.globalCompositeOperation = MODES[mode] ?? "source-over";
    context.drawImage(picture, left, top);
  }
  return { width, height, data: context.getImageData(0, 0, width, height).data };
}

export const gimpHandler = defineHandler("gimp", [
  format("GIMP Picture", "xcf", "xcf", "image/x-xcf", "image", "from"), CommonFormats.PNG.builder("png").allowTo().markLossless()
], async (file, _input, output) => result(file, output, await encodePNG(await readXCF(file.bytes))));
