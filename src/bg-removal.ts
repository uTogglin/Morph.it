// Main-thread client for the background removal worker.

import { getCachePref } from "./cached-fetch.ts";
import type { BgModel, BgRequest, BgResponse, BgTier } from "./bg-removal-worker.ts";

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
/**
 * Largest network worth trying here, lowered whenever one fails. Phones and
 * low-memory machines start at the smallest: running out of memory there can
 * kill the whole tab instead of raising an error.
 */
let maxTier: BgTier = (() => {
  const nav = navigator as Navigator & { deviceMemory?: number };
  const mobile = /Android|iPhone|iPad|Mobile/.test(nav.userAgent) || (/Macintosh/.test(nav.userAgent) && nav.maxTouchPoints > 1);
  return mobile || (nav.deviceMemory ?? 8) < 8 ? 0 : 2;
})();
/** Requests run one at a time; parallel sessions would only multiply memory use. */
let queue: Promise<unknown> = Promise.resolve();

function stopWorker() {
  worker?.terminate();
  worker = null;
}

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

function runOnce(req: BgRequest, onProgress?: (msg: string) => void): Promise<Uint8Array> {
  worker ??= new Worker(new URL("./bg-removal-worker.ts", import.meta.url), { type: "module" });
  const w = worker;
  return new Promise<Uint8Array>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = () => {
      clearTimeout(timer);
      w.onmessage = w.onerror = null;
    };
    const fail = (message: string, canRetry: boolean, keepWorker = false, nextTier = -1) => {
      settle();
      reject(new WorkerError(message, canRetry, keepWorker, nextTier));
    };
    w.onmessage = (e: MessageEvent<BgResponse>) => {
      const msg = e.data;
      if (msg.id !== req.id) return;
      switch (msg.type) {
        case "progress":
          onProgress?.(msg.msg);
          break;
        case "running":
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
  onProgress?: (msg: string) => void;
}

/** Remove an image's background on this device. Always resolves to PNG bytes. */
export function removeBackgroundLocally(
  bytes: Uint8Array,
  mime: string,
  { model, keepGraphics, onProgress }: RemoveBackgroundOptions,
): Promise<Uint8Array> {
  const job = queue.then(async () => {
    clearTimeout(idleTimer);
    let forcedCpu = false;
    try { forcedCpu = localStorage.getItem("convert-ai-device") === "wasm"; } catch {}
    const cacheModels = getCachePref() === "yes";
    const request = (forceWasm: boolean): BgRequest =>
      ({ id: ++nextId, bytes, mime, model, keepGraphics, forceWasm, maxTier, cacheModels });

    try {
      for (;;) {
        const onCpu = forcedCpu || gpuBroken;
        try {
          return await runOnce(request(onCpu), onProgress);
        } catch (err) {
          if (err instanceof WorkerError && err.keepWorker) throw err;
          // A failed session leaves the runtime in an unknown state; start clean.
          stopWorker();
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
