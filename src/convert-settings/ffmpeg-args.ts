/** Turns conversion settings into FFmpeg arguments, which go after the ones the handler adds itself. */
import type { FileFormat } from "../FormatHandler.ts";
import {
  audioCodecOf, changesAudio, changesSize, changesVideo, getSpec, mediaKey, videoCodecOf,
  type ConvertSettings, type Level,
} from "./model.ts";

const VIDEO_ENCODERS: Record<string, string> = {
  h264: "libx264", vp8: "libvpx", vp9: "libvpx-vp9", mpeg4: "mpeg4", mpeg2: "mpeg2video", mjpeg: "mjpeg",
  mpeg1: "mpeg1video", msmpeg4: "msmpeg4", flv1: "flv", theora: "libtheora",
};
const AUDIO_ENCODERS: Record<string, string[]> = {
  aac: ["aac"], mp3: ["libmp3lame"], mp2: ["mp2"], opus: ["libopus"], vorbis: ["libvorbis"],
  ac3: ["ac3"], eac3: ["eac3"], wma: ["wmav2"], flac: ["flac"], alac: ["alac"],
  pcm8: ["pcm_u8"], pcm16: ["pcm_s16le"], pcm24: ["pcm_s24le"], pcm32f: ["pcm_f32le"],
  flac16: ["flac", "-sample_fmt", "s16"], flac24: ["flac", "-sample_fmt", "s32", "-bits_per_raw_sample", "24"],
};

/** The quality scale of each encoder. Lower is better, except for Theora. */
const LEVELS: Record<string, Record<Level, number>> = {
  h264: { best: 18, high: 21, medium: 27, low: 33 },
  vp9: { best: 20, high: 28, medium: 38, low: 50 },
  vp8: { best: 8, high: 14, medium: 26, low: 40 },
  theora: { best: 9, high: 7, medium: 5, low: 3 },
};
const QSCALE: Record<Level, number> = { best: 2, high: 4, medium: 8, low: 14 };

const X264_PRESETS = { fast: "veryfast", balanced: "medium", slow: "slow" };
const VPX_SPEEDS = { fast: ["realtime", "8"], balanced: ["good", "4"], slow: ["good", "1"] };

/** Filters for the chosen size, for any input size */
function getSizeFilters(s: ConvertSettings, even: boolean): string {
  const free = even ? -2 : -1;
  const step = even ? ":force_divisible_by=2" : "";
  let scale: string;
  if (s.shortSide) scale = `scale='if(gt(iw,ih),${free},${s.shortSide})':'if(gt(iw,ih),${s.shortSide},${free})'`;
  else if (s.width && s.height) {
    const size = `scale=${s.width}:${s.height}`;
    if (s.fit === "stretch") scale = size;
    else if (s.fit === "cover") scale = `${size}:force_original_aspect_ratio=increase${step},crop=${s.width}:${s.height}`;
    else scale = `${size}:force_original_aspect_ratio=decrease${step}`;
  } else scale = `scale=${s.width ?? free}:${s.height ?? free}`;
  // Some videos have pixels that aren't square, so bring those to their display size first
  return `scale=iw*sar:ih,setsar=1,${scale}:flags=bicubic,setsar=1`.replace(/(,crop=\d+:\d+):flags=bicubic/, ":flags=bicubic$1");
}

/** Only one -vf counts, so everything goes in there. Dropping frames first saves scaling them. */
function getFilters(s: ConvertSettings, even: boolean): string {
  const filters = s.frameRate ? [`fps=${s.frameRate}`] : [];
  if (changesSize(s)) filters.push(getSizeFilters(s, even));
  // The handler adds this after a failure, but not next to another filter
  else if (even && filters.length > 0) filters.push("pad=ceil(iw/2)*2:ceil(ih/2)*2");
  return filters.join(",");
}

function getVideoArgs(codec: string, to: FileFormat, s: ConvertSettings): string[] {
  const args = ["-c:v", VIDEO_ENCODERS[codec]];
  if (codec === "h264" && to.internal !== "matroska") args.push("-pix_fmt", "yuv420p");
  if (s.speed && codec === "h264") args.push("-preset", X264_PRESETS[s.speed]);
  if (s.speed && codec.startsWith("vp")) {
    const [deadline, speed] = VPX_SPEEDS[s.speed];
    args.push("-deadline", deadline, "-cpu-used", speed);
  }
  if (s.videoBitrate) {
    const k = s.videoBitrate;
    args.push("-b:v", `${k}k`, "-maxrate", `${Math.round(k * 1.5)}k`, "-bufsize", `${k * 2}k`);
  } else if (s.videoLevel) {
    const value = String((LEVELS[codec] ?? QSCALE)[s.videoLevel]);
    if (codec === "h264") args.push("-crf", value);
    else if (codec === "vp9") args.push("-crf", value, "-b:v", "0");
    // VP8 needs a bitrate too, as an upper limit
    else if (codec === "vp8") args.push("-crf", value, "-b:v", "20M");
    else args.push("-q:v", value);
  } else if (codec === "vp8" || codec === "mpeg4" || codec === "mpeg2" || codec === "mpeg1" || codec === "flv1" || codec === "mjpeg") {
    // The default of these is a tiny bitrate, which gets worse the larger the picture is
    if (s.videoCodec || changesSize(s)) args.push(...codec === "vp8" ? ["-crf", "14", "-b:v", "20M"] : ["-q:v", "4"]);
  }
  return args;
}

/** @param copyVideo Whether to keep the video track as it is, when only the sound changes */
export function getFFmpegArgs(from: FileFormat | null, to: FileFormat, s: ConvertSettings, copyVideo = false): string[] {
  const args: string[] = [];
  const spec = getSpec(from, to, () => false);
  if (!spec) return args;

  if (spec.kind === "image") {
    const filters = getFilters(s, false);
    if (filters) args.push("-vf", filters);
    if (s.quality && to.format === "webp") args.push("-quality", String(s.quality));
    return args;
  }

  if (spec.kind === "video") {
    if (changesVideo(s)) {
      // The bare M4V format only holds MPEG-4
      args.push(...getVideoArgs(to.internal === "m4v" ? "mpeg4" : videoCodecOf(spec, s), to, s));
      const filters = getFilters(s, true);
      if (filters) args.push("-vf", filters);
    } else if (copyVideo) {
      args.push("-c:v", "copy");
    }
  }

  if (changesAudio(s)) {
    let encoder = AUDIO_ENCODERS[audioCodecOf(spec, s)];
    const key = mediaKey(to);
    if (key === "aiff" && encoder) encoder = [encoder[0].replace("le", "be")];
    // Where the format has just one kind of sound, its own default is right
    if (encoder && key !== "caf" && key !== "au") args.push("-c:a", ...encoder);
    if (s.audioBitrate) args.push("-b:a", `${s.audioBitrate}k`);
    if (s.sampleRate) args.push("-ar", String(s.sampleRate));
    if (s.channels) args.push("-ac", String(s.channels));
  }
  return args;
}
