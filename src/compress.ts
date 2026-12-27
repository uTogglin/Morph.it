import type { FileData } from "./FormatHandler.ts";
import { FFmpeg } from "@ffmpeg/ffmpeg";
import { bitsForSame, fitToBitrate, CannotFit, canFit, audioFor } from "./fit-size.ts";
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
  /** With `fit` and `playback`: false keeps to H.264 even where AV1 would look much better at the size */
  av1?: boolean;
  /** With `playback`: false doesn't keep AV1 that is in the file already either */
  keepAv1?: boolean;
  /** Write video as MP4 whatever it came in (for apps that only play MP4 inline) */
  container?: "mp4";
  /** For playback in a chat app: only the main picture and sound are kept (and counted in the size plan) */
  playback?: boolean;
  /** Called whenever the encoder shows any sign of work (also when it gives no progress), so it isn't taken for stuck */
  onActivity?(): void;
  /**
   * The size that is still acceptable, when it is above the size aimed for (e.g. a hard upload limit with the
   * target a little under it). A result between the two is kept rather than encoded again.
   */
  maxBytes?: number;
  /** How far over the target an encode of this file came out just now (1.2: a fifth too big), so the next aims lower */
  overshot?: number;
  /** Encode even a file that is under the target already: as it is, it can't be played */
  required?: boolean;
  /**
   * The (one) file, when its `bytes` were left empty: WebCodecs reads it piece by piece, and it is read into
   * memory only if FFmpeg has to take over. Only for files that {@link readsFromBlob} allows.
   */
  source?: Blob;
}

/** The file's size, read into memory or not */
const sizeOf = (file: FileData, watch: CompressionWatch) => file.bytes.length || (watch.source?.size ?? 0);

/** The file with its bytes in memory, for FFmpeg */
async function inMemory(file: FileData, watch: CompressionWatch): Promise<FileData> {
  if (file.bytes.length || !watch.source) return file;
  if (watch.source.size > FFMPEG_MAX_INPUT) throw new Error("too large for FFmpeg on this device");
  watch.signal?.throwIfAborted();
  // Not cut short when cancelled: a read can't be stopped, and the job counts until its memory is free
  const bytes = new Uint8Array(await watch.source.arrayBuffer());
  watch.signal?.throwIfAborted();
  return { ...file, bytes };
}

/** The largest result that is kept: the target, or the caller's hard limit when that is higher */
export const ceilingOf = (targetBytes: number, watch: CompressionWatch) =>
  targetBytes > 0 ? Math.max(targetBytes, watch.maxBytes ?? 0) : 0;

/** FFmpeg runs in 32-bit WebAssembly: past this it would run out of memory partway, so it isn't tried */
export const FFMPEG_MAX_INPUT = 512 * 1024 * 1024;
/** No progress (or, without progress, no output at all) from an encoder for this long means it hangs */
const STALL_MS = 90_000;
/** Getting FFmpeg's 34 MB core and starting it: longer than this means the network or the worker is stuck */
const LOAD_MS = 180_000;

/** Coerce FFmpeg readFile result to Uint8Array without unnecessary copies */
function ensureUint8Array(data: Uint8Array | string): Uint8Array {
  return typeof data === 'string' ? new TextEncoder().encode(data) : data;
}

/** Returns ["-map_metadata", "-1"] when privacy mode is active, else [] */
function privacyArgs(): string[] {
  try { return localStorage.getItem("convert-privacy") === "true" ? ["-map_metadata", "-1"] : []; } catch { return []; }
}

/** Let the page react and draw. A timer, because animation frames stop in a tab that is in the background. */
const yieldToBrowser = () => new Promise<void>(r => setTimeout(r, 0));

/** The promise, or a rejection as soon as the signal is aborted (for work that can't be stopped, like a download) */
function abortable<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException("Cancelled", "AbortError"));
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

// ── FFmpeg ──

/** One FFmpeg with its worker. A job keeps its engine for itself, so stopping one never breaks another. */
class Engine {
  private ff = new FFmpeg();
  /** The input being processed, so it can be restored after a crash wipes FFmpeg's files */
  private input: { name: string; bytes?: Uint8Array; source?: Blob } | null = null;
  watch: CompressionWatch = {};
  /** Tells the run in progress that FFmpeg crashed and starts over */
  private onRestart: (() => void) | null = null;
  /** Set when a job failed or held a big file: this worker is ended afterwards instead of kept */
  spent = false;
  /** Whether the current job used FFmpeg at all (one that didn't can't have left anything in it) */
  used = false;

