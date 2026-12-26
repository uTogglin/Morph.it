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
  Mp3OutputFormat, OggOutputFormat, AdtsOutputFormat, FlacOutputFormat, MpegTsOutputFormat, WavOutputFormat,
  canEncodeAudio, canEncodeVideo,
  type OutputFormat, type VideoCodec, type AudioCodec,
  VideoSampleSink, type InputVideoTrack, type InputAudioTrack,
  type ConversionVideoOptions, type ConversionAudioOptions,
} from "mediabunny";
import { changesVideo, type ConvertSettings } from "./convert-settings/model.ts";
import { chosenAudioOptions, chosenVideoOptions, keepsVideo } from "./convert-settings/webcodecs.ts";
import { inTurn } from "./media-queue.ts";

// Not ALL_FORMATS: that includes HLS playlists, which would load files from the network.
const INPUT_FORMATS = [MP4, QTFF, MATROSKA, WEBM, MPEG_TS, MP3, WAVE, OGG, ADTS, FLAC];

const PCM: AudioCodec[] = ["pcm-s16", "pcm-s16be", "pcm-s24", "pcm-s24be", "pcm-s32", "pcm-s32be", "pcm-f32", "pcm-f32be"];

interface Target {
  container: () => OutputFormat;
  /** Codecs that common players accept in this container, so they are copied. */
  copyVideo: VideoCodec[];
  copyAudio: AudioCodec[];
  /** Codecs to re-encode to. Audio-only targets have no video codec. Without one for audio, it's copied or left to FFmpeg. */
  video?: "avc" | "vp9";
  audio?: "aac" | "opus" | "pcm-s16";
  /** Only copy the video, because FFmpeg writes another codec here when it encodes */
  copiesVideoOnly?: boolean;
  /** Only for inputs in {@link READABLE}, because other tools read the rest better than FFmpeg */
  onlyReadable?: boolean;
  /** Must play inline: no copying a codec outside copyVideo, and high bit depth is encoded down rather than refused */
  playback?: boolean;
}

/** MIME types of the inputs that {@link INPUT_FORMATS} covers */
const READABLE = new Set([
  "video/mp4", "video/x-m4v", "video/quicktime", "video/3gpp", "video/3gpp2", "video/x-matroska", "video/webm", "video/mp2t",
  "audio/mp4", "audio/mpeg", "audio/wav", "audio/ogg", "audio/flac", "audio/aac",
]);

const MP4_TARGET: Target = {
  container: () => new Mp4OutputFormat(),
  copyVideo: ["avc", "av1"], copyAudio: ["aac", "mp3"], video: "avc", audio: "aac",
};
const MOV_TARGET: Target = {
  container: () => new MovOutputFormat(),
  copyVideo: ["avc"], copyAudio: ["aac", "mp3", ...PCM], video: "avc", audio: "aac",
};

/**
 * MP4 that chat apps play inline: only H.264 or AV1 is copied. Anything else, 10-bit HEVC (iPhone HDR)
 * included, is encoded to 8-bit H.264, because copying would keep the codec that couldn't be played.
 */
const PLAYBACK_MP4_TARGET: Target = { ...MP4_TARGET, playback: true };

