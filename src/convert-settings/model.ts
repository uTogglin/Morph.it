/**
 * Settings for one conversion: which ones exist for an output format, and which values fit together.
 * Every setting is optional, and a missing one means "Auto". With all on Auto there is no
 * settings object at all, so a conversion runs exactly as it does without this feature.
 */
import type { FileFormat } from "../FormatHandler.ts";

export type Fit = "contain" | "cover" | "stretch";
export type Level = "best" | "high" | "medium" | "low";
export type Speed = "fast" | "balanced" | "slow";

export interface ConvertSettings {
  /** Size in pixels. With only one of the two, the other follows from the picture's shape. */
  width?: number;
  height?: number;
  /** Length of a video's shorter side, e.g. 720 for 720p. Excludes `width` and `height`. */
  shortSide?: number;
  /** How to fill a box of `width` x `height`. Defaults to "contain". */
  fit?: Fit;
  /** Picture quality from 1 to 100 */
  quality?: number;
  /** Number of colors in the picture's palette */
  colors?: number;
  metadata?: "keep" | "remove";
  videoCodec?: string;
  videoLevel?: Level;
  /** In kbit/s. Excludes `videoLevel`. */
  videoBitrate?: number;
  frameRate?: number;
  speed?: Speed;
  audioCodec?: string;
  /** In kbit/s */
  audioBitrate?: number;
  sampleRate?: number;
  channels?: number;
  /** Not chosen by the user: pictures get these settings after their background is removed */
  afterCutout?: boolean;
}

export interface Choice {
  id: string;
  label: string;
}

/** The settings that an output format offers. Whatever is missing isn't shown. */
export interface SettingsSpec {
  kind: "image" | "video" | "audio";
  /** Largest width and height */
  maxSize?: number;
  /** Whether sizes must be even, as for almost every video codec */
  evenSize?: boolean;
  /** "p" sizes for videos, on top of free ones */
  presets?: boolean;
  quality?: boolean;
  colors?: boolean;
  metadata?: boolean;
  videoCodecs?: Choice[];
  /** The codec that Auto stands for */
  defaultVideoCodec?: string;
  videoQuality?: boolean;
  frameRates?: number[];
  audioCodecs?: Choice[];
  defaultAudioCodec?: string;
  audioCodecLabel?: string;
  audio?: boolean;
}

export const VIDEO_CODECS: Record<string, string> = {
  h264: "H.264", h265: "H.265 (HEVC)", vp8: "VP8", vp9: "VP9", av1: "AV1",
  mpeg4: "MPEG-4", mpeg2: "MPEG-2", mjpeg: "Motion JPEG",
};
/** FFmpeg here has no encoders for these, so only the browser can write them */
export const BROWSER_ONLY = new Set(["h265", "av1"]);
export const SPEED_CODECS = new Set(["h264", "vp8", "vp9"]);

export const AUDIO_CODECS: Record<string, string> = {
  aac: "AAC", mp3: "MP3", mp2: "MP2", opus: "Opus", vorbis: "Vorbis", ac3: "AC-3", eac3: "E-AC-3",
  wma: "WMA", flac: "FLAC (lossless)", alac: "Apple Lossless (ALAC)",
  pcm8: "8-bit", pcm16: "16-bit", pcm24: "24-bit", pcm32f: "32-bit float",
  flac16: "16-bit", flac24: "24-bit",
};

const video = (codecs: string[], auto: string, audio: string[], autoAudio: string, extra: Partial<SettingsSpec> = {}): SettingsSpec => ({
  kind: "video", maxSize: 4096, evenSize: true, presets: true, videoQuality: true,
  frameRates: [10, 12, 15, 20, 24, 25, 30, 50, 60],
  videoCodecs: codecs.map(id => ({ id, label: VIDEO_CODECS[id] })), defaultVideoCodec: auto,
  audio: true, audioCodecs: audio.map(id => ({ id, label: AUDIO_CODECS[id] })), defaultAudioCodec: autoAudio,
  ...extra,
});
const sound = (codecs: string[], auto: string, extra: Partial<SettingsSpec> = {}): SettingsSpec => ({
  kind: "audio", audio: true,
  audioCodecs: codecs.map(id => ({ id, label: AUDIO_CODECS[id] })), defaultAudioCodec: auto,
  ...extra,
});
const bitDepth = { audioCodecLabel: "Bit depth" };