  private async get(): Promise<FFmpeg> {
    this.watch.signal?.throwIfAborted();
    this.used = true;
    // Not loaded: first use, a failed download, or a crash that killed the worker
    if (!this.ff.loaded) {
      this.watch.onStep?.("loading");
      this.watch.onProgress?.(null);
      let timer: ReturnType<typeof setTimeout> | undefined;
      // Set when this attempt was given up (timed out or cancelled): it must not start a worker afterwards
      let abandoned = false;
      const signal = this.watch.signal;
      const load = (async () => {
        const coreURL = await cdnUrlPreload("ffmpegCore");
        const urls = await ffmpegUrls(coreURL);
        // Given up while the core was on its way: don't start a worker no one waits for
        if (abandoned) throw new Error("abandoned");
        await this.ff.load(urls);
      })();
      load.catch(() => {});
      try {
        await abortable(Promise.race([load, new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            this.spent = true;
            // A download that hangs is let go, so the next load starts afresh
            const stale = cachedCore;
            cachedCore = null;
            void stale?.then(urls => { URL.revokeObjectURL(urls.coreURL); URL.revokeObjectURL(urls.wasmURL); }, () => {});
            reject(new Error("FFmpeg took too long to load"));
          }, LOAD_MS);
        })]), signal);
      } catch (e) {
        abandoned = true;
        this.ff.terminate();
        throw e;
      } finally {
        clearTimeout(timer);
      }
      this.watch.onStep?.("encoding");
    }
    return this.ff;
  }

  /** Ends the worker and gives its memory back. Calls that are waiting for it fail. */
  stop() {
    this.ff.terminate();
    this.input = null;
  }

  /**
   * Copy a file into FFmpeg. With `source` (where the bytes were read from) they are moved instead, which
   * leaves `bytes` empty: after a crash they are read again.
   */
  async write(name: string, bytes: Uint8Array, source?: Blob): Promise<void> {
    if (bytes.length > FFMPEG_MAX_INPUT) throw new Error("too large for FFmpeg on this device");
    // WebAssembly memory never shrinks: a worker that held a big file gives it back by ending
    if (bytes.length > 64 * 1024 * 1024) this.spent = true;
    const ff = await this.get();
    this.input = source ? { name, source } : { name, bytes };
    await ff.writeFile(name, bytes, { transfer: !!source });
  }

  async read(name: string): Promise<Uint8Array> {
    return ensureUint8Array(await (await this.get()).readFile(name));
  }

  async remove(...names: string[]): Promise<void> {
    for (const name of names) if (this.ff.loaded) await this.ff.deleteFile(name).catch(() => {});
    // Still needed for crash recovery unless it is the input that went
    if (this.input && names.includes(this.input.name)) this.input = null;
  }

  async exec(args: string[]): Promise<void> {
    const checkExit = (code: number | void) => {
      if (typeof code === "number" && code !== 0) throw new Error(`FFmpeg exited with code ${code}`);
    };
    const ff = await this.get();
    try {
      checkExit(await this.guarded(ff, args));
    } catch (e) {
      this.watch.signal?.throwIfAborted();
      if (!isCrash(e)) throw e;
      const input = this.input;
      ff.terminate();
      if (input) await this.write(input.name, input.bytes ?? new Uint8Array(await input.source!.arrayBuffer()), input.source);
      this.onRestart?.();
      checkExit(await this.guarded(await this.get(), args));
    }
  }

  /**
   * One FFmpeg run that can't hang: FFmpeg writes a status line every half second while it works, so
   * {@link STALL_MS} without a line means it is stuck, and the worker is ended.
   */
  private async guarded(ff: FFmpeg, args: string[]): Promise<number | void> {
    let last = performance.now(), watchdog: ReturnType<typeof setInterval> | undefined;
    const onLog = () => { last = performance.now(); this.watch.onActivity?.(); };
    ff.on("log", onLog);
    try {
      const run = ff.exec(args);
      // When the watchdog wins, the run's own failure that follows is expected
      run.catch(() => {});
      return await Promise.race([run, new Promise<never>((_, reject) => {
        watchdog = setInterval(() => {
          if (performance.now() - last < STALL_MS) return;
          clearInterval(watchdog);
          this.spent = true;
          ff.terminate();
          reject(new Error("FFmpeg stopped responding"));
        }, 1000);
      })]);
    } finally {
      clearInterval(watchdog);
      ff.off("log", onLog);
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

  /**
   * Runs FFmpeg and reports its progress. Fails when nothing has moved after `stallTimeout` ms at the
   * start, or when progress stops for {@link STALL_MS} at any point (the worker is then ended).
   */
  async execWithProgress(args: string[], duration: number, stallTimeout = -1): Promise<void> {
    const ff = await this.get();
    let moved = false, last = performance.now(), watchdog: ReturnType<typeof setInterval> | undefined;
    // Only real advance counts: the same value said again doesn't keep a stuck encode alive
    let furthest = 0, furthestTime = 0;
    const report = (part: number) => {
      if (!(part > furthest)) return;
      furthest = part;
      moved = true;
      last = performance.now();
      this.watch.onProgress?.(Math.min(part, .99));
    };
    // After a crash the same run starts over, and its progress with it
    this.onRestart = () => { furthest = furthestTime = 0; last = performance.now(); };
    this.watch.onProgress?.(0);
    const onProgress = (e: { progress?: number }) => report(e.progress ?? 0);
    // Also parse time= from the log as fallback (some FFmpeg builds)
    const onLog = (e: LogEvent) => {
      const seconds = parseTime(e.message.match(/time=\s*(\d+):(\d+):(\d+)\.(\d+)/));
      if (seconds > furthestTime) { furthestTime = seconds; moved = true; last = performance.now(); }
      if (duration > 0) report(seconds / duration);
    };
    ff.on("progress", onProgress);
    ff.on("log", onLog);
    try {
      const run = this.exec(args);
      // When the watchdog wins, the run's own failure that follows is expected
      run.catch(() => {});
      await Promise.race([run, new Promise<never>((_, reject) => {
        watchdog = setInterval(() => {
          const idle = performance.now() - last;
          if ((!moved && stallTimeout > 0 && idle > stallTimeout) || idle > STALL_MS) {
            clearInterval(watchdog);
            this.spent = true;
            this.ff.terminate();
            reject(new Error("FFmpeg stall timeout"));
          }
        }, 1000);
      })]);
    } finally {
      clearInterval(watchdog);
      this.onRestart = null;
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
      // A Blob straight from the response, without a copy through JavaScript memory
      const blob = await response.blob();
      return URL.createObjectURL(blob.type === type ? blob : blob.slice(0, blob.size, type));
    };
    const parts = await Promise.allSettled([blobUrl(js, "text/javascript"), blobUrl(js.replace(/\.js$/, ".wasm"), "application/wasm")]);
    const [core, wasm] = parts;
    if (core.status === "fulfilled" && wasm.status === "fulfilled") return { coreURL: core.value, wasmURL: wasm.value };
    // One half alone is no use: give its memory back (the WASM is 34 MB)
    for (const part of parts) if (part.status === "fulfilled") URL.revokeObjectURL(part.value);
    throw (core.status === "rejected" ? core.reason : (wasm as PromiseRejectedResult).reason);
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
  engine.used = false;
  const stop = () => engine.stop();
  watch.signal?.addEventListener("abort", stop, { once: true });
  let clean = false;
  try {
    const result = await job(engine);
    clean = true;
    return result;
  } finally {
    watch.signal?.removeEventListener("abort", stop);
    engine.watch = {};
    // A job that failed may have left its files in FFmpeg, and one that held a big file keeps its memory:
    // either way the next job gets a fresh worker
    // (a job that never touched FFmpeg leaves a warm worker as it found it)
    if ((!clean && engine.used) || engine.spent || (watch.signal?.aborted && engine.used) || idle.length) engine.stop();
    else idle.push(engine);
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { for (const e of idle.splice(0)) e.stop(); }, IDLE_MS);
  }
}

// ── Lazy ImageMagick init ──

let magickReady: Promise<void> | null = null;

async function ensureMagick(signal?: AbortSignal): Promise<void> {
  if (!magickReady) {
    magickReady = (async () => {
      const [{ initializeImageMagick }, wasmResponse] = await Promise.all([import("@imagemagick/magick-wasm"), cdnFetch("magickWasm")]);
      const wasmBytes = new Uint8Array(await wasmResponse.arrayBuffer());
      await initializeImageMagick(wasmBytes);
    })();
    // A failed download shouldn't break pictures until the page reloads: the next one tries again
    const loading = magickReady;
    loading.catch(() => { if (magickReady === loading) magickReady = null; });
  }
  const ready = magickReady;
  try {
    // Cancelling stops the wait at once; the download itself goes on and is used next time
    await abortable(ready, signal);
  } catch (e) {
    signal?.throwIfAborted();
    throw e;
  }
}

/** Whether a WebP holds lossless (VP8L) image data */
function isLosslessWebp(bytes: Uint8Array): boolean {
  const tag = (at: number) => String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);
  if (bytes.length < 20 || tag(0) !== "RIFF" || tag(8) !== "WEBP") return false;
  for (let at = 12, n = 0; at + 8 <= bytes.length && n < 64; n++) {
    const type = tag(at);
    if (type === "VP8L") return true;
    if (type === "VP8 ") return false;
    const len = (bytes[at + 4] | (bytes[at + 5] << 8) | (bytes[at + 6] << 16) | (bytes[at + 7] << 24)) >>> 0;
    at += 8 + len + (len & 1);
  }
  return false;
}

