import { FFmpeg } from "@ffmpeg/ffmpeg";
import { cdnUrlPreload } from "./cdn.ts";
import { getCachePref } from "./cached-fetch.ts";
import { speakKitten, stopKitten } from "./kitten-tts.ts";
import { settings } from "./settings/store.ts";
import { parseKittenVoice, savedVoice } from "./tts-voices.ts";

export { savedVoice };
import { chunkTextForTTS } from "./utils/tts-player.ts";

// ── FFmpeg instance for WAV→MP3 ────────────────────────────────────────────
let speechFFmpeg: FFmpeg | null = null;
let speechFFmpegReady: Promise<void> | null = null;

async function getSpeechFFmpeg(): Promise<FFmpeg> {
  if (!speechFFmpeg) speechFFmpeg = new FFmpeg();
  const ff = speechFFmpeg;
  // A failed start is forgotten, so that the next try can work
  speechFFmpegReady ??= cdnUrlPreload("ffmpegCore").then(coreURL => ff.load({ coreURL })).then(() => {}, err => { speechFFmpegReady = null; throw err; });
  await speechFFmpegReady;
  return ff;
}

// ── Kokoro TTS via Web Worker ───────────────────────────────────────────────
let kokoroWorker: Worker | null = null;
let kokoroOnGpu = false;        // the current worker may be using the GPU
let kokoroGpuFailures = 0;      // in a row; reset by a successful GPU generation
const MAX_GPU_FAILURES = 2;     // after this many, stay on CPU until reload
const GPU_STALL_MS = 60_000;    // no sign of life for this long = GPU is hung
let kokoroInitPromise: Promise<void> | null = null;
let kokoroInitResolve: (() => void) | null = null;
let kokoroInitReject: ((e: Error) => void) | null = null;
let kokoroInitTimer: ReturnType<typeof setTimeout> | undefined;
let kokoroProgressCb: ((pct: number, msg: string) => void) | null = null;
let kokoroGenId = 0;
const pendingGens = new Map<number, { resolve: (r: any) => void; reject: (e: Error) => void }>();

/** The GPU worker died or hung and was discarded; the caller should try again. */
class KokoroGpuError extends Error {}

/** Throw the worker away and fail whatever was waiting on it. */
function dropKokoroWorker(err: Error) {
  clearTimeout(kokoroInitTimer);
  kokoroWorker?.terminate();
  kokoroWorker = null;
  kokoroInitPromise = null;
  const waiting = [...pendingGens.values()];
  pendingGens.clear();
  kokoroInitReject?.(err);
  kokoroInitResolve = kokoroInitReject = null;
  for (const p of waiting) p.reject(err);
}

function onKokoroGpuFailure(message: string, giveUp: boolean) {
  // Don't retry a failed load or a hang: neither is likely to go better, and
  // each hang costs a full timeout.
  kokoroGpuFailures = giveUp ? MAX_GPU_FAILURES : kokoroGpuFailures + 1;
  console.warn("[Kokoro] GPU failed:", message);
  kokoroProgressCb?.(0, kokoroGpuFailures >= MAX_GPU_FAILURES
    ? "GPU unavailable — continuing on CPU (slower but stable)…"
    : "GPU hiccup — restarting…");
  dropKokoroWorker(new KokoroGpuError(message));
}

function armKokoroInitTimer() {
  clearTimeout(kokoroInitTimer);
  if (kokoroOnGpu && kokoroInitReject) {
    kokoroInitTimer = setTimeout(() => onKokoroGpuFailure("GPU model load stalled", true), GPU_STALL_MS);
  }
}

