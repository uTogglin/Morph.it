/**
 * Replacing the fonts of a PDF. The text itself is rewritten in the page's drawing
 * instructions, so it stays real text with its colour, order and place, and nothing of
 * the old font is left behind it. Whatever can't be read for certain stays as it was.
 */
import type { PDFDocumentProxy } from "pdfjs-dist";
import { PDFDict, PDFName, PDFRef, PDFStream, type PDFContext, type PDFDocument, type PDFObject, type PDFPage } from "pdf-lib";
import { EmbeddedFont, type TrueTypeFont } from "./pdf-embed-font.ts";
import { namesInStream, parse, tokenize, type Instruction } from "./pdf-content-stream.ts";
import { findLetters, isSimple, nearestStyle, type FontChoice, type Letter } from "./pdf-fonts.ts";
import { PdfFonts, type PdfFont, type PdfGlyph } from "./pdf-font-read.ts";
import { dropUnused, pageText, streamText, toBytes } from "./pdf-streams.ts";
import { buildPdf, loadSource, visibleBox } from "./pdf-pages.ts";
import { openPdf } from "./utils/pdfjs.ts";
import { apply, multiply, type Matrix } from "./pdf-editor-marks.ts";

const N = (name: string) => PDFName.of(name);

/* ── Following text through a page ── */

/** One text-showing instruction, with everything that decides how it looks. */
interface Show {
  operator: string;
  /** Where the instruction is in the stream. */
  start: number; end: number;
  font: PdfFont | null;
  fontName: string;
  size: number;
  charSpace: number; wordSpace: number; mode: number;
  /** For the " operator: the spacings it sets. */
  sets?: [number, number];
  glyphs: { glyph: PdfGlyph; hex: string; /** Start, in text space units before scaling. */ at: number }[];
  /** The length of the whole instruction, in the same units. */
  length: number;
  /** Direction of the baseline, place along it and across it, and page units per text space unit along it. */
  dir: [number, number]; along: number; across: number; unit: number;
  clip?: Box;
}

/** Left, bottom, right and top. */
type Box = [number, number, number, number];
const overlap = (a: Box | undefined, b: Box | undefined): Box | undefined => a && b
  ? [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])] : a ?? b;

interface TextState { font: PdfFont | null; fontName: string; size: number; charSpace: number; wordSpace: number; scale: number; lead: number; mode: number; rise: number; /** What clipping leaves visible. */ clip?: Box; }

const START: TextState = { font: null, fontName: "", size: 0, charSpace: 0, wordSpace: 0, scale: 1, lead: 0, mode: 0, rise: 0 };

