/**
 * Reading the fonts inside a PDF: what they are called, which letters their codes
 * stand for and how wide those are. Anything that can't be read for certain is
 * reported as unknown, so callers can leave that text as it is.
 */
import {
  PDFArray, PDFDict, PDFHexString, PDFName, PDFNumber, PDFRef, PDFStream, PDFString, StandardFontEmbedder,
  type PDFContext, type PDFObject,
} from "pdf-lib";
import { streamText } from "./pdf-streams.ts";
import { readFontName, type FontStyle, type FontUse } from "./pdf-fonts.ts";

const N = (name: string) => PDFName.of(name);

/* ── Letters ── */

const ACCENTS: Record<string, string> = {
  grave: "\u0300", acute: "\u0301", circumflex: "\u0302", tilde: "\u0303", macron: "\u0304", breve: "\u0306", dotaccent: "\u0307",
  dieresis: "\u0308", ring: "\u030a", hungarumlaut: "\u030b", caron: "\u030c", commaaccent: "\u0327", cedilla: "\u0327", ogonek: "\u0328",
};

const GLYPHS: Record<string, string> = {};
/** "name character name character …" */
const list = (text: string) => { const parts = text.trim().split(/\s+/); for (let i = 0; i < parts.length; i += 2) GLYPHS[parts[i]] = parts[i + 1]; };
list(`exclam ! quotedbl " numbersign # dollar $ percent % ampersand & quotesingle ' parenleft ( parenright ) asterisk * plus +
comma , hyphen - minus − period . slash / zero 0 one 1 two 2 three 3 four 4 five 5 six 6 seven 7 eight 8 nine 9 colon : semicolon ;
less < equal = greater > question ? at @ bracketleft [ backslash \\ bracketright ] asciicircum ^ underscore _ grave \` braceleft {
bar | braceright } asciitilde ~ exclamdown ¡ cent ¢ sterling £ currency ¤ yen ¥ brokenbar ¦ section § dieresis ¨ copyright ©
ordfeminine ª guillemotleft « guillemetleft « logicalnot ¬ registered ® macron ¯ degree ° plusminus ± twosuperior ² threesuperior ³
acute ´ mu µ mu1 µ paragraph ¶ periodcentered · middot · cedilla ¸ onesuperior ¹ ordmasculine º guillemotright » guillemetright »
onequarter ¼ onehalf ½ threequarters ¾ questiondown ¿ AE Æ ae æ Eth Ð eth ð multiply × divide ÷ Oslash Ø oslash ø Thorn Þ thorn þ
germandbls ß Dcroat Đ dcroat đ dmacron đ Hbar Ħ hbar ħ dotlessi ı dotlessj ȷ IJ Ĳ ij ĳ kgreenlandic ĸ Lslash Ł lslash ł Ldot Ŀ ldot ŀ
Eng Ŋ eng ŋ OE Œ oe œ Tbar Ŧ tbar ŧ florin ƒ circumflex ˆ caron ˇ breve ˘ dotaccent ˙ ring ˚ ogonek ˛ tilde ˜ hungarumlaut ˝
endash – emdash — quoteleft ‘ quoteright ’ quotesinglbase ‚ quotedblleft “ quotedblright ” quotedblbase „ dagger † daggerdbl ‡ bullet •
ellipsis … perthousand ‰ guilsinglleft ‹ guilsinglright › fraction ⁄ Euro € euro € trademark ™ partialdiff ∂ Delta Δ increment ∆ product ∏
summation ∑ radical √ infinity ∞ integral ∫ approxequal ≈ notequal ≠ lessequal ≤ greaterequal ≥ lozenge ◊ Omega Ω arrowleft ←
arrowup ↑ arrowright → arrowdown ↓ ff ff fi fi fl fl ffi ffi ffl ffl f_f ff f_i fi f_l fl f_f_i ffi f_f_l ffl longs ſ numero №
Alpha Α Beta Β Gamma Γ Epsilon Ε Zeta Ζ Eta Η Theta Θ Iota Ι Kappa Κ Lambda Λ Mu Μ Nu Ν Xi Ξ Omicron Ο Pi Π Rho Ρ Sigma Σ Tau Τ
Upsilon Υ Phi Φ Chi Χ Psi Ψ alpha α beta β gamma γ delta δ epsilon ε zeta ζ eta η theta θ iota ι kappa κ lambda λ nu ν xi ξ
omicron ο pi π rho ρ sigma σ sigma1 ς tau τ upsilon υ phi φ chi χ psi ψ omega ω Alphatonos Ά Epsilontonos Έ Etatonos Ή Iotatonos Ί
Omicrontonos Ό Upsilontonos Ύ Omegatonos Ώ alphatonos ά epsilontonos έ etatonos ή iotatonos ί omicrontonos ό upsilontonos ύ omegatonos ώ`);
GLYPHS.space = GLYPHS.nbspace = GLYPHS.nonbreakingspace = " ";
GLYPHS.softhyphen = GLYPHS.sfthyphen = "-";