/** Whether a WebP, PNG (APNG) or AVIF holds an animation, which ImageMagick would cut down to its first frame */
function isAnimated(bytes: Uint8Array, ext: string): boolean {
  const tag = (at: number) => String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);
  if (ext === "webp") return tag(12) === "VP8X" && (bytes[20] & 0x02) !== 0;
  if (ext === "png") {
    // acTL comes before the first IDAT in an animated PNG
    for (let at = 8; at + 8 <= bytes.length;) {
      const type = tag(at + 4);
      if (type === "acTL") return true;
      if (type === "IDAT") return false;
      at += 12 + (((bytes[at] << 24) >>> 0) + (bytes[at + 1] << 16) + (bytes[at + 2] << 8) + bytes[at + 3]);
    }
    return false;
  }
  if (ext === "avif") return tag(4) === "ftyp" && tag(8) === "avis";
  return false;
}

// ── File type detection ──

/** Containers WebCodecs reads here (see LOCAL_FORMATS): their size isn't bound by FFmpeg's memory */
const WEBCODECS_EXTS = new Set(["mp4", "m4v", "mov", "qt", "3gp", "3g2", "f4v", "mkv", "webm", "ts", "mts", "m2ts"]);

/** Whether this file can be processed here at all, from its size and name alone (before reading it into memory) */
export function withinMemory(name: string, size: number): boolean {
  if (size <= FFMPEG_MAX_INPUT) return true;
  return getMediaType(name) === "video" && WEBCODECS_EXTS.has(getExt(name));
}

/**
 * Whether this file can be handed over as {@link CompressionWatch.source}, unread: all that WebCodecs or FFmpeg
 * works on. Bytes read for FFmpeg are moved into it, not copied, as they can be read again.
 */
export const readsFromBlob = (name: string) => ["video", "audio"].includes(getMediaType(name)) || getExt(name) === "gif";

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "jfif", "webp", "gif", "bmp", "tiff", "tif", "tga", "avif", "ico", "heif", "heic", "jxl"]);
const VIDEO_EXTS = new Set(["mp4", "webm", "avi", "mov", "qt", "mkv", "flv", "f4v", "wmv", "asf", "ogv", "m4v", "3gp", "3g2", "ts", "mts", "m2ts", "mpg", "mpeg", "vob", "rm", "rmvb", "hevc", "h265"]);
const AUDIO_EXTS = new Set(["mp3", "ogg", "wav", "flac", "aac", "wma", "m4a", "opus", "oga", "weba", "aiff", "aif", "ape", "wv", "caf", "amr", "ac3", "ra", "mka"]);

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

/**
 * The stream a player picks, from FFmpeg's description of a file: the one marked as default, else the first.
 * Cover art doesn't count as video. `details` is all that is said about it, such as its rotation.
 */
function mainStream(log: string, kind: "Video" | "Audio"): { map: string; info: string; details: string } | null {
  const all = [...log.matchAll(new RegExp(`Stream #0:(\\d+)[^\\n]*?: ${kind}: ([^\\n]*)`, "g"))]
    .map(m => ({ map: `0:${m[1]}`, info: m[2], details: log.slice(m.index, (log.indexOf("Stream #", m.index + 8) + 1 || log.length + 1) - 1) }))
    .filter(s => !s.info.includes("(attached pic)"));
  return all.find(s => s.info.includes("(default)")) ?? all[0] ?? null;
}

/** FFmpeg's arguments that make a video small enough to stay sharp at this bitrate, from what it says about the stream */
function sizeArgsFor(about: string, bitrate: number, sourceBps?: number): string[] {
  const dims = about.match(/Video:.*?\b(\d{2,5})x(\d{2,5})\b/);
  if (!dims) return [];
  const fps = Number((about.match(/Video:.*?([\d.]+) fps/) ?? about.match(/Video:.*?([\d.]+) tbr/))?.[1] ?? 0);
  // FFmpeg turns a portrait phone video upright before scaling: size it the way it is shown
  const turned = /rotation of -?(90|270)(\.0+)? degrees/.test(about);
  const [w, h] = turned ? [Number(dims[2]), Number(dims[1])] : [Number(dims[1]), Number(dims[2])];
  const sizing = fitToBitrate(w, h, fps, bitrate, sourceBps ? bitsForSame(w, h, fps, sourceBps) : undefined);
  const args = [
    ...(sizing.width && sizing.height ? ["-vf", `scale=${sizing.width}:${sizing.height}:flags=lanczos`] : []),
    ...(sizing.frameRate ? ["-r", String(sizing.frameRate)] : []),
  ];
  if (args.length) console.log(`[compress] ${w}x${h} → ${args.join(" ")} to stay sharp`);
  return args;
}

/** Seconds in a "00:01:23.45" that was matched in four parts */
function parseTime(match: RegExpMatchArray | null): number {
  if (!match) return 0;
  return parseInt(match[1]) * 3600 + parseInt(match[2]) * 60 + parseInt(match[3]) + parseInt(match[4]) / 100;
}

const parseDuration = (log: string) => parseTime(log.match(/Duration:\s*(\d+):(\d+):(\d+)\.(\d+)/));

// ── Image compression ──

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MagickImg = any;

/** Decodes a picture. TGA has no signature to know it by, so its name has to say. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const readPicture = <T>(magick: any, formats: any, file: FileData, use: (img: MagickImg) => Promise<T>): Promise<T> =>
  getExt(file.name) === "tga" ? magick.read(file.bytes, formats.Tga, use) : magick.read(file.bytes, use);

/**
 * Encodes a picture that is decoded already until it fits `limit`: the highest quality that fits, else a
 * smaller picture. Null when nothing fits. `highest` is the best quality not known to be too big already.
 * Every try encodes from the same decoded picture.
 */
