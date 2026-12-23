// Main-thread client for the background removal worker.

import { ASSET_CACHE_NAME, getCachePref } from "./cached-fetch.ts";
import { isSmallDevice } from "./utils/small-device.ts";
import { settings } from "./settings/store.ts";
import { pickModel, probeGpu, NO_GPU, type BgModel, type BgTier } from "./bg-removal-models.ts";
import type { BgRequest, BgResponse } from "./bg-removal-worker.ts";

export type { BgModel };

/** A GPU run normally takes under a second; past this the device is lost or hung. */
const GPU_TIMEOUT_MS = 60_000;
/** Release model memory after this long without use. */
const IDLE_MS = 3 * 60_000;

let worker: Worker | null = null;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
let nextId = 0;
/** Set once the GPU has failed, so later images don't wait for it to fail again. */
let gpuBroken = false;
/** Largest network worth trying here, lowered whenever one fails. */
let maxTier: BgTier = isSmallDevice() ? 0 : 2;
/** Requests run one at a time; parallel sessions would only multiply memory use. */
let queue: Promise<unknown> = Promise.resolve();

/** The network the worker has in memory */
let inMemory = "";

function stopWorker() {
  worker?.terminate();
  worker = null;
  inMemory = "";
}

/** What `model` has to download on this device, and whether it is already here */
export async function backgroundDownload(model: BgModel): Promise<{ url: string; bytes: number; ready: boolean }> {
  const gpu = settings.aiDevice === "wasm" || gpuBroken ? NO_GPU : await probeGpu();
  const { url, bytes } = pickModel(model, gpu.ok ? "webgpu" : "wasm", gpu, maxTier);
  const kept = getCachePref() === "yes" && await caches.open(ASSET_CACHE_NAME).then(c => c.match(url)).catch(() => undefined);
  return { url, bytes, ready: inMemory === url || !!kept };
}

/** RMBG-1.4 was used until December 2026. Its files would otherwise stay on the device for good. */
async function deleteOldModel() {
  if (!await caches.has(ASSET_CACHE_NAME)) return;
  const cache = await caches.open(ASSET_CACHE_NAME);
  for (const request of await cache.keys()) if (request.url.includes("/briaai/RMBG-1.4/")) await cache.delete(request);
}
if (typeof caches !== "undefined") void deleteOldModel().catch(() => {});

/** `fraction` and `bytes` are only there during the download */
type OnProgress = (msg: string, fraction?: number, bytes?: { loaded: number; total: number }) => void;

class WorkerError extends Error {
  canRetry: boolean;
  /** The image was at fault, not the runtime: the loaded model is still good. */
  keepWorker: boolean;
  /** Largest network still worth trying on the GPU; -1 leaves only the CPU. */
  nextTier: number;
  constructor(message: string, canRetry: boolean, keepWorker: boolean, nextTier: number) {
    super(message);
    this.canRetry = canRetry;
    this.keepWorker = keepWorker;
    this.nextTier = nextTier;
  }
}

function runOnce(req: BgRequest, onProgress?: OnProgress, signal?: AbortSignal): Promise<Uint8Array> {
  worker ??= new Worker(new URL("./bg-removal-worker.ts", import.meta.url), { type: "module" });
  const w = worker;
  return new Promise<Uint8Array>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = () => {
      clearTimeout(timer);
      w.onmessage = w.onerror = null;
      signal?.removeEventListener("abort", stop);
    };
    const stop = () => { settle(); reject(signal!.reason); };
    signal?.addEventListener("abort", stop);
    const fail = (message: string, canRetry: boolean, keepWorker = false, nextTier = -1) => {
      settle();
      reject(new WorkerError(message, canRetry, keepWorker, nextTier));
    };
    w.onmessage = (e: MessageEvent<BgResponse>) => {
      const msg = e.data;
      if (msg.id !== req.id) return;
      switch (msg.type) {
        case "progress":
          onProgress?.(msg.msg, msg.total ? msg.loaded! / msg.total : undefined, msg.total ? { loaded: msg.loaded!, total: msg.total } : undefined);
          break;
        case "running":
          inMemory = msg.url;
          onProgress?.(msg.device === "webgpu" ? "Removing background…" : "Removing background on CPU…");
          if (msg.device === "webgpu") {
            timer = setTimeout(() => fail("The GPU stopped responding.", true, false, msg.tier > 0 ? 0 : -1), GPU_TIMEOUT_MS);
          }
          break;
        case "result":
          settle();
          resolve(msg.png);
          break;
        case "error":
          fail(
            msg.message,
            // A larger model that can't be downloaded is worth replacing too.
            msg.device === "webgpu" && (msg.stage === "inference" || (msg.stage === "download" && msg.tier > 0)),
            msg.stage === "decode",
            (msg.tier ?? 0) - 1,
          );
          break;
      }
    };
    w.onerror = (e) => fail(e.message || "The background removal worker crashed.", !req.forceWasm);
    w.postMessage(req);
  });
}

export interface RemoveBackgroundOptions {
  model: BgModel;
  keepGraphics: boolean;
  onProgress?: OnProgress;
  /** Stops the work, also in the middle of a download */
  signal?: AbortSignal;
}

/** Remove an image's background on this device. Always resolves to PNG bytes. */
export function removeBackgroundLocally(
  bytes: Uint8Array,
  mime: string,
  { model, keepGraphics, onProgress, signal }: RemoveBackgroundOptions,
): Promise<Uint8Array> {
  const job = queue.then(async () => {
    signal?.throwIfAborted();
    clearTimeout(idleTimer);
    const forcedCpu = settings.aiDevice === "wasm";
    const cacheModels = getCachePref() === "yes";
    const request = (forceWasm: boolean): BgRequest =>
      ({ id: ++nextId, bytes, mime, model, keepGraphics, forceWasm, maxTier, cacheModels });

    try {
      for (;;) {
        const onCpu = forcedCpu || gpuBroken;
        try {
          return await runOnce(request(onCpu), onProgress, signal);
        } catch (err) {
          if (err instanceof WorkerError && err.keepWorker) throw err;
          // A failed session leaves the runtime in an unknown state; start clean.
          stopWorker();
          if (signal?.aborted) throw err;
          if (onCpu || !(err instanceof WorkerError) || !err.canRetry) throw err;
          if (err.nextTier >= 0) {
            console.warn("[Background removal] Trying a smaller model:", err.message);
            maxTier = err.nextTier as BgTier;
            onProgress?.("Switching to a smaller model…");
          } else {
            console.warn("[Background removal] GPU failed, retrying on CPU:", err.message);
            gpuBroken = true;
            onProgress?.("GPU unavailable, switching to CPU…");
          }
        }
      }
    } finally {
      // Without the persistent cache, unloading would force a full re-download.
      if (cacheModels) idleTimer = setTimeout(stopWorker, IDLE_MS);
    }
  });
  queue = job.catch(() => {});
  return job;
}
