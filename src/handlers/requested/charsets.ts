import CommonFormats from "src/CommonFormats.ts";
import { decodeText, defineHandler, format, result } from "./util.ts";

/** Text encodings from before Unicode (upstream request #814). Browsers can read them, but only write UTF-8. */

const CHARSETS: [string, string, "one" | "two"][] = [
  ["Shift_JIS", "Japanese", "two"], ["EUC-JP", "Japanese", "two"], ["GBK", "Simplified Chinese", "two"], ["Big5", "Traditional Chinese", "two"], ["EUC-KR", "Korean", "two"],
  ["windows-1250", "Central European", "one"], ["windows-1251", "Cyrillic", "one"], ["windows-1252", "Western European", "one"], ["windows-1253", "Greek", "one"], ["windows-1254", "Turkish", "one"],
  ["windows-1255", "Hebrew", "one"], ["windows-1256", "Arabic", "one"], ["windows-1257", "Baltic", "one"], ["windows-1258", "Vietnamese", "one"], ["windows-874", "Thai", "one"],
  ["ISO-8859-1", "Western European", "one"], ["ISO-8859-2", "Central European", "one"], ["ISO-8859-5", "Cyrillic", "one"], ["ISO-8859-7", "Greek", "one"], ["ISO-8859-15", "Western European", "one"],
  ["KOI8-R", "Russian", "one"], ["KOI8-U", "Ukrainian", "one"], ["IBM866", "Russian (DOS)", "one"], ["macintosh", "Mac Roman", "one"], ["UTF-7", "mail", "one"]
];

const writeUTF7 = (text: string) => text.replace(/[^A-Za-z0-9'(),\-./:? \t\r\n]+/g, part => part === "+" ? "+-" : `+${btoa(Array.from({ length: part.length }, (_, i) => String.fromCharCode(part.charCodeAt(i) >> 8, part.charCodeAt(i) & 255)).join("")).replace(/=+$/, "")}-`);
function readUTF7(text: string): string {
  return text.replace(/\+([A-Za-z0-9+/]*)(-?)/g, (_, code: string, end: string) => {
    if (!code) return end ? "+" : "";
    const raw = atob(code.slice(0, code.length % 4 === 1 ? -1 : undefined));
    let out = "";
    for (let i = 0; i + 1 < raw.length; i += 2) out += String.fromCharCode(raw.charCodeAt(i) << 8 | raw.charCodeAt(i + 1));
    return out;
  });
}

const tables = new Map<string, Map<string, number[]>>();
/** Finds the bytes of each character by decoding every possible byte sequence once. */
function table(charset: string, two: boolean): Map<string, number[]> {
  let map = tables.get(charset);
  if (map) return map;
  map = new Map();
  const decoder = new TextDecoder(charset, { fatal: true }), add = (...bytes: number[]) => {
    try { const text = decoder.decode(Uint8Array.from(bytes)); if (!map!.has(text) && [...text].length <= 2 && !(bytes.length > 1 && [...text].length > 1 && text.charCodeAt(text.length - 1) < 128)) map!.set(text, bytes); } catch { /* not used */ }
  };
  for (let a = 0; a < 256; a++) add(a);
  if (two) for (let a = 0x81; a < 0xff; a++) {
    // Second copies of characters, which the standard says not to write
    if (charset === "Shift_JIS" && (a === 0xed || a === 0xee) || charset === "Big5" && a < 0xa1) continue;
    for (let b = 0x40; b < 0xff; b++) if (b !== 0x7f) add(a, b);
  }
  // Half-width kana
  if (charset === "EUC-JP") for (let b = 0xa1; b < 0xe0; b++) add(0x8e, b);
  tables.set(charset, map);
  return map;
}
function encode(text: string, charset: string, two: boolean): Uint8Array {
  if (charset === "UTF-7") return Uint8Array.from(writeUTF7(text), c => c.charCodeAt(0));
  const map = charset === "ISO-8859-1" ? null : table(charset, two), out: number[] = [], missing = new Set<string>();
  for (const c of text) {
    const code = c.codePointAt(0)!, bytes = code < 128 ? [code] : map ? map.get(c) : code < 256 ? [code] : undefined;
    if (bytes) for (const b of bytes) out.push(b); else missing.add(c);
  }
  if (missing.size) throw new Error(`${charset} has no ${[...missing].slice(0, 8).map(c => `“${c}”`).join(", ")}${missing.size > 8 ? ` and ${missing.size - 8} more characters` : ""}. Choose another encoding or remove ${missing.size > 1 ? "them" : "it"}.`);
  return Uint8Array.from(out);
}
function decode(bytes: Uint8Array, charset: string): string {
  if (charset === "UTF-7") return readUTF7(decodeText(bytes));
  if (charset === "ISO-8859-1") return Array.from(bytes, v => String.fromCharCode(v)).join("");
  try { return new TextDecoder(charset, { fatal: true }).decode(bytes); }
  catch { throw new Error(`This text is not in ${charset}.`); }
}

export default defineHandler("charsets", [
  CommonFormats.TEXT.builder("text").allowFrom().allowTo(),
  ...CHARSETS.map(([id, language]) => format(`Plain Text (${id}, ${language})`, id, "txt", `text/plain; charset=${id}`, "text", "both"))
], (file, input, output) => {
  if (input.internal === output.internal) return file;
  const text = (input.internal === "text" ? decodeText(file.bytes) : decode(file.bytes, input.internal)).replace(/^\uFEFF/, "");
  return result(file, output, output.internal === "text" ? text : encode(text, output.internal, CHARSETS.find(c => c[0] === output.internal)?.[2] === "two"));
}, { maxBytes: 64 * 1024 * 1024 });
