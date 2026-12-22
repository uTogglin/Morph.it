import type { PDFDocumentProxy } from "pdfjs-dist";

/** Load pdf.js with its worker configured. */
export async function loadPdfjs() {
  // The legacy build carries polyfills; the modern one needs a months-old browser.
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  pdfjs.GlobalWorkerOptions.workerSrc =
    new URL("pdfjs-dist/legacy/build/pdf.worker.min.mjs", import.meta.url).toString();
  return pdfjs;
}

/**
 * Open a PDF. pdf.js detaches the buffer it is given, so it always gets a copy.
 * `fontDetails` keeps the names and files of its fonts.
 */
export async function openPdf(bytes: Uint8Array, fontDetails = false): Promise<PDFDocumentProxy> {
  const pdfjs = await loadPdfjs();
  const assets = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${pdfjs.version}`;
  return await pdfjs.getDocument({
    data: bytes.slice(),
    useSystemFonts: true,
    fontExtraProperties: fontDetails,
    // JPEG 2000, JBIG2 and ICC decoding moved to separate WASM files in v5;
    // without these URLs such images silently render blank.
    wasmUrl: `${assets}/wasm/`,
    iccUrl: `${assets}/iccs/`,
    cMapUrl: `${assets}/cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${assets}/standard_fonts/`,
  }).promise;
}
