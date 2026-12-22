// Web Worker for PP-OCRv6 Small: finds the lines of text in an image, then reads
// each one. Pre- and post-processing follow the models' inference.yml.

import * as ort from "onnxruntime-web/webgpu";
import { fetchModel } from "../utils/fetch-model.ts";
import { boxesFromMap, type Point, type Quad } from "./detect.ts";
import { toText, type Item } from "./layout.ts";
import type { OcrLine, OcrResult } from "./types.ts";
// The recognizer's character_dict, joined; one code point per class.
import dictionary from "./ppocrv6-dict.txt?raw";

export type OcrDevice = "webgpu" | "wasm";

export interface PpOcrRequest {
  id: number;
  image: Blob | ImageBitmap;
  forceWasm: boolean;
  cacheModels: boolean;
}

/** Stop reading the image with this id. What was loaded stays. */
export interface PpOcrCancel { cancel: number }

export type PpOcrResponse =
  | { type: "found"; id: number; boxes: Quad[] }
  | { type: "read"; id: number; numbers: number[] }
  | { type: "progress"; id: number; pct: number; msg: string }
  | { type: "running"; id: number; device: OcrDevice }
  | { type: "result"; id: number; result: OcrResult; device: OcrDevice }
  | { type: "error"; id: number; message: string; stage: Stage; device: OcrDevice };

type Stage = "decode" | "download" | "inference" | "cancelled";

const ctx = self as unknown as Worker;

