import CommonFormats from "src/CommonFormats.ts";
import type { FileData } from "../../FormatHandler.ts";
import { database } from "./anki.ts";
import { defineHandler, encodeText, format, inflate, Reader, result, startsWith, zip } from "./util.ts";

/** Qt resources (upstream request #676), Haiku packages (#694) and the preview of Clip Studio Paint files (#224). */

const LIMIT = 1024 * 1024 * 1024;
const damaged = (what: string) => new Error(`The ${what} is damaged.`);

async function zstd(bytes: Uint8Array, size: number, what: string): Promise<Uint8Array> {
  const { decompress } = await import("fzstd");
  try {
    const out = decompress(bytes, new Uint8Array(size));
    if (out.length !== size) throw 0;
    return out;
  } catch { throw damaged(what); }
}

// ---- Qt .rcc ----

export const rccHandler = defineHandler("qtresource", [
  format("Qt Resource File", "rcc", "rcc", "application/x-qt-resource", "archive", "from"),
  CommonFormats.ZIP.supported("zip", false, true)
], async (file, _input, output) => {
  if (!startsWith(file.bytes, "qres")) throw new Error("This is not a binary Qt resource file.");
  const r = new Reader(file.bytes, 4, false), version = r.u32(), tree = r.u32(), data = r.u32(), names = r.u32();
  if (version < 1 || version > 3) throw new Error(`Version ${version} of Qt's resource format is not supported.`);
  const step = version >= 2 ? 22 : 14, files: FileData[] = [], seen = new Set<number>(), open: [number, string][] = [[0, ""]];
  let total = 0;
  while (open.length) {
    const [node, folder] = open.pop()!;
    if (seen.has(node)) throw damaged("Qt resource file");
    seen.add(node);
    r.seek(tree + node * step);
    const nameAt = r.u32(), flags = r.u16();
    if (flags & 2) {
      const count = r.u32(), first = r.u32();
      if (count * step > r.length) throw damaged("Qt resource file");
      let path = folder;
      if (node) path += readName(names + nameAt) + "/";
      for (let i = 0; i < count; i++) open.push([first + i, path]);
      continue;
    }
    const country = r.u16(), language = r.u16(), at = r.u32(), name = folder + readName(names + nameAt);
    r.seek(data + at);
    let bytes = r.take(r.u32());
    if (flags & 5) {
      // Qt puts the unpacked size in front of zlib data; zstd data carries its own
      const size = flags & 1 ? new Reader(bytes, 0, false).u32() : zstdSize(bytes);
      if ((total += size) > LIMIT) throw new Error("The file unpacks to more data than allowed.");
      bytes = flags & 1 ? await inflate(bytes.subarray(4), size) : await zstd(bytes, size, "Qt resource file");
    }
    // The same file can exist for several languages (language 1 is "any")
    files.push({ name: language > 1 ? name.replace(/(\.[^./]*)?$/, `.lang${language}-${country}$1`) : name, bytes });
  }
  if (!files.length) throw new Error("The Qt resource file is empty.");
  return result(file, output, await zip(files.reverse()));

  function readName(pos: number): string {
    r.seek(pos);
    const length = r.u16();
    r.skip(4);
    return new TextDecoder("utf-16be").decode(r.take(length * 2)).replace(/[\\/]/g, "_");
  }
}, { maxBytes: 256 * 1024 * 1024 });

/** Unpacked size from a zstd frame header. */
function zstdSize(bytes: Uint8Array): number {
  const r = new Reader(bytes);
  if (r.u32() !== 0xfd2fb528) throw damaged("Qt resource file");
  const flags = r.u8(), single = flags >> 5 & 1;
  r.skip((single ? 0 : 1) + [0, 1, 2, 4][flags & 3]);
  const kind = flags >> 6;
  if (!kind && !single) throw new Error("A packed file has no size and can't be read.");
  return kind === 0 ? r.u8() : kind === 1 ? r.u16() + 256 : kind === 2 ? r.u32() : r.u64();
}