/** Every piece of text a stream shows, in order. Forms it draws are passed to `onForm`. */
function readShows(text: string, resources: PDFDict | undefined, context: PDFContext, fonts: PdfFonts, onForm?: (name: string) => void): Show[] {
  const shows: Show[] = [];
  const tokens = tokenize(text);
  const group = (name: string) => { const g = context.lookup(resources?.get(N(name))); return g instanceof PDFDict ? g : undefined; };
  const fontList = group("Font"), states = group("ExtGState");
  let ctm: Matrix = [1, 0, 0, 1, 0, 0], state = { ...START };
  const stack: [Matrix, TextState][] = [];
  let tm: Matrix = [1, 0, 0, 1, 0, 0], line = tm;
  const numbers = (i: Instruction) => i.operands.flatMap(o => o.type === "number" ? [o.value] : []);
  let path: [number, number][] = [], clips = false;
  const reach = (...xy: number[]) => { for (let i = 0; i + 1 < xy.length; i += 2) path.push(apply(ctm, xy[i], xy[i + 1])); };
  const move = (x: number, y: number) => { tm = line = multiply(line, [1, 0, 0, 1, x, y]); };

  for (const instruction of parse(tokens)) {
    const { operator, operands } = instruction;
    const n = numbers(instruction);
    switch (operator) {
      case "q": stack.push([ctm, { ...state }]); continue;
      case "Q": { const last = stack.pop(); if (last) [ctm, state] = last; continue; }
      case "cm": if (n.length >= 6) ctm = multiply(ctm, n.slice(-6) as Matrix); continue;
      case "m": case "l": case "c": case "v": case "y": reach(...n); continue;
      case "re": reach(n[0], n[1], n[0] + n[2], n[1], n[0], n[1] + n[3], n[0] + n[2], n[1] + n[3]); continue;
      case "W": case "W*": clips = true; continue;
      case "n": case "f": case "F": case "f*": case "S": case "s": case "B": case "B*": case "b": case "b*": {
        if (clips && path.length) {
          const [xs, ys] = [0, 1].map(k => path.map(p => p[k]));
          const least = (v: number[]) => v.reduce((a, b) => Math.min(a, b)), most = (v: number[]) => v.reduce((a, b) => Math.max(a, b));
          state.clip = overlap(state.clip, [least(xs), least(ys), most(xs), most(ys)]);
        }
        path = [];
        clips = false;
        continue;
      }
      case "BT": tm = line = [1, 0, 0, 1, 0, 0]; continue;
      case "Tc": state.charSpace = n[0] ?? 0; continue;
      case "Tw": state.wordSpace = n[0] ?? 0; continue;
      case "Tz": state.scale = (n[0] ?? 100) / 100; continue;
      case "TL": state.lead = n[0] ?? 0; continue;
      case "Tr": state.mode = n[0] ?? 0; continue;
      case "Ts": state.rise = n[0] ?? 0; continue;
      case "Tf": {
        const name = operands.find(o => o.type === "name");
        state.fontName = name?.type === "name" ? name.value : "";
        state.font = fonts.get(fontList?.get(N(state.fontName)));
        state.size = n[n.length - 1] ?? 0;
        continue;
      }
      case "gs": {
        const name = operands.find(o => o.type === "name");
        const set = name?.type === "name" ? context.lookup(states?.get(N(name.value))) : undefined;
        if (set instanceof PDFDict && set.has(N("Font"))) state.font = null; // rare; such text is left alone
        continue;
      }
      case "Tm": if (n.length >= 6) tm = line = n.slice(-6) as Matrix; continue;
      case "Td": move(n[0] ?? 0, n[1] ?? 0); continue;
      case "TD": state.lead = -(n[1] ?? 0); move(n[0] ?? 0, n[1] ?? 0); continue;
      case "T*": move(0, -state.lead); continue;
      case "Do": { const name = operands.find(o => o.type === "name"); if (name?.type === "name") onForm?.(name.value); continue; }
      case "Tj": case "TJ": case "'": case '"': break;
      default: continue;
    }
    if (operator === '"') [state.wordSpace, state.charSpace] = [n[0] ?? 0, n[1] ?? 0];
    if (operator === "'" || operator === '"') move(0, -state.lead);
    const { font, size, charSpace, wordSpace, scale } = state;
    const at = multiply(multiply(ctm, tm), [1, 0, 0, 1, 0, state.rise]);
    const unit = Math.hypot(at[0], at[1]) * Math.abs(scale);
    const sign = Math.sign(size * scale) || 1;
    const dir: [number, number] = [at[0] * Math.abs(scale) * sign / unit, at[1] * Math.abs(scale) * sign / unit];
    const glyphs: Show["glyphs"] = [];
    let length = 0;
    if (font?.bytes) {
      const step = font.bytes * 2;
      for (const o of operands) {
        if (o.type === "number" && operator === "TJ") length -= o.value / 1000 * size;
        if (o.type !== "string" && o.type !== "hexstring") continue;
        let hex = o.type === "hexstring" ? o.value : Array.from(o.value, c => (c.charCodeAt(0) & 255).toString(16).padStart(2, "0")).join("");
        if (hex.length % 2) hex += "0";
        for (let i = 0; i + step <= hex.length; i += step) {
          const code = parseInt(hex.slice(i, i + step), 16), glyph = font.glyph(code);
          glyphs.push({ glyph, hex: hex.slice(i, i + step), at: length });
          length += glyph.width * size + charSpace + (step === 2 && code === 32 ? wordSpace : 0);
        }
      }
    }
    const first = tokens[instruction.startOffset], last = tokens[instruction.endOffset];
    shows.push({
      operator, start: first.start, end: last.start + last.raw.length, font, fontName: state.fontName, size, charSpace, wordSpace, mode: state.mode,
      sets: operator === '"' ? [wordSpace, charSpace] : undefined, glyphs, length, dir, unit,
      along: at[4] * dir[0] + at[5] * dir[1], across: at[5] * dir[0] - at[4] * dir[1], clip: state.clip,
    });
    tm = multiply(tm, [1, 0, 0, 1, length * scale, 0]);
  }
  return shows;
}

/** All streams of a page that can show text: its own, then the forms it uses. */
function pageStreams(page: PDFPage, text: string, visit: (text: string, resources: PDFDict | undefined, form?: PDFRef) => ((name: string) => void) | void) {
  const { context } = page.doc;
  const seen = new Set<PDFObject>();
  const go = (body: string, resources: PDFDict | undefined, form?: PDFRef) => {
    visit(body, resources, form);
    const list = context.lookup(resources?.get(N("XObject")));
    if (!(list instanceof PDFDict)) return;
    const used = namesInStream(body);
    for (const [name, value] of list.entries()) {
      const target = context.lookup(value);
      if (!used.has(name.decodeText()) || !(target instanceof PDFStream) || seen.has(target) || !(value instanceof PDFRef)) continue;
      if (context.lookup(target.dict.get(N("Subtype"))) !== N("Form")) continue;
      seen.add(target);
      const own = context.lookup(target.dict.get(N("Resources")));
      // A form without resources of its own borrows them from the page; its text is left alone
      if (own instanceof PDFDict) try { go(streamText(target), own, value); } catch { /* unreadable */ }
    }
  };
  const base = context.lookup(page.node.getInheritableAttribute(N("Resources")));
  go(text, base instanceof PDFDict ? base : undefined);
}

/* ── What fonts there are ── */

export interface StyleUse { weight: number; italic: boolean; chars: Map<string, number>; /** Their total width in ems. */ width: number; }

export interface FamilyUse {
  key: string;
  name: string;
  kind: PdfFont["kind"];
  /** Why the family is left alone, if it is. */
  skip?: "symbols" | "formulas" | "unreadable";
  styles: Map<string, StyleUse>;
  /** Letters in total, and on each page by index. */
  letters: number;
  pages: Map<number, number>;
}

