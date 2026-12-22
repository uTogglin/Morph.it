// Web Worker for Kitten TTS 2 Mini (82M parameters) and its small version Pico,
// which has one model file per language. Phonemes come from misaki for English, eSpeak
// NG for the rest. Japanese would need another dictionary and is left out.
//
// Like the Kokoro worker, it only reports a GPU failure: the client starts a
// fresh one on the CPU.

import * as ort from "onnxruntime-web/webgpu";
import type { KittenVoice } from "./tts-voices.ts";
import { fetchModel } from "./utils/fetch-model.ts";
import { englishToPhonemes, textToPhonemes } from "./utils/kitten-g2p.ts";
import { loadEnglish } from "./utils/english-phonemes.ts";
import { expandAbbreviations } from "./utils/kitten-abbreviations.ts";
import { loadEspeak } from "./utils/espeak-phonemes.ts";
import { detectDevice, hasShaderF16, isNetworkError } from "./utils/worker-gpu-utils";

/** Empty `text` only loads the model and voice. */
export interface KittenRequest { id: number; text: string; voice: KittenVoice; speed: number; forceWasm: boolean; cacheModels: boolean }
export type KittenResponse =
  | { type: "progress"; id: number; pct: number; msg: string }
  | { type: "running"; id: number; device: "webgpu" | "wasm" }
  | { type: "result"; id: number; audio: Float32Array; sampleRate: number }
  | { type: "error"; id: number; message: string; gpuFailed: boolean };

const ctx = self as unknown as Worker;

// Same version as the bundled JS, so the glue code and WASM always match.
const ORT_MIRRORS = ["https://cdn.jsdelivr.net/npm", "https://unpkg.com"].map((cdn) => `${cdn}/onnxruntime-web@${ort.env.versions.web}/dist/`);
ort.env.wasm.wasmPaths = ORT_MIRRORS[0];

// The revisions are pinned: a re-upload must not silently change results.
const REPOS = {
  mini: "https://huggingface.co/KittenML/kitten-tts-2-mini/resolve/8e89ae2a718ee4bb893c67d67657e520e6112faf",
  pico: "https://huggingface.co/KittenML/kitten-tts-2-pico/resolve/a5632deac7d92f6178db814d933eba746a97f2dc",
};

const SAMPLE_RATE = 24000;
const GAP = Math.round(0.15 * SAMPLE_RATE);
const STYLE_ROWS = 510, STYLE_SIZE = 256;
const START = 0, END = 10;

// The WebGPU LSTM kernel is several times slower than the CPU one here. If the
// names ever change, generation still works, only slower.
const LSTM_NODES = ["/lstm/LSTM", "/lstms.0/LSTM", "/lstms.2/LSTM", "/lstms.4/LSTM", "/lstm_1/LSTM", "/shared/LSTM"];

const find = (bytes: Uint8Array, pattern: Uint8Array, from = 0) => {
  outer: for (let i = bytes.indexOf(pattern[0], from); i >= 0; i = bytes.indexOf(pattern[0], i + 1)) {
    for (let k = 1; k < pattern.length; k++) if (bytes[i + k] !== pattern[k]) continue outer;
    return i;
  }
  return -1;
};

/**
 * The model adds up the pitch phase in float64, which this ONNX Runtime build
 * has no kernels for. Switch that one sum to float32: it runs over ~80 values
 * a second and is cast to float32 right after anyway.
 */
function useFloat32Phase(bytes: Uint8Array) {
  const FLOAT = 1, DOUBLE = 11;
  const text = (s: string) => new TextEncoder().encode(s);
  const cast = find(bytes, text('"\x04Cast*\t\n\x02to\x18\x0b')); // Cast node with to=DOUBLE
  if (cast >= 0) bytes[cast + 13] = FLOAT;
  for (const name of ["/Cast_3_output_0", "/CumSum_1_output_0"]) {
    // The declared type of the tensor: name, then type { tensor_type { elem_type } }
    for (let i = find(bytes, text(name)); i >= 0; i = find(bytes, text(name), i + 1)) {
      const at = i + name.length;
      if (bytes[at] === 0x12 && bytes[at + 2] === 0x0a && bytes[at + 4] === 0x08 && bytes[at + 5] === DOUBLE) {
        bytes[at + 5] = FLOAT;
        break;
      }
    }
  }
}

