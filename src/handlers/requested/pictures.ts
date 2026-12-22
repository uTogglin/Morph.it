import CommonFormats from "src/CommonFormats.ts";
import type { FileData } from "../../FormatHandler.ts";
import { getBaseName } from "../../utils/file-utils.ts";
import { checkSize, decodeImage, defineHandler, encodePNG, encodeText, format, Reader, result, startsWith, unzip, Writer, zip, type Pixels } from "./util.ts";

/** Pictures: VTF writing (upstream request #460), Microsoft Paint 1.0 (#440), MSX2 screens (#429), OpenRaster (#53). */

const PNG = (direction: "from" | "to") => direction === "from" ? CommonFormats.PNG.builder("png").allowFrom() : CommonFormats.PNG.builder("png").allowTo().markLossless();

// ---- Valve Texture Format ----

const to565 = (r: number, g: number, b: number) => Math.round(r * 31 / 255) << 11 | Math.round(g * 63 / 255) << 5 | Math.round(b * 31 / 255);
const from565 = (v: number) => [(v >> 11) * 255 / 31, (v >> 5 & 63) * 255 / 63, (v & 31) * 255 / 31];

/** DXT1, or DXT5 with alpha: each 4 × 4 block gets two colours along its main colour direction. */
function compress({ width, height, data }: Pixels, alpha: boolean): Uint8Array {
  const wide = Math.max(1, Math.ceil(width / 4)), high = Math.max(1, Math.ceil(height / 4)), size = alpha ? 16 : 8, out = new Uint8Array(wide * high * size), view = new DataView(out.buffer);
  const px = new Float64Array(64);
  for (let by = 0; by < high; by++) for (let bx = 0; bx < wide; bx++) {
    let at = (by * wide + bx) * size;
    for (let i = 0; i < 16; i++) {
      const from = (Math.min(height - 1, by * 4 + (i >> 2)) * width + Math.min(width - 1, bx * 4 + (i & 3))) * 4;
      for (let c = 0; c < 4; c++) px[i * 4 + c] = data[from + c];
    }
    if (alpha) {
      let top = 0, bottom = 255;
      for (let i = 0; i < 16; i++) { top = Math.max(top, px[i * 4 + 3]); bottom = Math.min(bottom, px[i * 4 + 3]); }
      out[at] = top; out[at + 1] = bottom;
      let bits = 0n;
      if (top > bottom) for (let i = 0; i < 16; i++) { const step = Math.round((top - px[i * 4 + 3]) * 7 / (top - bottom)); bits |= BigInt(step === 0 ? 0 : step === 7 ? 1 : step + 1) << BigInt(i * 3); }
      for (let i = 0; i < 6; i++) out[at + 2 + i] = Number(bits >> BigInt(i * 8) & 255n);
      at += 8;
    }
    // Main direction of the colours, by power iteration on their covariance
    const mean = [0, 0, 0], cov = [0, 0, 0, 0, 0, 0];
    for (let i = 0; i < 16; i++) for (let c = 0; c < 3; c++) mean[c] += px[i * 4 + c] / 16;
    for (let i = 0; i < 16; i++) { const r = px[i * 4] - mean[0], g = px[i * 4 + 1] - mean[1], b = px[i * 4 + 2] - mean[2]; cov[0] += r * r; cov[1] += r * g; cov[2] += r * b; cov[3] += g * g; cov[4] += g * b; cov[5] += b * b; }
    let axis = [cov[0] + 1e-3, cov[3] + 1.1e-3, cov[5] + 0.9e-3];
    for (let i = 0; i < 6; i++) { const [x, y, z] = axis, next = [cov[0] * x + cov[1] * y + cov[2] * z, cov[1] * x + cov[3] * y + cov[4] * z, cov[2] * x + cov[4] * y + cov[5] * z], length = Math.hypot(...next); if (length < 1e-9) break; axis = next.map(v => v / length); }
    let low = Infinity, up = -Infinity;
    const length = Math.hypot(...axis) || 1;
    for (let i = 0; i < 16; i++) { const t = ((px[i * 4] - mean[0]) * axis[0] + (px[i * 4 + 1] - mean[1]) * axis[1] + (px[i * 4 + 2] - mean[2]) * axis[2]) / length; low = Math.min(low, t); up = Math.max(up, t); }
    const end = (t: number) => to565(...mean.map((m, c) => Math.max(0, Math.min(255, m + axis[c] / length * t))) as [number, number, number]);
    let a = end(up), b = end(low);
    if (a < b) [a, b] = [b, a];
    view.setUint16(at, a, true); view.setUint16(at + 2, b, true);
    if (a === b) continue;
    const p = from565(a), q = from565(b), colours = [p, q, p.map((v, c) => (2 * v + q[c]) / 3), p.map((v, c) => (v + 2 * q[c]) / 3)];
    let picks = 0;
    for (let i = 0; i < 16; i++) {
      let best = 0, near = Infinity;
      colours.forEach((k, n) => { const d = (k[0] - px[i * 4]) ** 2 + (k[1] - px[i * 4 + 1]) ** 2 + (k[2] - px[i * 4 + 2]) ** 2; if (d < near) { near = d; best = n; } });
      picks |= best << i * 2;
    }
    view.setUint32(at + 4, picks >>> 0, true);
  }
  return out;
}
/** Halves an image, weighing colours by their alpha. */
function half({ width, height, data }: Pixels): Pixels {
  const w = Math.max(1, width >> 1), h = Math.max(1, height >> 1), out = new Uint8ClampedArray(w * h * 4), sx = width > 1 ? 1 : 0, sy = height > 1 ? width : 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const at = (y * (sy ? 2 : 1) * width + x * (1 + sx)) * 4, four = [at, at + sx * 4, at + sy * 4, at + (sx + sy) * 4], to = (y * w + x) * 4;
    const a = four.reduce((s, i) => s + data[i + 3], 0);
    for (let c = 0; c < 3; c++) out[to + c] = a ? four.reduce((s, i) => s + data[i + c] * data[i + 3], 0) / a : (data[four[0] + c] + data[four[3] + c]) / 2;
    out[to + 3] = a / 4;
  }
  return { width: w, height: h, data: out };
}
function writeVTF(image: Pixels): Uint8Array {
  let alpha = false;
  const mean = [0, 0, 0], count = image.data.length / 4;
  for (let i = 0; i < image.data.length; i += 4) { if (image.data[i + 3] < 255) alpha = true; for (let c = 0; c < 3; c++) mean[c] += (image.data[i + c] / 255) ** 2.2 / count; }
  const mips = [image];
  while (mips.at(-1)!.width > 1 || mips.at(-1)!.height > 1) mips.push(half(mips.at(-1)!));
  // The small preview is always DXT1 and at most 16 pixels wide or high
  const small = mips.find(m => m.width <= 16 && m.height <= 16)!;
  const w = new Writer().add("VTF\0").u32(7).u32(2).u32(80).u16(image.width).u16(image.height).u32(alpha ? 0x2000 : 0).u16(1).u16(0).u32(0);
  for (const v of mean) w.f32(v);
  w.u32(0).f32(1).u32(alpha ? 15 : 13).u8(mips.length).u32(13).u8(small.width).u8(small.height).u16(1).zeros(80 - 65);
  w.add(compress(small, false));
  for (const m of mips.reverse()) w.add(compress(m, alpha));
  return w.done();
}
export const vtfWriter = defineHandler("vtfwriter", [
  PNG("from"), format("Valve Texture Format", "vtf", "vtf", "image/x-vtf", "image", "to")
], async (file, _input, output) => {
  const image = await decodeImage(file.bytes), power = (v: number) => Math.min(4096, 2 ** Math.round(Math.log2(v))), width = power(image.width), height = power(image.height);
  if (width === image.width && height === image.height) return result(file, output, writeVTF(image));
  // Source games need sides that are powers of two
  const bitmap = await createImageBitmap(new Blob([file.bytes as BlobPart]), { colorSpaceConversion: "none", resizeWidth: width, resizeHeight: height, resizeQuality: "high" });
  const context = new OffscreenCanvas(width, height).getContext("2d")!;
  context.drawImage(bitmap, 0, 0);
  bitmap.close();
  return result(file, output, writeVTF({ width, height, data: context.getImageData(0, 0, width, height).data }));
});

