import type { FileData } from "./FormatHandler.ts";
import { FFmpeg } from "@ffmpeg/ffmpeg";
import type { LogEvent } from "@ffmpeg/ffmpeg";
import { cdnUrlPreload, cdnFetch } from "./cdn.ts";

const escHtml = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

/** Build the standard HTML for the compression progress popup */
function buildProgressPopupHtml(heading: string, fileName?: string, subtitle?: string): string {
  return `<h2>${heading}</h2>` +
    (fileName ? `<p>${escHtml(fileName)}</p>` : '') +
    (subtitle ? `<p style="color:var(--text-muted);font-size:0.85rem">${subtitle}</p>` : '') +
    `<div style="background:var(--input-border);border-radius:8px;height:18px;margin:12px 0;overflow:hidden">` +
      `<div id="compress-progress-bar" style="background:var(--accent);height:100%;width:0%;transition:width 0.6s cubic-bezier(0.4,0,0.2,1);border-radius:8px"></div>` +
    `</div>` +
    `<p id="compress-progress-pct" style="text-align:center;color:var(--text-muted);font-size:0.85rem">0%</p>`;
}

/** Update the progress bar and percentage label in the compression popup */
function updateProgressBar(pct: number): void {
  const bar = document.getElementById("compress-progress-bar");
  const label = document.getElementById("compress-progress-pct");
  if (bar) bar.style.width = pct + "%";
  if (label) label.textContent = Math.round(pct) + "%";
}

/** Coerce FFmpeg readFile result to Uint8Array without unnecessary copies */
function ensureUint8Array(data: Uint8Array | string): Uint8Array {
  return typeof data === 'string' ? new TextEncoder().encode(data) : data;
}

/** Returns ["-map_metadata", "-1"] when privacy mode is active, else [] */
function privacyArgs(): string[] {
  try { return localStorage.getItem("convert-privacy") === "true" ? ["-map_metadata", "-1"] : []; } catch { return []; }
}

/** Yield to the browser so pending DOM updates get painted */
const yieldToBrowser = () => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r())));

// ── Lazy FFmpeg instances ──

let compressFFmpeg: FFmpeg | null = null;
let ffmpegReady: Promise<void> | null = null;

async function getFFmpeg(): Promise<FFmpeg> {
  if (!compressFFmpeg) compressFFmpeg = new FFmpeg();
  const ff = compressFFmpeg;
  if (ffmpegReady) await ffmpegReady.catch(() => {});
  // Not loaded: first use, a failed download, or a crash that killed the worker
  if (!ff.loaded) {
    ffmpegReady = cdnUrlPreload("ffmpegCore").then(coreURL => ff.load({ coreURL })).then(() => {});
    await ffmpegReady;
  }
  return ff;
}

/** Restart the worker. Keeps the same FFmpeg object, so callers holding it stay valid. */
async function reloadFFmpeg(): Promise<FFmpeg> {
  compressFFmpeg?.terminate();
  return getFFmpeg();
}

/** The input being processed, so it can be restored after a crash wipes FFmpeg's files */
let currentInput: { name: string; bytes: Uint8Array } | null = null;

/** Copy a file into FFmpeg. By default writeFile() moves the bytes, leaving the original empty. */
async function writeInput(ff: FFmpeg, name: string, bytes: Uint8Array): Promise<void> {
  currentInput = { name, bytes };
  await ff.writeFile(name, bytes, { transfer: false });
}

/** FFmpeg 0.13 rejects with an Error and stops its worker; older versions threw a string */
function isCrash(e: unknown): boolean {
  return /out of bounds|RuntimeError|crashed/i.test(String(e));
}