function startKokoroWorker(): Promise<void> {
  const aiDevice = (() => { try { return localStorage.getItem("convert-ai-device") ?? "auto"; } catch { return "auto"; } })();
  const forceWasm = aiDevice === "wasm" || kokoroGpuFailures >= MAX_GPU_FAILURES;
  kokoroOnGpu = !forceWasm;
  const worker = kokoroWorker = new Worker(
    new URL('./kokoro-worker.ts', import.meta.url),
    { type: 'module' }
  );
  const ready = new Promise<void>((resolve, reject) => {
    kokoroInitResolve = resolve;
    kokoroInitReject = reject;
  });
  worker.onmessage = (e: MessageEvent) => {
    if (worker !== kokoroWorker) return;
    const msg = e.data;
    switch (msg.type) {
      case 'progress':
        armKokoroInitTimer();
        kokoroProgressCb?.(msg.pct, msg.msg);
        break;
      case 'ready':
        clearTimeout(kokoroInitTimer);
        kokoroOnGpu = msg.device === "webgpu";
        kokoroInitResolve?.();
        kokoroInitResolve = kokoroInitReject = null;
        break;
      case 'result': {
        if (kokoroOnGpu) kokoroGpuFailures = 0;
        const p = pendingGens.get(msg.id);
        if (p) { pendingGens.delete(msg.id); p.resolve({ data: msg.audio, sampling_rate: msg.sampleRate }); }
        break;
      }
      case 'error': {
        if (msg.gpuFailed) { onKokoroGpuFailure(msg.message, !!kokoroInitReject); break; }
        if (msg.id != null) {
          const p = pendingGens.get(msg.id);
          if (p) { pendingGens.delete(msg.id); p.reject(new Error(msg.message)); }
        } else {
          dropKokoroWorker(new Error(msg.message));
        }
        break;
      }
    }
  };
  worker.onerror = (e) => {
    if (worker === kokoroWorker) dropKokoroWorker(new Error(e.message || "The speech worker failed to start"));
  };
  worker.postMessage({ type: 'init', forceDevice: forceWasm ? "wasm" : undefined, cacheModels: getCachePref() === "yes" });
  armKokoroInitTimer();
  return ready;
}

/** Resolve once a worker is ready, moving to CPU if the GPU can't load the model. */
async function ensureKokoro(): Promise<void> {
  for (;;) {
    try {
      return await (kokoroInitPromise ??= startKokoroWorker());
    } catch (err) {
      if (!(err instanceof KokoroGpuError)) throw err;
    }
  }
}