export interface Survey { families: FamilyUse[]; /** Pages without any visible text, such as scans. */ bare: number[]; }

const styleKey = (font: PdfFont) => `${font.style.weight}-${font.style.italic}`;
export const familyKey = (font: PdfFont) => `${font.family.toLowerCase()}${font.use === "text" && font.bytes ? "" : "|"}`;

/** Gives the page a chance to respond, and stops when asked to. */
export class Pace {
  private last = performance.now();
  constructor(private signal?: AbortSignal) {}
  async step() {
    this.signal?.throwIfAborted();
    if (performance.now() - this.last < 24) return;
    await new Promise(done => setTimeout(done));
    this.last = performance.now();
    this.signal?.throwIfAborted();
  }
}

/** The fonts that show text in a document. */
export async function surveyFonts(doc: PDFDocument, onPage?: (page: number, total: number) => void, signal?: AbortSignal): Promise<Survey> {
  const { context } = doc, fonts = new PdfFonts(context), pace = new Pace(signal);
  const families = new Map<string, FamilyUse>();
  const bare: number[] = [];
  const pages = doc.getPages();
  for (const [index, page] of pages.entries()) {
    onPage?.(index + 1, pages.length);
    await pace.step();
    const text = pageText(page);
    let any = false;
    if (text !== null) pageStreams(page, text, (body, resources) => {
      for (const { font, glyphs, mode } of readShows(body, resources, context, fonts)) {
        if (!font || mode === 3 || (!glyphs.length && font.bytes)) continue;
        any = true;
        const key = familyKey(font);
        let family = families.get(key);
        if (!family) {
          families.set(key, family = { key, name: font.family, kind: font.kind, styles: new Map(), letters: 0, pages: new Map() });
          if (font.use !== "text") family.skip = font.use; else if (!font.bytes) family.skip = "unreadable";
        }
        const id = styleKey(font);
        let style = family.styles.get(id);
        if (!style) family.styles.set(id, style = { weight: font.style.weight, italic: font.style.italic, chars: new Map(), width: 0 });
        let count = 0;
        for (const { glyph } of glyphs) {
          if (glyph.text === " ") continue;
          count++;
          if (!glyph.text) continue;
          for (const char of glyph.text) style.chars.set(char, (style.chars.get(char) ?? 0) + 1);
          style.width += glyph.width;
        }
        family.letters += count || (font.bytes ? 0 : 1);
        family.pages.set(index, (family.pages.get(index) ?? 0) + count);
      }
    });
    if (!any) bare.push(index);
  }
  for (const family of families.values()) {
    const chars = [...family.styles.values()].flatMap(s => [...s.chars.keys()]);
    if (!family.skip && family.letters && !chars.some(c => /[\p{L}\p{N}]/u.test(c) && isSimple(c))) family.skip = chars.length ? "symbols" : "unreadable";
  }
  // Beside another text font, the text font of TeX only writes the numbers and signs of formulas
  const total = [...families.values()].reduce((n, f) => n + (f.skip ? 0 : f.letters), 0);
  if ([...families.values()].some(f => f.skip === "formulas")) for (const family of families.values()) {
    if (/^(?:Computer Modern|Latin Modern Roman)$/.test(family.name) && !family.skip && family.letters < total * 0.05) family.skip = "formulas";
  }
  return { families: [...families.values()].filter(f => f.letters).sort((a, b) => b.letters - a.letters), bare };
}

/* ── Choosing the new font's letters ── */

interface Face {
  letters: Map<string, Letter>;
  /** Size against the old font, so lines come out about as long. */
  scale: number;
}

/** A font ready to take the place of a family. */
export interface Replacement {
  font: FontChoice;
  faces: Map<string, Face>;
  /** Characters of the text it doesn't have, with how often they occur. */
  missing: Map<string, number>;
  /** Styles it doesn't have, with the one used instead. */
  substitutes: { wanted: { weight: number; italic: boolean }; used: { weight: number; italic: boolean } }[];
}

type Kern = (a: string, b: string) => number;
const kerns = new WeakMap<TrueTypeFont, Kern>();
let kernFonts = 0;

/** Find out how much closer pairs of letters stand than their widths say, from the browser's text layout. */
async function readKerning(font: TrueTypeFont) {
  if (kerns.has(font) || typeof document === "undefined") return;
  const known = new Map<string, number>(), family = `pdf-kern-${++kernFonts}`;
  kerns.set(font, () => 0);
  try {
    const face = new FontFace(family, font.file().buffer as ArrayBuffer);
    await face.load();
    document.fonts.add(face);
  } catch { return; } // text is then set without kerning
  const ctx = document.createElement("canvas").getContext("2d")!;
  kerns.set(font, (a, b) => {
    let value = known.get(a + b);
    if (value === undefined) {
      ctx.font = `200px "${family}"`;
      ctx.letterSpacing = "0.01px"; // no ligatures, as those are written letter by letter
      const width = (text: string) => ctx.measureText(text).width - 0.01 * text.length;
      value = (width(a + b) - width(a) - width(b)) / 200;
      known.set(a + b, value = Math.abs(value) < 0.002 || Math.abs(value) > 0.25 ? 0 : value);
    }
    return value;
  });
}
const kern = (a: Letter, b: Letter, chars: [string, string]) => a.font === b.font ? kerns.get(a.font)?.(...chars) ?? 0 : 0;