async function fitDecoded(img: MagickImg, fmt: unknown, limit: number, step: () => Promise<void>, signal?: AbortSignal, highest = 100): Promise<Uint8Array | null> {
  // Only a result that fits is copied out of WebAssembly memory; one that doesn't is measured there and dropped
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const write = (pic: any, quality: number) => { pic.quality = quality; return pic.write(fmt, (out: any) => out.length <= limit ? new Uint8Array(out) : null) as Uint8Array | null; };
  const encodeAt = (quality: number, resize?: { w: number; h: number }): Uint8Array | null =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    resize ? img.clone((copy: any) => { copy.resize(resize.w, resize.h); return write(copy, quality); }) : write(img, quality);
  const tryAt = async (quality: number, resize?: { w: number; h: number }) => {
    await step();
    return encodeAt(quality, resize);
  };

  // WebP goes no further than 16383 pixels a side: a longer picture has to be made smaller anyway
  const most = String(fmt).toUpperCase() === "WEBP" ? Math.min(16383 / Math.max(img.width as number, img.height as number), 1) : 1;
  try {
    if (most === 1) {
      // Quality: halfway first; when that is too big, the floor at once, so a hopeless search costs one more encode
      let lo = 5, hi = highest, best: Uint8Array | null = null;
      const middle = await tryAt(50);
      if (middle) { best = middle; lo = 51; }
      else {
        best = await tryAt(5);
        lo = 6; hi = 49;
      }
      if (best) {
        // (within 3% of the limit, a finer quality would hardly show and costs another encode)
        for (let i = 0; i < 6 && hi >= lo && best.length < limit * 0.97; i++) {
          const mid = Math.round((lo + hi) / 2);
          const out = await tryAt(mid);
          if (out) { best = out; lo = mid + 1; } else hi = mid - 1;
        }
        return best;
      }
    }

    // Quality alone isn't enough: a smaller picture at quality 70
    const w = img.width as number, h = img.height as number;
    let small = Math.min(0.1, most / 2), large = most, found: Uint8Array | null = null;
    for (let i = 0; i < 6 && !(found && found.length >= limit * 0.97); i++) {
      const scale = (small + large) / 2;
      const out = await tryAt(70, { w: Math.max(1, Math.round(w * scale)), h: Math.max(1, Math.round(h * scale)) });
      if (out) { found = out; small = scale; } else large = scale;
    }
    return found;
  } catch (e) {
    signal?.throwIfAborted();
    console.warn("[compress] picture encode failed:", e);
    return null;
  }
}

/** What a PNG's pixels take unpacked, from its header: a grey one has a byte for each, one in full colour three or four */
function plainPngSize(png: Uint8Array): number {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const channels = [1, 0, 3, 1, 2, 0, 4][png[25]] || 1;
  return view.getUint32(16) * view.getUint32(20) * channels * png[24] / 8;
}

async function compressImage(engine: Engine, file: FileData, targetBytes: number, mode: "auto" | "lossy"): Promise<FileData> {
  const ext = getExt(file.name);
  const limit = ceilingOf(targetBytes, engine.watch);
  // ImageMagick.read() only sees the first frame, which would drop the animation
  if (ext === "gif") return compressGif(engine, file, targetBytes);
  if (isAnimated(file.bytes, ext)) {
    console.warn(`"${file.name}" is animated; kept as it is rather than cut to one frame`);
    return file;
  }
  // Icons are tiny by nature: nothing here would help
  if (ext === "ico") return file;

  await ensureMagick(engine.watch.signal);
  engine.watch.signal?.throwIfAborted();
  const { ImageMagick, MagickFormat } = await import("@imagemagick/magick-wasm");

  const baseName = file.name.replace(/\.[^.]+$/, "");
  const losslessFormats = new Set(["png", "bmp", "tiff", "tif", "tga"]);
  // HEIC and JPEG XL can be read but not shown everywhere: they become a JPG
  const lossy: Record<string, [unknown, string]> = {
    jpg: [MagickFormat.Jpeg, "jpg"], jpeg: [MagickFormat.Jpeg, "jpeg"], jfif: [MagickFormat.Jpeg, "jpg"], jxl: [MagickFormat.Jpeg, "jpg"], webp: [MagickFormat.WebP, "webp"],
    avif: [MagickFormat.Avif, "avif"], heic: [MagickFormat.Jpeg, "jpg"], heif: [MagickFormat.Jpeg, "jpg"],
  };

  let tries = 0;
  const step = async () => {
    engine.watch.signal?.throwIfAborted();
    engine.watch.onProgress?.(Math.min(++tries / 14, .99));
    await yieldToBrowser();
  };

  // The picture is decoded once, turned upright and stripped, and every try encodes from that
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return readPicture(ImageMagick, MagickFormat, file, async (img: MagickImg): Promise<FileData> => {
    img.autoOrient();
    // Everything private goes, but the colour profile stays: without it a Display P3 photo shows wrong colours
    const icc = img.getProfile("icc");
    img.strip();
    if (icc) img.setProfile(icc);

    // A lossless WebP stays lossless when that alone fits (its metadata may have been most of it)
    if (mode === "auto" && ext === "webp" && isLosslessWebp(file.bytes)) {
      try {
        await step();
        img.settings.setDefine(MagickFormat.WebP, "lossless", "true");
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const lossless = img.write(MagickFormat.WebP, (out: any) => out.length <= limit ? new Uint8Array(out) : null) as Uint8Array | null;
        if (lossless) return { name: file.name, bytes: lossless };
      } catch { engine.watch.signal?.throwIfAborted(); /* fall through */ }
      // Also when that failed: the lossy tries below must not be lossless
      finally { img.settings.removeDefine(MagickFormat.WebP, "lossless"); }
    }

    // Lossless first (auto mode): a PNG of a BMP or TIFF is often far smaller and loses nothing. A PNG that is packed
    // already (under five sixths of its plain size) never shrinks to two thirds, and trying costs as much as several
    // lossy tries. Past WebP's largest picture there are none, so then it is tried anyway.
    const packed = ext === "png" && file.bytes.length < plainPngSize(file.bytes) * 0.83 && file.bytes.length > limit * 1.5 && Math.max(img.width, img.height) <= 16383;
    if (mode === "auto" && losslessFormats.has(ext) && !packed) {
      try {
        await step();
        // Strongest packing, with the best filter for each line
        img.quality = 95;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const png = img.write(MagickFormat.Png, (out: any) => out.length <= limit ? new Uint8Array(out) : null) as Uint8Array | null;
        if (png) return { name: ext === "png" ? file.name : baseName + ".png", bytes: png };
      } catch { engine.watch.signal?.throwIfAborted(); /* fall through */ }
    }

    const [fmt, outExt] = lossy[ext] ?? (losslessFormats.has(ext) ? [MagickFormat.WebP, "webp"] : [null, ""]);
    if (!fmt) return file;
    const bytes = await fitDecoded(img, fmt, limit, step, engine.watch.signal);
    if (!bytes) {
      console.warn(`Could not compress "${file.name}" to target size.`);
      return file;
    }
    return { name: outExt === ext ? file.name : `${baseName}.${outExt}`, bytes };
  });
}

