import CommonFormats from "src/CommonFormats.ts";
import type { FileData } from "../../FormatHandler.ts";
import { getBaseName } from "../../utils/file-utils.ts";
import { concat, decodeText, defineHandler, drawSVG, encodePNG, encodeText, escapeXML, format, inflate, latin1, Reader, result, startsWith, writeWav, zip } from "./util.ts";

/** Game files: Minecraft regions (upstream requests #502, #65), TIC-80 carts (#696), Flipnotes (#283), chess boards (#536), torrents (#674). */

// ---- Minecraft region files ----

export const regionHandler = defineHandler("mcregion", [
  format("Minecraft Region (Anvil)", "mca", "mca", "application/x-minecraft-mca", "data", "from"),
  format("Minecraft Region (McRegion)", "mcr", "mcr", "application/x-minecraft-mcr", "data", "from"),
  CommonFormats.JSON.builder("json").allowTo(), CommonFormats.ZIP.builder("zip").allowTo().markLossless()
], async (file, _input, output) => {
  const { bytes } = file, view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  if (bytes.length < 8192) throw new Error(bytes.length ? "This is not a Minecraft region file." : "The region file is empty.");
  const NBT = await import("nbtify"), found: { x: number; z: number; data: Uint8Array }[] = [];
  let bad = 0, total = 0;
  // The name says where the region is: r.<x>.<z>.mca
  const place = /r\.(-?\d+)\.(-?\d+)\./.exec(file.name), rx = Number(place?.[1] ?? 0) * 32, rz = Number(place?.[2] ?? 0) * 32;
  for (let i = 0; i < 1024; i++) {
    const at = (view.getUint32(i * 4) >>> 8) * 4096;
    if (!at) continue;
    if (at + 5 > bytes.length) { bad++; continue; }
    const size = view.getUint32(at), type = bytes[at + 4];
    if (size === 1 && type > 128 && type < 132) throw new Error("This region keeps its largest chunks in separate .mcc files, which can't be read here.");
    if (type === 4) throw new Error("This region uses LZ4 compression, which can't be read here. Set region-file-compression back to deflate.");
    if (!size || at + 4 + size > bytes.length || type < 1 || type > 3) { bad++; continue; }
    const raw = bytes.subarray(at + 5, at + 4 + size);
    try { const data = type === 3 ? raw : await inflate(raw, 64 * 1024 * 1024); total += data.length; found.push({ x: rx + i % 32, z: rz + (i >> 5), data }); } catch { bad++; }
    if (total > 1024 * 1024 * 1024) throw new Error("The region unpacks to more data than allowed.");
  }
  if (!found.length) throw new Error(bad ? "The region file is damaged: none of its chunks can be read." : "There are no chunks in this region.");
  if (output.internal === "zip") return { name: `${getBaseName(file.name)}.zip`, bytes: await zip(found.map(c => ({ name: `chunk.${c.x}.${c.z}.nbt`, bytes: c.data }))) };
  // Written in parts, because a whole region can be longer than the longest string
  const parts = [encodeText(`{"unreadableChunks":${bad},"chunks":[\n`)];
  let written = 0;
  for (const [i, c] of found.entries()) {
    const nbt = await NBT.read(c.data), text = encodeText(`${i ? ",\n" : ""}{"x":${c.x},"z":${c.z},"data":${JSON.stringify(nbt.data, (_, v) => typeof v === "bigint" ? v.toString() : ArrayBuffer.isView(v) ? Array.from(v as any, n => typeof n === "bigint" ? n.toString() : n) : v)}}`);
    written += text.length;
    if (written > 900 * 1024 * 1024) throw new Error("The JSON would be too large. Convert to ZIP instead, which gives one NBT file for each chunk.");
    parts.push(text);
  }
  return result(file, output, concat(...parts, encodeText("\n]}\n")));
}, { maxBytes: 256 * 1024 * 1024 });

// ---- TIC-80 ----

