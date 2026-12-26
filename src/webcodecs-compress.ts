import type { FileData } from "./FormatHandler.ts";
import type { CompressionWatch } from "./compress.ts";
import { fitToBitrate } from "./fit-size.ts";
import {
  Input, Output, Conversion, BufferSource, BufferTarget,
  Mp4OutputFormat, WebMOutputFormat, MkvOutputFormat,
  ALL_FORMATS, canEncodeAudio,
} from "mediabunny";

const SUPPORTED_EXTS = new Set(["mp4", "m4v", "mov", "webm", "mkv", "ts"]);

function updatePopupHeading(text: string) {
  const popup = document.getElementById("popup");
  if (popup) {
    const h2 = popup.querySelector("h2");
    if (h2) h2.textContent = text;
  }
}

function resetProgressBar() {
  const bar = document.getElementById("compress-progress-bar");
  const pctEl = document.getElementById("compress-progress-pct");
  if (bar) bar.style.width = "0%";
  if (pctEl) pctEl.textContent = "0%";
}

export function isWebCodecsAvailable(): boolean {
  return typeof VideoEncoder !== "undefined" && typeof VideoDecoder !== "undefined";
}

// Cache codec support checks to avoid repeated async lookups
const codecSupportCache = new Map<string, boolean>();
async function isCodecEncodingSupported(codec: "vp9" | "avc" | "hevc"): Promise<boolean> {
  if (codecSupportCache.has(codec)) return codecSupportCache.get(codec)!;
  const codecStrings: Record<string, string> = {
    vp9: "vp09.00.10.08",
    avc: "avc1.42001f",
    hevc: "hev1.1.6.L93.B0",
  };
  try {
    const result = await VideoEncoder.isConfigSupported({
      codec: codecStrings[codec], width: 640, height: 480, bitrate: 1_000_000,
    });
    const supported = result.supported === true;
    codecSupportCache.set(codec, supported);
    return supported;
  } catch {
    codecSupportCache.set(codec, false);
    return false;
  }
}

interface ConversionOptions {
  videoCodec: string;
  videoBitrate: number;
  audioCodec: string;
  hasAudio: boolean;
  hwAccel: "prefer-hardware" | "prefer-software";
  audioBitrate?: number;
  frameRate?: number;
  width?: number;
  height?: number;
}

