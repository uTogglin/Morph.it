// Main-thread client for the Kitten TTS worker (every language but English).

import { getCachePref } from "./cached-fetch.ts";
import type { KittenRequest, KittenResponse } from "./kitten-worker.ts";
import type { KittenVoice } from "./tts-voices.ts";
import { isSmallDevice } from "./utils/small-device.ts";

type Progress = (pct: number, msg: string) => void;

/** No sign of life from the GPU for this long means it is hung. */
const GPU_STALL_MS = 60_000;

let worker: Worker | null = null;
/** The model in the current worker. Mini speaks every language, Pico has one per language. */
let loaded = "";
let nextId = 0;
/** Set once the GPU has failed, so later text doesn't wait for it to fail again. */
let gpuBroken = false;

/** Ends the request that is running, if there is one */
let endRequest: ((err: Error) => void) | null = null;

/** Free the model's memory. The next request loads it again. */
export function stopKitten(reason: Error = new Error("The speech model was unloaded")) {
  worker?.terminate();
  worker = null;
  endRequest?.(reason);
}

class GpuError extends Error {}

function runOnce(req: KittenRequest, onProgress?: Progress): Promise<{ data: Float32Array; sampling_rate: number }> {
  const w = worker ??= new Worker(new URL("./kitten-worker.ts", import.meta.url), { type: "module" });
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = () => { clearTimeout(timer); endRequest = null; w.onmessage = w.onerror = null; };
    const fail = (err: Error) => { settle(); stopKitten(); reject(err); };
    endRequest = err => { settle(); reject(err); };
    let onGpu = !req.forceWasm;
    const arm = () => {
      clearTimeout(timer);
      if (onGpu) timer = setTimeout(() => fail(new GpuError("the GPU stopped responding")), GPU_STALL_MS);
    };
    w.onmessage = ({ data: msg }: MessageEvent<KittenResponse>) => {
      if (msg.id !== req.id) return;
      if (msg.type === "progress") { arm(); onProgress?.(msg.pct, msg.msg); }
      else if (msg.type === "running") { onGpu = msg.device === "webgpu"; arm(); }
      else if (msg.type === "result") { settle(); resolve({ data: msg.audio, sampling_rate: msg.sampleRate }); }
      else fail(msg.gpuFailed ? new GpuError(msg.message) : new Error(msg.message));
    };
    w.onerror = (e) => fail(new Error(e.message || "The speech worker failed to start"));
    arm();
    w.postMessage(req);
  });
}

/**
 * Speak one piece of text; empty text only loads the model and voice. One call
 * at a time (getTts sees to that): the worker holds a single model and voice.
 */
export async function speakKitten(text: string, voice: KittenVoice, speed: number, onProgress?: Progress) {
  const model = voice.model === "pico" ? `pico-${voice.lang}` : "mini";
  if (model !== loaded) stopKitten();
  loaded = model;
  for (;;) {
    const device = (() => { try { return localStorage.getItem("convert-ai-device"); } catch { return null; } })();
    // Pico is fast enough on the CPU; Mini needs three times the memory on the GPU.
    const forceWasm = gpuBroken || device === "wasm" || voice.model === "pico" || isSmallDevice();
    try {
      return await runOnce({ id: ++nextId, text, voice, speed, forceWasm, cacheModels: getCachePref() === "yes" }, onProgress);
    } catch (err) {
      if (!(err instanceof GpuError) || forceWasm) throw err;
      console.warn("[Kitten TTS] GPU failed:", err.message);
      gpuBroken = true;
      onProgress?.(0, "GPU unavailable — continuing on CPU (slower but stable)…");
    }
  }
}