/** The letters a PostScript glyph name stands for, or undefined when it doesn't say. */
export function glyphText(name: string): string | undefined {
  if (/^[A-Za-z]$/.test(name)) return name;
  if (Object.hasOwn(GLYPHS, name)) return GLYPHS[name];
  const accented = /^([A-Za-z])([a-z]+)$/.exec(name);
  if (accented && Object.hasOwn(ACCENTS, accented[2])) {
    const letter = (accented[1] + ACCENTS[accented[2]]).normalize("NFC");
    if (letter.length === 1) return letter;
  }
  const code = /^(?:uni([0-9A-F]{4})|u([0-9A-F]{4,6}))$/.exec(name);
  if (code) { const n = parseInt(code[1] ?? code[2], 16); return n < 0x110000 && (n < 0xd800 || n > 0xdfff) ? String.fromCodePoint(n) : undefined; }
  const afii = /^afii(10\d{3})$/.exec(name);
  if (afii) {
    const n = Number(afii[1]);
    if (n === 10023) return "Ё";
    if (n === 10071) return "ё";
    if (n >= 10017 && n <= 10049) return String.fromCharCode(0x410 + n - 10017 - (n > 10023 ? 1 : 0));
    if (n >= 10065 && n <= 10097) return String.fromCharCode(0x430 + n - 10065 - (n > 10071 ? 1 : 0));
  }
  return undefined;
}

const STANDARD_HIGH: Record<number, string> = {};
[..."¡¢£⁄¥ƒ§¤'“«‹›"].forEach((c, i) => { STANDARD_HIGH[0xa1 + i] = c; });
Object.assign(STANDARD_HIGH, {
  0x27: "’", 0x60: "‘", 0xae: "fi", 0xaf: "fl", 0xb1: "–", 0xb2: "†", 0xb3: "‡", 0xb4: "·", 0xb6: "¶", 0xb7: "•", 0xb8: "‚", 0xb9: "„",
  0xba: "”", 0xbb: "»", 0xbc: "…", 0xbd: "‰", 0xbf: "¿", 0xc1: "`", 0xc2: "´", 0xc3: "ˆ", 0xc4: "˜", 0xc5: "¯", 0xc6: "˘", 0xc7: "˙",
  0xc8: "¨", 0xca: "˚", 0xcb: "¸", 0xcd: "˝", 0xce: "˛", 0xcf: "ˇ", 0xd0: "—", 0xe1: "Æ", 0xe3: "ª", 0xe8: "Ł", 0xe9: "Ø", 0xea: "Œ",
  0xeb: "º", 0xf1: "æ", 0xf5: "ı", 0xf8: "ł", 0xf9: "ø", 0xfa: "œ", 0xfb: "ß",
});

function baseEncoding(name: string | undefined): (code: number) => string | undefined {
  if (name === "WinAnsiEncoding" || name === "MacRomanEncoding") {
    const letters = new TextDecoder(name === "WinAnsiEncoding" ? "windows-1252" : "macintosh").decode(Uint8Array.from({ length: 256 }, (_, i) => i));
    return code => {
      const c = letters[code];
      return /\p{Cc}/u.test(c) ? undefined : c === "\u00a0" ? " " : c === "\u00ad" ? "-" : c;
    };
  }
  return code => STANDARD_HIGH[code] ?? (code >= 32 && code < 127 ? String.fromCharCode(code) : undefined);
}

const utf16 = (hex: string) => {
  let out = "";
  for (let i = 0; i + 3 < hex.length; i += 4) out += String.fromCharCode(parseInt(hex.slice(i, i + 4), 16));
  if (hex.length === 2) out = String.fromCharCode(parseInt(hex, 16));
  return out;
};

/** Codes and their text, from a ToUnicode table. */
export function parseToUnicode(text: string): Map<number, string> {
  const out = new Map<number, string>();
  const clean = text.replace(/<([^<>]*)>/g, (_, hex) => `<${hex.replace(/\s+/g, "")}>`);
  for (const [, block] of clean.matchAll(/beginbfchar([^]*?)endbfchar/g)) {
    for (const [, code, to] of block.matchAll(/<([0-9a-f]+)>\s*<([0-9a-f]*)>/gi)) out.set(parseInt(code, 16), utf16(to));
  }
  for (const [, block] of clean.matchAll(/beginbfrange([^]*?)endbfrange/g)) {
    for (const [, from, to, start, items] of block.matchAll(/<([0-9a-f]+)>\s*<([0-9a-f]+)>\s*(?:<([0-9a-f]*)>|\[([^\]]*)\])/gi)) {
      const first = parseInt(from, 16), last = Math.min(parseInt(to, 16), first + 0xffff);
      if (items !== undefined) {
        [...items.matchAll(/<([0-9a-f]*)>/gi)].forEach(([, hex], i) => { if (first + i <= last) out.set(first + i, utf16(hex)); });
        continue;
      }
      const base = utf16(start);
      if (!base) continue;
      for (let code = first; code <= last; code++) {
        out.set(code, base.slice(0, -1) + String.fromCharCode(base.charCodeAt(base.length - 1) + code - first));
      }
    }
  }
  return out;
}

