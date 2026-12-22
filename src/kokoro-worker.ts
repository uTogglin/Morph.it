// Web Worker for Kokoro TTS — runs model loading and inference off the main thread
//
// One worker holds one model on one device. After a GPU failure ONNX Runtime
// can't be trusted in the same worker: Transformers.js queues every session call
// on a single promise chain, so one rejected or hung call blocks all later ones,
// CPU included. The worker therefore only reports `gpuFailed`, and speech-tool.ts
// starts a fresh one.

import { detectDevice, getDefaultDtype, isNetworkError, loadTransformers } from "./utils/worker-gpu-utils";

const ctx = self as unknown as Worker;

const MODEL_ID = "onnx-community/Kokoro-82M-v1.0-ONNX";

// The WebGPU LSTM kernel is about 5x slower than the CPU one for this model, so
// keep these nodes on the CPU. Names come from the ONNX graph; if they ever
// change, generation still works, only slower.
const LSTM_NODES = [
  "/encoder/predictor/lstm/LSTM",
  "/encoder/predictor/text_encoder/lstms.0/LSTM",
  "/encoder/predictor/text_encoder/lstms.2/LSTM",
  "/encoder/predictor/text_encoder/lstms.4/LSTM",
  "/encoder/shared/LSTM",
  "/encoder/text_encoder/lstm/LSTM",
];

let model: any = null;
let device: "webgpu" | "wasm" = "wasm";

// When the GPU device is lost, pending GPUBuffer.mapAsync() calls can reject in
// a detached promise that generate() never sees. Report that as a GPU failure
// instead of leaving the caller waiting.
(self as any).addEventListener("unhandledrejection", (ev: any) => {
  const msg = ev.reason?.message || String(ev.reason);
  if (device !== "webgpu" || !/external instance|device.*lost|lost.*device|gpubuffer|mapasync|webgpu|gpu device/i.test(msg)) return;
  ev.preventDefault();
  ctx.postMessage({ type: "error", gpuFailed: true, message: msg });
});

/**
 * kokoro-js always stores voice files in its own "kokoro-voices" cache. Follow
 * the user's caching choice instead, and use the cache that the app's storage
 * stats and "clear" button know about.
 */
function applyVoiceCachePolicy(cacheModels: boolean, cacheKey: string) {
  if (typeof caches === "undefined") return;
  const open = CacheStorage.prototype.open;
  caches.open = (name: string) => {
    if (name !== "kokoro-voices") return open.call(caches, name);
    return cacheModels ? open.call(caches, cacheKey) : Promise.reject(new Error("model caching is off"));
  };
}

async function loadKokoro(cacheModels: boolean): Promise<any> {
  const { env, AutoTokenizer, StyleTextToSpeech2Model } = await loadTransformers(cacheModels);
  applyVoiceCachePolicy(cacheModels, env.cacheKey);
  const { KokoroTTS } = await import("kokoro-js");

  const dtype = getDefaultDtype(device);
  console.log(`[Kokoro Worker] device=${device}, dtype=${dtype}`);
  ctx.postMessage({ type: "progress", pct: 0, msg: `Loading Kokoro model (${device})...` });

  let lastUpdate = 0;
  const progress_callback = (info: any) => {
    if (info.status !== "progress" || typeof info.progress !== "number") return;
    const now = performance.now();
    if (now - lastUpdate < 200) return;
    lastUpdate = now;
    const loaded = info.loaded ? (info.loaded / 1024 / 1024).toFixed(0) : "";
    const total = info.total ? (info.total / 1024 / 1024).toFixed(0) : "";
    const sizeInfo = loaded && total ? ` — ${loaded} / ${total} MB` : "";
    ctx.postMessage({ type: "progress", pct: Math.round(info.progress), msg: `Downloading Kokoro model${sizeInfo}` });
  };
  const session_options = device === "webgpu"
    ? { executionProviders: [{ name: "webgpu", forceCpuNodeNames: LSTM_NODES }] }
    : {};

  // A network blip shouldn't be fatal, so retry the download with backoff.
  const MAX_ATTEMPTS = 3;
  for (let attempt = 1; ; attempt++) {
    try {
      const [net, tokenizer] = await Promise.all([
        StyleTextToSpeech2Model.from_pretrained(MODEL_ID, { dtype: dtype as any, device, session_options, progress_callback }),
        AutoTokenizer.from_pretrained(MODEL_ID, { progress_callback }),
      ]);
      console.log("[Kokoro Worker] Model loaded");
      return new KokoroTTS(net as any, tokenizer);
    } catch (err) {
      if (attempt >= MAX_ATTEMPTS || !isNetworkError(err)) throw err;
      ctx.postMessage({ type: "progress", pct: 0, msg: `Download failed — retrying (${attempt + 1}/${MAX_ATTEMPTS})…` });
      await new Promise((r) => setTimeout(r, 1500 * attempt));
    }
  }
}

ctx.onmessage = async (e: MessageEvent) => {
  const { type } = e.data;

  if (type === "init") {
    try {
      device = await detectDevice(e.data.forceDevice);
      model = await loadKokoro(e.data.cacheModels);
      ctx.postMessage({ type: "ready", device });
    } catch (err: any) {
      const network = isNetworkError(err);
      ctx.postMessage({
        type: "error",
        gpuFailed: device === "webgpu" && !network,
        message: network
          ? "Network error downloading the TTS model. Check your connection and try again."
          : err?.message || "Failed to load Kokoro model",
      });
    }
    return;
  }

  if (type === "generate") {
    const { id, text, voice, speed } = e.data;
    let gpuFailed = false;
    try {
      if (!model) throw new Error("Model not loaded");
      const result = await model.generate(text, { voice, speed }).catch((err: any) => {
        gpuFailed = device === "webgpu" && !isNetworkError(err);
        throw err;
      });

      const data: Float32Array = result?.data ?? result?.audio;
      if (!data || !(data instanceof Float32Array) || data.length === 0) {
        throw new Error("TTS generated empty audio. Try shorter text or a different voice.");
      }
      const sampleRate = result.sampling_rate || 24000;
      // Clone before transferring so the model's internal buffer is not detached
      const cloned = new Float32Array(data);
      ctx.postMessage({ type: "result", id, audio: cloned, sampleRate }, [cloned.buffer]);
    } catch (err: any) {
      ctx.postMessage({ type: "error", id, gpuFailed, message: err?.message || "Generation failed" });
    }
    return;
  }
};