/** Get a font ready for a family. Failed downloads are errors with a message for the user. */
export async function prepareReplacement(family: FamilyUse, font: FontChoice, keepLengths = true): Promise<Replacement> {
  const out: Replacement = { font, faces: new Map(), missing: new Map(), substitutes: [] };
  let before = 0, after = 0;
  const ratios: [Face, number][] = [];
  for (const [id, style] of family.styles) {
    const used = nearestStyle(font, style.weight, style.italic);
    const chars = [...style.chars.keys()].filter(isSimple);
    const letters = await findLetters(font, used.weight, used.italic, [...chars, " "]);
    const face: Face = { letters, scale: 1 };
    out.faces.set(id, face);
    await Promise.all([...new Set([...letters.values()].map(l => l.font))].map(readKerning));
    if (!used.exact) out.substitutes.push({ wanted: style, used });
    let share = 0, total = 0, width = 0;
    for (const [char, count] of style.chars) {
      const letter = letters.get(char);
      total += count;
      if (letter) { width += letter.font.width(letter.glyph) / 1000 * count; share += count; }
      else out.missing.set(char, (out.missing.get(char) ?? 0) + count);
    }
    if (!share) continue;
    ratios.push([face, style.width * share / total / width]);
    before += style.width * share / total;
    after += width;
  }
  // The styles of a family stay close to one size
  const common = after ? before / after : 1;
  if (keepLengths) for (const [face, own] of ratios) {
    const ratio = Math.min(common * 1.03, Math.max(common * 0.97, own));
    if (Math.abs(ratio - 1) > 0.02) face.scale = Math.min(1.03, Math.max(0.78, ratio));
  }
  return out;
}

/* ── Fitting ── */

/** A stretch of letters without a space. */
interface Word {
  /** First and last glyph, as positions in the run. */
  from: number; to: number;
  letters: Letter[][] | null;
  start: number; end: number;
}
interface Placed { show: Show; glyph: PdfGlyph; hex: string; at: number; end: number; }

/** Letter spacing may change by this much (ems) before the size does. */
const TIGHTER = -0.014, WIDER = 0.022;
/** A space takes this many times the change of a letter. */
const SPACE = 3;
const SMALLEST = 0.62;

export interface Fit { size: number; letter: number; spaces: number[]; }

/**
 * Fit words into a given length: a little letter spacing and space between words first,
 * then the size. Everything is in ems of the old size. Null when it can't be done well.
 */
export function fitLine(target: number, words: { width: number; pairs: number; fixed: boolean }[], gaps: number[], tracking = 0): Fit | null {
  const flexible = words.filter(w => !w.fixed);
  const pairs = flexible.reduce((n, w) => n + w.pairs, 0), letters = flexible.reduce((n, w) => n + w.width, 0);
  const natural = words.reduce((n, w) => n + w.width, 0) + pairs * tracking + gaps.reduce((a, b) => a + b, 0);
  const parts = pairs + SPACE * gaps.length;
  const change = parts ? Math.min(WIDER, Math.max(TIGHTER, (target - natural) / parts)) : 0;
  let rest = target - natural - change * parts, size = 1, extra = 0;
  if (Math.abs(rest) > 1e-6 && letters > 0) {
    size = Math.min(1.04, (letters + rest) / letters);
    if (size <= 0) return null;
    rest -= letters * (size - 1);
    if (rest > 0 && gaps.length > 2) extra = Math.min(0.35, rest / gaps.length);
  }
  return { size, letter: tracking + change, spaces: gaps.map(g => g + SPACE * change + extra) };
}

/* ── Rewriting ── */

export interface RewriteCount { changed: number; /** Characters kept because the new font lacks letters of their word. */ kept: number; formulas: number; }

/** One instruction written again: `open` and `last` are the fonts set at its start and end, `restore` what was set before. */
interface Edit { start: number; end: number; head: string; open: string; body: string; tail: string; last: string; restore: string; /** Old fonts it still writes with, and the new one. */ keeps: string[]; swap?: PDFRef; }

export class FontRewriter {
  private fonts: PdfFonts;
  private embedded = new Map<string, EmbeddedFont>();
  private names = new Map<PDFRef, string>();
  /** Rewritten forms by the plan they were rewritten for. */
  private forms = new Map<unknown, Map<PDFRef, PDFRef>>();
  /** What is visible of the page being rewritten. */
  private box?: Box;
  readonly count: RewriteCount = { changed: 0, kept: 0, formulas: 0 };

  constructor(private doc: PDFDocument, private keepLengths = true) {
    this.fonts = new PdfFonts(doc.context);
  }

  /** Replace families on a page. Pages with the same replacements should share one map. */
  page(page: PDFPage, plan: ReadonlyMap<string, Replacement>): boolean {
    const text = pageText(page);
    if (text === null || !plan.size) return false;
    const { context } = this.doc;
    const base = context.lookup(page.node.getInheritableAttribute(N("Resources")));
    const { x, y, width, height } = visibleBox(page);
    this.box = [x, y, x + width, y + height];
    const next = this.stream(text, base instanceof PDFDict ? base : undefined, plan);
    if (!next) return false;
    page.node.set(N("Contents"), context.register(context.flateStream(toBytes(next.text))));
    page.node.set(N("Resources"), next.resources);
    return true;
  }

