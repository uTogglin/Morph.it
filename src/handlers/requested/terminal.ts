import CommonFormats from "src/CommonFormats.ts";
import { defineHandler, drawSVG, escapeXML, format, latin1, result, startsWith } from "./util.ts";

/** Text with ANSI escape codes: terminal output and ANSI art (upstream request #96). */

interface Style { fg: string; bg: string; bold: boolean; dim: boolean; italic: boolean; underline: boolean; strike: boolean; inverse: boolean; hidden: boolean }
interface Cell { char: string; style: Style }

const COLOURS = ["#000000", "#aa0000", "#00aa00", "#aa5500", "#0000aa", "#aa00aa", "#00aaaa", "#aaaaaa", "#555555", "#ff5555", "#55ff55", "#ffff55", "#5555ff", "#ff55ff", "#55ffff", "#ffffff"];
const PLAIN: Style = { fg: "", bg: "", bold: false, dim: false, italic: false, underline: false, strike: false, inverse: false, hidden: false };
const MAX_ROWS = 20_000, MAX_COLUMNS = 2_000, MAX_CELLS = 5_000_000;

const CP437_LOW = "\0☺☻♥♦♣♠•◘○◙♂♀♪♫☼►◄↕‼¶§▬↨↑↓→←∟↔▲▼";
const CP437_HIGH = "ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0";
/** Line-drawing characters a terminal shows after ESC ( 0 */
const DRAWING: Record<string, string> = { "`": "◆", a: "▒", f: "°", g: "±", j: "┘", k: "┐", l: "┌", m: "└", n: "┼", o: "⎺", p: "⎻", q: "─", r: "⎼", s: "⎽", t: "├", u: "┤", v: "┴", w: "┬", x: "│", y: "≤", z: "≥", "{": "π", "|": "≠", "}": "£", "~": "·" };

const hex = (r: number, g: number, b: number) => "#" + [r, g, b].map(v => Math.min(255, v || 0).toString(16).padStart(2, "0")).join("");
function indexed(n: number): string {
  if (n < 16) return COLOURS[n] ?? "";
  if (n >= 232) return hex(...Array(3).fill(8 + 10 * (Math.min(n, 255) - 232)) as [number, number, number]);
  const level = (v: number) => v ? 55 + 40 * v : 0;
  return hex(level(Math.floor((n - 16) / 36)), level(Math.floor((n - 16) / 6) % 6), level((n - 16) % 6));
}
const isWide = (char: string) => /[\u1100-\u115f\u2e80-\u303e\u3041-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{1f300}-\u{1f64f}\u{1f900}-\u{1f9ff}\u{20000}-\u{3fffd}]/u.test(char);

function decode(bytes: Uint8Array): { text: string; width: number; dos: boolean } {
  let width = 0, dos = false;
  // ANSI art often ends with a SAUCE record that names its width
  const sauce = bytes.length >= 128 ? bytes.length - 128 : -1;
  if (sauce >= 0 && startsWith(bytes, "SAUCE00", sauce)) {
    if (bytes[sauce + 94] === 1) width = bytes[sauce + 96] | bytes[sauce + 97] << 8;
    let end = sauce;
    const comments = bytes[sauce + 104];
    if (comments && startsWith(bytes, "COMNT", sauce - 5 - 64 * comments)) end -= 5 + 64 * comments;
    if (bytes[end - 1] === 26) end--;
    bytes = bytes.subarray(0, end);
    dos = true;
  }
  if (!dos) try { return { text: new TextDecoder("utf-8", { fatal: true }).decode(bytes), width, dos }; } catch { /* an old DOS file */ }
  const text = latin1(bytes).replace(/[^\x08-\x0d\x1b\x20-\x7e]/g, c => { const n = c.charCodeAt(0); return n < 32 ? CP437_LOW[n] : n === 127 ? "⌂" : CP437_HIGH[n - 128]; });
  return { text, width: width || 80, dos: true };
}

