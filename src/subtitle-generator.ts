import type { FileData } from "./FormatHandler.ts";
import { FFmpeg } from "@ffmpeg/ffmpeg";
import type { LogEvent } from "@ffmpeg/ffmpeg";
import { cdnUrlPreload } from "./cdn.ts";
import { getCachePref } from "./cached-fetch.ts";

// ── Lazy FFmpeg instance for audio extraction ─────────────────────────────────
let wavFFmpeg: FFmpeg | null = null;
let wavFFmpegReady: Promise<void> | null = null;

async function getWavFFmpeg(): Promise<FFmpeg> {
  if (!wavFFmpeg) wavFFmpeg = new FFmpeg();
  const ff = wavFFmpeg;
  if (!wavFFmpegReady) wavFFmpegReady = ff.load({ coreURL: await cdnUrlPreload("ffmpegCore") }).then(() => {});
  await wavFFmpegReady;
  return ff;
}

async function reloadWavFFmpeg(): Promise<FFmpeg> {
  if (wavFFmpeg) wavFFmpeg.terminate();
  wavFFmpeg = new FFmpeg();
  wavFFmpegReady = wavFFmpeg.load({ coreURL: await cdnUrlPreload("ffmpegCore") }).then(() => {});
  await wavFFmpegReady;
  return wavFFmpeg;
}

/** A file that can't be listened to. The message is for the person. */
export class SoundError extends Error {}

async function extractAudioAsWav(file: File, signal?: AbortSignal): Promise<Uint8Array> {
  let ff: FFmpeg;
  try {
    ff = await getWavFFmpeg();
  } catch {
    ff = await reloadWavFFmpeg();
  }
  signal?.throwIfAborted();
  const ext = file.name.match(/\.(\w+)$/)?.[1].toLowerCase() ?? "mp4";
  const tmpIn = "whisper_in." + ext;
  const tmpOut = "whisper_out.wav";

  const log: string[] = [];
  const onLog = ({ message }: LogEvent) => { log.push(message); if (log.length > 60) log.shift(); };
  const stop = () => { ff.terminate(); wavFFmpeg = wavFFmpegReady = null; };
  signal?.addEventListener("abort", stop);
  ff.on("log", onLog);
  try {
    await ff.writeFile(tmpIn, new Uint8Array(await file.arrayBuffer()));
    const code = await ff.exec(["-i", tmpIn, "-vn", "-ar", "16000", "-ac", "1", "-f", "wav", tmpOut]);
    if (code !== 0) {
      throw new SoundError(/does not contain any stream|matches no streams/i.test(log.join("\n"))
        ? "There is no sound in this file."
        : "This file can’t be read. It may be damaged, or not a sound or video file.");
    }
    const data = await ff.readFile(tmpOut);
    return data instanceof Uint8Array ? data : new TextEncoder().encode(data as string);
  } catch (err) {
    signal?.throwIfAborted();
    throw err;
  } finally {
    signal?.removeEventListener("abort", stop);
    ff.off("log", onLog);
    if (!signal?.aborted) for (const name of [tmpIn, tmpOut]) await ff.deleteFile(name).catch(() => {});
  }
}

/** The values of a 16-bit WAV file, which start after the word "data" and a size */
function samplesOf(wav: Uint8Array): Float32Array {
  let at = 12;
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  while (at + 8 < wav.length && view.getUint32(at) !== 0x64617461) at += 8 + view.getUint32(at + 4, true);
  at += 8;
  const samples = new Float32Array(Math.max(0, wav.length - at) >> 1);
  for (let i = 0; i < samples.length; i++) samples[i] = view.getInt16(at + i * 2, true) / 32768;
  return samples;
}

// ── Whisper STT via Web Worker ──────────────────────────────────────────────
let whisperWorker: Worker | null = null;
let loadedModelKey: string | null = null;

let whisperGpuFailed = false;   // GPU failed once: use CPU until reload
const GPU_STALL_MS = 120_000;   // no message for this long = GPU is hung

class WhisperGpuError extends Error {}

/** Discard the worker. ONNX Runtime can't be reused in it after a failure. */
function dropWhisperWorker() {
  whisperWorker?.terminate();
  whisperWorker = null;
  loadedModelKey = null;
}

/** Settles when the worker is free: a stopped recording ends a moment later than its request */
let whisperFree: Promise<void> = Promise.resolve();

