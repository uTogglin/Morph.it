import type { FileData } from "../FormatHandler.js";
import { cdnFetch } from "../cdn.js";
import { settings } from "../settings/store.ts";

/** Resize a PNG to match the dimensions of a reference image */
export async function resizeToMatch(imgBytes: Uint8Array, refBytes: Uint8Array): Promise<Uint8Array> {
  const [imgDims, refDims] = await Promise.all([
    getImageDimensions(imgBytes, "png"),
    getImageDimensions(refBytes, ""),
  ]);
  if (imgDims.w === refDims.w && imgDims.h === refDims.h) return imgBytes;
  return resizeImageBytes(imgBytes, "png", refDims.w, refDims.h);
}

/** Lazy-init ImageMagick WASM (called once, cached) */
let magickReady: Promise<void> | null = null;
async function ensureMagick() {
  if (!magickReady) {
    magickReady = (async () => {
      const { initializeImageMagick } = await import("@imagemagick/magick-wasm");
      const wasmResponse = await cdnFetch("magickWasm");
      const wasmBytes = new Uint8Array(await wasmResponse.arrayBuffer());
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await initializeImageMagick(wasmBytes as any);
    })();
  }
  await magickReady;
}

/** Get dimensions of an image from its bytes via ImageMagick */
async function getImageDimensions(bytes: Uint8Array, _ext: string): Promise<{ w: number; h: number }> {
  await ensureMagick();
  const { ImageMagick } = await import("@imagemagick/magick-wasm");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return ImageMagick.read(bytes as any, (img: any) => {
    return { w: img.width as number, h: img.height as number };
  });
}

/** Re-encode image bytes as another format via ImageMagick, keeping their size */
export function transcodeImage(bytes: Uint8Array, ext: string): Promise<Uint8Array> {
  return resizeImageBytes(bytes, ext);
}

/** Resize image bytes to target dimensions via ImageMagick (lossless) */
export async function resizeImageBytes(bytes: Uint8Array, ext: string, w?: number, h?: number): Promise<Uint8Array> {
  await ensureMagick();
  const { ImageMagick, MagickFormat } = await import("@imagemagick/magick-wasm");
  const extToMagickFormat: Record<string, typeof MagickFormat[keyof typeof MagickFormat]> = {
    png: MagickFormat.Png, webp: MagickFormat.WebP, avif: MagickFormat.Avif,
    tiff: MagickFormat.Tiff, tif: MagickFormat.Tiff, gif: MagickFormat.Gif,
    jpg: MagickFormat.Jpeg, jpeg: MagickFormat.Jpeg, bmp: MagickFormat.Bmp,
    ico: MagickFormat.Ico, svg: MagickFormat.Svg,
  };
  const fmt = extToMagickFormat[ext] ?? MagickFormat.Png;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return ImageMagick.read(bytes as any, (img: any) => {
    if (w && h) img.resize(w, h);
    img.quality = 100;
    return img.write(fmt, (out: any) => new Uint8Array(out));
  });
}

/** Image extensions eligible for rescaling */
export const rescaleExts = new Set(["png", "webp", "avif", "tiff", "tif", "gif", "jpg", "jpeg", "bmp", "ico", "svg"]);

/** Apply user-specified rescaling to image files */
export async function applyRescale(files: FileData[]): Promise<FileData[]> {
  if (!settings.rescale || (settings.rescaleWidth <= 0 && settings.rescaleHeight <= 0)) return files;

  const result: FileData[] = [];
  for (const f of files) {
    const ext = f.name.split(".").pop()?.toLowerCase() ?? "";
    if (!rescaleExts.has(ext)) {
      result.push(f);
      continue;
    }

    const dims = await getImageDimensions(f.bytes, ext);
    let targetW = settings.rescaleWidth || 0;
    let targetH = settings.rescaleHeight || 0;

    if (targetW > 0 && targetH <= 0) {
      // Only width set — calculate height from aspect ratio
      targetH = Math.round(dims.h * (targetW / dims.w));
    } else if (targetH > 0 && targetW <= 0) {
      // Only height set — calculate width from aspect ratio
      targetW = Math.round(dims.w * (targetH / dims.h));
    }

    if (targetW === dims.w && targetH === dims.h) {
      result.push(f);
      continue;
    }

    const resized = await resizeImageBytes(f.bytes, ext, targetW, targetH);
    result.push({ name: f.name, bytes: resized });
  }
  return result;
}