function generateOnce(text: string, opts: { voice: string; speed: number }): Promise<any> {
  return new Promise((resolve, reject) => {
    const id = ++kokoroGenId;
    const timer = kokoroOnGpu
      ? setTimeout(() => onKokoroGpuFailure("GPU generation stalled", true), GPU_STALL_MS)
      : undefined;
    pendingGens.set(id, {
      resolve: (r) => { clearTimeout(timer); resolve(r); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    kokoroWorker!.postMessage({ type: 'generate', id, text, voice: opts.voice, speed: opts.speed });
  });
}

const kokoroProxy = {
  // Retry each chunk a couple of times: on a long document a single transient
  // failure (a stray empty-audio result) would otherwise abort the whole job
  // after most of the work is already done. GPU failures don't use up a retry:
  // the chunk is redone in a fresh worker, on CPU after two failures in a row.
  async generate(text: string, opts: { voice: string; speed: number }): Promise<any> {
    const MAX_ATTEMPTS = 3;
    for (let attempt = 1; ;) {
      await ensureKokoro();
      try {
        return await generateOnce(text, opts);
      } catch (err) {
        if (err instanceof KokoroGpuError) continue;
        if (attempt >= MAX_ATTEMPTS) throw err;
        await new Promise((r) => setTimeout(r, 300 * attempt++));
      }
    }
  }
};

export async function getKokoro(onProgress?: (pct: number, msg: string) => void): Promise<any> {
  if (!kokoroInitPromise) kokoroProgressCb = onProgress ?? null;
  await ensureKokoro();
  return kokoroProxy;
}

// Together the two engines take over 3 GB, so only one is ever loaded: calls
// take turns, and each unloads the other engine first.
const TTS_IDLE_MS = 3 * 60_000;
let ttsTurn: Promise<unknown> = Promise.resolve();
let ttsIdleTimer: ReturnType<typeof setTimeout> | undefined;

const stopKokoro = () => dropKokoroWorker(new Error("The speech model was unloaded"));

/** The engine that speaks `voice`: Kokoro for English, Kitten for the rest. */
export const getTts = (voice: string, onProgress?: (pct: number, msg: string) => void): Promise<any> => openTts(voice, onProgress);

/** The same. `signal` stops the download, or the wait for another text that is being spoken. */
async function openTts(voice: string, onProgress?: (pct: number, msg: string) => void, signal?: AbortSignal): Promise<any> {
  const kitten = parseKittenVoice(voice);
  const inTurn = <T>(run: () => Promise<T>): Promise<T> => {
    const result = ttsTurn.then(async () => {
      signal?.throwIfAborted();
      clearTimeout(ttsIdleTimer);
      if (kitten) stopKokoro(); else stopKitten();
      try { return await run(); } finally {
        ttsIdleTimer = setTimeout(() => { stopKokoro(); stopKitten(); }, TTS_IDLE_MS);
      }
    });
    ttsTurn = result.catch(() => {});
    return result;
  };
  await inTurn(async () => {
    const stop = () => { if (kitten) stopKitten(signal!.reason); else dropKokoroWorker(signal!.reason); };
    signal?.addEventListener("abort", stop);
    try { await (kitten ? speakKitten("", kitten, 1, onProgress) : getKokoro(onProgress)); }
    finally { signal?.removeEventListener("abort", stop); }
  });
  return {
    generate: (text: string, opts: { voice: string; speed: number }) =>
      inTurn(() => kitten ? speakKitten(text, kitten, opts.speed, onProgress) : kokoroProxy.generate(text, opts)),
  };
}

// ── Spoken-weight: estimate how long TTS takes to say a word ────────────────
// CJK characters are single chars but full syllables; digits expand to words;
// punctuation is near-silent; Latin length roughly maps to duration.
function isCJK(code: number): boolean {
  return (code >= 0x4E00 && code <= 0x9FFF)   // CJK Unified Ideographs
      || (code >= 0x3400 && code <= 0x4DBF)   // CJK Extension A
      || (code >= 0x3040 && code <= 0x309F)   // Hiragana
      || (code >= 0x30A0 && code <= 0x30FF)   // Katakana
      || (code >= 0xAC00 && code <= 0xD7AF);  // Hangul Syllables
}

// Average spoken syllable counts for digit words (0-9)
const DIGIT_WEIGHTS: Record<string, number> = {
  "0": 4, "1": 3, "2": 3, "3": 5, "4": 4,
  "5": 4, "6": 5, "7": 5, "8": 3, "9": 4,
};

export function spokenWeight(word: string): number {
  let w = 0;
  for (let i = 0; i < word.length; i++) {
    const ch = word[i];
    const code = word.charCodeAt(i);
    if (isCJK(code)) {
      w += 4; // each CJK char ≈ a full syllable spoken aloud
    } else if (ch >= "0" && ch <= "9") {
      w += DIGIT_WEIGHTS[ch] || 4; // digit spoken as word
    } else if (/[a-zA-Z\u00C0-\u024F\u0400-\u04FF\u0600-\u06FF\u0900-\u097F]/.test(ch)) {
      w += 1; // Latin, Cyrillic, Arabic, Devanagari letters
    } else {
      w += 0.3; // punctuation, symbols — small pause
    }
  }
  return Math.max(w, 2);
}

// ── WAV encoder for concatenated Float32Array chunks ───────────────────────
/** Write the 44-byte WAV / 16-bit-PCM-mono header into `view` for `totalSamples`. */
function writeWavHeader(view: DataView, sampleRate: number, totalSamples: number) {
  const numChannels = 1;
  const bitsPerSample = 16;
  const byteRate = sampleRate * numChannels * (bitsPerSample / 8);
  const blockAlign = numChannels * (bitsPerSample / 8);
  const dataSize = totalSamples * (bitsPerSample / 8);
  // RIFF header
  writeString(view, 0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeString(view, 8, "WAVE");
  // fmt chunk
  writeString(view, 12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  // data chunk
  writeString(view, 36, "data");
  view.setUint32(40, dataSize, true);
}

export function encodeWav(samples: Float32Array, sampleRate: number): Blob {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  writeWavHeader(view, sampleRate, samples.length);

  // Write PCM samples (float → 16-bit int)
  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
    offset += 2;
  }
  return new Blob([buffer], { type: "audio/wav" });
}

const EMPTY_F32 = new Float32Array(0);

/**
 * Encode a list of audio chunks straight to a WAV Blob, without first
 * concatenating them into one giant Float32Array. Each chunk is dropped from
 * the array as soon as it's written, so peak memory is roughly half that of
 * the concatenate-then-encode approach. This is what keeps long recordings
 * (e.g. reading a whole OCR'd document aloud) from OOM-crashing the tab.
 *
 * NOTE: empties the passed `chunks` array as a side effect.
 */
export function encodeWavFromChunks(chunks: Float32Array[], sampleRate: number): Blob {
  let totalSamples = 0;
  for (const c of chunks) totalSamples += c.length;

  const buffer = new ArrayBuffer(44 + totalSamples * 2);
  const view = new DataView(buffer);
  writeWavHeader(view, sampleRate, totalSamples);

  let offset = 44;
  for (let ci = 0; ci < chunks.length; ci++) {
    const c = chunks[ci];
    for (let i = 0; i < c.length; i++) {
      const s = Math.max(-1, Math.min(1, c[i]));
      view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
      offset += 2;
    }
    chunks[ci] = EMPTY_F32; // release the source chunk for GC as we go
  }
  return new Blob([buffer], { type: "audio/wav" });
}

function writeString(view: DataView, offset: number, str: string) {
  for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
}

// ── A whole text ───────────────────────────────────────────────────────────
export interface Speech {
  wav: Blob;
  sampleRate: number;
  /** Seconds */
  duration: number;
  /** The pieces that were spoken one after the other, for the times of the words */
  parts: { text: string; samples: number }[];
  /** The loudest moment in each of 200 equal stretches, 0 to 1 */
  peaks: number[];
}

/** `done` of `total` parts are ready, or the voice is still on its way: `message` says how far */
export type SpeechProgress = { step: "voice"; percent: number; message: string } | { step: "parts"; done: number; total: number };

/**
 * Speak a text of any length. Stopping during the download ends the download; later on, the part being
 * spoken is still finished in the background, because the loaded voice would be lost otherwise.
 */
export async function makeSpeech(text: string, { voice = savedVoice(), speed = settings.ttsSpeed, onProgress, signal }: {
  voice?: string; speed?: number; onProgress?: (progress: SpeechProgress) => void; signal?: AbortSignal;
} = {}): Promise<Speech> {
  const stopped = new Promise<never>((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
  stopped.catch(() => {});
  const orStop = <T>(work: Promise<T>) => Promise.race([work, stopped]);

  const tts = await orStop(openTts(voice, (percent, message) => { if (!signal?.aborted) onProgress?.({ step: "voice", percent, message }); }, signal));
  // The models take about 300 characters at a time. Longer input is cut off or comes back without sound.
  const texts = chunkTextForTTS(text);
  const audio: Float32Array[] = [], parts: Speech["parts"] = [];
  let sampleRate = 24000;
  for (const part of texts) {
    onProgress?.({ step: "parts", done: parts.length, total: texts.length });
    const result = await orStop<any>(tts.generate(part, { voice, speed }));
    const data: Float32Array | undefined = result?.data ?? result?.audio;
    if (!(data instanceof Float32Array) || !data.length) throw new Error("The voice returned no sound. Try another voice.");
    sampleRate = result.sampling_rate || sampleRate;
    audio.push(data);
    parts.push({ text: part, samples: data.length });
  }
  const samples = parts.reduce((sum, p) => sum + p.samples, 0);
  const peaks = peaksOf(audio, 200);
  return { wav: encodeWavFromChunks(audio, sampleRate), sampleRate, duration: samples / sampleRate, parts, peaks };
}

/** The loudest moment in each of `count` equal stretches of a sound, the loudest of all being 1 */
export function peaksOf(chunks: Float32Array[], count: number): number[] {
  const total = chunks.reduce((sum, c) => sum + c.length, 0), peaks = new Array<number>(count).fill(0);
  let at = 0;
  for (const chunk of chunks) {
    // Every fourth value is plenty for a picture
    for (let i = 0; i < chunk.length; i += 4) {
      const n = Math.floor((at + i) / total * count), v = Math.abs(chunk[i]);
      if (v > peaks[n]) peaks[n] = v;
    }
    at += chunk.length;
  }
  const max = Math.max(...peaks) || 1;
  return peaks.map(p => p / max);
}

let mp3Turn: Promise<unknown> = Promise.resolve();
export function wavToMp3(wav: Blob): Promise<Blob> {
  const result = mp3Turn.then(async () => {
    const ff = await getSpeechFFmpeg();
    await ff.writeFile("input.wav", new Uint8Array(await wav.arrayBuffer()));
    try {
      const code = await ff.exec(["-i", "input.wav", "-codec:a", "libmp3lame", "-qscale:a", "2", ...(settings.privacy ? ["-map_metadata", "-1"] : []), "output.mp3"]);
      if (code !== 0) throw new Error(`FFmpeg exit code ${code}`);
      return new Blob([await ff.readFile("output.mp3") as BlobPart], { type: "audio/mpeg" });
    } finally {
      for (const name of ["input.wav", "output.mp3"]) await ff.deleteFile(name).catch(() => {});
    }
  });
  mp3Turn = result.catch(() => {});
  return result;
}
