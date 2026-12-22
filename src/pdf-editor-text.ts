/**
 * The text that is already on the pages of the PDF editor: finding the piece under a click,
 * reading its look, making it editable, and recognising the text of scanned pages.
 */
import type { PDFDocumentProxy } from "pdfjs-dist";
import {
  apply, BASELINE, cssWeight, invert, SCENE, sceneMatrix, type PdfFontUse, type TextEdit, type TextNow,
} from "./pdf-editor-marks.ts";
import { PdfFaces, standIn, type PdfFace } from "./pdf-editor-fonts.ts";
import type { Sheet } from "./pdf-editor-doc.ts";
import type { Page, Source } from "./pdf-editor-pages.ts";
import { settings } from "./settings/store.ts";

/** `own` is a font of the PDF, used as long as it has all letters; the rest describes what stands in for it. */
export interface TextFont { family: string; weight: number; italic: boolean; own?: PdfFontUse; }

export const useFace = (face: PdfFace): TextFont => {
  const look = { family: standIn(face), weight: face.style.weight, italic: face.style.italic };
  return face.css ? { ...look, own: { css: face.css, ...look } } : look;
};

/** A piece of the page's own text, placed in the scene. */
export interface PageText {
  item: any;
  /** Start of the baseline, and unit vectors along it and up from it */
  x: number; y: number;
  along: [number, number]; up: [number, number];
  angle: number;
  width: number;
  /** Font size in points */
  size: number;
  font: () => TextFont;
}

function* pageTexts(textContent: any): Generator<PageText> {
  const vt = textContent?._vpTransform;
  if (!vt) return;
  for (const item of textContent.items) {
    if (!item.str?.trim() || !item.transform) continue;
    const t = item.transform;
    const ax = vt[0] * t[0] + vt[2] * t[1], ay = vt[1] * t[0] + vt[3] * t[1];
    const length = Math.hypot(ax, ay), size = Math.hypot(t[2], t[3]) || Math.hypot(t[0], t[1]);
    if (!length || !size) continue;
    const along: [number, number] = [ax / length, ay / length];
    const [x, y] = apply(vt, t[4], t[5]);
    yield {
      item, x: x * SCENE, y: y * SCENE, along, up: [along[1], -along[0]],
      angle: Math.atan2(along[1], along[0]) * 180 / Math.PI,
      width: (item.width ?? 0) * SCENE, size, font: () => itemFont(item, textContent),
    };
  }
}

function itemFont(item: any, textContent: any): TextFont {
  // Recognised text: the font that fitted its picture best
  if (item._ocrBold !== undefined) return { family: item._ocrFontFamily || "Arial", weight: item._ocrBold ? 700 : 400, italic: !!item._ocrItalic };
  const face: PdfFace | undefined = textContent._faces?.get(item.fontName);
  if (!face) return { family: "Arial", weight: 400, italic: false };
  const font = useFace(face);
  return PdfFaces.has(face, item.str) ? font : { ...font, own: undefined };
}

const toHex = (...rgb: number[]) => "#" + rgb.map(c => Math.round(c).toString(16).padStart(2, "0")).join("");
const brightness = (d: ArrayLike<number>, i: number) => d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114;

/** A drawn part of a page: `scale` pixels per scene unit, starting at `x`, `y`. */
interface Piece { image: ImageData; scale: number; x: number; y: number; }

/** The darkest pixel in a grid over the start of the text, most likely the text itself. */
function textColour({ x, y, along, up, size }: PageText, piece: Piece): string {
  const { image, scale } = piece, high = size * SCENE;
  let darkest = 200; // anything lighter is probably background
  let colour = "#000000";
  for (let dy = 0.1; dy <= 0.6; dy += 0.04) for (let dx = 0.05; dx <= 1.2; dx += 0.03) {
    const sx = Math.round((x - piece.x + (along[0] * dx + up[0] * dy) * high) * scale);
    const sy = Math.round((y - piece.y + (along[1] * dx + up[1] * dy) * high) * scale);
    if (sx < 0 || sy < 0 || sx >= image.width || sy >= image.height) continue;
    const at = (sy * image.width + sx) * 4, light = brightness(image.data, at);
    if (light < darkest) { darkest = light; colour = toHex(image.data[at], image.data[at + 1], image.data[at + 2]); }
  }
  return colour;
}

