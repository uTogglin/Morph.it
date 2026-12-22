// Picks the OCR engine for a language: PP-OCRv6 where it knows the script,
// Tesseract.js for the rest, on small devices and whenever PP-OCRv6 can't run.

import { getOcrWorker, setOcrProgress } from "../ocr-worker.ts";
import { isSmallDevice } from "../utils/small-device.ts";
import { ppOcrHasGpu, readWithPpOcr, type PpOcrError } from "./ppocr.ts";
import type { OcrLine, OcrResult } from "./types.ts";

export type { OcrLine, OcrResult };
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
export async function recognizeText(source: Blob | HTMLCanvasElement, lang: string, engine: OcrEngine, onProgress?: Progress): Promise<OcrResult> {
  if (engine === "ppocr" && !ppOcrBroken) {
    try {
      return await readWithPpOcr(source, onProgress);
    } catch (err) {
      console.warn("[OCR] PP-OCRv6 failed, using Tesseract:", err);
      if ((err as PpOcrError).stage === "inference") ppOcrBroken = true;
    }
  }
  return readWithTesseract(source, lang, onProgress);
}

async function readWithTesseract(source: Blob | HTMLCanvasElement, lang: string, onProgress?: Progress): Promise<OcrResult> {
  const worker = await getOcrWorker(lang, onProgress);
  setOcrProgress((pct, msg) => onProgress?.(Math.round(20 + pct * 0.8), msg));
  try {
    // Tesseract.js only returns layout when asked, nested by block and paragraph.
    const { data } = await worker.recognize(source, {}, { text: true, blocks: true });
    const lines: OcrLine[] = (data.blocks ?? []).flatMap((b: any) => b.paragraphs.flatMap((p: any) => p.lines));
    return { text: data.text.trim(), lines };
  } finally {
    setOcrProgress(null);
  }
}
