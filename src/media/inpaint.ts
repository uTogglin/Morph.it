/** Removing an object that was painted over. The work itself is in inpaint-worker.ts. */
import { ASSET_CACHE_NAME, getCachePref } from "../cached-fetch.ts";
import { settings } from "../settings/store.ts";
import type { FillModel, FillRequest, FillResponse } from "./inpaint-worker.ts";

/** Give the memory back after this long without use */
const IDLE_MS = 3 * 60_000;
let worker: Worker | null = null;
let idle: ReturnType<typeof setTimeout> | undefined;
let lastId = 0;
/** One at a time: two would only need twice the memory */
let queue: Promise<unknown> = Promise.resolve();

function stop() {
  worker?.terminate();
  worker = null;
}

export interface FillOptions {
  model?: FillModel;
  soften?: boolean;
  /** Bytes during the download, nothing while it fills */
  onProgress?: (bytes?: { loaded: number; total: number }) => void;
  signal?: AbortSignal;
}

/** The picture as PNG, without what is painted over in `mask`. The mask may be smaller than the picture. */
export function removeObject(file: Blob, mask: ImageData, { model = settings.inpaintModel, soften = settings.inpaintFeather, onProgress, signal }: FillOptions = {}): Promise<Blob> {
  const job = queue.then(() => new Promise<Blob>((resolve, reject) => {
    signal?.throwIfAborted();
    clearTimeout(idle);
    const w = worker ??= new Worker(new URL("./inpaint-worker.ts", import.meta.url), { type: "module" });
    const cacheModels = getCachePref() === "yes";
    const end = (broken: boolean) => {
      w.onmessage = w.onerror = null;
      signal?.removeEventListener("abort", aborted);
      if (broken) stop();
      // Without the cache it would have to be downloaded again
      else if (cacheModels) idle = setTimeout(stop, IDLE_MS);
    };
    const aborted = () => { end(true); reject(signal!.reason); };
    signal?.addEventListener("abort", aborted);
    w.onmessage = ({ data }: MessageEvent<FillResponse>) => {
      if (data.type === "download") onProgress?.({ loaded: data.loaded, total: data.total });
      else if (data.type === "running") onProgress?.();
      else if (data.type === "result") { end(false); resolve(data.file); }
      else { end(true); reject(new Error(data.message)); }
    };
    w.onerror = e => { end(true); reject(new Error(e.message || "The object could not be removed.")); };
    w.postMessage({ id: ++lastId, file, mask, model, soften, forceCpu: settings.aiDevice === "wasm", cacheModels } satisfies FillRequest);
  }));
  queue = job.catch(() => {});
  return job;
}

/** The same with bytes, for the editors */
export async function runInpainting(bytes: Uint8Array, ext: string, mask: ImageData, model: FillModel = settings.inpaintModel, options: FillOptions = {}): Promise<Uint8Array> {
  const file = new Blob([bytes as BlobPart], { type: `image/${ext === "jpg" ? "jpeg" : ext}` });
  return new Uint8Array(await (await removeObject(file, mask, { ...options, model })).arrayBuffer());
}

const SIZES: Record<FillModel, [file: string, bytes: number]> = {
  migan: ["migan_pipeline_v2.onnx", 28_079_181],
  lama: ["lama_fp32.onnx", 208_044_816],
};
/** What has to be downloaded for a model, and whether it is already here */
export async function fillDownload(model: FillModel): Promise<{ bytes: number; ready: boolean }> {
  const [file, bytes] = SIZES[model];
  if (getCachePref() !== "yes") return { bytes, ready: false };
  const kept = await caches.open(ASSET_CACHE_NAME).then(c => c.keys()).catch(() => []);
  return { bytes, ready: kept.some(r => r.url.endsWith(file)) };
}
