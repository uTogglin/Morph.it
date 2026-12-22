// Fontsource fonts for the full image editor. Its text engine needs the font file itself, as
// TTF or OTF, and tells faces apart by the names written in the file.

import { cachedFetch } from "./cached-fetch.ts";
import { FONTSOURCE_API, FONTSOURCE_CDN } from "./editor/FontPicker.ts";

export interface WebFamily { name: string; weights: number[]; italic: boolean }

const TIMEOUT_MS = 20_000;
/** The names the editor gives weights; a face is found again by them. */
const WEIGHT_NAMES: Record<number, string> = {
  100: "Thin", 200: "ExtraLight", 300: "Light", 400: "Regular", 500: "Medium",
  600: "SemiBold", 700: "Bold", 800: "ExtraBold", 900: "Black",
};

let list: Promise<{ families: WebFamily[]; ids: Map<string, string> }> | null = null;
const files = new Map<string, Promise<Uint8Array>>();

function inTime<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("The font server did not answer in time.")), TIMEOUT_MS);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

function reason(err: unknown): Error {
  if (!navigator.onLine) return new Error("You are offline.");
  // fetch() reports every network failure as a bare TypeError.
  if (err instanceof TypeError) return new Error("The font server could not be reached.");
  return err instanceof Error ? err : new Error(String(err));
}

/** Families of the Fontsource library, fetched once per visit. */
export function webFamilies() {
  list ??= inTime((async () => {
    const resp = await fetch(FONTSOURCE_API);
    if (!resp.ok) throw new Error(`The font list failed to load (HTTP ${resp.status}).`);
    const data = await resp.json() as { id: string; family: string; weights?: number[]; styles?: string[] }[];
    return {
      families: data.map(f => ({ name: f.family, weights: f.weights?.length ? f.weights : [400], italic: !!f.styles?.includes("italic") })),
      ids: new Map(data.map(f => [f.family, f.id])),
    };
  })()).catch(err => { list = null; throw reason(err); });
  return list;
}

/** One face as a TTF or OTF file, named the way the editor looks it up. */
export function webFont(family: string, weight: number, italic: boolean): Promise<Uint8Array> {
  const key = `${family}:${weight}:${italic}`;
  let file = files.get(key);
  if (!file) {
    file = inTime((async () => {
      const id = (await webFamilies()).ids.get(family);
      if (!id) throw new Error("The font is not in the library.");
      const base = FONTSOURCE_CDN(id, weight, italic ? "italic" : "normal").replace(/\.woff2$/, "");
      let resp = await cachedFetch(`${base}.ttf`);
      // Some families are only published as web fonts.
      if (resp.status === 404) resp = await cachedFetch(`${base}.woff`);
      if (!resp.ok) throw new Error(`The font file failed to load (HTTP ${resp.status}).`);
      return renamed(await tables(await resp.arrayBuffer()), family, weight, italic);
    })()).catch(err => { files.delete(key); throw reason(err); });
    files.set(key, file);
  }
  return file;
}

interface Tables { flavor: number; tables: Map<string, Uint8Array> }

/** The tables of a TTF, OTF or WOFF file, uncompressed. */
async function tables(buffer: ArrayBuffer): Promise<Tables> {
  const view = new DataView(buffer);
  const signature = view.getUint32(0);
  const woff = signature === 0x774f4646; // "wOFF"
  if (!woff && signature !== 0x00010000 && signature !== 0x4f54544f && signature !== 0x74727565) {
    throw new Error("The font file is damaged.");
  }
  const out: Tables = { flavor: woff ? view.getUint32(4) : signature, tables: new Map() };
  const count = view.getUint16(woff ? 12 : 4);
  for (let i = 0; i < count; i++) {
    const at = woff ? 44 + i * 20 : 12 + i * 16;
    const tag = String.fromCharCode(...new Uint8Array(buffer, at, 4));
    const offset = view.getUint32(woff ? at + 4 : at + 8);
    const length = view.getUint32(woff ? at + 8 : at + 12);
    let data = new Uint8Array(buffer, offset, length);
    if (woff && length < view.getUint32(at + 12)) {
      const plain = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate"));
      data = new Uint8Array(await new Response(plain).arrayBuffer());
    }
    out.tables.set(tag, data);
  }
  return out;
}