/** One voice's style table from an uncompressed .npz file. */
function readVoice(npz: Uint8Array, key: string): Float32Array {
  const view = new DataView(npz.buffer, npz.byteOffset, npz.byteLength);
  for (let at = 0; view.getUint32(at, true) === 0x04034b50;) {
    const nameLength = view.getUint16(at + 26, true), extraLength = view.getUint16(at + 28, true);
    const name = new TextDecoder().decode(npz.subarray(at + 30, at + 30 + nameLength));
    const start = at + 30 + nameLength + extraLength;
    let size = view.getUint32(at + 18, true);
    if (size === 0xffffffff) size = Number(view.getBigUint64(at + 30 + nameLength + 12, true)); // zip64
    if (name === `${key}.npy`) {
      const data = start + 10 + view.getUint16(start + 8, true);
      return new Float32Array(npz.slice(data, data + STYLE_ROWS * STYLE_SIZE * 4).buffer);
    }
    at = start + size;
  }
  throw new Error(`Voice "${key}" is missing`);
}

/** ONNX Runtime can't try a second address itself: once its start fails, it stays failed. */
async function pickOrtMirror() {
  for (const base of ORT_MIRRORS) {
    const ok = await fetch(`${base}ort-wasm-simd-threaded.asyncify.wasm`, { method: "HEAD" }).then((r) => r.ok, () => false);
    if (ok) { ort.env.wasm.wasmPaths = base; return; }
  }
}

let currentId = 0;
let device: "webgpu" | "wasm" = "wasm";
let session: ort.InferenceSession | null = null;
/** In a call that runs on the device, so an error there may be the GPU's fault. */
let onDevice = false;
let vocab: Record<string, number> = {};
let g2p: { lang: string; toPhonemes: (text: string) => string[] } | null = null;
let style: { id: string; table: Float32Array } | null = null;

// When the GPU is lost, pending buffer reads can reject in a detached promise
// that run() never sees. Report it instead of leaving the caller waiting.
ctx.addEventListener("unhandledrejection" as any, (ev: PromiseRejectionEvent) => {
  const message = ev.reason?.message || String(ev.reason);
  if (device !== "webgpu" || !/external instance|device.*lost|lost.*device|gpubuffer|mapasync|webgpu|gpu device/i.test(message)) return;
  ev.preventDefault();
  ctx.postMessage({ type: "error", id: currentId, gpuFailed: true, message });
});

async function withRetry<T>(id: number, load: () => Promise<T>): Promise<T> {
  const MAX_ATTEMPTS = 3;
  for (let attempt = 1; ; attempt++) {
    try { return await load(); } catch (err) {
      if (attempt >= MAX_ATTEMPTS || !(isNetworkError(err) || /interrupted/.test(String(err)))) throw err;
      ctx.postMessage({ type: "progress", id, pct: 0, msg: `Download failed — retrying (${attempt + 1}/${MAX_ATTEMPTS})…` });
      await new Promise((r) => setTimeout(r, 1500 * attempt));
    }
  }
}

async function loadG2P({ lang, espeak }: KittenVoice, get: (url: string) => Promise<Uint8Array>) {
  if (lang === "en") {
    const english = await loadEnglish(get, `${REPOS.mini}/g2p/cmu_misaki_us.json`);
    return { lang, toPhonemes: (text: string) => englishToPhonemes(english, text, vocab) };
  }
  const say = await loadEspeak(espeak, get);
  return { lang, toPhonemes: (text: string) => textToPhonemes(say, expandAbbreviations(text, lang), lang, vocab) };
}