/** Video and sound formats by {@link FileFormat.format} */
const MEDIA: Record<string, SettingsSpec> = {
  mp4: video(["h264", "h265", "av1", "mpeg4"], "h264", ["aac", "mp3"], "aac"),
  m4v: video([], "h264", [], "aac"),
  ipod: video(["h264", "mpeg4"], "h264", [], "aac"),
  f4v: video([], "h264", [], "aac"),
  mov: video(["h264", "h265", "mpeg4"], "h264", ["aac", "pcm16"], "aac"),
  matroska: video(["h264", "h265", "vp9", "vp8", "av1"], "h264", ["aac", "mp3", "opus", "vorbis", "flac", "ac3"], "aac"),
  webm: video(["vp9", "vp8", "av1"], "vp9", ["opus", "vorbis"], "opus"),
  avi: video(["mpeg4", "h264", "mjpeg"], "mpeg4", ["mp3", "ac3", "pcm16"], "mp3"),
  asf: video([], "msmpeg4", [], "wma"),
  flv: video(["h264"], "flv1", ["mp3", "aac"], "mp3"),
  mpegts: video(["mpeg2", "h264"], "mpeg2", ["mp2", "aac", "mp3", "ac3"], "mp2"),
  mpeg: video([], "mpeg1", [], "mp2"),
  ogv: video([], "theora", [], "vorbis"),
  "3gp": video(["h264", "mpeg4"], "h264", [], "aac"),
  mp3: sound([], "mp3"),
  mp2: sound([], "mp2"),
  aac: sound([], "aac"),
  m4a: sound(["aac", "alac"], "aac"),
  alac: sound([], "alac"),
  ogg: sound(["vorbis", "opus", "flac"], "vorbis"),
  opus: sound([], "opus"),
  ac3: sound([], "ac3"),
  eac3: sound([], "eac3"),
  wma: sound([], "wma"),
  flac: sound(["flac16", "flac24"], "flac", bitDepth),
  wav: sound(["pcm8", "pcm16", "pcm24", "pcm32f"], "pcm16", bitDepth),
  aiff: sound(["pcm16", "pcm24"], "pcm16", bitDepth),
  caf: sound([], "pcm16"),
  au: sound([], "pcm16"),
  wv: sound([], "wavpack"),
  tta: sound([], "tta"),
};
const ALIASES: Record<string, string> = {
  mkv: "matroska", wmv: "asf", "3g2": "3gp", ts: "mpegts", mpg: "mpeg", ogv: "ogv",
  adts: "aac", m4b: "m4a", qta: "m4a", oga: "ogg", aif: "aiff",
};

const LOSSY_IMAGES = new Set([
  "jpeg", "jpg", "jpe", "jps", "pjpeg", "jng", "webp", "avif", "jxl", "jp2", "j2k", "j2c", "jpc", "jpm", "jpt",
]);
const PALETTE_IMAGES = new Set(["png", "gif", "bmp", "tiff"]);
const MAX_IMAGE_SIZE: Record<string, number> = { ico: 256, webp: 16383 };
/** Animations that FFmpeg writes straight from a video */
const ANIMATIONS = new Set(["gif", "webp", "apng"]);

const isMedia = (format: FileFormat) => /^(video|audio)\//.test(format.mime);

/** The key of {@link MEDIA} for an output format */
export function mediaKey(to: FileFormat): string | undefined {
  // Pictures also go by names like "ico" that FFmpeg writes
  if (to.mime.startsWith("image/")) return undefined;
  const key = ALIASES[to.format] ?? to.format;
  return key in MEDIA ? key : undefined;
}

/** Whether FFmpeg turns this input into an animated picture itself */
export function isAnimationFromVideo(from: FileFormat | null, to: FileFormat): boolean {
  return !!from && from.mime.startsWith("video/") && to.mime.startsWith("image/") && ANIMATIONS.has(to.format);
}

/**
 * What can be set for a conversion, or null if nothing can.
 * @param canWriteImage Whether ImageMagick writes a picture format.
 */