  /** Write the new fonts. Call once, after the last page. */
  finish() { this.embedded.forEach(font => font.finish()); }

  private stream(text: string, resources: PDFDict | undefined, plan: ReadonlyMap<string, Replacement>) {
    if (!resources) return null;
    const { context } = this.doc;
    const drawn = new Set<string>();
    const shows = readShows(text, resources, context, this.fonts, name => drawn.add(name));
    const added = new Map<string, PDFRef>();
    const edits = this.replace(shows, plan, added, text);

    // Forms on the page
    const forms = new Map<PDFName, PDFRef>();
    const list = context.lookup(resources.get(N("XObject")));
    let borrows = false;
    for (const name of drawn) {
      const ref = list instanceof PDFDict ? list.get(N(name)) : undefined, form = context.lookup(ref);
      if (!(form instanceof PDFStream) || context.lookup(form.dict.get(N("Subtype"))) !== N("Form")) continue;
      if (!form.dict.has(N("Resources"))) borrows = true;
      const next = ref instanceof PDFRef ? this.form(ref, form, plan) : null;
      if (next) forms.set(N(name), next);
    }
    if (!edits.length && !forms.size) return null;

    let out = "", at = 0, set = "", restore = "";
    for (const edit of edits) {
      const between = text.slice(at, edit.start);
      // Between two changed pieces that only moves are, the font needs no setting back and forth
      if (at && /^(?:\s|[-+.\d]+|T[dDm*])*$/.test(between)) out += between; else { out += restore + between; set = ""; }
      out += ` ${edit.head}${edit.open === set ? "" : edit.open}${edit.body}${edit.tail}`;
      set = edit.last || set;
      restore = edit.restore;
      at = edit.end;
    }
    out += restore + text.slice(at);

    const next = context.obj({});
    for (const [key, value] of resources.entries()) next.set(key, value);
    const copy = (group: string) => {
      const own = context.obj({}), old = context.lookup(resources.get(N(group)));
      if (old instanceof PDFDict) for (const [key, value] of old.entries()) own.set(key, value);
      next.set(N(group), own);
      return own;
    };
    if (added.size) {
      const fonts = copy("Font");
      // The old font leaves the file unless something is still written in it. Where it is only
      // selected, its name now means the new one.
      const names = namesInStream(out), changed = new Set(edits.map(e => e.start));
      const stays = new Set(edits.flatMap(e => e.keeps));
      for (const s of shows) if (!changed.has(s.start) && s.glyphs.length) stays.add(s.fontName);
      const instead = new Map(edits.flatMap(e => e.swap ? [[e.restore.slice(1, e.restore.indexOf(" ")), e.swap] as const] : []));
      if (!borrows) for (const [key, value] of fonts.entries()) {
        const font = this.fonts.get(value), name = key.decodeText();
        if (!font || !plan.has(familyKey(font)) || stays.has(name)) continue;
        const next = instead.get(name);
        if (next) fonts.set(key, next); else if (!names.has(name)) fonts.delete(key);
      }
      for (const [name, ref] of added) fonts.set(N(name), ref);
    }
    if (forms.size) { const own = copy("XObject"); for (const [name, ref] of forms) own.set(name, ref); }
    return { text: out, resources: next };
  }

  private form(ref: PDFRef, form: PDFStream, plan: ReadonlyMap<string, Replacement>): PDFRef | null {
    let known = this.forms.get(plan);
    if (!known) this.forms.set(plan, known = new Map());
    const done = known.get(ref);
    if (done) return done === ref ? null : done;
    known.set(ref, ref); // also ends loops
    const { box } = this;
    this.box = undefined;
    const { context } = this.doc;
    const resources = context.lookup(form.dict.get(N("Resources")));
    let next: ReturnType<FontRewriter["stream"]> = null;
    try { next = this.stream(streamText(form), resources instanceof PDFDict ? resources : undefined, plan); } catch { /* unreadable: stays as it is */ }
    this.box = box;
    if (!next) return null;
    const stream = context.flateStream(toBytes(next.text));
    for (const [key, value] of form.dict.entries()) if (!["Length", "Filter", "DecodeParms", "Resources"].includes(key.decodeText())) stream.dict.set(key, value);
    stream.dict.set(N("Resources"), next.resources);
    const made = context.register(stream);
    known.set(ref, made);
    return made;
  }

