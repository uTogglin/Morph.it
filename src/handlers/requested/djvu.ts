import CommonFormats from "src/CommonFormats.ts";
import type { FileData } from "../../FormatHandler.ts";
import { getBaseName } from "../../utils/file-utils.ts";
import { checkSize, defineHandler, encodePNG, format, result, startsWith } from "./util.ts";

/** DjVu books and scans (upstream requests #663, #258, #57). */

const MAX_DPI = 300;

async function open(bytes: Uint8Array) {
  if (!startsWith(bytes, "AT&TFORM")) throw new Error("This is not a DjVu file.");
  if (startsWith(bytes, "DJVM", 12)) {
    // An indirect document only lists its pages, which are separate files
    const at = bytes.findIndex((_, i) => i < 64 && startsWith(bytes, "DIRM", i));
    if (at > 0 && !(bytes[at + 8] & 0x80)) throw new Error("This DjVu file only lists its pages; they are stored in other files. Use the bundled version.");
  }
  const library = await import("djvu-rs");
  await library.default();
  try {
    return library.WasmDocument.from_bytes(bytes);
  } catch (error) {
    throw new Error(`The DjVu file can't be read (${String((error as Error)?.message ?? error).slice(0, 120)}).`);
  }
}

async function toBlob(width: number, height: number, data: Uint8ClampedArray): Promise<Uint8Array> {
  const canvas = new OffscreenCanvas(width, height);
  canvas.getContext("2d", { alpha: false })!.putImageData(new ImageData(data as Uint8ClampedArray<ArrayBuffer>, width, height), 0, 0);
  return new Uint8Array(await (await canvas.convertToBlob({ type: "image/jpeg", quality: 0.88 })).arrayBuffer());
}
/** Scanned text has few colours; PNG keeps it sharp and small. */
function isLineArt(data: Uint8ClampedArray): boolean {
  const colors = new Set<number>(), pixels = new Uint32Array(data.buffer, data.byteOffset, data.length >> 2);
  for (let i = 0; i < pixels.length; i += 7) if (colors.add(pixels[i]).size > 300) return false;
  return true;
}

export default defineHandler("djvu", [
  format("DjVu Document", "djvu", "djvu", "image/vnd.djvu", ["document", "image"], "from"),
  format("DjVu Document", "djv", "djv", "image/vnd.djvu", ["document", "image"], "from", false, "djvu"),
  CommonFormats.PDF.builder("pdf").allowTo(),
  CommonFormats.PNG.builder("png").allowTo(),
  CommonFormats.TEXT.builder("text").allowTo()
], async (file, _input, output) => {
  const book = await open(file.bytes), count = book.page_count(), base = getBaseName(file.name);
  if (!count || count > 5000) throw new Error("The DjVu file has no pages, or too many.");
  const text: string[] = [], images: FileData[] = [];
  const pdf = output.internal === "pdf" ? await (await import("pdf-lib")).PDFDocument.create() : null;
  try {
    for (let i = 0; i < count; i++) {
      const page = book.page(i);
      try {
        if (output.internal === "text") { text.push(page.text()?.trim() ?? ""); continue; }
        const own = page.dpi() || 300;
        // Large scans are drawn at 300 dpi; that is enough to print them
        let dpi = Math.min(own, MAX_DPI);
        while (page.width_at(dpi) * page.height_at(dpi) > 50_000_000 && dpi > 20) dpi = Math.floor(dpi * 0.7);
        const width = page.width_at(dpi), height = page.height_at(dpi);
        checkSize(width, height);
        const data = page.render(dpi);
        if (!pdf) {
          images.push({ name: count > 1 ? `${base}_${String(i + 1).padStart(String(count).length, "0")}.png` : `${base}.png`, bytes: await encodePNG({ width, height, data }) });
        } else {
          const picture = isLineArt(data) ? await pdf.embedPng(await encodePNG({ width, height, data })) : await pdf.embedJpg(await toBlob(width, height, data));
          const size: [number, number] = [width / dpi * 72, height / dpi * 72];
          pdf.addPage(size).drawImage(picture, { x: 0, y: 0, width: size[0], height: size[1] });
          await picture.embed();
        }
      } finally { page.free(); }
      await new Promise(resolve => setTimeout(resolve));
    }
  } finally { book.free(); }
  if (output.internal === "text") {
    if (!text.some(Boolean)) throw new Error("This DjVu file is a scan without a text layer. Convert it to PDF or images instead.");
    return result(file, output, text.join("\n\n") + "\n");
  }
  return pdf ? result(file, output, await pdf.save()) : images;
}, { maxBytes: 300 * 1024 * 1024 });