export function getSpec(from: FileFormat | null, to: FileFormat, canWriteImage: (format: FileFormat) => boolean): SettingsSpec | null {
  const media = mediaKey(to);
  if (media) return MEDIA[media];
  if (isAnimationFromVideo(from, to)) {
    return { kind: "image", maxSize: 4096, quality: to.format === "webp", frameRates: [5, 8, 10, 12, 15, 20, 25, 30, 50] };
  }
  if (!to.mime.startsWith("image/") || to.mime === "image/svg+xml" || !canWriteImage(to)) return null;
  return {
    kind: "image",
    maxSize: MAX_IMAGE_SIZE[to.format] ?? 16384,
    quality: LOSSY_IMAGES.has(to.format),
    colors: PALETTE_IMAGES.has(to.format),
    metadata: true,
  };
}

/** The codecs in use: the chosen ones, or those that Auto stands for */
export const videoCodecOf = (spec: SettingsSpec, s: ConvertSettings) => s.videoCodec ?? spec.defaultVideoCodec ?? "";
export const audioCodecOf = (spec: SettingsSpec, s: ConvertSettings) => s.audioCodec ?? spec.defaultAudioCodec ?? "";

/** Sample rates that a sound codec can store */
export function sampleRatesFor(codec: string, to: FileFormat): number[] {
  const format = ALIASES[to.format] ?? to.format;
  if (format === "flv" && codec === "mp3") return [11025, 22050, 44100];
  switch (codec) {
    case "mp3": return [8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000];
    case "opus": return [8000, 12000, 16000, 24000, 48000];
    case "mp2": return [16000, 22050, 24000, 32000, 44100, 48000];
    case "ac3": case "eac3": return [32000, 44100, 48000];
    case "wma": return [8000, 11025, 16000, 22050, 32000, 44100, 48000];
    case "aac": return [8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000, 88200, 96000];
    case "vorbis": return [8000, 11025, 16000, 22050, 32000, 44100, 48000];
    default: return [8000, 11025, 16000, 22050, 24000, 32000, 44100, 48000, 88200, 96000, 192000];
  }
}

const BITRATES = [32, 48, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];

/** Sound bitrates that work with the chosen sample rate and channels. Empty for lossless codecs. */
export function audioBitratesFor(codec: string, s: ConvertSettings): number[] {
  const rate = s.sampleRate ?? 44100;
  switch (codec) {
    case "mp3":
      return BITRATES.filter(b => b <= (rate < 16000 ? 64 : rate < 32000 ? 160 : 320));
    // Mono and stereo share only part of its rates
    case "mp2":
      if (rate < 32000) return [32, 48, 64, 80, 96, 112, 128, 160];
      return s.channels === 1 ? [32, 48, 64, 80, 96, 112, 128, 160, 192]
        : s.channels === 2 ? [96, 112, 128, 160, 192, 224, 256, 320, 384] : [96, 112, 128, 160, 192];
    case "opus": return BITRATES.filter(b => b <= 256);
    case "ac3": case "eac3": return [96, 128, 160, 192, 224, 256, 320, 384, 448, 640];
    // The encoders refuse more than a certain amount per second and channel
    case "vorbis":
      return BITRATES.filter(b => b >= (rate < 32000 ? 32 : 64) && b <= (rate < 11025 ? 32 : rate < 16000 ? 48 : rate < 32000 ? 80 : rate < 44100 ? 160 : 192));
    case "wma": return [48, 64, 96, 128, 160, 192].filter(b => rate >= 44100 || b <= (rate < 16000 ? 0 : 64));
    case "aac": return BITRATES.filter(b => b <= (rate < 16000 ? 64 : rate < 32000 ? 128 : 320));
    default: return [];
  }
}

/** Frame rates that the video codec can store */
export function frameRatesFor(spec: SettingsSpec, codec: string): number[] {
  const rates = spec.frameRates ?? [];
  return codec === "mpeg1" || codec === "mpeg2" ? rates.filter(r => [24, 25, 30, 50, 60].includes(r)) : rates;
}

const clamp = (n: number, min: number, max: number) => Math.min(Math.max(Math.round(n), min), max);
export const MIN_SIZE = 1, MIN_VIDEO_SIZE = 16;

/**
 * Changes settings that can't work together, and says in plain words what was changed.
 */
