// Web Worker for local background removal: decoding, inference and compositing
// all happen here so the page never freezes. The session is created once and
// reused for every image until the worker is terminated.

import * as ort from "onnxruntime-web/webgpu";
import { fetchModel } from "./utils/fetch-model.ts";
import { compositeCutout } from "./utils/cutout.ts";

export type BgModel = "fast" | "detail";
export type BgDevice = "webgpu" | "wasm";

export interface BgRequest {
  id: number;
  bytes: Uint8Array;
  mime: string;
  model: BgModel;
  /** Recover text/graphics the model dropped, on flat backgrounds only. */
  keepGraphics: boolean;
  forceWasm: boolean;
  cacheModels: boolean;
}

export type BgResponse =
  | { type: "progress"; id: number; msg: string }
  | { type: "running"; id: number; device: BgDevice }
  | { type: "result"; id: number; png: Uint8Array; device: BgDevice; model: BgModel }
  | { type: "error"; id: number; message: string; stage: "decode" | "download" | "inference"; device: BgDevice };

const ctx = self as unknown as Worker;

// Same mirror the package version resolves to, so JS glue and WASM always match.
ort.env.wasm.wasmPaths = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ort.env.versions.web}/dist/`;

const SIZE = 1024;

// Revisions are pinned: a re-upload must not silently change results.
const RMBG = "https://huggingface.co/briaai/RMBG-1.4/resolve/da1d078376e6691105a5530a374a010627fc60b5/onnx";
const BIREFNET = "https://huggingface.co/runes/birefnet-lite-webgpu/resolve/d553b221039609f1ab170e3c2e651b59f363c98a";

interface ModelSpec {
  url: string;
  mean: number[];
  std: number[];
  /** Raw model output: logits, or a 0..1 map that needs stretching to full range. */
  output: "logits" | "minmax";
}

const RMBG_NORM = { mean: [0.5, 0.5, 0.5], std: [1, 1, 1], output: "minmax" as const };

/**
 * "detail" needs a GPU with 16-bit shaders: its 1024px decoder exceeds the WASM
 * heap. Anything else runs the fast model.
 */
function pickModel(model: BgModel, device: BgDevice, f16: boolean): { model: BgModel; spec: ModelSpec } {
  if (device === "webgpu" && f16) {
    if (model === "detail") {
      return {
        model,
        spec: {
          url: `${BIREFNET}/birefnet_lite_webgpu_fp16.onnx`,
          mean: [0.485, 0.456, 0.406], std: [0.229, 0.224, 0.225], output: "logits",
        },
      };
    }
    return { model: "fast", spec: { ...RMBG_NORM, url: `${RMBG}/model_fp16.onnx` } };
  }
  // 8-bit is both the smallest download and the fastest option on CPU.
  const file = device === "webgpu" ? "model.onnx" : "model_quantized.onnx";
  return { model: "fast", spec: { ...RMBG_NORM, url: `${RMBG}/${file}` } };
}

let gpuProbe: Promise<{ ok: boolean; f16: boolean }> | null = null;
function probeGpu() {
  gpuProbe ??= (async () => {
    try {
      const adapter = await (navigator as any).gpu?.requestAdapter();
      return { ok: !!adapter, f16: !!adapter?.features.has("shader-f16") };
    } catch {
      return { ok: false, f16: false };
    }
  })();
  return gpuProbe;
}

let session: ort.InferenceSession | null = null;
let sessionKey = "";

class StageError extends Error {
  stage: "decode" | "download" | "inference";
  constructor(stage: StageError["stage"], message: string) {
    super(message);
    this.stage = stage;
  }
}

async function getSession(spec: ModelSpec, device: BgDevice, req: BgRequest): Promise<ort.InferenceSession> {
  const key = `${device}|${spec.url}`;
  if (session && sessionKey === key) return session;
  if (session) {
    await session.release().catch(() => {});
    session = null;
  }

  let bytes: Uint8Array;
  try {
    bytes = await fetchModel(spec.url, req.cacheModels, (loaded, total) => {
      const mb = (n: number) => (n / 1048576).toFixed(0);
      post({ type: "progress", id: req.id, msg: `Downloading model: ${mb(loaded)}${total ? ` / ${mb(total)}` : ""} MB` });
    });
  } catch (err: any) {
    throw new StageError("download", `Could not download the background removal model (${err?.message || err}).`);
  }

  post({ type: "progress", id: req.id, msg: device === "webgpu" ? "Preparing model on GPU…" : "Preparing model on CPU…" });
  session = await ort.InferenceSession.create(bytes, { executionProviders: [device] });
  sessionKey = key;
  return session;
}

/** Resize to the model input over white, so transparent pixels don't read as black. */
function toInputTensor(bitmap: ImageBitmap, spec: ModelSpec): ort.Tensor {
  const canvas = new OffscreenCanvas(SIZE, SIZE);
  const c = canvas.getContext("2d", { willReadFrequently: true })!;
  c.fillStyle = "#fff";
  c.fillRect(0, 0, SIZE, SIZE);
  c.imageSmoothingQuality = "high";
  c.drawImage(bitmap, 0, 0, SIZE, SIZE);
  const px = c.getImageData(0, 0, SIZE, SIZE).data;

  const n = SIZE * SIZE;
  const data = new Float32Array(3 * n);
  for (let ch = 0; ch < 3; ch++) {
    const mean = spec.mean[ch], std = spec.std[ch], offset = ch * n;
    for (let i = 0; i < n; i++) data[offset + i] = (px[i * 4 + ch] / 255 - mean) / std;
  }
  return new ort.Tensor("float32", data, [1, 3, SIZE, SIZE]);
}

/** Turn raw model output into an 8-bit matte. */
function toMatte(raw: Float32Array, output: ModelSpec["output"]): Uint8ClampedArray {
  const matte = new Uint8ClampedArray(raw.length);
  let min = Infinity, max = -Infinity;
  for (let i = 0; i < raw.length; i++) {
    const v = raw[i];
    if (Number.isNaN(v)) throw new Error("Model produced invalid output.");
    if (v < min) min = v;
    if (v > max) max = v;
  }
  if (output === "logits") {
    for (let i = 0; i < raw.length; i++) matte[i] = 255 / (1 + Math.exp(-raw[i]));
    return matte;
  }
  // Stretching a map with no confident pixel would only amplify noise.
  const stretch = max > 0.1 && max - min > 1e-6;
  const lo = stretch ? min : 0, range = stretch ? max - min : 1;
  for (let i = 0; i < raw.length; i++) matte[i] = ((raw[i] - lo) / range) * 255;
  return matte;
}

async function removeBackground(req: BgRequest, device: BgDevice, f16: boolean) {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(new Blob([req.bytes as BlobPart], { type: req.mime }));
  } catch {
    throw new StageError("decode", "This image could not be decoded by the browser.");
  }

  try {
    const { model, spec } = pickModel(req.model, device, f16);
    const sess = await getSession(spec, device, req);
    post({ type: "running", id: req.id, device });

    const input = toInputTensor(bitmap, spec);
    const results = await sess.run({ [sess.inputNames[0]]: input });
    const out = results[sess.outputNames[0]];
    const matte = toMatte((await out.getData()) as Float32Array, spec.output);
    for (const t of Object.values(results)) t.dispose();
    input.dispose();

    const canvas = compositeCutout(bitmap, matte, SIZE, req.keepGraphics);
    const blob = await canvas.convertToBlob({ type: "image/png" });
    return { png: new Uint8Array(await blob.arrayBuffer()), model };
  } finally {
    bitmap.close();
  }
}

function post(msg: BgResponse, transfer: Transferable[] = []) {
  ctx.postMessage(msg, transfer);
}

ctx.onmessage = async (e: MessageEvent<BgRequest>) => {
  const req = e.data;
  let device: BgDevice = "wasm";
  try {
    const gpu = req.forceWasm ? { ok: false, f16: false } : await probeGpu();
    device = gpu.ok ? "webgpu" : "wasm";
    const { png, model } = await removeBackground(req, device, gpu.f16);
    post({ type: "result", id: req.id, png, device, model }, [png.buffer]);
  } catch (err: any) {
    post({
      type: "error", id: req.id, device,
      message: err?.message || String(err),
      stage: err instanceof StageError ? err.stage : "inference",
    });
  }
};