/** Targets by the `format` name of the output {@link FileFormat}, as FFmpeg's handler lists it. */
const TARGETS: Record<string, Target> = {
  mp4: MP4_TARGET,
  "mp4-playback": PLAYBACK_MP4_TARGET,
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
  aac: { container: () => new AdtsOutputFormat(), copyVideo: [], copyAudio: ["aac"], audio: "aac", onlyReadable: true },
  flac: { container: () => new FlacOutputFormat(), copyVideo: [], copyAudio: ["flac"] },
  ogg: { container: () => new OggOutputFormat(), copyVideo: [], copyAudio: ["vorbis", "opus"] },
  oga: { container: () => new OggOutputFormat(), copyVideo: [], copyAudio: ["vorbis", "opus"] },
  opus: { container: () => new OggOutputFormat(), copyVideo: [], copyAudio: ["opus"], audio: "opus" },
  wav: { container: () => new WavOutputFormat(), copyVideo: [], copyAudio: ["pcm-s16"], audio: "pcm-s16", onlyReadable: true },
  // QuickTime with only sound
  qta: { container: () => new MovOutputFormat(), copyVideo: [], copyAudio: ["aac", ...PCM], audio: "aac", onlyReadable: true },
  ipod: { ...MP4_TARGET, copyVideo: ["avc"], copyAudio: ["aac"], onlyReadable: true },
  mpegts: {
    // Decoding starts a little before the first picture, and times below zero confuse players
    container: () => new MpegTsOutputFormat({ timestampOffset: 1 }),
    copyVideo: ["avc"], copyAudio: ["aac", "mp3", "ac3"], video: "avc", audio: "aac", copiesVideoOnly: true, onlyReadable: true,
  },
};
TARGETS.mkv = TARGETS.matroska;

/** Whether it's worth loading this module's codecs for a conversion between these formats. */
export function canTryWebCodecs(from: FileFormat, to: FileFormat): boolean {
  // Neither these codecs nor FFmpeg can open it before its own handler unpacks it
  if (from.mime === "audio/x-mogg") return false;
  const target = TARGETS[to.format];
  if (!target || !/^(video|audio)\//.test(to.mime)) return false;
  if (target.onlyReadable && !READABLE.has(from.mime)) return false;
  return /^video\//.test(from.mime) || (!target.video && /^audio\//.test(from.mime));
}

/** Give up if nothing happens for this many seconds (some hardware encoders hang). */
const STALL_SECONDS = 30;

/** Applies to decoding as well as encoding, so asking for hardware can break small or unusual videos. */
type Acceleration = "no-preference" | "prefer-software";

/** Thrown to abandon the fast path. Expected, so it's logged without a stack trace. */
class Unsupported extends Error {
  /** @param mayBeBusy Whether it could work when no other conversion is using the codecs. */
  constructor(message: string, readonly mayBeBusy = false) { super(message); }
}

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
  settings?: ConvertSettings, budgetBytes?: number
): Promise<ConversionVideoOptions> {
  const codec = await track.getCodec();
  if (!codec || !target.video) throw new Unsupported("unknown video codec");

  const highBitDepth = await isHighBitDepth(track);
  let copyable = target.copyVideo.includes(codec);
  if (codec === "avc") {
    // Few players open the 10-bit, 4:2:2 and 4:4:4 profiles in MP4, but MKV players do
    const isCommonProfile = /^avc[13]\.(42|4d|58|64)/i.test(await track.getCodecParameterString() ?? "");
    copyable &&= isCommonProfile || container instanceof MkvOutputFormat;
  } else if (highBitDepth && !target.copiesVideoOnly && !target.playback) {
    // Copying is the only way to keep all colors
    copyable = container.getSupportedVideoCodecs().includes(codec);
  }
  if (settings && changesVideo(settings)) copyable = keepsVideo(settings, codec, copyable, container);
  const isRotated = await track.getRotation() !== 0 || await track.getFlip();
  if (copyable && (!isRotated || container.supportsVideoTransformationMetadata)) return { alpha: "keep" };

  if (highBitDepth && !target.playback) throw new Unsupported("10-bit or HDR video");
  if (target.copiesVideoOnly) throw new Unsupported(`${codec} video needs re-encoding`);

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

  const hasChoices = settings && changesVideo(settings);
  // This reads the whole track, and VP9 goes by quality alone
  const averageBitrate = hasChoices || target.video !== "vp9" ? (await track.computePacketStats()).averageBitrate : 0;
  if (hasChoices) {
    const chosen = chosenVideoOptions(settings, target.video, width, height, averageBitrate);
    if (!chosen || !await canEncodeVideo(chosen.codec, { ...chosen, hardwareAcceleration })) throw new Unsupported("chosen video settings");
    return {
      ...chosen, hardwareAcceleration, forceTranscode: true,
      alpha: chosen.codec === "vp9" && await track.canBeTransparent() ? "keep" : "discard",
    };
  }
  let bitrate = Math.max(Math.round(averageBitrate * 1.5) || 0, 200_000);
  let quantizer = 22;
  // Plenty of room under a size limit: spend it on a finer encode, so the copy is as close to the source as possible
  if (budgetBytes && budgetBytes > 0) {
    const duration = await track.computeDuration();
    // Never below 200 kb/s, so a long video at a small limit keeps a cap instead of losing it
    const room = duration > 0 ? Math.max(Math.floor(budgetBytes * 8 * 0.92 / duration) - 192_000, 200_000) : 0;
    if (room >= averageBitrate * 2) {
      quantizer = 17;
      bitrate = Math.min(Math.max(Math.round(averageBitrate * 3), 200_000), room);
    } else if (room > 0) {
      bitrate = Math.min(bitrate, room);
    }
  }
  // Constant quality, like FFmpeg's default. H.264 encoders without it aim for a bitrate instead.
  // With a size limit the bitrate is a real cap: a quantizer alone (which encoders prefer when they have one) has none
  const quality = target.video === "vp9" ? new Quality(0.8) : new Quality(budgetBytes && budgetBytes > 0 ? { bitrate } : { quantizer, bitrate });
  if (!await canEncodeVideo(target.video, { width, height, quality, hardwareAcceleration })) throw new Unsupported("video encoder missing", true);

  return {
    codec: target.video, quality, width, height, fit: "fill", hardwareAcceleration,
    alpha: target.video === "vp9" && await track.canBeTransparent() ? "keep" : "discard",
  };
}

