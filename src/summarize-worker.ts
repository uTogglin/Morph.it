// Web Worker for BART/DistilBART summarization inference

import { detectDevice, getDefaultDtype, isNetworkError, loadTransformers } from "./utils/worker-gpu-utils";

const ctx = self as unknown as Worker;

const MODELS: Record<string, { id: string; label: string }> = {
  "distilbart-6-6":  { id: "Xenova/distilbart-cnn-6-6",  label: "DistilBART 6-6" },
  "distilbart-12-6": { id: "Xenova/distilbart-cnn-12-6", label: "DistilBART 12-6" },
  "bart-large-cnn":  { id: "Xenova/bart-large-cnn",      label: "BART Large CNN" },
};

let summarizer: any = null;
let loadedModelKey: string | null = null;
let device: "webgpu" | "wasm" = "wasm";
/** Ends the text that is being summarized */
let interrupt: (() => void) | null = null;

ctx.onmessage = async (e: MessageEvent) => {
  const { type } = e.data;

  if (type === "cancel") { interrupt?.(); return; }

  if (type === "load") {
    const { modelKey } = e.data;
    const modelInfo = MODELS[modelKey] || MODELS["distilbart-12-6"];

    // If model changed, discard old pipeline
    if (summarizer && loadedModelKey !== modelKey) {
      summarizer = null;
    }
    if (summarizer) { ctx.postMessage({ type: "loaded" }); return; }

    try {
      const { pipeline } = await loadTransformers(e.data.cacheModels);

      device = await detectDevice(e.data.forceDevice);
      const dtype = getDefaultDtype(device);

      console.log(`[Summarize Worker] device=${device}, dtype=${dtype}`);
      ctx.postMessage({ type: "progress", loaded: 0, total: 0, downloading: false });

      // The model comes in several files; the progress is that of all of them together
      const files = new Map<string, { loaded: number; total: number }>();
      let lastUpdate = 0, downloading = false;
      // Transformers.js v4 dropped the "summarization" alias of this pipeline
      summarizer = await pipeline("text2text-generation", modelInfo.id, {
        device,
        dtype,
        progress_callback: (info: any) => {
          if (info.status !== "progress" || !info.loaded || !info.total) return;
          files.set(info.file ?? "", { loaded: info.loaded, total: info.total });
          // What is kept on this device arrives in one piece
          if (info.loaded < info.total * 0.95) downloading = true;
          const now = performance.now();
          if (now - lastUpdate < 200) return;
          lastUpdate = now;
          let loaded = 0, total = 0;
          for (const f of files.values()) { loaded += f.loaded; total += f.total; }
          ctx.postMessage({ type: "progress", loaded, total, downloading });
        },
      } as any);

      loadedModelKey = modelKey;
      console.log(`[Summarize Worker] ${modelInfo.label} loaded (${device})`);
      ctx.postMessage({ type: "loaded" });
    } catch (err: any) {
      summarizer = null;
      const network = isNetworkError(err);
      ctx.postMessage({ type: "error", network, gpuFailed: device === "webgpu" && !network, message: err?.message || "Failed to load summarization model" });
    }
    return;
  }

  if (type === "summarize") {
    const { text, maxLength, minLength } = e.data;
    if (!summarizer) { ctx.postMessage({ type: "error", message: "Model not loaded" }); return; }

    try {
      const { InterruptableStoppingCriteria } = await import("@huggingface/transformers");
      const stopping = new InterruptableStoppingCriteria();
      interrupt = () => stopping.interrupt();
      const result = await summarizer(text, { max_length: maxLength, min_length: minLength, stopping_criteria: stopping });
      ctx.postMessage({ type: "result", summary: result[0].generated_text });
    } catch (err: any) {
      ctx.postMessage({ type: "error", gpuFailed: device === "webgpu", message: err?.message || "Summarization failed" });
    } finally {
      interrupt = null;
    }
    return;
  }
};
