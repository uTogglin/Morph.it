/** Reads, resizes and saves pictures away from the page. The other side is images.ts. */
import { magickEncode, magickSize, setMagickSource } from "./magick.ts";

export interface Opened {
  width: number;
  height: number;
  /** Some of it is see-through */
  clear: boolean;
  /** A smaller copy for the screen; missing when the picture itself is small enough */
  view?: Blob;
  /** A tag says how to turn it (JPG from a camera) */
  turned: boolean;
  /** The end of the file is missing, so part of the picture is too */
  partial: boolean;
  /** The picture as PNG, when the browser can't read the file itself */
  png?: Blob;
}
export type PictureJob =
  | { do: "open"; file: Blob }
  | { do: "resize"; file: Blob; ext: string; width: number; height: number }
  | { do: "save"; file: Blob; type: string; colour?: string; longest?: number }
  | { do: "cut"; file: Blob; cutout: Blob }
  | { do: "size"; bytes: Uint8Array }
  | { do: "encode"; bytes: Uint8Array; ext: string; width?: number; height?: number };
export interface PictureAnswer { id: number; value?: unknown; error?: string }

/** Asks the page for the wasm of ImageMagick, see magick.ts */
let gotWasm: { resolve(bytes: Uint8Array): void; reject(err: Error): void };
setMagickSource(() => new Promise((resolve, reject) => { gotWasm = { resolve, reject }; postMessage("magick"); }));

/** Longest side of what is shown on the page */
const VIEW = 2048;
const FULL = "The browser ran out of memory for this picture.";

function canvasOf(width: number, height: number) {
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error(FULL);
  ctx.imageSmoothingQuality = "high";
  return { canvas, ctx };
}
const bytesOf = async (file: Blob) => new Uint8Array(await file.arrayBuffer());

async function open(file: Blob): Promise<Opened> {
  let png: Blob | undefined;
  let bitmap = await createImageBitmap(file).catch(() => null);
  if (!bitmap) {
    // HEIC, TIFF and others that browsers don't show. A HEIC is already upright when it is read.
    const heic = await isHeic(file);
    png = new Blob([await magickEncode({ bytes: await bytesOf(file), ext: "png", exact: true, upright: heic }) as BlobPart], { type: "image/png" });
    bitmap = await createImageBitmap(png);
  }
  const { width, height } = bitmap;
  const scale = Math.min(1, VIEW / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale)), h = Math.max(1, Math.round(height * scale));
  const { canvas, ctx } = canvasOf(w, h);
  ctx.drawImage(bitmap, 0, 0, w, h);
  bitmap.close();
  let clear = false;
  if (file.type !== "image/jpeg") {
    const { data } = ctx.getImageData(0, 0, w, h);
    for (let p = 3; p < data.length && !clear; p += 4) clear = data[p] < 250;
  }
  const partial = !png && await isPartial(file);
  // A browser shows an incomplete file badly, or not at all
  const view = scale < 1 || partial ? await canvas.convertToBlob(clear ? { type: "image/webp", quality: .92 } : { type: "image/jpeg", quality: .9 }) : undefined;
  return { width, height, clear, view, png, turned: !png && await orientation(file) > 1, partial };
}

/** A JPG with more beginnings (its own, a preview's) than ends */
async function isPartial(file: Blob): Promise<boolean> {
  if (file.type !== "image/jpeg") return false;
  const data = await bytesOf(file);
  let open = 0;
  for (let at = data.indexOf(0xff); at >= 0; at = data.indexOf(0xff, at + 1)) {
    if (data[at + 1] === 0xd8 && data[at + 2] === 0xff) open++;
    else if (data[at + 1] === 0xd9) open--;
  }
  return open > 0;
}

/** The orientation tag of a JPG, 1 for upright */
async function orientation(file: Blob): Promise<number> {
  const data = new DataView(await file.slice(0, 256 * 1024).arrayBuffer());
  if (data.byteLength < 4 || data.getUint16(0) !== 0xffd8) return 1;
  try {
    for (let at = 2; data.getUint8(at) === 0xff; at += 2 + data.getUint16(at + 2)) {
      if (data.getUint8(at + 1) !== 0xe1 || data.getUint32(at + 4) !== 0x45786966) continue; // "Exif"
      const start = at + 10, little = data.getUint16(start) === 0x4949;
      const list = start + data.getUint32(start + 4, little);
      for (let i = 0; i < data.getUint16(list, little); i++) {
        const entry = list + 2 + i * 12;
        if (data.getUint16(entry, little) === 0x0112) return data.getUint16(entry + 8, little);
      }
    }
  } catch { /* cut off or damaged */ }
  return 1;
}

async function isHeic(file: Blob) {
  const head = new TextDecoder("latin1").decode(await file.slice(4, 12).arrayBuffer());
  return /^ftyp(hei|hev|mif|msf)/.test(head);
}

async function save(file: Blob, type: string, colour?: string, longest = Infinity): Promise<Blob> {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, longest / Math.max(bitmap.width, bitmap.height));
  const { canvas, ctx } = canvasOf(Math.max(1, Math.round(bitmap.width * scale)), Math.max(1, Math.round(bitmap.height * scale)));
  if (colour || type === "image/jpeg") {
    ctx.fillStyle = colour ?? "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const saved = await canvas.convertToBlob({ type, quality: .95 });
  if (saved.type !== type) throw new Error("This browser can’t save that format. Choose PNG or JPG.");
  return saved;
}

async function cut(file: Blob, cutout: Blob): Promise<Blob> {
  const [before, after] = await Promise.all([createImageBitmap(file), createImageBitmap(cutout)]);
  if (before.width === after.width && before.height === after.height) return cutout;
  const { canvas, ctx } = canvasOf(before.width, before.height);
  ctx.drawImage(before, 0, 0);
  ctx.globalCompositeOperation = "destination-in";
  ctx.drawImage(after, 0, 0, canvas.width, canvas.height);
  return canvas.convertToBlob({ type: "image/png" });
}

async function work(job: PictureJob): Promise<unknown> {
  switch (job.do) {
    case "open": return open(job.file);
    case "resize": {
      const { file, ext, width, height } = job;
      return new Blob([await magickEncode({ bytes: await bytesOf(file), ext, width, height, exact: true }) as BlobPart], { type: file.type });
    }
    case "save": return save(job.file, job.type, job.colour, job.longest);
    case "cut": return cut(job.file, job.cutout);
    case "size": return magickSize(job.bytes);
    case "encode": return magickEncode(job);
  }
}

// One after another: two large pictures at once would need twice the memory
let queue: Promise<unknown> = Promise.resolve();
self.onmessage = ({ data }: MessageEvent<{ id: number; job: PictureJob } | { wasm?: Uint8Array; error?: string }>) => {
  if (!("job" in data)) {
    if (data.wasm) gotWasm.resolve(data.wasm); else gotWasm.reject(new Error(data.error));
    return;
  }
  const { id, job } = data;
  queue = queue.then(async () => {
    try {
      postMessage({ id, value: await work(job) } satisfies PictureAnswer);
    } catch (err) {
      postMessage({ id, error: (err as Error)?.message || String(err) } satisfies PictureAnswer);
    }
  });
};
