import type { FileData, FileFormat, FormatHandler } from "../../FormatHandler.ts";
import { getBaseName } from "../../utils/file-utils.ts";

/** Largest input these handlers accept, unless a handler sets its own limit. */
const DEFAULT_MAX_BYTES = 512 * 1024 * 1024;

export type Direction = "from" | "to" | "both";

/** Short way to describe a format that CommonFormats doesn't have. */
export function format(
  name: string, id: string, extension: string, mime: string,
  category: string | string[], direction: Direction, lossless = false, internal = id
): FileFormat {
  return {
    name, format: id, extension, mime, category, lossless, internal,
    from: direction !== "to", to: direction !== "from"
  };
}

export interface CodecOptions {
  /** Receives all files at once instead of one at a time. */
  batch?: boolean;
  maxBytes?: number;
}

type Convert = (file: FileData, input: FileFormat, output: FileFormat, files: FileData[]) =>
  Promise<FileData | FileData[]> | FileData | FileData[];

/** Builds a handler from a format list and a function that converts one file. */
export function defineHandler(name: string, supportedFormats: FileFormat[], convert: Convert, options: CodecOptions = {}): FormatHandler {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  return {
    name,
    supportedFormats,
    ready: true,
    async init() { this.ready = true; },
    async doConvert(inputFiles, inputFormat, outputFormat) {
      if (!inputFiles.length) throw new Error("No input files.");
      for (const file of inputFiles) {
        if (!file.bytes.length) throw new Error(`"${file.name}" is empty.`);
        if (file.bytes.length > maxBytes) {
          throw new Error(`"${file.name}" is too large for this conversion (limit: ${Math.round(maxBytes / 1048576)} MB).`);
        }
      }
      const output: FileData[] = [];
      for (const file of options.batch ? inputFiles.slice(0, 1) : inputFiles) {
        output.push(...[await convert(file, inputFormat, outputFormat, inputFiles)].flat());
      }
      if (!output.length) throw new Error("The file has nothing to convert.");
      return output;
    }
  };
}

export const encodeText = (text: string): Uint8Array => new TextEncoder().encode(text);

/** Decodes UTF-8 (or UTF-16 with a BOM), falling back to Windows-1252. */
export function decodeText(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

/** Output file with the input's base name and the output format's extension. */
export function result(file: FileData, output: FileFormat, data: Uint8Array | string): FileData {
  return {
    name: `${getBaseName(file.name)}.${output.extension}`,
    bytes: typeof data === "string" ? encodeText(data) : data
  };
}

export const escapeXML = (text: string): string => text
  // Characters XML 1.0 doesn't allow at all
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, "")
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/** Parses XML and throws a readable error when it is malformed. */
export function parseXML(text: string, what: string): Document {
  const doc = new DOMParser().parseFromString(text.replace(/^\uFEFF/, "").trimStart(), "application/xml");
  if (doc.getElementsByTagName("parsererror").length) throw new Error(`This is not a valid ${what} file (broken XML).`);
  return doc;
}

/** Child elements with a given local name, ignoring the namespace. */
export const children = (node: Element | Document, name?: string): Element[] =>
  Array.from(node.children).filter(c => !name || c.localName === name);
export const childText = (node: Element, name: string): string | undefined =>
  children(node, name)[0]?.textContent?.trim() || undefined;
export const descendants = (node: Element | Document, name: string): Element[] =>
  Array.from(node.getElementsByTagNameNS("*", name));

export function csvLine(values: unknown[]): string {
  return values.map(value => {
    const text = value === null || value === undefined ? "" : typeof value === "object" ? JSON.stringify(value) : String(value);
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  }).join(",");
}
/** Turns records into CSV; the columns are the keys in order of appearance. */
export function toCSV(rows: Record<string, unknown>[]): string {
  const keys = [...new Set(rows.flatMap(row => Object.keys(row)))];
  return [csvLine(keys), ...rows.map(row => csvLine(keys.map(key => row[key])))].join("\r\n") + "\r\n";
}
export async function parseCSV(text: string): Promise<Record<string, string>[]> {
  const Papa = (await import("papaparse")).default;
  const { data } = Papa.parse<Record<string, string>>(text.replace(/^\uFEFF/, ""), { header: true, skipEmptyLines: "greedy" });
  if (!data.length) throw new Error("The CSV file has no rows.");
  return data;
}