/** Average colour just outside a box in the scene. */
function paperColour(x: number, y: number, w: number, h: number, piece: Piece): string {
  const { image, scale } = piece, total = [0, 0, 0];
  let count = 0;
  for (const sx of [x - 3, x + w / 2, x + w + 3]) for (const sy of [y - 3, y + h / 2, y + h + 3]) {
    if (sx === x + w / 2 && sy === y + h / 2) continue; // the text itself
    const px = Math.round((sx - piece.x) * scale), py = Math.round((sy - piece.y) * scale);
    if (px < 0 || py < 0 || px >= image.width || py >= image.height) continue;
    const at = (py * image.width + px) * 4;
    for (let c = 0; c < 3; c++) total[c] += image.data[at + c];
    count++;
  }
  return count ? toHex(...total.map(c => c / count)) : "#ffffff";
}

const editFor = ({ item }: PageText, objects: any[]) => objects.find(o => o._pdeEdit
  && Math.abs(o._pdeEdit.x - item.transform[4]) < 1 && Math.abs(o._pdeEdit.y - item.transform[5]) < 1);

export interface TextHost {
  fabric: () => any;
  faces: PdfFaces;
  sources: () => Source[];
  /** Page id → its page as it is now */
  page: (id: number) => Page | undefined;
  openSource: (source: number) => Promise<PDFDocumentProxy>;
}

