import CommonFormats from "src/CommonFormats.ts";
import { defineHandler, format, latin1, result, startsWith, zip } from "./util.ts";

/** Binary data written as text (upstream request #119): Intel HEX, Motorola S-records, uuencode and xxencode. */

interface Image { parts: { at: number; data: number[] }[]; start?: number; name?: string }

const MAX_SPAN = 64 * 1024 * 1024;
const byte = (n: number) => (n & 255).toString(16).toUpperCase().padStart(2, "0");
const bytesOf = (digits: string) => Array.from({ length: digits.length / 2 }, (_, i) => Number.parseInt(digits.slice(i * 2, i * 2 + 2), 16));
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0) & 255;

function add(image: Image, at: number, data: number[]): void {
  const last = image.parts[image.parts.length - 1];
  if (last && last.at + last.data.length === at) for (const value of data) last.data.push(value);
  else if (data.length) image.parts.push({ at, data: [...data] });
}
function lines(bytes: Uint8Array): string[] { return latin1(bytes).split(/\r\n?|\n/).map(l => l.trim()).filter(Boolean); }

function readIntel(bytes: Uint8Array): Image {
  const image: Image = { parts: [] };
  let base = 0, ended = false;
  lines(bytes).forEach((line, i) => {
    if (ended || line[0] !== ":" && i > 0 && !image.parts.length && line.startsWith(";")) return;
    if (!/^:([0-9a-f]{2}){5,}$/i.test(line)) throw new Error(`This is not a valid Intel HEX file (line ${i + 1}).`);
    const record = bytesOf(line.slice(1)), [size, high, low, type] = record, data = record.slice(4, -1);
    if (size !== data.length || sum(record)) throw new Error(`Line ${i + 1} of the Intel HEX file is damaged.`);
    if (type === 0) add(image, base + (high << 8 | low), data);
    else if (type === 1) ended = true;
    else if (type === 2) base = (data[0] << 8 | data[1]) * 16;
    else if (type === 4) base = (data[0] << 8 | data[1]) * 65536;
    else if (type === 3) image.start = (data[0] << 8 | data[1]) * 16 + (data[2] << 8 | data[3]);
    else if (type === 5) image.start = (data[0] << 24 | data[1] << 16 | data[2] << 8 | data[3]) >>> 0;
    else throw new Error(`Line ${i + 1} of the Intel HEX file has an unknown type.`);
  });
  return image;
}
function readMotorola(bytes: Uint8Array): Image {
  const image: Image = { parts: [] };
  lines(bytes).forEach((line, i) => {
    if (!/^S\d([0-9a-f]{2}){3,}$/i.test(line)) throw new Error(`This is not a valid S-record file (line ${i + 1}).`);
    const type = Number(line[1]), record = bytesOf(line.slice(2)), wide = [2, 2, 3, 4, 0, 2, 3, 4, 3, 2][type];
    if (record[0] !== record.length - 1 || sum(record) !== 255) throw new Error(`Line ${i + 1} of the S-record file is damaged.`);
    const at = record.slice(1, 1 + wide).reduce((a, b) => a * 256 + b, 0), data = record.slice(1 + wide, -1);
    if (type >= 1 && type <= 3) add(image, at, data);
    else if (type === 0) image.name = String.fromCharCode(...data).replace(/[^\x20-\x7e]/g, "");
    else if (type >= 7 && at) image.start = at;
  });
  return image;
}

