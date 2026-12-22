// Web Worker for local background removal: decoding, inference and compositing
// all happen here so the page never freezes. The session is created once and
// reused for every image until the worker is terminated.

import * as ort from "onnxruntime-web/webgpu";
import { fetchModel } from "./utils/fetch-model.ts";
import { compositeCutout } from "./utils/cutout.ts";

export type BgModel = "fast" | "detail";
export type BgDevice = "webgpu" | "wasm";
/**
 * Which network runs, largest first: 2 = BiRefNet, 1 = BiRefNet-lite,
 * 0 = RMBG-1.4. The client steps down when a GPU can't manage one.
 */
export type BgTier = 0 | 1 | 2;

export interface BgRequest {
  id: number;
  bytes: Uint8Array;
  mime: string;
  model: BgModel;
  /** Recover text/graphics the model dropped, on flat backgrounds only. */
  keepGraphics: boolean;
  forceWasm: boolean;
  /** Largest network this device may still try. */
  maxTier: BgTier;
  cacheModels: boolean;
}

export type BgResponse =
  | { type: "progress"; id: number; msg: string }
  | { type: "running"; id: number; device: BgDevice; tier: BgTier }
  | { type: "result"; id: number; png: Uint8Array; device: BgDevice; model: BgModel; tier: BgTier }
  | { type: "error"; id: number; message: string; stage: "decode" | "download" | "inference"; device: BgDevice; tier: BgTier };

const ctx = self as unknown as Worker;

