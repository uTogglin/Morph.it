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
  if (!wavFFmpegReady) wavFFmpegReady = wavFFmpeg.load({ coreURL: await cdnUrlPreload("ffmpegCore") }).then(() => {});
  await wavFFmpegReady;
  return wavFFmpeg;
}

async function reloadWavFFmpeg(): Promise<FFmpeg> {
  if (wavFFmpeg) wavFFmpeg.terminate();
  wavFFmpeg = new FFmpeg();
  wavFFmpegReady = wavFFmpeg.load({ coreURL: await cdnUrlPreload("ffmpegCore") }).then(() => {});
  await wavFFmpegReady;
  return wavFFmpeg;
}

async function wavFFExec(ff: FFmpeg, args: string[]): Promise<void> {
  const code = await ff.exec(args);
  if (typeof code === "number" && code !== 0) throw new Error(`FFmpeg exited with code ${code}`);
}

async function extractAudioAsWav(file: File): Promise<Uint8Array> {
  let ff: FFmpeg;
  try {
    ff = await getWavFFmpeg();
  } catch {
    ff = await reloadWavFFmpeg();
  }
  const ext = file.name.split(".").pop()?.toLowerCase() ?? "mp4";
  const tmpIn = "whisper_in." + ext;
  const tmpOut = "whisper_out.wav";

  const buf = await file.arrayBuffer();
  await ff.writeFile(tmpIn, new Uint8Array(buf));
  await wavFFExec(ff, ["-i", tmpIn, "-ar", "16000", "-ac", "1", "-f", "wav", tmpOut]);

  const data = await ff.readFile(tmpOut);
  const result = data instanceof Uint8Array ? data : new TextEncoder().encode(data as string);
  await ff.deleteFile(tmpIn);
  await ff.deleteFile(tmpOut);
  return result;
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

function whisperRequest(
  msg: any,
  transfer: Transferable[],
  onGpu: boolean,
  onProgress?: (stage: string, pct: number) => void,
): Promise<any> {
  whisperWorker ??= new Worker(
    new URL('./whisper-worker.ts', import.meta.url),
    { type: 'module' }
  );
  const worker = whisperWorker;
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const fail = (err: Error) => {
      clearTimeout(timer);
      if (worker === whisperWorker) dropWhisperWorker();
      reject(err);
    };
    const armTimer = () => {
      clearTimeout(timer);
      if (onGpu) timer = setTimeout(() => fail(new WhisperGpuError("GPU stalled")), GPU_STALL_MS);
    };
    worker.onmessage = (e: MessageEvent) => {
      const data = e.data;
      armTimer();
      if (data.type === 'progress') onProgress?.(data.msg, data.pct);
      else if (data.type === 'loaded' || data.type === 'result') { clearTimeout(timer); resolve(data); }
      else if (data.type === 'error') fail(data.gpuFailed ? new WhisperGpuError(data.message) : new Error(data.message));
    };
    worker.onerror = (e) => fail(new Error(e.message || "The transcription worker failed to start"));
    worker.postMessage(msg, transfer);
    armTimer();
  });
}

/** Load the model and transcribe, starting over on CPU if the GPU fails. */
async function transcribe(
  wavBytes: Uint8Array,
  modelKey: string,
  language: string | undefined,
  onProgress?: (stage: string, pct: number) => void,
): Promise<any> {
  const aiDevice = (() => { try { return localStorage.getItem("convert-ai-device") ?? "auto"; } catch { return "auto"; } })();
  const onGpu = aiDevice !== "wasm" && !whisperGpuFailed;
  try {
    const { device } = await whisperRequest(
      { type: 'load', modelKey, forceDevice: onGpu ? undefined : "wasm", cacheModels: getCachePref() === "yes" },
      [], onGpu, onProgress,
    );
    loadedModelKey = modelKey;

    // WAV format: 44 byte header, then PCM data (16-bit LE)
    const audioData = new Float32Array((wavBytes.length - 44) / 2);
    const dataView = new DataView(wavBytes.buffer, wavBytes.byteOffset + 44);
    for (let i = 0; i < audioData.length; i++) {
      audioData[i] = dataView.getInt16(i * 2, true) / 32768;
    }
    return await whisperRequest(
      { type: 'transcribe', modelKey, audioData, options: { language } },
      [audioData.buffer], device === "webgpu", onProgress,
    );
  } catch (err) {
    if (!(err instanceof WhisperGpuError)) throw err;
    console.warn("[Whisper] GPU failed, switching to CPU:", err.message);
    whisperGpuFailed = true;
    onProgress?.("GPU unavailable — continuing on CPU (slower)…", 10);
    return transcribe(wavBytes, modelKey, language, onProgress);
  }
}

/**
 * Check if any Whisper model has been loaded into memory.
 */
export function isWhisperLoaded(): boolean {
  return loadedModelKey !== null;
}

/**
 * Format seconds to SRT timestamp: HH:MM:SS,mmm
 */
function formatSrtTime(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  const ms = Math.round((seconds % 1) * 1000);
  return (
    String(h).padStart(2, "0") + ":" +
    String(m).padStart(2, "0") + ":" +
    String(s).padStart(2, "0") + "," +
    String(ms).padStart(3, "0")
  );
}

export interface GenerateSubtitleOptions {
  language?: string;
  model?: "base" | "small" | "medium" | "large-v3-turbo";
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
  const modelKey = options?.model || "large-v3-turbo";
  const language = options?.language || undefined;

  // Step 1: Extract audio as WAV (16kHz mono)
  onProgress?.("Extracting audio...", 5);
  const wavBytes = await extractAudioAsWav(file);

  // Step 2: Load the Whisper model and transcribe in the worker
  const result = await transcribe(wavBytes, modelKey, language, onProgress);

  // Step 3: Format output as SRT
  onProgress?.("Formatting subtitles...", 90);

  const chunks: Array<{ text: string; timestamp: [number, number | null] }> =
    result.chunks || [];

  if (chunks.length === 0 && result.text) {
    chunks.push({ text: result.text.trim(), timestamp: [0, null] });
  }

  let srt = "";
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    const start = chunk.timestamp[0] ?? 0;
    const end = chunk.timestamp[1] ?? (chunks[i + 1]?.timestamp[0] ?? start + 5);
    const text = chunk.text.trim();
    if (!text) continue;

    srt += `${i + 1}\n`;
    srt += `${formatSrtTime(start)} --> ${formatSrtTime(end)}\n`;
    srt += `${text}\n\n`;
  }

  if (!srt.trim()) {
    srt = "1\n00:00:00,000 --> 00:00:05,000\n(No speech detected)\n\n";
  }

  onProgress?.("Done!", 100);

  const baseName = file.name.replace(/\.[^.]+$/, "");
  const encoder = new TextEncoder();
  return {
    name: `${baseName}_subtitles.srt`,
    bytes: encoder.encode(srt),
  };
}