  /** The instructions that change, in order. */
  private replace(shows: Show[], plan: ReadonlyMap<string, Replacement>, added: Map<string, PDFRef>, text: string) {
    const out: Edit[] = [];
    const wanted = (s: Show) => {
      const found = s.font?.use === "text" && s.font.bytes && s.mode !== 3 && s.size && s.unit > 1e-9 ? plan.get(familyKey(s.font)) : undefined;
      return found?.faces.has(styleKey(s.font!)) ? found : undefined;
    };
    const em = (s: Show) => Math.abs(s.size) * s.unit;
    for (let i = 0; i < shows.length;) {
      const first = shows[i], replacement = wanted(first);
      if (!replacement) { i++; continue; }
      // Following instructions that carry on the same line in the same font
      const run = [first];
      let end = first.along + Math.abs(first.length) * first.unit, j = i + 1;
      for (; j < shows.length; j++) {
        const s = shows[j], gap = (s.along - end) / em(first);
        if (s.font !== first.font || s.mode !== first.mode || Math.abs(em(s) - em(first)) > em(first) * 0.01 || Math.sign(s.size) !== Math.sign(first.size)
          || Math.abs(s.across - first.across) > em(first) * 0.02 || Math.hypot(s.dir[0] - first.dir[0], s.dir[1] - first.dir[1]) > 0.01
          || gap < -0.4 || gap > 1.2) break;
        run.push(s);
        end = s.along + Math.abs(s.length) * s.unit;
      }
      out.push(...this.run(run, replacement, added, shows[i - 1], shows[j], text));
      i = j;
    }
    return out;
  }

