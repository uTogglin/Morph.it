// Web Worker for Whisper STT — runs model loading and transcription off the main thread

import { detectDevice, hasShaderF16, isNetworkError, loadTransformers } from "./utils/worker-gpu-utils";

const ctx = self as unknown as Worker;

const pipelines: Map<string, any> = new Map();
/** Set while a recording is listened to; ends it early */
let interrupt: (() => void) | null = null;
let detectedDevice: "webgpu" | "wasm" | null = null;

const MODELS: Record<string, { id: string; label: string }> = {
  base: { id: "onnx-community/whisper-base", label: "Base" },
  small: { id: "onnx-community/whisper-small", label: "Small" },
  medium: { id: "onnx-community/whisper-medium-ONNX", label: "Medium" },
  "large-v3-turbo": { id: "onnx-community/whisper-large-v3-turbo", label: "Large V3 Turbo" },
};

async function getDevice(forceDevice?: string): Promise<"webgpu" | "wasm"> {
  if (detectedDevice && forceDevice !== "wasm") return detectedDevice;
  detectedDevice = await detectDevice(forceDevice);
  console.log(`[Whisper Worker] device=${detectedDevice}`);
  return detectedDevice;
}

async function getDtype(modelKey: string, device: "webgpu" | "wasm"): Promise<any> {
  if (device === "webgpu") {
    const f16 = await hasShaderF16();
    if (modelKey === "large-v3-turbo" || modelKey === "medium") {
      return { encoder_model: f16 ? "fp16" : "q4", decoder_model_merged: "q4" };
    }
    // fp16 gives the same text as fp32 for half the download.
    return f16 ? "fp16" : "fp32";
  }
  if (modelKey === "large-v3-turbo") return "q4";
  return "q8";
}

type Chunk = { text: string; timestamp: [number, number | null] };

/**
 * Transcribe audio of any length in 30 s windows, each starting where the last
 * complete segment ended.
 *
 * The pipeline's own `chunk_length_s` uses overlapping windows and guesses how
 * to stitch the text, which repeats or drops sentences at the joins.
 */
async function transcribeWindows(pipe: any, audio: Float32Array, opts: any, stopped: () => boolean): Promise<Chunk[]> {
  const RATE = 16000, WINDOW = 30, MIN_STEP = 5; // Hz, seconds, seconds
  const duration = audio.length / RATE;
  const out: Chunk[] = [];

  for (let start = 0; start < duration;) {
    await new Promise((resolve) => setTimeout(resolve)); // lets a "cancel" in
    if (stopped()) break;
    const end = Math.min(start + WINDOW, duration);
    // Copy: the pipeline must not see (or transfer) the rest of the recording.
    const result = await pipe(audio.slice(Math.round(start * RATE), Math.round(end * RATE)), opts);
    const segments: Chunk[] = (result.chunks || []).filter((c: Chunk) => c.text.trim());
    let next = end;

    if (end < duration && segments.length) {
      const last = segments[segments.length - 1];
      if (segments.length > 1 && last.timestamp[0] >= MIN_STEP) {
        // The last segment may be cut off by the window, so redo it in the next one.
        segments.pop();
        next = start + last.timestamp[0];
      } else {
        next = Math.min(end, start + Math.max(last.timestamp[1] ?? WINDOW, MIN_STEP));
      }
    }
    for (const { text, timestamp: [from, to] } of segments) {
      out.push({ text, timestamp: [start + from, to === null ? null : Math.min(start + to, duration)] });
    }
    start = next;
    ctx.postMessage({ type: "progress", pct: 55 + Math.round((start / duration) * 35), msg: "Transcribing..." });
  }
  return out;
}