/* ── Fonts ── */

export interface PdfGlyph {
  code: number;
  /** Undefined when the PDF doesn't say which letters this is. */
  text: string | undefined;
  /** Advance width in ems. */
  width: number;
}

export class PdfFont {
  readonly name: string;
  readonly family: string;
  readonly style: FontStyle;
  readonly use: FontUse;
  readonly kind: "serif" | "sans-serif" | "monospace";
  /** Bytes per code; 0 when the codes can't be split. */
  readonly bytes: 0 | 1 | 2;
  private texts: (code: number) => string | undefined = () => undefined;
  private widths = new Map<number, number>();
  private missing = 0;
  private known = new Map<number, PdfGlyph>();
  private codes?: Map<string, number>;

  constructor(private context: PDFContext, readonly dict: PDFDict) {
    const get = (from: PDFDict | undefined, key: string) => from && context.lookup(from.get(N(key)));
    const text = (value: PDFObject | undefined) => value instanceof PDFName || value instanceof PDFString || value instanceof PDFHexString ? value.decodeText() : "";
    const subtype = text(get(dict, "Subtype"));
    const composite = subtype === "Type0";
    const parts = get(dict, "DescendantFonts");
    const inner = composite && parts instanceof PDFArray ? context.lookup(parts.get(0)) : dict;
    const font = inner instanceof PDFDict ? inner : dict;
    const about = get(font, "FontDescriptor");
    const descriptor = about instanceof PDFDict ? about : undefined;
    const number = (key: string) => { const n = get(descriptor, key); return n instanceof PDFNumber ? n.asNumber() : undefined; };
    const flags = number("Flags") ?? 0;

    this.name = text(get(dict, "BaseFont")) || text(get(font, "BaseFont")) || text(get(descriptor, "FontName"));
    const embedded = ["FontFile", "FontFile2", "FontFile3"].some(key => descriptor?.has(N(key)));
    const read = readFontName(this.name, {
      family: text(get(descriptor, "FontFamily")), weight: number("FontWeight"),
      italic: (flags & 64) !== 0 || Math.abs(number("ItalicAngle") ?? 0) > 1, bold: (flags & 0x40000) !== 0, type3: subtype === "Type3",
    });
    this.family = read.family;
    this.style = read.style;
    this.use = read.use;
    this.kind = flags & 1 || /mono|courier|consol|typewriter|code\b/i.test(read.family) ? "monospace"
      : /sans/i.test(read.family) ? "sans-serif" : flags & 2 || /serif|roman|times/i.test(read.family) ? "serif" : "sans-serif";

    const unicode = get(dict, "ToUnicode");
    let table = new Map<number, string>();
    if (unicode instanceof PDFStream) try { table = parseToUnicode(streamText(unicode)); } catch { /* unreadable: as if it weren't there */ }

    const encoding = get(dict, "Encoding");
    if (subtype === "Type3" || (composite && text(encoding) !== "Identity-H")) this.bytes = subtype === "Type3" ? 1 : 0;
    else this.bytes = composite ? 2 : 1;

    if (composite) {
      this.texts = code => table.get(code);
      const standard = get(font, "DW");
      this.missing = standard instanceof PDFNumber ? standard.asNumber() : 1000;
      this.readWide(get(font, "W"));
      return;
    }
    const differences = new Map<number, string | undefined>();
    let base = text(encoding);
    if (encoding instanceof PDFDict) {
      base = text(get(encoding, "BaseEncoding"));
      const changes = get(encoding, "Differences");
      let code = 0;
      for (const item of changes instanceof PDFArray ? changes.asArray() : []) {
        const value = context.lookup(item);
        if (value instanceof PDFNumber) code = value.asNumber();
        else if (value instanceof PDFName) differences.set(code++, glyphText(value.decodeText()));
      }
    }
    // Without an encoding, an embedded symbolic font numbers its letters in its own way.
    const own = !base && embedded && ((flags & 4) !== 0 || subtype === "Type3");
    const letters = own ? () => undefined : baseEncoding(base || undefined);
    this.texts = code => table.get(code) || (differences.has(code) ? differences.get(code) : letters(code));

    const widths = get(dict, "Widths"), first = get(dict, "FirstChar");
    this.missing = number("MissingWidth") ?? 0;
    if (widths instanceof PDFArray) {
      const start = first instanceof PDFNumber ? first.asNumber() : 0;
      widths.asArray().forEach((w, i) => { const n = context.lookup(w); if (n instanceof PDFNumber) this.widths.set(start + i, n.asNumber()); });
    } else this.standardWidths();
  }

