import type { FileData } from "./FormatHandler.ts";
import { FFmpeg } from "@ffmpeg/ffmpeg";
import { fitToBitrate } from "./fit-size.ts";
import type { LogEvent } from "@ffmpeg/ffmpeg";
import { cdnUrlPreload, cdnFetch } from "./cdn.ts";
import { cachedFetch, getCachePref } from "./cached-fetch.ts";

/** What is happening to a file, for a page that shows it */
export type CompressionStep =
  | "loading"   // the encoder that comes from the network is on its way
  | "encoding"  // a first try
  | "again"     // the result was over the limit, so once more with less
  | "h264"      // H.265 can't be made in this browser
  | "webm";     // only WebM can get under the limit

/** Lets a page follow a compression and stop it */
export interface CompressionWatch {
  /** Stops the work at once, frees its memory, and makes the call throw */
  signal?: AbortSignal;
  /** Part of the current try that is done, from 0 to 1, or null when it can't be known */
  onProgress?(part: number | null): void;
  onStep?(step: CompressionStep): void;
  /** Lower the resolution and frame rate when the size limit is too tight to keep them sharp */
  fit?: boolean;
}

/** Coerce FFmpeg readFile result to Uint8Array without unnecessary copies */
function ensureUint8Array(data: Uint8Array | string): Uint8Array {
  return typeof data === 'string' ? new TextEncoder().encode(data) : data;
}

/** Returns ["-map_metadata", "-1"] when privacy mode is active, else [] */
function privacyArgs(): string[] {
  try { return localStorage.getItem("convert-privacy") === "true" ? ["-map_metadata", "-1"] : []; } catch { return []; }
}

/** Let the page react and draw. A timer, because animation frames stop in a tab that is in the background. */
const yieldToBrowser = () => new Promise<void>(r => setTimeout(r, 20));

// ── FFmpeg ──

/** One FFmpeg with its worker. A job keeps its engine for itself, so stopping one never breaks another. */
class Engine {
  private ff = new FFmpeg();
  /** The input being processed, so it can be restored after a crash wipes FFmpeg's files */
  private input: { name: string; bytes: Uint8Array } | null = null;
  watch: CompressionWatch = {};

  private async get(): Promise<FFmpeg> {
    this.watch.signal?.throwIfAborted();
    // Not loaded: first use, a failed download, or a crash that killed the worker
    if (!this.ff.loaded) {
      this.watch.onStep?.("loading");
      this.watch.onProgress?.(null);
      const coreURL = await cdnUrlPreload("ffmpegCore");
      this.watch.signal?.throwIfAborted();
      await this.ff.load(await ffmpegUrls(coreURL));
    }
    return this.ff;
  }

  /** Ends the worker and gives its memory back. Calls that are waiting for it fail. */
  stop() {
    this.ff.terminate();
    this.input = null;
  }

  /** Copy a file into FFmpeg. By default writeFile() moves the bytes, leaving the original empty. */
  async write(name: string, bytes: Uint8Array): Promise<void> {
    const ff = await this.get();
    this.input = { name, bytes };
    await ff.writeFile(name, bytes, { transfer: false });
  }

  async read(name: string): Promise<Uint8Array> {
    return ensureUint8Array(await (await this.get()).readFile(name));
  }

  async remove(...names: string[]): Promise<void> {
    for (const name of names) if (this.ff.loaded) await this.ff.deleteFile(name).catch(() => {});
    this.input = null;
  }

  async exec(args: string[]): Promise<void> {
    const checkExit = (code: number | void) => {
      if (typeof code === "number" && code !== 0) throw new Error(`FFmpeg exited with code ${code}`);
    };
    const ff = await this.get();
    try {
      checkExit(await ff.exec(args));
    } catch (e) {
      this.watch.signal?.throwIfAborted();
      if (!isCrash(e)) throw e;
      const input = this.input;
      ff.terminate();
      if (input) await this.write(input.name, input.bytes);
      checkExit(await (await this.get()).exec(args));
    }
  }

  async execWithLog(args: string[]): Promise<string> {
    const ff = await this.get();
    let log = "";
    const handler = (e: LogEvent) => { log += e.message + "\n"; };
    ff.on("log", handler);
    try {
      await this.exec(args);
    } catch {
      this.watch.signal?.throwIfAborted();
      // We still want the log even on error (e.g. probing without an output)
    } finally {
      ff.off("log", handler);
    }
    return log;
  }

  /** Runs FFmpeg and reports its progress. Fails when nothing has moved after `stallTimeout` ms. */
  async execWithProgress(args: string[], duration: number, stallTimeout = -1): Promise<void> {
    const ff = await this.get();
    let moved = false, stallTimer: ReturnType<typeof setTimeout> | undefined;
    const report = (part: number) => {
      if (!(part > 0)) return;
      moved = true;
      this.watch.onProgress?.(Math.min(part, .99));
    };
    this.watch.onProgress?.(0);
    const onProgress = (e: { progress?: number }) => report(e.progress ?? 0);
    // Also parse time= from the log as fallback (some FFmpeg builds)
    const onLog = (e: LogEvent) => {
      const seconds = parseTime(e.message.match(/time=\s*(\d+):(\d+):(\d+)\.(\d+)/));
      if (seconds > 0) moved = true;
      if (duration > 0) report(seconds / duration);
    };
    ff.on("progress", onProgress);
    ff.on("log", onLog);
    try {
      const run = this.exec(args);
      await (stallTimeout > 0 ? Promise.race([run, new Promise<never>((_, reject) => {
        stallTimer = setTimeout(() => { if (!moved) reject(new Error("FFmpeg stall timeout")); }, stallTimeout);
      })]) : run);
    } finally {
      clearTimeout(stallTimer);
      ff.off("progress", onProgress);
      ff.off("log", onLog);
    }
  }
}