export function initPageText(host: TextHost) {
  /** By page id */
  const known = new Map<number, any>();
  /** Pages (and rotations) that text recognition has already looked at */
  const recognised = new Set<string>();
  let edits = 0;

  /** Text of the page as it is now: turned or with another font it has to be read again. */
  function textOf(page: Page) {
    const text = known.get(page.id);
    if (text && (text._rotate !== page.rotate || text._source !== page.source)) { known.delete(page.id); return undefined; }
    return text;
  }

  /** The page's own text, if it has any. */
  async function read(view: any, page: Page, keep = true) {
    let text = keep && textOf(page);
    if (text) return text;
    try { text = await view.getTextContent(); } catch { return undefined; /* not needed for showing it */ }
    if (!text.items?.some((it: any) => it.str?.trim())) return undefined;
    text._faces = await host.faces.of(view, text);
    text._vpTransform = view.getViewport({ scale: 1, rotation: (view.rotate + page.rotate) % 360 }).transform;
    text._rotate = page.rotate;
    text._source = page.source;
    if (keep) known.set(page.id, text);
    return text;
  }

  /** Draw a part of a page sharply enough to read its colours. */
  async function drawPiece(view: any, page: Page, x: number, y: number, w: number, h: number): Promise<Piece> {
    const scale = Math.min(3, 3000 / Math.max(w, h));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.ceil(w * scale));
    canvas.height = Math.max(1, Math.ceil(h * scale));
    const viewport = view.getViewport({ scale: scale * SCENE, rotation: (view.rotate + page.rotate) % 360, offsetX: -x * scale, offsetY: -y * scale });
    const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
    await view.render({ canvas, canvasContext: ctx, viewport }).promise;
    const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
    canvas.width = canvas.height = 0;
    return { image, scale, x, y };
  }

  function pieceAround(view: any, page: Page, text: PageText) {
    const high = text.size * SCENE, corners = [[0, -0.6], [0, 1.4], [1, -0.6], [1, 1.4]].map(([a, u]) => [
      text.x + text.along[0] * text.width * a + text.up[0] * high * u, text.y + text.along[1] * text.width * a + text.up[1] * high * u]);
    const xs = corners.map(c => c[0]), ys = corners.map(c => c[1]), x = Math.min(...xs) - 8, y = Math.min(...ys) - 8;
    return drawPiece(view, page, x, y, Math.max(...xs) + 8 - x, Math.max(...ys) + 8 - y);
  }

  function at(page: Page, px: number, py: number): PageText | null {
    for (const text of pageTexts(textOf(page))) {
      const dx = px - text.x, dy = py - text.y, high = text.size * SCENE;
      const across = dx * text.along[0] + dy * text.along[1], above = dx * text.up[0] + dy * text.up[1];
      if (across >= -2 && across <= text.width + 2 && above >= -high * 0.3 - 2 && above <= high + 2) return text;
    }
    return null;
  }

  /** The look of the text closest to a point. */
  async function nearest(sheet: Sheet, page: Page, x: number, y: number) {
    let best: PageText | null = null, distance = 500;
    for (const text of pageTexts(textOf(page))) {
      const d = Math.hypot(text.x - x, text.y - y);
      if (d < distance) { distance = d; best = text; }
    }
    if (!best || !sheet.view) return null;
    return { font: best.font(), fontSize: Math.max(8, best.size * SCENE), color: textColour(best, await pieceAround(sheet.view, page, best)) };
  }

  /** A cover in the background colour, and an editable copy of the text to go on top. */
  async function edit(sheet: Sheet, page: Page, text: PageText): Promise<[any, any]> {
    const { item, x, y, along, up, angle, size } = text, font = text.font(), { own } = font;
    const { IText, Rect } = host.fabric();
    const piece = await pieceAround(sheet.view, page, text);
    const glyphH = size * SCENE;
    const ocr = item._ocrLineTop !== undefined;
    let left = x - along[0] + up[0] * glyphH, top = y - along[1] + up[1] * glyphH;
    const width = Math.max(text.width, 20) + 2;
    let height = glyphH * 1.3;
    if (ocr) {
      // Use the line's ink to fully hide the original; it was measured in canvas pixels
      const scale = textOf(page)._zoom;
      top = item._ocrLineTop / scale - 1;
      height = (item._ocrLineBot - item._ocrLineTop) / scale + 1;
    }
    const far = [left + along[0] * width - up[0] * height, top + along[1] * width - up[1] * height];
    const background = item._ocrBgColor
      || paperColour(Math.min(left, far[0]), Math.min(top, far[1]), Math.abs(far[0] - left), Math.abs(far[1] - top), piece);
    const color = textColour(text, piece);

    const id = `textedit-${Date.now().toString(36)}-${++edits}`;
    const cover = new Rect({
      left, top, width, height, angle, fill: background, strokeWidth: 0, selectable: false, evented: false,
      originX: "left", originY: "top",
    });
    if (!ocr) {
      left = x + up[0] * glyphH * BASELINE;
      top = y + up[1] * glyphH * BASELINE;
    }
    const look = own ? { family: own.css, weight: 400, bold: false, italic: false }
      : { family: font.family, weight: font.weight, bold: font.weight >= 600, italic: font.italic };
    const copy = new IText(item.str, {
      left, top, angle, fontSize: glyphH, fill: color, fontFamily: look.family,
      fontWeight: cssWeight(look.weight), fontStyle: look.italic ? "italic" : "normal", editable: true,
      originX: "left", originY: "top",
    });
    // Justified lines keep their length: a little space between the letters evens it out
    const pairs = item.str.length - 1, spacing = own && pairs > 5 ? Math.round((text.width - copy.width) / pairs / glyphH * 1000) : 0;
    if (Math.abs(spacing) <= 30 && spacing) { copy.set("charSpacing", spacing); Object.assign(look, { spacing }); }
    const t = item.transform, length = Math.hypot(t[0], t[1]);
    const made: TextEdit = {
      str: item.str, x: t[4], y: t[5], direction: [t[0] / length, t[1] / length], width: item.width ?? 0, ocr,
      look: { ...look, size, color, at: apply(invert(sceneMatrix(sheet.view, page.rotate)), left, top) },
    };
    Object.assign(cover, { _pdeTextEditId: id, _pdeCoverRect: true, _pdeEdit: made });
    copy._pdeTextEditId = id;
    if (own) copy._pdeFont = own;
    return [cover, copy];
  }

  /** The text that is now where an edit was made, once the fonts under it have changed. */
  function under(edit: TextEdit, shown: string, text: any, needed: TextFont[]): TextNow | null {
    let best: any = null, distance = edit.look.size * 0.6;
    for (const item of text?.items ?? []) {
      const d = item.str?.trim() ? Math.hypot(item.transform[4] - edit.x, item.transform[5] - edit.y) : Infinity;
      if (d < distance) { distance = d; best = item; }
    }
    if (!best) return null;
    const [a, b, c, d, x, y] = best.transform, { own, ...font } = itemFont(best, text);
    const css = own && PdfFaces.has(host.faces.byCss.get(own.css), shown) ? own.css : "";
    if (!css) needed.push(font);
    return { ...font, x, y, width: best.str === edit.str ? best.width : edit.width, size: Math.hypot(c, d) || Math.hypot(a, b), css };
  }

  /** Whether a page is a picture whose text hasn't been looked for. */
  const needsReading = (page: Page) => !textOf(page) && !recognised.has(`${page.id}|${page.rotate}`) && !host.sources()[page.source].blank;

  /** Find the text of a scanned page, so it can be edited. */
  async function recognise(view: any, page: Page, onProgress: (percent: number, message: string) => void): Promise<number> {
    recognised.add(`${page.id}|${page.rotate}`);
    onProgress(0, "Loading text recognition");
    // Small print needs more pixels than the screen shows
    const rotation = (view.rotate + page.rotate) % 360, base = view.getViewport({ scale: SCENE, rotation });
    const zoom = Math.min(1.5, Math.sqrt(12e6 / (base.width * base.height)));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(base.width * zoom);
    canvas.height = Math.round(base.height * zoom);
    try {
      await view.render({ canvas, canvasContext: canvas.getContext("2d", { willReadFrequently: true })!, viewport: view.getViewport({ scale: SCENE * zoom, rotation }) }).promise;
      const { chooseEngine, recognizeText } = await import("./ocr/index.ts");
      const language = settings.ocrLanguage, total = host.sources()[page.source].pages.length;
      const { lines } = await recognizeText(canvas, language, await chooseEngine(language, total), (pct, message) => onProgress(Math.round(pct / 2), message));
      const items = await describeLines(canvas, lines, zoom, onProgress);
      if (host.page(page.id)?.rotate !== page.rotate || host.page(page.id)?.source !== page.source) return 0;
      if (items.length) known.set(page.id, {
        items, styles: {}, _vpTransform: [1, 0, 0, 1, 0, 0], _zoom: zoom, _rotate: page.rotate, _source: page.source,
      });
      return items.length;
    } catch (err) {
      recognised.delete(`${page.id}|${page.rotate}`);
      throw err;
    } finally {
      canvas.width = canvas.height = 0;
    }
  }

  return {
    read, at, nearest, edit, under, needsReading, recognise,
    hasEdit: (text: PageText, objects: any[]) => !!editFor(text, objects),
    /** Fonts of a page's text */
    facesOf: (page: Page | undefined): PdfFace[] => [...(page && (textOf(page)?._faces as Map<string, PdfFace> | undefined))?.values() ?? []],
    /** Boxes of recognised lines, in the scene */
    lines: (page: Page) => textOf(page)?._zoom ? [...pageTexts(textOf(page))].map(({ item, x, width }) => {
      const scale = textOf(page)._zoom;
      return { text: item.str as string, x, y: item._ocrLineTop / scale, width, height: (item._ocrLineBot - item._ocrLineTop) / scale };
    }) : [],
    clear() { known.clear(); recognised.clear(); },
  };
}

