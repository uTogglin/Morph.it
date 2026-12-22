/**
 * Fast video/audio conversion with the browser's own codecs (WebCodecs, through mediabunny).
 *
 * Tracks whose codec already fits the target container are copied untouched. Other tracks are
 * re-encoded, if the browser can do that without losing anything FFmpeg would keep.
 * In every other case `convertWithWebCodecs` returns null, and the caller uses FFmpeg.
 */
import type { FileData, FileFormat } from "./FormatHandler.ts";
import { getBaseName } from "./utils/file-utils.ts";
import {
  Input, Output, Conversion, BufferSource, BufferTarget, Quality,
  MP4, QTFF, MATROSKA, WEBM, MPEG_TS, MP3, WAVE, OGG, ADTS, FLAC,
  Mp4OutputFormat, MovOutputFormat, MkvOutputFormat, WebMOutputFormat,
  Mp3OutputFormat, OggOutputFormat, AdtsOutputFormat, FlacOutputFormat,
  canEncodeAudio, canEncodeVideo,
  type OutputFormat, type VideoCodec, type AudioCodec,
  VideoSampleSink, type InputVideoTrack, type InputAudioTrack,
  type ConversionVideoOptions, type ConversionAudioOptions,
} from "mediabunny";
import { changesVideo, type ConvertSettings } from "./convert-settings/model.ts";
import { chosenAudioOptions, chosenVideoOptions, keepsVideo } from "./convert-settings/webcodecs.ts";

// Not ALL_FORMATS: that includes HLS playlists, which would load files from the network.
const INPUT_FORMATS = [MP4, QTFF, MATROSKA, WEBM, MPEG_TS, MP3, WAVE, OGG, ADTS, FLAC];

const PCM: AudioCodec[] = ["pcm-s16", "pcm-s16be", "pcm-s24", "pcm-s24be", "pcm-s32", "pcm-s32be", "pcm-f32", "pcm-f32be"];

interface Target {
  container: () => OutputFormat;
  /** Codecs that common players accept in this container, so they are copied. */
  copyVideo: VideoCodec[];
  copyAudio: AudioCodec[];
  /** Codecs to re-encode to. Audio-only targets have none: they are copied or left to FFmpeg. */
  video?: "avc" | "vp9";
  audio?: "aac" | "opus";
}

const MP4_TARGET: Target = {
  container: () => new Mp4OutputFormat(),
  copyVideo: ["avc", "av1"], copyAudio: ["aac", "mp3"], video: "avc", audio: "aac",
};
const MOV_TARGET: Target = {
  container: () => new MovOutputFormat(),
  copyVideo: ["avc"], copyAudio: ["aac", "mp3", ...PCM], video: "avc", audio: "aac",
};

/** Targets by the `format` name of the output {@link FileFormat}. */
const TARGETS: Record<string, Target> = {
  mp4: MP4_TARGET,
  m4v: MP4_TARGET,
  mov: MOV_TARGET,
  matroska: {
    container: () => new MkvOutputFormat(),
    copyVideo: ["avc", "hevc", "vp8", "vp9", "av1"],
    copyAudio: ["aac", "mp3", "opus", "vorbis", "flac", "ac3", "eac3", ...PCM],
    video: "avc", audio: "aac",
  },
  webm: {
    container: () => new WebMOutputFormat(),
    copyVideo: ["vp8", "vp9", "av1"], copyAudio: ["opus", "vorbis"], video: "vp9", audio: "opus",
  },
  mp3: { container: () => new Mp3OutputFormat(), copyVideo: [], copyAudio: ["mp3"] },
  adts: { container: () => new AdtsOutputFormat(), copyVideo: [], copyAudio: ["aac"] },
  flac: { container: () => new FlacOutputFormat(), copyVideo: [], copyAudio: ["flac"] },
  ogg: { container: () => new OggOutputFormat(), copyVideo: [], copyAudio: ["vorbis", "opus"] },
  oga: { container: () => new OggOutputFormat(), copyVideo: [], copyAudio: ["vorbis", "opus"] },
  opus: { container: () => new OggOutputFormat(), copyVideo: [], copyAudio: ["opus"] },
};
TARGETS.mkv = TARGETS.matroska;

