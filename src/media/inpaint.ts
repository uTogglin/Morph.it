import { cachedFetch } from "../cached-fetch.js";
import { settings } from "../settings/store.ts";

/** Inpainting session state */
let inpaintSession: any = null;
let inpaintSessionModel: string = "";

/** Inpainting model URLs */
const MIGAN_MODEL_URL = "https://huggingface.co/andraniksargsyan/migan/resolve/main/migan_pipeline_v2.onnx";
const LAMA_MODEL_URL = "https://huggingface.co/Carve/LaMa-ONNX/resolve/main/lama_fp32.onnx";

/**
 * MI-GAN's mask bounding-box and blending reductions. The WebGPU runtime miscomputes them for many
 * image sizes, which garbles the filled area, so they run on the CPU. The network
 * itself stays on the GPU.
 */
const MIGAN_CPU_NODES = ([["/ReduceMax", 12], ["/ReduceMin", 8], ["/ReduceSum", 2], ["/ReduceMean", 2]] as const)
  .flatMap(([name, count]) => Array.from({ length: count }, (_, i) => i ? `${name}_${i}` : name));

/** Lazy-load ONNX Runtime session for the selected inpainting model */
async function ensureInpaintSession(wanted: "migan" | "lama") {
  // Re-create session if model selection changed
  if (inpaintSession && inpaintSessionModel === wanted) return inpaintSession;
  if (inpaintSession) { try { inpaintSession.release(); } catch {} inpaintSession = null; }

  const ort = await import("onnxruntime-web/webgpu");
  // Derived from the installed version so the JS glue and WASM can't drift apart
  ort.env.wasm.wasmPaths = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ort.env.versions.web}/dist/`;
  const url = wanted === "lama" ? LAMA_MODEL_URL : MIGAN_MODEL_URL;
  const modelResp = await cachedFetch(url);
  const modelBytes = new Uint8Array(await modelResp.arrayBuffer());
  // LaMa's Fourier convolutions (FFC) are incompatible with WebGPU — force WASM
  const providers: any[] = [];
  let forcedCpu = false;
  try { forcedCpu = localStorage.getItem("convert-ai-device") === "wasm"; } catch {}
  if (wanted !== "lama" && !forcedCpu && "gpu" in navigator && navigator.gpu) {
    providers.push({ name: "webgpu", forceCpuNodeNames: MIGAN_CPU_NODES });
  }
  providers.push("wasm");
  inpaintSession = await ort.InferenceSession.create(modelBytes.buffer, {
    executionProviders: providers,
  });
  inpaintSessionModel = wanted;
  return inpaintSession;
}

/** Run MI-GAN pipeline inpainting — accepts arbitrary resolution, uint8 in/out */
async function runMiganInpainting(imageBytes: Uint8Array, ext: string, maskImageData: ImageData): Promise<Uint8Array> {
  const ort = await import("onnxruntime-web/webgpu");
  const session = await ensureInpaintSession("migan");

  // Load image to canvas at original size
  const blob = new Blob([imageBytes as BlobPart], { type: "image/" + ext });
  const blobUrl = URL.createObjectURL(blob);
  const img = new Image();
  await new Promise<void>((res, rej) => { img.onload = () => res(); img.onerror = rej; img.src = blobUrl; });
  URL.revokeObjectURL(blobUrl);

  const W = img.width, H = img.height;

  // Get image RGBA pixel data
  const imgCanvas = document.createElement("canvas");
  imgCanvas.width = W; imgCanvas.height = H;
  const imgCtx = imgCanvas.getContext("2d")!;
  imgCtx.drawImage(img, 0, 0);
  const imgData = imgCtx.getImageData(0, 0, W, H);

  // Convert image HWC RGBA → CHW RGB uint8
  const imgCHW = new Uint8Array(3 * H * W);
  for (let h = 0; h < H; h++) {
    for (let w = 0; w < W; w++) {
      const srcIdx = (h * W + w) * 4;
      imgCHW[0 * H * W + h * W + w] = imgData.data[srcIdx];     // R
      imgCHW[1 * H * W + h * W + w] = imgData.data[srcIdx + 1]; // G
      imgCHW[2 * H * W + h * W + w] = imgData.data[srcIdx + 2]; // B
    }
  }

  // Scale mask to image dimensions if needed
  const maskCanvas = document.createElement("canvas");
  maskCanvas.width = W; maskCanvas.height = H;
  const maskCtx = maskCanvas.getContext("2d")!;
  if (maskImageData.width !== W || maskImageData.height !== H) {
    const tmpCanvas = document.createElement("canvas");
    tmpCanvas.width = maskImageData.width; tmpCanvas.height = maskImageData.height;
    tmpCanvas.getContext("2d")!.putImageData(maskImageData, 0, 0);
    maskCtx.drawImage(tmpCanvas, 0, 0, W, H);
  } else {
    maskCtx.putImageData(maskImageData, 0, 0);
  }
  const maskData = maskCtx.getImageData(0, 0, W, H);

  // Convert mask: our drawn overlay alpha → MI-GAN convention (0=hole, 255=known)
  const maskCHW = new Uint8Array(1 * H * W);
  for (let i = 0; i < H * W; i++) {
    maskCHW[i] = maskData.data[i * 4 + 3] > 30 ? 0 : 255;
  }

  const imageTensor = new ort.Tensor("uint8", imgCHW, [1, 3, H, W]);
  const maskTensor = new ort.Tensor("uint8", maskCHW, [1, 1, H, W]);

  const feeds: Record<string, any> = {};
  feeds[session.inputNames[0]] = imageTensor;
  feeds[session.inputNames[1]] = maskTensor;

  const results = await session.run(feeds);
  const outTensor = results[session.outputNames[0]];
  const rawData = outTensor.data;
  const isFloat = outTensor.type === "float32";

  // Convert output CHW RGB → canvas RGBA (handle both uint8 and float32)
  const outCanvas = document.createElement("canvas");
  outCanvas.width = W; outCanvas.height = H;
  const outCtx = outCanvas.getContext("2d")!;
  const outImgData = outCtx.createImageData(W, H);
  const size = H * W;
  for (let h = 0; h < H; h++) {
    for (let w = 0; w < W; w++) {
      const dstIdx = (h * W + w) * 4;
      const r = rawData[0 * size + h * W + w] as number;
      const g = rawData[1 * size + h * W + w] as number;
      const b = rawData[2 * size + h * W + w] as number;
      outImgData.data[dstIdx] = isFloat ? Math.max(0, Math.min(255, Math.round(r))) : r;
      outImgData.data[dstIdx + 1] = isFloat ? Math.max(0, Math.min(255, Math.round(g))) : g;
      outImgData.data[dstIdx + 2] = isFloat ? Math.max(0, Math.min(255, Math.round(b))) : b;
      outImgData.data[dstIdx + 3] = imgData.data[dstIdx + 3]; // keep existing transparency
    }
  }
  outCtx.putImageData(outImgData, 0, 0);

  const outBlob = await new Promise<Blob>((res) => outCanvas.toBlob(b => res(b!), "image/png", 1));
  return new Uint8Array(await outBlob.arrayBuffer());
}

/** Run LaMa inpainting — fixed 512x512, float32, composited back to original resolution */
async function runLamaInpainting(imageBytes: Uint8Array, ext: string, maskImageData: ImageData): Promise<Uint8Array> {
  const ort = await import("onnxruntime-web/webgpu");
  const session = await ensureInpaintSession("lama");

  const blob = new Blob([imageBytes as BlobPart], { type: "image/" + ext });
  const blobUrl = URL.createObjectURL(blob);
  const img = new Image();
  await new Promise<void>((res, rej) => { img.onload = () => res(); img.onerror = rej; img.src = blobUrl; });
  URL.revokeObjectURL(blobUrl);

  const origW = img.width, origH = img.height;

  // Resize image to 512x512
  const imgCanvas = document.createElement("canvas");
  imgCanvas.width = 512; imgCanvas.height = 512;
  const imgCtx = imgCanvas.getContext("2d")!;
  imgCtx.drawImage(img, 0, 0, 512, 512);
  const imgData = imgCtx.getImageData(0, 0, 512, 512);

  // Resize mask to 512x512 (process mask first so we can zero out masked image pixels)
  const maskCanvas = document.createElement("canvas");
  maskCanvas.width = maskImageData.width; maskCanvas.height = maskImageData.height;
  maskCanvas.getContext("2d")!.putImageData(maskImageData, 0, 0);
  const mask512 = document.createElement("canvas");
  mask512.width = 512; mask512.height = 512;
  const mask512Ctx = mask512.getContext("2d")!;
  mask512Ctx.drawImage(maskCanvas, 0, 0, 512, 512);
  const maskData = mask512Ctx.getImageData(0, 0, 512, 512);

  if (settings.inpaintFeather) applyGaussianBlur(maskData, 512, 512, 5);

  // Binary mask tensor [1, 1, 512, 512]
  const maskTensor = new Float32Array(512 * 512);
  for (let i = 0; i < 512 * 512; i++) {
    maskTensor[i] = maskData.data[i * 4 + 3] > 30 ? 1.0 : 0.0;
  }

  // Image tensor [1, 3, 512, 512] float32 normalized to [0, 1]
  // LaMa expects masked image: zero out pixels in the masked region so the model
  // knows those areas need to be reconstructed (standard LaMa convention)
  const imgTensor = new Float32Array(3 * 512 * 512);
  for (let i = 0; i < 512 * 512; i++) {
    const keep = 1.0 - maskTensor[i]; // 0 for masked pixels, 1 for known pixels
    imgTensor[i] = (imgData.data[i * 4] / 255.0) * keep;
    imgTensor[512 * 512 + i] = (imgData.data[i * 4 + 1] / 255.0) * keep;
    imgTensor[2 * 512 * 512 + i] = (imgData.data[i * 4 + 2] / 255.0) * keep;
  }

  const inputNames = session.inputNames;
  const imgInputName = inputNames.find((n: string) => n.includes("image") || n === "image") ?? inputNames[0];
  const maskInputName = inputNames.find((n: string) => n.includes("mask") || n === "mask") ?? inputNames[1];

  const feeds: Record<string, any> = {};
  feeds[imgInputName] = new ort.Tensor("float32", imgTensor, [1, 3, 512, 512]);
  feeds[maskInputName] = new ort.Tensor("float32", maskTensor, [1, 1, 512, 512]);

  const results = await session.run(feeds);
  const outputData = results[session.outputNames[0]].data as Float32Array;

  // Detect output range: if max value > 2 the model outputs [0,255], otherwise [0,1]
  let maxVal = 0;
  for (let i = 0; i < outputData.length; i++) {
    if (outputData[i] > maxVal) maxVal = outputData[i];
  }
  const scale = maxVal > 2.0 ? 1.0 : 255.0;

  // Render 512x512 result
  const outCanvas = document.createElement("canvas");
  outCanvas.width = 512; outCanvas.height = 512;
  const outCtx = outCanvas.getContext("2d")!;
  const outImgData = outCtx.createImageData(512, 512);
  for (let i = 0; i < 512 * 512; i++) {
    outImgData.data[i * 4] = Math.max(0, Math.min(255, Math.round(outputData[i] * scale)));
    outImgData.data[i * 4 + 1] = Math.max(0, Math.min(255, Math.round(outputData[512 * 512 + i] * scale)));
    outImgData.data[i * 4 + 2] = Math.max(0, Math.min(255, Math.round(outputData[2 * 512 * 512 + i] * scale)));
    outImgData.data[i * 4 + 3] = 255;
  }
  outCtx.putImageData(outImgData, 0, 0);

  // Composite into original at full resolution — only replace masked pixels
  const finalCanvas = document.createElement("canvas");
  finalCanvas.width = origW; finalCanvas.height = origH;
  const finalCtx = finalCanvas.getContext("2d")!;
  finalCtx.drawImage(img, 0, 0);

  const maskOrigCanvas = document.createElement("canvas");
  maskOrigCanvas.width = origW; maskOrigCanvas.height = origH;
  maskOrigCanvas.getContext("2d")!.drawImage(maskCanvas, 0, 0, origW, origH);
  const maskOrigData = maskOrigCanvas.getContext("2d")!.getImageData(0, 0, origW, origH);

  const inpaintScaled = document.createElement("canvas");
  inpaintScaled.width = origW; inpaintScaled.height = origH;
  inpaintScaled.getContext("2d")!.drawImage(outCanvas, 0, 0, origW, origH);

  const finalData = finalCtx.getImageData(0, 0, origW, origH);
  const inpaintedData = inpaintScaled.getContext("2d")!.getImageData(0, 0, origW, origH);

  for (let i = 0; i < origW * origH; i++) {
    const a = maskOrigData.data[i * 4 + 3] / 255;
    if (a > 0.01) {
      finalData.data[i * 4] = Math.round(finalData.data[i * 4] * (1 - a) + inpaintedData.data[i * 4] * a);
      finalData.data[i * 4 + 1] = Math.round(finalData.data[i * 4 + 1] * (1 - a) + inpaintedData.data[i * 4 + 1] * a);
      finalData.data[i * 4 + 2] = Math.round(finalData.data[i * 4 + 2] * (1 - a) + inpaintedData.data[i * 4 + 2] * a);
    }
  }
  finalCtx.putImageData(finalData, 0, 0);

  const outBlob = await new Promise<Blob>((res) => finalCanvas.toBlob(b => res(b!), "image/png", 1));
  return new Uint8Array(await outBlob.arrayBuffer());
}

/** Run inpainting using the selected model */
export async function runInpainting(imageBytes: Uint8Array, ext: string, maskImageData: ImageData, model = settings.inpaintModel): Promise<Uint8Array> {
  return model === "lama"
    ? runLamaInpainting(imageBytes, ext, maskImageData)
    : runMiganInpainting(imageBytes, ext, maskImageData);
}

/** Separable box-blur approximation of Gaussian blur on ImageData alpha channel (O(n·r) per pass) */
export function applyGaussianBlur(data: ImageData, w: number, h: number, radius: number) {
  const pixels = data.data;
  const size = w * h;
  const alphas = new Float32Array(size);
  for (let i = 0; i < size; i++) alphas[i] = pixels[i * 4 + 3];

  const tmp = new Float32Array(size);

  // 3-pass box blur approximates Gaussian
  let src = alphas, dst = tmp;
  for (let pass = 0; pass < 3; pass++) {
    // Horizontal pass
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let sum = 0, count = 0;
        for (let dx = -radius; dx <= radius; dx++) {
          const nx = Math.min(w - 1, Math.max(0, x + dx));
          sum += src[y * w + nx];
          count++;
        }
        dst[y * w + x] = sum / count;
      }
    }
    // Vertical pass
    const src2 = dst, dst2 = (pass < 2) ? (dst === tmp ? alphas : tmp) : alphas;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let sum = 0, count = 0;
        for (let dy = -radius; dy <= radius; dy++) {
          const ny = Math.min(h - 1, Math.max(0, y + dy));
          sum += src2[ny * w + x];
          count++;
        }
        dst2[y * w + x] = sum / count;
      }
    }
    src = dst2;
    dst = dst2 === tmp ? alphas : tmp;
  }
  for (let i = 0; i < size; i++) pixels[i * 4 + 3] = Math.round(alphas[i]);
}