// ---- Microsoft Paint 1.0 and 2.0 ----

/** Floyd–Steinberg: calls pick() with each wanted colour (0–255) and spreads the error. Transparent parts become white. */
function dither({ width, height, data }: Pixels, pick: (x: number, y: number, rgb: number[]) => number[]) {
  let now = new Float64Array((width + 2) * 3), next = new Float64Array((width + 2) * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const at = (y * width + x) * 4, a = data[at + 3] / 255, want = [0, 1, 2].map(c => data[at + c] * a + 255 * (1 - a) + now[(x + 1) * 3 + c]), got = pick(x, y, want);
      for (let c = 0; c < 3; c++) { const e = (want[c] - got[c]) / 16; now[(x + 2) * 3 + c] += e * 7; next[x * 3 + c] += e * 3; next[(x + 1) * 3 + c] += e * 5; next[(x + 2) * 3 + c] += e; }
    }
    [now, next] = [next, now.fill(0)];
  }
}
function readMSP(bytes: Uint8Array): Pixels {
  const old = startsWith(bytes, "DanM"), r = new Reader(bytes, 4);
  if (!old && !startsWith(bytes, "LinS")) throw new Error("This is not a Microsoft Paint 1.0 or 2.0 picture.");
  const width = r.u16(), height = r.u16(), row = Math.ceil(width / 8), data = new Uint8ClampedArray(width * height * 4);
  checkSize(width, height);
  r.seek(32);
  const sizes = old ? [] : Array.from({ length: height }, () => r.u16());
  for (let y = 0; y < height; y++) {
    const line = new Uint8Array(row).fill(255);
    if (old) line.set(r.take(row));
    else {
      const part = new Reader(r.take(sizes[y]));
      let at = 0;
      while (part.left && at < row) {
        const n = part.u8();
        if (n) { line.set(part.take(Math.min(n, part.left)).subarray(0, row - at), at); at += n; } else { const run = part.u8(), value = part.u8(); line.fill(value, at, at + run); at += run; }
      }
    }
    for (let x = 0; x < width; x++) { const i = (y * width + x) * 4; data[i] = data[i + 1] = data[i + 2] = line[x >> 3] >> 7 - (x & 7) & 1 ? 255 : 0; data[i + 3] = 255; }
  }
  return { width, height, data };
}
function writeMSP(image: Pixels): Uint8Array {
  const { width, height } = image, row = Math.ceil(width / 8), bits = new Uint8Array(row * height).fill(255), w = new Writer().add("DanM");
  if (width > 65535 || height > 65535) throw new Error("The picture is too large for this format.");
  dither(image, (x, y, [r, g, b]) => { const white = r * 0.299 + g * 0.587 + b * 0.114 >= 128; if (!white) bits[y * row + (x >> 3)] &= ~(128 >> (x & 7)); return white ? [255, 255, 255] : [0, 0, 0]; });
  const words = [width, height, 1, 1, 1, 1, width, height, 0, 0, 0, 0];
  // The header's words must give zero when combined
  words[10] = words.reduce((a, b) => a ^ b, 0x6144 ^ 0x4d6e);
  for (const v of words) w.u16(v);
  return w.zeros(4).add(bits).done();
}

