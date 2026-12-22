/**
 * Work on whole pictures. All of it runs in picture-worker.ts, so that the page stays alive with large ones.
 */
import { cdnFetch } from "../cdn.ts";
import type { PictureJob, PictureAnswer, Opened } from "./picture-worker.ts";
export type { Opened };

/** The worker holds a lot of memory after a large picture, so it goes when it isn't used */
const IDLE_MS = 30_000;
let worker: Worker | null = null;
let idle: ReturnType<typeof setTimeout> | undefined;
let lastId = 0;
const waiting = new Map<number, { resolve(value: any): void; reject(error: Error): void }>();

function stop(reason?: string) {
  worker?.terminate();
  worker = null;
  for (const { reject } of waiting.values()) reject(new Error(reason ?? "Stopped."));
  waiting.clear();
}

function run<T>(job: PictureJob, transfer: Transferable[] = []): Promise<T> {
  clearTimeout(idle);
  if (!worker) {
    const w = worker = new Worker(new URL("./picture-worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = ({ data }: MessageEvent<PictureAnswer | "magick">) => {
      if (data === "magick") {
        cdnFetch("magickWasm").then(async r => {
          const wasm = new Uint8Array(await r.arrayBuffer());
          w.postMessage({ wasm }, [wasm.buffer]);
        }).catch(err => w.postMessage({ error: err.message }));
        return;
      }
      const job = waiting.get(data.id);
      waiting.delete(data.id);
      if (!waiting.size) idle = setTimeout(() => stop(), IDLE_MS);
      if (data.error === undefined) job?.resolve(data.value); else job?.reject(new Error(data.error));
    };
    worker.onerror = e => stop(e.message || "The picture could not be worked on.");
  }
  const id = ++lastId;
  return new Promise<T>((resolve, reject) => {
    waiting.set(id, { resolve, reject });
    worker!.postMessage({ id, job }, transfer);
  });
}

// ── Quick tools ──
/** Reads a picture: its size, whether parts are see-through, a small copy to show, and a PNG if the browser can't read the file itself */
export const openPicture = (file: Blob) => run<Opened>({ do: "open", file });
/** To exactly this size, in the same format */
export const resizePicture = (file: Blob, ext: string, width: number, height: number) => run<Blob>({ do: "resize", file, ext, width, height });
/** As PNG, JPG or WebP, with a colour behind it if one is given */
export const savePicture = (file: Blob, type: string, colour?: string, longest?: number) => run<Blob>({ do: "save", file, type, colour, longest });
/** The original with the see-through areas of a cutout that may be smaller */
export const applyCutout = (file: Blob, cutout: Blob) => run<Blob>({ do: "cut", file, cutout });

// ── Converting ──
/** Resize a PNG to match the dimensions of a reference image */
export async function resizeToMatch(imgBytes: Uint8Array, refBytes: Uint8Array): Promise<Uint8Array> {
  const [now, wanted] = await Promise.all([run<{ w: number; h: number }>({ do: "size", bytes: imgBytes }), run<{ w: number; h: number }>({ do: "size", bytes: refBytes })]);
  return now.w === wanted.w && now.h === wanted.h ? imgBytes : resizeImageBytes(imgBytes, "png", wanted.w, wanted.h);
}

/** Re-encode image bytes as another format via ImageMagick, keeping their size */
export const transcodeImage = (bytes: Uint8Array, ext: string): Promise<Uint8Array> => resizeImageBytes(bytes, ext);

/** Resize image bytes to fit target dimensions via ImageMagick (lossless) */
export const resizeImageBytes = (bytes: Uint8Array, ext: string, width?: number, height?: number): Promise<Uint8Array> =>
  run<Uint8Array>({ do: "encode", bytes, ext, width, height });
