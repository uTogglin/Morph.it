/**
 * The PDF's own fonts for editing its text, in the PDF editor. The list to choose a font from is in
 * pdf-editor-font-list.ts, replacing the fonts of a whole document in pdf-editor-font-swap.ts.
 */
import { spaceFont, TrueTypeFont } from "./pdf-embed-font.ts";
import { findLetters, isSimple, matchFont, nearestStyle, plainName, readFontName, styleName, type FontChoice, type FontStyle } from "./pdf-fonts.ts";

/* ── Fonts of the PDF, for editing its text ── */

/** One of the fonts of the open PDFs. */
export interface PdfFace {
  /** What the browser knows it as, or "" when it isn't in the file or can't be used for editing. */
  css: string;
  label: string;
  base: string;
  style: FontStyle;
  kind: "serif" | "sans-serif" | "monospace";
  /** Its name in the PDF (see plainName). */
  name: string;
  glyphs: Map<number, number>;
}

/** The family that looks most like it, for letters it doesn't have. */
export const standIn = (face: PdfFace) => matchFont(face.base, face.kind, isInstalled);

const probe = () => (probeContext ??= document.createElement("canvas").getContext("2d")!);
let probeContext: CanvasRenderingContext2D | undefined;

/** How wide the spaces in these pieces of text are, going by what the letters leave over. In thousandths of the font size. */
function spaceWidth(css: string, items: any[]): number {
  const ctx = probe(), widths: number[] = [];
  ctx.font = `100px "${css}"`;
  for (const { str, width, transform: [a, b] } of items) {
    const spaces = str.trim().split(" ").length - 1, size = Math.hypot(a, b);
    if (!spaces || str !== str.trim() || !size) continue;
    widths.push((width / size - str.split(" ").reduce((n: number, word: string) => n + ctx.measureText(word).width / 100, 0)) / spaces);
    if (widths.length === 200) break;
  }
  widths.sort((x, y) => x - y);
  const middle = widths[widths.length >> 1] ?? 0.25;
  return Math.round(1000 * (middle > 0.1 && middle < 0.7 ? middle : 0.25));
}

/** Whether a family is installed on this computer. */
export function isInstalled(family: string): boolean {
  const ctx = probe(), width = (font: string) => { ctx.font = `60px ${font}`; return ctx.measureText("mmmMMwwliI10&").width; };
  return ["monospace", "serif"].some(base => Math.abs(width(`"${family}", ${base}`) - width(base)) > 0.5);
}

export class PdfFaces {
  private known = new Map<string, Promise<PdfFace>>();
  private faces: FontFace[] = [];
  readonly byCss = new Map<string, PdfFace>();
  private static count = 0;

  /** The fonts of a page's text by the names pdf.js gave them, which are only good until the file is closed. */
  async of(view: any, text: any): Promise<Map<string, PdfFace>> {
    const ids = [...new Set<string>(text.items.map((i: any) => i.fontName).filter(Boolean))];
    return new Map(await Promise.all(ids.map(async (id): Promise<[string, PdfFace]> => {
      const font = view.commonObjs.has(id) ? view.commonObjs.get(id) : null;
      const key = font?.data ? `${font.name}|${font.data.length}|${(font.data as Uint8Array).reduce((a, b) => (a * 31 + b) | 0, 7)}` : `${font?.name ?? id}`;
      if (!this.known.has(key)) this.known.set(key, this.load(font, text.styles?.[id]?.fontFamily, text.items.filter((i: any) => i.fontName === id)));
      return [id, await this.known.get(key)!];
    })));
  }

  private async load(font: any, generic: string | undefined, items: any[]): Promise<PdfFace> {
    const read = readFontName(font?.name ?? "", { bold: font?.bold, italic: font?.italic }), style = styleName(read.style);
    const face: PdfFace = {
      css: "", name: plainName(font?.name ?? ""), base: read.family, style: read.style, glyphs: new Map(),
      label: style === "Regular" ? read.family : `${read.family} ${style}`,
      kind: font?.isMonospace || generic === "monospace" ? "monospace"
        : font?.isSerifFont || generic === "serif" || (/serif|roman|times/i.test(read.family) && !/sans/i.test(read.family)) ? "serif" : "sans-serif",
    };
    if (!font?.data || font.missingFile || font.isType3Font || font.vertical || read.use !== "text") return face;
    try {
      const bytes = new Uint8Array(font.data).slice(), css = `pdf-font-${++PdfFaces.count}`;
      face.glyphs = new TrueTypeFont(bytes, true).glyphs;
      const add = async (file: Uint8Array, options?: FontFaceDescriptors) => {
        const shown = new FontFace(css, file.buffer as ArrayBuffer, options);
        await shown.load();
        document.fonts.add(shown);
        this.faces.push(shown);
      };
      await add(bytes);
      if (!face.glyphs.has(32)) await add(spaceFont(spaceWidth(css, items)), { unicodeRange: "U+20" });
      this.byCss.set(css, face);
      face.css = css;
    } catch (err) {
      console.warn("[PDF Editor] A font of this PDF can't be used for editing:", err);
    }
    return face;
  }

  /** The font of the PDF in another style, if it has one with these letters. */
  sibling(face: PdfFace, weight: number, italic: boolean, text: string): PdfFace | undefined {
    return [...this.byCss.values()].find(f => f.base === face.base && f.style.italic === italic && f.style.weight === weight && PdfFaces.has(f, text));
  }

  /** Whether a font has every letter of a text, and really draws it. */
  static has(face: PdfFace | undefined, text: string): boolean {
    if (!face?.css || !isSimple(text)) return false;
    const ctx = probe();
    ctx.font = `100px "${face.css}"`;
    return [...new Set(text.replace(/[\r\n]/g, ""))].every(char => {
      if (char === " ") return true; // see spaceFont
      if (!face.glyphs.get(char.codePointAt(0)!)) return false;
      const m = ctx.measureText(char);
      return m.width > 0 && (char === "\u00a0" || m.actualBoundingBoxRight + m.actualBoundingBoxLeft > 0.01);
    });
  }

  clear() {
    this.faces.forEach(face => document.fonts.delete(face));
    this.faces = [];
    this.known.clear();
    this.byCss.clear();
  }
}

/** Characters of a text that a font lacks. Says nothing about installed fonts, which can't be looked into. */
export async function lackingLetters(font: FontChoice, weight: number, italic: boolean, text: string): Promise<string[]> {
  if (font.system || font.id.startsWith("pdf:")) return [];
  const chars = [...new Set(text.replace(/\s/g, ""))], style = nearestStyle(font, weight, italic);
  const found = await findLetters(font, style.weight, style.italic, chars);
  return chars.filter(c => !found.has(c));
}
