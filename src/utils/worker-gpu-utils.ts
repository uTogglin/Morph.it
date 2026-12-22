/**
 * Shared helpers for the AI worker files.
 */

/** Detect WebGPU availability and return the device type. */
export async function detectDevice(forceDevice?: string): Promise<"webgpu" | "wasm"> {
  if (forceDevice === "wasm") return "wasm";
  const hasWebGPU = !forceDevice && "gpu" in navigator &&
    !!(await (navigator as any).gpu?.requestAdapter().catch(() => null));
  return hasWebGPU ? "webgpu" : "wasm";
}

/** True if the GPU can run fp16 models. */
export async function hasShaderF16(): Promise<boolean> {
  const adapter = await (navigator as any).gpu?.requestAdapter().catch(() => null);
  return !!adapter?.features.has("shader-f16");
}

/** Get the appropriate dtype based on device: "fp32" for WebGPU, "q8" for WASM. */
export function getDefaultDtype(device: "webgpu" | "wasm"): string {
  return device === "webgpu" ? "fp32" : "q8";
}

/**
 * Load Transformers.js with the user's caching choice applied.
 *
 * Every worker has its own copy of `env` and no localStorage, so the choice has
 * to be sent along with the load request or it is silently ignored.
 */
export async function loadTransformers(cacheModels: boolean) {
  const transformers = await import("@huggingface/transformers");
  transformers.env.useBrowserCache = cacheModels;
  transformers.env.useWasmCache = cacheModels;
  return transformers;
}

/** True for a failed download, where switching device would not help. */
export function isNetworkError(err: any): boolean {
  return /network|failed to fetch|load failed|timed? ?out/i.test(err?.message || String(err));
}
