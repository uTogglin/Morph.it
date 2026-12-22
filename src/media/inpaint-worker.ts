/**
 * Fills painted-over places with what could be behind them, away from the page.
 * Only the surroundings of the paint are worked on, so the rest of the picture stays exactly as it was.
 */
import * as ort from "onnxruntime-web/webgpu";
import { fetchModel } from "../utils/fetch-model.ts";
import { applyGaussianBlur } from "./blur.ts";

export type FillModel = "migan" | "lama";
export interface FillRequest {
  id: number;
  file: Blob;
  /** Painted where the alpha is above 30; its size may differ from the picture's */
  mask: ImageData;
  model: FillModel;
  /** Soften the edges of the paint */
  soften: boolean;
  forceCpu: boolean;
  cacheModels: boolean;
}
export type FillResponse =
  | { type: "download"; id: number; loaded: number; total: number }
  | { type: "running"; id: number }
  | { type: "result"; id: number; file: Blob }
  | { type: "error"; id: number; message: string };

const URLS: Record<FillModel, string> = {
  migan: "https://huggingface.co/andraniksargsyan/migan/resolve/main/migan_pipeline_v2.onnx",
  lama: "https://huggingface.co/Carve/LaMa-ONNX/resolve/main/lama_fp32.onnx",
};

