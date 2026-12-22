// Main-thread client for the PP-OCRv6 worker.

import { getCachePref } from "../cached-fetch.ts";
import type { PpOcrCancel, PpOcrRequest, PpOcrResponse } from "./ppocr-worker.ts";
import type { OcrResult, OcrWatch } from "./types.ts";

/** A GPU step normally takes well under a second; past this the device is lost or hung. */
const GPU_TIMEOUT_MS = 60_000;
/** Release model memory after this long without use. */
const IDLE_MS = 60_000;

let worker: Worker | null = null;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
let nextId = 0;
/** Set once the GPU has failed, so later images don't wait for it to fail again. */
let gpuBroken = false;
let gpuProbe: Promise<boolean> | null = null;

const forcedCpu = () => { try { return localStorage.getItem("convert-ai-device") === "wasm"; } catch { return false; } };

/** Whether images will be read on the GPU, as far as we know. */
export async function ppOcrHasGpu(): Promise<boolean> {
  gpuProbe ??= Promise.resolve((navigator as any).gpu?.requestAdapter()).then(Boolean, () => false);
  return !forcedCpu() && !gpuBroken && await gpuProbe;
}

/** Requests run one at a time; parallel sessions would only multiply memory use. */
let queue: Promise<unknown> = Promise.resolve();

function stopWorker() {
  worker?.terminate();
  worker = null;
}

export class PpOcrError extends Error {
  stage: "decode" | "download" | "inference" | "cancelled";
  constructor(message: string, stage: PpOcrError["stage"]) {
    super(message);
    this.stage = stage;
  }
}

function runOnce(req: PpOcrRequest, onProgress?: (pct: number, msg: string) => void, watch: OcrWatch = {}): Promise<OcrResult> {
  worker ??= new Worker(new URL("./ppocr-worker.ts", import.meta.url), { type: "module" });
  const w = worker;
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined, onGpu = false, running = false;
    const settle = () => {
      clearTimeout(timer);
      w.onmessage = w.onerror = null;
      watch.signal?.removeEventListener("abort", cancel);
    };
    // While it reads, the worker stops at the next step and keeps the model. A download is cut off.
    const cancel = () => {
      if (running) w.postMessage({ cancel: req.id } satisfies PpOcrCancel);
      else { stopWorker(); fail("Cancelled.", "cancelled"); }
    };
    watch.signal?.addEventListener("abort", cancel);
    const fail = (message: string, stage: PpOcrError["stage"]) => {
      settle();
      reject(new PpOcrError(message, stage));
    };
    w.onmessage = (e: MessageEvent<PpOcrResponse>) => {
      const msg = e.data;
      if (msg.id !== req.id) return;
      if (msg.type === "result") {
        settle();
        resolve(msg.result);
      } else if (msg.type === "error") {
        fail(msg.message, msg.stage);
      } else {
        if (msg.type === "progress") onProgress?.(Math.round(msg.pct), msg.msg);
        else if (msg.type === "found") watch.onFound?.(msg.boxes);
        else if (msg.type === "read") watch.onRead?.(msg.numbers);
        else { onGpu = msg.device === "webgpu"; running = true; }
        // Every sign of life restarts the clock.
        clearTimeout(timer);
        if (onGpu) timer = setTimeout(() => fail("The GPU stopped responding.", "inference"), GPU_TIMEOUT_MS);
      }
    };
    w.onerror = (e) => fail(e.message || "The OCR worker crashed.", "inference");
    w.postMessage(req, req.image instanceof ImageBitmap ? [req.image] : []);
  });
}

/** Read the text in an image with PP-OCRv6, on the GPU if there is one. */
export function readWithPpOcr(source: Blob | HTMLCanvasElement, onProgress?: (pct: number, msg: string) => void, watch: OcrWatch = {}): Promise<OcrResult> {
  const { signal } = watch;
  const job = queue.then(async () => {
    signal?.throwIfAborted();
    clearTimeout(idleTimer);
    const cacheModels = getCachePref() === "yes";
    try {
      for (;;) {
        const forceWasm = forcedCpu() || gpuBroken;
        const image = source instanceof Blob ? source : await createImageBitmap(source);
        try {
          return await runOnce({ id: ++nextId, image, forceWasm, cacheModels }, onProgress, watch);
        } catch (err) {
          signal?.throwIfAborted();
          const { stage, message } = err as PpOcrError;
          if (stage === "decode") throw err;
          // A failed session leaves the runtime in an unknown state; start clean.
          stopWorker();
          if (forceWasm || stage === "download") throw err;
          console.warn("[OCR] GPU failed, retrying on CPU:", message);
          gpuBroken = true;
          onProgress?.(0, "GPU unavailable, switching to CPU...");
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