// Sweetie 16, the palette of carts that don't have their own
const SWEETIE = "1a1c2c5d275db13e53ef7d57ffcd75a7f07038b76425717929366f3b5dc941a6f673eff7f4f4f494b0c2566c86333c57";
export const ticHandler = defineHandler("tic80", [
  format("TIC-80 Cartridge", "tic", "tic", "application/x-tic80", ["code", "archive"], "from"),
  CommonFormats.TEXT.builder("text").allowTo(), CommonFormats.PNG.builder("png").allowTo(), CommonFormats.ZIP.builder("zip").allowTo()
], async (file, _input, output) => {
  const r = new Reader(file.bytes), chunks = new Map<number, Uint8Array[]>();
  while (r.left >= 4) {
    const head = r.u8(), type = head & 31, bank = head >> 5, size = r.u16() || (type === 5 || type === 19 ? 65536 : 0);
    r.skip(1);
    if (type > 20 || bank > 7) throw new Error("This is not a TIC-80 cartridge.");
    const list = chunks.get(type) ?? [];
    list[bank] = r.take(Math.min(size, r.left)); chunks.set(type, list);
  }
  let code = (chunks.get(5) ?? []).filter(Boolean).reverse().map(latin1).join("");
  const packed = chunks.get(16)?.[0];
  if (!code && packed) code = latin1(await inflate(packed, 1024 * 1024));
  code = decodeText(Uint8Array.from(code.replace(/\0+$/, ""), c => c.charCodeAt(0)));
  const palette = chunks.get(12)?.[0]?.slice(0, 48) ?? Uint8Array.from(SWEETIE.match(/../g)!, v => parseInt(v, 16)), rgb = (i: number) => [palette[i * 3] ?? 0, palette[i * 3 + 1] ?? 0, palette[i * 3 + 2] ?? 0, 255];
  // Tiles and sprites: 256 pictures of 8 × 8 pixels each, two pixels in a byte
  const sheet = async (names: number[]) => {
    const data = new Uint8ClampedArray(128 * 128 * names.length * 4);
    names.forEach((type, n) => { const tiles = chunks.get(type)?.[0] ?? new Uint8Array(0); for (let i = 0; i < 16384; i++) { const v = (tiles[i >> 1] ?? 0) >> (i & 1) * 4 & 15, tile = i >> 6, x = (tile & 15) * 8 + (i & 7), y = (tile >> 4) * 8 + (i >> 3 & 7) + n * 128; data.set(rgb(v), (y * 128 + x) * 4); } });
    return encodePNG({ width: 128, height: 128 * names.length, data });
  };
  const screen = async () => { const s = chunks.get(18)?.[0]; if (!s) return; const data = new Uint8ClampedArray(240 * 136 * 4); for (let i = 0; i < 240 * 136; i++) data.set(rgb((s[i >> 1] ?? 0) >> (i & 1) * 4 & 15), i * 4); return encodePNG({ width: 240, height: 136, data }); };
  const old = chunks.get(3)?.[0], drawings = chunks.has(1) || chunks.has(2), name = getBaseName(file.name);
  if (output.internal === "text") { if (!code) throw new Error("There is no code in this cartridge."); return result(file, output, code); }
  if (output.internal === "png") { if (!drawings) throw new Error("There are no tiles or sprites in this cartridge."); return result(file, output, await sheet([1, 2])); }
  const language = /^\s*(?:--|\/\/|#|;+)\s*script:\s*(\w+)/im.exec(code)?.[1].toLowerCase() ?? "lua", ending: Record<string, string> = { js: "js", python: "py", ruby: "rb", moon: "moon", moonscript: "moon", fennel: "fnl", wren: "wren", squirrel: "nut", scheme: "scm", janet: "janet", yue: "yue", wasm: "txt" };
  const files: FileData[] = [], cover = await screen();
  if (code) files.push({ name: `${name}.${ending[language] ?? "lua"}`, bytes: encodeText(code) });
  if (drawings) files.push({ name: "sprites.png", bytes: await sheet([1, 2]) });
  if (cover) files.push({ name: "cover.png", bytes: cover }); else if (old && startsWith(old, "GIF8")) files.push({ name: "cover.gif", bytes: old });
  if (!files.length) throw new Error("This is not a TIC-80 cartridge, or it is empty.");
  return result(file, output, await zip(files));
}, { maxBytes: 16 * 1024 * 1024 });

// ---- Flipnote Studio ----

/** An animated GIF from frames of palette numbers. */
function writeGIF(width: number, height: number, frames: { pixels: Uint8Array; palette: number[][]; delay: number }[]): Uint8Array {
  const parts: Uint8Array[] = [encodeText("GIF89a"), Uint8Array.of(width & 255, width >> 8, height & 255, height >> 8, 0x70, 0, 0), Uint8Array.of(0x21, 0xff, 11), encodeText("NETSCAPE2.0"), Uint8Array.of(3, 1, 0, 0, 0)];
  for (const { pixels, palette, delay } of frames) {
    const bits = Math.max(1, Math.ceil(Math.log2(palette.length))), codeBits = Math.max(2, bits), clear = 2 ** codeBits, codes: number[] = [];
    let hold = 0, held = 0, size = codeBits + 1, next = clear + 2, table = new Map<number, number>();
    const put = (v: number) => { hold |= v << held; held += size; while (held >= 8) { codes.push(hold & 255); hold >>= 8; held -= 8; } };
    put(clear);
    let now = pixels[0];
    for (let i = 1; i < pixels.length; i++) {
      const key = now << 8 | pixels[i], known = table.get(key);
      if (known !== undefined) { now = known; continue; }
      put(now);
      if (next < 4096) { table.set(key, next); if (next++ === 1 << size && size < 12) size++; } else { put(clear); table = new Map(); size = codeBits + 1; next = clear + 2; }
      now = pixels[i];
    }
    put(now); put(clear + 1);
    if (held) codes.push(hold & 255);
    const colours = Array.from({ length: 1 << bits }, (_, i) => palette[i]?.slice(0, 3) ?? [0, 0, 0]).flat();
    parts.push(Uint8Array.of(0x21, 0xf9, 4, 4, delay & 255, delay >> 8, 0, 0, 0x2c, 0, 0, 0, 0, width & 255, width >> 8, height & 255, height >> 8, 0x80 | bits - 1), Uint8Array.from(colours), Uint8Array.of(codeBits));
    for (let i = 0; i < codes.length; i += 255) { const block = codes.slice(i, i + 255); parts.push(Uint8Array.of(block.length, ...block)); }
    parts.push(Uint8Array.of(0));
  }
  return concat(...parts, Uint8Array.of(0x3b));
}
export const flipnoteHandler = defineHandler("flipnote", [
  format("Flipnote Studio (DSi)", "ppm", "ppm", "video/x-flipnote-ppm", ["video", "image"], "from", false, "flipnote-ppm"),
  format("Flipnote Studio 3D", "kwz", "kwz", "video/x-flipnote-kwz", ["video", "image"], "from", false, "flipnote-kwz"),
  CommonFormats.GIF.builder("gif").allowTo(), CommonFormats.PNG.builder("png").allowTo(), CommonFormats.WAV.builder("wav").allowTo()
], async (file, input, output) => {
  const kwz = input.internal === "flipnote-kwz";
  if (!startsWith(file.bytes, kwz ? "KFH" : "PARA")) throw new Error(`This is not a Flipnote Studio${kwz ? " 3D" : ""} file.`);
  let note;
  try {
    const data = file.bytes.slice().buffer;
    note = kwz ? new (await import("flipnote.js/KwzParser")).KwzParser(data) : new (await import("flipnote.js/PpmParser")).PpmParser(data);
  } catch { throw new Error("The Flipnote is damaged or cut off."); }
  const { frameCount, imageWidth: width, imageHeight: height } = note, name = getBaseName(file.name);
  if (!frameCount) throw new Error("The Flipnote has no frames.");
  if (output.internal === "wav") {
    const sound = note.getAudioMasterPcm(32768);
    if (!sound.some(v => v)) throw new Error("This Flipnote has no sound.");
    return result(file, output, writeWav({ rate: 32768, channels: [sound] }));
  }
  const frames = [];
  for (let i = 0; i < frameCount; i++) frames.push({ pixels: note.getFramePixels(i).slice(), palette: note.getFramePalette(i).map(c => Array.from(c)) });
  if (output.internal === "png") {
    const out: FileData[] = [];
    for (const [i, f] of frames.entries()) {
      const data = new Uint8ClampedArray(width * height * 4);
      f.pixels.forEach((v, at) => { const c = f.palette[v] ?? [0, 0, 0]; data[at * 4] = c[0]; data[at * 4 + 1] = c[1]; data[at * 4 + 2] = c[2]; data[at * 4 + 3] = 255; });
      out.push({ name: frameCount > 1 ? `${name}_${String(i + 1).padStart(3, "0")}.png` : `${name}.png`, bytes: await encodePNG({ width, height, data }) });
    }
    return out;
  }
  // Times are in hundredths of a second, so the rounding error is carried over
  let shown = 0;
  return result(file, output, writeGIF(width, height, frames.map((f, i) => { const until = Math.round((i + 1) * 100 / note.framerate), delay = Math.max(2, until - shown); shown += delay; return { ...f, delay }; })));
}, { maxBytes: 32 * 1024 * 1024 });

// ---- Chess boards ----

// Drawn on a 45 × 45 square; the paths are simple shapes made for this project
const PIECES: Record<string, string> = {
  p: "M22.5 9a5.5 5.5 0 0 1 3.6 9.6c3.3 1.5 5 4.4 5 7.4 0 2.2-.9 3.9-2.2 5.2L33 38H12l4.1-6.8a7 7 0 0 1-2.2-5.2c0-3 1.7-5.9 5-7.4A5.5 5.5 0 0 1 22.5 9z",
  r: "M10 9h6v4h4V9h5v4h4V9h6v8l-4 4v10l3 3v4H11v-4l3-3V21l-4-4z",
  n: "M14 38c0-9 9-11 9-17-3 2-6 2.5-7.5 5.5L12 29l-3-3 5-12 4-5 1-3 4 4c8 1 13 9 13 28z",
  b: "M22.5 6a3 3 0 0 1 2.2 5c4.3 3.5 7.3 8 7.3 12.5 0 3-1.5 5.5-3.5 7.5l1 3H35v4H10v-4h5.5l1-3c-2-2-3.5-4.5-3.5-7.5C13 19 16 14.5 20.3 11a3 3 0 0 1 2.2-5zM21 17v3h-3v3h3v5h3v-5h3v-3h-3v-3z",
  q: "M8 12a2.5 2.5 0 1 1 3 2.4l5 9.6 1-13.2a2.5 2.5 0 1 1 3 0L22.5 23 25 10.8a2.5 2.5 0 1 1 3 0L29 24l5-9.6a2.5 2.5 0 1 1 3 0L33 30l1 4v4H11v-4l1-4-4-15.6A2.5 2.5 0 0 1 8 12z",
  k: "M21 5h3v3h3v3h-3v4c2 .7 3 2 3.5 4 3-3 9-3 11 1 2 4-1 8-5.5 11v7H12v-7C7.5 28 4.5 24 6.5 20c2-4 8-4 11-1 .5-2 1.5-3.3 3.5-4v-4h-3V8h3z"
};
export const chessBoardHandler = defineHandler("chessboard", [
  CommonFormats.PNG.builder("png").allowTo(),
  CommonFormats.SVG.builder("svg").allowTo(),
  format("Forsyth–Edwards Notation", "fen", "fen", "application/vnd.chess-fen", "text", "from"),
  format("Portable Game Notation", "pgn", "pgn", "application/vnd.chess-pgn", "text", "from")
], async (file, input, output) => {
  const { Chess } = await import("chess.js"), chess = new Chess(), text = decodeText(file.bytes).trim();
  try {
    // Files with many games: the first one is drawn
    if (input.internal === "pgn") chess.loadPgn(text.split(/\n\s*\n(?=\[Event )/)[0]); else chess.load(text, { skipValidation: true });
  } catch (error) { throw new Error(`The ${input.format.toUpperCase()} can't be read${error instanceof Error && !(error instanceof TypeError) ? `: ${error.message}` : "."}`); }
  const last = chess.history({ verbose: true }).at(-1), head = chess.getHeaders?.() ?? {}, title = input.internal === "pgn" && head.White && head.White !== "?" ? `${head.White} – ${head.Black}${head.Result && head.Result !== "*" ? `, ${head.Result}` : ""}` : "";
  let squares = "", pieces = "", labels = "";
  chess.board().forEach((row, y) => row.forEach((piece, x) => {
    const name = "abcdefgh"[x] + (8 - y), at = `x="${20 + x * 45}" y="${y * 45}"`, dark = (x + y) % 2;
    squares += `<rect ${at} width="45" height="45" fill="${last && (last.from === name || last.to === name) ? dark ? "#aaa23a" : "#cdd26a" : dark ? "#b58863" : "#f0d9b5"}"/>`;
    if (piece) pieces += `<path transform="translate(${20 + x * 45} ${y * 45})" d="${PIECES[piece.type]}" fill="${piece.color === "w" ? "#fff" : "#222"}" stroke="${piece.color === "w" ? "#222" : "#ddd"}" stroke-width="1.5" stroke-linejoin="round" fill-rule="evenodd"/>`;
  }));
  for (let i = 0; i < 8; i++) labels += `<text x="${42.5 + i * 45}" y="375">${"abcdefgh"[i]}</text><text x="10" y="${27 + i * 45}">${8 - i}</text>`;
  const more = title ? `<text x="200" y="396">${escapeXML(title)}</text>` : "", height = title ? 404 : 380;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${380 * 2}" height="${height * 2}" viewBox="0 0 380 ${height}"><rect width="380" height="${height}" fill="#fff"/>${squares}${pieces}<g font-family="sans-serif" font-size="12" text-anchor="middle" fill="#333">${labels}${more}</g></svg>`;
  return result(file, output, output.internal === "png" ? await drawSVG(svg) : svg);
}, { maxBytes: 16 * 1024 * 1024 });

// ---- Torrents ----

export const torrentHandler = defineHandler("torrent", [
  format("BitTorrent File", "torrent", "torrent", "application/x-bittorrent", "data", "from"), CommonFormats.JSON.builder("json").allowTo()
], (file, _input, output) => {
  const r = new Reader(file.bytes), fail = () => new Error("This is not a torrent file, or it is damaged.");
  const number = (end: string) => { let s = ""; for (;;) { const c = String.fromCharCode(r.u8()); if (c === end) break; s += c; if (s.length > 20) throw fail(); } if (!/^-?\d+$/.test(s)) throw fail(); return Number(s); };
  // Hashes are bytes, not text
  const read = (depth: number, key = ""): unknown => {
    if (depth > 100) throw fail();
    const c = String.fromCharCode(r.u8());
    if (c === "i") return number("e");
    if (c === "l") { const list: unknown[] = []; while (r.bytes[r.pos] !== 0x65) list.push(read(depth + 1, key)); r.skip(1); return list; }
    if (c === "d") { const map: [string, unknown][] = []; while (r.bytes[r.pos] !== 0x65) { const k = text(false); map.push([k, read(depth + 1, k)]); } r.skip(1); return Object.fromEntries(map); }
    if (!/\d/.test(c)) throw fail();
    r.seek(r.pos - 1);
    return text(/^(pieces|ed2k|filehash|sha1|md5|pieces root|piece layers)$/i.test(key));
  };
  const text = (binary: boolean) => {
    const data = r.take(number(":"));
    if (!binary) try { return new TextDecoder("utf-8", { fatal: true }).decode(data); } catch { /* shown as hex */ }
    return Array.from(data, v => v.toString(16).padStart(2, "0")).join("");
  };
  if (r.bytes[0] !== 0x64) throw fail();
  const torrent = read(0) as any;
  if (!torrent.info) throw fail();
  // One SHA-1 hash of 20 bytes for each piece
  if (typeof torrent.info.pieces === "string") torrent.info.pieces = torrent.info.pieces.match(/.{1,40}/g) ?? [];
  if (Number.isFinite(torrent["creation date"])) { const date = new Date(torrent["creation date"] * 1000); if (date.getTime() === date.getTime()) torrent["creation date"] = date.toISOString(); }
  return result(file, output, JSON.stringify(torrent, null, 2));
}, { maxBytes: 64 * 1024 * 1024 });
