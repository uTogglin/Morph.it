/**
 * Fonts for text the PDF editor adds. TrueType files are cut down to the glyphs
 * in use and embedded, so text stays sharp, selectable and small. Text that has
 * to be saved as a picture gets an invisible font on top, so it can still be
 * selected and searched.
 */
import { PDFDict, PDFDocument, PDFName, PDFRef, PDFString, type PDFContext } from "pdf-lib";

/* ── Reading a TrueType file ── */

export class TrueTypeFont {
  readonly unitsPerEm: number;
  /** Unicode code point → glyph */
  readonly glyphs = new Map<number, number>();
  private view: DataView;
  private tables = new Map<string, { at: number; size: number }>();
  private metrics: number;
  private count: number;

  /** Throws when the file isn't a plain TrueType font. */
  constructor(private bytes: Uint8Array) {
    const v = this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let i = 0; i < v.getUint16(4); i++) {
      const at = 12 + i * 16;
      this.tables.set(String.fromCharCode(...bytes.subarray(at, at + 4)), { at: v.getUint32(at + 8), size: v.getUint32(at + 12) });
    }
    if (this.tables.has("fvar")) throw new Error("variable font");
    this.unitsPerEm = v.getUint16(this.at("head") + 18);
    this.metrics = v.getUint16(this.at("hhea") + 34);
    this.count = v.getUint16(this.at("maxp") + 4);
    this.at("glyf");
    this.readCmap();
  }

  private at(table: string) {
    const found = this.tables.get(table);
    if (!found) throw new Error(`no ${table} table`);
    return found.at;
  }

  private readCmap() {
    const v = this.view, base = this.at("cmap");
    for (let i = 0; i < v.getUint16(base + 2); i++) {
      const platform = v.getUint16(base + 4 + i * 8), encoding = v.getUint16(base + 6 + i * 8);
      if (platform !== 0 && !(platform === 3 && (encoding === 1 || encoding === 10))) continue;
      const t = base + v.getUint32(base + 8 + i * 8), format = v.getUint16(t);
      if (format === 12) {
        for (let g = 0; g < v.getUint32(t + 12); g++) {
          const [from, to, glyph] = [0, 4, 8].map(o => v.getUint32(t + 16 + g * 12 + o));
          for (let c = from; c <= to; c++) this.glyphs.set(c, glyph + c - from);
        }
      } else if (format === 4) {
        const segments = v.getUint16(t + 6) / 2;
        for (let s = 0; s < segments; s++) {
          const end = v.getUint16(t + 14 + s * 2), startAt = t + 16 + (segments + s) * 2;
          const start = v.getUint16(startAt), delta = v.getUint16(startAt + segments * 2);
          const rangeAt = startAt + segments * 4, range = v.getUint16(rangeAt);
          for (let c = start; c <= end && c < 0xffff; c++) {
            const raw = range ? v.getUint16(rangeAt + range + (c - start) * 2) : c;
            const glyph = range && !raw ? 0 : (raw + delta) & 0xffff;
            if (glyph) this.glyphs.set(c, glyph);
          }
        }
      }
    }
  }

  /** Advance width in thousandths of the font size. */
  width(glyph: number) {
    return this.view.getUint16(this.at("hmtx") + Math.min(glyph, this.metrics - 1) * 4) * 1000 / this.unitsPerEm;
  }

  /** Bounding box, ascent and descent, in thousandths of the font size. */
  box() {
    const v = this.view, head = this.at("head"), hhea = this.at("hhea"), scale = (n: number) => Math.round(n * 1000 / this.unitsPerEm);
    return {
      bbox: [36, 38, 40, 42].map(o => scale(v.getInt16(head + o))),
      ascent: scale(v.getInt16(hhea + 4)), descent: scale(v.getInt16(hhea + 6)),
    };
  }

  private outline(glyph: number) {
    const v = this.view, loca = this.at("loca"), long = v.getInt16(this.at("head") + 50) === 1;
    const offset = (g: number) => long ? v.getUint32(loca + g * 4) : v.getUint16(loca + g * 2) * 2;
    const glyf = this.at("glyf");
    return this.bytes.subarray(glyf + offset(glyph), glyf + offset(glyph + 1));
  }

  /** The font file with only these glyphs. Glyph numbers don't change. */
  subset(wanted: Iterable<number>): Uint8Array {
    const keep = new Set([0, ...wanted]);
    for (const glyph of keep) { // composite glyphs bring in their parts; the set grows as we go
      const data = this.outline(glyph);
      if (data.length < 10) continue;
      const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
      if (v.getInt16(0) >= 0) continue;
      for (let at = 10, more = true; more;) {
        const flags = v.getUint16(at);
        keep.add(v.getUint16(at + 2));
        at += 4 + (flags & 1 ? 4 : 2) + (flags & 8 ? 2 : flags & 0x40 ? 4 : flags & 0x80 ? 8 : 0);
        more = !!(flags & 0x20);
      }
    }
    const loca = new DataView(new ArrayBuffer((this.count + 1) * 4));
    const outlines: Uint8Array[] = [];
    let size = 0;
    for (let g = 0; g < this.count; g++) {
      loca.setUint32(g * 4, size);
      if (!keep.has(g)) continue;
      const data = this.outline(g);
      const padded = new Uint8Array((data.length + 3) & ~3);
      padded.set(data);
      outlines.push(padded);
      size += padded.length;
    }
    loca.setUint32(this.count * 4, size);
    const copy = (name: string) => {
      const t = this.tables.get(name);
      return t && this.bytes.slice(t.at, t.at + t.size);
    };
    const head = copy("head")!;
    new DataView(head.buffer).setInt16(50, 1);
    const hmtx = copy("hmtx")!; // unused widths become zeros, which compress to nothing
    for (let g = 0; g < this.metrics - 1; g++) if (!keep.has(g)) hmtx.fill(0, g * 4, g * 4 + 4);
    const tables: [string, Uint8Array | undefined][] = [
      ["cvt ", copy("cvt ")], ["fpgm", copy("fpgm")], ["glyf", concat(outlines)], ["head", head], ["hhea", copy("hhea")],
      ["hmtx", hmtx], ["loca", new Uint8Array(loca.buffer)], ["maxp", copy("maxp")], ["prep", copy("prep")],
    ];
    return writeTables(tables.filter((t): t is [string, Uint8Array] => !!t[1]));
  }
}