let cachedCore: Promise<{ coreURL: string; wasmURL: string }> | null = null;

/**
 * With caching on, FFmpeg's core (34 MB) comes out of the Cache API through blob URLs, so it is
 * downloaded once instead of whenever the browser's own cache has let it go.
 */
async function ffmpegUrls(coreURL: string): Promise<{ coreURL: string; wasmURL?: string }> {
  if (getCachePref() !== "yes") return { coreURL };
  cachedCore ??= (async () => {
    const js = new URL(coreURL, location.href).href;
    const blobUrl = async (url: string, type: string) => {
      const response = await cachedFetch(url);
      if (!response.ok) throw new Error(`${url}: ${response.status}`);
      return URL.createObjectURL(new Blob([await response.arrayBuffer()], { type }));
    };
    const [core, wasm] = await Promise.all([blobUrl(js, "text/javascript"), blobUrl(js.replace(/\.js$/, ".wasm"), "application/wasm")]);
    return { coreURL: core, wasmURL: wasm };
  })();
  try {
    return await cachedCore;
  } catch (e) {
    cachedCore = null;
    console.warn("[compress] FFmpeg could not come from the cache, loading it directly:", e);
    return { coreURL };
  }
}

/** FFmpeg 0.13 rejects with an Error and stops its worker; older versions threw a string */
function isCrash(e: unknown): boolean {
  return /out of bounds|RuntimeError|crashed/i.test(String(e));
}

/** Engines without work. Usually there is just one, which is used again and again. */
const idle: Engine[] = [];
let idleTimer: ReturnType<typeof setTimeout> | undefined;
const IDLE_MS = 2 * 60_000;

async function withEngine<T>(watch: CompressionWatch, job: (engine: Engine) => Promise<T>): Promise<T> {
  watch.signal?.throwIfAborted();
  const engine = idle.pop() ?? new Engine();
  engine.watch = watch;
  const stop = () => engine.stop();
  watch.signal?.addEventListener("abort", stop, { once: true });
  try {
    return await job(engine);
  } finally {
    watch.signal?.removeEventListener("abort", stop);
    engine.watch = {};
    if (watch.signal?.aborted || idle.length) engine.stop();
    else idle.push(engine);
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { for (const e of idle.splice(0)) e.stop(); }, IDLE_MS);
  }
}

// ── Lazy ImageMagick init ──

let magickReady: Promise<void> | null = null;

async function ensureMagick(): Promise<void> {
  if (!magickReady) {
    magickReady = (async () => {
      const { initializeImageMagick } = await import("@imagemagick/magick-wasm");
      const wasmResponse = await cdnFetch("magickWasm");
      const wasmBytes = new Uint8Array(await wasmResponse.arrayBuffer());
      await initializeImageMagick(wasmBytes);
    })();
  }
  await magickReady;
}

// ── File type detection ──

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "webp", "gif", "bmp", "tiff", "tif", "avif", "ico", "heif", "heic"]);
const VIDEO_EXTS = new Set(["mp4", "webm", "avi", "mov", "mkv", "flv", "wmv", "ogv", "m4v", "3gp", "ts", "mts", "hevc", "h265"]);
const AUDIO_EXTS = new Set(["mp3", "ogg", "wav", "flac", "aac", "wma", "m4a", "opus", "oga", "weba"]);

function getExt(name: string): string {
  return (name.split(".").pop() ?? "").toLowerCase();
}

function getMediaType(name: string): "image" | "video" | "audio" | "unknown" {
  const ext = getExt(name);
  if (IMAGE_EXTS.has(ext)) return "image";
  if (VIDEO_EXTS.has(ext)) return "video";
  if (AUDIO_EXTS.has(ext)) return "audio";
  return "unknown";
}

// ── Duration parsing ──

/** Seconds in a "00:01:23.45" that was matched in four parts */
function parseTime(match: RegExpMatchArray | null): number {
  if (!match) return 0;
  return parseInt(match[1]) * 3600 + parseInt(match[2]) * 60 + parseInt(match[3]) + parseInt(match[4]) / 100;
}

const parseDuration = (log: string) => parseTime(log.match(/Duration:\s*(\d+):(\d+):(\d+)\.(\d+)/));

// ── Image compression ──

