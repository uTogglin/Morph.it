import { ClassType, ColorSpace, type IMagickImage, type IMagickImageCollection } from "@imagemagick/magick-wasm";

/** Below these sizes the slow settings take a moment at most, and make smaller files. */
const PNG_PIXELS = 2e6, WEBP_PIXELS = 4e6, JXL_PIXELS = 5e5;

/** How many pixels look like their neighbour, from 0 to 1. Low for photos, high for screenshots and drawings. */
function getFlatness (image: IMagickImage): number {
  try {
    return image.getPixels(pixels => {
      const { width, height } = image;
      const rows = Math.min(height, 48);
      let same = 0, all = 0;
      for (let row = 0; row < rows; row++) {
        const rgb = pixels.toByteArray(0, Math.floor((row + 0.5) * height / rows), width, 1, "RGB");
        if (!rgb) return 1;
        for (let i = 3; i < rgb.length; i += 3, all++) {
          if (rgb[i] === rgb[i - 3] && rgb[i + 1] === rgb[i - 2] && rgb[i + 2] === rgb[i - 1]) same++;
        }
      }
      return all ? same / all : 1;
    });
  } catch {
    return 1;
  }
}

/**
 * Lets the encoders spend less time on big pictures, where the last few percent of file size cost
 * most of the time. Only sets how hard they try, never the quality.
 */
export function limitEffort (output: IMagickImageCollection, format: string) {
  if (!output.length) return;
  let pixels = output[0].width * output[0].height;
  // A PNG only takes the first picture
  if (!format.startsWith("PNG")) for (const image of output.slice(1)) pixels += image.width * image.height;
  const set = (name: string, value: string) => { for (const image of output) image.settings.setDefine(name, value); };

  if (/^PNG(?!8)/.test(format) && pixels >= PNG_PIXELS) {
    // Pictures with a palette are small already
    if (output[0].classType === ClassType.Pseudo && output[0].colorSpace !== ColorSpace.Gray) return;
    const flatness = getFlatness(output[0]);
    if (flatness >= 0.7) return;
    // Photos hardly repeat, so looking for runs of the same byte finds as much as a full search.
    // That would double the size of drawings, so the pictures in between get a shorter search.
    const isPhoto = flatness < 0.2;
    set("png:compression-filter", "5");
    set("png:compression-level", isPhoto ? "3" : "4");
    set("png:compression-strategy", isPhoto ? "3" : "1");
  } else if (format === "WEBP" && pixels >= WEBP_PIXELS) {
    set("webp:method", "2");
  } else if (format === "JXL" && pixels >= JXL_PIXELS) {
    set("jxl:effort", getFlatness(output[0]) < 0.6 ? "3" : "5");
  }
}