export async function compressVideoWebCodecs(
  file: FileData,
  targetBytes: number,
  encoderSpeed: "fast" | "balanced" | "quality" = "balanced",
  crf?: number,
  codec: "h264" | "h265" = "h264",
  webmMode?: boolean,
  audioBitrate = 96000,
  watch: CompressionWatch = {}
): Promise<FileData | null> {
  if (!isWebCodecsAvailable()) return null;

  const ext = (file.name.split(".").pop() ?? "").toLowerCase();
  if (!SUPPORTED_EXTS.has(ext)) return null;

  const isWebM = ext === "webm";
  const isMkv = ext === "mkv";
  // WebM mode: treat non-WebM files as if targeting WebM output
  const useWebmMode = webmMode && !isWebM;
  const effectiveWebM = isWebM || useWebmMode;

  function makeOutput(forWebM = effectiveWebM, forMkv = useWebmMode ? false : isMkv) {
    const fmt = forWebM ? new WebMOutputFormat() : forMkv ? new MkvOutputFormat() : new Mp4OutputFormat();
    return new Output({ format: fmt, target: new BufferTarget() });
  }

  function makeInput() {
    return new Input({ formats: ALL_FORMATS, source: new BufferSource(file.bytes) });
  }

  // Output filename: swap extension to .webm when webmMode overrides format
  const outputName = useWebmMode ? file.name.replace(/\.[^.]+$/, ".webm") : file.name;

  try {
    const input = makeInput();
    const duration = await input.computeDuration();
    if (!duration || duration <= 0) return null;

    const audioTrack = await input.getPrimaryAudioTrack();
    const hasAudio = audioTrack !== null;

    // Probe original framerate for subtle fps drop in later strategies
    const videoTrack = await input.getPrimaryVideoTrack();
    const packetStats = videoTrack ? await videoTrack.computePacketStats() : null;
    const originalFps = packetStats?.averagePacketRate ?? 0;
    const reducedFps = originalFps > 4 ? Math.round(originalFps) - 2 : 0; // e.g. 60→58, 30→28

    // Video codec selection
    const videoCodec = effectiveWebM ? "vp9" : codec === "h265" ? "hevc" : "avc";
    const audioCodec = effectiveWebM ? "opus" : "aac";

    // Skip WebCodecs entirely if the browser can't encode the needed audio codec
    if (hasAudio && !await canEncodeAudio(audioCodec as "aac" | "opus")) return null;

    // Speed preset → hardware acceleration preference
    let hwAccel: "prefer-hardware" | "prefer-software" = encoderSpeed === "quality"
      ? "prefer-software"
      : "prefer-hardware";

    // ── Bitrate calculation ──
    let videoBitrate: number;
    const sizing: Pick<ConversionOptions, "width" | "height" | "frameRate"> = {};
    let generousBitrate = 0; // target bitrate without efficiency penalty (for VP9 first-pass)
    if (targetBytes > 0) {
      const safeTarget = targetBytes * 0.97;
      const audioBits = hasAudio ? 96000 : 0;
      const totalBitrate = (safeTarget * 8) / duration;
      const targetVideoBitrate = totalBitrate - audioBits;
      generousBitrate = Math.max(Math.floor(targetVideoBitrate * 0.95), 50000);

      // Estimate original video bitrate to gauge compression difficulty
      const audioBytesEstimate = hasAudio ? (96000 / 8) * duration : 0;
      const originalVideoBitrate = ((file.bytes.length - audioBytesEstimate) * 8) / duration;
      const compressionRatio = targetVideoBitrate / originalVideoBitrate;

      // Adaptive efficiency curve based on compression difficulty
      const efficiency = Math.min(0.40 + compressionRatio * 0.75, 0.92);

      // Skip hardware for very aggressive compression
      if (compressionRatio < 0.4 && hwAccel === "prefer-hardware") {
        hwAccel = "prefer-software";
      }

      videoBitrate = Math.max(Math.floor(targetVideoBitrate * efficiency), 50000);
      if (watch.fit && videoTrack) {
        Object.assign(sizing, fitToBitrate(videoTrack.displayWidth, videoTrack.displayHeight, originalFps, targetVideoBitrate));
        if (sizing.height) console.log(`[compress] ${videoTrack.displayWidth}x${videoTrack.displayHeight} → ${sizing.width}x${sizing.height}${sizing.frameRate ? ` at ${sizing.frameRate} fps` : ""} to stay sharp`);
      }
    } else if (crf !== undefined) {
      const inputBitrate = (file.bytes.length * 8) / duration;
      const crfScale = Math.pow(2, (23 - crf) / 6);
      videoBitrate = Math.max(Math.floor(inputBitrate * crfScale * 0.5), 50000);
    } else {
      return null;
    }

    // Verify the chosen codec is supported before attempting
    const primaryCodecKey = videoCodec === "vp9" ? "vp9" : videoCodec === "hevc" ? "hevc" : "avc";
    if (!await isCodecEncodingSupported(primaryCodecKey as "vp9" | "avc" | "hevc")) return null;

    // ── First attempt ──
    const firstAttempt = () => attemptConversion(makeInput(), makeOutput(), {
      videoCodec, videoBitrate, audioCodec, hasAudio, hwAccel, ...sizing,
      ...(targetBytes > 0 ? {} : { audioBitrate }),
    }, watch);
    const result = await firstAttempt().catch(e => {
      watch.signal?.throwIfAborted();
      // Hardware encoders refuse some sizes (e.g. very small videos)
      if (hwAccel !== "prefer-hardware") throw e;
      hwAccel = "prefer-software";
      return firstAttempt();
    });

    if (!result) return null;

    // Success: under target
    if (targetBytes > 0 && result.byteLength <= targetBytes) {
      return { name: outputName, bytes: new Uint8Array(result) };
    }

    // No target mode and result is smaller than original
    if (targetBytes <= 0) {
      return { name: outputName, bytes: new Uint8Array(result) };
    }

    // ── Overshot target — enter escalating strategy loop ──
    // 1. Calibrated bitrate, same encoder (HW retry if first was HW)
    // 2. Software encoder + lower audio (64kbps)
    // 3. Re-compress closest result
    // Then: ffmpeg fallback (in compress.ts), then VP9 last resort (changes format)

    let lastBitrate = videoBitrate;
    let lastSize = result.byteLength;
    let bestResult: ArrayBuffer | null = result;
    let bestSize = result.byteLength;
    let bestName = outputName;

    // Helper: calibrate bitrate from last measured result
    // Safety factor scales with overshoot: gentle for near-misses, aggressive for big misses
    const calibrate = (base: number, actual: number) => {
      const overshoot = actual / targetBytes;           // 1.1 = 10% over, 2.0 = 100% over
      const safety = overshoot > 1.5 ? 0.78
                   : overshoot > 1.2 ? 0.85
                   : 0.93;
      return Math.max(Math.floor(base * (targetBytes / actual) * safety), 50000);
    };

    // Helper: update tracking after an attempt
    const track = (res: ArrayBuffer | null, usedBitrate: number, name: string) => {
      if (!res) return;
      if (res.byteLength <= targetBytes) return;
      if (res.byteLength < bestSize) {
        bestResult = res;
        bestSize = res.byteLength;
        bestName = name;
      }
      lastBitrate = usedBitrate;
      lastSize = res.byteLength;
    };

    // Strategy 1: Calibrated bitrate, same encoder
    {
      watch.onStep?.("again");
      const br = calibrate(lastBitrate, lastSize);
      const res = await attemptConversion(makeInput(), makeOutput(), {
        videoCodec, videoBitrate: br, audioCodec, hasAudio, hwAccel, ...sizing,
      }, watch);
      if (res && res.byteLength <= targetBytes) return { name: outputName, bytes: new Uint8Array(res) };
      track(res, br, outputName);
    }

    // Strategy 2: Software encoder + lower audio (64kbps) + subtle fps drop
    {
      watch.onStep?.("again");
      const br = calibrate(lastBitrate, lastSize);
      const res = await attemptConversion(makeInput(), makeOutput(), {
        videoCodec, videoBitrate: br, audioCodec, hasAudio,
        hwAccel: "prefer-software", audioBitrate: 64000,
        ...sizing,
        ...(reducedFps > 0 ? { frameRate: Math.min(reducedFps, sizing.frameRate ?? Infinity) } : {}),
      }, watch);
      if (res && res.byteLength <= targetBytes) return { name: outputName, bytes: new Uint8Array(res) };
      track(res, br, outputName);
    }

    // ── Strategy 3: Re-compress the closest result ──
    if (bestResult && bestSize < targetBytes * 1.5) {
      watch.onStep?.("again");

      const bestBytes = new Uint8Array(bestResult);
      const bestExt = (bestName.split(".").pop() ?? "").toLowerCase();
      const reIsWebM = bestExt === "webm";
      const reIsMkv = bestExt === "mkv";

      const reInput = new Input({ formats: ALL_FORMATS, source: new BufferSource(bestBytes) });
      const reDuration = await reInput.computeDuration();

      if (reDuration && reDuration > 0) {
        const reAudioTrack = await reInput.getPrimaryAudioTrack();
        const reHasAudio = reAudioTrack !== null;
        const reVideoCodec = reIsWebM ? "vp9" : videoCodec;
        const reAudioCodec = reIsWebM ? "opus" : audioCodec;

        const reAudioBits = reHasAudio ? 64000 : 0;
        const reTotalBitrate = (targetBytes * 0.95 * 8) / reDuration;
        const reOvershoot = bestSize / targetBytes;
        const reSafety = reOvershoot > 1.5 ? 0.78 : reOvershoot > 1.2 ? 0.85 : 0.93;
        const reBitrate = Math.max(Math.floor((reTotalBitrate - reAudioBits) * reSafety), 50000);

        const reOutput = new Output({
          format: reIsWebM ? new WebMOutputFormat() : reIsMkv ? new MkvOutputFormat() : new Mp4OutputFormat(),
          target: new BufferTarget(),
        });

        const res = await attemptConversion(reInput, reOutput, {
          videoCodec: reVideoCodec, videoBitrate: reBitrate,
          audioCodec: reAudioCodec, hasAudio: reHasAudio,
          hwAccel: "prefer-software", audioBitrate: 64000,
        }, watch);

        if (res && res.byteLength <= targetBytes) {
          return { name: bestName, bytes: new Uint8Array(res) };
        }
      }
    }

    return null; // All strategies exhausted, fall back to ffmpeg
  } catch (e) {
    watch.signal?.throwIfAborted();
    console.warn(`WebCodecs compression failed for "${file.name}":`, e);
    return null;
  }
}