/** Encoding for a format with only sound, where nothing else than the codec should change */
async function soundOptions(track: InputAudioTrack, codec: AudioCodec, to: "aac" | "opus" | "pcm-s16"): Promise<ConversionAudioOptions> {
  const numberOfChannels = await track.getNumberOfChannels(), sampleRate = await track.getSampleRate();
  // Decoders disagree on the order of more channels
  if (numberOfChannels > 2) throw new Unsupported("surround sound");
  // High-efficiency AAC can hide its real sample rate
  if (codec === "aac" && (sampleRate < 32000 || !/^mp4a\.40\.2$/.test(await track.getCodecParameterString() ?? ""))) {
    throw new Unsupported("unusual AAC");
  }
  if (to === "pcm-s16") return { codec: to };
  const quality = new Quality({ bitrate: to === "aac" ? 160_000 : 128_000 });
  // Opus always plays at 48 kHz
  const rate = to === "opus" ? 48000 : sampleRate;
  if (!await canEncodeAudio(to, { numberOfChannels, sampleRate: rate, quality })) throw new Unsupported("audio encoder missing");
  return { codec: to, quality, sampleRate: rate };
}

async function audioOptions(track: InputAudioTrack, target: Target, settings?: ConvertSettings): Promise<ConversionAudioOptions> {
  const codec = await track.getCodec();
  if (!codec) return { discard: true }; // e.g. Apple's spatial audio next to the normal track
  const chosen = settings && await chosenAudioOptions(settings, track, codec, target.audio as "aac" | "opus");
  if (chosen === null) throw new Unsupported("chosen sound settings");
  if (chosen) return chosen;
  // TS has no name for MP3 at low sample rates
  const fits = !target.copiesVideoOnly || codec !== "mp3" || await track.getSampleRate() >= 32000;
  if (target.copyAudio.includes(codec) && fits) return {};
  if (!target.audio) throw new Unsupported(`${codec} audio needs re-encoding`);
  if (!target.video || target.audio === "pcm-s16") return soundOptions(track, codec, target.audio);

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

/** Samples that an MP3's encoder added at the end, on top of what a decoder leaves out itself */
function getMp3Padding(file: Uint8Array): number {
  // Tags at the start end with their size, in 7 bits per byte
  const hasTags = String.fromCharCode(...file.subarray(0, 3)) === "ID3";
  const start = hasTags ? 10 + file.subarray(6, 10).reduce((size, byte) => size << 7 | byte, 0) : 0;
  const frame = String.fromCharCode(...file.subarray(start, start + 250));
  const at = frame.search(/Xing|Info/);
  if (at < 0) return 0;
  const flags = frame.charCodeAt(at + 7);
  const encoder = at + 8 + (flags & 1 ? 4 : 0) + (flags & 2 ? 4 : 0) + (flags & 4 ? 100 : 0) + (flags & 8 ? 4 : 0);
  if (!/^(LAME|Lavf|Lavc)/.test(frame.slice(encoder))) return 0;
  const padding = (frame.charCodeAt(encoder + 22) & 15) << 8 | frame.charCodeAt(encoder + 23);
  return Math.max(padding - 529, 0);
}

/** The length of a Vorbis file in samples: its last page says where to stop */
function getVorbisLength(file: Uint8Array): number {
  for (let at = file.length - 27; at >= 0 && at > file.length - 70_000; at--) {
    if (file[at] === 0x4f && file[at + 1] === 0x67 && file[at + 2] === 0x67 && file[at + 3] === 0x53) {
      return Number(new DataView(file.buffer, file.byteOffset + at + 6, 8).getBigInt64(0, true));
    }
  }
  return 0;
}

/** WAV files hold no timing, so a decoder that skips or adds something would go unnoticed */
async function checkWavLength(bytes: Uint8Array, track: InputAudioTrack) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let bytesPerSecond = 0, duration = 0;
  for (let at = 12; at + 8 <= bytes.length;) {
    const name = String.fromCharCode(...bytes.subarray(at, at + 4)), size = view.getUint32(at + 4, true);
    if (name === "fmt ") bytesPerSecond = view.getUint32(at + 16, true);
    if (name === "data") duration = size / bytesPerSecond;
    at += 8 + size + size % 2;
  }
  const expected = await track.computeDuration() - Math.max(await track.getFirstTimestamp(), 0);
  if (Math.abs(duration - expected) > 0.1) throw new Unsupported(`${duration} s of sound instead of ${expected} s`);
}