  private readWide(value: PDFObject | undefined) {
    if (!(value instanceof PDFArray)) return;
    const items = value.asArray().map(item => this.context.lookup(item));
    const number = (item: PDFObject | undefined) => item instanceof PDFNumber ? item.asNumber() : 0;
    for (let i = 0; i < items.length;) {
      const first = number(items[i]), next = items[i + 1];
      if (next instanceof PDFArray) {
        next.asArray().forEach((w, k) => this.widths.set(first + k, number(this.context.lookup(w))));
        i += 2;
      } else {
        for (let code = first; code <= Math.min(number(next), 0xffff); code++) this.widths.set(code, number(items[i + 2]));
        i += 3;
      }
    }
  }

  /** The fonts every viewer has may leave out their widths. */
  private standardWidths() {
    const { family, style: { bold, italic } } = this;
    const [plain, slant] = /times/i.test(family) ? ["Times", "Italic"] : /courier/i.test(family) ? ["Courier", "Oblique"]
      : /helvetica|arial/i.test(family) ? ["Helvetica", "Oblique"] : [];
    if (!plain) return;
    const style = `${bold ? "Bold" : ""}${italic ? slant : ""}` || (plain === "Times" ? "Roman" : "");
    const metrics = StandardFontEmbedder.for((style ? `${plain}-${style}` : plain) as Parameters<typeof StandardFontEmbedder.for>[0]);
    for (let code = 0; code < 256; code++) {
      const letter = this.texts(code);
      if (letter) try { this.widths.set(code, metrics.widthOfTextAtSize(letter, 1000)); } catch { /* not in the standard set */ }
    }
  }

  glyph(code: number): PdfGlyph {
    let glyph = this.known.get(code);
    if (!glyph) {
      const text = this.texts(code)?.replace(/[\ufb00-\ufb06]/g, c => c.normalize("NFKC")).replace(/\u00a0/g, " ");
      const readable = text && !/[\p{Cc}\p{Co}\p{Cs}\ufffd]/u.test(text) ? text : undefined;
      this.known.set(code, glyph = { code, text: readable, width: (this.widths.get(code) ?? this.missing) / 1000 });
    }
    return glyph;
  }

  /** The code that shows a letter, if this font is known to have it. */
  code(letter: string): number | undefined {
    if (!this.codes) {
      this.codes = new Map();
      const all = this.bytes === 1 ? Array.from({ length: 256 }, (_, i) => i) : this.bytes ? [...this.widths.keys()] : [];
      for (const code of all) {
        const { text, width } = this.glyph(code);
        if (text && width && !this.codes.has(text)) this.codes.set(text, code);
      }
    }
    return this.codes.get(letter);
  }

  hex(code: number) { return code.toString(16).padStart(this.bytes * 2, "0"); }
}

/** Fonts of a document, each read once. */
export class PdfFonts {
  private known = new Map<PDFObject, PdfFont>();
  constructor(private context: PDFContext) {}

  get(value: PDFObject | undefined): PdfFont | null {
    const dict = this.context.lookup(value);
    if (!(dict instanceof PDFDict)) return null;
    let font = this.known.get(dict);
    if (!font) this.known.set(dict, font = new PdfFont(this.context, dict));
    return font;
  }

  /** The fonts in a resource dictionary and in the forms it holds, with their references. */
  *in(resources: PDFObject | undefined, seen = new Set<PDFObject>()): Generator<[PDFRef | PDFDict, PdfFont]> {
    const dict = this.context.lookup(resources);
    if (!(dict instanceof PDFDict) || seen.has(dict)) return;
    seen.add(dict);
    const fonts = this.context.lookup(dict.get(N("Font")));
    for (const value of fonts instanceof PDFDict ? fonts.values() : []) {
      const font = this.get(value);
      if (font) yield [value instanceof PDFRef ? value : font.dict, font];
    }
    const forms = this.context.lookup(dict.get(N("XObject")));
    for (const value of forms instanceof PDFDict ? forms.values() : []) {
      const form = this.context.lookup(value);
      if (form instanceof PDFStream) yield* this.in(form.dict.get(N("Resources")), seen);
    }
  }
}