/** Sequential reader over a byte array. Every read is bounds-checked. */
export class Reader {
  readonly view: DataView;
  constructor(readonly bytes: Uint8Array, public pos = 0, public littleEndian = true) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  get length(): number { return this.bytes.length; }
  get left(): number { return this.length - this.pos; }
  private step(size: number): number {
    if (size < 0 || this.pos + size > this.length) throw new Error("The file is damaged or cut off.");
    const at = this.pos;
    this.pos += size;
    return at;
  }
  seek(pos: number): this {
    if (!(pos >= 0 && pos <= this.length)) throw new Error("The file is damaged or cut off.");
    this.pos = pos;
    return this;
  }
  skip(size: number): this { this.step(size); return this; }
  u8(): number { return this.view.getUint8(this.step(1)); }
  i8(): number { return this.view.getInt8(this.step(1)); }
  u16(): number { return this.view.getUint16(this.step(2), this.littleEndian); }
  i16(): number { return this.view.getInt16(this.step(2), this.littleEndian); }
  u32(): number { return this.view.getUint32(this.step(4), this.littleEndian); }
  i32(): number { return this.view.getInt32(this.step(4), this.littleEndian); }
  f32(): number { return this.view.getFloat32(this.step(4), this.littleEndian); }
  f64(): number { return this.view.getFloat64(this.step(8), this.littleEndian); }
  /** 64-bit value as a number; rejects values a number can't hold. */
  u64(): number {
    const value = Number(this.view.getBigUint64(this.step(8), this.littleEndian));
    if (value > Number.MAX_SAFE_INTEGER) throw new Error("The file is damaged (impossible size).");
    return value;
  }
  take(size: number): Uint8Array { const at = this.step(size); return this.bytes.subarray(at, at + size); }
  ascii(size: number): string { return latin1(this.take(size)); }
}

export function latin1(bytes: Uint8Array): string {
  let text = "";
  for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return text;
}
export const fromLatin1 = (text: string): Uint8Array => Uint8Array.from(text, c => c.charCodeAt(0) & 255);

/** Growing byte buffer. */
export class Writer {
  private buffer = new Uint8Array(1024);
  private view = new DataView(this.buffer.buffer);
  length = 0;
  constructor(public littleEndian = true) {}
  private grow(size: number): number {
    const at = this.length;
    if (at + size > this.buffer.length) {
      const next = new Uint8Array(Math.max(this.buffer.length * 2, at + size));
      next.set(this.buffer.subarray(0, at));
      this.buffer = next;
      this.view = new DataView(next.buffer);
    }
    this.length += size;
    return at;
  }
  u8(value: number): this { const at = this.grow(1); this.view.setUint8(at, value); return this; }
  u16(value: number): this { const at = this.grow(2); this.view.setUint16(at, value, this.littleEndian); return this; }
  u32(value: number): this { const at = this.grow(4); this.view.setUint32(at, value, this.littleEndian); return this; }
  u64(value: number): this { const at = this.grow(8); this.view.setBigUint64(at, BigInt(value), this.littleEndian); return this; }
  f32(value: number): this { const at = this.grow(4); this.view.setFloat32(at, value, this.littleEndian); return this; }
  add(data: Uint8Array | string): this {
    const bytes = typeof data === "string" ? fromLatin1(data) : data;
    const at = this.grow(bytes.length);
    this.buffer.set(bytes, at);
    return this;
  }
  zeros(count: number): this { this.grow(Math.max(0, count)); return this; }
  /** Pads with zeros up to a multiple of `size`. */
  align(size: number): this { return this.zeros((size - this.length % size) % size); }
  /** Overwrites a 32-bit value written earlier. */
  patch32(at: number, value: number): this { this.view.setUint32(at, value, this.littleEndian); return this; }
  done(): Uint8Array { return this.buffer.slice(0, this.length); }
}

export function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
}

export const startsWith = (bytes: Uint8Array, magic: string, at = 0): boolean =>
  bytes.length >= at + magic.length && [...magic].every((c, i) => bytes[at + i] === c.charCodeAt(0));

/** Decompresses zlib, gzip or raw deflate data, never producing more than `limit` bytes. */
export async function inflate(bytes: Uint8Array, limit = 1024 * 1024 * 1024, raw = false): Promise<Uint8Array> {
  const { Inflate } = await import("pako");
  const stream = new Inflate({ raw, chunkSize: 1 << 20 } as any);
  const chunks: Uint8Array[] = [];
  let total = 0;
  stream.onData = (chunk: any) => {
    total += chunk.length;
    if (total > limit) throw new Error("The compressed data is larger than allowed.");
    chunks.push(chunk);
  };
  stream.onEnd = () => {};
  stream.push(bytes, true);
  if (stream.err) throw new Error("The compressed data is damaged.");
  return concat(...chunks);
}

