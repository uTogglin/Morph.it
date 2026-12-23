/** The networks for background removal, and which of them this device can run. For the worker and the page. */
export type BgModel = "fast" | "detail";
export type BgDevice = "webgpu" | "wasm";
/**
 * Which network runs, largest first: 2 = BiRefNet, 1 = BiRefNet-lite,
 * 0 = Lumen Cutout, a BiRefNet-lite made small enough for phones.
 * The client steps down when a GPU can't manage one.
 */
export type BgTier = 0 | 1 | 2;

// Revisions are pinned: a re-upload must not silently change results.
const LUMEN = "https://huggingface.co/clickup/lumen-cutout-onnx/resolve/0c5f1faa44ba56cda40de872c7d8f65f974f46c2";
const BIREFNET = "https://huggingface.co/wonfy/BiRefNet-ONNX-webgpu/resolve/041c6b25157431ac09634955246726ea2614fd0f/onnx/model_fp16.onnx";
const BIREFNET_LITE = "https://huggingface.co/wonfy/BiRefNet_lite-ONNX-webgpu/resolve/c40eaa22fb1af9edcf75c7b79d25ed8a8e901140/onnx/model_fp16.onnx";

export interface ModelSpec {
  tier: BgTier;
  url: string;
  /** Size of the download */
  bytes: number;
  mean: number[];
  std: number[];
  /** Raw model output: logits, or a finished 0..1 matte. */
  output: "logits" | "matte";
  /** Steps the GPU runtime can't do, left to the processor. */
  onCpu?: string[];
}

// Takes plain 0..255 colours. Its first step is a smoothed resize, which WebGPU lacks.
const LUMEN_SPEC = { tier: 0 as const, mean: [0, 0, 0], std: [1 / 255, 1 / 255, 1 / 255], output: "matte" as const };
const LUMEN_GPU = { ...LUMEN_SPEC, url: `${LUMEN}/lumen_fp32.onnx`, bytes: 180201620, onCpu: ["node__upsample_bilinear2d_aa"] };
const LUMEN_CPU = { ...LUMEN_SPEC, url: `${LUMEN}/lumen_int8_matmul.onnx`, bytes: 97953868 };
const BIREFNET_SPEC = { mean: [0.485, 0.456, 0.406], std: [0.229, 0.224, 0.225], output: "logits" as const };

export interface Gpu { ok: boolean; f16: boolean; maxBuffer: number }

/**
 * BiRefNet needs a GPU with 16-bit shaders and room for its largest buffer.
 * Anything else runs Lumen Cutout, the only one that is practical on CPU.
 */
export function pickModel(model: BgModel, device: BgDevice, gpu: Gpu, maxTier: BgTier): ModelSpec {
  if (device === "webgpu" && gpu.f16) {
    const fits = (mb: number) => gpu.maxBuffer >= mb * 2 ** 20;
    if (model === "detail" && maxTier >= 2 && fits(512)) return { ...BIREFNET_SPEC, tier: 2, url: BIREFNET, bytes: 520175713 };
    if (maxTier >= 1 && fits(256)) return { ...BIREFNET_SPEC, tier: 1, url: BIREFNET_LITE, bytes: 123210389 };
  }
  // 8-bit is both the smallest download and the fastest option on CPU.
  return device === "webgpu" ? LUMEN_GPU : LUMEN_CPU;
}

export const NO_GPU: Gpu = { ok: false, f16: false, maxBuffer: 0 };
let gpuProbe: Promise<Gpu> | null = null;
export function probeGpu() {
  gpuProbe ??= (async () => {
    try {
      const adapter = await (navigator as any).gpu?.requestAdapter();
      if (!adapter) return NO_GPU;
      const { maxBufferSize, maxStorageBufferBindingSize } = adapter.limits;
      return { ok: true, f16: adapter.features.has("shader-f16"), maxBuffer: Math.min(maxBufferSize, maxStorageBufferBindingSize) };
    } catch {
      return NO_GPU;
    }
  })();
  return gpuProbe;
}