export function reconcile(spec: SettingsSpec, to: FileFormat, settings: ConvertSettings): { settings: ConvertSettings, notes: string[] } {
  const s: ConvertSettings = { ...settings };
  const notes: string[] = [];

  for (const [key, name] of [["width", "Width"], ["height", "Height"]] as const) {
    const wanted = s[key];
    if (wanted === undefined) continue;
    const max = spec.maxSize ?? 16384;
    let size = clamp(wanted, spec.evenSize ? MIN_VIDEO_SIZE : MIN_SIZE, max);
    if (spec.evenSize && size % 2) size++;
    if (size !== wanted) {
      notes.push(size === max && wanted > max ? `${name} was lowered to ${size}, the most this format allows.`
        : wanted < size && wanted < MIN_VIDEO_SIZE ? `${name} was raised to ${size}, the smallest possible.`
        : `${name} was changed to ${size}, because video sizes must be even numbers.`);
      s[key] = size;
    }
  }
  if (s.width === undefined || s.height === undefined) delete s.fit;
  if (s.quality !== undefined) {
    const quality = clamp(s.quality, 1, 100);
    if (quality !== s.quality) notes.push("Quality goes from 1 to 100.");
    s.quality = quality;
  }
  if (s.videoBitrate !== undefined) {
    const bitrate = clamp(s.videoBitrate, 50, 50_000);
    if (bitrate !== s.videoBitrate) notes.push(`The video bitrate was changed to ${bitrate} kbps. It goes from 50 to 50,000.`);
    s.videoBitrate = bitrate;
  }

  const video = videoCodecOf(spec, s);
  if (s.speed && !SPEED_CODECS.has(video)) {
    delete s.speed;
    notes.push("Encoding speed is back on Auto, because this video codec has no choice of speed.");
  }
  if (s.frameRate && !frameRatesFor(spec, video).includes(s.frameRate)) {
    notes.push(`Frame rate is back on Auto, because ${VIDEO_CODECS[video] ?? "this video codec"} can't store ${s.frameRate} frames per second.`);
    delete s.frameRate;
  }
  if (spec.audio) {
    const codec = audioCodecOf(spec, s);
    const name = AUDIO_CODECS[codec] ?? "This format";
    if (s.sampleRate && !sampleRatesFor(codec, to).includes(s.sampleRate)) {
      notes.push(`Sample rate is back on Auto, because ${name} can't store ${s.sampleRate / 1000} kHz.`);
      delete s.sampleRate;
    }
    if (s.audioBitrate && !audioBitratesFor(codec, s).includes(s.audioBitrate)) {
      notes.push(audioBitratesFor(codec, {}).length === 0
        ? `Sound bitrate is back on Auto, because ${name} sound has no bitrate to choose.`
        : `Sound bitrate is back on Auto, because ${s.audioBitrate} kbps doesn't work with the other sound settings.`);
      delete s.audioBitrate;
    }
  }
  return { settings: s, notes };
}

export const changesSize = (s: ConvertSettings) => !!(s.width || s.height || s.shortSide);
export const changesVideo = (s: ConvertSettings) =>
  changesSize(s) || !!(s.videoCodec || s.videoLevel || s.videoBitrate || s.frameRate || s.speed);
export const changesAudio = (s: ConvertSettings) => !!(s.audioCodec || s.audioBitrate || s.sampleRate || s.channels);

/** Where a picture of the given size ends up: scale it to `width` x `height`, then cut out the middle `crop` */
export function getTargetSize(width: number, height: number, s: ConvertSettings, even = false) {
  const round = (n: number) => even ? Math.max(Math.round(n / 2) * 2, 2) : Math.max(Math.round(n), 1);
  if (s.shortSide) {
    const scale = s.shortSide / Math.min(width, height);
    return { width: round(width * scale), height: round(height * scale) };
  }
  if (s.width && s.height) {
    if (s.fit === "stretch") return { width: s.width, height: s.height };
    const ratios = [s.width / width, s.height / height];
    if (s.fit === "cover") {
      const scale = Math.max(...ratios);
      return {
        width: Math.max(round(width * scale), s.width), height: Math.max(round(height * scale), s.height),
        crop: { width: s.width, height: s.height },
      };
    }
    const scale = Math.min(...ratios);
    return { width: Math.min(round(width * scale), s.width), height: Math.min(round(height * scale), s.height) };
  }
  if (s.width) return { width: s.width, height: round(height * s.width / width) };
  if (s.height) return { width: round(width * s.height / height), height: s.height };
  return { width, height };
}
