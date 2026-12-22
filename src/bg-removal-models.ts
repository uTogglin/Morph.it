/** The networks for background removal, and which of them this device can run. For the worker and the page. */
export type BgModel = "fast" | "detail";
export type BgDevice = "webgpu" | "wasm";
/**
 * Which network runs, largest first: 2 = BiRefNet, 1 = BiRefNet-lite,
 * 0 = RMBG-1.4. The client steps down when a GPU can't manage one.
 */
export type BgTier = 0 | 1 | 2;

// Revisions are pinned: a re-upload must not silently change results.
const RMBG = "https://huggingface.co/briaai/RMBG-1.4/resolve/da1d078376e6691105a5530a374a010627fc60b5/onnx";
const BIREFNET = "https://huggingface.co/wonfy/BiRefNet-ONNX-webgpu/resolve/041c6b25157431ac09634955246726ea2614fd0f/onnx/model_fp16.onnx";
const BIREFNET_LITE = "https://huggingface.co/wonfy/BiRefNet_lite-ONNX-webgpu/resolve/c40eaa22fb1af9edcf75c7b79d25ed8a8e901140/onnx/model_fp16.onnx";

export interface ModelSpec {
  tier: BgTier;
  url: string;
  /** Size of the download */
  bytes: number;
  mean: number[];
  std: number[];
  /** Raw model output: logits, or a 0..1 map that needs stretching to full range. */
  output: "logits" | "minmax";
}

const RMBG_SPEC = { tier: 0 as const, mean: [0.5, 0.5, 0.5], std: [1, 1, 1], output: "minmax" as const };
const BIREFNET_SPEC = { mean: [0.485, 0.456, 0.406], std: [0.229, 0.224, 0.225], output: "logits" as const };

export interface Gpu { ok: boolean; f16: boolean; maxBuffer: number }

/**
 * BiRefNet needs a GPU with 16-bit shaders and room for its largest buffer.
 * Anything else runs RMBG-1.4, the only one that is practical on CPU.
 */
export function pickModel(model: BgModel, device: BgDevice, gpu: Gpu, maxTier: BgTier): ModelSpec {
  if (device === "webgpu" && gpu.f16) {
    const fits = (mb: number) => gpu.maxBuffer >= mb * 2 ** 20;
    if (model === "detail" && maxTier >= 2 && fits(512)) return { ...BIREFNET_SPEC, tier: 2, url: BIREFNET, bytes: 520175713 };
    if (maxTier >= 1 && fits(256)) return { ...BIREFNET_SPEC, tier: 1, url: BIREFNET_LITE, bytes: 123210389 };
    return { ...RMBG_SPEC, url: `${RMBG}/model_fp16.onnx`, bytes: 88217533 };
  }
  // 8-bit is both the smallest download and the fastest option on CPU.
  return device === "webgpu"
    ? { ...RMBG_SPEC, url: `${RMBG}/model.onnx`, bytes: 176153355 }
    : { ...RMBG_SPEC, url: `${RMBG}/model_quantized.onnx`, bytes: 44403226 };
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
