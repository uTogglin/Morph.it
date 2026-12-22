/** A picture or a PDF: what the page shows of it and what the reader gets. */
import type { PDFDocumentProxy } from "pdfjs-dist";
import { openPdf } from "../../utils/pdfjs.ts";

export interface Source {
  file: File;
  /** null for a picture */
  pdf: PDFDocumentProxy | null;
  pages: number;
  /** The page as a canvas about `width` wide. null if this browser can't show it. */
  draw(page: number, width: number): Promise<HTMLCanvasElement | null>;
  /** What the engines read. `width` and `height` belong to the places they give back. */
  toRead(page: number): Promise<{ image: Blob | HTMLCanvasElement; width: number; height: number }>;
  close(): void;
}

/** Longest side and area that every browser can draw */
const MAX_SIDE = 16000, MAX_AREA = 40e6;

const canvasOf = (width: number, height: number) => {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  return canvas;
};
const fit = (width: number, height: number, scale: number) =>
  Math.min(scale, MAX_SIDE / width, MAX_SIDE / height, Math.sqrt(MAX_AREA / (width * height)));

export const isPdf = (file: File) => file.type === "application/pdf" || /\.pdf$/i.test(file.name);

export const openSource = (file: File): Promise<Source> => isPdf(file) ? openDocument(file) : openPicture(file);

async function openPicture(file: File): Promise<Source> {
  // One smaller copy is kept: the whole of a very large picture would stay in memory
  let shown: HTMLCanvasElement | null = null, width = 0, height = 0;
  const bitmap = await createImageBitmap(file).catch(() => null);
  if (bitmap) {
    ({ width, height } = bitmap);
    const scale = fit(width, height, Math.min(1, 1300 / width));
    shown = canvasOf(width * scale, height * scale);
    const ctx = shown.getContext("2d")!;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bitmap, 0, 0, shown.width, shown.height);
    bitmap.close();
  }
  return { file, pdf: null, pages: 1, draw: async () => shown, toRead: async () => ({ image: file, width, height }), close() {} };
}

async function openDocument(file: File): Promise<Source> {
  const pdf = await openPdf(new Uint8Array(await file.arrayBuffer()));
  const render = async (number: number, scaleFor: (width: number) => number) => {
    const page = await pdf.getPage(number + 1), { width, height } = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: fit(width, height, scaleFor(width)) });
    const canvas = document.createElement("canvas");
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    await page.render({ canvas, canvasContext: canvas.getContext("2d")!, viewport }).promise;
    return canvas;
  };
  return {
    file, pdf, pages: pdf.numPages,
    draw: (page, width) => render(page, w => width / w),
    async toRead(page) {
      const image = await render(page, () => 2); // twice the size, for the small print
      return { image, width: image.width, height: image.height };
    },
    close: () => void pdf.loadingTask.destroy(),
  };
}
