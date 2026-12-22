import { decodeCharset } from "./mime.ts";
import { fromLatin1, latin1, Reader } from "./util.ts";

/** Outlook's compressed RTF bodies ([MS-OXRTFCP]) and the HTML hidden in them ([MS-OXRTFEX]). */

const PRELOAD = "{\\rtf1\\ansi\\mac\\deff0\\deftab720{\\fonttbl;}{\\f0\\fnil \\froman \\fswiss \\fmodern \\fscript \\fdecor MS Sans SerifSymbolArialTimes New RomanCourier{\\colortbl\\red0\\green0\\blue0\r\n\\par \\pard\\plain\\f0\\fs20\\b\\i\\u\\tab\\tx";
const MAX = 64 * 1024 * 1024;

function decompress(data: Uint8Array): string {
  const r = new Reader(data);
  r.skip(4);
  const size = r.u32(), kind = r.u32();
  r.skip(4);
  if (size > MAX) throw new Error("The message body is too large.");
  if (kind === 0x414c454d) return latin1(r.take(Math.min(size, r.left)));
  if (kind !== 0x75465a4c) throw new Error("The message body is damaged.");
  const window = new Uint8Array(4096), out = new Uint8Array(size);
  window.set(fromLatin1(PRELOAD));
  let at = PRELOAD.length, n = 0;
  const put = (byte: number) => { window[at] = byte; at = (at + 1) & 4095; if (n < size) out[n++] = byte; };
  while (n < size && r.left) {
    const flags = r.u8();
    for (let bit = 0; bit < 8 && r.left; bit++) {
      if (!(flags >> bit & 1)) { put(r.u8()); continue; }
      if (r.left < 2) break;
      const token = r.u8() << 8 | r.u8(), from = token >> 4;
      if (from === at) return latin1(out.subarray(0, n));
      for (let i = 0; i < (token & 15) + 2; i++) put(window[(from + i) & 4095]);
    }
  }
  return latin1(out.subarray(0, n));
}

export function readRTF(data: Uint8Array): { html?: string; text?: string } {
  const rtf = decompress(data);
  const isHTML = /\\fromhtml1?\b/.test(rtf.slice(0, 400));
  const page = rtf.match(/\\ansicpg(\d+)/)?.[1];
  const charset = page === "65001" ? "utf-8" : page ? `windows-${page}` : "windows-1252";
  // Groups that hold settings instead of text
  const settings = /^(fonttbl|colortbl|stylesheet|info|pict|generator|listtable|listoverridetable|themedata|pntext)$/;
  let out = "", pending = "", skip = 0;
  const flush = () => { if (pending) { out += decodeCharset(fromLatin1(pending), charset); pending = ""; } };
  let state = { ignore: false, tag: false, rtfOnly: false, unicodeSkip: 1 };
  const stack: typeof state[] = [];
  const visible = () => !state.ignore && (!isHTML || state.tag || !state.rtfOnly);
  for (const m of rtf.matchAll(/\\([a-z]+)(-?\d+)? ?|\\'([0-9a-fA-F]{2})|\\(\*)|\\([^a-z])|([{}])|[\r\n]+|([^\\{}\r\n]+)/g)) {
    const [, word, number, hex, star, symbol, brace, text] = m;
    if (brace === "{") { if (stack.length < 5000) stack.push({ ...state }); continue; }
    if (brace === "}") { state = stack.pop() ?? state; continue; }
    if (star) { if (!rtf.startsWith("htmltag", m.index + 3)) state.ignore = true; continue; }
    if (word) {
      if (word === "htmltag") { state.tag = true; state.ignore = false; }
      else if (word === "htmlrtf") state.rtfOnly = number !== "0";
      else if (settings.test(word)) state.ignore = true;
      else if (word === "uc") state.unicodeSkip = Math.min(10, Math.max(0, +(number ?? 1)));
      else if (visible()) {
        if (word === "u") { flush(); out += String.fromCharCode(+number & 0xffff); skip = state.unicodeSkip; }
        else if (word === "par" || word === "line") pending += isHTML ? "\r\n" : "\n";
        else if (word === "tab") pending += "\t";
        else if (/^[lr]?(dbl)?quote$/.test(word)) { flush(); out += ({ lquote: "\u2018", rquote: "\u2019", ldblquote: "\u201c", rdblquote: "\u201d" } as Record<string, string>)[word] ?? ""; }
      }
      continue;
    }
    if (!visible()) continue;
    if (hex) { if (skip) skip--; else pending += String.fromCharCode(parseInt(hex, 16)); continue; }
    if (symbol) { if (symbol === "~") { flush(); out += "\u00a0"; } else if (/[\\{}]/.test(symbol)) pending += symbol; continue; }
    if (text) { const cut = Math.min(skip, text.length); skip -= cut; pending += text.slice(cut); }
  }
  flush();
  return isHTML ? { html: out } : { text: out.trim() };
}