function concat(parts: Uint8Array[]) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

function writeTables(tables: [string, Uint8Array][]) {
  const header = 12 + tables.length * 16;
  const out = new Uint8Array(tables.reduce((n, [, data]) => n + ((data.length + 3) & ~3), header));
  const v = new DataView(out.buffer);
  const power = Math.floor(Math.log2(tables.length));
  v.setUint32(0, 0x00010000);
  v.setUint16(4, tables.length);
  v.setUint16(6, 16 << power);
  v.setUint16(8, power);
  v.setUint16(10, tables.length * 16 - (16 << power));
  let at = header;
  tables.forEach(([name, data], i) => {
    out.set(data, at);
    let sum = 0;
    for (let p = at; p < at + data.length; p += 4) sum = (sum + v.getUint32(p)) >>> 0;
    const entry = 12 + i * 16;
    for (let c = 0; c < 4; c++) out[entry + c] = name.charCodeAt(c);
    v.setUint32(entry + 4, sum);
    v.setUint32(entry + 8, at);
    v.setUint32(entry + 12, data.length);
    at += (data.length + 3) & ~3;
  });
  return out;
}

/* ── Writing fonts into a PDF ── */

const hex = (n: number, digits = 4) => n.toString(16).padStart(digits, "0").toUpperCase();
const utf16 = (text: string) => Array.from({ length: text.length }, (_, i) => hex(text.charCodeAt(i))).join("");

function stream(context: PDFContext, text: string | Uint8Array, dict: Record<string, any> = {}) {
  return context.register(context.flateStream(text, dict));
}

