import CommonFormats from "src/CommonFormats.ts";
import type { FileData } from "../../FormatHandler.ts";
import { getBaseName } from "../../utils/file-utils.ts";
import { defineHandler, format, fromLatin1, latin1, Reader, startsWith, zip } from "./util.ts";

/** Font collections: several fonts in one file (upstream request #794). */

interface Table { tag: string; data: Uint8Array }
interface Font { version: number; tables: Table[] }

function readFont(bytes: Uint8Array, at: number): Font {
  const r = new Reader(bytes, at, false), version = r.u32(), count = r.u16();
  if (![0x00010000, 0x4f54544f, 0x74727565].includes(version) || !count || count > 200) throw new Error("The font is damaged.");
  r.skip(6);
  return { version, tables: Array.from({ length: count }, () => { const tag = r.ascii(4); r.skip(4); const from = r.u32(), size = r.u32(); if (from + size > bytes.length) throw new Error("The font is damaged or cut off."); return { tag, data: bytes.subarray(from, from + size) }; }) };
}
const padded = (size: number) => size + 3 & ~3;
function checksum(data: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i < data.length; i += 4) sum = sum + ((data[i] << 24 | (data[i + 1] ?? 0) << 16 | (data[i + 2] ?? 0) << 8 | (data[i + 3] ?? 0)) >>> 0) >>> 0;
  return sum;
}
function directory(font: Font, where: (t: Table) => number): Uint8Array {
  const n = font.tables.length, power = 31 - Math.clz32(n), out = new Uint8Array(12 + n * 16), view = new DataView(out.buffer);
  view.setUint32(0, font.version); view.setUint16(4, n); view.setUint16(6, 16 << power); view.setUint16(8, power); view.setUint16(10, n * 16 - (16 << power));
  font.tables.forEach((t, i) => { const at = 12 + i * 16; out.set(fromLatin1(t.tag), at); view.setUint32(at + 4, checksum(t.data)); view.setUint32(at + 8, where(t)); view.setUint32(at + 12, t.data.length); });
  return out;
}
function single(font: Font): Uint8Array {
  // The "head" table has a checksum of the whole file, set last
  const tables = font.tables.map(t => { if (t.tag !== "head" || t.data.length < 12) return t; const data = t.data.slice(); data.fill(0, 8, 12); return { ...t, data }; }), copy = { version: font.version, tables };
  const places = new Map<Table, number>();
  let at = 12 + tables.length * 16;
  for (const t of tables) { places.set(t, at); at += padded(t.data.length); }
  const out = new Uint8Array(at);
  out.set(directory(copy, t => places.get(t)!));
  for (const t of tables) out.set(t.data, places.get(t)!);
  const head = tables.find(t => t.tag === "head");
  if (head && head.data.length >= 12) new DataView(out.buffer).setUint32(places.get(head)! + 8, 0xb1b0afba - checksum(out) >>> 0);
  return out;
}
function fontName(font: Font): string | undefined {
  const table = font.tables.find(t => t.tag === "name");
  if (!table) return;
  const r = new Reader(table.data, 2, false), count = r.u16(), base = r.u16(), names = new Map<number, string>();
  for (let i = 0; i < count; i++) {
    const platform = r.u16(); r.skip(4); const id = r.u16(), size = r.u16(), at = base + r.u16();
    if ((id === 4 || id === 6) && at + size <= table.data.length) { const raw = table.data.subarray(at, at + size); if (!names.has(id) || platform === 3) names.set(id, platform === 1 ? latin1(raw) : new TextDecoder("utf-16be").decode(raw)); }
  }
  return names.get(6) ?? names.get(4);
}


const collection = (direction: "from" | "to") => [format("TrueType Collection", "ttc", "ttc", "font/collection", "font", direction, true), format("OpenType Collection", "otc", "otc", "font/collection-otf", "font", direction, true)];

export const collectionReader = defineHandler("fontcollection", [
  ...collection("from"), CommonFormats.TTF.builder("ttf").allowTo().markLossless(), CommonFormats.OTF.builder("otf").allowTo().markLossless(), CommonFormats.ZIP.builder("zip").allowTo()
], async (file, _input, output) => {
  if (!startsWith(file.bytes, "ttcf")) throw new Error("This is not a font collection.");
  const r = new Reader(file.bytes, 8, false), count = r.u32();
  if (!count || count > 500) throw new Error("The font collection is damaged.");
  const used = new Set<string>(), fonts: FileData[] = Array.from({ length: count }, () => r.u32()).map((at, i) => {
    const font = readFont(file.bytes, at);
    let name = (fontName(font) ?? "").replace(/[^\w .+-]/g, "") || `${getBaseName(file.name)}-${i + 1}`;
    if (used.has(name)) name += `-${i + 1}`;
    used.add(name);
    // The outlines decide the extension
    return { name: `${name}.${font.version === 0x4f54544f ? "otf" : "ttf"}`, bytes: single(font) };
  });
  return output.internal === "zip" ? { name: `${getBaseName(file.name)}.zip`, bytes: await zip(fonts) } : fonts;
});

export const collectionWriter = defineHandler("fontcollectionwriter", [
  CommonFormats.TTF.builder("ttf").allowFrom(), CommonFormats.OTF.builder("otf").allowFrom(), ...collection("to")
], (file, _input, output, files) => {
  const fonts = files.map(f => { if (startsWith(f.bytes, "ttcf") || f.bytes.length < 12) throw new Error(`"${f.name}" is not a single font.`); return readFont(f.bytes, 0); });
  let at = 12 + fonts.length * 4;
  const starts = fonts.map(f => { const here = at; at += 12 + f.tables.length * 16; return here; });
  // Fonts of one family often share tables, which are kept only once
  const known = new Map<string, { data: Uint8Array; at: number }[]>(), placed: { data: Uint8Array; at: number }[] = [];
  const place = (t: Table) => {
    const id = `${t.data.length} ${checksum(t.data)}`, list = known.get(id) ?? [];
    let hit = list.find(k => k.data.every((v, i) => v === t.data[i]));
    if (!hit) { hit = { data: t.data, at }; at += padded(t.data.length); list.push(hit); known.set(id, list); placed.push(hit); }
    return hit.at;
  };
  const heads = fonts.map(f => directory(f, place)), out = new Uint8Array(at), view = new DataView(out.buffer);
  out.set(fromLatin1("ttcf")); view.setUint32(4, 0x00010000); view.setUint32(8, fonts.length);
  starts.forEach((s, i) => { view.setUint32(12 + i * 4, s); out.set(heads[i], s); });
  for (const p of placed) out.set(p.data, p.at);
  return { name: `${getBaseName(file.name)}.${output.extension}`, bytes: out };
}, { batch: true });
