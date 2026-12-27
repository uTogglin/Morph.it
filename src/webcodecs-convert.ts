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
  Input, Output, Conversion, BufferSource, BlobSource, BufferTarget, Quality,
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
import { aacRateFor, canEncodeSound } from "./aac-low.ts";
import { hasIndex, transportHasSound } from "./container-probe.ts";
import { audioFor, bitsForSame, canFit, CannotFit, fitToBitrate, TIGHT_AUDIO_BPS } from "./fit-size.ts";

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
/** The same for who wants H.264 only */
const PLAYBACK_H264_TARGET: Target = { ...PLAYBACK_MP4_TARGET, copyVideo: ["avc"] };

/** Targets by the `format` name of the output {@link FileFormat}, as FFmpeg's handler lists it. */
const TARGETS: Record<string, Target> = {
  mp4: MP4_TARGET,
  "mp4-playback": PLAYBACK_MP4_TARGET,
  "mp4-playback-h264": PLAYBACK_H264_TARGET,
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

/** The same, while the file is still being opened and looked at */
const OPEN_SECONDS = 180;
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

/** How a size limit is shared out, in bits per second */
interface SizePlan {
  /** What the picture may have */
  video: number;
  /** What the sound is encoded at, while it lasts */
  audio: number;
  /** The same spread over the whole length: sound may end long before the picture does */
  audioShare: number;
  /** The sound is small enough to be copied into this plan */
  copiesAudio: boolean;
  /** The most the picture has now: the whole file's bitrate, known without going through its packets */
  source: number;
}

/** Whether a copy of this sound plays in the target */
async function canCopyAudio(track: InputAudioTrack, codec: AudioCodec, target: Target): Promise<boolean> {
  // TS has no name for MP3 at low sample rates
  const fits = !target.copiesVideoOnly || codec !== "mp3" || await track.getSampleRate() >= 32000;
  return target.copyAudio.includes(codec) && fits;
}

/** Shares out the size limit, with the sound that will really be written, so a tight one is met in one encode */
async function planSize(budgetBytes: number, size: number, duration: number, audio: InputAudioTrack | null, target: Target): Promise<SizePlan | undefined> {
  if (!(budgetBytes > 0 && duration > 0)) return undefined;
  const total = Math.floor(budgetBytes * 8 * 0.92 / duration);
  const lasts = audio ? Math.min(Math.max((await audio.computeDuration() - Math.max(await audio.getFirstTimestamp(), 0)) / duration, 0), 1) : 0;
  const share = (audioBps: number, copiesAudio: boolean): SizePlan => ({
    // Encoders only take whole numbers
    video: Math.max(Math.floor(total - audioBps * lasts), 50_000), audio: Math.ceil(audioBps), audioShare: audioBps * lasts, copiesAudio, source: size * 8 / duration,
  });
  const codec = await audio?.getCodec();
  if (!audio || !codec) return share(0, false);

  const numberOfChannels = await audio.getNumberOfChannels(), sampleRate = await audio.getSampleRate();
  let bps = total >= 4_000_000 && numberOfChannels > 2 ? 384_000 : total >= 1_000_000 ? 160_000 : audioFor(total, true);
  // Where there is no AAC (below 96 kb/s), our own is brought in
  if (target.audio === "aac" && !await aacRateFor(numberOfChannels, sampleRate, bps)) bps = 96_000;
  if (await canCopyAudio(audio, codec, target)) {
    // A few seconds tell enough
    const own = (await audio.computePacketStats(500)).averageBitrate;
    if (own <= bps * 1.1 || own <= total * 0.1) return share(own, true);
  }
  return share(bps, false);
}

/** The plan for sound that has to be encoded next to a picture that is copied: it gets what the picture leaves */
async function planSound(budgetBytes: number, size: number, duration: number, audio: InputAudioTrack, target: Target): Promise<SizePlan | undefined> {
  const plan = await planSize(budgetBytes, size, duration, audio, target);
  if (!plan) return undefined;
  const lasts = plan.audio ? plan.audioShare / plan.audio : 0;
  const picture = plan.source - (await audio.computePacketStats(500)).averageBitrate * lasts;
  const room = lasts > 0 ? Math.floor((budgetBytes * 8 * 0.92 / duration - picture) / lasts) : 0;
  const bps = Math.min(Math.max(room, TIGHT_AUDIO_BPS), 160_000);
  const numberOfChannels = await audio.getNumberOfChannels(), sampleRate = await audio.getSampleRate();
  const works = target.audio !== "aac" || !!await aacRateFor(numberOfChannels, sampleRate, bps);
  // This browser's lowest AAC is too much, but FFmpeg can copy the picture just as well and has lower ones
  if (!works && room < 96_000) throw new Unsupported("sound too big for the size limit");
  return { ...plan, audio: works ? bps : 96_000, copiesAudio: true };
}

async function videoOptions(
  track: InputVideoTrack, target: Target, container: OutputFormat, hardwareAcceleration: Acceleration,
  settings?: ConvertSettings, makePlan?: () => Promise<SizePlan | undefined>, fit?: { wholeRate: boolean }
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
  // Only now that it is known to be encoded: a copied picture has the size it has
  const plan = await makePlan?.();
  // Without a plan this reads the whole track, and VP9 goes by quality alone
  const averageBitrate = plan && !hasChoices ? plan.source : hasChoices || target.video !== "vp9" ? (await track.computePacketStats()).averageBitrate : 0;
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
  if (plan) {
    if (plan.video >= averageBitrate * 2) {
      quantizer = 17;
      bitrate = Math.min(Math.max(Math.round(averageBitrate * 3), 200_000), plan.video);
    } else {
      bitrate = Math.min(bitrate, plan.video);
    }
  }
  // Too few bits to keep every pixel sharp: a smaller picture or 30 fps instead, as when compressing
  let frameRate: number | undefined;
  if (fit && plan) {
    const fps = (await track.computePacketStats(fit.wholeRate ? undefined : 600)).averagePacketRate;
    const sizing = fitToBitrate(width, height, fps, plan.video, bitsForSame(width, height, fps, averageBitrate));
    width = sizing.width ?? width;
    height = sizing.height ?? height;
    frameRate = sizing.frameRate;
  }
  // Constant quality, like FFmpeg's default. H.264 encoders without it aim for a bitrate instead.
  // With a size limit the bitrate is a real cap: a quantizer alone (which encoders prefer when they have one) has none
  const quality = target.video === "vp9" ? new Quality(0.8) : new Quality(plan ? { bitrate } : { quantizer, bitrate });
  if (!await canEncodeVideo(target.video, { width, height, quality, hardwareAcceleration })) throw new Unsupported("video encoder missing", true);

  return {
    codec: target.video, quality, width, height, fit: "fill", hardwareAcceleration, ...(frameRate ? { frameRate } : {}),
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

/** @param plan The size plan, when the picture is encoded to it */
async function audioOptions(track: InputAudioTrack, target: Target, settings?: ConvertSettings, plan?: SizePlan): Promise<ConversionAudioOptions> {
  const codec = await track.getCodec();
  if (!codec) return { discard: true }; // e.g. Apple's spatial audio next to the normal track
  const chosen = settings && await chosenAudioOptions(settings, track, codec, target.audio as "aac" | "opus");
  if (chosen === null) throw new Unsupported("chosen sound settings");
  if (chosen) return chosen;
  if ((!plan || plan.copiesAudio) && await canCopyAudio(track, codec, target)) return {};
  if (!target.audio) throw new Unsupported(`${codec} audio needs re-encoding`);
  if (!target.video || target.audio === "pcm-s16") return soundOptions(track, codec, target.audio);

  const numberOfChannels = await track.getNumberOfChannels();
  const quality = new Quality({ bitrate: plan ? plan.audio : numberOfChannels > 2 ? 384_000 : target.audio === "aac" ? 160_000 : 128_000 });
  for (const sampleRate of [await track.getSampleRate(), 48000]) {
    if (await canEncodeSound(target.audio, { numberOfChannels, sampleRate, quality })) {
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
 * @param budgetBytes The size the result should fit; `maxBytes` is the most that is still acceptable. Throws {@link CannotFit} when no encode could be that small.
 * @param fit Lower the resolution and frame rate when `budgetBytes` is too tight to keep them sharp.
 * @param source The file, read piece by piece, when `file.bytes` is empty because it wasn't read into memory.
 */
export async function convertWithWebCodecs(
  file: FileData,
  to: FileFormat,
  isCancelled: () => boolean,
  onProgress?: (progress: number) => void,
  hardwareAcceleration: Acceleration = "no-preference",
  settings?: ConvertSettings,
  budgetBytes?: number,
  source?: Blob,
  maxBytes = budgetBytes,
  fit = false
): Promise<FileData | null> {
  const target = TARGETS[to.format];
  // FFmpeg applies settings to these, as the panel describes what it can do
  if (!target || (settings && (!target.video || target.copiesVideoOnly))) return null;

  const run = (acceleration: Acceleration) => () => isCancelled()
    ? Promise.resolve<Outcome>("unsupported")
    : tryConversion(file, to, target, isCancelled, onProgress, acceleration, settings, budgetBytes, source, maxBytes, fit);
  let { result, hadCompany } = await inTurn(run(hardwareAcceleration));
  // Hardware codecs can run out of room, so try again with nothing else going on
  const again = hadCompany && (result === "failed" || result === "busy");
  if (again) ({ result } = await inTurn(run(hardwareAcceleration), true));
  // Hardware decoders reject some files that the browser's software decoder can read, and some encoders hang
  if ((result === "failed" || result === "busy") && target.video && hardwareAcceleration === "no-preference") {
    ({ result } = await inTurn(run("prefer-software"), again));
  }
  return typeof result === "string" ? null : result;
}

/** A file, or why there is none: "busy" may work later, "failed" was unexpected */
type Outcome = FileData | "unsupported" | "busy" | "failed";

async function tryConversion(
  file: FileData, to: FileFormat, target: Target, isCancelled: () => boolean, onProgress: ((progress: number) => void) | undefined,
  hardwareAcceleration: Acceleration, settings: ConvertSettings | undefined, budgetBytes?: number, source?: Blob, maxBytes = budgetBytes, fit = false
): Promise<Outcome> {
  const input = new Input({ formats: INPUT_FORMATS, source: source ? new BlobSource(source) : new BufferSource(file.bytes) });
  let conversion: Conversion | undefined;
  // Opening a big file on a slow disk shows no progress: it gets longer than the encoder does
  let idleSeconds = 0, patience = OPEN_SECONDS;
  let watchdog: ReturnType<typeof setInterval> | undefined;

  const convert = async (): Promise<Uint8Array> => {
    if (!await input.canRead()) throw new Unsupported("unknown container");
    const container = target.container();
    const mainVideo = await input.getPrimaryVideoTrack();
    const audioTracks = await input.getAudioTracks();
    const mainAudio = await input.getPrimaryAudioTrack();
    if (target.video ? !mainVideo : !mainAudio) throw new Unsupported("nothing to convert");
    if (!mainAudio && await input.getFormat() === MPEG_TS && await transportHasSound(source ?? file.bytes)) {
      throw new Unsupported("sound of an unknown kind");
    }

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

    let plan: SizePlan | undefined;
    let picture: ConversionVideoOptions = { discard: true };
    if (target.video) {
      const size = source?.size ?? file.bytes.length;
      const lengthOf = async () => {
        const kept = mainAudio ? [mainVideo!, mainAudio] : [mainVideo!];
        return await input.computeDuration(kept) - Math.max(await input.getFirstTimestamp(kept), 0);
      };
      const makePlan = async () => {
        if (!budgetBytes) return undefined;
        const duration = await lengthOf();
        plan = await planSize(budgetBytes, size, duration, mainAudio, target);
        if (plan && !canFit(maxBytes ?? budgetBytes, duration, !!mainAudio, Math.min(plan.audioShare, TIGHT_AUDIO_BPS))) throw new CannotFit("too long to fit under the size limit");
        // This browser's lowest AAC bitrate may be too much where FFmpeg's isn't
        if (plan && !canFit(maxBytes ?? budgetBytes, duration, !!mainAudio, plan.audioShare)) throw new Unsupported("sound too big for the size limit");
        return plan;
      };
      picture = await videoOptions(mainVideo!, target, container, hardwareAcceleration, settings, makePlan,
        // Read off the index where there is one; else the first seconds tell it
        fit ? { wholeRate: await hasIndex(source ?? file.bytes, file.name) } : undefined);
      const codec = await mainAudio?.getCodec();
      if (!picture.codec && budgetBytes && mainAudio && codec && !await canCopyAudio(mainAudio, codec, target)) {
        plan = await planSound(budgetBytes, size, await lengthOf(), mainAudio, target);
      }
    }

    const output = new Output({ format: container, target: new BufferTarget() });
    conversion = await Conversion.init({
      input,
      output,
      // Audio files hold one track, the one FFmpeg would pick too
      tracks: target.video ? "all" : "primary",
      video: track => !target.video || track.id !== mainVideo?.id
        ? { discard: true }
        : picture,
      // A playback copy keeps the main sound only (what players play); the size plan counts that one
      audio: track => target.playback && track.id !== mainAudio?.id ? { discard: true } : audioOptions(track, target, settings, plan),
      // Audio often starts a few milliseconds early (encoder delay), which some containers can't store
      copy: { mode: copiesSound ? "forced" : "preferred", shiftTolerance: 0.1 },
      ...(end ? { trim: { end } } : {}),
      ...(isPrivate ? { tags: {} } : {}),
      showWarnings: false,
    });

    // Never drop a track that FFmpeg would keep. An invalid conversion or one without its
    // video would otherwise still "succeed".
    const lost = conversion.discardedTracks.find(t => t.reason !== "discarded_by_user");
    if (lost) throw new Unsupported(`${lost.track.type} track: ${lost.reason}`, lost.track.type === "video" && /^(undecodable|no_encodable)/.test(lost.reason));
    if (!conversion.isValid || (audioTracks.length > 0 && !conversion.utilizedTracks.some(t => t.isAudioTrack()))) {
      throw new Unsupported("audio codec unknown");
    }
    if (isPrivate) for (const track of output.tracks) delete track.metadata.name;

    conversion.onProgress = progress => {
      idleSeconds = 0;
      onProgress?.(progress);
    };
    if (isCancelled()) throw new Unsupported("cancelled");
    idleSeconds = 0;
    patience = STALL_SECONDS;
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
          else if (idleSeconds >= patience) reject(new Unsupported("stalled", true));
        }, 250);
      }),
    ]);
    console.info(`[webcodecs] ${file.name} → ${to.format}`);
    return { name: getBaseName(file.name) + "." + to.extension, bytes };
  } catch (e) {
    if (e instanceof CannotFit) throw e;
    console.info(`[webcodecs] "${file.name}" → ${to.format} not possible:`, e instanceof Unsupported ? e.message : e);
    if (!(e instanceof Unsupported)) return "failed";
    return e.mayBeBusy ? "busy" : "unsupported";
  } finally {
    clearInterval(watchdog);
    if (conversion?.state === "idle" || conversion?.state === "executing") void conversion.cancel().catch(() => {});
    input.dispose();
  }
}