function toUnicode(context: PDFContext, codes: [number, string][], digits: 2 | 4) {
  const lines: string[] = [];
  for (let i = 0; i < codes.length; i += 100) {
    const block = codes.slice(i, i + 100);
    lines.push(`${block.length} beginbfchar`, ...block.map(([code, text]) => `<${hex(code, digits)}> <${utf16(text)}>`), "endbfchar");
  }
  return stream(context, `/CIDInit /ProcSet findresource begin 12 dict begin begincmap
/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def /CMapName /Adobe-Identity-UCS def /CMapType 2 def
1 begincodespacerange <${"0".repeat(digits)}> <${"F".repeat(digits)}> endcodespacerange
${lines.join("\n")}
endcmap CMapName currentdict /CMap defineresource pop end end`);
}

/** A TrueType font in one output document. Glyphs are collected first and written by finish(). */
export class EmbeddedFont {
  readonly ref: PDFRef;
  private used = new Map<number, string>();

  constructor(private context: PDFContext, readonly font: TrueTypeFont, private name: string) {
    this.ref = context.nextRef();
  }

  /** The glyph for a character, as a PDF hex string without brackets. */
  encode(char: string) {
    const glyph = this.font.glyphs.get(char.codePointAt(0)!)!;
    if (!this.used.has(glyph)) this.used.set(glyph, char);
    return hex(glyph);
  }

  finish() {
    const { context, font } = this;
    const glyphs = [...this.used.keys()].sort((a, b) => a - b);
    const tag = Array.from({ length: 6 }, (_, i) =>
      String.fromCharCode(65 + (glyphs.reduce((n, g) => (n * 31 + g + i * 7) % 456976, this.name.length) + i * 5) % 26)).join("");
    const name = `${tag}+${this.name.replace(/[^\w-]/g, "")}`;
    const { bbox, ascent, descent } = font.box();
    const file = font.subset(glyphs);
    const descriptor = context.register(context.obj({
      Type: "FontDescriptor", FontName: name, Flags: 4, FontBBox: bbox, ItalicAngle: /Italic/.test(this.name) ? -12 : 0,
      Ascent: ascent, Descent: descent, CapHeight: Math.round(ascent * 0.75), StemV: /Bold/.test(this.name) ? 140 : 80,
      FontFile2: stream(context, file, { Length1: file.length }),
    }));
    const descendant = context.register(context.obj({
      Type: "Font", Subtype: "CIDFontType2", BaseFont: name, CIDToGIDMap: "Identity", FontDescriptor: descriptor, DW: 1000,
      CIDSystemInfo: { Registry: PDFString.of("Adobe"), Ordering: PDFString.of("Identity"), Supplement: 0 },
      W: glyphs.flatMap(g => [g, [Math.round(font.width(g) * 100) / 100]]),
    }));
    context.assign(this.ref, context.obj({
      Type: "Font", Subtype: "Type0", BaseFont: name, Encoding: "Identity-H", DescendantFonts: [descendant],
      ToUnicode: toUnicode(context, [...this.used], 4),
    }));
  }
}

/** Fonts whose glyphs are blank: they only carry text for selecting and searching. */
export class InvisibleFonts {
  private fonts: { ref: PDFRef; codes: { text: string; width: number }[] }[] = [];
  private known = new Map<string, { ref: PDFRef; code: number }>();

  constructor(private context: PDFContext) {}

  /** The font and code for a piece of text of the given width, in thousandths of the font size. */
  encode(text: string, width: number) {
    const key = `${width}|${text}`;
    let found = this.known.get(key);
    if (!found) {
      let font = this.fonts[this.fonts.length - 1];
      if (!font || font.codes.length === 255) this.fonts.push(font = { ref: this.context.nextRef(), codes: [] });
      found = { ref: font.ref, code: font.codes.push({ text, width }) };
      this.known.set(key, found);
    }
    return { ref: found.ref, hex: hex(found.code, 2) };
  }