  private run(shows: Show[], replacement: Replacement, added: Map<string, PDFRef>, before: Show | undefined, after: Show | undefined, source: string): Edit[] {
    const [first] = shows, font = first.font!, face = replacement.faces.get(styleKey(font))!;
    const em = Math.abs(first.size) * first.unit;
    const glyphs: Placed[] = shows.flatMap(show => show.glyphs.map(({ glyph, hex, at }) => {
      const start = (show.along - first.along + at * Math.sign(show.size) * show.unit) / em;
      return { show, glyph, hex, at: start, end: start + glyph.width };
    }));
    const blank = (g: Placed) => g.glyph.text === " ";
    const pairs = glyphs.flatMap((g, i) => i && !blank(g) && !blank(glyphs[i - 1]) ? [g.at - glyphs[i - 1].end] : []).sort((a, b) => a - b);
    const middle = pairs.length > 2 ? pairs[pairs.length >> 1] : 0;
    // Letters that were set apart on purpose stay that way
    const tracking = Math.abs(middle) > 0.02 && middle < 0.9 ? middle : 0;

    const words: Word[] = [];
    glyphs.forEach((g, i) => {
      if (blank(g)) return;
      const last = words[words.length - 1], gap = last ? g.at - last.end : 0;
      if (last && last.to === i - 1 && gap < Math.max(0, tracking) + 0.16 && gap > -0.4) { last.to = i; last.end = g.end; return; }
      words.push({ from: i, to: i, letters: null, start: g.at, end: g.end });
    });
    if (!words.length) return [];

    /** How far away the nearest letter of a formula is, in ems. */
    const near = (other: Show | undefined, distance: (o: Show) => number) =>
      other?.font?.use === "formulas" && Math.abs(other.across - first.across) < em ? Math.abs(distance(other)) / em : Infinity;
    const formulaBefore = near(before, o => first.along + words[0].start * em - (o.along + Math.abs(o.length) * o.unit));
    const formulaAfter = near(after, o => o.along - (first.along + words[words.length - 1].end * em));
    for (const [w, word] of words.entries()) {
      const part = glyphs.slice(word.from, word.to + 1);
      const text = part.map(g => g.glyph.text ?? "\u0000").join("");
      const count = part.length;
      // Numbers and signs next to letters of a formula belong to it, and so does what touches it, such as "max("
      const gap = Math.min(w === 0 ? formulaBefore : Infinity, w === words.length - 1 ? formulaAfter : Infinity);
      const all = words.length <= 3 ? Math.min(formulaBefore, formulaAfter) : gap;
      if ((gap < 0.1 && !/^[-\u2010]/.test(text)) || (all < 0.7 && !/\p{L}{2}/u.test(text))) { this.count.formulas += count; continue; }
      const letters = isSimple(text) && !text.includes("\u0000") ? part.map(g => Array.from(g.glyph.text!, c => face.letters.get(c))) : null;
      if (letters?.every(l => l.every(Boolean))) word.letters = letters as Letter[][];
      else this.count.kept += count;
    }
    if (!words.some(w => w.letters)) return [];

    /* Lay out each stretch between wide gaps on its own, so columns and tabs stay put */
    const places: { x: number; size: number; letter: number }[] = [];
    for (let from = 0; from < words.length;) {
      let to = from + 1;
      while (to < words.length && words[to].start - words[to - 1].end < 1 + Math.max(0, tracking)) to++;
      const part = words.slice(from, to), gaps = part.slice(1).map((w, i) => w.start - part[i].end);
      const { scale } = face;
      const widths = part.map(w => ({ width: w.letters ? this.width(w, glyphs) * scale : w.end - w.start, pairs: w.letters ? w.letters.flat().length - 1 : 0, fixed: !w.letters }));
      const last = to === words.length, carriesOn = last && after && Math.abs(after.across - first.across) < em * 0.3
        && after.along - (first.along + part[part.length - 1].end * em) < em && after.along > first.along;
      let fit: Fit | null = { size: 1, letter: tracking, spaces: gaps };
      const length = part[part.length - 1].end - part[0].start;
      if (this.keepLengths || !last || carriesOn) fit = fitLine(length, widths, gaps, tracking);
      else {
        const free = widths.reduce((n, w) => n + w.width + w.pairs * tracking, 0) + gaps.reduce((a, b) => a + b, 0);
        const room = this.room(first, part[0].start * em) / em - 0.2;
        if (free > Math.max(length, room)) fit = fitLine(Math.max(length, room), widths, gaps, tracking);
      }
      if (!fit || scale * fit.size < SMALLEST) { // far too wide: this stretch keeps its look
        for (const w of part) if (w.letters) { w.letters = null; this.count.kept += w.to - w.from + 1; }
        fit = { size: 1, letter: 0, spaces: gaps };
      }
      let x = part[0].start;
      part.forEach((w, i) => {
        const size = w.letters ? scale * fit.size : 1;
        places.push({ x, size, letter: fit.letter });
        x += (w.letters ? widths[i].width * fit.size + widths[i].pairs * fit.letter : w.end - w.start) + (fit.spaces[i] ?? 0);
      });
      from = to;
    }

    /* Write every instruction again, each with its own letters */
    const { doc: { context } } = this;
    return shows.map(show => {
      const size = Math.abs(show.size), shift = (show.along - first.along) / em;
      let head = show.operator === "'" ? "T* " : show.sets ? `${num(show.sets[0])} Tw ${num(show.sets[1])} Tc T* ` : "";
      if (show.charSpace) head += "0 Tc ";
      if (show.wordSpace) head += "0 Tw ";
      let swap: PDFRef | undefined;
      const keeps: string[] = [];
      let pen = shift, body = "", opens = "", open = "", scale = 1, items = "";
      const close = () => { if (items) body += `[${items}] TJ `; items = ""; };
      const put = (name: string, factor: number, x: number, hex: string, width: number) => {
        const next = `/${name} ${num(show.size * factor)} Tf `;
        if (next !== open) { close(); if (opens) body += next; else opens = next; open = next; scale = factor; }
        const gap = Math.round((pen - x) / scale * 10000) / 10;
        if (Math.abs(gap) >= 0.3) { items += num(gap); pen -= gap / 1000 * scale; }
        items += `<${hex}>`;
        pen += width;
      };
      const letter = (l: Letter, char: string, factor: number, x: number) => {
        let embedded = this.embedded.get(l.key);
        if (!embedded) this.embedded.set(l.key, embedded = new EmbeddedFont(context, l.font, l.key.split("|")[0]));
        let name = this.names.get(embedded.ref);
        if (!name) this.names.set(embedded.ref, name = `Rf${Math.abs(hash(l.key)).toString(36)}`);
        added.set(name, embedded.ref);
        swap ??= embedded.ref;
        put(name, factor, x, embedded.encode(char, l.glyph), l.font.width(l.glyph) / 1000 * factor);
      };
      words.forEach((word, w) => {
        const { x: start, size: factor, letter: spacing } = places[w];
        let x = start, last: Letter | undefined, lastChar = "";
        for (let i = word.from; i <= word.to; i++) {
          const g = glyphs[i];
          if (!word.letters) {
            if (g.show === show) { put(show.fontName, 1, start + g.at - word.start, g.hex, g.glyph.width); keeps.push(show.fontName); }
            continue;
          }
          const text = Array.from(g.glyph.text!);
          word.letters[i - word.from].forEach((l, k) => {
            if (last) x += kern(last, l, [lastChar, text[k]]) * factor + spacing;
            if (g.show === show) letter(l, text[k], factor, x);
            x += l.font.width(l.glyph) / 1000 * factor;
            last = l;
            lastChar = text[k];
          });
          if (g.show === show) this.count.changed++;
        }
        // Spaces that were in the text stay in it
        const space = face.letters.get(" "), at = word.letters ? x : start + word.end - word.start;
        const gap = glyphs[word.to + 1];
        if (gap?.show === show && blank(gap) && space && word.letters) letter(space, " ", factor, at);
      });
      const own = `/${show.fontName} ${num(show.size)} Tf `, length = Math.abs(show.length) / size;
      const back = Math.round((pen - shift - length) / scale * 10000) / 10;
      // Where it ends only matters to what follows without being placed
      if (Math.abs(back) >= 0.1 && !/^\s*(?:[-+.\d]+\s+)*(?:T\*|(?:T[dDm]|ET)\b)/.test(source.slice(show.end, show.end + 200))) {
        items += num(back);
        if (!open) opens = open = own;
      }
      close();
      const tail = (show.charSpace ? `${num(show.charSpace)} Tc ` : "") + (show.wordSpace ? `${num(show.wordSpace)} Tw ` : "");
      return { start: show.start, end: show.end, head, open: opens, body, tail, last: open, restore: own, keeps, swap };
    });
  }

  /** How far a line can run from a point `from` along it before it leaves the page or is cut off. Unknown inside forms. */
  private room({ dir: [dx, dy], along, across, clip }: Show, from: number) {
    const box = this.box && overlap(this.box, clip);
    if (!box) return 0;
    const at = along + from, px = at * dx - across * dy, py = at * dy + across * dx;
    const to = (p: number, d: number, low: number, high: number) => Math.abs(d) < 1e-6 ? Infinity : ((d > 0 ? high : low) - p) / d;
    return Math.max(0, Math.min(to(px, dx, box[0], box[2]), to(py, dy, box[1], box[3])));
  }