async function compressGif(engine: Engine, file: FileData, targetBytes: number, quality: CompressQuality = "balanced"): Promise<FileData> {
  const inputName = "compress_input.gif";
  const outputName = "compress_output.gif";
  const paletteName = "gif_palette.png";
  const limit = ceilingOf(targetBytes, engine.watch);

  /** The palette, in a pass of its own: in one filter graph every decoded frame waits in memory for it */
  const makePalette = (filters: string, colors: number) =>
    engine.exec(["-hide_banner", "-y", "-i", inputName, "-vf", `${filters},palettegen=max_colors=${colors}`, paletteName]);
  const encode = async (filters: string) => {
    await engine.exec(["-hide_banner", "-y", "-i", inputName, "-i", paletteName, "-lavfi", `${filters}[x];[x][1:v]paletteuse`, ...privacyArgs(), outputName]);
    return engine.read(outputName);
  };

  file = await inMemory(file, engine.watch);
  await engine.write(inputName, file.bytes, engine.watch.source);
  try {
    // No target size: one pass with the preset's settings
    if (targetBytes === 0) {
      const { fps, colors, scale } = QUALITY_PRESETS[quality].gif;
      engine.watch.onProgress?.(null);
      const filters = `fps='min(${fps},source_fps)',scale=iw*${scale}:-1:flags=lanczos`;
      await makePalette(filters, colors);
      return { name: file.name, bytes: await encode(filters) };
    }

    const MIN_SCALE = 0.25;
    let bestBytes = null as Uint8Array | null;
    let attempts = 0;
    /**
     * What the palette in FFmpeg was made from. Full size has its own; the smaller sizes share one, as resizing
     * mixes in shades that the full picture doesn't have (the grey edges of black and white line art).
     */
    let palette: "full" | "smaller" | null = null;

    const tryEncode = async (fps: number, scale: number): Promise<Uint8Array | null> => {
      engine.watch.onProgress?.(Math.min(attempts++ / 6, .99));
      // Never more frames than the GIF has
      const rate = `fps='min(${fps},source_fps)'`;
      const filters = scale < 1 ? `${rate},scale=iw*${scale.toFixed(4)}:ih*${scale.toFixed(4)}:flags=lanczos` : rate;
      const kind = scale < 1 ? "smaller" : "full";
      try {
        if (palette !== kind) { palette = null; await makePalette(filters, 128); palette = kind; }
        const bytes = await encode(filters);
        if (bytes.length > limit && (!bestBytes || bytes.length < bestBytes.length)) bestBytes = bytes;
        return bytes;
      } catch {
        engine.watch.signal?.throwIfAborted();
        // A crash took FFmpeg's files with it, and only the input comes back by itself
        palette = null;
        return null;
      }
    };

    // Fewer frames only when even the smallest picture doesn't fit
    // (a GIF that is slower than that already has nothing to drop)
    const own = parseFloat(/([\d.]+) fps/.exec(await engine.execWithLog(["-hide_banner", "-i", inputName]))?.[1] ?? "") || 100;
    for (const fps of [15, 10, 8].filter((rate, i) => !i || rate < own)) {
      /** The largest scale known to fit and the smallest known not to, with their sizes */
      let fits: { scale: number; bytes: Uint8Array } | null = null, over: { scale: number; size: number } | null = null;
      // A quarter size didn't fit at a higher rate: full size can't at this one
      let scale = attempts ? MIN_SCALE : 1;
      // How the size grows with the scale: near its square, and measured once there are two sizes to compare
      let power = 1.8;
      for (let i = 0; i < 5; i++) {
        const bytes = await tryEncode(fps, scale);
        if (!bytes) {
          // Too much for FFmpeg at this size: the smallest may still work
          if (fits || scale <= MIN_SCALE) break;
          scale = MIN_SCALE;
          continue;
        }
        const known: { scale: number; size: number } | null = fits ? { scale: fits.scale, size: fits.bytes.length } : over;
        if (known && known.scale !== scale) power = Math.min(Math.max(Math.log(bytes.length / known.size) / Math.log(scale / known.scale), 1), 2.5);
        if (bytes.length <= limit) fits = { scale, bytes }; else over = { scale, size: bytes.length };
        // Everything there is, or near enough to the limit that a bigger picture would hardly show
        if (fits && (fits.scale === 1 || fits.bytes.length >= limit * 0.88)) break;
        if (over && over.scale <= MIN_SCALE) break;
        const next: number = scale * (limit * 0.95 / bytes.length) ** (1 / power);
        const low = fits ? fits.scale * 1.03 : MIN_SCALE, high = over ? over.scale * 0.97 : 1;
        // What lies between them isn't worth another try
        if (fits && low > high) break;
        // The last try is the smallest picture when nothing has fitted yet
        scale = low > high || (!fits && i === 3) ? MIN_SCALE : Math.min(Math.max(next, low), high);
      }
      if (fits) return { name: file.name, bytes: fits.bytes };
    }

    // Return best effort
    if (bestBytes) {
      console.warn(`Could not compress GIF "${file.name}" to target size.`);
      return { name: file.name, bytes: bestBytes };
    }
    throw new Error("GIF could not be encoded");
  } finally {
    // Every way out leaves the reused worker empty
    await engine.remove(inputName, outputName, paletteName);
  }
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

/** AV1 for a tight limit, or null to go on with H.264 */
async function tryAv1(file: FileData, targetBytes: number, speed: "fast" | "balanced" | "quality", watch: CompressionWatch, always = false, crf?: number): Promise<FileData | null> {
  try {
    const { compressVideoAv1 } = await import("./webcodecs-av1.ts");
    let started = false;
    const result = await compressVideoAv1(file, targetBytes, speed, { ...watch, onStep: step => { started = true; watch.onStep?.(step); } }, always, crf);
    if (!result && started) watch.onStep?.("encoding");
    return result;
  } catch (e) {
    watch.signal?.throwIfAborted();
    console.warn("[av1] could not start:", e);
    return null;
  }
}
const picksAv1 = (watch: CompressionWatch) => !!watch.fit && !!watch.playback && watch.av1 !== false;

async function compressVideo(
  engine: Engine,
  file: FileData,
  targetBytes: number,
  encoderSpeed: "fast" | "balanced" | "quality" = "balanced",
  crf?: number,
  codec: "h264" | "h265" | "av1" = "h264",
  webmMode?: boolean,
  audioBitrate = 96000
): Promise<FileData> {
  const { watch } = engine;
  const limit = ceilingOf(targetBytes, watch);
  if (!webmMode && (codec === "av1" || codec === "h264" && targetBytes > 0 && picksAv1(watch))) {
    const result = await tryAv1(file, targetBytes, encoderSpeed, watch, codec === "av1", crf);
    if (result) return result;
  }
  if (codec === "av1") codec = "h264";
  // ── WebCodecs fast path (hardware-accelerated) ──
  const webCodecs = await loadWebCodecs();
  if (webCodecs) {
    const result = await webCodecs.compressVideoWebCodecs(file, targetBytes, encoderSpeed, crf, codec, webmMode, audioBitrate, watch);
    if (result !== null) return result;
    console.info(`WebCodecs unavailable for "${file.name}", falling back to ffmpeg.wasm`);
  }
  file = await inMemory(file, watch);

  // ── ffmpeg.wasm fallback ──
  {
  const ext = getExt(file.name);
  const inputName = "compress_input." + ext;
  const outExt = webmMode ? "webm" : watch.container === "mp4" ? "mp4" : ext;
  const outputName = "compress_output." + outExt;
  const isWebM = outExt === "webm";
  const resultName = outExt === ext ? file.name : file.name.replace(/\.[^.]+$/, "." + outExt);

  // Codec selection
  const videoCodec = isWebM ? "libvpx-vp9" : (codec === "h265" ? "libx265" : "libx264");
  const audioCodec = isWebM ? "libopus" : "aac";
  // libx265 in ffmpeg.wasm only supports 10-bit pixel format
  // and H.264 is kept 8-bit 4:2:0, the only kind every player (Discord's included) plays
  const pixFmtArgs: string[] = isWebM ? [] : codec === "h265" ? ["-pix_fmt", "yuv420p10le"] : ["-pix_fmt", "yuv420p"];
  // A new container may not hold the old one's subtitles or data streams; an MP4 plays while it loads
  const containerArgs: string[] = [...(outExt !== ext ? ["-sn", "-dn"] : []), ...(outExt === "mp4" ? ["-movflags", "+faststart"] : [])];
  // Stall detection: if progress stays at 0% for 15s, codec likely unsupported in this WASM build
  const stallTimeout = (codec === "h265" && !isWebM) ? 15000 : -1;

  await engine.write(inputName, file.bytes, watch.source);

  // Probe duration and audio presence
  const probeLog = await engine.execWithLog(["-hide_banner", "-i", inputName]);
  const duration = parseDuration(probeLog);
  const hasAudio = probeLog.includes("Audio:");
  // For playback the streams a player picks; otherwise FFmpeg's own pick
  const video = mainStream(probeLog, "Video"), audio = mainStream(probeLog, "Audio");
  const maps = watch.playback && video ? ["-map", video.map, ...(audio ? ["-map", audio.map] : [])] : [];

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
      "-hide_banner", "-y", "-i", inputName, ...maps,
      "-c:v", videoCodec, ...pixFmtArgs, ...speedArgs, ...crfArgs,
      ...(!hasAudio ? ["-an"] : outExt === ext ? ["-c:a", "copy"] : ["-c:a", audioCodec, "-b:a", String(audioBitrate)]),
      ...containerArgs,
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
        engine.spent = false;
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
  if (!canFit(limit, duration, hasAudio)) {
    await engine.remove(inputName);
    throw new CannotFit("too long to fit under the size limit");
  }

  // Calculate target bitrate (3% safety margin for container overhead)
  const safeTarget = targetBytes * 0.97;
  const totalBitrate = (safeTarget * 8) / duration;
  // Tight: the sound gives up a little so the picture isn't starved
  const audioBits = audioFor(totalBitrate, hasAudio);
  const videoBitrate = Math.max(Math.floor(totalBitrate - audioBits), 50000);

  const audioArgs = hasAudio
    ? ["-c:a", audioCodec, "-b:a", String(audioBits)]
    : ["-an"];

  // Heavy squeeze: drop to 30 fps / a smaller picture rather than smear every frame
  // (of the picture that is kept, not of a thumbnail or another angle before it)
  const sizeArgs = watch.fit ? sizeArgsFor(maps.length ? video!.details : probeLog, videoBitrate) : [];

  // Single-pass ABR: direct bitrate targeting for tight size control. Rate control evens out over some 40 seconds:
  // a short clip gets less slack, or it overshoots and has to be encoded again
  const slack = Math.min(duration / 40, 1);
  const encodeAt = (bitrate: number) => engine.execWithProgress([
    "-hide_banner", "-y", "-i", inputName, ...maps,
    "-c:v", videoCodec, ...pixFmtArgs, ...speedArgs,
    "-b:v", String(bitrate), "-maxrate", String(Math.floor(bitrate * (1.2 + 0.3 * slack))), "-bufsize", String(Math.floor(bitrate * Math.max(2 * slack, 0.5))),
    ...sizeArgs,
    ...audioArgs,
    ...containerArgs,
    ...privacyArgs(),
    outputName,
  ], duration, stallTimeout);
  let bytes: Uint8Array;
  try {
    await encodeAt(videoBitrate);
    bytes = await engine.read(outputName);
    // Single-pass rate control can overshoot (VP9 realtime especially): up to two corrected retries
    let bitrate = videoBitrate;
    for (let attempt = 0; attempt < 2 && bytes.length > limit && bitrate > 50000; attempt++) {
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
      engine.spent = false;
      return compressVideo(engine, file, targetBytes, encoderSpeed, crf, "h264", webmMode, audioBitrate);
    }
    await engine.remove(inputName);
    throw e;
  }

  await engine.remove(inputName, outputName);

  if (bytes.length > limit) {
    // ffmpeg couldn't hit target — try VP9 as last resort (changes format to WebM, so not when MP4 was asked for)
    if (targetBytes > 0 && webCodecs && watch.container !== "mp4") {
      watch.onStep?.("webm");
      // FFmpeg is done with this file: its memory goes before another encoder takes some
      if (engine.spent) engine.stop();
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

  const limit = ceilingOf(targetBytes, engine.watch);
  const flacName = "compress_output.flac";
  file = await inMemory(file, engine.watch);
  await engine.write(inputName, file.bytes, engine.watch.source);
  // Every way out leaves the reused worker empty, a half-written output included
  try {

  // Get duration
  const probeLog = await engine.execWithLog(["-hide_banner", "-i", inputName]);
  const duration = parseDuration(probeLog);

  if (duration <= 0) {
    console.warn(`Could not determine duration for "${file.name}", skipping compression.`);
    return file;
  }

  // Lossless: WAV → FLAC. How small it gets depends on the recording (hours of near silence pack very small), so
  // it is always tried, but FFmpeg stops (-fs) as soon as it is over the limit
  // (judged by the codec: a CAF or M4A may hold either kind, and WavPack or ALAC may have been packed quickly)
  const isLossless = /^(pcm_|alac|wavpack|ape|tta)/.test(mainStream(probeLog, "Audio")?.info ?? "");
  if (mode === "auto" && isLossless) {
    try {
      await engine.execWithProgress(["-hide_banner", "-y", "-i", inputName, "-vn", "-c:a", "flac", ...privacyArgs(), "-fs", String(limit + 65536), flacName], duration);
      const bytes = await engine.read(flacName);
      await engine.remove(flacName);
      if (bytes.length <= limit) return { name: baseName + ".flac", bytes };
    } catch { engine.watch.signal?.throwIfAborted(); /* fall through to lossy */ }
  }

  // 32 kb/s is the least any of these encoders is asked for
  if (32000 * duration / 8 > limit * 1.02) throw new CannotFit("too long to fit under the size limit");

  // Calculate target bitrate (sound is near enough constant: aim for the acceptable size)
  const targetBitrate = Math.floor((limit * 0.95 * 8) / duration);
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
  // MP3 only has fixed bitrates, and LAME rounds up to the next one: pick the highest that fits instead
  const MP3_RATES = [32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
  const kbps = codec === "libmp3lame"
    ? MP3_RATES.filter(r => r * 1000 <= bitrate).at(-1) ?? 32
    : Math.floor(bitrate / 1000);

  try {
    await engine.execWithProgress([
      "-hide_banner", "-y", "-i", inputName,
      // No cover art: FFmpeg would re-encode it as a PNG the bitrate plan doesn't count
      "-vn", "-c:a", codec, "-b:a", String(kbps) + "k",
      ...privacyArgs(),
      outputName,
    ], duration);
  } catch (e) {
    engine.watch.signal?.throwIfAborted();
    console.warn(`Audio compression failed for "${file.name}":`, e);
    await engine.remove(outputName);
    return file;
  }

  const bytes = await engine.read(outputName).catch(() => new Uint8Array());
  await engine.remove(outputName);

  if (bytes.length > limit) {
    console.warn(`Could not compress "${file.name}" to target size. Best: ${(bytes.length / 1024 / 1024).toFixed(1)} MB`);
  }

  return bytes.length ? { name: baseName + "." + outExt, bytes } : file;

  } finally {
    await engine.remove(inputName, flacName);
  }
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
    // Every stream, not FFmpeg's pick of one per kind: a second sound track must not go missing
    await engine.exec(["-hide_banner", "-y", "-i", inputName, "-map", "0", "-map_metadata", "-1", "-c", "copy", outputName]);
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
  // Not read into memory: whoever handed it over keeps its own copy
  if (engine.watch.source || privacyArgs().length === 0 || !["video", "audio"].includes(getMediaType(file.name))) return file;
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
  codec: "h264" | "h265" | "av1" = "h264",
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
  codec: "h264" | "h265" | "av1",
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
  const needsWork = (f: FileData) => isReencode
    ? getMediaType(f.name) === "video" || getExt(f.name) === "gif"
    : watch.required || sizeOf(f, watch) > targetBytes || changesFormat(f);

  for (const f of files) {
    if (!needsWork(f)) {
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
          out = await compressVideo(engine, f, watch.required ? targetBytes : Math.min(targetBytes, sizeOf(f, watch)), encoderSpeed, crf, codec, webmMode, QUALITY_PRESETS[quality].audioBitrate);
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
      // Found too long before anything was encoded: nothing is wrong with this worker
      if (!(e instanceof CannotFit)) engine.spent = true;
    }

    // Same format and no smaller: the original is the better file
    if (failed || (!watch.required && getExt(out.name) === getExt(f.name) && out.bytes.length >= sizeOf(f, watch))) {
      notes.push({ name: f.name, reason: failed ? "failed" : "not-smaller" });
      out = await keepOriginal(engine, f, notes);
    } else if (targetBytes > 0 && out.bytes.length > ceilingOf(targetBytes, watch)) {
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
export function convertForPlayback(file: FileData, target: PlaybackTarget, watch: CompressionWatch = {}, budgetBytes = 0, fitPicture = false): Promise<FileData> {
  const name = `${file.name.replace(/\.[^.]+$/, "") || "file"}.${target}`;
  if (target === "png" || target === "jpg") return convertPicture(file, target, name, watch, budgetBytes, fitPicture);
  if (sizeOf(file, watch) > FFMPEG_MAX_INPUT && !(target === "mp4" && WEBCODECS_EXTS.has(getExt(file.name)))) {
    return Promise.reject(new Error("too large to convert on this device"));
  }

  return withEngine(watch, async engine => {
    watch.onStep?.("encoding");
    watch.onProgress?.(0);
    if (target === "mp4") {
      // Over the limit as it is, so it can't just be copied
      if (budgetBytes > 0 && picksAv1(watch) && sizeOf(file, watch) > ceilingOf(budgetBytes, watch)) {
        const small = await tryAv1(file, budgetBytes, "balanced", watch);
        if (small) return { name, bytes: small.bytes };
      }
      const fast = await mp4WithWebCodecs(file, watch, budgetBytes);
      if (fast) return { name, bytes: fast.bytes };
    }
    file = await inMemory(file, watch);

    const input = `play_in.${getExt(file.name) || "bin"}`;
    const output = `play_out.${target}`;
    await engine.write(input, file.bytes, watch.source);
    try {
      const probe = await engine.execWithLog(["-hide_banner", "-i", input]);
      const video = mainStream(probe, "Video"), audio = mainStream(probe, "Audio");
      const duration = parseDuration(probe);
      // Bits per second the size limit allows, if one was given (and the length is known)
      const room = budgetBytes > 0 && duration > 0 ? Math.floor(budgetBytes * 8 * 0.92 / duration) : 0;
      const roomy = (bps: number) => !budgetBytes || room >= bps;
      const firstAudio = audio?.info ?? "";
      // The sound as it will be written, and the picture gets the rest: a tight limit is met in one encode
      const audioBps = !firstAudio ? 0 : !room || roomy(1_000_000) ? (room && roomy(4_000_000) ? 192_000 : 160_000) : audioFor(room, true);
      // Never drop the cap: a long video at a small limit still gets the most it can have
      const videoRoom = Math.max(room - audioBps, 50_000);
      // 8-bit H.264 plays as it is: copied, not encoded again, when it fits
      const ceiling = ceilingOf(budgetBytes, watch);
      // The main video stream is the one kept (mapped below), so it is the one that must be 8-bit H.264
      const firstVideo = video?.info ?? "";
      const copyVideo = target === "mp4" && /^h264\b/.test(firstVideo) && /\byuv420p\b(?!10)/.test(firstVideo) && (!ceiling || sizeOf(file, watch) <= ceiling);
      if (target === "mp4" && ceiling && !copyVideo && !canFit(ceiling, duration, !!firstAudio)) throw new CannotFit("too long to fit under the size limit");
      // With the picture copied, sound that plays in an MP4 is too
      const copyAudio = copyVideo && (/^aac\b/.test(firstAudio) || (/^mp3\b/.test(firstAudio) && /\b(32000|44100|48000) Hz/.test(firstAudio)));
      // The buffer is what may be spent on top of the cap: two seconds of it are a lot in a short clip
      const buffer = Math.floor(videoRoom * Math.min(Math.max(duration / 20, 0.25), 2));
      const encodeVideo = ["-c:v", "libx264", "-preset", "veryfast",
        // Room to spare: a finer encode, capped so it still fits
        ...(room > 0 ? ["-crf", "17", "-maxrate", String(videoRoom), "-bufsize", String(buffer)] : ["-crf", "20"]),
        "-pix_fmt", "yuv420p",
        ...(watch.fit && room > 0 && video ? sizeArgsFor(video.details, videoRoom, sizeOf(file, watch) * 8 / duration) : [])];
      // Next to a picture that is copied, the sound gets what that leaves (the file less its sound, where FFmpeg knows it)
      const soundNow = Number(firstAudio.match(/(\d+) kb\/s/)?.[1] ?? 0) * 1000;
      const left = copyVideo && room ? Math.floor((budgetBytes * 0.97 - sizeOf(file, watch)) * 8 / duration) + soundNow : 0;
      const encodeAudio = (bps: number) => ["-c:a", "aac", "-b:a", String(bps || 160_000)];
      if (target === "mp3" && ceiling && 32_000 * duration / 8 > ceiling * 1.02) throw new CannotFit("too long to fit under the size limit");
      const mp3Kbps = [32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320].filter(r => r * 1000 <= room * 0.97).at(-1) ?? 32;
      const codec = target === "mp4"
        ? [...(copyVideo ? ["-c:v", "copy"] : encodeVideo), ...(copyAudio ? ["-c:a", "copy"] : encodeAudio(copyVideo && room ? Math.min(Math.max(left, 64_000), 160_000) : audioBps)), "-movflags", "+faststart"]
        : target === "mp3"
          // With a limit the sound can't afford, a fixed bitrate that fits, so it isn't encoded twice
          ? ["-vn", "-c:a", "libmp3lame", ...(room > 0 && room < 260_000 ? ["-b:a", `${mp3Kbps}k`] : ["-q:a", room > 0 && roomy(280_000) ? "0" : "2"])]
          // (no further than the limit: past it the file is of no use)
          : ["-vn", "-c:a", "flac", "-compression_level", "8", ...(ceiling ? ["-fs", String(ceiling + 65536)] : [])];
      // Subtitles and data streams often can't go into the new container
      // The main picture (when converting video) and the main sound, as a player would pick
      const sound = ["-map", audio?.map ?? "0:a:0?"];
      const maps = target === "mp4" ? ["-map", video?.map ?? "0:v:0", ...sound] : sound;
      const run = (args: string[]) => engine.execWithProgress(["-hide_banner", "-y", "-i", input, ...maps, "-sn", "-dn", ...privacyArgs(), ...args, output], duration);
      try {
        await run(codec);
      } catch (e) {
        watch.signal?.throwIfAborted();
        if (!copyVideo) throw e;
        // The stream couldn't be copied into an MP4 after all: encode it
        if (ceiling && !canFit(ceiling, duration, !!firstAudio)) throw new CannotFit("too long to fit under the size limit");
        await run([...encodeVideo, ...encodeAudio(audioBps), "-movflags", "+faststart"]);
      }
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
    // The playback target: only H.264/AV1 copied, everything else (10-bit HEVC included) encoded to H.264
    const mp4 = { name: "MPEG-4 Part 14", format: watch.keepAv1 === false ? "mp4-playback-h264" : "mp4-playback", extension: "mp4", mime: "video/mp4", category: "video", from: true, to: true, internal: "mp4" };
    return await convertWithWebCodecs(file, mp4, () => !!watch.signal?.aborted, part => watch.onProgress?.(part), "no-preference", undefined, budgetBytes || undefined, file.bytes.length ? undefined : watch.source, ceilingOf(budgetBytes, watch) || undefined, watch.fit);
  } catch (e) {
    watch.signal?.throwIfAborted();
    if (e instanceof CannotFit) throw e;
    console.warn(`[convert] WebCodecs couldn't make an MP4 of "${file.name}", using FFmpeg:`, e);
    return null;
  }
}

async function convertPicture(file: FileData, target: "png" | "jpg", name: string, watch: CompressionWatch, budgetBytes = 0, fit = false): Promise<FileData> {
  watch.onStep?.("encoding");
  watch.onProgress?.(null);
  file = await inMemory(file, watch);
  await ensureMagick(watch.signal);
  watch.signal?.throwIfAborted();
  const { ImageMagick, MagickFormat } = await import("@imagemagick/magick-wasm");
  await yieldToBrowser();
  // With a size limit to fill, try near-lossless JPG first (full colour detail), then step down until it fits.
  // Decoded and turned upright once; each try only encodes.
  const tries: [number, boolean][] = target === "jpg" && budgetBytes > 0 ? [[97, true], [94, false], [92, false]] : [[92, false]];
  // A picture's size is exact: the hard limit is what counts
  const limit = ceilingOf(budgetBytes, watch);
  let outName = name;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const bytes = await readPicture(ImageMagick, MagickFormat, file, async (img: any): Promise<Uint8Array> => {
    img.autoOrient();
    // Everything private goes, but the colour profile stays: without it a Display P3 photo shows wrong colours
    const icc = img.getProfile("icc");
    img.strip();
    if (icc) img.setProfile(icc);
    for (const [quality, fullChroma] of tries) {
      if (target === "jpg") {
        img.quality = quality;
        img.settings.setDefine(MagickFormat.Jpeg, "sampling-factor", fullChroma ? "4:4:4" : "4:2:0");
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const out = img.write(target === "jpg" ? MagickFormat.Jpeg : MagickFormat.Png, (o: any) => !limit || o.length <= limit ? new Uint8Array(o) : null) as Uint8Array | null;
      if (out) return out;
      watch.signal?.throwIfAborted();
      await yieldToBrowser();
    }
    // Still too big and asked to fit: shrink it here, from the picture already decoded, rather than from this lossy copy
    if (fit) {
      let done = 0;
      const step = async () => { watch.signal?.throwIfAborted(); watch.onProgress?.(Math.min(++done / 13, .99)); await yieldToBrowser(); };
      // A PNG has no quality to turn down: a lossy WebP (which Discord shows) instead
      const fitted = target === "jpg"
        ? await fitDecoded(img, MagickFormat.Jpeg, limit, step, watch.signal, tries.at(-1)![0] - 1)
        : await fitDecoded(img, MagickFormat.WebP, limit, step, watch.signal);
      if (fitted) {
        if (target === "png") outName = name.replace(/\.png$/, ".webp");
        return fitted;
      }
    }
    throw new CannotFit("the picture doesn't fit under the size limit");
  });
  watch.onProgress?.(1);
  if (!bytes.length) throw new Error("empty output");
  return { name: outName, bytes };
}