// ---- MSX2 screen 8 ----

const MSX_WIDTH = 256, MSX_HEIGHT = 212, BLUES = [0, 2, 4, 7];
function readSC8(bytes: Uint8Array): Pixels {
  const r = new Reader(bytes);
  if (r.u8() !== 0xfe || r.u16() !== 0) throw new Error("This is not an MSX screen 8 picture.");
  r.skip(4);
  if (r.left < MSX_WIDTH * MSX_HEIGHT) throw new Error("The MSX picture is cut off, or it is for another screen mode.");
  const body = r.take(MSX_WIDTH * MSX_HEIGHT), data = new Uint8ClampedArray(body.length * 4);
  body.forEach((v, i) => data.set([(v >> 2 & 7) * 255 / 7, (v >> 5) * 255 / 7, BLUES[v & 3] * 255 / 7, 255], i * 4));
  return { width: MSX_WIDTH, height: MSX_HEIGHT, data };
}
function writeSC8(small: Pixels): Uint8Array {
  const out = new Uint8Array(7 + MSX_WIDTH * MSX_HEIGHT), left = MSX_WIDTH - small.width >> 1, top = MSX_HEIGHT - small.height >> 1, level = (v: number, n: number) => Math.max(0, Math.min(n, Math.round(v * n / 255)));
  // BSAVE header: first, last and start address
  out.set([0xfe, 0, 0, 0xff, 0xd3, 0, 0]);
  dither(small, (x, y, [r, g, b]) => {
    const red = level(r, 7), green = level(g, 7), wanted = b * 7 / 255, blue = BLUES.reduce((best, v, i) => Math.abs(v - wanted) < Math.abs(BLUES[best] - wanted) ? i : best, 0);
    out[7 + (y + top) * MSX_WIDTH + x + left] = green << 5 | red << 2 | blue;
    return [red * 255 / 7, green * 255 / 7, BLUES[blue] * 255 / 7];
  });
  return out;
}