async function whisperRequest(
  msg: any,
  transfer: Transferable[],
  onGpu: boolean,
  onProgress?: (stage: string, pct: number) => void,
  signal?: AbortSignal,
): Promise<any> {
  await whisperFree;
  signal?.throwIfAborted();
  whisperWorker ??= new Worker(
    new URL('./whisper-worker.ts', import.meta.url),
    { type: 'module' }
  );
  const worker = whisperWorker;
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let free!: () => void;
    whisperFree = new Promise(done => { free = done; });
    const end = () => { clearTimeout(timer); signal?.removeEventListener("abort", stop); free(); };
    const fail = (err: Error) => {
      end();
      if (worker === whisperWorker) dropWhisperWorker();
      reject(err);
    };
    // A download ends at once. While listening, the worker is asked to stop, so that the model stays loaded.
    const stop = () => {
      if (msg.type === "load") { fail(signal!.reason); return; }
      worker.postMessage({ type: "cancel" });
      reject(signal!.reason);
    };
    signal?.addEventListener("abort", stop);
    const armTimer = () => {
      clearTimeout(timer);
      if (onGpu) timer = setTimeout(() => fail(new WhisperGpuError("GPU stalled")), GPU_STALL_MS);
    };
    worker.onmessage = (e: MessageEvent) => {
      const data = e.data;
      armTimer();
      if (data.type === 'progress') { if (!signal?.aborted) onProgress?.(data.msg, data.pct); }
      else if (data.type === 'loaded' || data.type === 'result') { end(); resolve(data); }
      else if (data.type === 'error') fail(data.gpuFailed ? new WhisperGpuError(data.message) : new Error(data.message));
    };
    worker.onerror = (e) => fail(new Error(e.message || "The transcription worker failed to start"));
    worker.postMessage(msg, transfer);
    armTimer();
  });
}

/** Load the model and transcribe, starting over on CPU if the GPU fails. */
async function transcribe(
  samples: Float32Array,
  /** Once more from the start: the worker takes the samples, and a second try needs them again */
  again: () => Float32Array,
  modelKey: string,
  language: string | undefined,
  onProgress?: (stage: string, pct: number) => void,
  signal?: AbortSignal,
): Promise<any> {
  const aiDevice = (() => { try { return localStorage.getItem("convert-ai-device") ?? "auto"; } catch { return "auto"; } })();
  const onGpu = aiDevice !== "wasm" && !whisperGpuFailed;
  try {
    const { device } = await whisperRequest(
      { type: 'load', modelKey, forceDevice: onGpu ? undefined : "wasm", cacheModels: getCachePref() === "yes" },
      [], onGpu, onProgress, signal,
    );
    loadedModelKey = modelKey;

    const audioData = samples.length ? samples : again();
    return await whisperRequest(
      { type: 'transcribe', modelKey, audioData, options: { language } },
      [audioData.buffer], device === "webgpu", onProgress, signal,
    );
  } catch (err) {
    if (!(err instanceof WhisperGpuError)) throw err;
    console.warn("[Whisper] GPU failed, switching to CPU:", err.message);
    whisperGpuFailed = true;
    onProgress?.("GPU unavailable — continuing on CPU (slower)…", 10);
    return transcribe(samples, again, modelKey, language, onProgress, signal);
  }
}

/**
 * Check if any Whisper model has been loaded into memory.
 */
export function isWhisperLoaded(): boolean {
  return loadedModelKey !== null;
}

/** One line of what was said. Times in seconds. */
export interface SpokenLine { start: number; end: number; text: string }

/** 3723.5 as 01:02:03,500. Counted in whole milliseconds, so that nothing can round up to ",1000". */
function subtitleTime(seconds: number, dot: "," | "."): string {
  const ms = Math.max(0, Math.round(seconds * 1000)), pad = (n: number, size = 2) => String(Math.floor(n)).padStart(size, "0");
  return `${pad(ms / 3600000)}:${pad(ms / 60000 % 60)}:${pad(ms / 1000 % 60)}${dot}${pad(ms % 1000, 3)}`;
}

/** Empty lines are left out, and the numbers have no gaps */
const written = (lines: SpokenLine[]) => lines.map(l => ({ ...l, text: l.text.replace(/\s+/g, " ").trim() })).filter(l => l.text);