// ── Looks of recognised text ──
interface Box { x0: number; y0: number; x1: number; y1: number }

const CANDIDATES = [
  "Arial", "Helvetica", "Verdana", "Tahoma", "Trebuchet MS", "Segoe UI", "Calibri", "Lucida Sans Unicode",
  "Times New Roman", "Georgia", "Palatino Linotype", "Garamond", "Book Antiqua", "Cambria",
  "Courier New", "Consolas", "Lucida Console",
];

/** Turn recognised lines into pieces of text like those of pdf.js. */
async function describeLines(canvas: HTMLCanvasElement, lines: any[], zoom: number, onProgress: (percent: number, message: string) => void) {
  const image = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height);
  const scale = zoom * SCENE, items: any[] = [];
  for (const [i, line] of lines.entries()) {
    if (i % 5 === 0) {
      onProgress(50 + Math.round(i / lines.length * 50), "Finding the fonts");
      await new Promise(resolve => setTimeout(resolve));
    }
    const text = line.text?.trim(), { x0, y0, x1, y1 } = line.bbox;
    if (!text || y1 - y0 < 4 || x1 - x0 < 4) continue;
    const words: any[] = line.words || [];
    const bold = words.filter(w => w.is_bold).length > words.length / 2, italic = words.filter(w => w.is_italic).length > words.length / 2;
    const ink = inkBounds(image, line.bbox), high = ink.y1 - ink.y0, wide = ink.x1 - ink.x0;
    const { font, size } = matchLine(image, text, ink, bold, italic);
    items.push({
      str: text,
      // The baseline is about a fifth above the lowest ink
      transform: [size / scale, 0, 0, size / scale, ink.x0 / scale, (ink.y1 - high * 0.2) / scale],
      width: wide / scale, fontName: "",
      _ocrBold: bold, _ocrItalic: italic, _ocrFontFamily: font, _ocrLineTop: ink.y0, _ocrLineBot: ink.y1, _ocrBgColor: linePaper(image, line.bbox),
    });
  }
  return items;
}