async function prepare({ id, voice, forceWasm, cacheModels }: KittenRequest) {
  const get = (url: string, onProgress?: (loaded: number, total: number) => void) =>
    withRetry(id, () => fetchModel(url, cacheModels, onProgress));
  const repo = REPOS[voice.model];
  const progress = (pct: number, msg: string) => ctx.postMessage({ type: "progress", id, pct, msg });

  if (!session) {
    device = await detectDevice(forceWasm ? "wasm" : undefined);
    // Mini int4 has the same word error rate and speed as int8 in our tests at 57%
    // of the size, but needs fp16 shaders on the GPU. Pico is tiny either way.
    const model = voice.model === "pico" ? `kitten_tts_2_pico_${voice.lang}.onnx`
      : device === "webgpu" && !(await hasShaderF16()) ? "kitten_tts_2_mini.onnx" : "kitten_tts_2_mini_int4.onnx";
    progress(0, `Loading voice model (${device})...`);
    const [bytes, vocabBytes] = await Promise.all([
      get(`${repo}/${model}`, (loaded, total) => progress(
        total ? Math.round((loaded / total) * 100) : 0,
        `Downloading voice model — ${(loaded / 1048576).toFixed(0)}${total ? ` / ${(total / 1048576).toFixed(0)}` : ""} MB`,
      )),
      get(`${repo}/vocab.json`),
      pickOrtMirror(),
    ]);
    vocab = JSON.parse(new TextDecoder().decode(vocabBytes));
    useFloat32Phase(bytes);
    progress(100, device === "webgpu" ? "Preparing model on GPU…" : "Preparing model on CPU…");
    onDevice = true;
    session = await ort.InferenceSession.create(bytes, {
      // forceCpuNodeNames is missing from the published types
      executionProviders: device === "webgpu" ? [{ name: "webgpu", forceCpuNodeNames: LSTM_NODES } as any] : ["wasm"],
    });
    onDevice = false;
  }

  const voiceKey = `${voice.lang}:${voice.key}`;
  if (g2p?.lang !== voice.lang || style?.id !== voiceKey) {
    progress(100, `Loading ${voice.label}…`);
    const [loaded, npz] = await Promise.all([
      g2p?.lang === voice.lang ? g2p : loadG2P(voice, get),
      get(`${repo}/voices_${voice.lang}.npz`),
    ]);
    g2p = loaded;
    style = { id: voiceKey, table: readVoice(npz, voice.key) };
  }
}

/** Speak one phoneme string, trimmed and faded as in the reference code. */
async function speak(phonemes: string, speed: number, first: boolean): Promise<Float32Array> {
  const ids = [START];
  for (const c of phonemes) {
    const token = vocab[c === "(" || c === ")" ? "," : c];
    if (token !== undefined) ids.push(token);
  }
  ids.push(END, START);
  const row = Math.min(ids.length - 1, STYLE_ROWS - 1) * STYLE_SIZE;

  onDevice = true;
  const out = await session!.run({
    input_ids: new ort.Tensor("int64", BigInt64Array.from(ids, BigInt), [1, ids.length]),
    style: new ort.Tensor("float32", style!.table.slice(row, row + STYLE_SIZE), [1, STYLE_SIZE]),
    speed: new ort.Tensor("float32", [speed], [1]),
  });
  onDevice = false;
  const wave = out.waveform.data as Float32Array;
  const frames = Array.from(out.durations.data as BigInt64Array, Number);
  const perFrame = Math.max(1, Math.round(wave.length / Math.max(1, frames.reduce((a, b) => a + b, 0))));
  const lead = first ? 0 : Math.max(0, frames[0] - 1) * perFrame;
  const trail = Math.max(0, frames[frames.length - 1] - 1) * perFrame;
  const audio = lead + trail + perFrame < wave.length ? wave.slice(lead, wave.length - trail) : wave.slice();

  // Loud voices go past full scale: turn the chunk down instead of clipping it.
  let peak = 0;
  for (const v of audio) peak = Math.max(peak, Math.abs(v));
  if (!Number.isFinite(peak) || peak === 0) throw new Error("The voice model returned no sound");
  if (peak > 0.98) for (let i = 0; i < audio.length; i++) audio[i] *= 0.98 / peak;

  const fade = Math.min(120, audio.length >> 3);
  for (let i = 0; i < fade; i++) {
    audio[i] *= i / fade;
    audio[audio.length - 1 - i] *= i / fade;
  }
  return audio;
}

ctx.onmessage = async (e: MessageEvent<KittenRequest>) => {
  const { id, text, voice, speed } = e.data;
  onDevice = false;
  currentId = id;
  try {
    await prepare(e.data);
    ctx.postMessage({ type: "running", id, device });
    const parts: Float32Array[] = [];
    for (const [i, ps] of g2p!.toPhonemes(text).entries()) {
      if (i) parts.push(new Float32Array(GAP));
      parts.push(await speak(ps, speed, i === 0));
    }
    // Nothing to say (only symbols or another script): a short pause, so one
    // such line can't fail a whole document.
    if (text && !parts.length) parts.push(new Float32Array(GAP));
    const audio = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) { audio.set(p, at); at += p.length; }
    ctx.postMessage({ type: "result", id, audio, sampleRate: SAMPLE_RATE }, [audio.buffer]);
  } catch (err: any) {
    const network = isNetworkError(err) || /^HTTP \d|interrupted/.test(err?.message ?? "");
    ctx.postMessage({
      type: "error", id, gpuFailed: onDevice && device === "webgpu" && !network,
      message: network
        ? `Could not download the ${voice.label} voice. Check your connection and try again. Kokoro voices are not affected.`
        : `The ${voice.label} voice failed: ${err?.message || err}`,
    });
  }
};
