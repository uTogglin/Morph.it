/**
 * Fonts for text the PDF editor adds. TrueType and OpenType files are cut down to
 * the glyphs in use and embedded, so text stays sharp, selectable and small. Text
 * that has to be saved as a picture gets an invisible font on top, so it can still
 * be selected and searched.
 */
import { PDFDict, PDFName, PDFRef, PDFString, type PDFContext } from "pdf-lib";

/* ── Reading a font file ── */

export class TrueTypeFont {
  readonly unitsPerEm: number;
  /** Unicode code point → glyph */
  readonly glyphs = new Map<number, number>();
  private view: DataView;
  private tables = new Map<string, { at: number; size: number }>();
  private metrics: number;
  readonly count: number;
  /** PostScript outlines, as in most OTF files. */
  readonly cff: boolean;
  /** The ranges of a variable font. */
  readonly axes: { tag: string; min: number; normal: number; max: number }[] = [];
  readonly weight: number = 0;
  readonly italic: boolean = false;
  readonly fixed: boolean = false;
  /** The font's maker forbids putting it into documents. */
  readonly locked: boolean = false;

  /** Throws when the file isn't a font that can be embedded. `readOnly` takes any that has letters. */
  constructor(private bytes: Uint8Array, readOnly = false) {
    const v = this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let i = 0; i < v.getUint16(4); i++) {
      const at = 12 + i * 16;
      this.tables.set(String.fromCharCode(...bytes.subarray(at, at + 4)), { at: v.getUint32(at + 8), size: v.getUint32(at + 12) });
    }
    if (this.tables.has("fvar")) {
      if (!readOnly) throw new Error("variable font");
      this.readAxes();
    }
    this.unitsPerEm = v.getUint16(this.at("head") + 18);
    this.metrics = v.getUint16(this.at("hhea") + 34);
    this.count = v.getUint16(this.at("maxp") + 4);
    this.cff = this.tables.has("CFF ");
    if (!this.cff) this.at("glyf"); else if (!readOnly) this.charStrings();
    this.readCmap();
    if (this.tables.has("OS/2")) {
      const os2 = this.at("OS/2");
      this.weight = v.getUint16(os2 + 4);
      this.locked = (v.getUint16(os2 + 8) & 0xf) === 2;
      this.italic = (v.getUint16(os2 + 62) & 1) !== 0;
    }
    if (this.tables.has("post")) this.fixed = v.getUint32(this.at("post") + 12) !== 0;
  }

  private readAxes() {
    const v = this.view, at = this.at("fvar"), size = v.getUint16(at + 10);
    for (let i = 0, p = at + v.getUint16(at + 4); i < v.getUint16(at + 8); i++, p += size) {
      const [min, normal, max] = [4, 8, 12].map(o => v.getInt32(p + o) / 65536);
      this.axes.push({ tag: String.fromCharCode(...this.bytes.subarray(p, p + 4)), min, normal, max });
    }
  }

  /** A copy of the whole file. */
  file() { return this.bytes.slice(); }

  table(name: string): Uint8Array | undefined {
    const t = this.tables.get(name);
    return t && this.bytes.slice(t.at, t.at + t.size);
  }

  /** The family name in the file. */
  names(): { family: string } {
    if (!this.tables.has("name")) return { family: "" };
    const v = this.view, at = this.at("name"), strings = at + v.getUint16(at + 4);
    let family = "", best = 0;
    for (let i = 0; i < v.getUint16(at + 2); i++) {
      const [platform, , language, id, size, from] = [0, 2, 4, 6, 8, 10].map(o => v.getUint16(at + 6 + i * 12 + o));
      const score = (id === 16 ? 4 : id === 1 ? 2 : 0) + (language === 0x409 ? 1 : 0);
      if (platform !== 3 || score < 2 || score <= best) continue;
      best = score;
      family = "";
      for (let c = 0; c + 1 < size; c += 2) family += String.fromCharCode(v.getUint16(strings + from + c));
    }
    return { family: family.trim() };
  }

  /** The glyph programs of a PostScript font, as [start, end] in the CFF table. */
  private charStrings(): (glyph: number) => [number, number] {
    const base = this.at("CFF "), b = this.bytes;
    const number = (at: number, size: number) => { let n = 0; for (let i = 0; i < size; i++) n = n * 256 + b[base + at + i]; return n; };
    const index = (at: number) => {
      const count = number(at, 2), size = number(at + 2, 1), data = at + 3 + (count + 1) * size - 1;
      const offset = (i: number) => data + number(at + 3 + i * size, size);
      return { count, offset, end: count ? offset(count) : at + 2 };
    };
    const names = index(number(2, 1)), top = index(names.end);
    let glyphs = 0;
    for (let at = top.offset(0), last = 0; at < top.offset(1);) {
      const op = number(at, 1);
      if (op === 12) { if (number(at + 1, 1) === 30) throw new Error("CID-keyed font"); at += 2; }
      else if (op <= 21) { if (op === 17) glyphs = last; at++; }
      else if (op === 28) { last = number(at + 1, 2); at += 3; }
      else if (op === 29) { last = number(at + 1, 4); at += 5; }
      else if (op === 30) { at++; while ((number(at, 1) & 15) !== 15 && number(at, 1) >> 4 !== 15) at++; at++; }
      else if (op <= 246) { last = op - 139; at++; }
      else { last = op <= 250 ? (op - 247) * 256 + number(at + 1, 1) + 108 : -(op - 251) * 256 - number(at + 1, 1) - 108; at += 2; }
    }
    if (!glyphs) throw new Error("no glyphs");
    const list = index(glyphs);
    if (list.count !== this.count) throw new Error("glyph counts differ");
    return glyph => [list.offset(glyph), list.offset(glyph + 1)];
  }

  /** The PostScript outlines with all other glyphs blanked, which compress to almost nothing. */
  private subsetCff(keep: Set<number>): Uint8Array {
    // An accented letter can be put together from plain ones without saying so in a way that is easy to find
    const used = [...this.glyphs].filter(([, glyph]) => keep.has(glyph));
    if (used.some(([code]) => code > 0x7f)) {
      for (const [code, glyph] of this.glyphs) if (code < 0x7f || (code >= 0xa8 && code <= 0xb8) || (code >= 0x2c6 && code <= 0x2dd)) keep.add(glyph);
    }
    const range = this.charStrings(), out = this.table("CFF ")!;
    for (let g = 0; g < this.count; g++) if (!keep.has(g)) out.fill(14, ...range(g)); // 14 ends a glyph
    return out;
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

  /** The font file with only these glyphs. Glyph numbers don't change. For PostScript outlines, only their table. */
  subset(wanted: Iterable<number>): Uint8Array {
    const keep = new Set([0, ...wanted]);
    if (this.cff) return this.subsetCff(keep);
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
    const copy = (name: string) => this.table(name);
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

export function writeTables(tables: [string, Uint8Array][], flavor = 0x00010000) {
  const header = 12 + tables.length * 16;
  const out = new Uint8Array(tables.reduce((n, [, data]) => n + ((data.length + 3) & ~3), header));
  const v = new DataView(out.buffer);
  const power = Math.floor(Math.log2(tables.length));
  v.setUint32(0, flavor);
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

/** A font with nothing but a space of this width, in thousandths of the font size. PDFs often leave theirs out. */
export function spaceFont(width: number): Uint8Array {
  const table = (size: number, values: Record<number, number>) => {
    const v = new DataView(new ArrayBuffer(size));
    for (const [at, value] of Object.entries(values)) v.setUint16(Number(at), value);
    return new Uint8Array(v.buffer);
  };
  return writeTables([
    ["OS/2", table(78, { 0: 3, 2: width, 4: 400, 6: 5, 62: 0x40, 64: 32, 66: 32, 68: 800, 70: 0xff38, 74: 800, 76: 200 })],
    ["cmap", table(44, { 2: 1, 4: 3, 6: 1, 10: 12, 12: 4, 14: 32, 18: 4, 20: 4, 22: 1, 26: 32, 28: 0xffff, 32: 32, 34: 0xffff, 36: 0xffe1, 38: 1 })],
    ["glyf", table(4, {})],
    ["head", table(54, { 0: 1, 12: 0x5f0f, 14: 0x3cf5, 18: 1000, 42: 1000, 40: width, 46: 8, 48: 2 })],
    ["hhea", table(36, { 0: 1, 4: 800, 6: 0xff38, 10: width, 18: 1, 34: 2 })],
    ["hmtx", table(8, { 0: 500, 4: width })],
    ["loca", table(6, {})],
    ["maxp", table(32, { 0: 1, 4: 2, 14: 2 })],
    ["name", table(6, { 4: 6 })],
    ["post", table(32, { 0: 3 })],
  ]);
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
  encode(char: string, glyph = this.font.glyphs.get(char.codePointAt(0)!)!) {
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
      ...(font.cff ? { FontFile3: stream(context, file, { Subtype: "CIDFontType0C" }) } : { FontFile2: stream(context, file, { Length1: file.length }) }),
    }));
    const descendant = context.register(context.obj({
      Type: "Font", Subtype: font.cff ? "CIDFontType0" : "CIDFontType2", BaseFont: name, FontDescriptor: descriptor, DW: 1000,
      ...(font.cff ? {} : { CIDToGIDMap: "Identity" }),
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