/** Makes an archive entry name safe: no absolute paths, drive letters or "..". */
export function safePath(name: string): string {
  return name.replace(/\\/g, "/").replace(/[\u0000-\u001f:*?"<>|]/g, "_").split("/").filter(p => p && p !== "." && p !== "..").join("/") || "file";
}

/** Zips named files, renaming duplicates instead of dropping them. */
export async function zip(files: FileData[], store = false): Promise<Uint8Array> {
  const JSZip = (await import("jszip")).default;
  const archive = new JSZip();
  const used = new Set<string>();
  for (const file of files) {
    const path = safePath(file.name);
    const dot = path.lastIndexOf(".") > path.lastIndexOf("/") ? path.lastIndexOf(".") : path.length;
    let name = path;
    for (let i = 2; used.has(name.toLowerCase()); i++) name = `${path.slice(0, dot)} (${i})${path.slice(dot)}`;
    used.add(name.toLowerCase());
    archive.file(name, file.bytes);
  }
  return archive.generateAsync({ type: "uint8array", compression: store ? "STORE" : "DEFLATE" });
}

/** Opens a ZIP and returns a reader that refuses decompression bombs. */
export async function unzip(bytes: Uint8Array, what: string, limit = 1024 * 1024 * 1024) {
  const JSZip = (await import("jszip")).default;
  let archive: import("jszip");
  try {
    archive = await JSZip.loadAsync(bytes);
  } catch {
    throw new Error(`This is not a valid ${what} file.`);
  }
  let total = 0;
  const entries = Object.values(archive.files).filter(entry => !entry.dir);
  if (entries.length > 100_000) throw new Error("The archive has too many files.");
  return {
    names: entries.map(entry => entry.name),
    has: (name: string) => !!archive.files[name],
    async read(name: string): Promise<Uint8Array> {
      const entry = archive.files[name];
      if (!entry) throw new Error(`This is not a complete ${what} file ("${name}" is missing).`);
      total += (entry as any)._data?.uncompressedSize ?? 0;
      if (total > limit) throw new Error("The archive unpacks to more data than allowed.");
      return entry.async("uint8array");
    }
  };
}

export interface Pixels { width: number; height: number; data: Uint8ClampedArray }

export function checkSize(width: number, height: number, max = 100_000_000): void {
  if (!(width > 0 && height > 0 && width * height <= max)) throw new Error(`Unsupported image size (${width} × ${height}).`);
}
/** Decodes an image the browser can read, without colour or alpha changes. */
export async function decodeImage(bytes: Uint8Array, maxWidth = Infinity, maxHeight = Infinity): Promise<Pixels> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(new Blob([bytes as BlobPart]), { colorSpaceConversion: "none" });
  } catch {
    throw new Error("The image can't be read.");
  }
  const scale = Math.min(1, maxWidth / bitmap.width, maxHeight / bitmap.height);
  const width = Math.max(1, Math.round(bitmap.width * scale)), height = Math.max(1, Math.round(bitmap.height * scale));
  const context = new OffscreenCanvas(width, height).getContext("2d", { willReadFrequently: true })!;
  context.imageSmoothingQuality = "high";
  context.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();
  return { width, height, data: context.getImageData(0, 0, width, height).data };
}
export async function encodePNG({ width, height, data }: Pixels): Promise<Uint8Array> {
  checkSize(width, height);
  const canvas = new OffscreenCanvas(width, height);
  canvas.getContext("2d")!.putImageData(new ImageData(data as Uint8ClampedArray<ArrayBuffer>, width, height), 0, 0);
  return new Uint8Array(await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer());
}

/** Draws an SVG picture at its own size. */
export async function drawSVG(svg: string): Promise<Uint8Array> {
  const image = new Image();
  // A data URL, because pictures from blob URLs with HTML inside may not be exported
  const url = await new Promise<string>(done => {
    const reader = new FileReader();
    reader.onload = () => done(reader.result as string);
    reader.readAsDataURL(new Blob([svg], { type: "image/svg+xml" }));
  });
  await new Promise<void>((done, fail) => {
    image.onload = () => done();
    image.onerror = () => fail(new Error("The picture can't be drawn."));
    image.src = url;
  });
  checkSize(image.naturalWidth, image.naturalHeight);
  const canvas = document.createElement("canvas");
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  canvas.getContext("2d")!.drawImage(image, 0, 0);
  const blob = await new Promise<Blob | null>(done => canvas.toBlob(done, "image/png"));
  if (!blob) throw new Error("The picture is too large to draw.");
  return new Uint8Array(await blob.arrayBuffer());
}