/**
 * Mediabunny applies the acceleration hint to decoding as well as encoding, and
 * throws if the source can't be decoded that way (e.g. tiny videos in hardware,
 * HEVC in software). Drop the hint in that case.
 */
async function decodableHwAccel(
  input: Input,
  hwAccel: ConversionOptions["hwAccel"]
): Promise<ConversionOptions["hwAccel"] | "no-preference"> {
  try {
    const track = await input.getPrimaryVideoTrack();
    const config = await track?.getDecoderConfig();
    if (!config) return hwAccel;
    const { supported } = await VideoDecoder.isConfigSupported({ ...config, hardwareAcceleration: hwAccel });
    return supported ? hwAccel : "no-preference";
  } catch {
    return "no-preference";
  }
}

async function attemptConversion(
  input: Input,
  output: Output,
  opts: ConversionOptions,
  watch?: CompressionWatch
): Promise<ArrayBuffer | null> {
  watch?.signal?.throwIfAborted();
  watch?.onProgress?.(0);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const videoConfig: any = {
    codec: opts.videoCodec as "avc" | "hevc" | "vp9",
    bitrate: opts.videoBitrate,
    hardwareAcceleration: await decodableHwAccel(input, opts.hwAccel),
    forceTranscode: true,
  };
  if (opts.frameRate) videoConfig.frameRate = opts.frameRate;
  // H.264 and H.265 can't encode odd dimensions, so round down by a pixel
  const srcTrack = await input.getPrimaryVideoTrack();
  if (opts.width && opts.height) {
    videoConfig.width = opts.width;
    videoConfig.height = opts.height;
    videoConfig.fit = "fill";
  } else if (opts.videoCodec !== "vp9" && srcTrack && (srcTrack.displayWidth % 2 || srcTrack.displayHeight % 2)) {
    videoConfig.width = Math.max(2, srcTrack.displayWidth & ~1);
    videoConfig.height = Math.max(2, srcTrack.displayHeight & ~1);
    videoConfig.fit = "fill";
  }
  // Chrome on Windows has no AAC encoder below 96 kbps
  let audioBitrate = opts.audioBitrate ?? 96000;
  if (opts.hasAudio && audioBitrate < 96000 &&
      !await canEncodeAudio(opts.audioCodec as "aac" | "opus", { bitrate: audioBitrate })) {
    audioBitrate = 96000;
  }
  let privacy = false;
  try { privacy = localStorage.getItem("convert-privacy") === "true"; } catch { /* ignore */ }

  const conversion = await Conversion.init({
    input,
    output,
    video: videoConfig,
    ...(privacy ? { tags: {} } : {}),
    audio: opts.hasAudio
      ? { codec: opts.audioCodec as "aac" | "opus", bitrate: audioBitrate }
      : { discard: true },
  });

  // If audio was expected but got discarded, bail out so ffmpeg can handle it
  if (opts.hasAudio && conversion.discardedTracks.some(t => t.track.isAudioTrack())) {
    try { input.dispose(); } catch { /* ignore */ }
    return null;
  }

  // Mediabunny still calls a conversion valid when it has to drop the picture
  if (!conversion.utilizedTracks.some(t => t.isVideoTrack())) {
    try { input.dispose(); } catch { /* ignore */ }
    return null;
  }

  if (!conversion.isValid) {
    const hasCodecIssue = conversion.discardedTracks.some(
      t => t.reason === "no_encodable_target_codec" || t.reason === "undecodable_source_codec"
    );
    if (hasCodecIssue) {
      try { input.dispose(); } catch { /* ignore */ }
      return null;
    }
  }

  conversion.onProgress = (progress: number) => {
    if (watch) { watch.onProgress?.(Math.min(progress, .99)); return; }
    const pct = Math.min(Math.round(progress * 100), 99);
    const bar = document.getElementById("compress-progress-bar");
    const pctEl = document.getElementById("compress-progress-pct");
    if (bar) bar.style.width = pct + "%";
    if (pctEl) pctEl.textContent = pct + "%";
  };

  // Closes the decoder and the encoders, and lets go of what was made so far
  const cancel = () => { void conversion.cancel().catch(() => {}).then(() => input.dispose()); };
  if (watch?.signal?.aborted) { cancel(); watch.signal.throwIfAborted(); }
  watch?.signal?.addEventListener("abort", cancel, { once: true });
  try {
    await conversion.execute();
  } finally {
    watch?.signal?.removeEventListener("abort", cancel);
  }
  watch?.signal?.throwIfAborted();
  return (output.target as BufferTarget).buffer;
}