// ---- Haiku .hpkg ----

interface Attribute { id: number; value: number | string | Uint8Array; children: Attribute[] }
const INFO: Record<number, string> = { 15: "Name", 16: "Summary", 17: "Description", 18: "Vendor", 19: "Packager", 26: "Copyright", 27: "License", 38: "URL", 39: "Source URL" };

export const hpkgHandler = defineHandler("haikupackage", [
  format("Haiku Package", "hpkg", "hpkg", "application/x-vnd.haiku-package", "archive", "from"),
  CommonFormats.ZIP.supported("zip", false, true)
], async (file, _input, output) => {
  if (!startsWith(file.bytes, "hpkg")) throw new Error("This is not a Haiku package.");
  const r = new Reader(file.bytes, 4, false), headerSize = r.u16(), version = r.u16();
  if (version !== 2) throw new Error(`Version ${version} of Haiku's package format is not supported.`);
  r.skip(10);
  const method = r.u16(), chunkSize = r.u32(), packedSize = r.u64(), heapSize = r.u64();
  const infoSize = r.u32(), infoStrings = r.u32(), infoCount = r.u32();
  r.skip(4);
  const tocSize = r.u64(), tocStrings = r.u64(), tocCount = r.u64();
  if (heapSize > LIMIT) throw new Error("The package unpacks to more data than allowed.");
  if (chunkSize < 1024 || method > 2 || infoSize + tocSize > heapSize) throw damaged("package");
  const heap = new Uint8Array(heapSize), packed = r.seek(headerSize).take(packedSize);
  if (!method) { if (packedSize !== heapSize) throw damaged("package"); heap.set(packed); }
  else {
    // Fixed-size pieces, each packed on its own; the table with their packed sizes closes the heap
    const count = Math.ceil(heapSize / chunkSize), table = new Reader(packed, packed.length - 2 * (count - 1), false);
    let at = 0;
    for (let i = 0; i < count; i++) {
      const size = Math.min(chunkSize, heapSize - i * chunkSize), length = i < count - 1 ? table.u16() + 1 : packed.length - 2 * (count - 1) - at;
      const piece = packed.subarray(at, at += length), whole = length === size ? piece : method === 1 ? await inflate(piece, size) : await zstd(piece, size, "package");
      if (whole.length !== size) throw damaged("package");
      heap.set(whole, i * chunkSize);
    }
  }

  const section = (start: number, size: number, stringSize: number, count: number): Attribute[] => {
    const h = new Reader(heap.subarray(start, start + size), 0, false), strings: string[] = [];
    const text = () => { const end = h.bytes.indexOf(0, h.pos); if (end < 0) throw damaged("package"); const value = new TextDecoder().decode(h.take(end - h.pos)); h.skip(1); return value; };
    const leb = () => { let value = 0, scale = 1; for (;;) { const b = h.u8(); value += (b & 127) * scale; if (b < 128) return value; if ((scale *= 128) > 2 ** 49) throw damaged("package"); } };
    if (count > size) throw damaged("package");
    for (let i = 0; i < count; i++) strings.push(text());
    h.seek(stringSize);
    const root: Attribute[] = [], open = [root];
    while (open.length) {
      const tag = leb() - 1;
      if (tag < 0) { open.pop(); continue; }
      const type = tag >> 7 & 7, encoding = tag >> 11 & 3, item: Attribute = { id: tag & 127, value: 0, children: [] };
      if (type === 1 || type === 2) item.value = encoding === 0 ? h.u8() : encoding === 1 ? h.u16() : encoding === 2 ? h.u32() : Number(h.view.getBigUint64(h.skip(8).pos - 8));
      else if (type === 3) item.value = encoding === 0 ? text() : strings[leb()] ?? "";
      else if (type === 4) {
        const length = leb();
        if (encoding === 0) item.value = h.take(length);
        else { const at = leb(); if (at + length > heap.length) throw damaged("package"); item.value = heap.subarray(at, at + length); }
      } else throw damaged("package");
      open[open.length - 1].push(item);
      if (tag >> 10 & 1) { if (open.length > 200) throw damaged("package"); open.push(item.children); }
    }
    return root;
  };

  const toc = section(heapSize - infoSize - tocSize, tocSize, tocStrings, tocCount), info = section(heapSize - infoSize, infoSize, infoStrings, infoCount);
  const files: FileData[] = [], links: string[] = [];
  let total = 0;
  const visit = (items: Attribute[], folder: string) => {
    for (const item of items) {
      if (item.id !== 0 || typeof item.value !== "string") continue;
      const get = (id: number) => item.children.find(c => c.id === id)?.value, path = folder + item.value.replace(/[\\/]/g, "_"), type = get(1) ?? 0;
      if (type === 1) visit(item.children, path + "/");
      else if (type === 2) links.push(`${path} -> ${get(14) ?? ""}`);
      else {
        const bytes = get(13);
        // Several entries may point at the same data
        if ((total += bytes instanceof Uint8Array ? bytes.length : 0) > LIMIT) throw new Error("The package unpacks to more data than allowed.");
        files.push({ name: path, bytes: bytes instanceof Uint8Array ? bytes : new Uint8Array(0) });
      }
    }
  };
  visit(toc, "");
  const about = info.filter(a => INFO[a.id] && typeof a.value === "string").map(a => `${INFO[a.id]}: ${a.value}`);
  const major = info.find(a => a.id === 22), minor = [23, 24].map(id => major?.children.find(c => c.id === id)?.value).filter(v => v !== undefined), revision = major?.children.find(c => c.id === 25)?.value;
  if (major) about.splice(1, 0, `Version: ${[major.value, ...minor].join(".")}${revision ? `-${revision}` : ""}`);
  files.push({ name: "package-info.txt", bytes: encodeText([...about, ...links.length ? ["", "Links:", ...links] : []].join("\n") + "\n") });
  return result(file, output, await zip(files));
}, { maxBytes: 512 * 1024 * 1024 });