/**
 * Converts one file. Returns null if FFmpeg should do it instead, or if `isCancelled` became true.
 * Can be called for many files at once: they wait for their turn.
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
  settings?: ConvertSettings,
  budgetBytes?: number
): Promise<FileData | null> {
  const target = TARGETS[to.format];
  // FFmpeg applies settings to these, as the panel describes what it can do
  if (!target || (settings && (!target.video || target.copiesVideoOnly))) return null;

  const run = (acceleration: Acceleration) => () => isCancelled()
    ? Promise.resolve<Outcome>("unsupported")
    : tryConversion(file, to, target, isCancelled, onProgress, acceleration, settings, budgetBytes);
  let { result, hadCompany } = await inTurn(run(hardwareAcceleration));
  // Hardware codecs can run out of room, so try again with nothing else going on
  const again = hadCompany && (result === "failed" || result === "busy");
  if (again) ({ result } = await inTurn(run(hardwareAcceleration), true));
  // Hardware decoders reject some files that the browser's software decoder can read
  if (result === "failed" && target.video && hardwareAcceleration === "no-preference") {
    ({ result } = await inTurn(run("prefer-software"), again));
  }
  return typeof result === "string" ? null : result;
}

/** A file, or why there is none: "busy" may work later, "failed" was unexpected */
type Outcome = FileData | "unsupported" | "busy" | "failed";