  finish() {
    const { context } = this;
    const blanks = new Map<number, PDFRef>();
    for (const { ref, codes } of this.fonts) {
      const procs = PDFDict.withContext(context);
      codes.forEach(({ width }, i) => {
        if (!blanks.has(width)) blanks.set(width, stream(context, `${width} 0 d0`));
        procs.set(PDFName.of(`g${i + 1}`), blanks.get(width)!);
      });
      context.assign(ref, context.obj({
        Type: "Font", Subtype: "Type3", FontBBox: [0, -250, 1000, 900], FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
        CharProcs: procs, Encoding: { Type: "Encoding", Differences: [1, ...codes.map((_, i) => `g${i + 1}`)] },
        FirstChar: 1, LastChar: codes.length, Widths: codes.map(c => c.width), Resources: {},
        ToUnicode: toUnicode(context, codes.map((c, i) => [i + 1, c.text]), 2),
      }));
    }
  }
}

/* ── Finding font files ── */

/** Open fonts with the same letter widths as the system font they stand in for. */
const STAND_INS: Record<string, string> = {
  "arial": "arimo", "helvetica": "arimo", "times new roman": "tinos", "courier new": "cousine",
  "calibri": "carlito", "cambria": "caladea", "georgia": "gelasio",
};

const LIBERATION: Record<string, () => URL> = {
  "400-normal": () => new URL("pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf", import.meta.url),
  "700-normal": () => new URL("pdfjs-dist/standard_fonts/LiberationSans-Bold.ttf", import.meta.url),
  "400-italic": () => new URL("pdfjs-dist/standard_fonts/LiberationSans-Italic.ttf", import.meta.url),
  "700-italic": () => new URL("pdfjs-dist/standard_fonts/LiberationSans-BoldItalic.ttf", import.meta.url),
};

const files = new Map<string, Promise<TrueTypeFont | null>>();

function fetchFont(url: string) {
  let font = files.get(url);
  if (!font) {
    font = fetch(url, { signal: AbortSignal.timeout(8000) })
      .then(async r => r.ok ? new TrueTypeFont(new Uint8Array(await r.arrayBuffer())) : null)
      .catch(() => { files.delete(url); return null; });
    files.set(url, font);
  }
  return font;
}

/** Which Fontsource files can hold a character, most likely first. */
function subsetsFor(char: string) {
  if (/\p{Script=Greek}/u.test(char)) return ["greek", "greek-ext"];
  if (/\p{Script=Cyrillic}/u.test(char)) return ["cyrillic", "cyrillic-ext"];
  return ["latin", "latin-ext", "vietnamese"];
}

/**
 * Font files that together cover the characters, as a lookup by character, or null
 * when some character has none. `webFonts` names the families loaded from Fontsource.
 */
export async function findFonts(family: string, bold: boolean, italic: boolean, chars: Iterable<string>, webFonts: Set<string>) {
  const style = `${bold ? 700 : 400}-${italic ? "italic" : "normal"}`;
  const standIn = STAND_INS[family.toLowerCase()];
  const id = standIn ?? (webFonts.has(family) ? family.toLowerCase().replace(/\s+/g, "-") : undefined);
  if (!id) return null;
  const found = new Map<string, { font: TrueTypeFont; key: string }>();
  const name = `${id}-${style.replace("700", "Bold").replace("400-", "").replace("normal", "Regular").replace("italic", "Italic")}`;
  for (const char of chars) {
    const code = char.codePointAt(0)!;
    const options = subsetsFor(char).map(s => `https://cdn.jsdelivr.net/fontsource/fonts/${id}@latest/${s}-${style}.ttf`);
    if (id === "arimo") options.unshift(LIBERATION[style]().href); // part of the app, so it works offline
    for (const url of options) {
      const font = await fetchFont(url);
      if (font?.glyphs.has(code)) { found.set(char, { font, key: `${name}|${url}` }); break; }
    }
    if (!found.has(char)) return null;
  }
  return found;
}