const probes = [0, 1].map(() => null as CanvasRenderingContext2D | null);
const probe = (i: number) => (probes[i] ??= document.createElement("canvas").getContext("2d", { willReadFrequently: true })!);

/** The font size at which a text is `width` pixels wide */
function sizeFor(ctx: CanvasRenderingContext2D, text: string, width: number, style: string, font: string): number {
  let lo = 4, hi = width;
  for (let i = 0; i < 16; i++) {
    const mid = (lo + hi) / 2;
    ctx.font = `${style} ${mid}px "${font}"`;
    if (ctx.measureText(text).width < width) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}

/** The font whose picture of the line, drawn as wide as the original, differs least from it. */
function matchLine(image: ImageData, text: string, { x0, y0, x1, y1 }: Box, bold: boolean, italic: boolean): { font: string; size: number } {
  const w = Math.round(x1 - x0), h = Math.round(y1 - y0), best = { font: "Arial", size: h * 0.92 };
  if (w < 10 || h < 8 || text.length < 2) return best;
  const source = new Float32Array(w * h);
  let low = 255, high = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const v = brightness(image.data, ((Math.round(y0) + y) * image.width + Math.round(x0) + x) * 4);
    source[y * w + x] = v;
    if (v < low) low = v;
    if (v > high) high = v;
  }
  const ctx = probe(0), style = `${italic ? "italic" : "normal"} ${bold ? "bold" : "normal"}`;
  ctx.canvas.width = w;
  ctx.canvas.height = h;
  let least = Infinity;
  for (const font of CANDIDATES) {
    const size = sizeFor(probe(1), text, w, style, font);
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, w, h);
    ctx.font = `${style} ${size}px "${font}"`;
    ctx.fillStyle = "#000";
    ctx.textBaseline = "top";
    ctx.fillText(text, 0, 0);
    const { data } = ctx.getImageData(0, 0, w, h);
    let differs = 0;
    for (let i = 0; i < w * h; i++) differs += ((source[i] - low) / (high - low || 1) - brightness(data, i * 4) / 255) ** 2;
    if (differs < least) { least = differs; Object.assign(best, { font, size }); }
  }
  return best;
}

/** The part of a line's box that has dark pixels */
function inkBounds(image: ImageData, box: Box): Box {
  const x = Math.max(0, Math.round(box.x0)), y = Math.max(0, Math.round(box.y0));
  const right = Math.min(Math.round(box.x1), image.width), bottom = Math.min(Math.round(box.y1), image.height);
  const ink = { x0: right, y0: bottom, x1: -1, y1: -1 };
  for (let py = y; py < bottom; py++) for (let px = x; px < right; px++) {
    if (brightness(image.data, (py * image.width + px) * 4) >= 128) continue;
    ink.x0 = Math.min(ink.x0, px); ink.x1 = Math.max(ink.x1, px + 1);
    ink.y0 = Math.min(ink.y0, py); ink.y1 = Math.max(ink.y1, py + 1);
  }
  return ink.y1 < 0 ? box : ink;
}

/** The colour of the paper around a line: above and below it, and at the edges of the page. */
function linePaper(image: ImageData, { x0, y0, x1, y1 }: Box): string {
  const samples: number[][] = [];
  const take = (x: number, y: number) => {
    if (x < 0 || y < 0 || x >= image.width || y >= image.height) return;
    const at = (Math.round(y) * image.width + Math.round(x)) * 4;
    if (brightness(image.data, at) > 200) samples.push([image.data[at], image.data[at + 1], image.data[at + 2]]);
  };
  // Far enough away to miss the soft edges of the letters
  for (const y of [y0 - 15, y1 + 15]) for (let i = 0; i < 10; i++) take(x0 + (x1 - x0) * i / 9, y);
  for (const x of [5, 15, image.width - 15, image.width - 5]) take(x, (y0 + y1) / 2);
  if (!samples.length) return "#ffffff";
  // The brighter half has no traces of text
  const sum = (c: number[]) => c[0] + c[1] + c[2];
  const top = samples.sort((a, b) => sum(b) - sum(a)).slice(0, Math.ceil(samples.length / 2));
  return toHex(...[0, 1, 2].map(c => top.reduce((n, s) => n + s[c], 0) / top.length));
}
