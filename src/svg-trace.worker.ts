import { createEngine, type Engine } from "@pixagram/vtracer/core";
import vtracerUrl from "@pixagram/vtracer/vtracer.wasm?url";
import { init, potrace } from "esm-potrace-wasm";
import { MAX_PIXELS, detectMode, traceImage, traceSimple, type Pixels, type TraceTools } from "./svg-trace-core.ts";
import type { SvgTraceOptions } from "./svg-trace-options.ts";

export interface TraceRequest {
  /** The picture file, or its pixels where workers can't open pictures */
  source: Blob | Pixels;
  /** Size of the picture before it was made smaller */
  size?: { width: number; height: number };
  options: SvgTraceOptions;
  /** Make few, plain shapes */
  simple?: boolean;
}

let engine: Promise<Engine> | undefined;

const tools: TraceTools = {
  async outline (mask, width, height, speckle, optimize) {
    await init();
    // Potrace traces dark pixels
    const data = new Uint8ClampedArray(mask.length * 4).fill(255);
    for (let p = 0, i = 0; p < mask.length; p++, i += 4) if (mask[p]) data[i] = data[i + 1] = data[i + 2] = 0;
    return potrace(new ImageData(data, width, height), {
      extractcolors: false, pathonly: true, turdsize: speckle, opttolerance: optimize ? 0.4 : 0.2
    });
  },
  async photo (image, speckle, optimize) {
    engine ??= createEngine(vtracerUrl);
    return (await engine).trace(image, {
      mode: "polygon", filterSpeckle: speckle, colorPrecision: 8, layerDifference: 0, alphaThreshold: 127,
      pathPrecision: optimize ? 1 : 2, optimize: optimize ? 2 : 1, xmlHeader: false
    });
  }
};

async function open (file: Blob): Promise<{ image: Pixels; size: { width: number; height: number } }> {
  const bitmap = await createImageBitmap(file);
  const size = { width: bitmap.width, height: bitmap.height };
  // More pixels than this never get traced
  const scale = Math.min(1, Math.sqrt(MAX_PIXELS.bw / (size.width * size.height)));
  const width = Math.max(1, Math.floor(size.width * scale)), height = Math.max(1, Math.floor(size.height * scale));
  const context = new OffscreenCanvas(width, height).getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("The picture could not be opened.");
  context.imageSmoothingQuality = "high";
  context.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();
  return { image: context.getImageData(0, 0, width, height), size };
}

self.onmessage = async ({ data }: MessageEvent<TraceRequest>) => {
  try {
    const { image, size } = data.source instanceof Blob
      ? await open(data.source)
      : { image: data.source, size: data.size ?? data.source };
    const mode = data.options.mode === "auto" ? detectMode(image) : data.options.mode;
    const svg = data.simple ? await traceSimple(image, tools, size) : await traceImage(image, mode, data.options.optimize, tools, size);
    const bytes = new TextEncoder().encode(svg);
    self.postMessage({ bytes, mode }, { transfer: [bytes.buffer] });
  } catch (e) {
    self.postMessage({ error: e instanceof Error ? e.message : String(e) });
  }
};