async function compressImage(engine: Engine, file: FileData, targetBytes: number, mode: "auto" | "lossy"): Promise<FileData> {
  const ext = getExt(file.name);
  // ImageMagick.read() only sees the first frame, which would drop the animation
  if (ext === "gif") return compressGif(engine, file, targetBytes);

  await ensureMagick();
  const { ImageMagick, MagickFormat } = await import("@imagemagick/magick-wasm");

  const baseName = file.name.replace(/\.[^.]+$/, "");
  const losslessFormats = new Set(["png", "bmp", "tiff", "tif"]);
  const qualityFormats = new Set(["jpg", "jpeg", "webp", "avif", "heif", "heic"]);

  const extToFmt: Record<string, typeof MagickFormat[keyof typeof MagickFormat]> = {
    png: MagickFormat.Png, jpg: MagickFormat.Jpeg, jpeg: MagickFormat.Jpeg,
    webp: MagickFormat.WebP, gif: MagickFormat.Gif, bmp: MagickFormat.Bmp,
    tiff: MagickFormat.Tiff, tif: MagickFormat.Tiff, ico: MagickFormat.Ico,
    avif: MagickFormat.Avif,
  };

  const updateProgress = async (step: number, total: number) => {
    engine.watch.signal?.throwIfAborted();
    engine.watch.onProgress?.(step / total);
    await yieldToBrowser();
  };

  // Helper: encode image at given quality
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const encodeAt = (quality: number, fmt: any, resize?: { w: number; h: number }): Uint8Array => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return ImageMagick.read(file.bytes as any, (img: any) => {
      img.strip();
      if (resize) img.resize(resize.w, resize.h);
      img.quality = quality;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return img.write(fmt, (out: any) => new Uint8Array(out));
    });
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const getDims = (): { w: number; h: number } => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return ImageMagick.read(file.bytes as any, (img: any) => ({
      w: img.width as number, h: img.height as number,
    }));
  };

  // Lossless attempt (auto mode): strip metadata and re-export
  if (mode === "auto") {
    const fmt = extToFmt[ext] ?? MagickFormat.Png;
    try {
      const optimized = encodeAt(100, fmt);
      if (optimized && optimized.length <= targetBytes) {
        return { name: file.name, bytes: optimized };
      }
    } catch { /* fall through */ }
  }

  // Lossy: binary search on quality for formats that support it
  if (qualityFormats.has(ext)) {
    const fmt = extToFmt[ext]!;
    let lo = 5, hi = 95;
    let bestBytes: Uint8Array = file.bytes;
    let found = false;

    for (let i = 0; i < 8; i++) {
      await updateProgress(i + 1, 8);
      const mid = Math.round((lo + hi) / 2);
      try {
        const result = encodeAt(mid, fmt);
        if (result.length <= targetBytes) {
          bestBytes = result;
          found = true;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      } catch { break; }
    }

    if (found) return { name: file.name, bytes: bestBytes };

    // Quality alone wasn't enough — resize + quality
    const dims = getDims();
    return await resizeToFit(file, targetBytes, ext, fmt, dims, encodeAt, updateProgress);
  }

  // Lossless format (PNG/BMP/TIFF) that's still too big → convert to WebP lossy
  if (losslessFormats.has(ext)) {
    let lo = 5, hi = 95;
    let bestBytes: Uint8Array | null = null;

    for (let i = 0; i < 8; i++) {
      await updateProgress(i + 1, 8);
      const mid = Math.round((lo + hi) / 2);
      try {
        const result = encodeAt(mid, MagickFormat.WebP);
        if (result.length <= targetBytes) {
          bestBytes = result;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      } catch { break; }
    }

    if (bestBytes) return { name: baseName + ".webp", bytes: bestBytes };

    // Resize too
    const dims = getDims();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const resized = await resizeToFit(file, targetBytes, "webp", MagickFormat.WebP, dims, encodeAt);
    return { name: baseName + ".webp", bytes: resized.bytes };
  }

  return file;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function resizeToFit(
  file: FileData, targetBytes: number, outExt: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  outFmt: any, dims: { w: number; h: number },
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  encodeAt: (quality: number, fmt: any, resize?: { w: number; h: number }) => Uint8Array,
  progressFn?: (step: number, total: number) => Promise<void> | void
): Promise<FileData> {
  const baseName = file.name.replace(/\.[^.]+$/, "");
  let lo = 0.1, hi = 1.0;
  let bestBytes: Uint8Array = file.bytes;
  let found = false;

  for (let i = 0; i < 6; i++) {
    if (progressFn) await progressFn(i + 1, 6);
    const scale = (lo + hi) / 2;
    const w = Math.round(dims.w * scale);
    const h = Math.round(dims.h * scale);

    try {
      const result = encodeAt(70, outFmt, { w, h });
      if (result.length <= targetBytes) {
        bestBytes = result;
        found = true;
        lo = scale;
      } else {
        hi = scale;
      }
    } catch { break; }
  }

  if (!found) {
    console.warn(`Could not compress "${file.name}" to target size.`);
  }

  return { name: baseName + "." + outExt, bytes: bestBytes };
}

async function compressGif(engine: Engine, file: FileData, targetBytes: number, quality: CompressQuality = "balanced"): Promise<FileData> {
  const inputName = "compress_input.gif";
  const outputName = "compress_output.gif";

  await engine.write(inputName, file.bytes);

  // No target size: one pass with the preset's settings
  if (targetBytes === 0) {
    const { fps, colors, scale } = QUALITY_PRESETS[quality].gif;
    const vf = `fps='min(${fps},source_fps)',scale=iw*${scale}:-1:flags=lanczos,split[s0][s1];[s0]palettegen=max_colors=${colors}[p];[s1][p]paletteuse`;
    await engine.execWithProgress(["-hide_banner", "-y", "-i", inputName, "-vf", vf, ...privacyArgs(), outputName], 0);
    const bytes = await engine.read(outputName);
    await engine.remove(inputName, outputName);
    return { name: file.name, bytes };
  }

  const fpsOptions = [15, 10, 8];
  let bestBytes: Uint8Array | null = null;
  let totalAttempts = 0;
  const maxAttempts = fpsOptions.length * 4; // rough estimate for progress

  async function tryEncode(fps: number, scale: number): Promise<Uint8Array | null> {
    totalAttempts++;
    engine.watch.onProgress?.(Math.min((totalAttempts - 1) / maxAttempts, .99));
    const vf = scale < 1
      ? `fps=${fps},scale=iw*${scale}:ih*${scale}:flags=lanczos,split[s0][s1];[s0]palettegen=max_colors=128[p];[s1][p]paletteuse`
      : `fps=${fps},split[s0][s1];[s0]palettegen=max_colors=128[p];[s1][p]paletteuse`;
    try {
      await engine.exec(["-hide_banner", "-y", "-i", inputName, "-vf", vf, ...privacyArgs(), outputName]);
      return await engine.read(outputName);
    } catch {
      engine.watch.signal?.throwIfAborted();
      return null;
    }
  }

  // For each fps tier, binary-search the scale factor (most impactful parameter)
  for (const fps of fpsOptions) {
    let lo = 0.25, hi = 1.0;

    // Quick check: does full scale already fit?
    const fullScaleBytes = await tryEncode(fps, 1.0);
    if (fullScaleBytes) {
      bestBytes = fullScaleBytes;
      if (fullScaleBytes.length <= targetBytes) {
        await engine.remove(inputName, outputName);
        return { name: file.name, bytes: fullScaleBytes };
      }
    }

    // Quick check: does minimum scale fit?
    const minScaleBytes = await tryEncode(fps, lo);
    if (minScaleBytes) {
      if (minScaleBytes.length <= targetBytes) {
        bestBytes = minScaleBytes;
        // Binary search for the largest scale that still fits
        for (let step = 0; step < 3; step++) {
          const mid = (lo + hi) / 2;
          const midBytes = await tryEncode(fps, mid);
          if (midBytes && midBytes.length <= targetBytes) {
            bestBytes = midBytes;
            lo = mid;
          } else {
            hi = mid;
          }
        }
        await engine.remove(inputName, outputName);
        return { name: file.name, bytes: bestBytes };
      }
      bestBytes = minScaleBytes;
    }
    // This fps tier can't hit target even at min scale — try lower fps
  }

  // Return best effort
  await engine.remove(inputName, outputName);
  if (bestBytes) {
    console.warn(`Could not compress GIF "${file.name}" to target size.`);
    return { name: file.name, bytes: bestBytes };
  }
  throw new Error("GIF could not be encoded");
}

// ── Video compression ──

/** The browser's own codecs, or null if they can't be used. Loaded for the first video. */
async function loadWebCodecs() {
  if (typeof VideoEncoder === "undefined" || typeof VideoDecoder === "undefined") return null;
  return import("./webcodecs-compress.ts").catch(e => {
    console.warn("[webcodecs] could not load, using FFmpeg:", e);
    return null;
  });
}

async function compressVideo(
  engine: Engine,
  file: FileData,
  targetBytes: number,
  encoderSpeed: "fast" | "balanced" | "quality" = "balanced",
  crf?: number,
  codec: "h264" | "h265" = "h264",
  webmMode?: boolean,
  audioBitrate = 96000
): Promise<FileData> {
  const { watch } = engine;
  // ── WebCodecs fast path (hardware-accelerated) ──
  const webCodecs = await loadWebCodecs();
  if (webCodecs) {
    const result = await webCodecs.compressVideoWebCodecs(file, targetBytes, encoderSpeed, crf, codec, webmMode, audioBitrate, watch);
    if (result !== null) return result;
    console.info(`WebCodecs unavailable for "${file.name}", falling back to ffmpeg.wasm`);
  }

  // ── ffmpeg.wasm fallback ──
  {
  const ext = getExt(file.name);
  const inputName = "compress_input." + ext;
  const outExt = webmMode ? "webm" : ext;
  const outputName = "compress_output." + outExt;
  const isWebM = outExt === "webm";
  const resultName = outExt === ext ? file.name : file.name.replace(/\.[^.]+$/, "." + outExt);

  // Codec selection
  const videoCodec = isWebM ? "libvpx-vp9" : (codec === "h265" ? "libx265" : "libx264");
  const audioCodec = isWebM ? "libopus" : "aac";
  // libx265 in ffmpeg.wasm only supports 10-bit pixel format
  const pixFmtArgs: string[] = (!isWebM && codec === "h265") ? ["-pix_fmt", "yuv420p10le"] : [];
  // Stall detection: if progress stays at 0% for 15s, codec likely unsupported in this WASM build
  const stallTimeout = (codec === "h265" && !isWebM) ? 15000 : -1;

  await engine.write(inputName, file.bytes);

  // Probe duration and audio presence
  const probeLog = await engine.execWithLog(["-hide_banner", "-i", inputName, "-t", "0", "-f", "null", "-"]);
  const duration = parseDuration(probeLog);
  const hasAudio = probeLog.includes("Audio:");

  // Encoder speed arguments
  const speedArgs: string[] = isWebM
    ? (encoderSpeed === "fast" ? ["-deadline", "realtime"]
       : encoderSpeed === "quality" ? ["-deadline", "good", "-cpu-used", "0"]
       : ["-deadline", "good", "-cpu-used", "2"])
    : ["-preset", encoderSpeed === "fast" ? "ultrafast" : encoderSpeed === "quality" ? "medium" : "fast"];

  // ── Quality / re-encode mode (CRF only, no target size) ──
  if (targetBytes === 0 && crf !== undefined) {
    const crfArgs: string[] = isWebM
      ? ["-crf", String(crf + 9), "-b:v", "0"] // VP9's scale: 32 looks like x264's 23
      : ["-crf", String(crf)];

    const args = [
      "-hide_banner", "-y", "-i", inputName,
      "-c:v", videoCodec, ...pixFmtArgs, ...speedArgs, ...crfArgs,
      ...(!hasAudio ? ["-an"] : outExt === ext ? ["-c:a", "copy"] : ["-c:a", audioCodec, "-b:a", String(audioBitrate)]),
      ...privacyArgs(),
      outputName,
    ];

    try {
      await engine.execWithProgress(args, duration, stallTimeout);
    } catch (e) {
      watch.signal?.throwIfAborted();
      // If H.265 failed or stalled, reload FFmpeg and fall back to H.264
      if (codec === "h265" && !isWebM) {
        console.warn(`H.265 encoding failed for "${file.name}", falling back to H.264:`, e);
        watch.onStep?.("h264");
        engine.stop();
        return compressVideo(engine, file, targetBytes, encoderSpeed, crf, "h264", webmMode, audioBitrate);
      }
      await engine.remove(inputName);
      throw e;
    }

    const bytes = await engine.read(outputName);
    await engine.remove(inputName, outputName);

    return { name: resultName, bytes };
  }

  // ── Target size mode ──
  if (duration <= 0) {
    await engine.remove(inputName);
    throw new Error("could not determine duration");
  }

  // Calculate target bitrate (3% safety margin for container overhead)
  const safeTarget = targetBytes * 0.97;
  const audioBits = hasAudio ? 96000 : 0;
  const totalBitrate = (safeTarget * 8) / duration;
  const videoBitrate = Math.max(Math.floor(totalBitrate - audioBits), 50000);

  const audioArgs = hasAudio
    ? ["-c:a", audioCodec, "-b:a", "96k"]
    : ["-an"];

  // Heavy squeeze: drop to 30 fps / a smaller picture rather than smear every frame
  const sizeArgs: string[] = [];
  if (watch.fit) {
    const dims = probeLog.match(/Video:.*?\b(\d{2,5})x(\d{2,5})\b/);
    const fps = Number((probeLog.match(/Video:.*?([\d.]+) fps/) ?? probeLog.match(/Video:.*?([\d.]+) tbr/))?.[1] ?? 0);
    if (dims) {
      const sizing = fitToBitrate(Number(dims[1]), Number(dims[2]), fps, videoBitrate);
      if (sizing.width && sizing.height) sizeArgs.push("-vf", `scale=${sizing.width}:${sizing.height}:flags=lanczos`);
      if (sizing.frameRate) sizeArgs.push("-r", String(sizing.frameRate));
      if (sizeArgs.length) console.log(`[compress] ${dims[1]}x${dims[2]} → ${sizeArgs.join(" ")} to stay sharp`);
    }
  }

  // Single-pass ABR: direct bitrate targeting for tight size control
  const encodeAt = (bitrate: number) => engine.execWithProgress([
    "-hide_banner", "-y", "-i", inputName,
    "-c:v", videoCodec, ...pixFmtArgs, ...speedArgs,
    "-b:v", String(bitrate), "-maxrate", String(Math.floor(bitrate * 1.5)), "-bufsize", String(bitrate * 2),
    ...sizeArgs,
    ...audioArgs,
    ...privacyArgs(),
    outputName,
  ], duration, stallTimeout);
  let bytes: Uint8Array;
  try {
    await encodeAt(videoBitrate);
    bytes = await engine.read(outputName);
    // Single-pass rate control can overshoot (VP9 realtime especially): up to two corrected retries
    let bitrate = videoBitrate;
    for (let attempt = 0; attempt < 2 && bytes.length > targetBytes && bitrate > 50000; attempt++) {
      bitrate = Math.max(Math.floor(bitrate * (safeTarget / bytes.length) * 0.95), 50000);
      console.log(`[compress] ${(bytes.length / 1048576).toFixed(2)} MB overshot, retrying at ${Math.round(bitrate / 1000)} kb/s`);
      watch.signal?.throwIfAborted();
      await encodeAt(bitrate);
      const retry = await engine.read(outputName);
      if (retry.length < bytes.length) bytes = retry;
    }
  } catch (e) {
    watch.signal?.throwIfAborted();
    // If H.265 failed or stalled, reload FFmpeg and fall back to H.264
    if (codec === "h265" && !isWebM) {
      console.warn(`H.265 compression failed for "${file.name}", falling back to H.264:`, e);
      watch.onStep?.("h264");
      engine.stop();
      return compressVideo(engine, file, targetBytes, encoderSpeed, crf, "h264", webmMode, audioBitrate);
    }
    await engine.remove(inputName);
    throw e;
  }

  await engine.remove(inputName, outputName);

  if (bytes.length > targetBytes) {
    // ffmpeg couldn't hit target — try VP9 as last resort (changes format to WebM)
    if (targetBytes > 0 && webCodecs) {
      watch.onStep?.("webm");
      const vp9Result = await webCodecs.compressVideoVP9(file, targetBytes, watch);
      if (vp9Result) return vp9Result;
    }
    console.warn(`Could not compress "${file.name}" to target size. Best: ${(bytes.length / 1024 / 1024).toFixed(1)} MB`);
  }

  return { name: resultName, bytes };
  }
}

// ── Audio compression ──

async function compressAudio(engine: Engine, file: FileData, targetBytes: number, mode: "auto" | "lossy"): Promise<FileData> {
  const ext = getExt(file.name);
  const inputName = "compress_input." + ext;
  const baseName = file.name.replace(/\.[^.]+$/, "");

  await engine.write(inputName, file.bytes);

  // Lossless: WAV → FLAC
  if (mode === "auto" && ext === "wav") {
    const flacName = "compress_output.flac";
    try {
      await engine.exec(["-hide_banner", "-y", "-i", inputName, "-c:a", "flac", ...privacyArgs(), flacName]);
      const bytes = await engine.read(flacName);
      await engine.remove(flacName);

      if (bytes.length <= targetBytes) {
        await engine.remove(inputName);
        return { name: baseName + ".flac", bytes };
      }
    } catch { engine.watch.signal?.throwIfAborted(); /* fall through to lossy */ }
  }

  // Get duration
  const probeLog = await engine.execWithLog(["-hide_banner", "-i", inputName, "-t", "0", "-f", "null", "-"]);
  const duration = parseDuration(probeLog);

  if (duration <= 0) {
    await engine.remove(inputName);
    console.warn(`Could not determine duration for "${file.name}", skipping compression.`);
    return file;
  }

  // Calculate target bitrate
  const targetBitrate = Math.floor((targetBytes * 0.95 * 8) / duration);
  const bitrate = Math.max(32000, Math.min(targetBitrate, 320000));

  let codec: string, outExt: string;
  if (ext === "ogg" || ext === "oga") {
    codec = "libvorbis"; outExt = "ogg";
  } else if (ext === "opus" || ext === "weba") {
    codec = "libvorbis"; outExt = "ogg";
  } else if (ext === "flac" || ext === "wav") {
    codec = "libmp3lame"; outExt = "mp3";
  } else if (ext === "aac" || ext === "m4a") {
    codec = "aac"; outExt = ext;
  } else {
    codec = "libmp3lame"; outExt = "mp3";
  }

  const outputName = "compress_output." + outExt;

  try {
    await engine.execWithProgress([
      "-hide_banner", "-y", "-i", inputName,
      "-c:a", codec, "-b:a", String(Math.floor(bitrate / 1000)) + "k",
      ...privacyArgs(),
      outputName,
    ], duration);
  } catch (e) {
    engine.watch.signal?.throwIfAborted();
    await engine.remove(inputName);
    console.warn(`Audio compression failed for "${file.name}":`, e);
    return file;
  }

  const bytes = await engine.read(outputName);

  await engine.remove(inputName, outputName);

  if (bytes.length > targetBytes) {
    console.warn(`Could not compress "${file.name}" to target size. Best: ${(bytes.length / 1024 / 1024).toFixed(1)} MB`);
  }

  return { name: baseName + "." + outExt, bytes };
}

// ── Main entry point ──

/**
 * Strip metadata from a file by remuxing through FFmpeg with -map_metadata -1.
 * Uses -c copy so streams are passed through untouched (no re-encode) — lossless
 * and preserves animation/quality. For image/container formats a canvas can't
 * faithfully re-encode (gif, avif, tiff, bmp).
 */
export async function stripMetadataViaFFmpeg(bytes: Uint8Array, ext: string): Promise<Uint8Array> {
  return withEngine({}, engine => stripMetadata(engine, bytes, ext));
}

async function stripMetadata(engine: Engine, bytes: Uint8Array, ext: string): Promise<Uint8Array> {
  const inputName = "strip_input." + ext;
  const outputName = "strip_output." + ext;
  await engine.write(inputName, bytes);
  try {
    await engine.exec(["-hide_banner", "-y", "-i", inputName, "-map_metadata", "-1", "-c", "copy", outputName]);
    return await engine.read(outputName);
  } finally {
    await engine.remove(inputName, outputName);
  }
}

export type CompressQuality = "small" | "balanced" | "best";

/** Used when no target size is set. "balanced" is what the app always did for video. */
export const QUALITY_PRESETS: Record<CompressQuality, { crf: number; audioBitrate: number; gif: { fps: number; colors: number; scale: number } }> = {
  small: { crf: 28, audioBitrate: 64000, gif: { fps: 10, colors: 64, scale: 0.75 } },
  balanced: { crf: 23, audioBitrate: 96000, gif: { fps: 15, colors: 128, scale: 1 } },
  best: { crf: 18, audioBitrate: 160000, gif: { fps: 50, colors: 256, scale: 1 } },
};

/** Something the user should know about one file */
export interface CompressionNote {
  name: string;
  reason: "not-smaller" | "under-target" | "over-target" | "failed" | "metadata-kept";
}

/** Hand back the original, still honouring privacy mode (images are stripped before compression) */
async function keepOriginal(engine: Engine, file: FileData, notes: CompressionNote[]): Promise<FileData> {
  if (privacyArgs().length === 0 || !["video", "audio"].includes(getMediaType(file.name))) return file;
  try {
    const bytes = await stripMetadata(engine, file.bytes, getExt(file.name));
    if (bytes.length > 0) return { name: file.name, bytes };
  } catch (e) {
    engine.watch.signal?.throwIfAborted();
    console.warn(`Could not strip metadata from "${file.name}":`, e);
  }
  notes.push({ name: file.name, reason: "metadata-kept" });
  return file;
}

/** Compresses files one after the other. Files that can't be made smaller come back as they were, with a note. */
export function applyFileCompression(
  files: FileData[],
  targetBytes: number,
  mode: "auto" | "lossy",
  encoderSpeed: "fast" | "balanced" | "quality" = "balanced",
  crf?: number,
  codec: "h264" | "h265" = "h264",
  webmMode?: boolean,
  quality: CompressQuality = "balanced",
  notes: CompressionNote[] = [],
  watch: CompressionWatch = {}
): Promise<FileData[]> {
  return withEngine(watch, engine => compressAll(engine, files, targetBytes, mode, encoderSpeed, crf, codec, webmMode, quality, notes));
}

async function compressAll(
  engine: Engine,
  files: FileData[],
  targetBytes: number,
  mode: "auto" | "lossy",
  encoderSpeed: "fast" | "balanced" | "quality",
  crf: number | undefined,
  codec: "h264" | "h265",
  webmMode: boolean | undefined,
  quality: CompressQuality,
  notes: CompressionNote[]
): Promise<FileData[]> {
  const { watch } = engine;
  const isReencode = targetBytes === 0 && crf !== undefined;
  const result: FileData[] = [];

  const changesFormat = (f: FileData) => !!webmMode && getMediaType(f.name) === "video" && getExt(f.name) !== "webm";

  // Re-encode mode: only process videos and GIFs. Target mode: only files above target,
  // plus any that WebM mode has to convert.
  const toProcess = isReencode
    ? files.filter(f => getMediaType(f.name) === "video" || getExt(f.name) === "gif")
    : files.filter(f => f.bytes.length > targetBytes || changesFormat(f));

  for (const f of files) {
    if (!toProcess.includes(f)) {
      if (!isReencode) notes.push({ name: f.name, reason: "under-target" });
      result.push(await keepOriginal(engine, f, notes));
      continue;
    }

    const type = getMediaType(f.name);
    watch.onStep?.("encoding");
    watch.onProgress?.(0);
    await yieldToBrowser();

    let out = f;
    let failed = false;
    try {
      switch (type) {
        case "image":
          out = isReencode ? await compressGif(engine, f, 0, quality) : await compressImage(engine, f, targetBytes, mode);
          break;
        case "video":
          // A file already under target is only here to become WebM: keep it at its current size or less
          out = await compressVideo(engine, f, Math.min(targetBytes, f.bytes.length), encoderSpeed, crf, codec, webmMode, QUALITY_PRESETS[quality].audioBitrate);
          break;
        case "audio":
          if (!isReencode) out = await compressAudio(engine, f, targetBytes, mode);
          break;
      }
      if (out.bytes.length === 0) throw new Error("empty output");
    } catch (e) {
      watch.signal?.throwIfAborted();
      // One unreadable file must not stop the rest of the batch
      console.warn(`Compression failed for "${f.name}":`, e);
      failed = true;
    }

    // Same format and no smaller: the original is the better file
    if (failed || (getExt(out.name) === getExt(f.name) && out.bytes.length >= f.bytes.length)) {
      notes.push({ name: f.name, reason: failed ? "failed" : "not-smaller" });
      out = await keepOriginal(engine, f, notes);
    } else if (targetBytes > 0 && out.bytes.length > targetBytes) {
      notes.push({ name: f.name, reason: "over-target" });
    }
    result.push(out);
  }

  return result;
}

// ── Playback formats ──

/** Formats that Discord and most apps show or play inline */
export type PlaybackTarget = "mp4" | "mp3" | "flac" | "png" | "jpg";

/**
 * Turns a file that apps can't show or play (MKV, AVI, WMA, HEIC, TIFF…) into one they can.
 * Video becomes H.264/AAC MP4: copied without re-encoding where the browser can, else encoded.
 * Pictures are turned upright and lose their metadata (such as location) on the way.
 * @param budgetBytes The most the result may weigh (a size limit). With room to spare, the encode is finer.
 */
export function convertForPlayback(file: FileData, target: PlaybackTarget, watch: CompressionWatch = {}, budgetBytes = 0): Promise<FileData> {
  const name = `${file.name.replace(/\.[^.]+$/, "") || "file"}.${target}`;
  if (target === "png" || target === "jpg") return convertPicture(file, target, name, watch, budgetBytes);

  return withEngine(watch, async engine => {
    watch.onStep?.("encoding");
    watch.onProgress?.(0);
    if (target === "mp4") {
      const fast = await mp4WithWebCodecs(file, watch, budgetBytes);
      if (fast) return { name, bytes: fast.bytes };
    }

    const input = `play_in.${getExt(file.name) || "bin"}`;
    const output = `play_out.${target}`;
    await engine.write(input, file.bytes);
    try {
      const duration = parseDuration(await engine.execWithLog(["-hide_banner", "-i", input]));
      // Bits per second the size limit allows, if one was given
      const room = budgetBytes > 0 && duration > 0 ? Math.floor(budgetBytes * 8 * 0.92 / duration) : 0;
      const roomy = (bps: number) => !budgetBytes || room >= bps;
      const videoRoom = room - 192_000;
      const codec = target === "mp4"
        ? ["-c:v", "libx264", "-preset", "veryfast",
           // Room to spare: a finer encode, capped so it still fits
           ...(budgetBytes && videoRoom > 0 ? ["-crf", "17", "-maxrate", String(videoRoom), "-bufsize", String(videoRoom * 2)] : ["-crf", "20"]),
           "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", budgetBytes && roomy(4_000_000) ? "192k" : "160k", "-movflags", "+faststart"]
        : target === "mp3"
          ? ["-vn", "-c:a", "libmp3lame", "-q:a", budgetBytes && roomy(280_000) ? "0" : "2"]
          : ["-vn", "-c:a", "flac", "-compression_level", "8"];
      // Subtitles and data streams often can't go into the new container
      await engine.execWithProgress(["-hide_banner", "-y", "-i", input, "-sn", "-dn", ...privacyArgs(), ...codec, output], duration);
      const bytes = await engine.read(output);
      if (!bytes.length) throw new Error("empty output");
      return { name, bytes };
    } finally {
      await engine.remove(input, output);
    }
  });
}

/** The browser's own codecs: much faster, and a plain copy when the video is H.264 already */
async function mp4WithWebCodecs(file: FileData, watch: CompressionWatch, budgetBytes = 0): Promise<FileData | null> {
  try {
    const { convertWithWebCodecs } = await import("./webcodecs-convert.ts");
    const mp4 = { name: "MPEG-4 Part 14", format: "mp4", extension: "mp4", mime: "video/mp4", category: "video", from: true, to: true, internal: "mp4" };
    return await convertWithWebCodecs(file, mp4, () => !!watch.signal?.aborted, part => watch.onProgress?.(part), "no-preference", undefined, budgetBytes || undefined);
  } catch (e) {
    watch.signal?.throwIfAborted();
    console.warn(`[convert] WebCodecs couldn't make an MP4 of "${file.name}", using FFmpeg:`, e);
    return null;
  }
}

async function convertPicture(file: FileData, target: "png" | "jpg", name: string, watch: CompressionWatch, budgetBytes = 0): Promise<FileData> {
  watch.onStep?.("encoding");
  watch.onProgress?.(null);
  await ensureMagick();
  watch.signal?.throwIfAborted();
  const { ImageMagick, MagickFormat } = await import("@imagemagick/magick-wasm");
  await yieldToBrowser();
  // With a size limit to fill, try near-lossless JPG first (full colour detail), then step down until it fits
  const tries: [number, boolean][] = target === "jpg" && budgetBytes > 0 ? [[97, true], [94, false], [92, false]] : [[92, false]];
  let bytes: Uint8Array = new Uint8Array();
  for (const [quality, fullChroma] of tries) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    bytes = ImageMagick.read(file.bytes as any, (img: any) => {
      img.autoOrient();
      img.strip();
      if (target === "jpg") {
        img.quality = quality;
        img.settings.setDefine(MagickFormat.Jpeg, "sampling-factor", fullChroma ? "4:4:4" : "4:2:0");
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return img.write(target === "jpg" ? MagickFormat.Jpeg : MagickFormat.Png, (out: any) => new Uint8Array(out));
    }) as Uint8Array;
    if (!budgetBytes || bytes.length <= budgetBytes) break;
    watch.signal?.throwIfAborted();
    await yieldToBrowser();
  }
  watch.onProgress?.(1);
  if (!bytes.length) throw new Error("empty output");
  return { name, bytes };
}