ctx.onmessage = async (e: MessageEvent) => {
  const { type } = e.data;

  if (type === "cancel") { interrupt?.(); return; }

  if (type === "load") {
    const { modelKey } = e.data;
    const cfg = MODELS[modelKey];
    if (!cfg) { ctx.postMessage({ type: "error", message: `Unknown model: ${modelKey}` }); return; }
    if (pipelines.has(modelKey)) { ctx.postMessage({ type: "loaded", device: detectedDevice }); return; }

    try {
      const { pipeline } = await loadTransformers(e.data.cacheModels);
      const device = await getDevice(e.data.forceDevice);
      const dtype = await getDtype(modelKey, device);
      const dtypeLabel = typeof dtype === "string" ? dtype : "mixed";
      ctx.postMessage({ type: "progress", pct: 10, msg: `Loading ${cfg.label} model (${device}, ${dtypeLabel})...` });

      const fileProgress: Map<string, { loaded: number; total: number }> = new Map();
      let fromCache = true;
      let lastCall = 0;

      const pipe = await pipeline("automatic-speech-recognition", cfg.id, {
        dtype,
        device: device as any,
        progress_callback: (info: any) => {
          if (info.status === "progress" && typeof info.progress === "number") {
            const fname = info.file || "";
            if (info.loaded && info.total) {
              fileProgress.set(fname, { loaded: info.loaded, total: info.total });
              if (info.loaded < info.total * 0.95) fromCache = false;
            }
            const now = performance.now();
            if (now - lastCall < 200) return;
            lastCall = now;
            let totalLoaded = 0, totalSize = 0;
            for (const fp of fileProgress.values()) { totalLoaded += fp.loaded; totalSize += fp.total; }
            const overallPct = totalSize > 0 ? totalLoaded / totalSize : 0;
            const pct = Math.round(10 + overallPct * 40);
            const loaded = (totalLoaded / 1024 / 1024).toFixed(0);
            const total = (totalSize / 1024 / 1024).toFixed(0);
            const action = fromCache ? "Loading" : "Downloading";
            ctx.postMessage({ type: "progress", pct, msg: `${action} ${cfg.label} model — ${loaded} / ${total} MB` });
          } else if (info.status === "ready") {
            console.log(`[Whisper Worker] Model ${cfg.label} ready (${device}, ${dtypeLabel})`);
            ctx.postMessage({ type: "progress", pct: 50, msg: `${cfg.label} model loaded!` });
          }
        },
      });

      pipelines.set(modelKey, pipe);
      ctx.postMessage({ type: "loaded", device: detectedDevice });
    } catch (err: any) {
      const gpuFailed = detectedDevice === "webgpu" && !isNetworkError(err);
      ctx.postMessage({ type: "error", gpuFailed, message: err?.message || "Failed to load Whisper model" });
    }
    return;
  }

  if (type === "transcribe") {
    const { modelKey, audioData, options } = e.data;
    const pipe = pipelines.get(modelKey);
    if (!pipe) { ctx.postMessage({ type: "error", message: "Model not loaded" }); return; }

    try {
      ctx.postMessage({ type: "progress", pct: 55, msg: "Transcribing..." });

      // Report each token (at most once a second) so the page can tell a long
      // recording from a hung GPU.
      const { BaseStreamer, InterruptableStoppingCriteria } = await import("@huggingface/transformers");
      let lastBeat = 0;
      const streamer = new (class extends BaseStreamer {
        put() {
          const now = performance.now();
          if (now - lastBeat < 1000) return;
          lastBeat = now;
          ctx.postMessage({ type: "alive" });
        }
        end() {}
      })();

      let stopped = false;
      const stopping = new InterruptableStoppingCriteria();
      interrupt = () => { stopped = true; stopping.interrupt(); };

      const pipelineOpts: any = {
        streamer,
        stopping_criteria: stopping,
        return_timestamps: true,
      };
      if (options?.language) {
        pipelineOpts.language = options.language;
        pipelineOpts.task = "transcribe";
      }

      const chunks = await transcribeWindows(pipe, audioData, pipelineOpts, () => stopped);

      ctx.postMessage({ type: "progress", pct: 90, msg: "Formatting subtitles..." });
      ctx.postMessage({ type: "result", chunks, text: chunks.map((c) => c.text).join("") });
    } catch (err: any) {
      ctx.postMessage({ type: "error", gpuFailed: detectedDevice === "webgpu", message: err?.message || "Transcription failed" });
    } finally {
      interrupt = null;
    }
    return;
  }
};