/** Plays the text on a screen that grows downwards. */
function play(text: string, width: number, dos: boolean): Cell[][] {
  const rows: Cell[][] = [];
  let x = 0, y = 0, saved = [0, 0], style = PLAIN, drawing = false, last = " ", cells = 0;
  const limit = Math.min(width || MAX_COLUMNS, MAX_COLUMNS);
  const move = (nx: number, ny: number) => { x = Math.max(0, Math.min(limit - 1, nx)); y = Math.max(0, Math.min(MAX_ROWS - 1, ny)); };
  const line = () => rows[y] ??= [];
  const put = (char: string) => {
    if (/\p{M}|\u200d/u.test(char) && x > 0) { const before = line()[x - 1]; if (before) { before.char += char; return; } }
    if (x >= limit) { x = 0; y++; }
    if (y >= MAX_ROWS || ++cells > MAX_CELLS) throw new Error("The text is too long to draw.");
    line()[x++] = { char, style };
    if (isWide(char)) line()[x++] = { char: "", style };
  };
  const blank = (row: number, from: number, to: number) => {
    const cellsOf = rows[row];
    if (style.bg && to < Infinity || style.bg && width) {
      const list = rows[row] ??= [];
      for (let i = from; i < Math.min(to, limit); i++) { if (++cells > MAX_CELLS) throw new Error("The text is too long to draw."); list[i] = { char: " ", style: { ...PLAIN, bg: style.bg } }; }
    } else if (cellsOf) { if (to >= cellsOf.length) cellsOf.length = Math.min(from, cellsOf.length); else for (let i = from; i < to; i++) delete cellsOf[i]; }
  };
  const paint = (codes: number[]) => {
    style = { ...style };
    for (let i = 0; i < codes.length; i++) {
      const c = codes[i];
      if (c === 0) style = { ...PLAIN };
      else if (c === 1) style.bold = true;
      else if (c === 2) style.dim = true;
      else if (c === 3) style.italic = true;
      else if (c === 4) style.underline = true;
      else if (c === 7) style.inverse = true;
      else if (c === 8) style.hidden = true;
      else if (c === 9) style.strike = true;
      else if (c === 22) style.bold = style.dim = false;
      else if (c === 23) style.italic = false;
      else if (c === 24) style.underline = false;
      else if (c === 27) style.inverse = false;
      else if (c === 28) style.hidden = false;
      else if (c === 29) style.strike = false;
      else if (c >= 30 && c <= 37) style.fg = String(c - 30);
      else if (c >= 40 && c <= 47) style.bg = COLOURS[c - 40];
      else if (c >= 90 && c <= 97) style.fg = COLOURS[c - 82];
      else if (c >= 100 && c <= 107) style.bg = COLOURS[c - 92];
      else if (c === 39) style.fg = "";
      else if (c === 49) style.bg = "";
      else if (c === 38 || c === 48) {
        const colour = codes[i + 1] === 5 ? indexed(codes[i + 2] ?? 0) : codes[i + 1] === 2 ? hex(codes[i + 2], codes[i + 3], codes[i + 4]) : "";
        i += codes[i + 1] === 5 ? 2 : codes[i + 1] === 2 ? 4 : 1;
        style[c === 38 ? "fg" : "bg"] = colour;
      }
    }
  };
  const token = /\x1b\[([0-?]*)[ -/]*([@-~])|\x1b[\]PX^_][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b([()*+][0-9A-Za-z%]|[ -/]*[0-~])|\x1b|([\s\S])/gu;
  for (const [, params, final, escape, char] of text.matchAll(token)) {
    if (char !== undefined) {
      if (char === "\n") { y++; if (y >= MAX_ROWS) throw new Error("The text is too long to draw."); if (!dos || width) x = 0; }
      else if (char === "\r") x = 0;
      else if (char === "\t") move((x >> 3) + 1 << 3, y);
      else if (char === "\b") move(x - 1, y);
      else if (char === "\f") { rows.length = 0; move(0, 0); }
      else if (char >= " " && char !== "\x7f" && !/[\u0080-\u009f]/.test(char)) put(last = drawing ? DRAWING[char] ?? char : char);
      continue;
    }
    if (escape) {
      if (escape === "(0") drawing = true;
      else if (escape[0] === "(") drawing = false;
      else if (escape === "7") saved = [x, y];
      else if (escape === "8") [x, y] = saved;
      else if (escape === "D") move(x, y + 1);
      else if (escape === "E") move(0, y + 1);
      else if (escape === "M") move(x, y - 1);
      else if (escape === "c") { rows.length = 0; move(0, 0); style = PLAIN; }
      continue;
    }
    if (final === undefined || /^[<=>?]/.test(params) && final !== "h") continue;
    const n = params.split(/[;:]/).map(v => Math.min(Number.parseInt(v) || 0, 100_000)), count = n[0] || 1;
    if (final === "m") paint(n);
    else if (final === "A") move(x, y - count);
    else if (final === "B" || final === "e") move(x, y + count);
    else if (final === "C" || final === "a") move(x + count, y);
    else if (final === "D") move(x - count, y);
    else if (final === "E") move(0, y + count);
    else if (final === "F") move(0, y - count);
    else if (final === "G" || final === "`") move(count - 1, y);
    else if (final === "d") move(x, count - 1);
    else if (final === "H" || final === "f") move((n[1] || 1) - 1, count - 1);
    else if (final === "s") saved = [x, y];
    else if (final === "u") [x, y] = saved;
    else if (final === "K") blank(y, n[0] ? 0 : x, n[0] === 1 ? x + 1 : Infinity);
    else if (final === "X") blank(y, x, x + count);
    else if (final === "P") rows[y]?.splice(x, count);
    else if (final === "@") rows[y]?.splice(x, 0, ...Array.from({ length: Math.min(count, limit) }, () => ({ char: " ", style: PLAIN })));
    else if (final === "b") for (let i = Math.min(count, limit); i > 0; i--) put(last);
    else if (final === "J") {
      if (n[0] >= 2) { rows.length = 0; if (dos) move(0, 0); }
      else if (n[0] === 1) { for (let i = 0; i < y; i++) blank(i, 0, Infinity); blank(y, 0, x + 1); }
      else { rows.length = Math.min(rows.length, y + 1); blank(y, x, Infinity); }
    }
  }
  while (rows.length && !rows[rows.length - 1]?.some(cell => cell && (cell.char !== " " || cell.style.bg))) rows.pop();
  if (!rows.length) throw new Error("The file has no visible text.");
  return Array.from(rows, row => Array.from(row ?? [], cell => cell ?? { char: " ", style: PLAIN }));
}

function look(style: Style): { fg: string; bg: string } {
  let fg = style.fg.length === 1 ? COLOURS[Number(style.fg) + (style.bold ? 8 : 0)] : style.fg || (style.bold ? "#ffffff" : "#aaaaaa"), bg = style.bg || "#000000";
  if (style.inverse) [fg, bg] = [bg, fg];
  return { fg: style.hidden ? bg : fg, bg };
}
/** Neighbouring cells that look the same. */
function runs(row: Cell[]): { text: string; at: number; width: number; style: Style }[] {
  const out: { text: string; at: number; width: number; style: Style }[] = [];
  row.forEach((cell, at) => {
    const now = out[out.length - 1];
    if (now && (now.style === cell.style || JSON.stringify(now.style) === JSON.stringify(cell.style))) { now.text += cell.char; now.width++; }
    else out.push({ text: cell.char, at, width: 1, style: cell.style });
  });
  return out;
}
const css = (style: Style) => (style.bold ? "font-weight:bold;" : "") + (style.italic ? "font-style:italic;" : "") + (style.dim ? "opacity:.6;" : "") +
  (style.underline || style.strike ? `text-decoration:${[style.underline && "underline", style.strike && "line-through"].filter(Boolean).join(" ")};` : "");

export default defineHandler("ansi", [
  // First, so that a picture is drawn with its colours and not from the plain text
  CommonFormats.PNG.supported("png", false, true),
  format("ANSI Terminal Text", "ans", "ans", "text/ansi", "text", "from", false, "ansi"),
  format("ANSI Terminal Text", "ansi", "ansi", "text/ansi", "text", "from"),
  CommonFormats.HTML.supported("html", false, true),
  CommonFormats.SVG.supported("svg", false, true),
  CommonFormats.TEXT.supported("text", false, true)
], async (file, _input, output) => {
  const { text, width, dos } = decode(file.bytes), rows = play(text, width, dos);
  if (output.internal === "text") return result(file, output, rows.map(row => row.map(c => c.char).join("").trimEnd()).join("\n") + "\n");
  if (output.internal === "html") {
    const lines = rows.map(row => runs(row).map(run => {
      const { fg, bg } = look(run.style), rule = (fg !== "#aaaaaa" ? `color:${fg};` : "") + (bg !== "#000000" ? `background:${bg};` : "") + css(run.style);
      return rule ? `<span style="${rule}">${escapeXML(run.text)}</span>` : escapeXML(run.text);
    }).join(""));
    return result(file, output, `<!DOCTYPE html>\n<html><head><meta charset="utf-8"><title>${escapeXML(file.name)}</title></head>\n<body style="background:#000"><pre style="color:#aaaaaa;background:#000;font:16px/1.2 monospace;width:max-content">${lines.join("\n")}\n</pre></body></html>\n`);
  }
  const columns = Math.max(...rows.map(r => r.length), 1), W = 9, H = 18;
  if (columns * W * rows.length * H > 100_000_000) throw new Error("The text is too long for one picture. Convert it to HTML instead.");
  let back = "", front = "";
  rows.forEach((row, y) => runs(row).forEach(run => {
    const { fg, bg } = look(run.style);
    if (bg !== "#000000") back += `<rect x="${run.at * W}" y="${y * H}" width="${run.width * W}" height="${H}" fill="${bg}"/>`;
    if (!run.text.trim()) return;
    // Blocks are drawn, so that art has no gaps in any font
    if (/^[█▄▀▌▐\s]+$/.test(run.text)) {
      [...run.text].forEach((c, i) => {
        const box = { "█": [0, 0, W, H], "▄": [0, H / 2, W, H / 2], "▀": [0, 0, W, H / 2], "▌": [0, 0, W / 2, H], "▐": [W / 2, 0, W / 2, H] }[c];
        if (box) back += `<rect x="${(run.at + i) * W + box[0]}" y="${y * H + box[1]}" width="${box[2]}" height="${box[3]}" fill="${fg}"/>`;
      });
      return;
    }
    // Spaces around the text only move it; some viewers would drop them
    const lead = run.text.length - run.text.trimStart().length, tail = run.text.length - run.text.trimEnd().length;
    front += `<text x="${(run.at + lead) * W}" y="${y * H + 14}" fill="${fg}" textLength="${(run.width - lead - tail) * W}" lengthAdjust="spacingAndGlyphs"${css(run.style) ? ` style="${css(run.style)}"` : ""}>${escapeXML(run.text.trim())}</text>`;
  }));
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${columns * W}" height="${rows.length * H}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#000"/>${back}<g font-family="Consolas,Menlo,'DejaVu Sans Mono',monospace" font-size="15" style="white-space:pre">${front}</g></svg>`;
  return result(file, output, output.internal === "png" ? await drawSVG(svg) : svg);
}, { maxBytes: 32 * 1024 * 1024 });