// Same mirror the package version resolves to, so JS glue and WASM always match.
ort.env.wasm.wasmPaths = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ort.env.versions.web}/dist/`;

const SIZE = 1024;

// Revisions are pinned: a re-upload must not silently change results.
const RMBG = "https://huggingface.co/briaai/RMBG-1.4/resolve/da1d078376e6691105a5530a374a010627fc60b5/onnx";
const BIREFNET = "https://huggingface.co/wonfy/BiRefNet-ONNX-webgpu/resolve/041c6b25157431ac09634955246726ea2614fd0f/onnx/model_fp16.onnx";
const BIREFNET_LITE = "https://huggingface.co/wonfy/BiRefNet_lite-ONNX-webgpu/resolve/c40eaa22fb1af9edcf75c7b79d25ed8a8e901140/onnx/model_fp16.onnx";

interface ModelSpec {
  tier: BgTier;
  url: string;
  mean: number[];
  std: number[];
  /** Raw model output: logits, or a 0..1 map that needs stretching to full range. */
  output: "logits" | "minmax";
}

const RMBG_SPEC = { tier: 0 as const, mean: [0.5, 0.5, 0.5], std: [1, 1, 1], output: "minmax" as const };
const BIREFNET_SPEC = { mean: [0.485, 0.456, 0.406], std: [0.229, 0.224, 0.225], output: "logits" as const };

interface Gpu { ok: boolean; f16: boolean; maxBuffer: number }

/**
 * BiRefNet needs a GPU with 16-bit shaders and room for its largest buffer.
 * Anything else runs RMBG-1.4, the only one that is practical on CPU.
 */
function pickModel(model: BgModel, device: BgDevice, gpu: Gpu, maxTier: BgTier): ModelSpec {
  if (device === "webgpu" && gpu.f16) {
    const fits = (mb: number) => gpu.maxBuffer >= mb * 2 ** 20;
    if (model === "detail" && maxTier >= 2 && fits(512)) return { ...BIREFNET_SPEC, tier: 2, url: BIREFNET };
    if (maxTier >= 1 && fits(256)) return { ...BIREFNET_SPEC, tier: 1, url: BIREFNET_LITE };
    return { ...RMBG_SPEC, url: `${RMBG}/model_fp16.onnx` };
  }
  // 8-bit is both the smallest download and the fastest option on CPU.
  return { ...RMBG_SPEC, url: `${RMBG}/${device === "webgpu" ? "model.onnx" : "model_quantized.onnx"}` };
}

const NO_GPU: Gpu = { ok: false, f16: false, maxBuffer: 0 };
let gpuProbe: Promise<Gpu> | null = null;
function probeGpu() {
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
  const options: ort.InferenceSession.SessionOptions = { executionProviders: [device] };
  if (spec.tier > 0) {
    try {
      bytes = reduceBiRefNetMemory(bytes);
    } catch (err) {
      console.warn("[Background removal] Using the unmodified model:", err);
    }
    // Hand GPU buffers back during the run instead of hoarding them.
    options.extra = { ep: { webgpuexecutionprovider: { storageBufferCacheMode: "lazyRelease" } } };
  }
  session = await ort.InferenceSession.create(bytes, options);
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

async function removeBackground(req: BgRequest, device: BgDevice, spec: ModelSpec) {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(new Blob([req.bytes as BlobPart], { type: req.mime }));
  } catch {
    throw new StageError("decode", "This image could not be decoded by the browser.");
  }

  try {
    const sess = await getSession(spec, device, req);
    post({ type: "running", id: req.id, device, tier: spec.tier });

    const input = toInputTensor(bitmap, spec);
    const results = await sess.run({ [sess.inputNames[0]]: input });
    const out = results[sess.outputNames[0]];
    const matte = toMatte((await out.getData()) as Float32Array, spec.output);
    for (const t of Object.values(results)) t.dispose();
    input.dispose();

    const canvas = compositeCutout(bitmap, matte, SIZE, req.keepGraphics);
    const blob = await canvas.convertToBlob({ type: "image/png" });
    return new Uint8Array(await blob.arrayBuffer());
  } finally {
    bitmap.close();
  }
}

function post(msg: BgResponse, transfer: Transferable[] = []) {
  ctx.postMessage(msg, transfer);
}

ctx.onmessage = async (e: MessageEvent<BgRequest>) => {
  const req = e.data;
  let device: BgDevice = "wasm", tier: BgTier = 0;
  try {
    const gpu = req.forceWasm ? NO_GPU : await probeGpu();
    device = gpu.ok ? "webgpu" : "wasm";
    const spec = pickModel(req.model, device, gpu, req.maxTier);
    tier = spec.tier;
    const png = await removeBackground(req, device, spec);
    post({ type: "result", id: req.id, png, device, model: tier === 2 ? "detail" : "fast", tier }, [png.buffer]);
  } catch (err: any) {
    post({
      type: "error", id: req.id, device, tier,
      message: err?.message || String(err),
      stage: err instanceof StageError ? err.stage : "inference",
    });
  }
};

// ---- BiRefNet memory rewrite ----------------------------------------------
// The published BiRefNet graphs run each deformable convolution in one piece,
// with several 400 MB buffers alive at once. This rebuilds those blocks in
// horizontal strips (each output row only needs its own input rows) and keeps
// Resize in 16-bit. The maths is unchanged; peak GPU memory drops by about 60%.
// Only the small graph description is edited, the weights are passed through.

interface GraphNode { inputs: string[]; outputs: string[]; name: string; op: string; attrs: Uint8Array[]; domain: string }
interface GraphTensor { dims: number[]; type: number; raw: Uint8Array | null }

const FLOAT = 1, INT32 = 6, INT64 = 7, FLOAT16 = 10;
/** Largest buffer a deformable convolution may use per strip. */
const STRIP_BYTES = 64 * 2 ** 20;
const utf8 = new TextEncoder(), text = new TextDecoder();

function varint(n: number): number[] {
  const out: number[] = [];
  while (n > 127) { out.push((n % 128) | 128); n = Math.floor(n / 128); }
  out.push(n);
  return out;
}

function concatBytes(parts: ArrayLike<number>[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

const pbBytes = (field: number, data: Uint8Array) => concatBytes([varint(field * 8 + 2), varint(data.length), data]);
const pbText = (field: number, s: string) => pbBytes(field, utf8.encode(s));
const pbInt = (field: number, n: number) => Uint8Array.from([...varint(field * 8), ...varint(n)]);

/** Walk one protobuf message; `data` is a view for length-delimited fields. */
function* pbFields(buf: Uint8Array): Generator<{ field: number; value: number; data: Uint8Array; whole: Uint8Array }> {
  let at = 0;
  const read = () => {
    let n = 0, scale = 1, b: number;
    do { b = buf[at++]; n += (b & 127) * scale; scale *= 128; } while (b > 127);
    return n;
  };
  while (at < buf.length) {
    const start = at, tag = read(), wire = tag % 8;
    let value = 0, data = buf.subarray(0, 0);
    if (wire === 0) value = read();
    else {
      const size = wire === 2 ? read() : wire === 5 ? 4 : 8;
      if (at + size > buf.length) throw new Error("Unexpected model file.");
      data = buf.subarray(at, at += size);
    }
    yield { field: Math.floor(tag / 8), value, data, whole: buf.subarray(start, at) };
  }
}

function parseNode(buf: Uint8Array): GraphNode {
  const n: GraphNode = { inputs: [], outputs: [], name: "", op: "", attrs: [], domain: "" };
  for (const { field, data } of pbFields(buf)) {
    if (field === 1) n.inputs.push(text.decode(data));
    else if (field === 2) n.outputs.push(text.decode(data));
    else if (field === 3) n.name = text.decode(data);
    else if (field === 4) n.op = text.decode(data);
    else if (field === 5) n.attrs.push(data);
    else if (field === 7) n.domain = text.decode(data);
  }
  return n;
}

const encodeNode = (n: GraphNode) => concatBytes([
  ...n.inputs.map(s => pbText(1, s)), ...n.outputs.map(s => pbText(2, s)),
  pbText(3, n.name), pbText(4, n.op), ...n.attrs.map(a => pbBytes(5, a)), pbText(7, n.domain),
]);

function parseTensor(buf: Uint8Array): GraphTensor & { name: string } {
  const t: GraphTensor & { name: string } = { name: "", dims: [], type: 0, raw: null };
  for (const { field, value, data } of pbFields(buf)) {
    if (field === 1) {
      if (data.length) for (let at = 0; at < data.length;) {
        let n = 0, scale = 1, b: number;
        do { b = data[at++]; n += (b & 127) * scale; scale *= 128; } while (b > 127);
        t.dims.push(n);
      } else t.dims.push(value);
    } else if (field === 2) t.type = value;
    else if (field === 8) t.name = text.decode(data);
    else if (field === 9) t.raw = data;
  }
  return t;
}

/** Read a 16-bit float scalar (only used for small whole numbers). */
function halfScalar(t: GraphTensor): number {
  if (!t.raw || t.type !== FLOAT16) throw new Error("Unexpected model file.");
  const h = t.raw[0] | (t.raw[1] << 8);
  return h ? 2 ** ((h >> 10) - 15) * (1 + (h & 1023) / 1024) : 0;
}

/** Encode a non-negative whole number below 2048 as a 16-bit float. */
function halfBits(v: number): number {
  if (!v) return 0;
  const e = Math.floor(Math.log2(v));
  return ((e + 15) << 10) | Math.round((v / 2 ** e - 1) * 1024);
}

function reduceBiRefNetMemory(model: Uint8Array): Uint8Array {
  const outer: Uint8Array[] = [], graphRest: Uint8Array[] = [], tensorBytes: [string, Uint8Array][] = [];
  const nodes: GraphNode[] = [], tensors = new Map<string, GraphTensor>();
  for (const f of pbFields(model)) {
    if (f.field !== 7) { outer.push(f.whole); continue; }
    for (const g of pbFields(f.data)) {
      if (g.field === 1) nodes.push(parseNode(g.data));
      else if (g.field === 5) {
        const { name, ...t } = parseTensor(g.data);
        tensors.set(name, t);
        tensorBytes.push([name, g.whole]);
      } else if (g.field !== 13) graphRest.push(g.whole); // 13: stale shape hints
    }
  }

  const producer = new Map<string, number>(), users = new Map<string, number[]>();
  nodes.forEach((n, i) => {
    for (const o of n.outputs) producer.set(o, i);
    for (const x of n.inputs) users.set(x, [...(users.get(x) ?? []), i]);
  });
  const drop = new Set<number>(), replacement = new Map<number, GraphNode[]>();

  const addTensor = (name: string, type: number, dims: number[], raw: Uint8Array) => {
    if (!tensors.has(name)) {
      tensors.set(name, { dims, type, raw });
      tensorBytes.push([name, pbBytes(5, concatBytes([...dims.map(d => pbInt(1, d)), pbInt(2, type), pbText(8, name), pbBytes(9, raw)]))]);
    }
    return name;
  };
  const longs = (v: number[]) => addTensor(`strip_i64_${v.join("_")}`, INT64, [v.length], new Uint8Array(BigInt64Array.from(v, BigInt).buffer));
  const half = (v: number) => addTensor(`strip_f16_${v}`, FLOAT16, [], new Uint8Array(Uint16Array.of(halfBits(v)).buffer));
  const intAttr = (name: string, v: number) => concatBytes([pbText(1, name), pbInt(3, v), pbInt(20, 2)]);
  const intsAttr = (name: string, v: number[]) => concatBytes([pbText(1, name), ...v.map(x => pbInt(8, x)), pbInt(20, 7)]);

  nodes.forEach((conv, at) => {
    if (conv.op !== "Conv" || !conv.name.endsWith("/atrous_conv/Conv")) return;
    const prefix = conv.name.slice(0, -"Conv".length);
    const block = nodes.map((_, i) => i).filter(i => nodes[i].name.startsWith(prefix));
    const find = (test: (n: GraphNode) => boolean) => {
      const i = block.find(i => test(nodes[i]));
      if (i === undefined) throw new Error("Unexpected model file.");
      return nodes[i];
    };
    const next = (n: GraphNode) => nodes[users.get(n.outputs[0])![0]];
    const offset = find(n => n.name.includes("/offset_conv/"));
    const modulator = next(next(find(n => n.name.includes("/modulator_conv/")))).outputs[0]; // conv > sigmoid > x2
    const source = offset.inputs[0];
    const isGrid = (x: string) => tensors.get(x)?.dims.length === 6;
    const grid = find(n => n.op === "Add" && n.inputs.some(isGrid)).inputs.find(isGrid)!;
    const [, , K, , H, W] = tensors.get(grid)!.dims;
    const [, C, k] = tensors.get(conv.inputs[1])!.dims;
    // Clamped to the padded size: H + 2 * pad - 1.
    const pad = (halfScalar(tensors.get(find(n => n.op === "Clip").inputs[2])!) + 1 - H) / 2;
    const paddedH = H + 2 * pad, paddedW = W + 2 * pad;

    // Everything between the two small convolutions and the final one is rebuilt.
    const pending = [conv.inputs[0]], stop = new Set([source, modulator, offset.outputs[0]]);
    while (pending.length) {
      const name = pending.pop()!, i = producer.get(name);
      if (stop.has(name) || i === undefined || drop.has(i)) continue;
      drop.add(i);
      pending.push(...nodes[i].inputs);
    }
    drop.add(at);

    const out: GraphNode[] = [];
    const op = (type: string, inputs: string[], attrs: Uint8Array[] = [], output = `strip${at}_${out.length}`) => {
      out.push({ inputs, outputs: [output], name: `strip${at}_${out.length}`, op: type, attrs, domain: "" });
      return output;
    };
    const reshape = (x: string, dims: number[]) => op("Reshape", [x, longs(dims)]);
    const transpose = (x: string, perm: number[]) => op("Transpose", [x], [intsAttr("perm", perm)]);
    const slice = (x: string, from: number, to: number, axis: number) => op("Slice", [x, longs([from]), longs([to]), longs([axis])]);

    const padded = pad ? op("Pad", [source, longs([0, 0, pad, pad, 0, 0, pad, pad])]) : source;
    const features = reshape(transpose(padded, [0, 2, 3, 1]), [paddedH * paddedW, C]);
    const position = op("Add", [reshape(grid, [K, 2, H, W]), reshape(offset.outputs[0], [K, 2, H, W])]);
    const floor = op("Floor", [position]), fraction = op("Sub", [position, floor]);
    const strength = reshape(modulator, [K, 1, H, W]);
    // [axis][corner]: whole coordinates and blend weights of the four neighbours.
    const coords = [0, 1].map(axis => {
      const low = slice(floor, axis, axis + 1, 1), max = half([paddedH, paddedW][axis] - 1);
      return [low, op("Add", [low, half(1)])].map(v => op("Cast", [op("Clip", [v, half(0), max])], [intAttr("to", INT32)]));
    });
    const weights = [0, 1].map(axis => {
      const f = slice(fraction, axis, axis + 1, 1);
      return [op("Sub", [half(1), f]), f];
    });
    const width = addTensor(`strip_i32_${paddedW}`, INT32, [], new Uint8Array(Int32Array.of(paddedW).buffer));
    const rows = coords[0].map(v => op("Mul", [v, width]));
    const corners = [0, 1].flatMap(y => {
      const wy = op("Mul", [weights[0][y], strength]);
      return [0, 1].map(x => [
        transpose(op("Add", [rows[y], coords[1][x]]), [2, 0, 1, 3]),
        transpose(op("Mul", [wy, weights[1][x]]), [2, 0, 1, 3]),
      ]);
    });

    const strips = Math.max(1, Math.ceil((K * H * W * C * 2) / STRIP_BYTES)), step = Math.ceil(H / strips);
    let parts: string[] = [];
    for (let from = 0; from < H; from += step) {
      const h = Math.min(step, H - from), n = h * K * W;
      let sum = "";
      for (const corner of corners) {
        const [index, weight] = strips > 1 ? corner.map(x => slice(x, from, from + h, 0)) : corner;
        const picked = op("Gather", [features, reshape(index, [n])], [intAttr("axis", 0)]);
        const scaled = op("Mul", [picked, reshape(weight, [n, 1])]);
        sum = sum ? op("Add", [sum, scaled]) : scaled;
      }
      const tiled = reshape(transpose(reshape(sum, [h, k, k, W, C]), [4, 0, 1, 3, 2]), [1, C, h * k, W * k]);
      parts.push(op("Conv", [tiled, ...conv.inputs.slice(1)], conv.attrs, strips > 1 ? undefined : conv.outputs[0]));
    }
    // GPUs only promise 8 buffers per shader, so join at most 6 at a time.
    const join = (xs: string[], output?: string) => op("Concat", xs, [intAttr("axis", 2)], output);
    while (parts.length > 6) {
      const joined: string[] = [];
      for (let i = 0; i < parts.length; i += 6) joined.push(parts.length - i > 1 ? join(parts.slice(i, i + 6)) : parts[i]);
      parts = joined;
    }
    if (strips > 1) join(parts, conv.outputs[0]);
    replacement.set(at, out);
  });
  if (!replacement.size) throw new Error("Unexpected model file.");

  // Cast(32-bit) > Resize > Cast(16-bit) doubles the largest buffer for nothing.
  const castTo = (n: GraphNode | undefined, type: number) =>
    n?.op === "Cast" && [...pbFields(n.attrs[0])].some(f => f.field === 3 && f.value === type);
  const renamed = new Map<string, string>();
  nodes.forEach(n => {
    if (n.op !== "Resize") return;
    const before = producer.get(n.inputs[0]), after = users.get(n.outputs[0]) ?? [];
    if (before === undefined || !castTo(nodes[before], FLOAT) || !after.length || !after.every(i => castTo(nodes[i], FLOAT16))) return;
    n.inputs[0] = nodes[before].inputs[0];
    for (const i of after) { renamed.set(nodes[i].outputs[0], n.outputs[0]); drop.add(i); }
    if (users.get(nodes[before].outputs[0])!.length === 1) drop.add(before);
  });

  const finalNodes = nodes.flatMap((n, i) => replacement.get(i) ?? (drop.has(i) ? [] : [n]));
  const used = new Set<string>();
  for (const n of finalNodes) {
    n.inputs = n.inputs.map(x => renamed.get(x) ?? x);
    for (const x of n.inputs) used.add(x);
  }
  const graph = [
    ...finalNodes.map(n => pbBytes(1, encodeNode(n))),
    ...tensorBytes.filter(([name]) => used.has(name)).map(([, bytes]) => bytes),
    ...graphRest,
  ];
  const size = graph.reduce((n, p) => n + p.length, 0);
  return concatBytes([...outer, varint(7 * 8 + 2), varint(size), ...graph]);
}
// ---- end of BiRefNet memory rewrite ----------------------------------------
