// Picks the OCR engine for a language: PP-OCRv6 where it knows the script,
// Tesseract.js for the rest, on small devices and whenever PP-OCRv6 can't run.

import { getOcrWorker, setOcrProgress, stopOcrWorker } from "../ocr-worker.ts";
import { isSmallDevice } from "../utils/small-device.ts";
import { ppOcrHasGpu, readWithPpOcr, type PpOcrError } from "./ppocr.ts";
import type { OcrLine, OcrQuad, OcrResult, OcrWatch } from "./types.ts";

export type { OcrLine, OcrQuad, OcrResult, OcrWatch };
export type OcrEngine = "ppocr" | "tesseract";

/** Its dictionary has no Korean, Cyrillic, Arabic or Devanagari. */
const PP_OCR_LANGS = new Set(["eng", "spa", "fra", "deu", "ita", "por", "pol", "jpn", "chi_sim", "chi_tra"]);
/** Without a GPU it takes seconds per page; longer documents go to Tesseract. */
const MAX_CPU_PAGES = 5;

/** Set when PP-OCRv6 failed on both GPU and CPU, so later pages go straight to Tesseract. */
let ppOcrBroken = false;

type Progress = (pct: number, msg: string) => void;

/** Choose once per document, so all its pages are read the same way. */
export async function chooseEngine(lang: string, pages = 1): Promise<OcrEngine> {
  if (!PP_OCR_LANGS.has(lang) || ppOcrBroken || isSmallDevice()) return "tesseract";
  return pages <= MAX_CPU_PAGES || await ppOcrHasGpu() ? "ppocr" : "tesseract";
}

/** Read the text in an image. Progress runs from 0 to 100, loading included. */
export function recognizeText(source: Blob | HTMLCanvasElement, lang: string, engine: OcrEngine, onProgress?: Progress, watch: OcrWatch = {}): Promise<OcrResult> {
  const { signal } = watch;
  if (!signal) return read(source, lang, engine, onProgress, watch);
  // Answers at once, also while an engine still needs a moment to stop
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    read(source, lang, engine, (pct, msg) => { if (!signal.aborted) onProgress?.(pct, msg); }, watch).then(resolve, reject);
  });
}

async function read(source: Blob | HTMLCanvasElement, lang: string, engine: OcrEngine, onProgress: Progress | undefined, watch: OcrWatch): Promise<OcrResult> {
  if (engine === "ppocr" && !ppOcrBroken) {
    try {
      return await readWithPpOcr(source, onProgress, watch);
    } catch (err) {
      watch.signal?.throwIfAborted();
      console.warn("[OCR] PP-OCRv6 failed, using Tesseract:", err);
      if ((err as PpOcrError).stage === "inference") ppOcrBroken = true;
    }
  }
  return readWithTesseract(source, lang, onProgress, watch.signal);
}

type TessLine = OcrLine & { baseline?: { x0: number; y0: number; x1: number; y1: number } };

/** Tesseract gives upright boxes and the slope of each line. Together they make a box that follows the line. */
function quadOf({ bbox: { x0, y0, x1, y1 }, baseline: b }: TessLine): OcrQuad {
  const drop = b && b.x1 > b.x0 ? (b.y1 - b.y0) / (b.x1 - b.x0) * (x1 - x0) : 0;
  if (Math.abs(drop) > .8 * (y1 - y0)) return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
  const down = Math.max(0, drop), up = Math.max(0, -drop);
  return [[x0, y0 + up], [x1, y0 + down], [x1, y1 - up], [x0, y1 - down]];
}

/** Finds the lines of the text among the lines with a place. They come in the same order. */
function placesOf(text: string, lines: TessLine[]): OcrQuad[][] {
  let next = 0;
  return text.split("\n").map(row => {
    if (!row.trim()) return [];
    const at = lines.findIndex((line, i) => i >= next && i < next + 4 && line.text.trim() === row.trim());
    if (at < 0) return [];
    next = at + 1;
    return [quadOf(lines[at])];
  });
}

/** How many images are being read, for this page and for the PDF editor */
let reading = 0;

async function readWithTesseract(source: Blob | HTMLCanvasElement, lang: string, onProgress?: Progress, signal?: AbortSignal): Promise<OcrResult> {
  const worker = await getOcrWorker(lang, onProgress);
  signal?.throwIfAborted();
  // It can't be asked to stop, so its worker ends, unless somebody else needs it
  const stop = () => { if (reading === 1) void stopOcrWorker(); };
  reading++;
  signal?.addEventListener("abort", stop);
  setOcrProgress((pct, msg) => onProgress?.(Math.round(20 + pct * 0.8), msg));
  try {
    // Tesseract.js only returns layout when asked, nested by block and paragraph.
    const recognized = worker.recognize(source, {}, { text: true, blocks: true });
    // An ended worker never answers
    const { data } = await (signal ? Promise.race([recognized, new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)))]) : recognized);
    const lines: TessLine[] = (data.blocks ?? []).flatMap((b: any) => b.paragraphs.flatMap((p: any) => p.lines));
    const text: string = data.text.trim();
    return { text, lines, places: placesOf(text, lines) };
  } finally {
    reading--;
    signal?.removeEventListener("abort", stop);
    setOcrProgress(null);
  }
}
