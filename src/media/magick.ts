/** ImageMagick for picture-worker.ts. The page fetches its wasm, because only the page knows whether to keep it. */
let ready: Promise<void> | null = null;
let fetchWasm: () => Promise<Uint8Array>;
export const setMagickSource = (get: typeof fetchWasm) => { fetchWasm = get; };

async function start() {
  const { initializeImageMagick } = await import("@imagemagick/magick-wasm");
  await initializeImageMagick(await fetchWasm() as any);
}
async function load() {
  ready ??= start().catch(err => { ready = null; throw err; });
  await ready;
  return import("@imagemagick/magick-wasm");
}

export interface MagickJob {
  bytes: Uint8Array;
  /** The ending of the result; PNG when it is unknown */
  ext: string;
  width?: number;
  height?: number;
  /** Turn the picture upright, and take the size exactly, even if that stretches it */
  exact?: boolean;
  /** Its pixels are upright whatever its tag says (HEIC is turned while it is read) */
  upright?: boolean;
}

export async function magickSize(bytes: Uint8Array): Promise<{ w: number; h: number }> {
  const { ImageMagick } = await load();
  return ImageMagick.read(bytes as any, (img: any) => ({ w: img.width as number, h: img.height as number }));
}

export async function magickEncode({ bytes, ext, width, height, exact, upright }: MagickJob): Promise<Uint8Array> {
  const { ImageMagick, MagickFormat, MagickGeometry, Orientation } = await load();
  const formats: Record<string, typeof MagickFormat[keyof typeof MagickFormat]> = {
    png: MagickFormat.Png, webp: MagickFormat.WebP, avif: MagickFormat.Avif,
    tiff: MagickFormat.Tiff, tif: MagickFormat.Tiff, gif: MagickFormat.Gif,
    jpg: MagickFormat.Jpeg, jpeg: MagickFormat.Jpeg, bmp: MagickFormat.Bmp,
    ico: MagickFormat.Ico, svg: MagickFormat.Svg,
  };
  return ImageMagick.read(bytes as any, (img: any) => {
    if (upright) img.orientation = Orientation.TopLeft;
    else if (exact) img.autoOrient();
    if (width && height) {
      if (exact) {
        const size = new MagickGeometry(width, height);
        size.ignoreAspectRatio = true;
        img.resize(size);
      } else img.resize(width, height);
    }
    img.quality = 100;
    return img.write(formats[ext] ?? MagickFormat.Png, (out: any) => new Uint8Array(out));
  });
}