export interface Sound { rate: number; channels: Int16Array[] }

/** Writes 16-bit PCM WAV. */
export function writeWav({ rate, channels }: Sound): Uint8Array {
  const count = channels.length, frames = channels[0]?.length ?? 0;
  if (!count || !frames) throw new Error("The file has no sound in it.");
  const out = new Uint8Array(44 + frames * count * 2), view = new DataView(out.buffer);
  out.set(fromLatin1("RIFF    WAVEfmt "));
  view.setUint32(4, out.length - 8, true);
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, count, true);
  view.setUint32(24, rate, true); view.setUint32(28, rate * count * 2, true);
  view.setUint16(32, count * 2, true); view.setUint16(34, 16, true);
  out.set(fromLatin1("data"), 36);
  view.setUint32(40, frames * count * 2, true);
  for (let c = 0; c < count; c++) {
    const samples = channels[c];
    for (let i = 0, at = 44 + c * 2; i < frames; i++, at += count * 2) view.setInt16(at, samples[i], true);
  }
  return out;
}

/** Reads PCM or float WAV into 16-bit samples. */
export function readWav(bytes: Uint8Array): Sound {
  if (!startsWith(bytes, "RIFF") || !startsWith(bytes, "WAVE", 8)) throw new Error("This is not a WAV file.");
  const r = new Reader(bytes, 12);
  let tag = 0, count = 0, rate = 0, bits = 0;
  while (r.left >= 8) {
    const id = r.ascii(4);
    let size = r.u32();
    if (id === "data") {
      if (!count || !rate) throw new Error("The WAV file has no format header.");
      // Streamed files leave the size open
      size = Math.min(size, r.left);
      const width = bits / 8, frames = Math.floor(size / (width * count));
      const view = r.view, start = r.pos;
      const read = (at: number): number => {
        if (tag === 3) return Math.max(-1, Math.min(1, bits === 64 ? view.getFloat64(at, true) : view.getFloat32(at, true))) * 32767;
        if (bits === 8) return (view.getUint8(at) - 128) * 256;
        // The top two bytes of a 16, 24 or 32-bit sample
        return view.getInt16(at + width - 2, true);
      };
      if (!(tag === 1 && [8, 16, 24, 32].includes(bits)) && !(tag === 3 && [32, 64].includes(bits))) {
        throw new Error("Only uncompressed WAV files can be read here.");
      }
      const channels = Array.from({ length: count }, (_, c) => {
        const samples = new Int16Array(frames);
        for (let i = 0; i < frames; i++) samples[i] = Math.round(read(start + (i * count + c) * width));
        return samples;
      });
      return { rate, channels };
    }
    const next = r.pos + size + (size & 1);
    if (id === "fmt ") {
      tag = r.u16(); count = r.u16(); rate = r.u32(); r.skip(6); bits = r.u16();
      if (tag === 0xfffe && size >= 26) { r.skip(8); tag = r.u16(); }
    }
    r.seek(Math.min(next, r.length));
  }
  throw new Error("The WAV file has no sound data.");
}

/** Averages all channels into one. */
export function toMono({ channels }: Sound): Int16Array {
  if (channels.length === 1) return channels[0];
  return channels[0].map((_, i) => channels.reduce((sum, c) => sum + c[i], 0) / channels.length);
}
/** Linear resampling, after a box filter when going down. */
export function resample(samples: Int16Array, from: number, to: number): Int16Array {
  if (from === to) return samples;
  const out = new Int16Array(Math.max(1, Math.floor(samples.length * to / from))), step = from / to;
  for (let i = 0; i < out.length; i++) {
    const at = i * step;
    if (step > 1) {
      let sum = 0, n = 0;
      for (let k = Math.floor(at); k < at + step && k < samples.length; k++) { sum += samples[k]; n++; }
      out[i] = n ? sum / n : 0;
    } else {
      const k = Math.floor(at), next = samples[Math.min(k + 1, samples.length - 1)];
      out[i] = samples[k] + (next - samples[k]) * (at - k);
    }
  }
  return out;
}