// Derived from the installed version so the JS glue and WASM can't drift apart
ort.env.wasm.wasmPaths = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ort.env.versions.web}/dist/`;

/**
 * MI-GAN's mask bounding-box and blending reductions. The WebGPU runtime miscomputes them for many
 * image sizes, which garbles the filled area, so they run on the CPU. The network
 * itself stays on the GPU.
 */
const MIGAN_CPU_NODES = ([["/ReduceMax", 12], ["/ReduceMin", 8], ["/ReduceSum", 2], ["/ReduceMean", 2]] as const)
  .flatMap(([name, count]) => Array.from({ length: count }, (_, i) => i ? `${name}_${i}` : name));

const post = (message: FillResponse) => postMessage(message);

let session: ort.InferenceSession | null = null;
let sessionKey = "";
let gpuBroken = false;

async function getSession(r: FillRequest, onGpu: boolean) {
  const key = `${r.model}|${onGpu}`;
  if (session && sessionKey === key) return session;
  await session?.release().catch(() => {});
  session = null;
  const bytes = await fetchModel(URLS[r.model], r.cacheModels, (loaded, total) => post({ type: "download", id: r.id, loaded, total }))
    .catch(err => { throw new Error(`The tool could not be downloaded (${err?.message || err}).`); });
  post({ type: "running", id: r.id });
  const providers: any[] = ["wasm"];
  if (onGpu) providers.unshift({ name: "webgpu", forceCpuNodeNames: MIGAN_CPU_NODES });
  session = await ort.InferenceSession.create(bytes, { executionProviders: providers });
  sessionKey = key;
  return session;
}

function canvasOf(width: number, height: number) {
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("The browser ran out of memory for this picture.");
  return ctx;
}

/** Any size, 8 bits in and out; it blends its own edges */
async function fillMigan(session: ort.InferenceSession, image: ImageData, mask: ImageData): Promise<ImageData> {
  const { width: W, height: H } = image, size = W * H;
  const picture = new Uint8Array(3 * size), known = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    for (let c = 0; c < 3; c++) picture[c * size + i] = image.data[i * 4 + c];
    known[i] = mask.data[i * 4 + 3] > 30 ? 0 : 255;
  }
  const results = await session.run({
    [session.inputNames[0]]: new ort.Tensor("uint8", picture, [1, 3, H, W]),
    [session.inputNames[1]]: new ort.Tensor("uint8", known, [1, 1, H, W]),
  });
  const filled = results[session.outputNames[0]].data as Uint8Array | Float32Array;
  const out = new ImageData(new Uint8ClampedArray(image.data), W, H); // keeps the transparency
  for (let i = 0; i < size; i++) for (let c = 0; c < 3; c++) out.data[i * 4 + c] = filled[c * size + i];
  return out;
}

/** Always 512 x 512, so the result is laid into the original where it was painted */
async function fillLama(session: ort.InferenceSession, image: ImageData, mask: ImageData, soften: boolean): Promise<ImageData> {
  const S = 512, size = S * S, { width: W, height: H } = image;
  const source = canvasOf(W, H), small = canvasOf(S, S);
  source.putImageData(image, 0, 0);
  small.drawImage(source.canvas, 0, 0, S, S);
  const px = small.getImageData(0, 0, S, S).data;
  source.putImageData(mask, 0, 0);
  small.clearRect(0, 0, S, S);
  small.drawImage(source.canvas, 0, 0, S, S);
  const paint = small.getImageData(0, 0, S, S);
  if (soften) applyGaussianBlur(paint, S, S, 5);

  const hole = new Float32Array(size), picture = new Float32Array(3 * size);
  for (let i = 0; i < size; i++) {
    hole[i] = paint.data[i * 4 + 3] > 30 ? 1 : 0;
    // The network expects nothing where it has to fill
    for (let c = 0; c < 3; c++) picture[c * size + i] = hole[i] ? 0 : px[i * 4 + c] / 255;
  }
  const { inputNames } = session;
  const results = await session.run({
    [inputNames.find(n => n.includes("image")) ?? inputNames[0]]: new ort.Tensor("float32", picture, [1, 3, S, S]),
    [inputNames.find(n => n.includes("mask")) ?? inputNames[1]]: new ort.Tensor("float32", hole, [1, 1, S, S]),
  });
  const filled = results[session.outputNames[0]].data as Float32Array;
  // Either 0 to 255 or 0 to 1
  let max = 0;
  for (const v of filled) if (v > max) max = v;
  const scale = max > 2 ? 1 : 255;
  const result = new ImageData(S, S);
  for (let i = 0; i < size; i++) {
    for (let c = 0; c < 3; c++) result.data[i * 4 + c] = Math.round(filled[c * size + i] * scale);
    result.data[i * 4 + 3] = 255;
  }
  small.putImageData(result, 0, 0);
  source.clearRect(0, 0, W, H);
  source.drawImage(small.canvas, 0, 0, W, H);
  const large = source.getImageData(0, 0, W, H).data;
  const out = new ImageData(new Uint8ClampedArray(image.data), W, H);
  for (let i = 0; i < W * H; i++) {
    const a = mask.data[i * 4 + 3] / 255;
    if (a > .01) for (let c = 0; c < 3; c++) out.data[i * 4 + c] = Math.round(image.data[i * 4 + c] * (1 - a) + large[i * 4 + c] * a);
  }
  return out;
}

async function fill(r: FillRequest): Promise<Blob> {
  const { mask } = r;
  if (r.soften) applyGaussianBlur(mask, mask.width, mask.height, 3);
  let left = mask.width, top = mask.height, right = -1, bottom = -1;
  for (let y = 0; y < mask.height; y++) for (let x = 0; x < mask.width; x++) {
    if (!mask.data[(y * mask.width + x) * 4 + 3]) continue;
    if (x < left) left = x;
    if (x > right) right = x;
    if (y < top) top = y;
    bottom = y;
  }
  if (right < 0) throw new Error("Paint over something first.");

  const bitmap = await createImageBitmap(r.file).catch(() => { throw new Error("This picture could not be read."); });
  const { width, height } = bitmap;
  const full = canvasOf(width, height);
  full.drawImage(bitmap, 0, 0);
  bitmap.close();
  // It fills from what surrounds the paint, so it needs some of it
  const sx = width / mask.width, sy = height / mask.height;
  const mx = Math.max(256, (right - left + 1) * sx), my = Math.max(256, (bottom - top + 1) * sy);
  const x = Math.max(0, Math.floor(left * sx - mx)), y = Math.max(0, Math.floor(top * sy - my));
  const w = Math.min(width, Math.ceil((right + 1) * sx + mx)) - x, h = Math.min(height, Math.ceil((bottom + 1) * sy + my)) - y;
  const paint = canvasOf(mask.width, mask.height), crop = canvasOf(w, h);
  paint.putImageData(mask, 0, 0);
  crop.imageSmoothingQuality = "high";
  crop.drawImage(paint.canvas, -x, -y, width, height);
  const image = full.getImageData(x, y, w, h), hole = crop.getImageData(0, 0, w, h);

  const run = async (onGpu: boolean) => {
    const session = await getSession(r, onGpu);
    post({ type: "running", id: r.id });
    return r.model === "lama" ? fillLama(session, image, hole, r.soften) : fillMigan(session, image, hole);
  };
  // LaMa's Fourier convolutions don't work with WebGPU
  const onGpu = r.model !== "lama" && !r.forceCpu && !gpuBroken && !!(navigator as any).gpu;
  const filled = await run(onGpu).catch(err => {
    if (!onGpu || !session) throw err;
    console.warn("[Object removal] The GPU failed, trying the CPU:", err);
    gpuBroken = true;
    return run(false);
  });
  full.putImageData(filled, x, y);
  return full.canvas.convertToBlob({ type: "image/png" });
}

self.onmessage = async ({ data }: MessageEvent<FillRequest>) => {
  try {
    post({ type: "result", id: data.id, file: await fill(data) });
  } catch (err) {
    post({ type: "error", id: data.id, message: (err as Error)?.message || String(err) });
  }
};
