import { AlphaAction, ColorSpace, Magick, MagickColors, MagickFormat, type IMagickImage, type IMagickImageCollection } from "@imagemagick/magick-wasm";
import type { FileFormat } from "../FormatHandler.ts";

/** Formats ImageMagick lists without a MIME type. Each direction here was tried with real files. */
const FORMATS: [internal: string, extension: string, mime: string, name: string, write: boolean][] = [
  ["HDR", "hdr", "image/vnd.radiance", "Radiance HDR", true],
  ["WPG", "wpg", "image/x-wpg", "WordPerfect Graphics", true],
  ["SIXEL", "sixel", "image/x-sixel", "Sixel Terminal Graphics", true],
  ["MNG", "mng", "image/x-mng", "Multiple-image Network Graphics", true],
  ["MIFF", "miff", "image/x-miff", "Magick Image File Format", true],
  ["FARBFELD", "ff", "image/x-farbfeld", "Farbfeld", true],
  ["VICAR", "vicar", "image/x-vicar", "NASA VICAR", true],
  ["VIFF", "viff", "image/x-viff", "Khoros VIFF", true],
  ["PALM", "palm", "image/x-palm-pixmap", "Palm Pixmap", true],
  ["CIN", "cin", "image/cineon", "Kodak Cineon", true],
  ["DCX", "dcx", "image/x-dcx", "Multi-page PCX", true],
  ["CALS", "cal", "image/x-cals", "CALS Technical Drawing", true],
  ["PHM", "phm", "image/x-portable-half-float-map", "Portable Half Float Map", true],
  ["RGF", "rgf", "image/x-rgf", "LEGO EV3 Picture", true],
  ["VIPS", "vips", "image/x-vips", "VIPS Image", true],
  ["AAI", "aai", "image/x-aai", "Dune AAI", true],
  ["PCD", "pcd", "image/x-photo-cd", "Kodak Photo CD", false],
  ["PIX", "pix", "image/x-alias-pix", "Alias PIX", false],
  ["RLA", "rla", "image/x-rla", "Wavefront RLA", false],
  ["RLE", "rle", "image/x-utah-rle", "Utah RLE", false],
  ["SCT", "sct", "image/x-sct", "Scitex Continuous Tone", false],
  ["TIM", "tim", "image/x-tim", "PlayStation TIM Texture", false],
  ["TM2", "tm2", "image/x-tim2", "PlayStation 2 TIM2 Texture", false],
  ["MAC", "mac", "image/x-macpaint", "MacPaint", false],
  ["CUT", "cut", "image/x-dr-halo", "Dr. Halo", false],
  ["MAT", "mat", "application/x-matlab-data", "MATLAB Matrix", false]
];
const EXTRA = new Set(FORMATS.map(f => f[0]));
/** Of these, only some hold more than one picture. */
const MULTIPLE = new Set(["MNG", "MIFF", "DCX"]);
const NO_ALPHA = new Set(["HDR", "WPG", "SIXEL", "VICAR", "PALM", "CIN", "CALS", "PHM", "RGF", "AAI"]);

export function extraMagickFormats (): FileFormat[] {
  return FORMATS.flatMap(([internal, extension, mime, name, write]) => {
    const info = Magick.supportedFormats.find(f => f.format === internal);
    if (!info) return [];
    return [{
      name, format: extension, extension, mime, internal,
      from: info.supportsReading, to: write && info.supportsWriting,
      category: "image", lossless: false
    }];
  });
}

/** Whether this format takes one picture per file, whatever ImageMagick says. */
export const isSinglePicture = (internal: string) => EXTRA.has(internal) && !MULTIPLE.has(internal);

/** Colour FITS files hold red, green and blue as three separate pictures. */
export function joinColorPlanes (images: IMagickImageCollection, internal: string) {
  if (internal !== "FITS" || images.length !== 3) return;
  if (images.some(i => i.width !== images[0].width || i.height !== images[0].height)) return;
  // The joined picture only lives inside the callback, so it leaves as bytes
  const bytes = images.combine(ColorSpace.sRGB, joined => joined.write(MagickFormat.Miff, data => new Uint8Array(data)));
  while (images.length) images.shift()?.dispose();
  images.read(bytes);
}

/** Evens out what differs between these formats and ordinary pictures. */
export function prepareExtraImage (image: IMagickImage, input: string, output: string) {
  // CALS drawings are black on white, but ImageMagick treats them the other way round
  if (input === "CALS") image.negate();
  // Linear light and film colours would come out dark or tinted
  if ((EXTRA.has(input) || input === "EXR") && image.colorSpace !== ColorSpace.sRGB && image.colorSpace !== ColorSpace.Gray) {
    image.colorSpace = ColorSpace.sRGB;
  }
  if (image.hasAlpha && NO_ALPHA.has(output)) {
    image.backgroundColor = MagickColors.White;
    image.alpha(AlphaAction.Remove);
  }
  if (output === "CALS") image.negate();
}