async function tryConversion(
  file: FileData, to: FileFormat, target: Target, isCancelled: () => boolean, onProgress: ((progress: number) => void) | undefined,
  hardwareAcceleration: Acceleration, settings: ConvertSettings | undefined, budgetBytes?: number
): Promise<Outcome> {
  const input = new Input({ formats: INPUT_FORMATS, source: new BufferSource(file.bytes) });
  let conversion: Conversion | undefined;
  let idleSeconds = 0;
  let watchdog: ReturnType<typeof setInterval> | undefined;

  const convert = async (): Promise<Uint8Array> => {
    if (!await input.canRead()) throw new Unsupported("unknown container");
    const container = target.container();
    const mainVideo = await input.getPrimaryVideoTrack();
    const audioTracks = await input.getAudioTracks();
    const mainAudio = await input.getPrimaryAudioTrack();
    if (target.video ? !mainVideo : !mainAudio) throw new Unsupported("nothing to convert");

    // Copied sound must not end up encoded because of its timing
    const copiesSound = !target.video && !(await audioOptions(mainAudio!, target, settings)).codec;

    let isPrivate = false;
    try { isPrivate = localStorage.getItem("convert-privacy") === "true"; } catch {}

    // The last block of sound is often longer than the track, but loops and the like need their exact length
    let end: number | undefined;
    if (target.audio === "pcm-s16") {
      const format = await input.getFormat(), rate = await mainAudio!.getSampleRate();
      end = await mainAudio!.computeDuration() - (format === MP3 ? getMp3Padding(file.bytes) / rate : 0);
      const length = format === OGG && await mainAudio!.getCodec() === "vorbis" ? getVorbisLength(file.bytes) / rate : 0;
      if (length < end && length > end - 0.2) end = length;
    }

    const output = new Output({ format: container, target: new BufferTarget() });
    conversion = await Conversion.init({
      input,
      output,
      // Audio files hold one track, the one FFmpeg would pick too
      tracks: target.video ? "all" : "primary",
      video: track => !target.video || track.id !== mainVideo?.id
        ? { discard: true }
        : videoOptions(track, target, container, hardwareAcceleration, settings, budgetBytes),
      // A playback copy keeps the main sound only (what players play); the size plan counts that one
      audio: track => target.playback && track.id !== mainAudio?.id ? { discard: true } : audioOptions(track, target, settings),
      // Audio often starts a few milliseconds early (encoder delay), which some containers can't store
      copy: { mode: copiesSound ? "forced" : "preferred", shiftTolerance: 0.1 },
      ...(end ? { trim: { end } } : {}),
      ...(isPrivate ? { tags: {} } : {}),
      showWarnings: false,
    });

    // Never drop a track that FFmpeg would keep. An invalid conversion or one without its
    // video would otherwise still "succeed".
    const lost = conversion.discardedTracks.find(t => t.reason !== "discarded_by_user");
    if (lost) throw new Unsupported(`${lost.track.type} track: ${lost.reason}`, /^(undecodable|no_encodable)/.test(lost.reason));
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
    const bytes = new Uint8Array(buffer);
    if (target.audio === "pcm-s16") await checkWavLength(bytes, mainAudio!);
    return bytes;
  };

  try {
    const work = convert();
    // The watchdog may win the race; the conversion's own failure after that is expected
    work.catch(() => {});
    const bytes = await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        // Counts ticks instead of reading the clock, so that a sleeping computer isn't a stall
        watchdog = setInterval(() => {
          idleSeconds += 0.25;
          if (isCancelled()) reject(new Unsupported("cancelled"));
          else if (idleSeconds >= STALL_SECONDS) reject(new Unsupported("stalled", true));
        }, 250);
      }),
    ]);
    console.info(`[webcodecs] ${file.name} → ${to.format}`);
    return { name: getBaseName(file.name) + "." + to.extension, bytes };
  } catch (e) {
    console.info(`[webcodecs] "${file.name}" → ${to.format} not possible:`, e instanceof Unsupported ? e.message : e);
    if (!(e instanceof Unsupported)) return "failed";
    return e.mayBeBusy ? "busy" : "unsupported";
  } finally {
    clearInterval(watchdog);
    if (conversion?.state === "idle" || conversion?.state === "executing") void conversion.cancel().catch(() => {});
    input.dispose();
  }
}
