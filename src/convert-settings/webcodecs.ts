/** Turns conversion settings into options for the browser's own codecs. Null means that FFmpeg has to do it. */
import {
  MkvOutputFormat, Quality, canEncodeAudio,
  type AudioCodec, type ConversionAudioOptions, type InputAudioTrack, type OutputFormat, type VideoCodec,
} from "mediabunny";
import { changesAudio, changesSize, getTargetSize, type ConvertSettings, type Level } from "./model.ts";

const VIDEO: Record<string, VideoCodec> = { h264: "avc", h265: "hevc", vp8: "vp8", vp9: "vp9", av1: "av1" };
/** Sound codecs that browsers encode */
const AUDIO: Record<string, AudioCodec> = { aac: "aac", opus: "opus" };
/** What the ones that can be copied are called */
const COPIED_AUDIO: Record<string, AudioCodec> = { ...AUDIO, mp3: "mp3", vorbis: "vorbis", flac: "flac", ac3: "ac3", pcm16: "pcm-s16" };

/** Quantizers, where lower is better. VP8 has none and goes by bitrate. */
const LEVELS: Partial<Record<VideoCodec, Record<Level | "auto", number>>> = {
  avc: { best: 18, high: 21, auto: 22, medium: 27, low: 33 },
  hevc: { best: 20, high: 24, auto: 26, medium: 30, low: 36 },
  vp9: { best: 20, high: 28, auto: 30, medium: 38, low: 50 },
  av1: { best: 20, high: 28, auto: 30, medium: 38, low: 50 },
};
/** Share of the source's bitrate, for encoders that only go by bitrate */
const BITRATE_SHARE: Record<Level | "auto", number> = { best: 2.5, high: 1.7, auto: 1.5, medium: 0.7, low: 0.35 };

/** Whether the video track already is what the user asked for, so that it's copied */
export function keepsVideo(s: ConvertSettings, codec: VideoCodec, copyable: boolean, container: OutputFormat): boolean {
  if (!s.videoCodec || VIDEO[s.videoCodec] !== codec) return false;
  if (changesSize(s) || s.videoLevel || s.videoBitrate || s.frameRate || s.speed) return false;
  // Unusual kinds of H.264 aren't copyable, although their codec is right
  return codec === "avc" && !(container instanceof MkvOutputFormat) ? copyable : container.getSupportedVideoCodecs().includes(codec);
}

export function chosenVideoOptions(s: ConvertSettings, usual: VideoCodec, width: number, height: number, sourceBitrate: number) {
  const codec = s.videoCodec ? VIDEO[s.videoCodec] : usual;
  // Browsers have one speed, which is faster than any of FFmpeg's
  if (!codec || s.speed === "balanced" || s.speed === "slow") return null;

  const size = getTargetSize(width, height, s, true);
  const { crop } = size;
  const level = s.videoLevel ?? "auto";
  const quantizer = LEVELS[codec]?.[level];
  const area = Math.min((size.width * size.height) / (width * height), 1);
  const bitrate = Math.max(Math.round(sourceBitrate * BITRATE_SHARE[level] * area) || 0, 100_000);
  const quality = s.videoBitrate ? new Quality({ bitrate: s.videoBitrate * 1000, bitrateMode: "variable" })
    : codec === "vp9" && level === "auto" ? new Quality(0.8)
    : new Quality({ bitrate, ...(quantizer !== undefined ? { quantizer } : {}) });
  return {
    codec, quality, width: crop?.width ?? size.width, height: crop?.height ?? size.height,
    fit: crop ? "cover" as const : "fill" as const,
    ...(s.frameRate ? { frameRate: s.frameRate } : {}),
  };
}

/** Returns undefined if nothing was chosen for the sound */
export async function chosenAudioOptions(
  s: ConvertSettings, track: InputAudioTrack, sourceCodec: AudioCodec, usual: AudioCodec | undefined
): Promise<ConversionAudioOptions | null | undefined> {
  if (!changesAudio(s)) return undefined;
  if (s.audioCodec && COPIED_AUDIO[s.audioCodec] === sourceCodec && !s.audioBitrate && !s.sampleRate && !s.channels) return {};
  const codec = s.audioCodec ? AUDIO[s.audioCodec] : usual;
  if (!codec) return null;

  const numberOfChannels = s.channels ?? await track.getNumberOfChannels();
  const bitrate = s.audioBitrate ? s.audioBitrate * 1000
    : numberOfChannels > 2 ? 384_000 : codec === "aac" ? 160_000 : 128_000;
  const quality = new Quality({ bitrate });
  for (const sampleRate of s.sampleRate ? [s.sampleRate] : [await track.getSampleRate(), 48000]) {
    if (await canEncodeAudio(codec, { numberOfChannels, sampleRate, quality })) {
      return { codec, quality, sampleRate, numberOfChannels, forceTranscode: true };
    }
  }
  return null;
}