// Same mirror the package version resolves to, so JS glue and WASM always match.
ort.env.wasm.wasmPaths = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ort.env.versions.web}/dist/`;

// Apache-2.0. Revisions are pinned: a re-upload must not silently change results.
const HF = "https://huggingface.co/PaddlePaddle";
const DETECTOR = `${HF}/PP-OCRv6_small_det_onnx/resolve/28fe5895c24fd108c19eb3e8479f4ab385fbfc62/inference.onnx`;
const RECOGNIZER = `${HF}/PP-OCRv6_small_rec_onnx/resolve/b8f84f0b80c529de40b4fbb3544b84fa7233a513/inference.onnx`;
const DOWNLOAD_BYTES = 9_880_512 + 21_159_378;

/** Class 0 is the CTC blank and the last one is a space. */
const CLASSES = ["", ...dictionary, " "];

/**
 * Larger images are scaled down: first when loaded, then again to find the lines.
 * Memory use peaks there, and more pixels did not find more text in testing.
 */
const MAX_PIXELS = 16e6, MAX_DETECT_PIXELS = 1.5e6;
const LINE_HEIGHT = 48, MIN_LINE_WIDTH = 320, MAX_LINE_WIDTH = 3200;
/** Lines read together: at most this many, and this many pixels wide in total. */
const BATCH = 8, BATCH_WIDTH = 1200;
/** Below this the "text" is nearly always a logo, a picture or noise. */
const MIN_SCORE = 0.5;

class StageError extends Error {
  stage: Stage;
  constructor(stage: Stage, message: string) {
    super(message);
    this.stage = stage;
  }
}

function post(msg: PpOcrResponse) {
  ctx.postMessage(msg);
}

let sessions: { device: OcrDevice; detector: ort.InferenceSession; recognizer: ort.InferenceSession } | null = null;

async function getSessions(device: OcrDevice, req: PpOcrRequest) {
  if (sessions?.device === device) return sessions;
  let before = 0;
  const load = async (url: string) => {
    const bytes = await fetchModel(url, req.cacheModels, loaded => {
      const mb = (n: number) => (n / 1048576).toFixed(0);
      const done = before + loaded;
      post({ type: "progress", id: req.id, pct: (done / DOWNLOAD_BYTES) * 18, msg: `Downloading model: ${mb(done)} / ${mb(DOWNLOAD_BYTES)} MB` });
    });
    before += bytes.length;
    return bytes;
  };
  let models: Uint8Array[];
  try {
    models = [await load(DETECTOR), await load(RECOGNIZER)];
  } catch (err: any) {
    throw new StageError("download", `Could not download the OCR model (${err?.message || err}).`);
  }
  post({ type: "progress", id: req.id, pct: 18, msg: "Preparing model..." });
  const options: ort.InferenceSession.SessionOptions = {
    // Hand GPU buffers back during the run, or every new image size and line width adds to the pile.
    executionProviders: [device === "webgpu" ? { name: device, storageBufferCacheMode: "lazyRelease" } : device],
  };
  const detector = await ort.InferenceSession.create(models[0], options);
  const recognizer = await ort.InferenceSession.create(models[1], options);
  return sessions = { device, detector, recognizer };
}

let cancelled = 0;
const checkCancelled = (id: number) => { if (cancelled === id) throw new StageError("cancelled", "Cancelled."); };

async function run(session: ort.InferenceSession, data: Float32Array, dims: number[]) {
  const input = new ort.Tensor("float32", data, dims);
  const results = await session.run({ [session.inputNames[0]]: input });
  const output = results[session.outputNames[0]];
  const values = (await output.getData()) as Float32Array;
  output.dispose();
  input.dispose();
  return { values, dims: output.dims };
}

/** Pixels over white, so transparent areas don't read as black. */
function pixelsOf(bitmap: ImageBitmap, width: number, height: number): ImageData {
  const c = new OffscreenCanvas(width, height).getContext("2d", { willReadFrequently: true })!;
  c.fillStyle = "#fff";
  c.fillRect(0, 0, width, height);
  c.imageSmoothingQuality = "high";
  c.drawImage(bitmap, 0, 0, width, height);
  return c.getImageData(0, 0, width, height);
}

async function detect(session: ort.InferenceSession, bitmap: ImageBitmap, image: ImageData): Promise<Quad[]> {
  const scale = Math.min(1, Math.sqrt(MAX_DETECT_PIXELS / (image.width * image.height)));
  const fit = (side: number) => Math.max(32, Math.round((side * scale) / 32) * 32);
  const width = fit(image.width), height = fit(image.height), n = width * height;
  const px = pixelsOf(bitmap, width, height).data;
  const data = new Float32Array(3 * n);
  const mean = [0.485, 0.456, 0.406], std = [0.229, 0.224, 0.225];
  for (let ch = 0; ch < 3; ch++) {
    // The models take BGR.
    for (let i = 0; i < n; i++) data[ch * n + i] = (px[i * 4 + 2 - ch] / 255 - mean[ch]) / std[ch];
  }
  const { values } = await run(session, data, [1, 3, height, width]);
  // NaN is how a broken GPU driver usually shows; the client then retries on CPU.
  if (Number.isNaN(values[0])) throw new Error("Model produced invalid output.");
  return boxesFromMap(values, width, height, image.width / width, image.height / height);
}

const distance = (a: Point, b: Point) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const widthOf = ([a, b, c, d]: Quad) => Math.max(distance(a, b), distance(c, d));
const heightOf = ([a, b, c, d]: Quad) => Math.max(distance(a, d), distance(b, c));

/** Start each box where its text starts, for pages lying on their side and vertical text. */
function orient(quads: Quad[]): Quad[] {
  let sideways = 0;
  for (const q of quads) sideways += heightOf(q) - widthOf(q);
  return quads.map(q => {
    const ratio = heightOf(q) / widthOf(q);
    // A lone narrow character on an upright page is not vertical text.
    return ratio > (sideways > 0 ? 0.4 : 2.5) ? [q[1], q[2], q[3], q[0]] : q;
  });
}

/** Cut one line out of the page, flattened, straight into the recognizer's input. */
function cropLine(image: ImageData, quad: Quad, width: number, out: Float32Array, offset: number, stride: number, plane: number) {
  // Perspective transform from the unit square to the four corners.
  const [[x0, y0], [x1, y1], [x2, y2], [x3, y3]] = quad;
  const sx = x0 - x1 + x2 - x3, sy = y0 - y1 + y2 - y3;
  const dx1 = x1 - x2, dx2 = x3 - x2, dy1 = y1 - y2, dy2 = y3 - y2;
  const det = dx1 * dy2 - dx2 * dy1 || 1;
  const g = (sx * dy2 - dx2 * sy) / det, h = (dx1 * sy - sx * dy1) / det;
  const a = x1 - x0 + g * x1, b = x3 - x0 + h * x3, d = y1 - y0 + g * y1, e = y3 - y0 + h * y3;

  const { data, width: W, height: H } = image;
  // Average several samples per pixel when shrinking, or thin strokes vanish.
  const n = Math.max(1, Math.min(4, Math.round(heightOf(quad) / LINE_HEIGHT)));
  const norm = 1 / (n * n * 127.5);
  for (let row = 0; row < LINE_HEIGHT; row++) {
    for (let col = 0; col < width; col++) {
      let red = 0, green = 0, blue = 0;
      for (let k = 0; k < n * n; k++) {
        const u = (col + ((k % n) + 0.5) / n) / width, v = (row + (Math.floor(k / n) + 0.5) / n) / LINE_HEIGHT;
        const z = g * u + h * v + 1;
        const x = Math.max(0, Math.min(W - 1, (a * u + b * v + x0) / z - 0.5));
        const y = Math.max(0, Math.min(H - 1, (d * u + e * v + y0) / z - 0.5));
        const ix = Math.floor(x), iy = Math.floor(y), fx = x - ix, fy = y - iy;
        const p = (iy * W + ix) * 4, right = ix < W - 1 ? 4 : 0, down = iy < H - 1 ? W * 4 : 0;
        const w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy), w01 = (1 - fx) * fy, w11 = fx * fy;
        red += data[p] * w00 + data[p + right] * w10 + data[p + down] * w01 + data[p + down + right] * w11;
        green += data[p + 1] * w00 + data[p + right + 1] * w10 + data[p + down + 1] * w01 + data[p + down + right + 1] * w11;
        blue += data[p + 2] * w00 + data[p + right + 2] * w10 + data[p + down + 2] * w01 + data[p + down + right + 2] * w11;
      }
      const at = offset + row * stride + col;
      out[at] = blue * norm - 1;
      out[at + plane] = green * norm - 1;
      out[at + 2 * plane] = red * norm - 1;
    }
  }
}

interface Read { text: string; score: number }

/** CTC: take the likeliest class per step, then drop repeats and blanks. */
function decode(values: Float32Array, start: number, steps: number, classes: number): Read {
  let text = "", total = 0, count = 0, previous = 0;
  for (let t = 0; t < steps; t++) {
    const from = start + t * classes;
    let best = 0, p = values[from];
    for (let c = 1; c < classes; c++) if (values[from + c] > p) { p = values[from + c]; best = c; }
    if (best && best !== previous) {
      text += CLASSES[best];
      total += p;
      count++;
    }
    previous = best;
  }
  return { text: text.trim(), score: count ? total / count : 0 };
}

async function recognize(session: ort.InferenceSession, image: ImageData, quads: Quad[], onDone: (count: number, batch: number[]) => void): Promise<Read[]> {
  const widths = quads.map(q => Math.max(1, Math.min(MAX_LINE_WIDTH, Math.ceil((LINE_HEIGHT * widthOf(q)) / Math.max(1, heightOf(q))))));
  const order = quads.map((_, i) => i).sort((a, b) => widths[a] - widths[b]);
  const reads: Read[] = [];
  for (let at = 0; at < order.length;) {
    // Similar widths go together, so little is wasted on padding.
    let count = 0, width = 0;
    while (count < BATCH && at + count < order.length) {
      const next = Math.max(MIN_LINE_WIDTH, Math.ceil(widths[order[at + count]] / 32) * 32);
      if (count && next * (count + 1) > BATCH_WIDTH) break;
      width = next;
      count++;
    }
    const batch = order.slice(at, at + count), plane = LINE_HEIGHT * width;
    const data = new Float32Array(count * 3 * plane);
    batch.forEach((q, i) => cropLine(image, quads[q], widths[q], data, i * 3 * plane, width, plane));
    const { values, dims: [, steps, classes] } = await run(session, data, [count, 3, LINE_HEIGHT, width]);
    if (classes !== CLASSES.length) throw new Error("The OCR model does not match its dictionary.");
    batch.forEach((q, i) => { reads[q] = decode(values, i * steps * classes, steps, classes); });
    at += count;
    onDone(at, batch);
  }
  return reads;
}

const average = (reads: Read[]) => reads.reduce((sum, r) => sum + r.score, 0) / reads.length;

async function readImage(req: PpOcrRequest, device: OcrDevice): Promise<OcrResult> {
  let bitmap: ImageBitmap;
  try {
    bitmap = req.image instanceof Blob ? await createImageBitmap(req.image) : req.image;
  } catch {
    throw new StageError("decode", "This image could not be decoded by the browser.");
  }
  try {
    const { detector, recognizer } = await getSessions(device, req);
    post({ type: "running", id: req.id, device });
    post({ type: "progress", id: req.id, pct: 20, msg: "Finding text..." });
    const shrink = Math.min(1, Math.sqrt(MAX_PIXELS / (bitmap.width * bitmap.height)));
    const image = pixelsOf(bitmap, Math.max(1, Math.round(bitmap.width * shrink)), Math.max(1, Math.round(bitmap.height * shrink)));
    let quads = orient(await detect(detector, bitmap, image));
    checkCancelled(req.id);
    const onPage = (quad: Quad) => quad.map(([x, y]) => [x / shrink, y / shrink]) as Quad;
    post({ type: "found", id: req.id, boxes: quads.map(onPage) });

    // Start with a few long lines. If they don't read well, the page may be upside down.
    const order = quads.map((_, i) => i).sort((a, b) => widthOf(quads[b]) - widthOf(quads[a]));
    const sample = order.slice(0, 5), rest = order.slice(5);
    const isRead = (list: number[]) => (_: number, batch: number[]) => {
      checkCancelled(req.id);
      post({ type: "read", id: req.id, numbers: batch.map(i => list[i]) });
    };
    let reads = await recognize(recognizer, image, sample.map(i => quads[i]), isRead(sample));
    if (reads.length && average(reads) < 0.9) {
      const turned = quads.map(([a, b, c, d]): Quad => [c, d, a, b]);
      const other = await recognize(recognizer, image, sample.map(i => turned[i]), isRead(sample));
      if (average(other) > average(reads)) { quads = turned; reads = other; }
    }
    reads.push(...await recognize(recognizer, image, rest.map(i => quads[i]), (done, batch) => {
      isRead(rest)(done, batch);
      post({ type: "progress", id: req.id, pct: 30 + (done / rest.length) * 70, msg: "Recognizing text..." });
    }));

    const items: Item[] = [];
    reads.forEach(({ text, score }, i) => { if (text && score >= MIN_SCORE) items.push({ text, quad: quads[order[i]] }); });
    const lines = items.map(({ text, quad }): OcrLine => {
      const xs = onPage(quad).map(p => p[0]), ys = onPage(quad).map(p => p[1]);
      return { text, bbox: { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) } };
    });
    const { text, places } = toText(items);
    return { text, lines, places: places.map(row => row.map(onPage)) };
  } finally {
    bitmap.close();
  }
}

ctx.onmessage = async (e: MessageEvent<PpOcrRequest | PpOcrCancel>) => {
  if ("cancel" in e.data) { cancelled = e.data.cancel; return; }
  const req = e.data;
  let device: OcrDevice = "wasm";
  try {
    if (!req.forceWasm && await (navigator as any).gpu?.requestAdapter().catch(() => null)) device = "webgpu";
    post({ type: "result", id: req.id, result: await readImage(req, device), device });
  } catch (err: any) {
    post({
      type: "error", id: req.id, device,
      message: err?.message || String(err),
      stage: err instanceof StageError ? err.stage : "inference",
    });
  }
};