async function ffExec(args: string[], timeout = -1): Promise<void> {
  const ff = await getFFmpeg();
  const checkExit = (code: number | void) => {
    if (typeof code === "number" && code !== 0) throw new Error(`FFmpeg exited with code ${code}`);
  };
  try {
    if (timeout === -1) {
      checkExit(await ff.exec(args));
    } else {
      checkExit(await Promise.race([
        ff.exec(args, timeout),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("FFmpeg timeout")), timeout)),
      ]));
    }
  } catch (e) {
    if (isCrash(e)) {
      const ff2 = await reloadFFmpeg();
      if (currentInput) await writeInput(ff2, currentInput.name, currentInput.bytes);
      checkExit(await ff2.exec(args));
    } else {
      throw e;
    }
  }
}

async function ffExecWithLog(args: string[]): Promise<string> {
  const ff = await getFFmpeg();
  let log = "";
  const handler = (e: LogEvent) => { log += e.message + "\n"; };
  ff.on("log", handler);
  try {
    await ffExec(args);
  } catch {
    // We still want the log even on error (e.g. probing with -f null)
  }
  ff.off("log", handler);
  return log;
}

/** Run FFmpeg with progress bar updates via the "progress" event */
async function ffExecWithProgress(args: string[], _totalDuration: number, _label: string, timeout = -1): Promise<void> {
  const ff = await getFFmpeg();

  // Track whether encoding progress has moved beyond 0% (for stall detection)
  let progressMoved = false;

  // Use the "progress" event which provides { progress: 0..1, time: microseconds }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const onProgress = (e: any) => {
    if ((e.progress ?? 0) > 0) progressMoved = true;
    const pct = Math.min(Math.round((e.progress ?? 0) * 100), 99);
    updateProgressBar(pct);
  };

  // Also parse time= from log as fallback (some ffmpeg.wasm versions)
  const onLog = (e: LogEvent) => {
    const match = e.message.match(/time=\s*(\d+):(\d+):(\d+)\.(\d+)/);
    if (match) {
      const current = parseInt(match[1]) * 3600 + parseInt(match[2]) * 60 + parseInt(match[3]) + parseInt(match[4]) / 100;
      if (current > 0) progressMoved = true;
      if (_totalDuration > 0) {
        const pct = Math.min(Math.round((current / _totalDuration) * 100), 99);
        updateProgressBar(pct);
      }
    }
  };

  ff.on("progress", onProgress);
  ff.on("log", onLog);
  try {
    if (timeout > 0) {
      // Stall detection: if progress hasn't moved from 0% within the timeout, abort.
      // Once progress moves, the stall check disarms and encoding runs freely.
      // Shows a visible countdown so the user knows when fallback will happen.
      const stallSeconds = Math.round(timeout / 1000);
      let stallTimer: ReturnType<typeof setTimeout>;
      const stallPromise = new Promise<void>((resolve, reject) => {
        let elapsed = 0;
        const check = setInterval(() => {
          if (progressMoved) {
            clearInterval(check); clearTimeout(stallTimer);
            const fallbackEl = document.getElementById("compress-fallback-timer");
            if (fallbackEl) fallbackEl.remove();
            resolve();
            return;
          }
          elapsed++;
          const remaining = stallSeconds - elapsed;
          const fallbackEl = document.getElementById("compress-fallback-timer");
          if (fallbackEl) fallbackEl.textContent = `Falling back to H.264 in ${remaining}s if no progress...`;
        }, 1000);
        // Insert countdown element into the popup
        const pctEl = document.getElementById("compress-progress-pct");
        if (pctEl) {
          const timer = document.createElement("p");
          timer.id = "compress-fallback-timer";
          timer.style.cssText = "text-align:center;color:var(--text-muted);font-size:0.8rem;margin-top:4px";
          timer.textContent = `Falling back to H.264 in ${stallSeconds}s if no progress...`;
          pctEl.insertAdjacentElement("afterend", timer);
        }
        stallTimer = setTimeout(() => {
          clearInterval(check);
          if (!progressMoved) reject(new Error("FFmpeg stall timeout"));
          else resolve();
        }, timeout);
      });
      await Promise.race([ffExec(args), stallPromise]);
    } else {
      await ffExec(args);
    }
  } finally {
    ff.off("progress", onProgress);
    ff.off("log", onLog);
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

function parseDuration(ffmpegLog: string): number {
  const match = ffmpegLog.match(/Duration:\s*(\d+):(\d+):(\d+)\.(\d+)/);
  if (!match) return 0;
  return parseInt(match[1]) * 3600 + parseInt(match[2]) * 60 + parseInt(match[3]) + parseInt(match[4]) / 100;
}

// ── Image compression ──

async function compressImage(file: FileData, targetBytes: number, mode: "auto" | "lossy"): Promise<FileData> {
  const ext = getExt(file.name);
  // ImageMagick.read() only sees the first frame, which would drop the animation
  if (ext === "gif") return compressGif(file, targetBytes);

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
    const pct = Math.round((step / total) * 100);
    updateProgressBar(pct);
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

async function compressGif(file: FileData, targetBytes: number, quality: CompressQuality = "balanced"): Promise<FileData> {
  const ff = await getFFmpeg();
  const inputName = "compress_input.gif";
  const outputName = "compress_output.gif";

  await writeInput(ff, inputName, file.bytes);

  // No target size: one pass with the preset's settings
  if (targetBytes === 0) {
    const { fps, colors, scale } = QUALITY_PRESETS[quality].gif;
    const vf = `fps='min(${fps},source_fps)',scale=iw*${scale}:-1:flags=lanczos,split[s0][s1];[s0]palettegen=max_colors=${colors}[p];[s1][p]paletteuse`;
    await ffExecWithProgress(["-hide_banner", "-y", "-i", inputName, "-vf", vf, ...privacyArgs(), outputName], 0, "Compressing GIF...");
    const bytes = ensureUint8Array(await ff.readFile(outputName));
    await ff.deleteFile(inputName).catch(() => {});
    await ff.deleteFile(outputName).catch(() => {});
    return { name: file.name, bytes };
  }

  const fpsOptions = [15, 10, 8];
  let bestBytes: Uint8Array | null = null;
  let totalAttempts = 0;
  const maxAttempts = fpsOptions.length * 4; // rough estimate for progress

  async function tryEncode(fps: number, scale: number): Promise<Uint8Array | null> {
    totalAttempts++;
    updateProgressBar(Math.min(Math.round((totalAttempts / maxAttempts) * 100), 99));
    const vf = scale < 1
      ? `fps=${fps},scale=iw*${scale}:ih*${scale}:flags=lanczos,split[s0][s1];[s0]palettegen=max_colors=128[p];[s1][p]paletteuse`
      : `fps=${fps},split[s0][s1];[s0]palettegen=max_colors=128[p];[s1][p]paletteuse`;
    try {
      await ffExec(["-hide_banner", "-y", "-i", inputName, "-vf", vf, ...privacyArgs(), outputName]);
      const data = await ff.readFile(outputName);
      return ensureUint8Array(data);
    } catch { return null; }
  }

  // For each fps tier, binary-search the scale factor (most impactful parameter)
  for (const fps of fpsOptions) {
    let lo = 0.25, hi = 1.0;

    // Quick check: does full scale already fit?
    const fullScaleBytes = await tryEncode(fps, 1.0);
    if (fullScaleBytes) {
      bestBytes = fullScaleBytes;
      if (fullScaleBytes.length <= targetBytes) {
        await ff.deleteFile(inputName).catch(() => {});
        await ff.deleteFile(outputName).catch(() => {});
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
        await ff.deleteFile(inputName).catch(() => {});
        await ff.deleteFile(outputName).catch(() => {});
        return { name: file.name, bytes: bestBytes };
      }
      bestBytes = minScaleBytes;
    }
    // This fps tier can't hit target even at min scale — try lower fps
  }

  // Return best effort
  await ff.deleteFile(inputName).catch(() => {});
  await ff.deleteFile(outputName).catch(() => {});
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
  file: FileData,
  targetBytes: number,
  encoderSpeed: "fast" | "balanced" | "quality" = "balanced",
  crf?: number,
  codec: "h264" | "h265" = "h264",
  webmMode?: boolean,
  audioBitrate = 96000
): Promise<FileData> {
  // ── WebCodecs fast path (hardware-accelerated) ──
  const webCodecs = await loadWebCodecs();
  if (webCodecs) {
    const result = await webCodecs.compressVideoWebCodecs(file, targetBytes, encoderSpeed, crf, codec, webmMode, audioBitrate);
    if (result !== null) return result;
    console.info(`WebCodecs unavailable for "${file.name}", falling back to ffmpeg.wasm`);
    await showCompressPopup(
      buildProgressPopupHtml("Falling back to software encoding...", file.name, "WebCodecs couldn't hit target size. Using ffmpeg for tighter control.")
    );
  }

  // ── ffmpeg.wasm fallback ──
  {
  const ff = await getFFmpeg();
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

  await writeInput(ff, inputName, file.bytes);

  // Probe duration and audio presence
  const probeLog = await ffExecWithLog(["-hide_banner", "-i", inputName, "-f", "null", "-"]);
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
      await ffExecWithProgress(args, duration > 0 ? duration : 0, "Re-encoding video...", stallTimeout);
    } catch (e) {
      // If H.265 failed or stalled, reload FFmpeg and fall back to H.264
      if (codec === "h265" && !isWebM) {
        console.warn(`H.265 encoding failed for "${file.name}", falling back to H.264:`, e);
        await showCompressPopup(
          buildProgressPopupHtml("H.265 failed, falling back to H.264...", file.name, "H.265 is not supported in this browser build. Re-encoding with H.264 instead.")
        );
        await reloadFFmpeg();
        return compressVideo(file, targetBytes, encoderSpeed, crf, "h264", webmMode, audioBitrate);
      }
      await ff.deleteFile(inputName).catch(() => {});
      throw e;
    }

    const data = await ff.readFile(outputName);
    const bytes = ensureUint8Array(data);
    await ff.deleteFile(inputName).catch(() => {});
    await ff.deleteFile(outputName).catch(() => {});

    return { name: resultName, bytes };
  }

  // ── Target size mode ──
  if (duration <= 0) {
    await ff.deleteFile(inputName).catch(() => {});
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

  // Single-pass ABR: direct bitrate targeting for tight size control
  try {
    await ffExecWithProgress([
      "-hide_banner", "-y", "-i", inputName,
      "-c:v", videoCodec, ...pixFmtArgs, ...speedArgs,
      "-b:v", String(videoBitrate),
      ...audioArgs,
      ...privacyArgs(),
      outputName,
    ], duration, "Compressing video...", stallTimeout);
  } catch (e) {
    // If H.265 failed or stalled, reload FFmpeg and fall back to H.264
    if (codec === "h265" && !isWebM) {
      console.warn(`H.265 compression failed for "${file.name}", falling back to H.264:`, e);
      await showCompressPopup(
        buildProgressPopupHtml("H.265 failed, falling back to H.264...", file.name, "H.265 is not supported in this browser build. Compressing with H.264 instead.")
      );
      await reloadFFmpeg();
      return compressVideo(file, targetBytes, encoderSpeed, crf, "h264", webmMode, audioBitrate);
    }
    await ff.deleteFile(inputName).catch(() => {});
    throw e;
  }

  const data = await ff.readFile(outputName);
  const bytes = ensureUint8Array(data);

  await ff.deleteFile(inputName).catch(() => {});
  await ff.deleteFile(outputName).catch(() => {});

  if (bytes.length > targetBytes) {
    // ffmpeg couldn't hit target — try VP9 as last resort (changes format to WebM)
    if (targetBytes > 0 && webCodecs) {
      await showCompressPopup(
        buildProgressPopupHtml("Trying VP9 codec (last resort)...", file.name, "Original codec couldn't hit target. Trying VP9 — output will be WebM.")
      );
      const vp9Result = await webCodecs.compressVideoVP9(file, targetBytes);
      if (vp9Result) return vp9Result;
    }
    console.warn(`Could not compress "${file.name}" to target size. Best: ${(bytes.length / 1024 / 1024).toFixed(1)} MB`);
  }

  return { name: resultName, bytes };
  }
}

// ── Audio compression ──

async function compressAudio(file: FileData, targetBytes: number, mode: "auto" | "lossy"): Promise<FileData> {
  const ff = await getFFmpeg();
  const ext = getExt(file.name);
  const inputName = "compress_input." + ext;
  const baseName = file.name.replace(/\.[^.]+$/, "");

  await writeInput(ff, inputName, file.bytes);

  // Lossless: WAV → FLAC
  if (mode === "auto" && ext === "wav") {
    const flacName = "compress_output.flac";
    try {
      await ffExec(["-hide_banner", "-y", "-i", inputName, "-c:a", "flac", ...privacyArgs(), flacName]);
      const data = await ff.readFile(flacName);
      const bytes = ensureUint8Array(data);
      await ff.deleteFile(flacName).catch(() => {});

      if (bytes.length <= targetBytes) {
        await ff.deleteFile(inputName).catch(() => {});
        return { name: baseName + ".flac", bytes };
      }
    } catch { /* fall through to lossy */ }
  }

  // Get duration
  const probeLog = await ffExecWithLog(["-hide_banner", "-i", inputName, "-f", "null", "-"]);
  const duration = parseDuration(probeLog);

  if (duration <= 0) {
    await ff.deleteFile(inputName).catch(() => {});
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
    await ffExecWithProgress([
      "-hide_banner", "-y", "-i", inputName,
      "-c:a", codec, "-b:a", String(Math.floor(bitrate / 1000)) + "k",
      ...privacyArgs(),
      outputName,
    ], duration, "Compressing audio...");
  } catch (e) {
    await ff.deleteFile(inputName).catch(() => {});
    console.warn(`Audio compression failed for "${file.name}":`, e);
    return file;
  }

  const data = await ff.readFile(outputName);
  const bytes = ensureUint8Array(data);

  await ff.deleteFile(inputName).catch(() => {});
  await ff.deleteFile(outputName).catch(() => {});

  if (bytes.length > targetBytes) {
    console.warn(`Could not compress "${file.name}" to target size. Best: ${(bytes.length / 1024 / 1024).toFixed(1)} MB`);
  }

  return { name: baseName + "." + outExt, bytes };
}

// ── Main entry point ──

async function showCompressPopup(html: string) {
  const popup = document.getElementById("popup");
  if (popup) popup.innerHTML = html;
  await yieldToBrowser();
}

/**
 * Strip metadata from a file by remuxing through FFmpeg with -map_metadata -1.
 * Uses -c copy so streams are passed through untouched (no re-encode) — lossless
 * and preserves animation/quality. For image/container formats a canvas can't
 * faithfully re-encode (gif, avif, tiff, bmp).
 */
export async function stripMetadataViaFFmpeg(bytes: Uint8Array, ext: string): Promise<Uint8Array> {
  const ff = await getFFmpeg();
  const inputName = "strip_input." + ext;
  const outputName = "strip_output." + ext;
  await writeInput(ff, inputName, bytes);
  try {
    await ffExec(["-hide_banner", "-y", "-i", inputName, "-map_metadata", "-1", "-c", "copy", outputName]);
    const data = await ff.readFile(outputName);
    return ensureUint8Array(data);
  } finally {
    try { await ff.deleteFile(inputName); } catch {}
    try { await ff.deleteFile(outputName); } catch {}
    currentInput = null;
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
async function keepOriginal(file: FileData, notes: CompressionNote[]): Promise<FileData> {
  if (privacyArgs().length === 0 || !["video", "audio"].includes(getMediaType(file.name))) return file;
  try {
    const bytes = await stripMetadataViaFFmpeg(file.bytes, getExt(file.name));
    if (bytes.length > 0) return { name: file.name, bytes };
  } catch (e) {
    console.warn(`Could not strip metadata from "${file.name}":`, e);
  }
  notes.push({ name: file.name, reason: "metadata-kept" });
  return file;
}

export async function applyFileCompression(
  files: FileData[],
  targetBytes: number,
  mode: "auto" | "lossy",
  encoderSpeed: "fast" | "balanced" | "quality" = "balanced",
  crf?: number,
  codec: "h264" | "h265" = "h264",
  webmMode?: boolean,
  quality: CompressQuality = "balanced",
  notes: CompressionNote[] = []
): Promise<FileData[]> {
  const isReencode = targetBytes === 0 && crf !== undefined;
  const result: FileData[] = [];

  const changesFormat = (f: FileData) => !!webmMode && getMediaType(f.name) === "video" && getExt(f.name) !== "webm";

  // Re-encode mode: only process videos and GIFs. Target mode: only files above target,
  // plus any that WebM mode has to convert.
  const toProcess = isReencode
    ? files.filter(f => getMediaType(f.name) === "video" || getExt(f.name) === "gif")
    : files.filter(f => f.bytes.length > targetBytes || changesFormat(f));

  const targetMB = isReencode ? null : (targetBytes / 1024 / 1024).toFixed(1);

  for (const f of files) {
    if (!toProcess.includes(f)) {
      if (!isReencode) notes.push({ name: f.name, reason: "under-target" });
      result.push(await keepOriginal(f, notes));
      continue;
    }

    const idx = toProcess.indexOf(f) + 1;
    const type = getMediaType(f.name);
    const sizeMB = (f.bytes.length / 1024 / 1024).toFixed(1);

    const headingText = isReencode ? "Re-encoding video..." : `Compressing ${type}...`;
    const fileLabel = isReencode
      ? `${f.name} (${sizeMB} MB)`
      : `${f.name} (${sizeMB} MB → ${targetMB} MB)`;
    const subtitle = toProcess.length > 1 ? `File ${idx} of ${toProcess.length}` : undefined;

    await showCompressPopup(
      buildProgressPopupHtml(headingText, fileLabel, subtitle)
    );

    let out = f;
    let failed = false;
    try {
      switch (type) {
        case "image":
          out = isReencode ? await compressGif(f, 0, quality) : await compressImage(f, targetBytes, mode);
          break;
        case "video":
          // A file already under target is only here to become WebM: keep it at its current size or less
          out = await compressVideo(f, Math.min(targetBytes, f.bytes.length), encoderSpeed, crf, codec, webmMode, QUALITY_PRESETS[quality].audioBitrate);
          break;
        case "audio":
          if (!isReencode) out = await compressAudio(f, targetBytes, mode);
          break;
      }
      if (out.bytes.length === 0) throw new Error("empty output");
    } catch (e) {
      // One unreadable file must not stop the rest of the batch
      console.warn(`Compression failed for "${f.name}":`, e);
      failed = true;
    }

    // Same format and no smaller: the original is the better file
    if (failed || (getExt(out.name) === getExt(f.name) && out.bytes.length >= f.bytes.length)) {
      notes.push({ name: f.name, reason: failed ? "failed" : "not-smaller" });
      out = await keepOriginal(f, notes);
    } else if (targetBytes > 0 && out.bytes.length > targetBytes) {
      notes.push({ name: f.name, reason: "over-target" });
    }
    result.push(out);
  }

  currentInput = null;
  return result;
}