function nameTable(old: Uint8Array | undefined, names: [number, string][]): Uint8Array {
  // Copyright, trademark and licence texts stay with the font.
  if (old) {
    const v = new DataView(old.buffer, old.byteOffset, old.byteLength);
    const strings = v.getUint16(4);
    for (let i = 0; i < v.getUint16(2); i++) {
      const at = 6 + i * 12;
      const id = v.getUint16(at + 6);
      if (v.getUint16(at) !== 3 || v.getUint16(at + 4) !== 0x409 || ![0, 7, 13, 14].includes(id)) continue;
      let text = "";
      for (let p = 0; p < v.getUint16(at + 8); p += 2) text += String.fromCharCode(v.getUint16(strings + v.getUint16(at + 10) + p));
      names.push([id, text]);
    }
  }
  names.sort((a, b) => a[0] - b[0]);
  const start = 6 + names.length * 12;
  const out = new Uint8Array(start + names.reduce((n, [, text]) => n + text.length * 2, 0));
  const v = new DataView(out.buffer);
  v.setUint16(2, names.length);
  v.setUint16(4, start);
  let offset = 0;
  names.forEach(([id, text], i) => {
    [3, 1, 0x409, id, text.length * 2, offset].forEach((n, k) => v.setUint16(6 + i * 12 + k * 2, n));
    for (let c = 0; c < text.length; c++) v.setUint16(start + offset + c * 2, text.charCodeAt(c));
    offset += text.length * 2;
  });
  return out;
}

function checksum(data: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i < data.length; i += 4) {
    sum = (sum + ((data[i] << 24) | ((data[i + 1] ?? 0) << 16) | ((data[i + 2] ?? 0) << 8) | (data[i + 3] ?? 0))) >>> 0;
  }
  return sum;
}

/** The font file with its family, style and weight set to what it was asked for as. */
function renamed({ flavor, tables: parts }: Tables, family: string, weight: number, italic: boolean): Uint8Array {
  const weightName = WEIGHT_NAMES[weight] ?? "Regular";
  const style = italic ? (weight === 400 ? "Italic" : `${weightName} Italic`) : weightName;
  const plain = (s: string) => s.replace(/[^A-Za-z0-9]/g, "");
  const postscript = `${plain(family) || "WebFont"}-${plain(style)}`;
  parts.set("name", nameTable(parts.get("name"), [
    [1, family], [2, style], [3, postscript], [4, `${family} ${style}`], [6, postscript], [16, family], [17, style],
  ]));
  // Signatures and device metrics no longer match.
  parts.delete("DSIG");
  const os2 = parts.get("OS/2")?.slice();
  if (os2) {
    const v = new DataView(os2.buffer);
    v.setUint16(4, weight);
    v.setUint16(62, (v.getUint16(62) & ~0x61) | (italic ? 1 : 0) | (weight === 700 ? 0x20 : 0) | (weight === 400 && !italic ? 0x40 : 0));
    parts.set("OS/2", os2);
  }
  const head = parts.get("head")?.slice();
  if (!head) throw new Error("The font file is damaged.");
  new DataView(head.buffer).setUint32(8, 0);
  new DataView(head.buffer).setUint16(44, (weight >= 700 ? 1 : 0) | (italic ? 2 : 0));
  parts.set("head", head);

  const tags = [...parts.keys()].sort();
  const start = 12 + tags.length * 16;
  const out = new Uint8Array(start + tags.reduce((n, t) => n + ((parts.get(t)!.length + 3) & ~3), 0));
  const v = new DataView(out.buffer);
  const power = Math.floor(Math.log2(tags.length));
  v.setUint32(0, flavor);
  [tags.length, 16 << power, power, tags.length * 16 - (16 << power)].forEach((n, i) => v.setUint16(4 + i * 2, n));
  let offset = start, headAt = 0;
  tags.forEach((tag, i) => {
    const data = parts.get(tag)!;
    const at = 12 + i * 16;
    for (let c = 0; c < 4; c++) out[at + c] = tag.charCodeAt(c);
    v.setUint32(at + 4, checksum(data));
    v.setUint32(at + 8, offset);
    v.setUint32(at + 12, data.length);
    out.set(data, offset);
    if (tag === "head") headAt = offset;
    offset += (data.length + 3) & ~3;
  });
  v.setUint32(headAt + 8, (0xb1b0afba - checksum(out)) >>> 0);
  return out;
}
