import type { FileData } from "./FormatHandler.ts";
import { canEncodeSound } from "./aac-low.ts";
import type { CompressionWatch } from "./compress.ts";
import { hasIndex, transportHasSound } from "./container-probe.ts";
import { fitToBitrate, shrinkFit, CannotFit, canFit, audioFor, MIN_BITS_PER_PIXEL, TIGHT_AUDIO_BPS } from "./fit-size.ts";
import {
  Input, Output, Conversion, BufferSource, BlobSource, BufferTarget,
  Mp4OutputFormat, WebMOutputFormat, MkvOutputFormat,
  MP4, QTFF, MATROSKA, WEBM, MPEG_TS, canEncodeAudio,
} from "mediabunny";

// Not ALL_FORMATS: that includes HLS playlists, which would load files from the network
const LOCAL_FORMATS = [MP4, QTFF, MATROSKA, WEBM, MPEG_TS];

/** Packets that tell a video's frame rate (some 20 seconds) */
const SAMPLE_PACKETS = 600;

/** No progress from WebCodecs for this long means the encoder hangs */
const ENCODE_STALL_MS = 45_000;

/**
 * Seconds of media: the end time less where it starts (a TS cut from a broadcast may start at an hour).
 * For playback only the tracks that are kept count: another soundtrack may run on for longer.
 */
async function lengthOf(input: Input, playback = false): Promise<number> {
  const tracks = playback
    ? [await input.getPrimaryVideoTrack(), await input.getPrimaryAudioTrack()].filter(t => t !== null)
    : undefined;
  const end = await input.computeDuration(tracks);
  const start = await input.getFirstTimestamp(tracks).catch(() => 0);
  return end - Math.max(start, 0);
}

/** Takes the abort listener of an input off again */
const unbind = new WeakMap<Input, () => void>();

function dispose(input: Input | null | undefined) {
  if (!input) return;
  unbind.get(input)?.();
  try { input.dispose(); } catch { /* already gone */ }
}

/** Opens the video. Cancelling closes it, so a scan of a big file stops reading at once. */
function openInput(file: FileData, watch: CompressionWatch): Input {
  const { signal } = watch;
  signal?.throwIfAborted();
  const input = new Input({ formats: LOCAL_FORMATS, source: sourceOf(file, watch) });
  if (signal) {
    const close = () => dispose(input);
    signal.addEventListener("abort", close, { once: true });
    unbind.set(input, () => signal.removeEventListener("abort", close));
  }
  return input;
}

/** The video itself: read piece by piece from the asker's Blob when there is one, so it's never whole in memory */
const sourceOf = (file: FileData, watch: CompressionWatch) => watch.source ? new BlobSource(watch.source) : new BufferSource(file.bytes);

/** The file for a look into its container */