/** Whether it's worth loading this module's codecs for a conversion between these formats. */
export function canTryWebCodecs(from: FileFormat, to: FileFormat): boolean {
  // Neither these codecs nor FFmpeg can open it before its own handler unpacks it
  if (from.mime === "audio/x-mogg") return false;
  const target = TARGETS[to.format];
  if (!target || !/^(video|audio)\//.test(to.mime)) return false;
  return /^video\//.test(from.mime) || (!target.video && /^audio\//.test(from.mime));
}

/** Give up if nothing happens for this many seconds (some hardware encoders hang). */
const STALL_SECONDS = 30;

/** Applies to decoding as well as encoding, so asking for hardware can break small or unusual videos. */
type Acceleration = "no-preference" | "prefer-software";

/** Thrown to abandon the fast path. Expected, so it's logged without a stack trace. */
class Unsupported extends Error {}

/** Whether re-encoding in the browser would lose colors: it only outputs 8 bits per channel. */
async function isHighBitDepth(track: InputVideoTrack): Promise<boolean> {
  if (await track.hasHighDynamicRange()) return true;
  const parts = (await track.getCodecParameterString() ?? "").split(".");
  switch (await track.getCodec()) {
    case "avc": {
      const profile = parts[1]?.slice(0, 2).toLowerCase();
      if (profile !== "f4") return profile === "6e" || profile === "7a";
      // The 4:4:4 profile allows any depth, so look at a frame (e.g. I444 or I444P10)
      const sample = await new VideoSampleSink(track).getSample(await track.getFirstTimestamp());
      const format = sample?.format;
      sample?.close();
      return !format || /P1\d/.test(format);
    }
    case "hevc": return !/^[A-C]?[13]$/.test(parts[1] ?? "");
    case "vp9": return Number(parts[1] ?? 0) > 1;
    case "av1": return Number(parts[3] ?? 8) > 8;
    case "vp8": return false;
    default: return true;
  }
}

async function videoOptions(
  track: InputVideoTrack, target: Target, container: OutputFormat, hardwareAcceleration: Acceleration,
  settings?: ConvertSettings
): Promise<ConversionVideoOptions> {
  const codec = await track.getCodec();
  if (!codec || !target.video) throw new Unsupported("unknown video codec");

  const highBitDepth = await isHighBitDepth(track);
  let copyable = target.copyVideo.includes(codec);
  if (codec === "avc") {
    // Few players open the 10-bit, 4:2:2 and 4:4:4 profiles in MP4, but MKV players do
    const isCommonProfile = /^avc[13]\.(42|4d|58|64)/i.test(await track.getCodecParameterString() ?? "");
    copyable &&= isCommonProfile || container instanceof MkvOutputFormat;
  } else if (highBitDepth) {
    // Copying is the only way to keep all colors
    copyable = container.getSupportedVideoCodecs().includes(codec);
  }
  if (settings && changesVideo(settings)) copyable = keepsVideo(settings, codec, copyable, container);
  const isRotated = await track.getRotation() !== 0 || await track.getFlip();
  if (copyable && (!isRotated || container.supportsVideoTransformationMetadata)) return { alpha: "keep" };

  if (highBitDepth) throw new Unsupported("10-bit or HDR video");

  // Encode at the display size. Pixels that are all but square stay as they are.
  let width = await track.getDisplayWidth(), height = await track.getDisplayHeight();
  const { num, den } = await track.getPixelAspectRatio();
  if (num !== den && Math.abs(num / den - 1) < 0.01) {
    const isSideways = await track.getRotation() % 180 !== 0;
    width = await (isSideways ? track.getCodedHeight() : track.getCodedWidth());
    height = await (isSideways ? track.getCodedWidth() : track.getCodedHeight());
  }
  // Many encoders need even dimensions
  width += width % 2;
  height += height % 2;

  const { averageBitrate } = await track.computePacketStats();
  if (settings && changesVideo(settings)) {
    const chosen = chosenVideoOptions(settings, target.video, width, height, averageBitrate);
    if (!chosen || !await canEncodeVideo(chosen.codec, { ...chosen, hardwareAcceleration })) throw new Unsupported("chosen video settings");
    return {
      ...chosen, hardwareAcceleration, forceTranscode: true,
      alpha: chosen.codec === "vp9" && await track.canBeTransparent() ? "keep" : "discard",
    };
  }
  const bitrate = Math.max(Math.round(averageBitrate * 1.5) || 0, 200_000);
  // Constant quality, like FFmpeg's default. H.264 encoders without it aim for a bitrate instead.
  const quality = target.video === "vp9" ? new Quality(0.8) : new Quality({ quantizer: 22, bitrate });
  if (!await canEncodeVideo(target.video, { width, height, quality, hardwareAcceleration })) throw new Unsupported("video encoder missing");

  return {
    codec: target.video, quality, width, height, fit: "fill", hardwareAcceleration,
    alpha: target.video === "vp9" && await track.canBeTransparent() ? "keep" : "discard",
  };
}

async function audioOptions(track: InputAudioTrack, target: Target, settings?: ConvertSettings): Promise<ConversionAudioOptions> {
  const codec = await track.getCodec();
  if (!codec) return { discard: true }; // e.g. Apple's spatial audio next to the normal track
  const chosen = settings && await chosenAudioOptions(settings, track, codec, target.audio);
  if (chosen === null) throw new Unsupported("chosen sound settings");
  if (chosen) return chosen;
  if (target.copyAudio.includes(codec)) return {};
  if (!target.audio) throw new Unsupported(`${codec} audio needs re-encoding`);

  const numberOfChannels = await track.getNumberOfChannels();
  const quality = new Quality({ bitrate: numberOfChannels > 2 ? 384_000 : target.audio === "aac" ? 160_000 : 128_000 });
  for (const sampleRate of [await track.getSampleRate(), 48000]) {
    if (await canEncodeAudio(target.audio, { numberOfChannels, sampleRate, quality })) {
      return { codec: target.audio, quality, sampleRate };
    }
  }
  throw new Unsupported("audio encoder missing");
}

/** Whether a file's video fits the output format as it is, so that only the sound needs work */
export async function canCopyVideo(file: FileData, to: FileFormat): Promise<boolean> {
  const target = TARGETS[to.format];
  if (!target?.video) return false;
  const input = new Input({ formats: INPUT_FORMATS, source: new BufferSource(file.bytes) });
  try {
    const track = await input.canRead() ? await input.getPrimaryVideoTrack() : null;
    // FFmpeg's joining of files, which the handler uses, loses the rotation
    if (!track || await track.getRotation() !== 0 || await track.getFlip()) return false;
    return !(await videoOptions(track, target, target.container(), "no-preference")).codec;
  } catch {
    return false;
  } finally {
    input.dispose();
  }
}

/**
 * Converts one file. Returns null if FFmpeg should do it instead, or if `isCancelled` became true.
 * @param isCancelled Checked regularly while converting.
 * @param onProgress Called with a number from 0 to 1.
 * @param settings What the user chose, if anything.
 */
export async function convertWithWebCodecs(
  file: FileData,
  to: FileFormat,
  isCancelled: () => boolean,
  onProgress?: (progress: number) => void,
  hardwareAcceleration: Acceleration = "no-preference",
  settings?: ConvertSettings
): Promise<FileData | null> {
  const target = TARGETS[to.format];
  // Sound files are only copied here, so FFmpeg applies settings to them
  if (!target || (settings && !target.video)) return null;

  const input = new Input({ formats: INPUT_FORMATS, source: new BufferSource(file.bytes) });
  let conversion: Conversion | undefined;
  let retryInSoftware = false;
  let idleSeconds = 0;
  let watchdog: ReturnType<typeof setInterval> | undefined;

  const convert = async (): Promise<Uint8Array> => {
    if (!await input.canRead()) throw new Unsupported("unknown container");
    const container = target.container();
    const mainVideo = await input.getPrimaryVideoTrack();
    const audioTracks = await input.getAudioTracks();
    const mainAudio = await input.getPrimaryAudioTrack();
    if (target.video ? !mainVideo : !mainAudio) throw new Unsupported("nothing to convert");

    let isPrivate = false;
    try { isPrivate = localStorage.getItem("convert-privacy") === "true"; } catch {}

    const output = new Output({ format: container, target: new BufferTarget() });
    conversion = await Conversion.init({
      input,
      output,
      // Audio files hold one track, the one FFmpeg would pick too
      tracks: target.video ? "all" : "primary",
      video: track => !target.video || track.id !== mainVideo?.id
        ? { discard: true }
        : videoOptions(track, target, container, hardwareAcceleration, settings),
      audio: track => audioOptions(track, target, settings),
      // Audio often starts a few milliseconds early (encoder delay), which some containers can't store
      copy: { mode: target.video ? "preferred" : "forced", shiftTolerance: 0.1 },
      ...(isPrivate ? { tags: {} } : {}),
      showWarnings: false,
    });

    // Never drop a track that FFmpeg would keep. An invalid conversion or one without its
    // video would otherwise still "succeed".
    const lost = conversion.discardedTracks.find(t => t.reason !== "discarded_by_user");
    if (lost) throw new Unsupported(`${lost.track.type} track: ${lost.reason}`);
    if (!conversion.isValid || (audioTracks.length > 0 && !conversion.utilizedTracks.some(t => t.isAudioTrack()))) {
      throw new Unsupported("audio codec unknown");
    }
    if (isPrivate) for (const track of output.tracks) delete track.metadata.name;

    conversion.onProgress = progress => {
      idleSeconds = 0;
      onProgress?.(progress);
    };
    if (isCancelled()) throw new Unsupported("cancelled");
    await conversion.execute();
    const buffer = (output.target as BufferTarget).buffer;
    if (!buffer?.byteLength) throw new Unsupported("empty output");
    return new Uint8Array(buffer);
  };

  try {
    const bytes = await Promise.race([
      convert(),
      new Promise<never>((_, reject) => {
        // Counts ticks instead of reading the clock, so that a sleeping computer isn't a stall
        watchdog = setInterval(() => {
          idleSeconds += 0.25;
          if (isCancelled()) reject(new Unsupported("cancelled"));
          else if (idleSeconds >= STALL_SECONDS) reject(new Unsupported("stalled"));
        }, 250);
      }),
    ]);
    console.info(`[webcodecs] ${file.name} → ${to.format}`);
    return { name: getBaseName(file.name) + "." + to.extension, bytes };
  } catch (e) {
    console.info(`[webcodecs] "${file.name}" → ${to.format} not possible:`, e instanceof Unsupported ? e.message : e);
    // Hardware decoders reject some files that the browser's software decoder can read
    retryInSoftware = !(e instanceof Unsupported) && !!target.video && hardwareAcceleration === "no-preference";
  } finally {
    clearInterval(watchdog);
    if (conversion?.state === "idle" || conversion?.state === "executing") void conversion.cancel().catch(() => {});
    input.dispose();
  }
  return retryInSoftware ? convertWithWebCodecs(file, to, isCancelled, onProgress, "prefer-software", settings) : null;
}