/**
 * Last-resort VP9 compression. Outputs WebM (changes format).
 * Called after ffmpeg fallback when original codec can't hit target.
 */
export async function compressVideoVP9(
  file: FileData,
  targetBytes: number,
  watch: CompressionWatch = {},
): Promise<FileData | null> {
  if (!isWebCodecsAvailable()) return null;

  const ext = (file.name.split(".").pop() ?? "").toLowerCase();
  if (ext === "webm") return null; // Already WebM, VP9 won't help

  if (!await isCodecEncodingSupported("vp9")) return null;

  try {
    const input = new Input({ formats: ALL_FORMATS, source: new BufferSource(file.bytes) });
    const duration = await input.computeDuration();
    if (!duration || duration <= 0) return null;

    const hasAudio = (await input.getPrimaryAudioTrack()) !== null;
    if (hasAudio && !await canEncodeAudio("opus")) return null;
    const audioBits = hasAudio ? 64000 : 0;
    const totalBitrate = (targetBytes * 0.95 * 8) / duration;
    let bitrate = Math.max(Math.floor((totalBitrate - audioBits) * 0.90), 50000);

    const vp9Name = file.name.replace(/\.[^.]+$/, ".webm");

    // Up to 2 calibrated attempts
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await attemptConversion(
        new Input({ formats: ALL_FORMATS, source: new BufferSource(file.bytes) }),
        new Output({ format: new WebMOutputFormat(), target: new BufferTarget() }),
        {
          videoCodec: "vp9", videoBitrate: bitrate, audioCodec: "opus", hasAudio,
          hwAccel: "prefer-software", audioBitrate: 64000,
        },
        watch,
      );

      if (!res) return null;
      if (res.byteLength <= targetBytes) return { name: vp9Name, bytes: new Uint8Array(res) };

      // Calibrate for next attempt — scale safety with overshoot
      const vp9Overshoot = res.byteLength / targetBytes;
      const vp9Safety = vp9Overshoot > 1.5 ? 0.78 : vp9Overshoot > 1.2 ? 0.85 : 0.93;
      bitrate = Math.max(Math.floor(bitrate * (targetBytes / res.byteLength) * vp9Safety), 50000);
    }

    return null;
  } catch {
    watch.signal?.throwIfAborted();
    return null;
  }
}