export const toSrt = (lines: SpokenLine[]): string => written(lines).map((l, i) =>
  `${i + 1}\n${subtitleTime(l.start, ",")} --> ${subtitleTime(l.end, ",")}\n${l.text.replace(/-->/g, "→")}\n\n`).join("");

/** Same shape as the WebVTT writer of the converter (handlers/requested/subtitles.ts), which reads tags in the text and so can't take it as it is */
export const toVtt = (lines: SpokenLine[]): string => "WEBVTT\n\n" + written(lines).map(l =>
  `${subtitleTime(l.start, ".")} --> ${subtitleTime(l.end, ".")}\n${l.text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}\n`).join("\n");

/** A pause this long starts a new paragraph, in seconds */
const PARAGRAPH = 1.5;
export const startsParagraph = (lines: SpokenLine[], i: number) => i > 0 && lines[i].start - lines[i - 1].end >= PARAGRAPH;

/** Chinese and Japanese have no spaces between words */
const NO_SPACE = /[\u3000-\u30ff\u3400-\u9fff\uff00-\uffef]/;

/** The text without times. `breaks` are more places where a paragraph starts. */
export function toText(lines: SpokenLine[], breaks: (index: number) => boolean = i => startsParagraph(lines, i)): string {
  let out = "", paragraph = false;
  lines.forEach((line, i) => {
    paragraph ||= breaks(i);
    const text = line.text.replace(/\s+/g, " ").trim();
    if (!text) return;
    if (out) out += paragraph ? "\n\n" : NO_SPACE.test(out.at(-1)!) && NO_SPACE.test(text[0]) ? "" : " ";
    out += text;
    paragraph = false;
  });
  return out;
}

export interface GenerateSubtitleOptions {
  language?: string;
  model?: "base" | "small" | "medium" | "large-v3-turbo";
}

export interface ListenOptions extends GenerateSubtitleOptions {
  signal?: AbortSignal;
  /** The sound as it is given to the model: 16000 values a second */
  onSound?: (samples: Float32Array) => void;
}

/** What was said in a sound or video file. No lines if nothing was. */
export async function listen(
  file: File,
  onProgress?: (stage: string, pct: number) => void,
  { language, model = "large-v3-turbo", signal, onSound }: ListenOptions = {},
): Promise<{ lines: SpokenLine[]; duration: number }> {
  signal?.throwIfAborted();
  // Step 1: Extract audio as WAV (16kHz mono)
  onProgress?.("Extracting audio...", 5);
  const wav = await extractAudioAsWav(file, signal);
  const samples = samplesOf(wav);
  const duration = samples.length / 16000;
  onSound?.(samples);
  // The model makes up words for complete silence
  if (!samples.some(v => Math.abs(v) > 0.0005)) return { lines: [], duration };

  // Step 2: Load the Whisper model and transcribe in the worker
  const result = await transcribe(samples, () => samplesOf(wav), model, language || undefined, onProgress, signal);

  const chunks: Array<{ text: string; timestamp: [number, number | null] }> = result.chunks || [];
  if (chunks.length === 0 && result.text) chunks.push({ text: result.text.trim(), timestamp: [0, null] });

  const lines = chunks.map(({ text, timestamp }, i) => {
    const start = timestamp[0] ?? 0;
    return { start, end: Math.max(start, timestamp[1] ?? chunks[i + 1]?.timestamp[0] ?? start + 5), text: text.trim() };
  }).filter(l => l.text && !/^\[\s*BLANK_AUDIO\s*\]$/i.test(l.text));
  return { lines, duration };
}

/**
 * Generate subtitles from a video file using Whisper AI.
 * Returns an SRT file as FileData.
 */
export async function generateSubtitles(
  file: File,
  onProgress?: (stage: string, pct: number) => void,
  options?: GenerateSubtitleOptions,
): Promise<FileData> {
  const { lines } = await listen(file, onProgress, options);
  onProgress?.("Formatting subtitles...", 90);
  const srt = toSrt(lines.length ? lines : [{ start: 0, end: 5, text: "(No speech detected)" }]);
  onProgress?.("Done!", 100);
  return { name: `${file.name.replace(/\.[^.]+$/, "")}_subtitles.srt`, bytes: new TextEncoder().encode(srt) };
}