const codecs = {
  msp: { info: ["Microsoft Paint 1.0 Picture", "image/x-msp"], read: readMSP, write: async (file: FileData) => writeMSP(await decodeImage(file.bytes)) },
  sc8: { info: ["MSX2 Screen 8 Picture (BSAVE)", "image/x-msx-sc8"], read: readSC8, write: async (file: FileData) => writeSC8(await decodeImage(file.bytes, MSX_WIDTH, MSX_HEIGHT)) }
};
export const retroPictureHandlers = Object.entries(codecs).map(([id, { info, read, write }]) => defineHandler(id, [
  CommonFormats.PNG.builder("png").allowFrom().allowTo().markLossless(), format(info[0], id, id, info[1], "image", "both")
], async (file, input, output) => input.internal === output.internal ? file : result(file, output, input.internal === "png" ? await write(file) : await encodePNG(read(file.bytes))), { maxBytes: 256 * 1024 * 1024 }));

// ---- OpenRaster ----

export const openRasterHandler = defineHandler("openraster", [
  CommonFormats.PNG.builder("png").allowFrom().allowTo(), format("OpenRaster", "ora", "ora", "image/openraster", "image", "both")
], async (file, input, output) => {
  if (input.internal === output.internal) return file;
  if (input.internal === "ora") {
    const archive = await unzip(file.bytes, "OpenRaster");
    if (!archive.has("mergedimage.png")) throw new Error("The OpenRaster file has no finished picture in it.");
    return result(file, output, await archive.read("mergedimage.png"));
  }
  const { width, height } = await decodeImage(file.bytes), small = await encodePNG(await decodeImage(file.bytes, 256, 256));
  return result(file, output, await zip([
    { name: "mimetype", bytes: encodeText("image/openraster") },
    { name: "stack.xml", bytes: encodeText(`<?xml version="1.0" encoding="UTF-8"?>\n<image version="0.0.3" w="${width}" h="${height}"><stack><layer name="Layer 1" src="data/layer0.png" x="0" y="0" opacity="1.0" visibility="visible" composite-op="svg:src-over"/></stack></image>`) },
    { name: "data/layer0.png", bytes: file.bytes }, { name: "mergedimage.png", bytes: file.bytes }, { name: "Thumbnails/thumbnail.png", bytes: small }
  ], true));
});

/** iWork files hold a picture of their first page, and older ones a PDF of all pages (#546, #90). */
export const iworkHandler = defineHandler("iwork", [
  format("Apple Pages Document", "pages", "pages", "application/vnd.apple.pages", "document", "from"),
  format("Apple Keynote Presentation", "key", "key", "application/vnd.apple.keynote", "presentation", "from"),
  format("Apple Numbers Spreadsheet", "numbers", "numbers", "application/vnd.apple.numbers", "spreadsheet", "from"),
  CommonFormats.JPEG.builder("jpeg").allowTo(), CommonFormats.PDF.builder("pdf").allowTo()
], async (file, _input, output) => {
  const archive = await unzip(file.bytes, "iWork"), find = (name: RegExp) => archive.names.find(n => name.test(n));
  if (output.internal === "pdf") {
    const pdf = find(/(^|\/)QuickLook\/Preview\.pdf$/i);
    if (!pdf) throw new Error("This document has no PDF inside. Convert it to JPEG to get a picture of its first page, or export a PDF from the app or iCloud.com.");
    return { name: `${getBaseName(file.name)}.pdf`, bytes: await archive.read(pdf) };
  }
  const picture = find(/(^|\/)preview\.jpg$/i) ?? find(/(^|\/)QuickLook\/Thumbnail\.jpg$/i) ?? find(/(^|\/)preview-web\.jpg$/i);
  if (!picture) throw new Error("This document has no preview picture inside.");
  return result(file, output, await archive.read(picture));
});