/** Containers read here, by the names they go by (Mediabunny itself goes by the content) */
const SUPPORTED_EXTS = new Set(["mp4", "m4v", "mov", "qt", "3gp", "3g2", "f4v", "webm", "mkv", "ts", "mts", "m2ts"]);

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
  /** Copy the video as it is and encode only the sound */
  copyVideo?: boolean;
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

  // Asked for MP4 whatever came in (an MKV or TS that has to play inline)
  const forceMp4 = watch.container === "mp4" && !webmMode;
  const isWebM = ext === "webm" && !forceMp4;
  const isMkv = ext === "mkv" && !forceMp4;
  // WebM mode: treat non-WebM files as if targeting WebM output
  const useWebmMode = webmMode && !isWebM;
  const effectiveWebM = isWebM || useWebmMode;

  function makeOutput(forWebM = effectiveWebM, forMkv = useWebmMode ? false : isMkv) {
    const fmt = forWebM ? new WebMOutputFormat() : forMkv ? new MkvOutputFormat() : new Mp4OutputFormat();
    return new Output({ format: fmt, target: new BufferTarget() });
  }

  function makeInput() {
    return openInput(file, watch);
  }
  const size = watch.source?.size ?? file.bytes.length;

  // Output filename: the extension of the container that is actually written (MOV and TS inputs become MP4)
  const outputName = useWebmMode ? file.name.replace(/\.[^.]+$/, ".webm")
    : !isWebM && !isMkv && ext !== "mp4" && ext !== "m4v" ? file.name.replace(/\.[^.]+$/, ".mp4")
    : file.name;

  let probe: Input | null = null;
  try {
    probe = makeInput();
    const duration = await lengthOf(probe, watch.playback);
    if (!duration || duration <= 0) return null;

    const audioTrack = await probe.getPrimaryAudioTrack();
    const hasAudio = audioTrack !== null;
    if (!hasAudio && /^(ts|mts|m2ts)$/.test(ext) && await transportHasSound(watch.source ?? file.bytes)) return null;

    const videoTrack = await probe.getPrimaryVideoTrack();
    const displayWidth = videoTrack?.displayWidth ?? 0, displayHeight = videoTrack?.displayHeight ?? 0;
    // 8-bit H.264 (Baseline, Main, Extended, High) plays everywhere and can be copied as it is
    const codecString = videoTrack?.codec === "avc" ? await videoTrack.getCodecParameterString().catch(() => null) : null;
    const copyableAvc = !!codecString && [0x42, 0x4D, 0x58, 0x64].includes(parseInt(codecString.slice(5, 7), 16));
    // Sound may end long before the picture does: the part of the length it is there for
    const audioPart = audioTrack ? Math.min(Math.max((await audioTrack.computeDuration() - Math.max(await audioTrack.getFirstTimestamp(), 0)) / duration, 0), 1) : 0;
    // MP4 and MOV list their packets in an index, so all of them can be looked at. Elsewhere that means reading
    // the whole file: the first ones tell the frame rate, and the rest only when it's worth it. Read when needed.
    const indexed = await hasIndex(watch.source ?? file.bytes, file.name);
    const scan = async (packets?: number) => {
      // The probe is still open for the first look
      const own = probe ? null : makeInput();
      try {
        const stats = await (own ? await own.getPrimaryVideoTrack() : videoTrack)?.computePacketStats(packets);
        const fps = stats?.averagePacketRate ?? 0, bitrate = stats?.averageBitrate ?? 0, count = stats?.packetCount ?? 0;
        return { fps, bitrate, bytes: fps > 0 ? bitrate / 8 * count / fps : 0, all: packets === undefined || count < packets };
      } catch {
        watch.signal?.throwIfAborted();
        return { fps: 0, bitrate: 0, bytes: 0, all: true };
      } finally {
        dispose(own);
      }
    };
    let sampled: ReturnType<typeof scan> | null = null;
    const sample = () => sampled ??= scan(indexed ? undefined : SAMPLE_PACKETS);
    const originalFps = async () => (await sample()).fps;
    /** Before an encode, which opens the file itself */
    const closeProbe = () => { dispose(probe); probe = null; };

    // Impossible even at the lowest bitrate: no encode, and no FFmpeg or VP9 after it either
    // (a result up to the caller's hard limit is kept, though the bitrate aims for the target)
    const limit = Math.max(targetBytes, watch.maxBytes ?? 0);
    if (targetBytes > 0 && !canFit(limit, duration, hasAudio, TIGHT_AUDIO_BPS * audioPart)) throw new CannotFit("too long to fit under the size limit");

    // Video codec selection
    const videoCodec = effectiveWebM ? "vp9" : codec === "h265" ? "hevc" : "avc";
    const audioCodec = effectiveWebM ? "opus" : "aac";

    // Skip WebCodecs entirely if the browser can't encode the needed codecs (before any packet scan)
    if (hasAudio && !await canEncodeSound(audioCodec as "aac" | "opus", {})) return null;
    // (the video encoder is checked after the copy below, which needs none)

    // Speed preset → hardware acceleration preference
    let hwAccel: "prefer-hardware" | "prefer-software" = encoderSpeed === "quality"
      ? "prefer-software"
      : "prefer-hardware";

    // ── Bitrate calculation ──
    let videoBitrate: number;
    const sizing: Pick<ConversionOptions, "width" | "height" | "frameRate"> = {};
    /** Every pixel gets enough bits: the picture was made smaller for it, or was sharp enough as it is */
    let fitted = false;
    let generousBitrate = 0; // target bitrate without efficiency penalty (for VP9 first-pass)
    if (targetBytes > 0) {
      const safeTarget = targetBytes * 0.97;
      const totalBitrate = (safeTarget * 8) / duration;
      let audioBits = audioFor(totalBitrate, hasAudio);
      // Without any AAC below 96 kb/s: plan with what will really be used
      if (audioBits && audioBits < 96000 && !await canEncodeSound(audioCodec as "aac" | "opus", { bitrate: audioBits })) {
        audioBits = 96000;
        // Too much here, but FFmpeg's AAC goes lower
        if (!canFit(limit, duration, true, audioBits * audioPart)) return null;
      }
      // The sound gets exactly what the plan set aside for it
      if (audioBits) audioBitrate = audioBits;
      // Long videos at small limits leave little or nothing after the sound: never plan with less than the floor
      const targetVideoBitrate = Math.max(totalBitrate - audioBits * audioPart, 50000);
      generousBitrate = Math.max(Math.floor(targetVideoBitrate * 0.95), 50000);

      // Estimate original video bitrate to gauge compression difficulty
      const audioBytesEstimate = hasAudio ? (audioBits / 8) * duration : 0;
      const originalVideoBitrate = Math.max(((size - audioBytesEstimate) * 8) / duration, 50000);
      const compressionRatio = targetVideoBitrate / originalVideoBitrate;

      if (watch.fit && videoTrack) {
        Object.assign(sizing, fitToBitrate(displayWidth, displayHeight, await originalFps(), targetVideoBitrate));
        if (sizing.height) console.log(`[compress] ${displayWidth}x${displayHeight} → ${sizing.width}x${sizing.height}${sizing.frameRate ? ` at ${sizing.frameRate} fps` : ""} to stay sharp`);
        const pixels = displayWidth * displayHeight * (await originalFps() || 30);
        fitted = sizing.height != null || sizing.frameRate != null || (pixels > 0 && targetVideoBitrate / pixels >= MIN_BITS_PER_PIXEL);
      }

      // Adaptive efficiency curve based on compression difficulty. A fitted picture already gets enough
      // bits per pixel, so it can use most of the budget instead of a guess made for the full size.
      const efficiency = fitted ? 0.85 : Math.min(0.40 + compressionRatio * 0.75, 0.92);

      // Skip hardware for very aggressive compression, unless the picture was fitted to the bitrate:
      // then the hardware encoder isn't starved, and it is many times faster
      if (compressionRatio < 0.4 && hwAccel === "prefer-hardware" && !fitted) {
        hwAccel = "prefer-software";
      }

      videoBitrate = Math.max(Math.floor(targetVideoBitrate * efficiency / Math.max(watch.overshot ?? 1, 1)), 50000);
    } else if (crf !== undefined) {
      const inputBitrate = (size * 8) / duration;
      const crfScale = Math.pow(2, (23 - crf) / 6);
      videoBitrate = Math.max(Math.floor(inputBitrate * crfScale * 0.5), 50000);
    } else {
      return null;
    }

    // When the H.264 in it already fits with the sound made smaller, only the sound is encoded and every
    // frame stays exactly as it was (an MKV made MP4, or a camera MOV with uncompressed sound)
    if (!effectiveWebM && targetBytes > 0 && videoCodec === "avc" && copyableAvc) {
      const sound = hasAudio ? audioBitrate : 0;
      const fits = (bitrate: number, slack = 1) => bitrate > 0 && (bitrate + sound * audioPart) * duration / 8 <= targetBytes * 0.97 * slack;
      // Without an index, the exact figure takes a read of the whole file, so that is only done when a copy looks
      // likely: the file less all its sound is what the picture weighs, and the first packets alone must fit
      const likely = async () => {
        if (!probe || (await probe.getVideoTracks()).length > 1) return true;
        let sounds = 0;
        for (const track of await probe.getAudioTracks()) {
          const lasts = await track.computeDuration() - Math.max(await track.getFirstTimestamp(), 0);
          sounds += (await track.computePacketStats(500)).averageBitrate * Math.max(lasts, 0) / duration;
        }
        return fits(size * 8 / duration - sounds, 1.1);
      };
      const first = indexed || await likely() ? await sample() : null;
      const bitrate = !first ? 0 : first.all ? first.bitrate : first.bytes <= targetBytes ? (await scan()).bitrate : 0;
      if (fits(bitrate)) {
        closeProbe();
        const copied = await attemptConversion(makeInput(), makeOutput(), {
          videoCodec, videoBitrate: bitrate, audioCodec, hasAudio, hwAccel, audioBitrate: sound || undefined, copyVideo: true,
        }, watch).catch(e => { watch.signal?.throwIfAborted(); console.warn("[compress] copying the video failed:", e); return null; });
        if (copied && copied.byteLength <= limit) return { name: outputName, bytes: new Uint8Array(copied) };
      }
    }

    if (!await isCodecEncodingSupported(videoCodec as "vp9" | "avc" | "hevc")) return null;

    // ── First attempt ──
    closeProbe();
    const firstAttempt = () => attemptConversion(makeInput(), makeOutput(), {
      videoCodec, videoBitrate, audioCodec, hasAudio, hwAccel, ...sizing, audioBitrate,
    }, watch);
    // Hardware encoders refuse some sizes (e.g. very small videos), with an error or by leaving the picture out
    const inSoftware = () => { hwAccel = "prefer-software"; return firstAttempt(); };
    let result: ArrayBuffer | null = await firstAttempt().catch(e => {
      watch.signal?.throwIfAborted();
      if (hwAccel !== "prefer-hardware") throw e;
      return inSoftware();
    });
    if (!result && hwAccel === "prefer-hardware") result = await inSoftware();

    if (!result) return null;

    // Success: under target
    if (targetBytes > 0 && result.byteLength <= limit) {
      return { name: outputName, bytes: new Uint8Array(result) };
    }

    // No target mode and result is smaller than original
    if (targetBytes <= 0) {
      return { name: outputName, bytes: new Uint8Array(result) };
    }

    // ── Overshot target — enter escalating strategy loop ──
    // 1. Calibrated bitrate, same encoder (HW retry if first was HW)
    // 2. Software encoder + lower audio (64kbps), or for a fitted picture the same encoder again
    // 3. Re-compress closest result
    // Then: ffmpeg fallback (in compress.ts), then VP9 last resort (changes format)

    let lastBitrate = videoBitrate;
    let lastSize = result.byteLength;
    let bestSize = result.byteLength;
    // Only the size of a miss is needed from here on: let its bytes go
    result = null;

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
    const track = (res: ArrayBuffer | null, usedBitrate: number) => {
      if (!res) return;
      if (res.byteLength <= limit) return;
      bestSize = Math.min(bestSize, res.byteLength);
      lastBitrate = usedBitrate;
      lastSize = res.byteLength;
    };

    // Helper: the bitrate for the next try. A fitted picture that is already as coarse as the encoder makes it
    // doesn't get smaller from asking for less, so it gets fewer frames or pixels and the bitrate the target allows.
    const next = async (sound: number) => {
      if (fitted) {
        const got = lastSize * 8 / duration - (hasAudio ? audioBitrate * audioPart : 0);
        const room = targetBytes * 0.95 * 8 / duration - (hasAudio ? sound * audioPart : 0);
        const smaller = shrinkFit(displayWidth, displayHeight, await originalFps(), sizing, got, room);
        if (smaller) {
          Object.assign(sizing, smaller);
          return { bitrate: Math.max(Math.floor(room * 0.85), 50000), smaller: true };
        }
      }
      return { bitrate: calibrate(lastBitrate, lastSize), smaller: false };
    };

    // Strategy 1: Calibrated bitrate, same encoder (skipped when it would repeat the first try exactly,
    // or when the first try was in software already: strategy 2 is that and more)
    let tries = 1;
    const plan = hwAccel === "prefer-hardware" ? await next(audioBitrate) : null;
    if (plan && (plan.smaller || plan.bitrate < lastBitrate)) {
      watch.onStep?.("again");
      const br = plan.bitrate;
      const res = await attemptConversion(makeInput(), makeOutput(), {
        videoCodec, videoBitrate: br, audioCodec, hasAudio, hwAccel, ...sizing, audioBitrate,
      }, watch).catch(e => { watch.signal?.throwIfAborted(); console.warn("[compress] hardware retry failed:", e); return null; });
      tries++;
      if (res && res.byteLength <= limit) return { name: outputName, bytes: new Uint8Array(res) };
      track(res, br);
    }

    // Strategy 2: Software encoder + lower audio (64kbps) + subtle fps drop
    // (96 where the browser has no AAC that low)
    const tightAudio = !hasAudio || await canEncodeSound(audioCodec as "aac" | "opus", { bitrate: TIGHT_AUDIO_BPS }) ? TIGHT_AUDIO_BPS : 96000;
    const fps = await originalFps();
    // (not below film speed: a low average is mostly a screen recording that stands still now and then, and a
    // fixed low rate would make its moving parts stutter)
    const reducedFps = fps > 23 ? Math.round(fps) - 2 : 0; // e.g. 60→58, 30→28
    // The software encoder overshoots far more at low bitrates: a fitted picture stays with the encoder it has
    const lastAccel: ConversionOptions["hwAccel"] = fitted ? hwAccel : "prefer-software";
    const { bitrate: s2Bitrate, smaller: s2Smaller } = await next(tightAudio);
    const s2Rate = reducedFps > 0 ? Math.min(reducedFps, sizing.frameRate ?? Infinity) : sizing.frameRate;
    // Skipped when it would be the same encode as the last one (software already, floor bitrate, same sound and rate)
    const sameAsLast = hwAccel === lastAccel && !s2Smaller && s2Bitrate >= lastBitrate
      && (!hasAudio || audioBitrate <= tightAudio) && s2Rate === sizing.frameRate;
    if (!sameAsLast) {
      watch.onStep?.("again");
      const br = s2Bitrate;
      const res = await attemptConversion(makeInput(), makeOutput(), {
        videoCodec, videoBitrate: br, audioCodec, hasAudio,
        hwAccel: lastAccel, audioBitrate: tightAudio,
        ...sizing,
        ...(reducedFps > 0 ? { frameRate: Math.min(reducedFps, sizing.frameRate ?? Infinity) } : {}),
      }, watch);
      tries++;
      if (res && res.byteLength <= limit) return { name: outputName, bytes: new Uint8Array(res) };
      track(res, br);
    }

    // ── Strategy 3: once more from the source, with a bitrate from the whole target. At most three
    // encodes here in all: after that FFmpeg's steadier rate control has a better chance than a fourth ──
    const reCap = calibrate(lastBitrate, lastSize);
    if (tries < 3 && bestSize < targetBytes * 1.5 && reCap < lastBitrate) {
      watch.onStep?.("again");
      const reAudioBits = hasAudio ? tightAudio : 0;
      const reTotalBitrate = (targetBytes * 0.95 * 8) / duration;
      const reOvershoot = bestSize / targetBytes;
      const reSafety = reOvershoot > 1.5 ? 0.78 : reOvershoot > 1.2 ? 0.85 : 0.93;
      const reBitrate = Math.min(Math.max(Math.floor((reTotalBitrate - reAudioBits * audioPart) * reSafety), 50000), calibrate(lastBitrate, lastSize));
      const res = await attemptConversion(makeInput(), makeOutput(), {
        videoCodec, videoBitrate: reBitrate, audioCodec, hasAudio,
        hwAccel: lastAccel, audioBitrate: tightAudio,
        ...sizing,
        ...(reducedFps > 0 ? { frameRate: Math.min(reducedFps, sizing.frameRate ?? Infinity) } : {}),
      }, watch);
      if (res && res.byteLength <= limit) return { name: outputName, bytes: new Uint8Array(res) };
    }

    return null; // All strategies exhausted, fall back to ffmpeg
  } catch (e) {
    watch.signal?.throwIfAborted();
    if (e instanceof CannotFit) throw e;
    console.warn(`WebCodecs compression failed for "${file.name}":`, e);
    return null;
  } finally {
    dispose(probe);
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

/** One encode. The input is always disposed when it ends, however it ends. */
async function attemptConversion(
  input: Input,
  output: Output,
  opts: ConversionOptions,
  watch?: CompressionWatch
): Promise<ArrayBuffer | null> {
  try {
    return await runConversion(input, output, opts, watch);
  } finally {
    dispose(input);
  }
}

async function runConversion(
  input: Input,
  output: Output,
  opts: ConversionOptions,
  watch?: CompressionWatch
): Promise<ArrayBuffer | null> {
  watch?.signal?.throwIfAborted();
  watch?.onProgress?.(0);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const videoConfig: any = opts.copyVideo ? { codec: opts.videoCodec as "avc" } : {
    codec: opts.videoCodec as "avc" | "hevc" | "vp9",
    bitrate: opts.videoBitrate,
    hardwareAcceleration: await decodableHwAccel(input, opts.hwAccel),
    forceTranscode: true,
  };
  if (opts.frameRate && !opts.copyVideo) videoConfig.frameRate = opts.frameRate;
  // H.264 and H.265 can't encode odd dimensions, so round down by a pixel
  const srcTrack = await input.getPrimaryVideoTrack();
  if (opts.copyVideo) {
    // Nothing that would make mediabunny decode the picture
  } else if (opts.width && opts.height) {
    videoConfig.width = opts.width;
    videoConfig.height = opts.height;
    videoConfig.fit = "fill";
  } else if (opts.videoCodec !== "vp9" && srcTrack && (srcTrack.displayWidth % 2 || srcTrack.displayHeight % 2)) {
    videoConfig.width = Math.max(2, srcTrack.displayWidth & ~1);
    videoConfig.height = Math.max(2, srcTrack.displayHeight & ~1);
    videoConfig.fit = "fill";
  }
  // Only when there is no AAC encoder that goes this low
  let audioBitrate = opts.audioBitrate ?? 96000;
  if (opts.hasAudio && audioBitrate < 96000 &&
      !await canEncodeSound(opts.audioCodec as "aac" | "opus", { bitrate: audioBitrate })) {
    audioBitrate = 96000;
  }
  let privacy = false;
  try { privacy = localStorage.getItem("convert-privacy") === "true"; } catch { /* ignore */ }

  const conversion = await Conversion.init({
    input,
    output,
    // For playback (the embed): the main picture and sound only, which the bitrate plan counts. The Compress
    // page keeps every track, as before.
    tracks: watch?.playback ? "primary" : "all",
    video: videoConfig,
    ...(privacy ? { tags: {} } : {}),
    audio: opts.hasAudio
      ? { codec: opts.audioCodec as "aac" | "opus", bitrate: audioBitrate }
      : { discard: true },
  });

  // If audio was expected but got discarded, bail out so ffmpeg can handle it
  // (judged by what is used: other tracks are left out on purpose)
  if (opts.hasAudio && !conversion.utilizedTracks.some(t => t.isAudioTrack())) {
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
  // A hardware encoder can hang without an error: no progress for this long ends the try, so the next one runs
  let last = performance.now(), watchdog: ReturnType<typeof setInterval> | undefined;
  const onProgress = conversion.onProgress;
  conversion.onProgress = (progress: number, processedTime: number) => { last = performance.now(); onProgress?.(progress, processedTime); };
  let onAbort: (() => void) | undefined;
  try {
    const run = conversion.execute();
    run.catch(() => {});
    await Promise.race([run, new Promise<never>((_, reject) => {
      watchdog = setInterval(() => {
        if (performance.now() - last < ENCODE_STALL_MS) return;
        clearInterval(watchdog);
        void conversion.cancel().catch(() => {});
        reject(new Error("encoder stalled"));
      }, 1000);
      // Cancelled: stop waiting at once, even if the encoder takes its time to close
      onAbort = () => reject(watch?.signal?.reason ?? new DOMException("Cancelled", "AbortError"));
      watch?.signal?.addEventListener("abort", onAbort, { once: true });
    })]);
  } finally {
    clearInterval(watchdog);
    watch?.signal?.removeEventListener("abort", cancel);
    if (onAbort) watch?.signal?.removeEventListener("abort", onAbort);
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
  const limit = Math.max(targetBytes, watch.maxBytes ?? 0);

  let input: Input | null = null;
  try {
    input = openInput(file, watch);
    const duration = await lengthOf(input, watch.playback);
    if (!duration || duration <= 0) return null;

    const hasAudio = (await input.getPrimaryAudioTrack()) !== null;
    if (!hasAudio && /^(ts|mts|m2ts)$/.test(ext) && await transportHasSound(watch.source ?? file.bytes)) return null;
    const videoTrack = await input.getPrimaryVideoTrack();
    // The same fit as the earlier tries, so the last resort isn't full size in software
    const sizing = watch.fit && videoTrack
      ? fitToBitrate(videoTrack.displayWidth, videoTrack.displayHeight, (await videoTrack.computePacketStats(SAMPLE_PACKETS))?.averagePacketRate ?? 0,
          Math.max((targetBytes * 0.95 * 8) / duration - (hasAudio ? 64000 : 0), 50000))
      : {};
    dispose(input);
    input = null;
    if (hasAudio && !await canEncodeAudio("opus")) return null;
    const audioBits = hasAudio ? 64000 : 0;
    const totalBitrate = (targetBytes * 0.95 * 8) / duration;
    let bitrate = Math.max(Math.floor((totalBitrate - audioBits) * 0.90), 50000);

    const vp9Name = file.name.replace(/\.[^.]+$/, ".webm");

    // Up to 2 calibrated attempts
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await attemptConversion(
        openInput(file, watch),
        new Output({ format: new WebMOutputFormat(), target: new BufferTarget() }),
        {
          videoCodec: "vp9", videoBitrate: bitrate, audioCodec: "opus", hasAudio,
          hwAccel: "prefer-software", audioBitrate: 64000, ...sizing,
        },
        watch,
      );

      if (!res) return null;
      if (res.byteLength <= limit) return { name: vp9Name, bytes: new Uint8Array(res) };

      // Calibrate for next attempt — scale safety with overshoot
      const vp9Overshoot = res.byteLength / targetBytes;
      const vp9Safety = vp9Overshoot > 1.5 ? 0.78 : vp9Overshoot > 1.2 ? 0.85 : 0.93;
      const next = Math.max(Math.floor(bitrate * (targetBytes / res.byteLength) * vp9Safety), 50000);
      if (next >= bitrate) break; // at the floor: the same encode again would give the same result
      bitrate = next;
    }

    return null;
  } catch {
    watch.signal?.throwIfAborted();
    return null;
  } finally {
    dispose(input);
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
    // Probe file once, then dispose to free VideoSamples (however the probe ends)
    const probeInput = new Input({ formats: LOCAL_FORMATS, source: new BufferSource(file.bytes) });
    let duration = 0, hasAudio = false;
    try {
      duration = await lengthOf(probeInput);
      hasAudio = (await probeInput.getPrimaryAudioTrack()) !== null;
    } finally {
      dispose(probeInput);
    }
    if (!duration || duration <= 0) return null;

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
        input = new Input({ formats: LOCAL_FORMATS, source: new BufferSource(file.bytes) });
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