  private width(word: Word, glyphs: Placed[]) {
    let width = 0, last: Letter | undefined, lastChar = "";
    word.letters!.forEach((letters, i) => {
      const text = Array.from(glyphs[word.from + i].glyph.text!);
      letters.forEach((l, k) => {
        if (last) width += kern(last, l, [lastChar, text[k]]);
        width += l.font.width(l.glyph) / 1000;
        last = l;
        lastChar = text[k];
      });
    });
    return width;
  }
}

const num = (n: number) => String(+n.toFixed(4));
const hash = (text: string) => { let h = 0; for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) | 0; return h; };

/* ── Whole documents ── */

/** Page index → family key → its new font. */
export type FontPlan = Map<number, Map<string, FontChoice>>;

export interface FontJob {
  name: string;
  plan: FontPlan;
  survey: Survey;
  keepLengths: boolean;
  /** Finished replacements, kept between previews and the real thing. */
  ready: Map<string, Promise<Replacement>>;
  onProgress?: (message: string) => void;
  signal?: AbortSignal;
}

export const readyId = (job: FontJob, key: string, font: FontChoice) => `${key} ${font.id} ${font.files?.length ?? ""} ${job.keepLengths}`;

async function prepared(job: FontJob, choices: Map<string, FontChoice>) {
  const out = new Map<string, Replacement>();
  for (const [key, font] of choices) {
    const family = job.survey.families.find(f => f.key === key);
    if (!family || family.skip) continue;
    const id = readyId(job, key, font);
    let ready = job.ready.get(id);
    if (!ready) {
      job.ready.set(id, ready = prepareReplacement(family, font, job.keepLengths));
      ready.catch(() => job.ready.delete(id));
    }
    out.set(key, await ready);
    job.signal?.throwIfAborted();
  }
  return out;
}

const SAVE = { updateFieldAppearances: false, addDefaultPage: false, objectsPerTick: 200 };

/** One page with its new fonts, as a PDF of its own. `doc` is not changed. */
export async function previewPage(doc: PDFDocument, index: number, job: FontJob): Promise<{ bytes: Uint8Array; count: RewriteCount }> {
  const plan = await prepared(job, job.plan.get(index) ?? new Map());
  const single = await loadSource(await buildPdf([{ name: job.name, doc }], [{ source: 0, index, rotate: 0 }]), job.name);
  const rewriter = new FontRewriter(single, job.keepLengths);
  rewriter.page(single.getPage(0), plan);
  rewriter.finish();
  return { bytes: await single.save(SAVE), count: rewriter.count };
}

/** The same text, however it is split and spaced. */
const comparable = (items: any[]) => items.map(i => i.str ?? "").join("").normalize("NFKC")
  .replace(/[\s\u00ad]+/g, "").replace(/[\u2010\u2011]/g, "-");

/**
 * The document with its new fonts. Every changed page is read back and compared with
 * the original; pages whose text wouldn't be the same keep their fonts and are reported.
 */
export async function replaceFonts(bytes: Uint8Array, original: PDFDocumentProxy, job: FontJob): Promise<{ bytes: Uint8Array; kept: number[]; count: RewriteCount }> {
  const kept: number[] = [];
  const pace = new Pace(job.signal);
  for (let round = 0; ; round++) {
    job.onProgress?.("Getting the fonts…");
    const plans = new Map<string, Map<string, Replacement>>();
    const doc = await loadSource(bytes, job.name);
    job.signal?.throwIfAborted();
    const rewriter = new FontRewriter(doc, job.keepLengths);
    const pages = doc.getPages(), changed: number[] = [];
    for (const [index, choices] of job.plan) {
      if (!choices.size || kept.includes(index) || !pages[index]) continue;
      const id = [...choices].map(([key, font]) => `${key}>${font.id}`).join("\n");
      let plan = plans.get(id);
      if (!plan) plans.set(id, plan = await prepared(job, choices));
      job.onProgress?.(`Changing fonts on page ${index + 1} of ${pages.length}…`);
      if (rewriter.page(pages[index], plan)) changed.push(index);
      await pace.step();
    }
    rewriter.finish();
    await doc.flush();
    dropUnused(doc);
    job.onProgress?.("Writing the new fonts…");
    const out = await doc.save(SAVE);
    job.signal?.throwIfAborted();

    const check = await openPdf(out), wrong: number[] = [];
    try {
      for (const index of changed) {
        job.onProgress?.(`Checking page ${index + 1} of ${pages.length}…`);
        const [before, after] = await Promise.all([original, check].map(async d => {
          const page = await d.getPage(index + 1);
          return comparable((await page.getTextContent()).items);
        }));
        if (before !== after) wrong.push(index);
        await pace.step();
      }
    } finally {
      await check.loadingTask.destroy();
    }
    if (!wrong.length) return { bytes: out, kept, count: rewriter.count };
    console.warn("[PDF Editor] Text would have changed, so these pages keep their fonts:", wrong.map(i => i + 1));
    kept.push(...wrong);
    if (round > 1) throw new Error("the text couldn't be read back");
  }
}