// ---- Clip Studio Paint ----

/** Clip Studio Paint keeps a finished picture of the canvas in the database inside its files. */
async function preview(data: Uint8Array): Promise<Uint8Array | undefined> {
  const sql = await database(), db = new sql.oo1.DB();
  try {
    db.checkRc(sql.capi.sqlite3_deserialize(db.pointer, "main", sql.wasm.allocFromTypedArray(data), data.length, data.length, sql.capi.SQLITE_DESERIALIZE_FREEONCLOSE));
    const rows: unknown[][] = db.exec({ sql: "SELECT ImageData FROM CanvasPreview ORDER BY ImageWidth * ImageHeight DESC LIMIT 1", rowMode: "array", returnValue: "resultRows" });
    const png = rows[0]?.[0];
    return png instanceof Uint8Array && startsWith(png, "\x89PNG") ? png : undefined;
  } catch {
    throw damaged("Clip Studio Paint file");
  } finally { db.close(); }
}

export const clipHandler = defineHandler("clipstudio", [
  format("Clip Studio Paint (preview picture)", "clip", "clip", "application/x-clip-studio", "image", "from"),
  CommonFormats.PNG.supported("png", false, true)
], async (file, _input, output) => {
  if (!startsWith(file.bytes, "CSFCHUNK")) throw new Error("This is not a Clip Studio Paint file.");
  const r = new Reader(file.bytes, 24, false);
  while (r.left >= 16) {
    const kind = r.ascii(8), size = r.u64();
    if (kind !== "CHNKSQLi") { r.skip(size); continue; }
    const png = await preview(r.take(size));
    if (png) return result(file, output, png);
    break;
  }
  throw new Error("The Clip Studio Paint file has no preview picture.");
}, { maxBytes: 1024 * 1024 * 1024 });