/**
 * Fast video-to-video re-encode via WebCodecs.
 * Tries every viable codec + acceleration combo before giving up (FFmpeg fallback).
 * Re-encodes at the original bitrate — no quality loss, just a container/codec change.
 */
export async function reencodeVideo(
  file: FileData,
  targetFormat: "webm" | "mp4" | "mkv"
): Promise<FileData | null> {
  if (!isWebCodecsAvailable()) return null;

  const ext = (file.name.split(".").pop() ?? "").toLowerCase();
  if (!SUPPORTED_EXTS.has(ext)) return null;

  // Build ordered list of codec strategies per target container
  // WebM only supports VP9+Opus; MP4/MKV support AVC+AAC (and MKV also VP9+Opus)
  type Strategy = { videoCodec: "vp9" | "avc"; audioCodec: "opus" | "aac"; hwAccel: "prefer-hardware" | "prefer-software" };
  const strategies: Strategy[] = [];

  if (targetFormat === "webm") {
    strategies.push(
      { videoCodec: "vp9", audioCodec: "opus", hwAccel: "prefer-hardware" },
      { videoCodec: "vp9", audioCodec: "opus", hwAccel: "prefer-software" },
    );
  } else if (targetFormat === "mkv") {
    strategies.push(
      { videoCodec: "avc", audioCodec: "aac", hwAccel: "prefer-hardware" },
      { videoCodec: "avc", audioCodec: "aac", hwAccel: "prefer-software" },
      { videoCodec: "vp9", audioCodec: "opus", hwAccel: "prefer-hardware" },
      { videoCodec: "vp9", audioCodec: "opus", hwAccel: "prefer-software" },
    );
  } else {
    // mp4
    strategies.push(
      { videoCodec: "avc", audioCodec: "aac", hwAccel: "prefer-hardware" },
      { videoCodec: "avc", audioCodec: "aac", hwAccel: "prefer-software" },
    );
  }

  try {
    // Probe file once, then dispose to free VideoSamples
    const probeInput = new Input({ formats: ALL_FORMATS, source: new BufferSource(file.bytes) });
    const duration = await probeInput.computeDuration();
    if (!duration || duration <= 0) { probeInput.dispose(); return null; }

    const hasAudio = (await probeInput.getPrimaryAudioTrack()) !== null;
    probeInput.dispose();

    // Match original bitrate (no quality loss)
    const audioBitsEstimate = hasAudio ? (128000 / 8) * duration : 0;
    const originalVideoBitrate = ((file.bytes.length - audioBitsEstimate) * 8) / duration;
    const videoBitrate = Math.max(Math.floor(originalVideoBitrate), 100000);

    const outputExt = targetFormat === "webm" ? "webm" : targetFormat === "mkv" ? "mkv" : "mp4";
    const outputName = file.name.replace(/\.[^.]+$/, "." + outputExt);

    for (const strat of strategies) {
      // Skip strategies whose codecs the browser can't encode
      if (!await isCodecEncodingSupported(strat.videoCodec)) continue;
      if (hasAudio && !await canEncodeAudio(strat.audioCodec)) continue;

      const label = `${strat.videoCodec}/${strat.hwAccel.replace("prefer-", "")}`;
      console.info(`[reencode] trying ${label} for ${ext}→${targetFormat} (${Math.round(videoBitrate / 1000)}kbps)`);
      updatePopupHeading(`Re-encoding video (${label})...`);
      resetProgressBar();

      let input: Input | null = null;
      try {
        input = new Input({ formats: ALL_FORMATS, source: new BufferSource(file.bytes) });
        const fmt = targetFormat === "webm" ? new WebMOutputFormat()
                  : targetFormat === "mkv" ? new MkvOutputFormat()
                  : new Mp4OutputFormat();
        const output = new Output({ format: fmt, target: new BufferTarget() });

        const res = await attemptConversion(input, output, {
          videoCodec: strat.videoCodec, videoBitrate, audioCodec: strat.audioCodec,
          hasAudio, hwAccel: strat.hwAccel, audioBitrate: 128000,
        });

        if (res) {
          console.info(`[reencode] success with ${label}: ${file.name} → ${outputName} (${(res.byteLength / 1048576).toFixed(1)}MB)`);
          return { name: outputName, bytes: new Uint8Array(res) };
        }
      } catch (e) {
        console.warn(`[reencode] ${label} failed:`, e);
      } finally {
        try { input?.dispose(); } catch { /* already disposed by conversion */ }
      }
    }

    console.warn("[reencode] all strategies exhausted");
    return null;
  } catch (e) {
    console.warn(`[reencode] probe failed for "${file.name}":`, e);
    return null;
  }
}