const chunks = (data: number[], at: number, size: number) => {
  const out: [number, number[]][] = [];
  // Records don't cross a 64 KB border
  for (let i = 0; i < data.length;) { const n = Math.min(size, data.length - i, 65536 - (at + i) % 65536); out.push([at + i, data.slice(i, i + n)]); i += n; }
  return out;
};
function writeIntel(image: Image): string {
  const out: string[] = [], line = (type: number, at: number, data: number[]) => { const r = [data.length, at >> 8 & 255, at & 255, type, ...data]; out.push(":" + [...r, -sum(r)].map(byte).join("")); };
  let base = 0;
  for (const { at, data } of image.parts) for (const [address, row] of chunks(data, at, 16)) {
    const high = Math.floor(address / 65536);
    if (high !== base) line(4, 0, [high >> 8, high & 255]);
    base = high;
    line(0, address & 65535, row);
  }
  const s = image.start;
  if (s !== undefined) line(5, 0, [s >>> 24, s >> 16 & 255, s >> 8 & 255, s & 255]);
  line(1, 0, []);
  return out.join("\r\n") + "\r\n";
}
function writeMotorola(image: Image): string {
  const top = Math.max(image.start ?? 0, ...image.parts.map(p => p.at + p.data.length - 1)), wide = top > 0xffffff ? 4 : top > 0xffff ? 3 : 2, out: string[] = [];
  const line = (type: number, at: number, size: number, data: number[]) => { const r = [size + data.length + 1, ...Array.from({ length: size }, (_, i) => Math.floor(at / 256 ** (size - 1 - i)) & 255), ...data]; out.push(`S${type}` + [...r, 255 - sum(r)].map(byte).join("")); };
  line(0, 0, 2, [...(image.name ?? "")].map(c => c.charCodeAt(0)).slice(0, 60));
  for (const { at, data } of image.parts) for (const [address, row] of chunks(data, at, 16)) line(wide - 1, address, wide, row);
  line(11 - wide, image.start ?? 0, wide, []);
  return out.join("\r\n") + "\r\n";
}
/** The memory contents in one piece; gaps are filled with FF, like erased flash memory. */
function flatten(image: Image): Uint8Array {
  const from = Math.min(...image.parts.map(p => p.at)), to = Math.max(...image.parts.map(p => p.at + p.data.length));
  if (to - from > MAX_SPAN) throw new Error("The data is spread over too much memory for one binary file (limit: 64 MB).");
  const out = new Uint8Array(to - from).fill(255);
  for (const { at, data } of image.parts) out.set(data, at - from);
  return out;
}

const INTEL = format("Intel HEX", "hex", "hex", "application/x-intel-hex", "data", "both", true, "ihex");
const MOTOROLA = format("Motorola S-Record", "srec", "srec", "application/x-srec", "data", "both", true);
export const firmwareHandler = defineHandler("firmwarehex", [
  INTEL, ...["ihex", "ihx"].map(id => ({ ...INTEL, format: id, extension: id, to: false })),
  MOTOROLA, ...["s19", "s28", "s37", "mot"].map(id => ({ ...MOTOROLA, format: id, extension: id, to: false })),
  format("Raw Memory Image", "rawbin", "bin", "application/octet-stream", "data", "to")
], (file, input, output) => {
  const image = input.internal === "ihex" ? readIntel(file.bytes) : readMotorola(file.bytes);
  if (!image.parts.length) throw new Error("The file has no data records.");
  return result(file, output, output.internal === "ihex" ? writeIntel(image) : output.internal === "srec" ? writeMotorola(image) : flatten(image));
}, { maxBytes: 64 * 1024 * 1024 });

const XX = "+-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
export const uuHandler = defineHandler("uuencode", [
  format("Uuencoded File", "uue", "uue", "text/x-uuencode", ["archive", "text"], "from"),
  format("Uuencoded File", "uu", "uu", "text/x-uuencode", ["archive", "text"], "from", false, "uue"),
  format("Xxencoded File", "xxe", "xxe", "text/x-xxencode", ["archive", "text"], "from"),
  CommonFormats.ZIP.supported("zip", false, true)
], async (file, input, output) => {
  const files: { name: string; bytes: Uint8Array }[] = [];
  let name = "", data: number[] | undefined;
  for (const line of latin1(file.bytes).split(/\r\n?|\n/)) {
    const begin = /^begin [0-7]{3,4} (.+)$/.exec(line);
    if (begin && !data) { name = begin[1].trim(); data = []; continue; }
    if (!data) continue;
    if (line === "end") { files.push({ name, bytes: Uint8Array.from(data) }); data = undefined; continue; }
    if (!line) continue;
    const value = (i: number) => input.internal === "xxe" ? XX.indexOf(line[i] ?? "+") : (line.charCodeAt(i) || 32) - 32 & 63;
    const size = value(0);
    for (let i = 0, at = 1; i < size; i += 3, at += 4) {
      const [a, b, c, d] = [value(at), value(at + 1), value(at + 2), value(at + 3)];
      if (Math.min(a, b, c, d) < 0 || at >= line.length) throw new Error("The encoded file is damaged.");
      data.push(...[a << 2 | b >> 4, (b & 15) << 4 | c >> 2, (c & 3) << 6 | d].slice(0, size - i));
    }
  }
  if (data) throw new Error("The encoded file is cut off.");
  if (!files.length) throw new Error(`This is not ${input.internal === "xxe" ? "an xxencoded" : "a uuencoded"} file.`);
  return result(file, output, await zip(files));
}, { maxBytes: 64 * 1024 * 1024 });

export const isUuencoded = (bytes: Uint8Array): boolean => startsWith(bytes, "begin ") && /^begin [0-7]{3,4} \S/.test(latin1(bytes.subarray(0, 40)));
